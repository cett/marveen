// End to end: a task whose author may no longer write schedules is skipped by the REAL tick, a signed-in admin adopts it
// through the REAL route, and the next tick runs it. Real database, real route, real runner; only the edges are
// mocked (the agent session, the command runner, Telegram, the tenant orphan check). The positive pair is the same
// task with an active author, so a gate that never fires would not be green here.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { RouteContext } from '../web/routes/types.js'

// HOME and MARVEEN_STORE_DIR are read when the modules load (the store dir, the scheduled-tasks dir), so they point
// into a temp directory before any import of the code under test runs.
const { tmp, prevHome, prevStore } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  const tmp: string = mkdtempSync(join(tmpdir(), 'sched-adopt-tick-'))
  const prevHome = process.env['HOME']
  const prevStore = process.env['MARVEEN_STORE_DIR']
  process.env['HOME'] = tmp
  process.env['MARVEEN_STORE_DIR'] = join(tmp, 'store')
  return { tmp, prevHome, prevStore }
})

vi.mock('../config.js', async (orig) => ({
  ...(await orig<typeof import('../config.js')>()),
  TELEGRAM_BOT_TOKEN: 'test-token',
  ALLOWED_CHAT_ID: '1',
  MAIN_AGENT_ID: 'main-agent',
  currentBotName: () => 'Main',
}))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
vi.mock('../web/telegram.js', () => ({
  sendTelegramMessage: vi.fn(() => Promise.resolve()),
  sendTelegramPhoto: vi.fn(() => Promise.resolve()),
}))
vi.mock('../web/command-task.js', () => ({ runCommandTask: vi.fn() }))
vi.mock('../web/schedule-tenant.js', async (orig) => ({
  ...(await orig<typeof import('../web/schedule-tenant.js')>()),
  createPairOrphanChecker: () => () => Promise.resolve(false),
}))
vi.mock('../web/agent-process.js', () => ({
  agentSessionName: (name: string) => `agent-${name}`,
  isAgentRunning: () => true,
  isSessionReadyForPrompt: vi.fn(() => Promise.resolve(true)),
  sendPromptToSession: vi.fn(() => 'sent'),
  startAgentProcess: vi.fn(() => ({ ok: false, error: 'tmux unavailable' })),
  sessionExistsOnHost: () => true,
  capturePane: () => null,
  sendEnterToSession: vi.fn(),
  clearStaleParkedInput: vi.fn(() => Promise.resolve(true)),
}))

import * as dbMod from '../db.js'
import * as route from '../web/routes/schedules.js'
import * as procMock from '../web/agent-process.js'
import * as cmdMock from '../web/command-task.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

// The runner keeps state in memory (tracked injections, one-shot alert sets), so every test loads its own copy of it.
// Only the runner is loaded anew: a `vi.resetModules()` would also hand it a second db layer, without the test database.
let runner: typeof import('../web/schedule-runner.js')
let runnerCopy = 0
let ownerId: number
let departedId: number

const FIRST = new Date('2026-10-26T10:30:00.000Z')
const SECOND = new Date('2026-10-26T11:00:00.000Z')
const FIRST_TICK_DELAY_MS = 5_000
const human = { role: 'admin', tenantId: null, auth: { kind: 'session', user: 'owner' } }

beforeEach(async () => {
  // a clean disk for every test, as a clean database
  for (const dir of ['.claude', 'store']) rmSync(join(tmp, dir), { recursive: true, force: true })
  vi.stubEnv('SCHEDULER_TZ', 'Europe/Budapest')
  const spec = `../web/schedule-runner.js?copy=${++runnerCopy}`
  const previous = runner
  runner = await import(/* @vite-ignore */ spec)
  // the guard of the line above: the same module again would carry the previous test's in-memory state
  expect(runner).not.toBe(previous)

  ownerId = (await dbMod.createDashboardUser('owner', 'hash-a')).id
  departedId = (await dbMod.createDashboardUser('departed-admin', 'hash-b')).id
  await dbx.run("UPDATE dashboard_users SET role = 'admin' WHERE id IN (?, ?)", ownerId, departedId)

  const base = { description: 'Half-hourly', prompt: 'Do the thing', schedule: '*/30 * * * *', enabled: true, skip_if_busy: false, force_send: false, tenant_id: 'default', status: 'live' as const }
  await dbMod.upsertSchedule('e2e-task', { ...base, agent: 'agent-a', type: 'task', author: { userId: departedId, label: 'departed-admin' }, activation: { by: 'owner', at: 1000 } })
  await dbMod.upsertSchedule('e2e-cmd', { ...base, agent: 'agent-a', type: 'command', command: 'echo hi', author: { userId: departedId, label: 'departed-admin' }, activation: { by: 'owner', at: 1000 } })

  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(FIRST)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

afterAll(() => {
  if (prevHome === undefined) delete process.env['HOME']; else process.env['HOME'] = prevHome
  if (prevStore === undefined) delete process.env['MARVEEN_STORE_DIR']; else process.env['MARVEEN_STORE_DIR'] = prevStore
  rmSync(tmp, { recursive: true, force: true })
})

/** Starts the runner at `when` and waits for its first tick to finish: the liveness stamp is written after the scan. */
async function tickAt(when: Date): Promise<void> {
  vi.setSystemTime(when)
  const stop = runner.startScheduleRunner()
  await vi.advanceTimersByTimeAsync(FIRST_TICK_DELAY_MS)
  // not an exact time: the tick reads the clock after its first query, and waiting moves the fake clock on
  await vi.waitFor(() => expect(runner.loadLastTickMs()).toBeGreaterThanOrEqual(when.getTime() + FIRST_TICK_DELAY_MS), { timeout: 10_000, interval: 20 })
  clearInterval(stop)
}

async function adopt(name: string, who: object = human): Promise<{ status: number }> {
  const req = Readable.from([]) as unknown as Readable & { method: string; headers: Record<string, string> }
  req.method = 'POST'
  req.headers = {}
  const out = { status: 200 }
  const res = { writeHead(s: number) { out.status = s }, setHeader() {}, end() {} }
  const url = new URL(`http://localhost:3420/api/schedules/${name}/adopt`)
  await route.tryHandleSchedules({ req, res, path: url.pathname, method: 'POST', url, ...who } as unknown as RouteContext)
  return out
}

const taskRuns = async (name: string): Promise<string[]> =>
  (await dbx.all<{ status: string }>('SELECT status FROM task_runs WHERE name = ? ORDER BY id', name)).map(r => r.status)
const injections = (): number => vi.mocked(procMock.sendPromptToSession).mock.calls.length
const commandRuns = (): string[] => vi.mocked(cmdMock.runCommandTask).mock.calls.map(c => (c[0] as { name: string }).name)
const disable = async (id: number): Promise<void> => { await dbx.run('UPDATE dashboard_users SET disabled = 1 WHERE id = ?', id) }

describe('a departed author, an adopt and the next tick', () => {
  it('positive pair first: while the author is active the same tasks run', async () => {
    await tickAt(FIRST)
    expect(injections()).toBe(1)
    expect(commandRuns()).toEqual(['e2e-cmd'])
    expect((await taskRuns('e2e-task')).filter(s => s.startsWith('skipped_author_'))).toEqual([])
    expect((await taskRuns('e2e-cmd')).filter(s => s.startsWith('skipped_author_'))).toEqual([])
  })

  it('inactive author: skipped; adopt; the next tick runs it, for the prompt task and the command task alike', async () => {
    await disable(departedId)
    await tickAt(FIRST)
    expect(injections()).toBe(0)
    expect(commandRuns()).toEqual([])
    expect(await taskRuns('e2e-task')).toContain('skipped_author_inactive')
    expect(await taskRuns('e2e-cmd')).toContain('skipped_author_inactive')

    // the screen shows the state, the admin takes the tasks over
    expect((await adopt('e2e-task')).status).toBe(200)
    expect((await adopt('e2e-cmd')).status).toBe(200)
    expect((await dbMod.getScheduleFromDb('e2e-task'))!.author_user_id).toBe(ownerId)

    vi.clearAllMocks()
    await tickAt(SECOND)
    expect(injections()).toBe(1)
    expect(commandRuns()).toEqual(['e2e-cmd'])
    expect((await taskRuns('e2e-task')).filter(s => s === 'skipped_author_inactive')).toHaveLength(1)
  })

  it('adopting one task does not release the other task of the same departed author', async () => {
    await disable(departedId)
    await tickAt(FIRST)
    expect((await adopt('e2e-task')).status).toBe(200)
    vi.clearAllMocks()
    await tickAt(SECOND)
    expect(injections()).toBe(1)
    expect(commandRuns()).toEqual([])
    expect((await taskRuns('e2e-cmd')).filter(s => s === 'skipped_author_inactive')).toHaveLength(2)
  })

  it('a refused adopt (a token) changes nothing: the next tick still skips', async () => {
    await disable(departedId)
    await tickAt(FIRST)
    expect((await adopt('e2e-task', { role: 'admin', tenantId: null, auth: { kind: 'token' } })).status).toBe(403)
    vi.clearAllMocks()
    await tickAt(SECOND)
    expect(injections()).toBe(0)
    expect((await taskRuns('e2e-task')).filter(s => s === 'skipped_author_inactive')).toHaveLength(2)
  })
})
