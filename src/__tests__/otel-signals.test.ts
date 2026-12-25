import { describe, it, expect, beforeEach } from 'vitest'
import { appendTaskRun, upsertOtelSpan, getOtelTrace } from '../db.js'
import { collectRegistryMetrics, resetMetricValues } from '../otel-metrics.js'
import { recordMessageDelivered, countExportFailure, countExportRejected } from '../otel-signals.js'
import { recordMessageFailure } from '../web/message-router.js'
import { seedDbx, testDdl, useTestDb } from './helpers/with-test-db.js'

// Every test starts on a fresh database (useTestDb), so no queue table needs clearing between tests.
const { dbx } = useTestDb()

beforeEach(() => {
  resetMetricValues()
})

const metric = async (name: string) => (await collectRegistryMetrics()).find((m) => m.name === name)
const points = async (name: string) => {
  const m = await metric(name)
  return ((m?.sum ?? m?.gauge ?? m?.histogram)?.dataPoints ?? []) as any[]
}
const attrMap = (p: any) => Object.fromEntries(p.attributes.map((a: any) => [a.key, a.value.stringValue]))

describe('scheduled runs', () => {
  it('appendTaskRun counts each occurrence by schedule and status', async () => {
    await appendTaskRun('nightly', 'agent-a', 'fired')
    await appendTaskRun('nightly', 'agent-a', 'fired')
    await appendTaskRun('nightly', 'agent-a', 'error')
    const byStatus = Object.fromEntries((await points('marveen.schedule.runs')).map((p) => [attrMap(p).status, p.asInt]))
    expect(byStatus).toEqual({ fired: '2', error: '1' })
    expect(attrMap((await points('marveen.schedule.runs'))[0]).schedule).toBe('nightly')
  })
})

describe('inter-agent messages', () => {
  it('reads queue depth and oldest pending age from the table, and counts neither content nor agents', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const ins = (status: string, createdAt: number) => seedDbx(dbx).run(
      "INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at) VALUES ('a', 'b', 'secret text', ?, ?)", status, createdAt)
    await ins('pending', nowSec - 120)
    await ins('pending', nowSec - 30)
    await ins('done', nowSec - 500)
    expect((await points('marveen.agent_messages.pending'))[0].asDouble).toBe(2)
    expect((await points('marveen.agent_messages.oldest_pending_age'))[0].asDouble).toBeGreaterThanOrEqual(120)
    expect(JSON.stringify(await collectRegistryMetrics())).not.toContain('secret text')
  })

  it('an empty queue reports a depth of 0 and no age', async () => {
    expect((await points('marveen.agent_messages.pending'))[0].asDouble).toBe(0)
    expect(await metric('marveen.agent_messages.oldest_pending_age')).toBeUndefined()
  })

  it('records delivery latency from created_at', async () => {
    recordMessageDelivered(Math.floor(Date.now() / 1000) - 7)
    const dp = (await points('marveen.agent_messages.delivery.duration'))[0]
    expect(dp.count).toBe('1')
    expect(dp.sum).toBeGreaterThanOrEqual(6)
    expect((await points('marveen.agent_messages.delivered'))[0].asInt).toBe('1')
  })

  it('a failed message is counted by reason and its span is closed as error (abandoned/inject-failed spans never stay open)', async () => {
    await upsertOtelSpan({
      trace_id: 'trace-sig-1', span_id: 'span-sig-1', parent_span_id: null, agent_id: 'a',
      operation: 'a->b', start_ms: 1000, attributes: null,
    })
    await recordMessageFailure({ trace_id: 'trace-sig-1', span_id: 'span-sig-1' }, 'abandoned')
    const span = (await getOtelTrace('trace-sig-1'))[0]
    expect(span.status).toBe('error')
    expect(span.end_ms).not.toBeNull()
    expect(attrMap((await points('marveen.agent_messages.failed'))[0]).reason).toBe('abandoned')
  })

  it('a failed message without span ids is still counted', async () => {
    await recordMessageFailure({ trace_id: null, span_id: null }, 'error')
    expect(await points('marveen.agent_messages.failed')).toHaveLength(1)
  })
})

describe('Telegram channel events', () => {
  it('exposes counts per status and the oldest pending age, never content or user names', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const ins = (updateId: number, status: string, createdAt: number) => seedDbx(dbx).run(
      "INSERT INTO incoming_events (source, update_id, chat_id, user_id, username, message_id, kind, content, meta, status, created_at) VALUES ('telegram', ?, 1, 2, 'some_user', 3, 'text', 'hello private text', '{}', ?, ?)",
      updateId, status, createdAt)
    await ins(1, 'pending', nowSec - 90)
    await ins(2, 'delivered', nowSec - 10)
    await ins(3, 'delivered', nowSec - 5)
    const byStatus = Object.fromEntries((await points('marveen.channel.events')).map((p) => [attrMap(p).status, p.asDouble]))
    expect(byStatus).toEqual({ pending: 1, delivered: 2 })
    expect((await points('marveen.channel.handoff.oldest_pending_age'))[0].asDouble).toBeGreaterThanOrEqual(90)
    const all = JSON.stringify(await collectRegistryMetrics())
    expect(all).not.toContain('hello private text')
    expect(all).not.toContain('some_user')
  })
})

describe('exporter health counters', () => {
  it('label the signal with the marveen.otel.signal key, not a bare "signal"', async () => {
    countExportFailure('traces')
    countExportFailure('metrics')
    countExportFailure('metrics')
    countExportRejected('traces', 4)
    const failures = await points('marveen.otel.export.failures')
    expect(failures.map((p) => p.attributes.map((a: any) => a.key))).toEqual(failures.map(() => ['marveen.otel.signal']))
    expect(Object.fromEntries(failures.map((p) => [attrMap(p)['marveen.otel.signal'], p.asInt]))).toEqual({ traces: '1', metrics: '2' })
    const rejected = await points('marveen.otel.export.rejected')
    expect(rejected).toHaveLength(1)
    expect(attrMap(rejected[0])).toEqual({ 'marveen.otel.signal': 'traces' })
    expect(rejected[0].asInt).toBe('4')
  })

  it('drops an attribute key the metric does not declare (a bare "signal" is not one)', async () => {
    countExportFailure('traces')
    for (const p of await points('marveen.otel.export.failures')) expect(Object.keys(attrMap(p))).not.toContain('signal')
  })
})

describe('marveen.gate.decisions (written by the gate hooks)', () => {
  async function seedCount(gate: string, decision: string, reason: string, count: number, firstAt = 1_700_000_000) {
    await seedDbx(dbx).run(
      'INSERT INTO gate_decision_counts (gate, decision, reason, count, first_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      gate, decision, reason, count, firstAt, firstAt,
    )
  }

  it('is absent while no gate has counted anything', async () => {
    expect(await metric('marveen.gate.decisions')).toBeUndefined()
  })

  it('is a cumulative monotonic sum with one point per gate, decision and reason', async () => {
    await seedCount('destructive-gate', 'allow', '', 120)
    await seedCount('destructive-gate', 'deny', 'denied', 3, 1_700_000_500)
    const m = (await metric('marveen.gate.decisions'))!
    expect(m.sum?.isMonotonic).toBe(true)
    expect(m.sum?.aggregationTemporality).toBe(2)
    const byDecision = Object.fromEntries((await points('marveen.gate.decisions')).map((p) => [attrMap(p)['marveen.gate.decision'], p]))
    expect(byDecision['allow'].asInt).toBe('120')
    expect(byDecision['deny'].asInt).toBe('3')
    expect(attrMap(byDecision['deny'])).toEqual({
      'marveen.gate': 'destructive-gate', 'marveen.gate.decision': 'deny', 'marveen.gate.reason': 'denied',
    })
    // an allow has no reason attribute at all, not an empty one
    expect(attrMap(byDecision['allow'])['marveen.gate.reason']).toBeUndefined()
  })

  it('starts each series at the time of its first decision, not at the process start', async () => {
    await seedCount('secret-read-gate', 'allow', '', 5, 1_700_000_000)
    const [p] = await points('marveen.gate.decisions')
    expect(p.startTimeUnixNano).toBe('1700000000000000000')
  })

  it('is skipped, not fatal, when the table cannot be read', async () => {
    await testDdl(dbx, 'ALTER TABLE gate_decision_counts RENAME TO gate_decision_counts_gone')
    try {
      await expect(collectRegistryMetrics()).resolves.toBeInstanceOf(Array)
      expect(await metric('marveen.gate.decisions')).toBeUndefined()
    } finally {
      await testDdl(dbx, 'ALTER TABLE gate_decision_counts_gone RENAME TO gate_decision_counts')
    }
  })
})
