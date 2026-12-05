import type { PluginFiles } from '@auto-mas/plugin-sdk/server/files'
import { spawn } from 'node:child_process'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { desktopSessionHelper } from './desktop-session-native.ts'
import { stopProcess, type Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions, RunProcessInput } from '@auto-mas/plugin-sdk/server/run-lifecycle'

type Config = { password: string; width: number; height: number }
type NativeMessage = { type?: string; message?: string; sessionId?: number; active?: boolean; enabled?: boolean; parentId?: number; line?: string; code?: number }
type Handle = { stopped: Promise<void>; stop: () => void }
type WaitingStart = { id: string; controller: AbortController; resume?: () => void; fail?: (reason: string) => void; timer?: ReturnType<typeof setTimeout> }

export interface DesktopSession {
  ready(script: Script): void
  launchProcess(input: RunProcessInput, options: RunOptions): Promise<void>
  startAfterConnect<T>(id: string, start: () => Promise<T>): Promise<T>
  deferStartup(id: string, resume: () => void, fail: (reason: string) => void): (() => void) | undefined
  connect(): Promise<void>
  waiting(id: string): boolean
  cancelWaiting(id: string): boolean
}

export class WindowsDesktopSession implements DesktopSession {
  private directory?: Promise<string>
  private viewer?: Handle
  private connecting = false
  private waitingStart?: WaitingStart
  private connected = false
  private sessionId = 0
  private running = 0
  private readonly helpers = new Set<Handle>()
  private closed = false
  private lastError = ''
  private readonly files: PluginFiles
  private readonly config: Config
  private readonly publish: () => void

  constructor(files: PluginFiles, config: Config, publish: () => void) {
    this.files = files
    this.config = config
    this.publish = publish
  }

  status() {
    return { supported: process.platform === 'win32', connected: this.connected, opening: this.connecting && !this.connected,
      sessionId: this.sessionId || undefined, active: this.running, error: this.lastError }
  }

  ready(script: Script) {
    this.requireWindows()
    if (!this.connected || !this.viewer || !this.sessionId) throw new Error('请先连接当前应用的 Windows 桌面分身')
    if (!['general', 'maafw'].includes(script.adapter) || script.emulatorId || script.gameId) {
      throw new Error('桌面分身目前仅支持未关联游戏或模拟器的通用和 MaaFramework 托管')
    }
    if (script.windowHandle !== undefined) throw new Error('请用项目的窗口标题或类名规则查找桌面分身内的窗口')
  }

  waiting(id: string) { return this.waitingStart?.id === id && !this.waitingStart.controller.signal.aborted }

  cancelWaiting(id: string): boolean {
    if (!this.waiting(id)) return false
    this.failWaiting('已取消连接后执行')
    if (!this.connected) this.viewer?.stop()
    this.publish()
    return true
  }

  deferStartup(id: string, resume: () => void, fail: (reason: string) => void): (() => void) | undefined {
    if (process.platform !== 'win32' || this.closed || this.connected || this.waitingStart) return undefined
    const pending: WaitingStart = { id, controller: new AbortController(), resume, fail }
    pending.timer = setTimeout(() => { this.failWaiting('等待桌面分身首次登录超时') }, 120_000)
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
    if (this.waitingStart) throw new Error('已有一个等待桌面分身登录的任务')
    if (this.connected) return start()
    const request = { id, controller: new AbortController() }
    this.waitingStart = request
    this.publish()
    try {
      await this.connect()
      request.controller.signal.throwIfAborted()
      if (!this.connected) throw new Error('桌面分身已断开')
      return await start()
    } catch (error) {
      request.controller.signal.throwIfAborted()
      throw error
    } finally {
      this.waitingStart = undefined
      this.publish()
    }
  }

  async inspect() {
    this.requireWindows()
    let snapshot: NativeMessage | undefined
    const helper = await this.launch('inspect', 0, message => { if (message.type === 'status') snapshot = message })
    const timer = setTimeout(helper.stop, 15_000)
    timer.unref()
    try { await helper.stopped }
    finally { clearTimeout(timer) }
    if (!snapshot?.parentId) throw new Error('请从 Windows 交互式桌面使用桌面分身')
    return { parentId: snapshot.parentId, existingSessionId: snapshot.sessionId, systemEnabled: snapshot.enabled, active: snapshot.active }
  }

  async connect() {
    this.requireWindows()
    if (this.viewer || this.connecting) throw new Error(this.connected ? '桌面分身已连接，请通过任务栏打开预览窗口' : '桌面分身正在连接')
    this.connecting = true
    this.publish()
    const pending = this.waitingStart
    try { await this.openViewer(pending) }
    catch (error) {
      if (this.waitingStart === pending && pending?.resume) this.failWaiting(messageOf(error))
      throw error
    }
    finally { this.connecting = false; this.publish() }
  }

  private async openViewer(request: WaitingStart | undefined) {
    const snapshot = await this.inspect()
    request?.controller.signal.throwIfAborted()
    if (snapshot.existingSessionId && snapshot.existingSessionId !== this.sessionId) throw new Error('Windows 已有其他桌面分身，请先在系统中处理该会话')
    this.sessionId = snapshot.existingSessionId || 0
    this.lastError = ''
    const opened = Promise.withResolvers<void>()
    let helper: Handle
    helper = await this.launch('viewer', this.sessionId, message => {
      if (message.type === 'connected' && message.sessionId) {
        this.connected = true
        this.sessionId = message.sessionId
        opened.resolve()
        const pending = this.waitingStart
        if (pending?.resume) {
          clearTimeout(pending.timer)
          this.waitingStart = undefined
          pending.resume()
        }
        this.publish()
      } else if (message.type === 'disconnected') {
        this.connected = false
        this.publish()
      }
    }, this.config)
    this.viewer = helper
    if (request?.controller.signal.aborted) helper.stop()
    this.publish()
    const timeout = setTimeout(() => { helper.stop(); opened.reject(new Error('打开桌面分身超时')) }, 57_000)
    timeout.unref()
    void helper.stopped.then(() => opened.reject(new Error('桌面分身窗口已关闭')), error => {
      this.lastError = messageOf(error)
      opened.reject(error)
    }).finally(() => {
      if (this.viewer === helper) this.viewer = undefined
      this.connected = false
      this.publish()
    })
    try { await opened.promise }
    finally { clearTimeout(timeout) }
  }

  async disconnect() {
    if (this.running) throw new Error('请先停止正在桌面分身执行的任务')
    const viewer = this.viewer
    if (this.waitingStart && this.cancelWaiting(this.waitingStart.id) && !viewer) return
    if (this.connecting && !viewer) throw new Error('桌面分身正在检查系统状态，请稍候')
    if (!viewer) return
    viewer.stop()
    await viewer.stopped
  }

  async logoff() {
    this.requireWindows()
    const sessionId = this.sessionId
    if (!sessionId) throw new Error('当前应用没有可注销的桌面分身')
    await this.disconnect()
    const helper = await this.launch('logoff', sessionId)
    await helper.stopped
    this.sessionId = 0
    this.publish()
  }

  async launchProcess(payload: RunProcessInput, { signal, log, started }: RunOptions) {
    if (!this.connected || !this.viewer || !this.sessionId || this.closed) throw new Error('当前应用的 Windows 桌面分身已断开')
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
    if (this.waitingStart) this.cancelWaiting(this.waitingStart.id)
    const handles = [...this.helpers]
    for (const handle of handles) handle.stop()
    await Promise.allSettled(handles.map(handle => handle.stopped))
    const directory = await this.directory?.catch(() => undefined)
    if (directory) await rm(directory, { recursive: true, force: true })
  }

  private requireWindows() {
    if (process.platform !== 'win32') throw new Error('Windows 桌面分身仅适用于 Windows')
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

  private async launch(mode: 'inspect' | 'viewer' | 'logoff' | 'launcher', sessionId: number,
    receive: (message: NativeMessage) => void = () => {}, payload?: object): Promise<Handle> {
    this.requireWindows()
    const directory = await (this.directory ??= this.createHelper())
    this.requireWindows()
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File',
      join(directory, 'desktop-session.ps1'), '-Mode', mode, '-SessionId', String(sessionId)], { windowsHide: true, stdio: 'pipe',
      env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory } })
    let nativeError = ''
    let pipeError = ''
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      if (stopTimer || child.exitCode !== null || child.signalCode !== null) return
      child.stdin.end('stop\n')
      stopTimer = setTimeout(() => stopProcess(child), mode === 'launcher' ? 8_000 : 3_000)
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
    const handle = { stopped, stop }
    this.helpers.add(handle)
    void stopped.then(() => this.helpers.delete(handle), () => this.helpers.delete(handle))
    if (payload) child.stdin.write(JSON.stringify(payload) + '\n')
    else child.stdin.end()
    return handle
  }
}

function messageOf(error: unknown) { return error instanceof Error ? error.message : String(error) }
