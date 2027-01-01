import { spawn } from 'node:child_process'

/** What happens to the machine once every queue has finished. Names follow the original AUTO-MAS. */
export const powerActions = ['NoAction', 'KillSelf', 'Sleep', 'Hibernate', 'Shutdown', 'ShutdownForce', 'Reboot', 'Logoff'] as const
export type PowerAction = typeof powerActions[number]

export const powerLabels: Record<PowerAction, string> = {
  NoAction: '无动作', KillSelf: '退出程序', Sleep: '睡眠', Hibernate: '休眠', Shutdown: '关机', ShutdownForce: '强制关机', Reboot: '重启', Logoff: '注销',
}

/** Higher wins when several queues ask for different things. Ending the machine outranks suspending it. */
const rank: Record<PowerAction, number> = { NoAction: 0, KillSelf: 1, Sleep: 2, Hibernate: 3, Logoff: 4, Reboot: 5, Shutdown: 6, ShutdownForce: 7 }
export const strongest = (left: PowerAction, right: PowerAction) => rank[right] > rank[left] ? right : left

type Command = { command: string; args: string[] }

/**
 * Operating system command for each action, or undefined where the platform has no way to do it.
 * Windows is the supported platform. Linux and macOS are best effort and not exercised.
 *  - Hibernate on macOS has no supported command, so it is reported as unsupported.
 *  - RestartSelf from the original needs a launcher outside this plugin, so it is not offered.
 */
export function powerCommand(action: PowerAction, platform: NodeJS.Platform = process.platform): Command | undefined {
  if (platform === 'win32') {
    switch (action) {
      case 'Shutdown': return { command: 'shutdown.exe', args: ['/s', '/t', '0'] }
      case 'ShutdownForce': return { command: 'shutdown.exe', args: ['/s', '/f', '/t', '0'] }
      case 'Reboot': return { command: 'shutdown.exe', args: ['/r', '/t', '0'] }
      case 'Logoff': return { command: 'shutdown.exe', args: ['/l'] }
      case 'Hibernate': return { command: 'shutdown.exe', args: ['/h'] }
      // The first 0 is "sleep rather than hibernate". Hibernation must be off for this to suspend, otherwise Windows hibernates.
      case 'Sleep': return { command: 'rundll32.exe', args: ['powrprof.dll,SetSuspendState', '0,1,0'] }
      default: return undefined
    }
  }
  if (platform === 'darwin') {
    switch (action) {
      case 'Shutdown': case 'ShutdownForce': return { command: 'osascript', args: ['-e', 'tell application "System Events" to shut down'] }
      case 'Reboot': return { command: 'osascript', args: ['-e', 'tell application "System Events" to restart'] }
      case 'Logoff': return { command: 'osascript', args: ['-e', 'tell application "System Events" to log out'] }
      case 'Sleep': return { command: 'pmset', args: ['sleepnow'] }
      default: return undefined
    }
  }
  switch (action) {
    case 'Shutdown': return { command: 'systemctl', args: ['poweroff'] }
    case 'ShutdownForce': return { command: 'systemctl', args: ['poweroff', '-f'] }
    case 'Reboot': return { command: 'systemctl', args: ['reboot'] }
    case 'Sleep': return { command: 'systemctl', args: ['suspend'] }
    case 'Hibernate': return { command: 'systemctl', args: ['hibernate'] }
    case 'Logoff': return process.env.XDG_SESSION_ID ? { command: 'loginctl', args: ['terminate-session', process.env.XDG_SESSION_ID] } : undefined
    default: return undefined
  }
}

export function powerSupported(action: PowerAction, platform: NodeJS.Platform = process.platform) {
  return action === 'NoAction' || action === 'KillSelf' || !!powerCommand(action, platform)
}

export function runPower(command: Command): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, command.args, { windowsHide: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('close', code => code ? reject(new Error(`${command.command} 退出码 ${code}`)) : resolve())
  })
}

export type CountdownState = { action: PowerAction; seconds: number; endsAt: string }

/**
 * A pending action with a cancellable countdown. It is started when the scheduler goes idle and re-checked just before it fires,
 * so a queue that starts in between keeps the machine as it is.
 */
export class PowerCountdown {
  private pending: PowerAction = 'NoAction'
  private delay = 0
  private timer?: ReturnType<typeof setTimeout>
  private current?: CountdownState
  private readonly options: { busy: () => boolean; log: (message: string) => void; warn?: (message: string) => void; changed: () => void; execute?: (action: PowerAction) => Promise<void> }
  constructor(options: PowerCountdown['options']) { this.options = options }

  /** Remember what a finished queue asked for. The delay of the longest request wins. */
  request(action: PowerAction, delaySeconds: number) {
    if (action === 'NoAction') return
    this.pending = strongest(this.pending, action)
    this.delay = Math.max(this.delay, delaySeconds)
  }

  state(): CountdownState | undefined { return this.current }
  queued(): PowerAction { return this.pending }

  /** Called when everything is idle. Does nothing unless an action is pending. */
  begin(cancelled: boolean) {
    if (cancelled) { this.clear(); return }
    if (this.pending === 'NoAction' || this.timer) return
    const action = this.pending
    const seconds = this.delay
    this.current = { action, seconds, endsAt: new Date(Date.now() + seconds * 1000).toISOString() }
    this.options.log(`${seconds} 秒后执行「${powerLabels[action]}」，可在电源面板取消`)
    this.timer = setTimeout(() => void this.fire(), seconds * 1000)
    this.timer.unref()
    this.options.changed()
  }

  /** A run started while counting down. The countdown stops, the request stays for when the queues end again. */
  interrupt() {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.current = undefined
    this.options.log('任务又开始了，倒计时已暂停，结束后重新计时')
    this.options.changed()
  }

  /** The user asked to cancel, or the plugin is going away. */
  cancel(reason: string) {
    if (!this.timer && this.pending === 'NoAction') return
    this.options.log(`已取消电源动作：${reason}`)
    this.clear()
  }

  private clear() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.current = undefined
    this.pending = 'NoAction'
    this.delay = 0
    this.options.changed()
  }

  private async fire() {
    const action = this.pending
    if (this.options.busy()) { this.clear(); this.options.log('任务又开始了，已取消电源动作'); return }
    this.timer = undefined
    this.current = undefined
    this.pending = 'NoAction'
    this.delay = 0
    this.options.changed()
    try {
      await (this.options.execute ?? defaultExecute)(action)
    } catch (error) {
      ;(this.options.warn ?? this.options.log)(`电源动作失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

async function defaultExecute(action: PowerAction) {
  if (action === 'KillSelf') { process.kill(process.pid, 'SIGTERM'); return }
  const command = powerCommand(action)
  if (!command) throw new Error(`当前系统不支持「${powerLabels[action]}」`)
  await runPower(command)
}
