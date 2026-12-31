import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'

// The post-send resubmit chain: a detached setTimeout ladder that looks at the
// pane after a scheduled prompt was sent. Its probe runs inside the send-lane
// lock, so "stop here" is a value the closure returns, not a `return` out of the
// chain. These cells drive the real runner with a fake clock and pin where the
// chain ends: every 'done' outcome leaves no timer and no further capture.

const TASK_NAME = 'resubmit-chain-fixture'
const SESSION = 'resubmit-test-session'
const MARKER = `[Utemezett feladat: ${TASK_NAME}]`

const PARKED_PANE = `
  Some earlier output
──────────────────────────────
❯ ${MARKER} Do the thing.
──────────────────────────────
  bypass permissions on
`

const mockCapturePane = vi.fn((): string | null => null)
const mockSendEnter = vi.fn()
const mockSendPrompt = vi.fn(() => 'sent')
const mockClearParked = vi.fn(() => Promise.resolve(true))
const mockInsertRetry = vi.fn()
const mockListPendingRetries = vi.fn(() => [] as unknown[])

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: vi.fn(),
}))

vi.mock('../db.js', () => ({
  appendTaskRun: vi.fn(),
  listPendingTaskRetries: () => mockListPendingRetries(),
  deletePendingTaskRetry: vi.fn(),
  updatePendingTaskRetry: vi.fn(() => true),
  insertPendingTaskRetryIfNew: (...a: unknown[]) => mockInsertRetry(...a),
  markPendingTaskRetryAlert: vi.fn(() => Promise.resolve(false)),
  clearPendingTaskRetryAlert: vi.fn(),
  markScheduledTaskKanbanWaiting: vi.fn(),
  upsertBlackboard: vi.fn(() => Promise.resolve({ id: 'bb000001', agent_id: '', task_ref: null, status: 'active', summary: '', updated_at: 0 })),
  findActiveKanbanCardByTitle: vi.fn(() => undefined),
  findBlackboardRowByAgent: vi.fn(() => Promise.resolve({ id: 'bb000001', agent_id: '', task_ref: null, status: 'active', summary: '', updated_at: 0, tenant_id: 'default' })),
  updateScheduleLastRun: vi.fn(),
  clearScheduleLastRunIfMatches: vi.fn(),
  getSystemConfig: vi.fn(() => undefined),
  setSystemConfig: vi.fn(),
}))

// A green suite must never reach the real chat.
vi.mock('../web/telegram.js', () => ({
  sendTelegramMessage: vi.fn(async () => {}),
  sendTelegramPhoto: vi.fn(async () => {}),
}))

vi.mock('../web/scheduled-tasks-io.js', () => ({
  listScheduledTasks: () => Promise.resolve([TASK]),
  SCHEDULED_TASKS_DIR: '/tmp/marveen-resubmit-chain-no-tasks-dir',
  SCHEDULED_TASK_INLINE_MAX_CHARS: 1_500,
  SCHEDULED_TASK_BODY_WARN_CHARS: 20_000,
  MAX_SCHEDULED_TASK_PROMPT_LEN: 50_000,
  isTaskLive: (task: { status?: string }) => task.status === undefined || task.status === 'live',
}))

vi.mock('../web/agent-process.js', () => ({
  agentSessionName: (name: string) => `agent-${name}`,
  isAgentRunning: () => true,
  isSessionReadyForPrompt: () => Promise.resolve(true),
  sendPromptToSession: (...a: unknown[]) => mockSendPrompt(...(a as [])),
  startAgentProcess: vi.fn(() => ({ ok: false, error: 'not in this suite' })),
  sessionExistsOnHost: () => true,
  capturePane: () => mockCapturePane(),
  sendEnterToSession: (...a: unknown[]) => mockSendEnter(...a),
  clearStaleParkedInput: (...a: unknown[]) => mockClearParked(...(a as [])),
}))

const TASK: ScheduledTask = {
  name: TASK_NAME,
  description: 'resubmit chain fixture',
  prompt: 'Do the thing.',
  schedule: '0 8 * * *',
  agent: 'agent-a',
  enabled: true,
  createdAt: 0,
  type: 'task',
  targetSession: SESSION,
}

/**
 * Fire the task once through the retry queue, then stop the tick interval, so the
 * only timer left is the one of the resubmit chain (first look 2s after the send).
 */
async function fireOnce() {
  mockListPendingRetries.mockReturnValueOnce([{
    task_name: TASK_NAME,
    agent_name: 'agent-a',
    first_attempt: Date.now() - 30_000,
    last_attempt: Date.now() - 15_000,
    attempt_count: 1,
    last_reason: 'busy',
    alerted_at: null,
  }])
  const { startScheduleRunner } = await import('../web/schedule-runner.js')
  const { withSessionSendLock } = await import('../web/session-send-lock.js')
  const tick = startScheduleRunner()
  // Step in small slices so the clock stops right after the send, before the
  // chain's first look.
  for (let i = 0; i < 200 && mockSendPrompt.mock.calls.length === 0; i++) {
    await vi.advanceTimersByTimeAsync(100)
  }
  clearInterval(tick)
  expect(mockSendPrompt).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(1)
  // Captures made by the fire path itself are not the chain's.
  mockCapturePane.mockClear()
  mockSendPrompt.mockClear()
  return { withSessionSendLock }
}

/** Far past the longest possible ladder. */
const LONG_AFTER_MS = 10 * 60_000

describe('schedule runner: the post-send resubmit chain ends', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('SCHEDULER_TZ', 'Europe/Budapest')
    vi.clearAllMocks()
    vi.useFakeTimers()
    // A quiet moment: no cron occurrence for the fixture.
    vi.setSystemTime(new Date('2026-08-14T10:30:00.000Z'))
    mockCapturePane.mockReset()
    mockCapturePane.mockReturnValue(null)
    mockListPendingRetries.mockReset()
    mockListPendingRetries.mockReturnValue([])
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('stops after one look when nothing is parked', async () => {
    await fireOnce()

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockCapturePane).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(mockSendEnter).not.toHaveBeenCalled()
    expect(mockInsertRetry).not.toHaveBeenCalled()
  })

  it('gives up once: one pending retry, then no more looks', async () => {
    await fireOnce()
    mockCapturePane.mockReturnValue(PARKED_PANE)

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    // Attempts 0..5 act on the pane, attempt 6 gives up.
    expect(mockCapturePane).toHaveBeenCalledTimes(7)
    expect(mockInsertRetry).toHaveBeenCalledTimes(1)
    expect(mockInsertRetry).toHaveBeenCalledWith(TASK_NAME, 'agent-a', expect.any(Number), 'giveup')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('goes on to the next round after acting, and stops when the box clears', async () => {
    await fireOnce()
    mockCapturePane.mockReturnValueOnce(PARKED_PANE)

    await vi.advanceTimersByTimeAsync(2_000)
    expect(mockSendEnter).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(3_000)
    expect(mockCapturePane).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits while a delivery holds the send lane, then looks once and stops', async () => {
    const { withSessionSendLock } = await fireOnce()
    let release!: () => void
    const delivery = withSessionSendLock(SESSION, null, 'deliver', () => new Promise<void>(res => { release = res }))

    await vi.advanceTimersByTimeAsync(8_000)
    expect(mockCapturePane).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(1)

    release()
    await delivery
    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockCapturePane).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(mockInsertRetry).not.toHaveBeenCalled()
  })

  it('a lane that never frees up ends the chain with one pending retry', async () => {
    const { withSessionSendLock } = await fireOnce()
    let release!: () => void
    const delivery = withSessionSendLock(SESSION, null, 'deliver', () => new Promise<void>(res => { release = res }))

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockCapturePane).not.toHaveBeenCalled()
    expect(mockInsertRetry).toHaveBeenCalledTimes(1)
    expect(mockInsertRetry).toHaveBeenCalledWith(TASK_NAME, 'agent-a', expect.any(Number), 'lane-busy')
    expect(vi.getTimerCount()).toBe(0)

    release()
    await delivery
  })
})
