/** Calls back once nothing has been running for a while. Work that is still active when the time is up restarts it when it ends. */
export class IdleTimer {
  private timer?: ReturnType<typeof setTimeout>
  private readonly delay: number
  private readonly busy: () => boolean
  private readonly idle: () => void

  constructor(delay: number, busy: () => boolean, idle: () => void) {
    this.delay = delay
    this.busy = busy
    this.idle = idle
  }

  restart() {
    this.stop()
    this.timer = setTimeout(() => { if (!this.busy()) this.idle() }, this.delay)
    this.timer.unref()
  }

  stop() { clearTimeout(this.timer) }
}
