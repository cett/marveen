// The heartbeat agent's Kanban one-liner, run for real: the python -c command the scaffold prescribes is executed against a
// stub dashboard that serves a summary payload, and its printed lines are checked. The task-run counts and the system block
// must be PRINTED (the agent copies what it sees), a missing field must print as MISSING (the agent then writes "nincs adat").
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderHeartbeatClaudeMd } from '../web/heartbeat-agent-scaffold.js'

let payload: Record<string, unknown> = {}
let server: Server
let origin: string
let installDir: string

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  origin = `http://127.0.0.1:${port}`
  installDir = mkdtempSync(join(tmpdir(), 'hb-oneliner-'))
  mkdirSync(join(installDir, 'scripts', 'hooks'), { recursive: true })
  // the one-liner imports agent_token from the install's hooks: a stub with no token, no network
  writeFileSync(join(installDir, 'scripts', 'hooks', 'agent_token.py'), 'def auth_headers(agent_id=None, install=None, **kw):\n    return {}\n')
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

/** The one-liner as the scaffold prints it: the python -c line of the Kanban section, with the stub origin and install. */
function oneLiner(): string {
  const md = renderHeartbeatClaudeMd({
    ownerName: 'Test', botName: 'Bot', mainAgentId: 'main-agent', storeDir: join(installDir, 'store'),
    dashboardOrigin: origin, calendarAccount: '', installDir,
  })
  const line = md.split('\n').find((l) => /^\s+python3 -c "/.test(l))
  if (!line) throw new Error('the Kanban one-liner is not in the rendered prompt')
  const trimmed = line.trim()
  return trimmed.slice('python3 -c "'.length, trimmed.lastIndexOf('"'))
}

// Async on purpose: the stub dashboard runs in this process, so a blocking spawn would starve it.
function runWith(body: Record<string, unknown>): Promise<{ status: number; stdout: string; stderr: string }> {
  payload = body
  return new Promise((resolve) => {
    execFile('python3', ['-c', oneLiner()], { encoding: 'utf-8', timeout: 20000 }, (err, stdout, stderr) => {
      const status = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0
      resolve({ status, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

const COUNTS = { urgent: 1, in_progress: 2, waiting: 280, planned: 305, new_hot_memories_1h: 4 }
const CARD = { id: 'U1', title: 'urgent card', status: 'in_progress', priority: 'urgent', assignee: null }

import { spawnSync } from 'node:child_process'
// The one-liner is run by a real python3: without one the cells cannot run, and they are skipped, not failed.
const HAS_PYTHON3 = spawnSync('python3', ['--version']).status === 0
if (!HAS_PYTHON3 && process.env.CI) throw new Error('python3 is required by the one-liner cells in CI: a missing interpreter is a failure, not a skip')

describe.skipIf(!HAS_PYTHON3)('the Kanban one-liner prints what the agent is told to report', () => {
  it('a privileged payload prints the task-run counts and the system block', async () => {
    const r = await runWith({
      counts: { ...COUNTS, task_runs_1h: { fired: 3, giveup: 1 } },
      system: { backend: 'pg', db_size_mb: 551.6, db_warning: false, warn_mb: 3072 },
      urgent: [CARD], waiting: [], waiting_shown: 0,
    })
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('COUNTS urgent=1 in_progress=2 waiting=280 planned=305 new_hot_memories_1h=4')
    expect(r.stdout).toContain('TASK_RUNS_1H {"fired": 3, "giveup": 1}')
    expect(r.stdout).toContain('SYSTEM backend=pg db_size_mb=551.6 db_warning=False warn_mb=3072')
    expect(r.stdout).toContain('URGENT U1 urgent card')
  })

  it('a system block that is over its warning size prints db_warning=True (the warning branch of the prescribed command)', async () => {
    const r = await runWith({
      counts: { ...COUNTS, task_runs_1h: { fired: 0, giveup: 0 } },
      system: { backend: 'pg', db_size_mb: 3100, db_warning: true, warn_mb: 3072 },
      urgent: [], waiting: [], waiting_shown: 0,
    })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('SYSTEM backend=pg db_size_mb=3100 db_warning=True warn_mb=3072')
  })

  it('a payload without the privileged fields prints MISSING for them, and still runs to the end', async () => {
    const r = await runWith({ counts: COUNTS, urgent: [CARD], waiting: [], waiting_shown: 0 })
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('TASK_RUNS_1H MISSING')
    expect(r.stdout).toContain('SYSTEM backend=MISSING db_size_mb=MISSING')
    expect(r.stdout).toContain('URGENT U1 urgent card')
  })

  it('a null size prints as null, not as a number the agent could copy as a measurement', async () => {
    const r = await runWith({ counts: { ...COUNTS, task_runs_1h: {} }, system: { backend: 'sqlite', db_size_mb: null }, urgent: [], waiting: [] })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('TASK_RUNS_1H {}')
    expect(r.stdout).toContain('SYSTEM backend=sqlite db_size_mb=None')
  })

  it('the prescribed command names both fields, so a reader of the prompt looks for them in the output', () => {
    expect(oneLiner()).toContain("'TASK_RUNS_1H'")
    expect(oneLiner()).toContain("'SYSTEM")
  })
})
