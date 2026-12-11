import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runPreCheck } from '../web/schedule-runner.js'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'

// runPreCheck runs the operator's pre-check script. Three installed scripts
// curl the dashboard's own API, so the script must run OFF the event loop:
// a synchronous spawn froze the process that had to answer the curl, the
// loop sat blocked until the 10 s timeout, and every pg timer and HTTP
// request in the dashboard expired together (the hourly freeze).

function makeTask(preCheck: string): ScheduledTask {
  return {
    name: 'precheck-async-test',
    description: 'test',
    prompt: 'test',
    schedule: '* * * * *',
    enabled: true,
    preCheck,
  } as ScheduledTask
}

const dirs: string[] = []
const servers: Server[] = []
const pids: number[] = []

function scriptDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'precheck-async-'))
  dirs.push(dir)
  return dir
}

function writeScript(dir: string, body: string): string {
  const file = join(dir, 'pre-check.sh')
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 })
  return file
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitDead(pid: number, withinMs: number): Promise<boolean> {
  const until = Date.now() + withinMs
  while (Date.now() < until) {
    if (!alive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !alive(pid)
}

afterEach(() => {
  for (const pid of pids.splice(0)) {
    try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
  }
  for (const s of servers.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('runPreCheck does not block the event loop', () => {
  it('a script that curls a server in this same process gets its answer (the self-call deadlock)', async () => {
    const server = createServer((_req, res) => res.end('ok'))
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    const dir = scriptDir()
    // --max-time keeps a regression (sync spawn, server cannot answer) from
    // hanging the cell for the full 10 s pre-check timeout.
    const file = writeScript(dir, `curl -s --max-time 4 http://127.0.0.1:${port}/ || true`)
    const started = Date.now()
    const result = await runPreCheck(makeTask(file))
    expect(result).toEqual({ skip: false, prefix: 'ok' })
    expect(Date.now() - started).toBeLessThan(3_500)
  }, 20_000)

  it('keeps the loop ticking while the script sleeps (max lag well under the script duration)', async () => {
    const dir = scriptDir()
    const file = writeScript(dir, 'sleep 2\necho done')
    let last = Date.now()
    let maxGap = 0
    const tick = setInterval(() => {
      const now = Date.now()
      maxGap = Math.max(maxGap, now - last)
      last = now
    }, 50)
    try {
      const result = await runPreCheck(makeTask(file))
      expect(result).toEqual({ skip: false, prefix: 'done' })
      // Let the first tick after the call land before measuring: a blocked
      // loop only shows its gap in the tick that follows the block.
      await new Promise((r) => setTimeout(r, 150))
    } finally {
      clearInterval(tick)
    }
    expect(maxGap).toBeLessThan(1_000)
  }, 20_000)
})

describe('runPreCheck timeout and bounded output', () => {
  it('a hung script is cut off at timeoutMs: fail open, and the script and its child are gone', async () => {
    const dir = scriptDir()
    const pidFile = join(dir, 'bash.pid')
    const childFile = join(dir, 'child.pid')
    const file = writeScript(
      dir,
      `echo $$ > "${pidFile}"\nsleep 30 &\necho $! > "${childFile}"\nwait`,
    )
    const started = Date.now()
    const result = await runPreCheck(makeTask(file), { timeoutMs: 500 })
    const elapsed = Date.now() - started
    for (const f of [pidFile, childFile]) {
      if (existsSync(f)) pids.push(Number(readFileSync(f, 'utf-8').trim()))
    }
    expect(result).toEqual({ skip: false })
    expect(elapsed).toBeLessThan(3_000)
    expect(pids.length).toBe(2)
    // The kill is by process group: the sleeping grandchild must not survive
    // its parent (it would otherwise keep the stdio pipes open for 30 s).
    for (const pid of pids) expect(await waitDead(pid, 2_000)).toBe(true)
  }, 20_000)

  it('output past the cap fails open instead of buffering without bound', async () => {
    const dir = scriptDir()
    const file = writeScript(dir, 'head -c 3000000 /dev/zero | tr "\\0" "a"')
    const result = await runPreCheck(makeTask(file))
    expect(result).toEqual({ skip: false })
  }, 20_000)
})

describe('runPreCheck keeps its fail-open contract', () => {
  it('a path bash cannot run as a script (a directory) fails open with no prefix', async () => {
    const dir = scriptDir()
    const result = await runPreCheck(makeTask(dir))
    expect(result.skip).toBe(false)
    expect(result.prefix).toBeUndefined()
  })
})
