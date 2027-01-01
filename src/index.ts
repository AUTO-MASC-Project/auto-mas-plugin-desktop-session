import type { Context } from 'cordis'
import { WindowsDesktopSession } from './lib/desktop-session.ts'
import { database, ui, type Feature, type FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { Schema } from '@auto-mas/plugin-sdk/server/schema'
import type { QueueExtensionField, QueueExtensions } from '@auto-mas/plugin-sdk/server/queue-extensions'
import type {} from '@auto-mas/plugin-sdk/server/database'
import { PowerCountdown, powerActions, powerLabels, powerSupported, type PowerAction } from './lib/power.ts'
import { IdleTimer } from './lib/idle.ts'
import { clearWakeTasks, keepAwake, schtasks, syncWakeTasks, wakeNote, wakeSupported, wakeTimes, type Schtasks } from './lib/wake.ts'

type Events = { on(name: string, handler: (event: any) => unknown): () => void }
type Active = { activeRuns(): unknown[] }
type Upcoming = { upcoming(now?: Date): Promise<Array<{ at: string }>>; activeIds(): string[] }

declare module '@auto-mas/plugin-sdk/server/database' {
  interface MasExtensions {
    queues: { 'desktop-session': { afterAccomplish?: string; afterAccomplishDelay?: number } }
  }
}

const Config = Schema.object({
  width: Schema.natural().min(640).max(3840).default(1920).description('分身桌面宽度。'),
  height: Schema.natural().min(480).max(2160).default(1080).description('分身桌面高度。游戏脚本大多要求 1920×1080。修改后注销分身再连接即可生效。'),
  afterTasks: Schema.union([
    Schema.const('keep').description('保持连接'),
    Schema.const('disconnect').description('断开分身（保留其中的程序）'),
    Schema.const('logoff').description('注销分身（关闭其中的所有程序）'),
  ]).default('keep').description('全部任务结束后：一分钟内没有新任务时如何处理分身。只处理由任务自动连接的分身，手动打开过预览的保持连接。注销也会关闭设为「从不关闭」的游戏。'),
  preventSleep: Schema.boolean().default(true).description('队列运行期间阻止系统睡眠。Windows 为主，macOS 与 Linux 尽力支持。'),
  wake: Schema.boolean().default(false).description(`在定时队列开始前自动唤醒电脑（通过 Windows 任务计划程序）。仅限 Windows。${wakeNote}`),
  wakeLeadMinutes: Schema.natural().min(1).max(60).default(5).description('提前多少分钟唤醒。'),
})

/** The host never sets `schtasks`. Tests pass their own, so that no real Windows task is created or deleted. */
export default function createFeature({ files, publish, schtasks: run = schtasks }: FeatureRuntime & { schtasks?: Schtasks }): Feature {
  return {
    id: 'desktop-session', name: 'Windows 桌面分身', description: '在独立的 Windows 桌面中运行游戏和脚本，不占用主桌面的鼠标、键盘和焦点。桌面分身和定时唤醒仅支持 Windows。',
    component: {
      Config, inject: ['mas.ui', 'mas.database'], provide: ['mas.desktop-session'], async apply(ctx: Context, config: ReturnType<typeof Config>) {
        const session = new WindowsDesktopSession(files.forPlugin('desktop-session'), config, publish, ctx.logger('desktop-session'))
        await session.load()
        ctx.provide('mas.desktop-session', session)
        ctx.effect(() => () => session.close())
        // The power actions still work elsewhere, so the plugin loads and says what does not.
        if (process.platform !== 'win32') {
          ctx.logger('desktop-session').warn(`桌面分身仅支持 Windows，当前系统为 ${process.platform}：执行位置为桌面分身的任务会报错`)
          if (config.wake) ctx.logger('desktop-session').warn(`定时唤醒仅支持 Windows，设置不会生效。${wakeNote}`)
        }
        const countdown = new PowerCountdown({ busy: () => ((ctx.get('mas.scheduler') as Upcoming | undefined)?.activeIds().length ?? 0) > 0,
          log: message => ctx.logger('desktop-session').info(message), warn: message => ctx.logger('desktop-session').warn(message), changed: publish })
        ctx.effect(() => () => countdown.cancel('插件已卸载'))
        const events = ctx as unknown as Events
        const { afterTasks } = config
        if (afterTasks !== 'keep') {
          // Workflows run scripts without a queue, so both the scheduler and the runner have to be idle.
          const idle = new IdleTimer(60_000, () => ((ctx.get('mas.scheduler') as Upcoming | undefined)?.activeIds().length ?? 0) > 0
            || ((ctx.get('mas.runner') as Active | undefined)?.activeRuns().length ?? 0) > 0, () => {
            const label = afterTasks === 'logoff' ? '注销' : '断开'
            void session.endAutomatic(afterTasks).then(ended => { if (ended) ctx.logger('desktop-session').info(`全部任务已结束，已${label}桌面分身`) },
              error => ctx.logger('desktop-session').warn(`${label}桌面分身失败：${error instanceof Error ? error.message : String(error)}`))
          })
          ctx.effect(() => () => idle.stop())
          events.on('mas/run-finished', () => idle.restart())
          events.on('mas/scheduler-idle', () => idle.restart())
        }
        let release: (() => void) | undefined
        const hold = () => { if (config.preventSleep && !release) release = keepAwake(reason => ctx.logger('desktop-session').warn(`无法阻止系统睡眠：${reason}`)) }
        const letGo = () => { release?.(); release = undefined }
        ctx.effect(() => letGo)
        // A run starting means the machine is busy again: no countdown, and sleep stays off until everything is idle.
        events.on('mas/before-script', () => { hold(); countdown.interrupt() })
        events.on('mas/scheduler-idle', event => { letGo(); countdown.begin(!!event.cancelled); void syncWake() })
        events.on('mas/queue-finished', async (event: { queueId: string }) => {
          const queue = await database(ctx).get('queues', event.queueId)
          const values = queue?.extensions?.['desktop-session']
          const action = values?.afterAccomplish
          if (typeof action !== 'string' || !(powerActions as readonly string[]).includes(action)) return
          const delay = Number(values?.afterAccomplishDelay ?? 60)
          countdown.request(action as PowerAction, Number.isFinite(delay) ? Math.max(0, Math.min(3600, delay)) : 60)
        })
        // 同步要多次调用系统计划任务，依次执行，停用时才能在最后一次结束后清理。
        let syncing: Promise<void> = Promise.resolve()
        let stopped = false
        function syncWake() {
          return syncing = syncing.then(async () => {
            if (stopped) return
            const scheduler = ctx.get('mas.scheduler') as Upcoming | undefined
            if (!config.wake || !scheduler) return
            try { await syncWakeTasks(wakeTimes((await scheduler.upcoming()).map(item => item.at), new Date(), config.wakeLeadMinutes), run) }
            catch (error) { ctx.logger('desktop-session').warn(`同步唤醒任务失败：${error instanceof Error ? error.message : String(error)}`) }
          })
        }
        if (config.wake && wakeSupported()) {
          void syncWake()
          const timer = setInterval(() => void syncWake(), 15 * 60_000)
          timer.unref()
          // 等清理做完再返回，热重载时才不会删掉新实例刚创建的任务。
          ctx.effect(() => async () => {
            stopped = true
            clearInterval(timer)
            await syncing
            await clearWakeTasks(run).catch(error => ctx.logger('desktop-session').warn(`清理唤醒任务失败：${error instanceof Error ? error.message : String(error)}`))
          })
        }
        // Where the queue editor exists, let each queue choose what happens to the machine afterwards.
        ctx.inject(['mas.queue-extensions'], scope => {
          const registry = scope.get('mas.queue-extensions') as unknown as QueueExtensions
          const options = powerActions.filter(action => powerSupported(action)).map(action => ({ label: powerLabels[action], value: action }))
          const fields: QueueExtensionField[] = [
            { key: 'afterAccomplish', label: '队列完成后', kind: 'select', options, default: 'NoAction', section: '电源',
              hint: '所有队列都结束后，倒计时结束执行。倒计时内有任务开始或被取消则不会执行。' },
            { key: 'afterAccomplishDelay', label: '倒计时（秒）', kind: 'number', min: 0, max: 3600, default: 60, section: '电源' },
          ]
          scope.effect(() => registry.register('desktop-session', fields))
        })
        const tab = '状态与操作'
        const dialog = true as const
        const actions = process.platform === 'win32' ? [
          { type: 'form' as const, tab, dialog, title: '开通桌面分身', text: '在运行 MASuzuran 的电脑上操作：确认一次 Windows 管理员提示，再输入一次 Windows 密码。密码验证后加密保存在本机，之后的任务自动登录分身。',
            action: 'desktop-session.setup', submitLabel: '开通桌面分身', fields: [] },
          { type: 'form' as const, tab, dialog, title: '打开预览', text: '关闭或最小化预览窗口后，分身继续在后台运行。', action: 'desktop-session.connect', submitLabel: '打开预览', fields: [] },
          { type: 'form' as const, tab, dialog, title: '断开连接', text: '分身内的程序保留，但画面停止更新。', action: 'desktop-session.disconnect', submitLabel: '断开连接', fields: [] },
          { type: 'form' as const, tab, dialog, title: '注销分身', action: 'desktop-session.logoff', submitLabel: '注销桌面分身',
            fields: [{ key: 'confirmed', label: '关闭该分身内的程序并注销', kind: 'boolean' as const },
              { key: 'foreign', label: '分身由其他程序创建时也注销', kind: 'boolean' as const }] },
          { type: 'form' as const, tab, dialog, title: '重新检查环境', action: 'desktop-session.check', submitLabel: '重新检查', fields: [] },
          { type: 'form' as const, tab, dialog, title: '重新验证密码', text: '修改过 Windows 密码后，在这里重新验证。', action: 'desktop-session.password', submitLabel: '重新验证密码', fields: [] },
          { type: 'form' as const, tab, dialog, title: '停用桌面分身', text: '删除保存的密码，并恢复开通前的系统设置。', action: 'desktop-session.restore', submitLabel: '停用桌面分身',
            fields: [{ key: 'confirmed', label: '删除密码并恢复系统设置', kind: 'boolean' as const }] },
          { type: 'table' as const, tab, title: '环境检查', query: 'desktop-session.checks',
            columns: [{ key: 'label', label: '项目' }, { key: 'state', label: '结果' }, { key: 'detail', label: '说明' }] },
        ] : []
        ui(ctx).panel(ctx, 'desktop-session-power', [
          { type: 'metrics', title: '电源与唤醒', query: 'desktop-session.power' },
          { type: 'form', title: '取消待执行的电源动作', action: 'desktop-session.power-cancel', submitLabel: '取消电源动作', fields: [] },
        ], {
          'desktop-session.power': () => {
            const state = countdown.state()
            const queued = countdown.queued()
            return [
              { label: '待执行动作', value: state ? powerLabels[state.action] : queued === 'NoAction' ? '无' : powerLabels[queued],
                detail: state ? `将在 ${new Date(state.endsAt).toLocaleTimeString()} 执行` : queued === 'NoAction' ? undefined : '等待所有队列结束' },
              { label: '运行时阻止睡眠', value: config.preventSleep ? '开启' : '关闭' },
              { label: '定时唤醒', value: !config.wake ? '关闭' : wakeSupported() ? `开启（提前 ${config.wakeLeadMinutes} 分钟）` : '本系统不支持', detail: wakeSupported() ? undefined : wakeNote },
            ]
          },
        }, { 'desktop-session.power-cancel': () => countdown.cancel('用户取消') })
        ui(ctx).panel(ctx, 'desktop-session', [{ type: 'metrics', tab, title: 'Windows 桌面分身', query: 'desktop-session.status' }, ...actions], {
          'desktop-session.status': () => {
            const state = session.status()
            const mode = !state.supported ? '仅支持 Windows' : state.step ? '正在开通' : state.connected ? '已连接' : state.opening ? '正在连接' : '未连接'
            const password = { missing: '未保存', rejected: '已失效', saved: '已保存' }[state.password]
            return [{ label: '分身连接', value: mode, detail: state.step || state.error || (!state.connected && state.password === 'saved' ? '任务开始时自动连接' : undefined) },
              ...(state.supported ? [{ label: 'Windows 密码', value: password, detail: state.password === 'rejected' ? '请重新验证密码' : undefined }] : []),
              ...(state.sessionId ? [{ label: '分身会话', value: state.sessionId, detail: '活动运行 ' + state.active }] : [])]
          },
          'desktop-session.checks': () => session.checks().map(item => ({ label: item.label, state: item.ok ? '通过' : item.repairable ? '可自动修复' : '需要处理', detail: item.detail })),
        }, {
          // Someone has to answer two prompts, so the console only follows the progress.
          'desktop-session.setup': () => { void session.setup().catch(error => ctx.logger('desktop-session').warn(`开通桌面分身失败：${error instanceof Error ? error.message : String(error)}`)) },
          'desktop-session.check': async () => { await session.check() },
          'desktop-session.password': () => session.verifyPassword(),
          'desktop-session.restore': async input => {
            if (input.confirmed !== true) throw new Error('请确认停用桌面分身')
            await session.restoreSettings()
            await session.forgetPassword()
          },
          'desktop-session.connect': () => session.connect(),
          'desktop-session.disconnect': () => session.disconnect(),
          'desktop-session.logoff': input => {
            if (input.confirmed !== true) throw new Error('请确认注销桌面分身')
            return session.logoff(input.foreign === true)
          },
        })
      },
    },
  }
}
