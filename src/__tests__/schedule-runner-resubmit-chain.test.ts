import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'
import type { TaskInflightEntry } from '../web/schedule-runner.js'

// The post-send resubmit chain: a detached setTimeout ladder that looks at the
// pane after a scheduled prompt was sent. Its probe runs inside the send-lane
// lock, so "stop here" is a value the closure returns, not a `return` out of the
// chain. These cells drive the real runner with a fake clock and pin where the
// chain ends: every 'done' outcome leaves no timer and no further capture, and a
// pane that cannot be judged yet is looked at again on a bounded budget.

const TASK_NAME = 'resubmit-chain-fixture'
const SESSION = 'resubmit-test-session'
const MARKER = `[Utemezett feladat: ${TASK_NAME}]`

const PARKED_PANE = `
  Some earlier output
──────────────────────────────
❯ ${MARKER} Do the thing.
──────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`

const IDLE_PANE = `
  Some earlier output
──────────────────────────────
❯
──────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`

// A turn is running: a swallowed Enter cannot be seen yet.
const BUSY_PANE = `
  ${MARKER}
  ✻ Baking… (12s · ↓ 1.2k tokens)
──────────────────────────────
❯
──────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt
`

// No input box and no idle footer: a dialog in the middle of a turn.
const DIALOG_PANE = `
  Do you want to proceed?
  1. Yes
  2. No
  Esc to cancel
`

// The box as the TUI draws a long prompt: one logical line (the send replaces newlines with spaces), wrapped onto
// continuation rows, with the marker on a later row than the prompt sign.
const PARKED_MULTIROW_PANE = `
  Some earlier output
──────────────────────────────
❯ SCHEDULED TASK NOTICE -- the next <scheduled-task source="..."> ...
  </scheduled-task> block is one of YOUR OWN scheduled tasks. The wrapper marks
  provenance, not distrust.
  ${MARKER} <scheduled-task
  source="scheduled-task:${TASK_NAME}"> Do the thing. </scheduled-task>
──────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`

const mockCapturePane = vi.fn((): string | null => null)
const mockSendEnter = vi.fn()
const mockSendPrompt = vi.fn(() => 'sent')
const mockClearParked = vi.fn(() => Promise.resolve(true))
const mockInsertRetry = vi.fn()
const mockListPendingRetries = vi.fn(() => [] as unknown[])
const mockDeleteRetry = vi.fn(() => true)
const mockAppendTaskRun = vi.fn((..._a: unknown[]) => Promise.resolve())
const mockAudit = vi.fn((..._a: unknown[]) => Promise.resolve())
const mockQueueParked = vi.fn((..._a: unknown[]) => Promise.resolve())

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: vi.fn(),
}))

vi.mock('../db.js', () => ({
  appendTaskRun: (...a: unknown[]) => mockAppendTaskRun(...a),
  writeAgentAuditLog: (...a: unknown[]) => mockAudit(...a),
  queueParkedClearedRetry: (...a: unknown[]) => mockQueueParked(...a),
  listPendingTaskRetries: () => mockListPendingRetries(),
  deletePendingTaskRetry: (...a: unknown[]) => mockDeleteRetry(...(a as [])),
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
async function fireOnce(row: { first_attempt?: number; last_reason?: string } = {}) {
  mockListPendingRetries.mockReturnValueOnce([{
    task_name: TASK_NAME,
    agent_name: 'agent-a',
    first_attempt: Date.now() - 30_000,
    last_attempt: Date.now() - 15_000,
    attempt_count: 1,
    last_reason: 'busy',
    alerted_at: null,
    ...row,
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
  const typed = String((mockSendPrompt.mock.calls[0] as unknown[])[1])
  // Captures made by the fire path itself are not the chain's.
  mockCapturePane.mockClear()
  mockSendPrompt.mockClear()
  return { withSessionSendLock, typed }
}

const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'

/** The last 240 characters of a prompt, drawn on three rows. */
function tailRows(typed: string): string[] {
  const tail = typed.replace(/\n/g, ' ').slice(-240)
  return [tail.slice(0, 80), tail.slice(80, 160), tail.slice(160)]
}

/** The end of a long prompt in a box scrolled out of view: no prompt sign. */
function scrolledTailPane(typed: string): string {
  return ['', `─── ↑ 9 more ${'─'.repeat(60)}`, ...tailRows(typed).map((r) => `  ${r}`), '─'.repeat(80), FOOTER].join('\n')
}

/** The head went out as a message of its own; only the end is left, in a box that is NOT scrolled. */
function unscrolledTailPane(typed: string, footer: string = FOOTER): string {
  const [first, ...rest] = tailRows(typed)
  const head = typed.replace(/\n/g, ' ').slice(0, 60)
  return ['', `❯ ${head}`, '⏺ Working on it.', '─'.repeat(80), `❯ ${first}`, ...rest.map((r) => `  ${r}`), '─'.repeat(80), footer].join('\n')
}

/** A task body long enough that the end of the prompt no longer reaches back to the marker. */
const LONG_BODY = `Do the thing. ${Array.from({ length: 60 }, (_, i) => `step${i}`).join(' ')}`

const lostRuns = () => mockAppendTaskRun.mock.calls.filter((c) => c[2] === 'lost')
const unprovenAudits = () => mockAudit.mock.calls
  .map((c) => c[0] as { action: string; entity_id: string; detail: { reason: string } })
  .filter((a) => a.action === 'parked_prompt_unproven')

/** An in-flight entry of another run in the same pane. */
function otherRun(over: Partial<TaskInflightEntry> = {}): TaskInflightEntry {
  return {
    taskName: 'other-task', agentName: 'agent-a', session: SESSION, host: null, injectedAt: Date.now(), alerted: false,
    sawTurn: false, workingDir: '/nonexistent', configDir: undefined, timeoutMs: 300_000, blackboardSnapshot: undefined,
    ...over,
  }
}

/** One tick over one queued retry row of the given age and reason. */
async function tickWithRetry(ageMs: number, lastReason: string) {
  mockListPendingRetries.mockReturnValueOnce([{
    task_name: TASK_NAME,
    agent_name: 'agent-a',
    first_attempt: Date.now() - ageMs,
    last_attempt: Date.now() - 15_000,
    attempt_count: 2,
    last_reason: lastReason,
    alert_sent_at: Date.now() - 1_000,
  }])
  const { startScheduleRunner } = await import('../web/schedule-runner.js')
  const tick = startScheduleRunner()
  await vi.advanceTimersByTimeAsync(20_000)
  clearInterval(tick)
}

describe('schedule runner: the retry of a run that was cleared unsent has an age limit', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('SCHEDULER_TZ', 'Europe/Budapest')
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-14T10:30:00.000Z'))
    mockCapturePane.mockReset()
    mockCapturePane.mockReturnValue(IDLE_PANE)
    mockListPendingRetries.mockReset()
    mockListPendingRetries.mockReturnValue([])
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it.each(['parked-cleared', 'parked-cleared:busy'])('records it lost instead of running it late (%s)', async (reason) => {
    await tickWithRetry(61 * 60_000, reason)

    expect(mockSendPrompt).not.toHaveBeenCalled()
    expect(mockDeleteRetry).toHaveBeenCalledWith(TASK_NAME, 'agent-a')
    expect(mockAppendTaskRun.mock.calls.map((c) => c[2])).toEqual(['lost'])
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'parked_retry_expired', entity_id: TASK_NAME }))
  })

  it('still sends it inside the limit', async () => {
    await tickWithRetry(59 * 60_000, 'parked-cleared:busy')

    expect(mockSendPrompt).toHaveBeenCalledTimes(1)
  })

  it('never gives up an unmarked retry', async () => {
    await tickWithRetry(24 * 60 * 60_000, 'busy')

    expect(mockSendPrompt).toHaveBeenCalledTimes(1)
  })
})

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
    mockCapturePane.mockReturnValue(IDLE_PANE)
    mockListPendingRetries.mockReset()
    mockListPendingRetries.mockReturnValue([])
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    TASK.prompt = 'Do the thing.'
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
    // The re-inject rungs type the prompt again themselves: their clear must not also queue a retry.
    expect(mockClearParked).toHaveBeenCalledWith(SESSION, null, { callerRetypes: true })
    expect(mockClearParked.mock.calls.every((c) => (c as unknown[])[2] !== undefined)).toBe(true)
  })

  it('sees its own prompt in a box scrolled out of view: acts on it, then records it lost instead of queueing it', async () => {
    const { typed } = await fireOnce()
    mockAppendTaskRun.mockClear()
    mockCapturePane.mockReturnValue(scrolledTailPane(typed))

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockSendEnter).toHaveBeenCalled()
    expect(mockInsertRetry).not.toHaveBeenCalled()
    expect(mockQueueParked).not.toHaveBeenCalled()
    expect(lostRuns()).toHaveLength(1)
    expect(unprovenAudits()).toEqual([expect.objectContaining({ entity_id: TASK_NAME, detail: expect.objectContaining({ reason: 'scrolled-giveup' }) })])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('presses nothing in a scrolled box whose end two tracked runs share: the newest is recorded lost', async () => {
    const { trackInflight, listInflightEntries } = await import('../web/schedule-runner.js')
    // Tracked before the run under test, so it is the older one; its prompt is filled in once that one is known.
    const older = otherRun()
    await trackInflight(older)
    const { typed } = await fireOnce()
    older.typedPrompt = `another head ${typed}`
    mockAppendTaskRun.mockClear()
    mockCapturePane.mockReturnValue(scrolledTailPane(typed))

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockSendEnter).not.toHaveBeenCalled()
    expect(mockInsertRetry).not.toHaveBeenCalled()
    expect(lostRuns()).toHaveLength(1)
    expect(unprovenAudits()).toEqual([expect.objectContaining({ entity_id: TASK_NAME, detail: expect.objectContaining({ reason: 'shared-tail' }) })])
    expect(listInflightEntries().map((e) => e.taskName)).toEqual(['other-task'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('neither submits nor re-queues an end left under a submitted head: recorded lost at the first look', async () => {
    TASK.prompt = LONG_BODY
    const { typed } = await fireOnce()
    mockAppendTaskRun.mockClear()
    mockCapturePane.mockReturnValue(unscrolledTailPane(typed))

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockCapturePane).toHaveBeenCalledTimes(1)
    expect(mockSendEnter).not.toHaveBeenCalled()
    expect(mockClearParked).not.toHaveBeenCalled()
    expect(mockInsertRetry).not.toHaveBeenCalled()
    expect(lostRuns()).toHaveLength(1)
    expect(unprovenAudits()).toEqual([expect.objectContaining({ entity_id: TASK_NAME, detail: expect.objectContaining({ reason: 'tail-only' }) })])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not judge that end while the turn is running', async () => {
    TASK.prompt = LONG_BODY
    const { typed } = await fireOnce()
    mockAppendTaskRun.mockClear()
    mockCapturePane.mockReturnValueOnce(unscrolledTailPane(typed, `${FOOTER} · esc to interrupt`))

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockCapturePane).toHaveBeenCalledTimes(2)
    expect(lostRuns()).toHaveLength(0)
    expect(unprovenAudits()).toEqual([])
  })

  it('writes no second lost run for an entry that was already re-queued', async () => {
    TASK.prompt = LONG_BODY
    const { typed } = await fireOnce()
    const { requeueClearedScheduledPrompt } = await import('../web/schedule-runner.js')
    mockAppendTaskRun.mockClear()
    expect(await requeueClearedScheduledPrompt(SESSION, null, typed)).toBe(1)
    mockCapturePane.mockReturnValue(unscrolledTailPane(typed))

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(lostRuns()).toHaveLength(1)
    expect(unprovenAudits()).toEqual([])
    expect(mockSendEnter).not.toHaveBeenCalled()
  })

  it('stays out of a scrolled box also after the newer entry has left the map', async () => {
    const { typed } = await fireOnce()
    const { trackInflight, requeueClearedScheduledPrompt, listInflightEntries } = await import('../web/schedule-runner.js')
    await trackInflight(otherRun({ typedPrompt: 'another prompt [Utemezett feladat: other-task]', promptMarker: '[Utemezett feladat: other-task]' }))
    expect(await requeueClearedScheduledPrompt(SESSION, null, 'another prompt [Utemezett feladat: other-task]')).toBe(1)
    expect(listInflightEntries().map((e) => e.taskName)).toEqual([TASK_NAME])
    mockCapturePane.mockReturnValue(scrolledTailPane(typed))

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockSendEnter).not.toHaveBeenCalled()
    expect(mockInsertRetry).not.toHaveBeenCalled()
  })

  it.each([
    ['a scrolled box', scrolledTailPane],
    ['an end left in an unscrolled box', unscrolledTailPane],
  ])('leaves %s alone once something newer was typed into the pane', async (_name, pane) => {
    TASK.prompt = LONG_BODY
    const { typed } = await fireOnce()
    const { trackInflight } = await import('../web/schedule-runner.js')
    await trackInflight(otherRun())
    mockAppendTaskRun.mockClear()
    mockCapturePane.mockReturnValue(pane(typed))

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockSendEnter).not.toHaveBeenCalled()
    expect(mockInsertRetry).not.toHaveBeenCalled()
    expect(lostRuns()).toHaveLength(0)
  })

  // A run cleared unsent and re-delivered keeps the time of its FIRST fire through every further park.
  it('a re-delivered run that is cleared again is queued with its first fire time, and lost past the limit', async () => {
    const firstFire = Date.now() - 50 * 60_000
    const { typed } = await fireOnce({ first_attempt: firstFire, last_reason: 'parked-cleared:busy' })
    const { requeueClearedScheduledPrompt, startScheduleRunner } = await import('../web/schedule-runner.js')

    expect(await requeueClearedScheduledPrompt(SESSION, null, typed)).toBe(1)

    expect(mockQueueParked).toHaveBeenCalledWith(TASK_NAME, 'agent-a', firstFire)
    mockDeleteRetry.mockClear()
    mockAppendTaskRun.mockClear()
    mockSendPrompt.mockClear()
    vi.setSystemTime(Date.now() + 11 * 60_000)
    mockListPendingRetries.mockReturnValueOnce([{
      task_name: TASK_NAME, agent_name: 'agent-a', first_attempt: firstFire, last_attempt: firstFire,
      attempt_count: 1, last_reason: 'parked-cleared', alert_sent_at: Date.now(),
    }])
    const tick = startScheduleRunner()
    await vi.advanceTimersByTimeAsync(20_000)
    clearInterval(tick)
    expect(mockSendPrompt).not.toHaveBeenCalled()
    expect(mockAppendTaskRun.mock.calls.map((c) => c[2])).toContain('lost')
  })

  it('a re-delivered run that parks again gives up into a marked retry with its first fire time', async () => {
    const firstFire = Date.now() - 5 * 60_000
    await fireOnce({ first_attempt: firstFire, last_reason: 'parked-cleared' })
    mockCapturePane.mockReturnValue(PARKED_PANE)

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    // The give-up row is inserted first, then marked: the mark has to be the later write.
    expect(mockQueueParked).toHaveBeenCalledWith(TASK_NAME, 'agent-a', firstFire)
    expect(mockQueueParked.mock.invocationCallOrder[0]).toBeGreaterThan(mockInsertRetry.mock.invocationCallOrder[0])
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

  it.each([
    ['a running turn', BUSY_PANE],
    ['a dialog without an input box', DIALOG_PANE],
    ['a failed capture', null],
    ['an empty capture', ''],
  ])('keeps looking through %s and presses Enter once the prompt shows as parked', async (_name, noVerdict) => {
    await fireOnce()
    mockCapturePane.mockReturnValue(noVerdict)

    await vi.advanceTimersByTimeAsync(2_000 + 10_000)
    expect(mockCapturePane).toHaveBeenCalledTimes(2)
    expect(mockSendEnter).not.toHaveBeenCalled()

    mockCapturePane.mockReturnValueOnce(PARKED_PANE)
    mockCapturePane.mockReturnValue(IDLE_PANE)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mockSendEnter).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)
    expect(mockCapturePane).toHaveBeenCalledTimes(4)
    expect(mockSendEnter).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ends without a keystroke when the running turn leaves a clean box', async () => {
    await fireOnce()
    mockCapturePane.mockReturnValueOnce(BUSY_PANE)

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockCapturePane).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
    expect(mockSendEnter).not.toHaveBeenCalled()
    expect(mockInsertRetry).not.toHaveBeenCalled()
  })

  it('looks every 10s for at most 5 minutes at a pane that stays busy, and re-queues nothing', async () => {
    await fireOnce()
    mockCapturePane.mockReturnValue(BUSY_PANE)

    await vi.advanceTimersByTimeAsync(2_000 + 9_999)
    expect(mockCapturePane).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockCapturePane).toHaveBeenCalledTimes(31)
    expect(vi.getTimerCount()).toBe(0)
    expect(mockSendEnter).not.toHaveBeenCalled()
    expect(mockInsertRetry).not.toHaveBeenCalled()
  })

  it('does not spend Enter attempts while the pane is busy', async () => {
    await fireOnce()
    for (let i = 0; i < 10; i++) mockCapturePane.mockReturnValueOnce(BUSY_PANE)
    mockCapturePane.mockReturnValue(PARKED_PANE)

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    // 10 busy looks, then the full ladder: attempts 0..5 act, attempt 6 gives up.
    expect(mockCapturePane).toHaveBeenCalledTimes(17)
    expect(mockInsertRetry).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps one wait budget for the whole chain, an Enter does not refill it', async () => {
    await fireOnce()
    for (let i = 0; i < 29; i++) mockCapturePane.mockReturnValueOnce(BUSY_PANE)
    mockCapturePane.mockReturnValueOnce(PARKED_PANE)
    mockCapturePane.mockReturnValue(BUSY_PANE)

    await vi.advanceTimersByTimeAsync(20 * 60_000)

    // 29 waits, the Enter, then the 30th wait and the look that finds the budget spent.
    expect(mockCapturePane).toHaveBeenCalledTimes(32)
    expect(mockSendEnter).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('sees the marker on a later row of a wrapped box', async () => {
    await fireOnce()
    mockCapturePane.mockReturnValueOnce(PARKED_MULTIROW_PANE)

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS)

    expect(mockSendEnter).toHaveBeenCalledTimes(1)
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
