// A scheduled prompt that stayed parked and was then cleared out of the input box never ran. These cells pin the way
// back: the matching rule, the hand-over from the stuck-input monitor, and what the schedule runner writes into a real
// database (retry row, lost run, last-run stamp). tmux is the only thing mocked.
//
// Privacy: neutral fixtures only (session-a, agent-a, task-a, filler words).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../notify.js', () => ({ notifyChannel: vi.fn(() => Promise.resolve()) }))

const term = vi.hoisted(() => ({ pane: null as string | null, clearWorks: true, clearCalls: 0 }))
vi.mock('../web/agent-process.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    captureParkedInputView: vi.fn(() => term.pane),
    clearInputBuffer: vi.fn(() => {
      term.clearCalls++
      if (term.clearWorks) term.pane = EMPTY_PANE
      return Promise.resolve()
    }),
  }
})

import {
  seedScheduleIfAbsent, getScheduleFromDb, updateScheduleLastRun, insertPendingTaskRetryIfNew, updatePendingTaskRetry,
  getPendingTaskRetry, queueParkedClearedRetry,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { paneBoxVerifiedEmpty, stuckInputSignature, type StuckInputState } from '../pane-state.js'
import { isClearedPrompt, isUnprovenTail, notifyParkedCleared,setParkedClearedHandler, PARKED_SUFFIX_MIN_CHARS, type ParkedClearedHandler } from '../web/parked-cleared.js'
import { baseRetryReason, isParkedClearedReason } from '../retry-reason.js'
import { withSessionSendLock } from '../web/session-send-lock.js'

const { trackInflight, requeueClearedScheduledPrompt, listInflightEntries } = await import('../web/schedule-runner.js')
const { recoverStuckInputForSession } = await import('../web/channel-monitor.js')

const { dbx } = useTestDb()

const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const EMPTY_PANE = ['', SEP, '❯ ', SEP, FOOTER].join('\n')
const BUSY_EMPTY_PANE = ['', SEP, '❯ ', SEP, `${FOOTER} · esc to interrupt`].join('\n')

const TASK = 'task-a'
const AGENT = 'agent-a'
const SESSION = 'session-a'
const MARKER = `[Utemezett feladat: ${TASK}]`
const FILLER = Array.from({ length: 60 }, (_, i) => `filler${i}`).join(' ')
const TYPED = `SCHEDULED TASK NOTICE -- wrapper words for the fixture.\n${MARKER} <scheduled-task source="scheduled-task:${TASK}"> ${FILLER} </scheduled-task>`
const FIRED_AT = 1_700_000_000_000

/** The typed text as the TUI draws it: newlines gone, words split across rows at a fixed width. */
function wrapped(text: string, width = 70): string[] {
  const flat = text.replace(/\n/g, ' ')
  const rows: string[] = []
  for (let i = 0; i < flat.length; i += width) rows.push(flat.slice(i, i + width))
  return rows
}
function boxPane(rows: string[]): string {
  const [first, ...rest] = rows
  return ['', SEP, `❯ ${first}`, ...rest.map((r) => `  ${r}`), SEP, FOOTER].join('\n')
}

async function track(over: Record<string, unknown> = {}): Promise<void> {
  await trackInflight({
    taskName: TASK, agentName: AGENT, session: SESSION, host: null, injectedAt: FIRED_AT, alerted: false, sawTurn: true,
    workingDir: '/nonexistent', configDir: undefined, timeoutMs: 300_000, blackboardSnapshot: undefined, tenantId: 'default',
    typedPrompt: TYPED, promptMarker: MARKER, ...over,
  })
}

async function seedSchedule(lastRunAt: number): Promise<void> {
  await seedScheduleIfAbsent(TASK, {
    prompt: 'Do the thing.', description: 'fixture', schedule: '0 8 * * *', agent: AGENT, type: 'task', enabled: true,
    tenant_id: 'default', skip_if_busy: false, force_send: false,
  })
  await updateScheduleLastRun(TASK, lastRunAt, 'fired')
}

const runStatuses = async () => (await dbx.all<{ status: string }>('SELECT status FROM task_runs WHERE name = ?', TASK)).map((r) => r.status)

// The inflight map lives for the whole file: every cell leaves it empty.
async function drain(): Promise<void> {
  for (const e of listInflightEntries()) await requeueClearedScheduledPrompt(e.session, e.host, e.typedPrompt ?? '')
}

describe('isClearedPrompt', () => {
  it('matches the whole prompt, also when wrapping split words and the marker', () => {
    expect(isClearedPrompt(wrapped(TYPED, 17).join('\n'), TYPED, MARKER)).toBe(true)
  })

  it('does not take a long END without the marker for proof: the head may have been submitted', () => {
    const tail = TYPED.slice(-300)
    expect(tail).not.toContain(MARKER)
    expect(isClearedPrompt(tail, TYPED, MARKER)).toBe(false)
    expect(isUnprovenTail(tail, TYPED, MARKER)).toBe(true)
  })

  it('refuses a short end without the marker', () => {
    const tail = TYPED.slice(-40)
    expect(tail.replace(/\s+/g, '').length).toBeLessThan(PARKED_SUFFIX_MIN_CHARS)
    expect(isClearedPrompt(tail, TYPED, MARKER)).toBe(false)
    expect(isUnprovenTail(tail, TYPED, MARKER)).toBe(false)
  })

  it('takes a part for proof only when it covers the whole marker, up to the exact edges', () => {
    const at = TYPED.indexOf(MARKER)
    const end = at + MARKER.length
    expect(isClearedPrompt(TYPED.slice(at), TYPED, MARKER)).toBe(true)
    expect(isClearedPrompt(TYPED.slice(0, end), TYPED, MARKER)).toBe(true)
    expect(isClearedPrompt(TYPED.slice(at + 1), TYPED, MARKER)).toBe(false)
    expect(isClearedPrompt(TYPED.slice(0, end - 1), TYPED, MARKER)).toBe(false)
    expect(isUnprovenTail(TYPED.slice(at + 1), TYPED, MARKER)).toBe(true)
    expect(isUnprovenTail(TYPED.slice(at), TYPED, MARKER)).toBe(false)
  })

  it('does not count a later copy of the marker in the body', () => {
    const repeated = `${TYPED} Reminder: ${MARKER} ${FILLER}`
    const tail = repeated.slice(repeated.lastIndexOf(MARKER) - 100)
    expect(tail).toContain(MARKER)
    expect(isClearedPrompt(tail, repeated, MARKER)).toBe(false)
    expect(isUnprovenTail(tail, repeated, MARKER)).toBe(true)
    expect(isClearedPrompt(repeated.slice(repeated.lastIndexOf(MARKER), -100), repeated, MARKER)).toBe(false)
  })

  it('refuses a long stretch from the middle without the marker', () => {
    expect(isClearedPrompt(TYPED.slice(-500, -200), TYPED, MARKER)).toBe(false)
  })

  it('matches a fragment that carries the marker', () => {
    const at = TYPED.indexOf(MARKER)
    expect(isClearedPrompt(TYPED.slice(at, at + 80), TYPED, MARKER)).toBe(true)
  })

  it('refuses a draft that only quotes the marker', () => {
    expect(isClearedPrompt(`why did ${MARKER} not run today?`, TYPED, MARKER)).toBe(false)
  })

  it('refuses an empty box and an empty prompt', () => {
    expect(isClearedPrompt('   ', TYPED, MARKER)).toBe(false)
    expect(isClearedPrompt(MARKER, '', MARKER)).toBe(false)
    expect(isClearedPrompt(TYPED.slice(0, 40), TYPED, '')).toBe(false)
  })
})

describe('paneBoxVerifiedEmpty', () => {
  it('is true only for an idle pane with an empty box', () => {
    expect(paneBoxVerifiedEmpty(EMPTY_PANE)).toBe(true)
    expect(paneBoxVerifiedEmpty(boxPane(['left over words']))).toBe(false)
    expect(paneBoxVerifiedEmpty(BUSY_EMPTY_PANE)).toBe(false)
    expect(paneBoxVerifiedEmpty('no box here')).toBe(false)
    expect(paneBoxVerifiedEmpty(null)).toBe(false)
  })
})

describe('parked-cleared hand-over', () => {
  it('never throws into the clearing path', async () => {
    setParkedClearedHandler(() => Promise.reject(new Error('db unavailable')))
    await expect(notifyParkedCleared(SESSION, null, 'text')).resolves.toBeUndefined()
  })
})

describe('the retry mark', () => {
  it('is recognised with and without the last verdict', () => {
    expect(isParkedClearedReason('parked-cleared')).toBe(true)
    expect(isParkedClearedReason('parked-cleared:busy')).toBe(true)
    expect(isParkedClearedReason('parked-clearedx')).toBe(false)
    expect(isParkedClearedReason(null)).toBe(false)
    expect(baseRetryReason('parked-cleared:mcp-missing:x')).toBe('mcp-missing:x')
    expect(baseRetryReason('busy')).toBe('busy')
  })

  it('survives later attempts, and an unmarked row stays unmarked', async () => {
    await queueParkedClearedRetry(TASK, AGENT, FIRED_AT)
    await updatePendingTaskRetry(TASK, AGENT, FIRED_AT + 1, 'busy')
    await updatePendingTaskRetry(TASK, AGENT, FIRED_AT + 2, 'starting')
    expect((await getPendingTaskRetry(TASK, AGENT))!.last_reason).toBe('parked-cleared:starting')

    await insertPendingTaskRetryIfNew('task-b', AGENT, FIRED_AT, 'busy')
    await updatePendingTaskRetry('task-b', AGENT, FIRED_AT + 1, 'starting')
    expect((await getPendingTaskRetry('task-b', AGENT))!.last_reason).toBe('starting')
  })

  it('marks an existing row and keeps the earlier start', async () => {
    await insertPendingTaskRetryIfNew(TASK, AGENT, FIRED_AT + 90_000, 'busy')
    await queueParkedClearedRetry(TASK, AGENT, FIRED_AT)
    const row = (await getPendingTaskRetry(TASK, AGENT))!
    expect(row.last_reason).toBe('parked-cleared')
    expect(Number(row.first_attempt)).toBe(FIRED_AT)

    await queueParkedClearedRetry(TASK, AGENT, FIRED_AT + 500_000)
    expect(Number((await getPendingTaskRetry(TASK, AGENT))!.first_attempt)).toBe(FIRED_AT)
  })
})

describe('requeueClearedScheduledPrompt', () => {
  beforeEach(async () => { await seedSchedule(FIRED_AT) })
  afterEach(drain)

  it('queues one retry, records the run lost, takes back the stamp and drops the entry', async () => {
    await track()

    expect(await requeueClearedScheduledPrompt(SESSION, null, wrapped(TYPED).join(' '))).toBe(1)

    const row = (await getPendingTaskRetry(TASK, AGENT))!
    expect(row.last_reason).toBe('parked-cleared')
    expect(Number(row.first_attempt)).toBe(FIRED_AT)
    expect(await runStatuses()).toEqual(['lost'])
    expect((await getScheduleFromDb(TASK))!.last_run_at).toBeNull()
    expect(listInflightEntries()).toHaveLength(0)
    expect(await requeueClearedScheduledPrompt(SESSION, null, TYPED)).toBe(0)
    expect(await runStatuses()).toEqual(['lost'])
  })

  it('leaves the stamp of a NEWER run alone', async () => {
    await track()
    await updateScheduleLastRun(TASK, FIRED_AT + 60_000, 'fired')

    expect(await requeueClearedScheduledPrompt(SESSION, null, TYPED)).toBe(1)

    expect(Number((await getScheduleFromDb(TASK))!.last_run_at)).toBe(FIRED_AT + 60_000)
  })

  it.each([
    ['another session', 'session-b', null, TYPED],
    ['another host', SESSION, 'host-b', TYPED],
    ['a draft that quotes the marker', SESSION, null, `why did ${MARKER} not run?`],
  ])('writes nothing for %s', async (_name, session, host, text) => {
    await track()

    expect(await requeueClearedScheduledPrompt(session, host, text)).toBe(0)

    expect(await getPendingTaskRetry(TASK, AGENT)).toBeUndefined()
    expect(await runStatuses()).toEqual([])
    expect(listInflightEntries()).toHaveLength(1)
  })

  // Every by-reference prompt closes with the same words, so a visible end belongs to several tracked runs. Both runs
  // carry the same injectedAt here, as two tasks of one tick do.
  const CLOSING = Array.from({ length: 30 }, (_, i) => `closing${i}`).join(' ')
  const sharedTail = (task: string) => `[Utemezett feladat: ${task}] body of ${task}. ${CLOSING}`
  const trackShared = (task: string) => track({ taskName: task, typedPrompt: sharedTail(task), promptMarker: `[Utemezett feladat: ${task}]` })

  const unprovenRows = () => dbx.all<{ entity_id: string; detail: string }>(
    'SELECT entity_id, detail FROM agent_audit_log WHERE action = ?', 'parked_prompt_unproven')

  it('queues nothing for a bare end: the run is recorded lost, with an alert, and keeps its stamp', async () => {
    await track()

    expect(await requeueClearedScheduledPrompt(SESSION, null, TYPED.slice(-300))).toBe(0)

    expect(await getPendingTaskRetry(TASK, AGENT)).toBeUndefined()
    expect(await runStatuses()).toEqual(['lost'])
    expect(Number((await getScheduleFromDb(TASK))!.last_run_at)).toBe(FIRED_AT)
    expect(listInflightEntries()).toHaveLength(0)
    const rows = await unprovenRows()
    expect(rows.map((r) => r.entity_id)).toEqual([TASK])
    expect(JSON.parse(rows[0].detail)).toMatchObject({ reason: 'cleared-tail' })
  })

  it('queues nothing for an end that several runs share, and records only the newest lost', async () => {
    await trackShared(TASK)
    await trackShared('task-b')

    expect(await requeueClearedScheduledPrompt(SESSION, null, CLOSING)).toBe(0)

    expect(await getPendingTaskRetry('task-b', AGENT)).toBeUndefined()
    expect(await getPendingTaskRetry(TASK, AGENT)).toBeUndefined()
    expect((await unprovenRows()).map((r) => r.entity_id)).toEqual(['task-b'])
    expect(listInflightEntries().map((e) => e.taskName)).toEqual([TASK])
  })

  it('re-queues the run the box names, also when it is not the newest', async () => {
    await trackShared(TASK)
    await trackShared('task-b')

    expect(await requeueClearedScheduledPrompt(SESSION, null, sharedTail(TASK).slice(0, 80))).toBe(1)

    expect(await getPendingTaskRetry(TASK, AGENT)).toBeDefined()
    expect(listInflightEntries().map((e) => e.taskName)).toEqual(['task-b'])
    expect(await unprovenRows()).toEqual([])
  })

  it('re-queues every run whose whole prompt sat in the box', async () => {
    await trackShared(TASK)
    await trackShared('task-b')

    expect(await requeueClearedScheduledPrompt(SESSION, null, `${sharedTail(TASK)} ${sharedTail('task-b')}`)).toBe(2)
  })

  it('writes nothing for an entry restored without the typed prompt', async () => {
    await track({ typedPrompt: undefined, promptMarker: undefined, restored: true })

    expect(await requeueClearedScheduledPrompt(SESSION, null, TYPED)).toBe(0)

    expect(await getPendingTaskRetry(TASK, AGENT)).toBeUndefined()
    await track()
  })
})

describe('stuck-input monitor: clearing a parked scheduled tick', () => {
  const PARKED = boxPane(wrapped(TYPED.slice(0, 600)))
  const seen: Array<{ session: string; host: string | null; text: string }> = []
  const spy: ParkedClearedHandler = (session, host, text) => { seen.push({ session, host, text }); return Promise.resolve() }
  const state = (): StuckInputState => ({ parkedSig: stuckInputSignature(PARKED), firstSeenAt: 0, lastRecoverAt: null, attempts: 50 })
  const tick = () => recoverStuckInputForSession(SESSION, state(), { confirmMs: 0, dedupMs: 0, maxAttempts: 99 }, true)

  beforeEach(() => {
    seen.length = 0
    term.pane = PARKED
    term.clearWorks = true
    term.clearCalls = 0
    setParkedClearedHandler(spy)
  })

  it('hands the removed text over once the box is verified empty', async () => {
    await tick()

    expect(term.clearCalls).toBe(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ session: SESSION, host: null })
    expect(isClearedPrompt(seen[0].text, TYPED, MARKER)).toBe(true)
  })

  it('hands nothing over when the box did not empty', async () => {
    term.clearWorks = false

    await tick()

    expect(term.clearCalls).toBe(1)
    expect(seen).toHaveLength(0)
  })

  it('does not touch the box while a delivery holds its lane', async () => {
    let release!: () => void
    const held = withSessionSendLock(SESSION, null, 'deliver', () => new Promise<void>((r) => { release = r }))
    await new Promise((r) => setTimeout(r, 0))

    await tick()

    expect(term.clearCalls).toBe(0)
    expect(seen).toHaveLength(0)
    release()
    await held
  })
})
