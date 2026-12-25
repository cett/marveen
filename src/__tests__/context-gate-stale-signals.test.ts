// Regression: the context-restart gate stayed shut for hours on signals that no
// longer described live work.
//
//   - an unanswered inbound in the conversation ledger never went stale, so an
//     agent whose channel logging had stopped read "open question" forever;
//   - the blocking streak (firstBlockedAt) survived an agent restart, so a fresh
//     session inherited the old session's block clock;
//   - the context measurement took the newest transcript even when it belonged
//     to a PREVIOUS session, so a freshly restarted agent looked 400k+ deep;
//   - status reports / completion reports an agent had sent stayed 'delivered'
//     for good and were counted as dispatched work still awaiting a result.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  createAgentMessage, markMessageDelivered, getDispatchedPendingStats, hasOpenInboundQuestion,
} from '../db.js'
import { streakBelongsToPreviousSession, SESSION_START_TOLERANCE_MS } from '../context-restart-gate.js'
import { readContextTokensFromProjectDir, readContextTokensDetailed } from '../web/active-model.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

const uniq = (p: string) => `${p}-${Date.now()}-${Math.floor(performance.now() * 1000)}`
const HOUR_MS = 3_600_000
const CUTOFF_MS = 2 * HOUR_MS

async function addMessage(from: string, to: string, content: string, opts: { ageSeconds?: number; deliver?: boolean } = {}): Promise<number> {
  const m = await createAgentMessage(from, to, content)
  if (opts.deliver !== false) await markMessageDelivered(m.id)
  if (opts.ageSeconds) await dbx.run('UPDATE agent_messages SET created_at = created_at - ? WHERE id = ?', opts.ageSeconds, m.id)
  return m.id
}

describe('getDispatchedPendingStats: only messages that await a result', () => {
  const now = () => Date.now()

  // Somebody else's delegations, a fresh and an old one: no cell may count them.
  beforeEach(async () => {
    await addMessage('other-sender', 'other-peer', 'not yours')
    await addMessage('other-sender', 'other-peer', 'not yours, old', { ageSeconds: 5 * 3600 })
  })

  it('a delivered delegation counts', async () => {
    const exec = uniq('exec')
    await addMessage(exec, uniq('peer'), 'please review this')
    expect((await getDispatchedPendingStats(exec, now(), CUTOFF_MS, { coordinatorAgentId: 'coord' })).count).toBe(1)
  })

  it('an executor\'s status reports TO the coordinator do not count (a burst used to block for the whole stale window)', async () => {
    const exec = uniq('exec')
    for (let i = 0; i < 6; i++) await addMessage(exec, 'coord', `status report ${i}`)
    expect((await getDispatchedPendingStats(exec, now(), CUTOFF_MS, { coordinatorAgentId: 'coord' })).count).toBe(0)
    // Without the coordinator hint the old behaviour is unchanged.
    expect((await getDispatchedPendingStats(exec, now(), CUTOFF_MS)).count).toBe(6)
  })

  it('the coordinator\'s own outbound is real delegation and still counts', async () => {
    await addMessage('coord-x', uniq('worker'), 'do the thing')
    expect((await getDispatchedPendingStats('coord-x', now(), CUTOFF_MS, { coordinatorAgentId: 'coord-x' })).count).toBe(1)
  })

  it('completion reports never count, whoever they go to', async () => {
    const exec = uniq('exec')
    await addMessage(exec, uniq('peer'), '[Eredmény] msg_id:5 status:done\n\nall good')
    expect((await getDispatchedPendingStats(exec, now(), CUTOFF_MS, { coordinatorAgentId: 'coord' })).count).toBe(0)
    expect((await getDispatchedPendingStats(exec, now(), CUTOFF_MS)).count).toBe(0)
  })

  it('the exclusions hold for the stale side too (an old report is not "stale work")', async () => {
    const exec = uniq('exec')
    await addMessage(exec, 'coord', 'old report', { ageSeconds: 5 * 3600 })
    await addMessage(exec, uniq('peer'), 'old delegation', { ageSeconds: 5 * 3600 })
    const stats = await getDispatchedPendingStats(exec, now(), CUTOFF_MS, { coordinatorAgentId: 'coord' })
    expect(stats.count).toBe(0)
    expect(stats.hasStale).toBe(true) // only the delegation
    const onlyReport = uniq('exec')
    await addMessage(onlyReport, 'coord', 'old report', { ageSeconds: 5 * 3600 })
    expect((await getDispatchedPendingStats(onlyReport, now(), CUTOFF_MS, { coordinatorAgentId: 'coord' })).hasStale).toBe(false)
  })
})

describe('hasOpenInboundQuestion: a stale inbound is not live work', () => {
  const nowSec = () => Math.floor(Date.now() / 1000)
  async function ledger(agent: string, direction: 'in' | 'out', createdAt: number): Promise<void> {
    await dbx.run('INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)', agent, 'chat', direction, String(Math.random()), 'x', createdAt)
  }
  const opts = () => ({ nowMs: Date.now(), staleCutoffMs: CUTOFF_MS })

  // Other agents' rows: a fresh open question and a fresh reply, neither is the asked agent's.
  beforeEach(async () => {
    await ledger('other-asked', 'in', nowSec() - 30)
    await ledger('other-answered', 'out', nowSec() - 5)
  })

  it('a recent unanswered inbound is open', async () => {
    const a = uniq('q')
    await ledger(a, 'in', nowSec() - 60)
    expect(await hasOpenInboundQuestion(a, opts())).toBe(true)
  })

  it('an unanswered inbound older than the cutoff no longer blocks (logging stopped months ago)', async () => {
    const a = uniq('q')
    await ledger(a, 'in', nowSec() - 100 * 24 * 3600)
    expect(await hasOpenInboundQuestion(a, opts())).toBe(false)
    // Legacy call shape (no cutoff): the old behaviour, untouched.
    expect(await hasOpenInboundQuestion(a)).toBe(true)
  })

  it('just inside the cutoff still blocks, at the cutoff it does not', async () => {
    const inside = uniq('q')
    await ledger(inside, 'in', nowSec() - (CUTOFF_MS / 1000) + 30)
    expect(await hasOpenInboundQuestion(inside, opts())).toBe(true)
    const edge = uniq('q')
    await ledger(edge, 'in', nowSec() - (CUTOFF_MS / 1000) - 1)
    expect(await hasOpenInboundQuestion(edge, opts())).toBe(false)
  })

  it('an answered inbound is closed either way', async () => {
    const a = uniq('q')
    await ledger(a, 'in', nowSec() - 120)
    await ledger(a, 'out', nowSec() - 60)
    expect(await hasOpenInboundQuestion(a, opts())).toBe(false)
  })
})

describe('streakBelongsToPreviousSession', () => {
  const start = 10_000_000

  it('a streak that began before the current session started belongs to the old one', () => {
    expect(streakBelongsToPreviousSession(start - 3 * HOUR_MS, start)).toBe(true)
  })

  it('a streak inside the current session is kept', () => {
    expect(streakBelongsToPreviousSession(start + 5 * 60_000, start)).toBe(false)
  })

  it('process-age jitter around the start does not flap the streak', () => {
    expect(streakBelongsToPreviousSession(start - SESSION_START_TOLERANCE_MS + 1, start)).toBe(false)
    expect(streakBelongsToPreviousSession(start - SESSION_START_TOLERANCE_MS - 1, start)).toBe(true)
  })

  it('no streak or an unknown session start means "cannot tell": keep', () => {
    expect(streakBelongsToPreviousSession(null, start)).toBe(false)
    expect(streakBelongsToPreviousSession(start - HOUR_MS, null)).toBe(false)
  })
})

describe('readContextTokensFromProjectDir: pinned to the active session', () => {
  let tmp: string
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'ctx-active-session-')) })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  const USAGE = JSON.stringify({ message: { usage: { input_tokens: 400_000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 0 } } })

  function transcript(name: string, mtimeMs: number): { configDir: string; workDir: string } {
    const configDir = join(tmp, '.claude')
    const workDir = join(tmp, 'work')
    const dir = join(configDir, 'projects', workDir.replace(/[/.]/g, '-'))
    mkdirSync(dir, { recursive: true })
    const f = join(dir, name)
    writeFileSync(f, USAGE)
    utimesSync(f, mtimeMs / 1000, mtimeMs / 1000)
    return { configDir, workDir }
  }

  it('a transcript from before the session started is the previous session: 0, not its 410k', () => {
    const sessionStart = Date.now() - 10 * 60_000
    const { configDir, workDir } = transcript('old.jsonl', sessionStart - 60 * 60_000)
    expect(readContextTokensFromProjectDir(workDir, configDir, { sessionStartMs: sessionStart })).toBe(0)
  })

  it('a transcript written after the session started is measured as before', () => {
    const sessionStart = Date.now() - 10 * 60_000
    const { configDir, workDir } = transcript('live.jsonl', sessionStart + 60_000)
    expect(readContextTokensFromProjectDir(workDir, configDir, { sessionStartMs: sessionStart })).toBe(410_000)
  })

  it('without a session start the newest transcript is used (unchanged behaviour)', () => {
    const { configDir, workDir } = transcript('old.jsonl', Date.now() - 60 * 60_000)
    expect(readContextTokensFromProjectDir(workDir, configDir)).toBe(410_000)
  })

  it('a missing projects dir stays null (fail-closed, misconfigured config root), even with a session start', () => {
    expect(readContextTokensFromProjectDir(join(tmp, 'miss'), join(tmp, 'nope'), { sessionStartMs: Date.now() })).toBeNull()
  })
})

describe('readContextTokensFromProjectDir: a live session without a usage line yet is 0, not unmeasurable', () => {
  let tmp: string
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'ctx-no-usage-')) })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  const USAGE = JSON.stringify({ message: { usage: { input_tokens: 5_000, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 0 } } })
  const NO_USAGE = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
    JSON.stringify({ type: 'summary', summary: 'x' }),
  ].join('\n')

  function layout(): { configDir: string; workDir: string; dir: string } {
    const configDir = join(tmp, '.claude')
    const workDir = join(tmp, 'work')
    const dir = join(configDir, 'projects', workDir.replace(/[/.]/g, '-'))
    mkdirSync(dir, { recursive: true })
    return { configDir, workDir, dir }
  }
  function write(dir: string, name: string, body: string, mtimeMs: number): void {
    const f = join(dir, name)
    writeFileSync(f, body)
    utimesSync(f, mtimeMs / 1000, mtimeMs / 1000)
  }
  const start = () => Date.now() - 10 * 60_000

  it('transcript of the active session, no usage line: 0 and no unmeasurable reason', () => {
    const { configDir, workDir, dir } = layout()
    const sessionStartMs = start()
    write(dir, 's.jsonl', NO_USAGE, sessionStartMs + 60_000)
    expect(readContextTokensDetailed(workDir, configDir, { sessionStartMs })).toEqual({ tokens: 0, unmeasurableReason: null })
  })

  it('empty (just created) transcript of the active session: 0', () => {
    const { configDir, workDir, dir } = layout()
    const sessionStartMs = start()
    write(dir, 's.jsonl', '', sessionStartMs + 1_000)
    expect(readContextTokensFromProjectDir(workDir, configDir, { sessionStartMs })).toBe(0)
  })

  it('a torn last line next to readable lines does not make it unmeasurable', () => {
    const { configDir, workDir, dir } = layout()
    const sessionStartMs = start()
    write(dir, 's.jsonl', `${NO_USAGE}\n{"type":"assist`, sessionStartMs + 1_000)
    expect(readContextTokensFromProjectDir(workDir, configDir, { sessionStartMs })).toBe(0)
  })

  it('usage that sums to zero counts as no usage: 0', () => {
    const { configDir, workDir, dir } = layout()
    const sessionStartMs = start()
    write(dir, 's.jsonl', JSON.stringify({ message: { usage: { input_tokens: 0, output_tokens: 7 } } }), sessionStartMs + 1_000)
    expect(readContextTokensFromProjectDir(workDir, configDir, { sessionStartMs })).toBe(0)
  })

  it('an earlier usage line still wins over later lines without one (no regression of the measurement)', () => {
    const { configDir, workDir, dir } = layout()
    const sessionStartMs = start()
    write(dir, 's.jsonl', `${USAGE}\n${NO_USAGE}`, sessionStartMs + 1_000)
    expect(readContextTokensFromProjectDir(workDir, configDir, { sessionStartMs })).toBe(6_000)
  })

  it('a non-empty transcript in which NO line parses stays null, with a reason', () => {
    const { configDir, workDir, dir } = layout()
    const sessionStartMs = start()
    write(dir, 's.jsonl', 'not json at all\nstill not json', sessionStartMs + 1_000)
    const r = readContextTokensDetailed(workDir, configDir, { sessionStartMs })
    expect(r.tokens).toBeNull()
    expect(r.unmeasurableReason).toMatch(/not parseable/)
  })

  it('a transcript that cannot be read stays null, with the error as the reason', () => {
    const { configDir, workDir, dir } = layout()
    const sessionStartMs = start()
    // A directory named like a transcript: stat works, readFile throws EISDIR.
    mkdirSync(join(dir, 'broken.jsonl'))
    utimesSync(join(dir, 'broken.jsonl'), (sessionStartMs + 1_000) / 1000, (sessionStartMs + 1_000) / 1000)
    const r = readContextTokensDetailed(workDir, configDir, { sessionStartMs })
    expect(r.tokens).toBeNull()
    expect(r.unmeasurableReason).toMatch(/read error/)
  })

  it('missing project directory stays null, with the path in the reason', () => {
    const r = readContextTokensDetailed(join(tmp, 'miss'), join(tmp, 'nope'), { sessionStartMs: Date.now() })
    expect(r.tokens).toBeNull()
    expect(r.unmeasurableReason).toMatch(/directory missing/)
  })

  it('without a session start the no-usage transcript cannot be attributed to the live session: null, says why', () => {
    const { configDir, workDir, dir } = layout()
    write(dir, 's.jsonl', NO_USAGE, Date.now() - 60_000)
    const r = readContextTokensDetailed(workDir, configDir)
    expect(r.tokens).toBeNull()
    expect(r.unmeasurableReason).toMatch(/session start is unknown/)
  })

  it('no transcript at all and no session start stays null', () => {
    const { configDir, workDir } = layout()
    const r = readContextTokensDetailed(workDir, configDir)
    expect(r.tokens).toBeNull()
    expect(r.unmeasurableReason).toMatch(/no transcript file/)
  })
})
