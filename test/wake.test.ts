import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { Context } from 'cordis'
import createFeature from '../src/index.ts'

const windows = { skip: process.platform !== 'win32' && '定时唤醒仅支持 Windows' }
const directory = mkdtempSync(join(tmpdir(), 'masc-desktop-session-test-'))
after(() => rmSync(directory, { recursive: true, force: true }))
const tick = () => new Promise(resolve => setTimeout(resolve, 20))
const own = '\\AUTO-MASC\\Wake\\'
const cancelled = () => ({ at: new Date().toISOString(), cancelled: true })

/** An in-memory task scheduler. `hold` stops the next matching command until it is released. */
function fakeTasks(initial: string[] = []) {
  const tasks = new Set(initial)
  const calls: string[] = []
  const refused = new Set<string>()
  let running = 0
  let gate: { command: string; reached: () => void; wait: Promise<void> } | undefined
  return {
    tasks, calls, refused, running: () => running,
    hold(command: string) {
      const reached = Promise.withResolvers<void>(), wait = Promise.withResolvers<void>()
      gate = { command, reached: reached.resolve, wait: wait.promise }
      return { reached: reached.promise, release: wait.resolve }
    },
    async run(args: string[]) {
      running++
      try {
        const [command] = args, name = args[args.indexOf('/TN') + 1]
        calls.push(command)
        if (gate?.command === command) { const held = gate; gate = undefined; held.reached(); await held.wait }
        await new Promise(resolve => setImmediate(resolve))
        if (command === '/Query') return { code: 0, out: [...tasks].map(item => `"${item}","N/A","Ready"`).join('\r\n') }
        if (command === '/Delete') return refused.has(name) || !tasks.delete(name) ? { code: 1, out: '拒绝访问。' } : { code: 0, out: '' }
        tasks.add(name)
        return { code: 0, out: '' }
      } finally { running-- }
    },
  }
}

function start(fake: ReturnType<typeof fakeTasks>, config: object = {}) {
  const root = new Context()
  const warnings: string[] = []
  const at = [60, 120, 180].map(minutes => ({ at: new Date(Date.now() + minutes * 60_000).toISOString() }))
  root.provide('mas.ui', { panel() {} })
  root.provide('mas.database', {})
  root.provide('mas.scheduler', { upcoming: async () => at, activeIds: () => [] })
  root.logger.exporter({ export(message: { type: string; args: unknown[] }) { if (message.type === 'warn' || message.type === 'error') warnings.push(message.args.map(String).join(' ')) } })
  // Only the runtime parts this plugin uses. An empty directory: no saved password and no session of our own.
  const files = { forPlugin: () => ({ data: async () => directory, work: async () => directory }) }
  const { component } = createFeature({ files, publish() {}, schtasks: fake.run } as unknown as Parameters<typeof createFeature>[0])
  const load = () => root.plugin(component, { wake: true, preventSleep: false, ...config })
  return { root, warnings, load }
}
const mine = (fake: ReturnType<typeof fakeTasks>) => [...fake.tasks].filter(name => name.startsWith(own))
async function created(fake: ReturnType<typeof fakeTasks>, warnings: string[]) {
  for (let left = 200; mine(fake).length < 3; left--) {
    assert.ok(left > 0, '唤醒任务没有创建：' + JSON.stringify({ calls: fake.calls, tasks: [...fake.tasks], warnings }))
    await tick()
  }
}
const temporary = async () => (await readdir(tmpdir())).filter(name => name.startsWith('masc-wake-')).sort()

test('停用时删除已创建的唤醒任务，不碰其他任务', windows, async () => {
  const fake = fakeTasks(['\\Other\\Task', '\\AUTO-MASC\\Elsewhere'])
  const { load, warnings } = start(fake)
  const fork = load()
  await fork
  await created(fake, warnings)
  await fork.dispose()
  assert.deepEqual([...fake.tasks], ['\\Other\\Task', '\\AUTO-MASC\\Elsewhere'])
  assert.equal(fake.running(), 0)
  assert.deepEqual(warnings, [])
})

for (const command of ['/Query', '/Create', '/Delete']) test(`同步停在 ${command} 时停用，等它结束后清理干净`, windows, async () => {
  const before = await temporary()
  const fake = fakeTasks([own + 'old'])
  const held = fake.hold(command)
  const { load, root, warnings } = start(fake)
  const fork = load()
  await held.reached
  // More syncs are queued behind the held one; none of them may run after the stop.
  root.emit('mas/scheduler-idle', cancelled())
  root.emit('mas/scheduler-idle', cancelled())
  let stopped = false
  const disposing = Promise.resolve(fork.dispose()).then(() => { stopped = true })
  await tick()
  assert.equal(stopped, false)
  held.release()
  await disposing
  assert.deepEqual(mine(fake), [])
  assert.equal(fake.running(), 0)
  const calls = fake.calls.length
  root.emit('mas/scheduler-idle', cancelled())
  await tick()
  assert.equal(fake.calls.length, calls)
  assert.deepEqual(await temporary(), before)
  assert.deepEqual(warnings, [])
})

test('停用后立即重新启用，新实例的任务不会被删掉', windows, async () => {
  const fake = fakeTasks()
  const { load, warnings } = start(fake)
  const first = load()
  await first
  await created(fake, warnings)
  await first.dispose()
  const second = load()
  await second
  await created(fake, warnings)
  await tick()
  assert.equal(mine(fake).length, 3)
  await second.dispose()
  assert.deepEqual(mine(fake), [])
})

test('Windows 拒绝删除时写入日志，其余任务仍被删除', windows, async () => {
  const fake = fakeTasks()
  const { load, warnings } = start(fake)
  const fork = load()
  await fork
  await created(fake, warnings)
  const [kept] = mine(fake)
  fake.refused.add(kept)
  await fork.dispose()
  assert.deepEqual(mine(fake), [kept])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /清理唤醒任务失败/)
  assert.ok(warnings[0].includes(kept))
})

test('未开启定时唤醒时不调用计划任务', windows, async () => {
  const fake = fakeTasks()
  const { load } = start(fake, { wake: false })
  const fork = load()
  await fork
  await tick()
  await fork.dispose()
  assert.deepEqual(fake.calls, [])
})
