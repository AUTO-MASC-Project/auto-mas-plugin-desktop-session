import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Windows Task Scheduler folder that holds every wake task this plugin owns. Anything else there is never touched. */
const folder = '\\AUTO-MASC\\Wake'
const maxTasks = 5

/** Windows only. `syncWakeTasks` throws elsewhere. */
export const wakeSupported = (platform: NodeJS.Platform = process.platform) => platform === 'win32'
export const wakeNote = 'Linux 与 macOS 唤醒电脑需要 root 权限（rtcwake / pmset schedule），本插件不做，请改用系统自带的计划唤醒。'

/** Runs schtasks.exe with the given arguments and resolves once it has exited. Tests pass their own, so no real task is touched. */
export type Schtasks = (args: string[]) => Promise<{ code: number | null; out: string }>

export const schtasks: Schtasks = args => {
  return new Promise((resolve, reject) => {
    const child = spawn('schtasks.exe', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { out += chunk })
    child.once('error', reject)
    child.once('close', code => resolve({ code, out }))
    child.stdin.end()
  })
}

const pad = (value: number) => String(value).padStart(2, '0')
const local = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:00`

/** One-shot task that wakes the machine and then does nothing. Pure, so it can be checked without Windows. */
export function wakeTaskXml(at: Date): string {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><TimeTrigger><StartBoundary>${local(at)}</StartBoundary><Enabled>true</Enabled></TimeTrigger></Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <WakeToRun>true</WakeToRun>
    <ExecutionTimeLimit>PT1M</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>cmd.exe</Command><Arguments>/c exit 0</Arguments></Exec></Actions>
</Task>`
}

/** Times to wake at: lead minutes before each upcoming start, future only, merged when within one lead of each other. */
export function wakeTimes(starts: string[], now: Date, leadMinutes: number): Date[] {
  const times: Date[] = []
  for (const start of [...starts].sort()) {
    const at = new Date(new Date(start).getTime() - leadMinutes * 60_000)
    if (!(at.getTime() > now.getTime())) continue
    const last = times.at(-1)
    if (last && at.getTime() - last.getTime() < leadMinutes * 60_000) continue
    times.push(at)
    if (times.length >= maxTasks) break
  }
  return times
}

/** Replaces our scheduled wake tasks with ones matching the given times. Throws when Windows refuses, after trying every task. */
export async function syncWakeTasks(times: Date[], run: Schtasks = schtasks): Promise<void> {
  if (!wakeSupported()) throw new Error(wakeNote)
  const listing = await run(['/Query', '/FO', 'CSV', '/NH'])
  const stale = new Set([...listing.out.matchAll(/"(\\AUTO-MASC\\Wake\\[^"]+)"/gu)].map(match => match[1]))
  const left: string[] = []
  for (const name of stale) {
    const deleted = await run(['/Delete', '/TN', name, '/F'])
    if (deleted.code) left.push(`${name}（${deleted.out.trim()}）`)
  }
  if (times.length) await createWakeTasks(times, run)
  if (left.length) throw new Error(`未能删除唤醒任务：${left.join('、')}`)
}

async function createWakeTasks(times: Date[], run: Schtasks) {
  const directory = await mkdtemp(join(tmpdir(), 'masc-wake-'))
  try {
    for (const [index, at] of times.entries()) {
      const file = join(directory, `${index}.xml`)
      // schtasks only reads UTF-16 XML.
      await writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(wakeTaskXml(at), 'utf16le')]))
      const created = await run(['/Create', '/TN', `${folder}\\${local(at).replace(/[:T]/gu, '-')}`, '/XML', file, '/F'])
      if (created.code) throw new Error(`创建唤醒任务失败：${created.out.trim()}`)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
}

export async function clearWakeTasks(run: Schtasks = schtasks) { if (wakeSupported()) await syncWakeTasks([], run) }

/**
 * Keeps the machine from sleeping while queues run. Windows asks for it through a helper that holds the execution
 * state for as long as it lives, macOS uses caffeinate, Linux uses systemd-inhibit. macOS and Linux are best effort and not exercised.
 * `failed` is called when the helper is missing or ends early, because sleep is then allowed. Release by calling the returned function.
 */
export function keepAwake(failed: (reason: string) => void, platform: NodeJS.Platform = process.platform): () => void {
  let child: ChildProcess
  if (platform === 'win32') {
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held by the thread that set it, so the helper loops forever.
    const script = "Add-Type -Namespace M -Name K -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);';"
      + '[M.K]::SetThreadExecutionState(0x80000001) | Out-Null; while ($true) { Start-Sleep -Seconds 3600 }'
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: 'ignore' })
  } else if (platform === 'darwin') child = spawn('caffeinate', ['-i'], { stdio: 'ignore' })
  else child = spawn('systemd-inhibit', ['--what=sleep', '--who=MASuzuran', '--why=queue running', 'sleep', 'infinity'], { stdio: 'ignore' })
  let done = false
  const fail = (reason: string) => { if (!done) { done = true; failed(reason) } }
  child.once('error', error => fail(error.message))
  child.once('close', code => fail(`${child.spawnfile} 提前退出（${code}）`))
  return () => { done = true; child.kill() }
}
