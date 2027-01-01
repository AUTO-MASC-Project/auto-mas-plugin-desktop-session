import { type SystemLogger } from '@auto-mas/plugin-sdk/server/logging'
import type { EnvironmentHost } from '@auto-mas/plugin-sdk/server/environment'
import type { PluginFiles } from '@auto-mas/plugin-sdk/server/files'
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { desktopSessionHelper, settingsScript } from './desktop-session-native.ts'
import { stopProcess, type Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions, RunProcessInput } from '@auto-mas/plugin-sdk/server/run-lifecycle'

type Config = { width: number; height: number }
type Mode = 'inspect' | 'check' | 'credential' | 'viewer' | 'logoff' | 'launcher' | 'agent'
type NativeMessage = { type?: string; message?: string; sessionId?: number; active?: boolean; enabled?: boolean; logon?: string; parentId?: number; line?: string; code?: number
  id?: number; value?: unknown; error?: string | null }
type Snapshot = { edition: string; build: number; x64: boolean; interactive: boolean; control: boolean; scheduler: boolean; service: string; startMode: string
  child: boolean; policyDenied: boolean; denied: boolean; localDenied: boolean; listening: boolean; exposed: boolean; microsoft: boolean }
type Original = Parameters<typeof settingsScript>[1]
type Owned = { sessionId: number; logon: string }
type Handle = { stopped: Promise<void>; stop: () => void; send: (line: string) => void }
type WaitingStart = { id: string; controller: AbortController; resume?: () => void; fail?: (reason: string) => void; timer?: ReturnType<typeof setTimeout> }
type AgentRequest = { op: 'start' | 'list' | 'open'; command: string; args?: string[]; cwd?: string }

export type CheckItem = { label: string; ok: boolean; repairable: boolean; detail: string }

/**
 * Windows only: a child session is a Windows feature without a counterpart elsewhere. On other systems every method that needs the
 * session throws, and only `deferStartup`, `waiting` and `cancelWaiting` answer that nothing is waiting.
 */
export interface DesktopSession {
  ready(script: Script): void
  open(signal: AbortSignal): Promise<void>
  host(base: EnvironmentHost): EnvironmentHost
  launchProcess(input: RunProcessInput, options: RunOptions): Promise<void>
  startAfterConnect<T>(id: string, start: () => Promise<T>): Promise<T>
  deferStartup(id: string, resume: () => void, fail: (reason: string) => void): (() => void) | undefined
  connect(): Promise<void>
  waiting(id: string): boolean
  cancelWaiting(id: string): boolean
}

const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

/** Windows only, see DesktopSession. Every public method that needs the session starts with `requireWindows`. */
export class WindowsDesktopSession implements DesktopSession {
  private directory?: Promise<string>
  private viewer?: Handle
  private agent?: Promise<Handle>
  private connection?: Promise<void>
  private waitingStart?: WaitingStart
  private connected = false
  private sessionId = 0
  private running = 0
  private readonly helpers = new Set<Handle>()
  private readonly requests = new Map<number, PromiseWithResolvers<unknown>>()
  private requestId = 0
  private closed = false
  // Set while the application itself ends the connection.
  private stopping = false
  // Only a session that a task connected is ended after the tasks. One opened by hand may still be in use.
  private automatic = false
  private ending?: Promise<void>
  private lastError = ''
  private step = ''
  private credential = ''
  // The session this plugin created, kept on disk so that a restarted application still recognizes it.
  private marker = ''
  private owned?: Owned
  private saved = false
  // A password Windows refused is not tried again: repeated failures lock the account.
  private rejected = false
  private items: CheckItem[] = []
  private readonly files: PluginFiles
  private readonly config: Config
  private readonly publish: () => void

  private readonly logger?: SystemLogger

  constructor(files: PluginFiles, config: Config, publish: () => void, logger?: SystemLogger) {
    this.logger = logger
    this.files = files
    this.config = config
    this.publish = publish
  }

  async load() {
    this.credential = join(await this.files.data(), 'credential.json')
    this.saved = existsSync(this.credential)
    this.marker = join(await this.files.data(), 'session.json')
    try {
      const { sessionId, logon } = JSON.parse(await readFile(this.marker, 'utf8')) as Owned
      this.owned = { sessionId, logon }
    } catch { this.owned = undefined }
  }

  private async claim(owned: Owned | undefined) {
    this.owned = owned
    if (owned) await writeFile(this.marker, JSON.stringify(owned), { mode: 0o600 })
    else await rm(this.marker, { force: true })
  }

  /** Windows has one child session for everyone. Only the one created here may be taken over or logged off. */
  private owns(state: NativeMessage) {
    return !!state.sessionId && this.owned?.sessionId === state.sessionId && this.owned.logon === state.logon
  }

  private async inspect(): Promise<NativeMessage> {
    let state: NativeMessage | undefined
    await this.finish('inspect', 15_000, message => { if (message.type === 'status') state = message })
    if (!state) throw new Error('无法读取 Windows 桌面分身的状态')
    return state
  }

  status() {
    return { supported: process.platform === 'win32', connected: this.connected, opening: !!this.connection && !this.connected, step: this.step,
      password: !this.saved ? 'missing' as const : this.rejected ? 'rejected' as const : 'saved' as const,
      sessionId: this.sessionId || undefined, active: this.running, error: this.lastError }
  }

  checks() { return this.items }

  // The host checks the adapter's desktopSession declaration and the target before calling this.
  ready(_script: Script) {
    this.requireWindows()
    if (!this.connected) this.requirePassword()
  }

  /** Connects in the background when needed, so scheduled runs work without anyone at the machine. */
  async open(signal: AbortSignal) {
    this.requireWindows()
    signal.throwIfAborted()
    if (this.connected && !this.ending) return
    if (!this.connection) this.automatic = true
    const aborted = Promise.withResolvers<never>()
    const abort = () => aborted.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try { await Promise.race([this.connectWith(true), aborted.promise]) }
    finally { signal.removeEventListener('abort', abort) }
  }

  waiting(id: string) { return this.waitingStart?.id === id && !this.waitingStart.controller.signal.aborted }

  cancelWaiting(id: string): boolean {
    if (!this.waiting(id)) return false
    this.failWaiting('已取消连接后执行')
    if (!this.connected) this.viewer?.stop()
    this.publish()
    return true
  }

  // With a saved password the run connects by itself. Otherwise it waits for someone to finish the setup.
  // Outside Windows nothing is deferred, so the run starts at once and `ready` reports the reason.
  deferStartup(id: string, resume: () => void, fail: (reason: string) => void): (() => void) | undefined {
    if (process.platform !== 'win32' || this.closed || this.connected || this.waitingStart || this.usable()) return undefined
    const pending: WaitingStart = { id, controller: new AbortController(), resume, fail }
    pending.timer = setTimeout(() => { this.failWaiting('等待开通桌面分身超时') }, 120_000)
    pending.timer.unref()
    this.waitingStart = pending
    this.publish()
    return () => { if (this.waitingStart === pending) this.cancelWaiting(id) }
  }

  private failWaiting(reason: string) {
    const pending = this.waitingStart
    if (!pending) return
    pending.controller.abort(new Error(reason))
    if (pending.fail) {
      clearTimeout(pending.timer)
      this.waitingStart = undefined
      pending.fail(reason)
      this.publish()
    }
  }

  async startAfterConnect<T>(id: string, start: () => Promise<T>): Promise<T> {
    if (this.connected) return start()
    if (this.waitingStart) throw new Error('已有一个等待桌面分身登录的任务')
    const request = { id, controller: new AbortController() }
    this.waitingStart = request
    this.publish()
    try {
      await this.open(request.controller.signal)
      return await start()
    } finally {
      if (this.waitingStart === request) this.waitingStart = undefined
      this.publish()
    }
  }

  /** Reads every condition of the feature. Nothing is changed. */
  async check() {
    this.requireWindows()
    let state: Snapshot | undefined
    await this.finish('check', 60_000, message => { if (message.type === 'check') state = message as unknown as Snapshot })
    if (!state) throw new Error('无法读取 Windows 桌面分身的环境')
    const home = /^Core/u.test(state.edition)
    const item = (label: string, ok: boolean, detail: string, repairable = false): CheckItem => ({ label, ok, detail, repairable: !ok && repairable })
    this.items = [
      item('Windows 版本', state.x64 && !home, home ? '家庭版不提供远程桌面服务，需要专业版、企业版或教育版' : `${state.edition}（${state.build}）`),
      item('交互式桌面', state.interactive, state.interactive ? '当前应用运行在已登录的桌面' : '请从已登录的 Windows 桌面启动应用，不要作为系统服务运行'),
      item('远程桌面控件', state.control, state.control ? '可用' : '系统缺少 mstscax.dll'),
      item('任务计划服务', state.scheduler, state.scheduler ? '运行中' : '请启用 Task Scheduler 服务'),
      item('组策略', !state.policyDenied, state.policyDenied ? '组策略禁止远程桌面连接，需要管理员在组策略中放行' : '未禁止'),
      item('允许本机连接', !state.denied, state.denied ? '系统当前拒绝远程桌面连接' : '已允许', !state.policyDenied),
      item('远程桌面服务', state.service === 'Running' && state.startMode === 'Auto',
        state.service !== 'Running' ? '未运行' : state.startMode === 'Auto' ? '运行中，随系统启动' : '运行中，但重启电脑后不会自动启动', true),
      item('子会话', state.child, state.child ? '已启用' : '未启用', true),
      item('本机监听', state.listening, state.listening ? '正常' : '远程桌面端口没有响应', true),
      item('Windows 密码', this.usable(), this.rejected ? 'Windows 拒绝了保存的密码，请重新验证' : this.saved ? '已加密保存'
        : state.microsoft ? '未保存。微软账户需要网页登录的密码，不是 PIN' : '未保存'),
      // Only a hint: the local connection works either way.
      item('局域网访问', true, state.exposed ? '防火墙已放行远程桌面，局域网内的设备可以尝试连接本机' : '防火墙未放行，局域网设备无法连接本机'),
    ]
    this.publish()
    return state
  }

  /** One pass from an untouched Windows to a verified session. The user confirms one UAC prompt and enters the password once. */
  async setup() {
    if (this.step) throw new Error('桌面分身正在开通')
    this.requireWindows()
    this.lastError = ''
    this.automatic = false
    try {
      this.progress('正在检查环境')
      const state = await this.check()
      const blocked = this.items.filter(item => !item.ok && !item.repairable && item.label !== 'Windows 密码')
      if (blocked.length) throw new Error(blocked.map(item => `${item.label}：${item.detail}`).join('；'))
      if (this.items.some(item => item.repairable)) {
        this.progress('正在修改系统设置，请在弹出的 Windows 提示中选择「是」')
        await this.repair(state)
      }
      if (!this.usable()) {
        this.progress('请在弹出的窗口中输入 Windows 密码')
        await this.verifyPassword()
      }
      if (!this.connected) {
        this.progress('正在登录桌面分身')
        await this.connectWith(false)
      }
      this.progress('正在确认分身内可以运行程序')
      await this.request({ op: 'list', command: 'explorer.exe' })
      await this.check()
    } catch (error) {
      this.lastError = messageOf(error)
      throw error
    } finally { this.progress('') }
  }

  private progress(step: string) { this.step = step; this.publish() }

  private async repair(state: Snapshot) {
    const file = join(await this.files.data(), 'original-settings.json')
    const original: Original = { denied: state.localDenied, startMode: state.startMode, running: state.service === 'Running', child: state.child }
    // Later repairs keep the values from before the first one.
    const first = !existsSync(file)
    if (first) await writeFile(file, JSON.stringify(original), { mode: 0o600 })
    try { await this.elevate(settingsScript('repair', original)) }
    catch (error) {
      if (first) await rm(file, { force: true })
      throw error
    }
    await this.check()
    const left = this.items.filter(item => item.repairable)
    if (left.length) throw new Error('系统设置修改后仍不满足：' + left.map(item => `${item.label}（${item.detail}）`).join('；'))
  }

  async restoreSettings() {
    this.requireWindows()
    const file = join(await this.files.data(), 'original-settings.json')
    if (this.viewer || (await this.inspect()).sessionId) throw new Error('请先注销桌面分身')
    // Nothing was changed when every setting was already right.
    if (!existsSync(file)) return
    const original = JSON.parse(await readFile(file, 'utf8')) as Original
    await this.elevate(settingsScript('restore', original))
    await rm(file, { force: true })
    await this.check()
  }

  private async elevate(script: string) {
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        "try { $process = Start-Process -FilePath $env:MAS_SHELL -ArgumentList ('-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $env:MAS_SCRIPT) -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $process.ExitCode } catch { exit 3 }"],
      { windowsHide: true, stdio: 'ignore', env: { ...process.env, MAS_SHELL: powershell, MAS_SCRIPT: Buffer.from(script, 'utf16le').toString('base64') } })
      child.once('error', reject)
      child.once('close', resolve)
    })
    if (code === 3) throw new Error('没有获得管理员权限，系统设置未修改')
    if (code === 2) throw new Error('系统设置修改失败，且未能完全恢复，请重新检查环境')
    if (code) throw new Error('系统设置修改失败，已恢复原来的设置')
  }

  /** Opens a window on this machine. The password never passes through the console. */
  async verifyPassword() {
    this.requireWindows()
    await this.finish('credential', 10 * 60_000, undefined, { file: this.credential })
    this.saved = true
    this.rejected = false
    this.lastError = ''
    this.publish()
  }

  async forgetPassword() {
    await rm(this.credential, { force: true })
    this.saved = false
    this.rejected = false
    this.publish()
  }

  private usable() { return this.saved && !this.rejected }

  private requirePassword() {
    if (!this.saved) throw new Error('尚未开通桌面分身，请先在「Windows 桌面分身」中点击「开通桌面分身」')
    if (this.rejected) throw new Error('Windows 拒绝了保存的密码，请在「Windows 桌面分身」中重新验证密码')
  }

  /** Connects and shows the preview. An open preview comes back to the front. */
  async connect() {
    this.requireWindows()
    this.automatic = false
    await this.ending
    const shown = !this.viewer && !this.connection
    await this.connectWith(false)
    if (!shown) this.viewer?.send('show')
  }

  private connectWith(background: boolean): Promise<void> {
    if (this.ending) return this.ending.then(() => this.connectWith(background))
    if (this.connected) return Promise.resolve()
    if (this.connection) return this.connection
    const attempt = async () => {
      this.requirePassword()
      this.lastError = ''
      try { await this.openViewer(background) }
      catch (error) {
        // Right after boot the service may still be starting, so one failure is not final.
        if (!background || this.closed || !this.usable() || this.stopping) throw error
        await sleep(5000)
        await this.openViewer(background)
      }
    }
    this.stopping = false
    const connection = attempt().then(() => {
      const pending = this.waitingStart
      if (!pending?.resume) return
      clearTimeout(pending.timer)
      this.waitingStart = undefined
      pending.resume()
    }, error => {
      this.lastError = messageOf(error)
      throw error
    }).finally(() => { this.connection = undefined; this.publish() })
    this.connection = connection
    this.publish()
    return connection
  }

  private async openViewer(background: boolean) {
    const snapshot = await this.inspect()
    if (!snapshot.parentId) throw new Error('请从 Windows 交互式桌面使用桌面分身')
    if (!snapshot.enabled) throw new Error('Windows 尚未启用子会话，请点击「开通桌面分身」')
    // A session left over from an earlier run of the application is taken over. One of another program, such as BetterGI, is left alone.
    if (snapshot.sessionId && snapshot.active) throw new Error('其他程序正在使用 Windows 桌面分身，请先在该程序中关闭分身')
    if (snapshot.sessionId && !this.owns(snapshot)) throw new Error('已有其他程序创建的 Windows 桌面分身，请先在该程序中关闭分身。该程序已退出时，可在「注销分身」中注销')
    this.sessionId = snapshot.sessionId ?? 0
    const opened = Promise.withResolvers<Owned>()
    let connecting = false
    const helper = await this.launch('viewer', this.sessionId, message => {
      if (message.type === 'connecting') connecting = true
      if (message.type === 'connected' && message.sessionId) {
        this.sessionId = message.sessionId
        opened.resolve({ sessionId: message.sessionId, logon: message.logon ?? '0' })
      }
      if (message.type === 'rejected') this.rejected = true
    }, { credential: this.credential, width: this.config.width, height: this.config.height, background })
    this.viewer = helper
    if (this.stopping) helper.stop()
    const timeout = setTimeout(() => { helper.stop(); opened.reject(new Error('打开桌面分身超时')) }, 100_000)
    timeout.unref()
    void helper.stopped.then(() => opened.reject(new Error('桌面分身已断开')), error => {
      this.lastError = messageOf(error)
      opened.reject(error)
    }).finally(() => {
      const lost = this.connected && !this.stopping && !this.closed
      this.viewer = undefined
      this.connected = false
      this.publish()
      if (!lost) return
      if (!this.running || !this.usable()) { this.logger?.info('桌面分身已断开'); return }
      this.logger?.warn('桌面分身在任务运行期间断开，正在重新连接')
      void this.connectWith(true).catch(error => this.logger?.error('桌面分身重新连接失败，正在其中运行的任务可能失败：%s', messageOf(error)))
    })
    try {
      await this.claim(await opened.promise)
      await this.agentHandle()
      // Windows may set the sign-in time only after the connection is up. The agent runs once the sign-in is complete.
      await this.claim(this.owned)
      this.connected = true
      this.logger?.info('桌面分身已连接')
      this.publish()
    } catch (error) {
      helper.stop()
      await helper.stopped.catch(() => {})
      // A sign-in that failed halfway can leave a session behind. The next attempt has to recognize it.
      if (connecting && !snapshot.sessionId && !this.closed) {
        const left = await this.inspect().catch(() => undefined)
        if (left?.sessionId && !left.active) await this.claim({ sessionId: left.sessionId, logon: left.logon ?? '0' })
      }
      throw error
    } finally { clearTimeout(timeout) }
  }

  /** Ends a session that a task connected. A task starting meanwhile waits for the end and connects again. */
  async endAutomatic(action: 'disconnect' | 'logoff'): Promise<boolean> {
    if (!this.connected || !this.automatic || this.running || this.ending || this.closed) return false
    const work = action === 'logoff' ? this.logoff() : this.disconnect()
    this.ending = work.catch(() => {}).finally(() => { this.ending = undefined })
    await work
    return true
  }

  async disconnect() {
    this.requireWindows()
    if (this.running) throw new Error('请先停止正在桌面分身执行的任务')
    this.stopping = true
    if (this.waitingStart) this.cancelWaiting(this.waitingStart.id)
    const agent = await this.agent?.catch(() => undefined)
    agent?.stop()
    await agent?.stopped.catch(() => {})
    this.viewer?.stop()
    await this.viewer?.stopped.catch(() => {})
  }

  /** `foreign` also ends a session of another program, which only the user may ask for. */
  async logoff(foreign = false) {
    this.requireWindows()
    await this.disconnect()
    const state = await this.inspect()
    if (state.sessionId) {
      if (!foreign && !this.owns(state)) throw new Error('当前的桌面分身由其他程序创建，请在该程序中关闭。该程序已退出时，请勾选「分身由其他程序创建时也注销」')
      await this.finish('logoff', 30_000, undefined, undefined, state.sessionId)
    }
    this.sessionId = 0
    await this.claim(undefined)
    if (!state.sessionId) throw new Error('当前没有可注销的桌面分身')
    this.publish()
  }

  /** The target access of a run, with programs started and looked up inside the session. */
  host(base: EnvironmentHost): EnvironmentHost {
    this.requireWindows()
    const alive = (pid: number) => {
      try { process.kill(pid, 0); return true }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
    }
    return {
      ...base,
      start: async (executable, args, cwd, signal) => {
        signal.throwIfAborted()
        const { pid } = await this.request<{ pid: number }>({ op: 'start', command: executable, args, cwd: cwd ?? (isAbsolute(executable) ? dirname(executable) : undefined) })
        const close = async () => {
          const deadline = AbortSignal.timeout(6500)
          if (alive(pid)) await base.terminate!(pid, deadline)
          while (alive(pid)) {
            if (deadline.aborted) throw new Error('已请求停止目标进程，但未确认退出')
            await sleep(200)
          }
        }
        if (signal.aborted) {
          try { await close() } finally { signal.throwIfAborted() }
        }
        return { pid, exited: () => !alive(pid), close }
      },
      desktop: async (executable, signal) => {
        signal.throwIfAborted()
        const byName = !isAbsolute(executable) && !/[\\/]/u.test(executable)
        const wanted = byName ? executable.toLowerCase() : canonical(executable)
        const rows = await this.request<{ pid: number; image: string; windowHandle: number }[]>({ op: 'list', command: basename(wanted) })
        signal.throwIfAborted()
        return rows.filter(row => (byName ? basename(row.image).toLowerCase() : canonical(row.image)) === wanted)
          .map(({ pid, windowHandle }) => ({ pid, windowHandle }))
      },
      openUrl: async (url, signal) => {
        signal.throwIfAborted()
        await this.request({ op: 'open', command: url })
      },
    }
  }

  private agentHandle(): Promise<Handle> {
    if (this.agent) return this.agent
    const opened = Promise.withResolvers<void>()
    const agent = this.launch('agent', this.sessionId, message => {
      if (message.type === 'started') {
        if (message.logon) this.owned = { sessionId: this.sessionId, logon: message.logon }
        opened.resolve()
      }
      if (message.type !== 'reply' || !message.id) return
      const pending = this.requests.get(message.id)
      if (message.error) pending?.reject(new Error(message.error))
      else pending?.resolve(message.value)
    }).then(async helper => {
      void helper.stopped.catch(() => {}).then(() => {
        if (this.agent === agent) this.agent = undefined
        const error = new Error('桌面分身已断开')
        opened.reject(error)
        for (const pending of this.requests.values()) pending.reject(error)
      })
      await Promise.race([opened.promise, helper.stopped])
      await opened.promise
      return helper
    })
    this.agent = agent
    agent.catch(() => { if (this.agent === agent) this.agent = undefined })
    return agent
  }

  private async request<T>(input: AgentRequest): Promise<T> {
    this.requireWindows()
    if (!this.viewer) throw new Error('当前应用的 Windows 桌面分身已断开')
    const agent = await this.agentHandle()
    const id = ++this.requestId
    const pending = Promise.withResolvers<unknown>()
    this.requests.set(id, pending)
    const timer = setTimeout(() => pending.reject(new Error('桌面分身没有响应')), 30_000)
    try {
      agent.send(JSON.stringify({ id, ...input }))
      return await pending.promise as T
    } finally {
      clearTimeout(timer)
      this.requests.delete(id)
    }
  }

  async launchProcess(payload: RunProcessInput, { signal, log, started }: RunOptions) {
    this.requireWindows()
    if (!this.connected || !this.sessionId || this.closed) throw new Error('当前应用的 Windows 桌面分身已断开')
    signal.throwIfAborted()
    if (!payload.command) throw new Error('请配置可执行文件')
    if (Buffer.byteLength(JSON.stringify(payload)) > 128 * 1024) throw new Error('桌面分身的启动参数过长')
    this.running++
    this.publish()
    let helper: Handle | undefined
    try {
      let exitCode: number | undefined
      helper = await this.launch('launcher', this.sessionId, message => {
        if (message.type === 'log' && typeof message.line === 'string') log(message.line)
        if (message.type === 'started') started?.('已在桌面分身启动脚本')
        if (message.type === 'exit') exitCode = message.code
      }, payload)
      signal.addEventListener('abort', helper.stop, { once: true })
      if (signal.aborted || this.closed) helper.stop()
      await helper.stopped
      if (exitCode !== 0) throw new Error(exitCode === undefined ? '桌面分身执行器已断开' : '桌面分身脚本进程退出 (' + exitCode + ')')
    } finally {
      if (helper) signal.removeEventListener('abort', helper.stop)
      this.running--
      this.publish()
      signal.throwIfAborted()
    }
  }

  async close() {
    this.closed = true
    this.stopping = true
    if (this.waitingStart) this.cancelWaiting(this.waitingStart.id)
    const handles = [...this.helpers]
    for (const handle of handles) handle.stop()
    await Promise.allSettled(handles.map(handle => handle.stopped))
    const directory = await this.directory?.catch(() => undefined)
    if (directory) await rm(directory, { recursive: true, force: true })
  }

  private requireWindows() {
    if (process.platform !== 'win32') throw new Error(`Windows 桌面分身仅支持 Windows，当前系统为 ${process.platform}`)
    if (this.closed) throw new Error('Windows 桌面分身正在停止')
  }

  private async createHelper() {
    const directory = await this.files.work()
    try {
      await writeFile(join(directory, 'desktop-session.ps1'), '\uFEFF' + desktopSessionHelper, { flag: 'wx', mode: 0o600 })
      return directory
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
  }

  /** Runs a helper that ends by itself. */
  private async finish(mode: Mode, timeout: number, receive?: (message: NativeMessage) => void, payload?: object, sessionId = 0) {
    const helper = await this.launch(mode, sessionId, receive, payload)
    const timer = setTimeout(helper.stop, timeout)
    timer.unref()
    try { await helper.stopped }
    finally { clearTimeout(timer) }
  }

  private async launch(mode: Mode, sessionId: number, receive: (message: NativeMessage) => void = () => {}, payload?: object): Promise<Handle> {
    this.requireWindows()
    const directory = await (this.directory ??= this.createHelper())
    this.requireWindows()
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File',
      join(directory, 'desktop-session.ps1'), '-Mode', mode, '-SessionId', String(sessionId)], { windowsHide: true, stdio: 'pipe',
      env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory } })
    let nativeError = ''
    let pipeError = ''
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      if (stopTimer || child.exitCode !== null || child.signalCode !== null) return
      if (!child.stdin.writableEnded) child.stdin.end('stop\n')
      stopTimer = setTimeout(() => stopProcess(child), ['launcher', 'agent', 'viewer'].includes(mode) ? 8_000 : 3_000)
      stopTimer.unref()
    }
    child.stdin.on('error', error => { pipeError ||= messageOf(error) })
    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const message = JSON.parse(line) as NativeMessage
        if (message.type === 'error') nativeError ||= message.message ?? 'Windows 桌面分身发生错误'
        receive(message)
      } catch (error) { nativeError ||= messageOf(error) }
    })
    createInterface({ input: child.stderr }).on('line', line => { pipeError = line.slice(0, 1000) })
    const stopped = new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => {
        clearTimeout(stopTimer)
        if (nativeError || (code !== 0 && !stopTimer)) reject(new Error(nativeError || pipeError || 'Windows 桌面分身助手已退出 (' + code + ')'))
        else resolve()
      })
    })
    const handle = { stopped, stop, send: (line: string) => { if (child.stdin.writable) child.stdin.write(line + '\n') } }
    this.helpers.add(handle)
    void stopped.then(() => this.helpers.delete(handle), () => this.helpers.delete(handle))
    if (payload) handle.send(JSON.stringify(payload))
    else if (mode !== 'agent') child.stdin.end()
    return handle
  }
}

function canonical(path: string) {
  try { return realpathSync.native(path).toLowerCase() } catch { return resolve(path).toLowerCase() }
}

function messageOf(error: unknown) { return error instanceof Error ? error.message : String(error) }
