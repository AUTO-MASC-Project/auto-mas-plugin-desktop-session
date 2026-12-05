import type { Context } from 'cordis'
import { WindowsDesktopSession } from './lib/desktop-session.ts'
import { ui, type Feature, type FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { Schema } from '@auto-mas/plugin-sdk/server/schema'

const Config = Schema.object({
  password: Schema.string().role('secret').default('').description('可选的当前 Windows 帐户密码。留空时使用 Windows 本身的子会话登录。'),
  width: Schema.natural().min(640).max(3840).default(1280).description('分身桌面宽度。'),
  height: Schema.natural().min(480).max(2160).default(720).description('分身桌面高度。'),
})

export default function createFeature({ files, publish }: FeatureRuntime): Feature {
  return {
    id: 'desktop-session', name: 'Windows 桌面分身', description: '打开当前 Windows 用户的子会话预览，并在其中运行通用和 MaaFramework 托管。',
    component: {
      Config, inject: ['mas.ui'], provide: ['mas.desktop-session'], apply(ctx: Context, config: ReturnType<typeof Config>) {
        const session = new WindowsDesktopSession(files.forPlugin('desktop-session'), config, publish)
        ctx.provide('mas.desktop-session', session)
        ctx.effect(() => () => session.close())
        const actions = process.platform === 'win32' ? [
          { type: 'form' as const, title: '检查 Windows 子会话', action: 'desktop-session.inspect', submitLabel: '检查系统状态', fields: [], result: true },
          { type: 'form' as const, title: '打开分身预览', action: 'desktop-session.connect', submitLabel: '连接并打开预览', fields: [] },
          { type: 'form' as const, title: '断开分身', action: 'desktop-session.disconnect', submitLabel: '断开预览连接', fields: [] },
          { type: 'form' as const, title: '注销分身', action: 'desktop-session.logoff', submitLabel: '注销桌面分身',
            fields: [{ key: 'confirmed', label: '关闭该分身内的程序并注销', kind: 'boolean' }] },
        ] : []
        ui(ctx).panel(ctx, 'desktop-session', [{ type: 'metrics', title: 'Windows 桌面分身', query: 'desktop-session.status' }, ...actions], {
          'desktop-session.status': () => {
            const state = session.status()
            const mode = !state.supported ? '仅适用于 Windows' : state.connected ? '已连接' : state.opening ? '正在连接' : '未连接'
            return [{ label: '分身连接', value: mode, detail: state.error || undefined },
              ...(state.sessionId ? [{ label: '分身会话', value: state.sessionId, detail: '活动运行 ' + state.active }] : [])]
          },
        }, {
          'desktop-session.inspect': () => session.inspect(),
          'desktop-session.connect': () => session.connect(),
          'desktop-session.disconnect': () => session.disconnect(),
          'desktop-session.logoff': input => {
            if (input.confirmed !== true) throw new Error('请确认注销桌面分身')
            return session.logoff()
          },
        })
      },
    },
  }
}
