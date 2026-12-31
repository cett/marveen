// A disabled tenant runs nothing on the scheduler: not from a cron tick, not from a queued retry, not on demand,
// whatever the task type, and it runs again once the tenant is re-enabled. The real tick on a real PostgreSQL database;
// the pane, the command runner and the task list are stand-ins.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'
import * as db from '../db.js'
import { runAs } from '../db/context.js'
import { useTestDb } from './helpers/with-test-db.js'
import { freshScheduleRunner, RUNNER_FAKE_TIMERS } from './helpers/fresh-schedule-runner.js'
import { trackDbCalls, type DbSettler } from './helpers/settle-db.js'

// config.ts reads the zone once, at import
vi.hoisted(() => { process.env['SCHEDULER_TZ'] = 'Europe/Budapest' })

const mockSent = vi.fn(() => 'sent')
const mockCommand = vi.fn(() => Promise.resolve())
const mockListScheduledTasks = vi.fn<() => Promise<ScheduledTask[]>>()
type Runner = typeof import('../web/schedule-runner.js')
let settler: DbSettler

const { dbx } = useTestDb()

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))
vi.mock('../web/atomic-write.js', () => ({ atomicWriteFileSync: vi.fn() }))
// The pairing rule and the author check are their own units: both pass here, so only the suspension holds a task.
vi.mock('../web/schedule-tenant.js', () => ({ createPairOrphanChecker: () => () => Promise.resolve(false) }))
vi.mock('../web/schedule-author.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/schedule-author.js')>()),
  authorGateMode: () => 'enforce',
  createAuthorChecker: () => () => Promise.resolve('ok'),
}))
vi.mock('../web/command-task.js', () => ({ runCommandTask: () => mockCommand() }))
vi.mock('../web/telegram.js', () => ({
  sendTelegramMessage: vi.fn(async () => {}),
  sendTelegramPhoto: vi.fn(async () => {}),
}))
vi.mock('../web/scheduled-tasks-io.js', () => ({
  listScheduledTasks: () => mockListScheduledTasks(),
  listDbRunnableTaskNames: () => Promise.resolve([]),
  syncTaskConfigEnabledFromDb: vi.fn().mockResolvedValue([]),
  SCHEDULED_TASKS_DIR: '/tmp/tenant-suspended-no-tasks-dir',
  SCHEDULED_TASK_INLINE_MAX_CHARS: 1_500,
  SCHEDULED_TASK_BODY_WARN_CHARS: 20_000,
  MAX_SCHEDULED_TASK_PROMPT_LEN: 50_000,
  isTaskLive: (task: { status?: string }) => task.status === undefined || task.status === 'live',
}))
vi.mock('../web/agent-process.js', () => ({
  agentSessionName: (name: string) => `agent-${name}`,
  isAgentRunning: () => true,
  isSessionReadyForPrompt: () => Promise.resolve(true),
  sendPromptToSession: () => mockSent(),
  startAgentProcess: vi.fn(() => ({ ok: false, error: 'tmux unavailable' })),
  sessionExistsOnHost: () => true,
  capturePane: () => 'idle',
  sendEnterToSession: vi.fn(),
  clearStaleParkedInput: vi.fn(() => Promise.resolve(false)),
}))
vi.mock('../pane-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pane-state.js')>()),
  detectPaneState: (pane: string) => pane,
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['agent-a'],
  readAgentRemoteHost: () => null,
  readAgentClaudeConfigDir: () => null,
}))

// The fixture cron ('0 8 * * *', Budapest): one second before its occurrence, so the first tick window holds it.
const BEFORE_DUE = new Date('2026-08-14T05:59:58.000Z')
const QUIET = new Date('2026-08-14T10:30:00.000Z')

function task(type: 'task' | 'heartbeat' | 'command', tenantId = 'tenant-a'): ScheduledTask {
  return {
    name: `${type}-fixture`, description: '', prompt: 'p', schedule: '0 8 * * *', agent: 'agent-a', enabled: true,
    createdAt: 0, type, skipIfBusy: false, forceSend: false, status: 'live', targetSession: 'fixture-session',
    tenantId, ...(type === 'command' ? { command: 'true' } : {}),
  } as ScheduledTask
}

const setDisabled = (disabled: boolean) => runAs.system('test-seed', () => db.updateTenant('tenant-a', { disabled }))
const runs = () => mockSent.mock.calls.length + mockCommand.mock.calls.length
const statuses = async () =>
  (await dbx.all<{ status: string }>('SELECT status FROM task_runs ORDER BY id')).map((r) => r.status)
const retries = () => db.listPendingTaskRetries()

async function runTick(runner: Runner, ms = 5_000): Promise<void> {
  const stop = runner.startScheduleRunner()
  await settler.advance(ms)
  clearInterval(stop)
}

beforeEach(async () => {
  mockSent.mockClear()
  mockCommand.mockClear()
  await db.createTenant('tenant-a', 'Tenant A')
  settler = trackDbCalls()
  vi.useFakeTimers({ toFake: [...RUNNER_FAKE_TIMERS] })
})
afterEach(async () => {
  await settler.settle()
  settler.restore()
  vi.useRealTimers()
})

describe.each(['task', 'heartbeat', 'command'] as const)('a %s schedule of a disabled tenant', (type) => {
  it('does not fire from the cron tick, and the occurrence is recorded as skipped', async () => {
    mockListScheduledTasks.mockResolvedValue([task(type)])
    await setDisabled(true)
    vi.setSystemTime(BEFORE_DUE)
    await runTick(await freshScheduleRunner())
    expect(runs()).toBe(0)
    expect(await statuses()).toContain('skipped_tenant_mismatch')
  })

  it('fires from the cron tick once the tenant is re-enabled', async () => {
    mockListScheduledTasks.mockResolvedValue([task(type)])
    await setDisabled(true)
    await setDisabled(false)
    vi.setSystemTime(BEFORE_DUE)
    await runTick(await freshScheduleRunner())
    expect(runs()).toBe(1)
  })

  it('loses a retry that was queued before the disable', async () => {
    mockListScheduledTasks.mockResolvedValue([task(type)])
    vi.setSystemTime(QUIET)
    await db.insertPendingTaskRetryIfNew(`${type}-fixture`, 'agent-a', QUIET.getTime() - 60_000, 'busy')
    await setDisabled(true)
    await runTick(await freshScheduleRunner())
    expect(runs()).toBe(0)
    expect(await retries()).toEqual([])
  })

  it('refuses a manual run, and runs it once re-enabled', async () => {
    mockListScheduledTasks.mockResolvedValue([task(type)])
    vi.setSystemTime(QUIET)
    const runner = await freshScheduleRunner()
    await setDisabled(true)
    expect(await runner.runScheduledTaskNow(`${type}-fixture`)).toMatchObject({ ok: false, error: 'tenant_disabled' })
    expect(runs()).toBe(0)
    expect(await retries()).toEqual([])
    await setDisabled(false)
    const again = runner.runScheduledTaskNow(`${type}-fixture`)
    await settler.advance(5_000)
    expect((await again).ok).toBe(true)
    expect(runs()).toBe(1)
  })
})

describe('the control', () => {
  it('a default-tenant task is not held by another tenant being disabled', async () => {
    mockListScheduledTasks.mockResolvedValue([task('command', 'default')])
    await setDisabled(true)
    vi.setSystemTime(BEFORE_DUE)
    await runTick(await freshScheduleRunner())
    expect(runs()).toBe(1)
  })
})
