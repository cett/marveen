import { describe, it, expect, beforeEach } from 'vitest'
import {
  dbx,
  logSkillUsage, getSkillUsageRows, getSkillUsageStats,
  logConfigChange, getRecentConfigChanges,
  logStoreFileEvent, getRecentStoreFileEvents,
  queryAuditLog,
  pruneAuditLogs,
  stampMessageTrace,
  expireTimedOutApprovals,
  upsertOtelSpan, closeOtelSpan, getOtelTrace, listOtelTraces,
  createAgentMessage,
  createApproval,
  pruneConversationLog, pruneAgentMessages,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { asSystem } from './helpers/as-admin.js'

// Every test gets its own database (useTestDb). The fixtures that earlier tests of this file used to leave behind
// are set up per test below, so each test reads only what it sets up.
useTestDb()

// --- Skill Usage ---

describe('logSkillUsage / getSkillUsageRows / getSkillUsageStats', () => {
  beforeEach(async () => {
    await logSkillUsage('test-agent-d', 'fleet-dashboard-api', 'tool_call', 'sess-abc')
    await logSkillUsage('test-agent-d', 'fleet-dashboard-api', 'skill_read', null)
    await logSkillUsage('test-agent-d', 'skill-factory', 'tool_call')
  })

  it('logSkillUsage inserts a row', async () => {
    const rows = await getSkillUsageRows({ agentId: 'test-agent-d' })
    expect(rows.length).toBeGreaterThanOrEqual(3)
    expect(rows[0].skill_name).toBeDefined()
  })

  it('getSkillUsageRows filters by skillName', async () => {
    const rows = await getSkillUsageRows({ agentId: 'test-agent-d', skillName: 'fleet-dashboard-api' })
    expect(rows.every(r => r.skill_name === 'fleet-dashboard-api')).toBe(true)
    expect(rows.length).toBeGreaterThanOrEqual(2)
  })

  it('getSkillUsageRows respects limit', async () => {
    const rows = await getSkillUsageRows({ agentId: 'test-agent-d', limit: 1 })
    expect(rows.length).toBe(1)
  })

  it('getSkillUsageStats returns aggregated stats', async () => {
    const stats = await getSkillUsageStats()
    const fa = stats.find(s => s.skill_name === 'fleet-dashboard-api')
    expect(fa).toBeDefined()
    expect(fa!.call_count).toBeGreaterThanOrEqual(1)
    expect(fa!.read_count).toBeGreaterThanOrEqual(1)
  })

  it('getSkillUsageStats with sinceSecs filters old rows', async () => {
    // With sinceSecs=86400 (1 day from now) => cutoff = now - 86400 = yesterday
    // Our just-inserted rows should still be included since they're recent
    const stats = await getSkillUsageStats(86400)
    expect(Array.isArray(stats)).toBe(true)
  })
})

// --- Config Change Log ---

describe('logConfigChange / getRecentConfigChanges', () => {
  it('inserts a config change and reads it back', async () => {
    await logConfigChange('CHANNEL_TOKEN', 'old-token', 'new-token', 'test-admin')
    await logConfigChange('MAIN_AGENT_ID', null, 'marveen', 'test-admin')
    const changes = await getRecentConfigChanges(100)
    const tok = changes.find(c => c.key === 'CHANNEL_TOKEN' && c.actor === 'test-admin')
    expect(tok).toBeDefined()
    expect(tok!.old_value).toBe('old-token')
    expect(tok!.new_value).toBe('new-token')
  })

  it('getRecentConfigChanges respects limit', async () => {
    await logConfigChange('CHANNEL_TOKEN', 'old-token', 'new-token', 'test-admin')
    await logConfigChange('MAIN_AGENT_ID', null, 'marveen', 'test-admin')
    const changes = await getRecentConfigChanges(1)
    expect(changes.length).toBe(1)
  })
})

// --- Store File Audit ---

describe('logStoreFileEvent / getRecentStoreFileEvents', () => {
  it('inserts and retrieves store file events', async () => {
    await logStoreFileEvent('test/myfile.json', 'create', 0, 1024, 'test-agent-d')
    await logStoreFileEvent('test/secret.key', 'create', 1, 256, null)
    const events = await getRecentStoreFileEvents(100)
    const mine = events.find(e => e.rel_path === 'test/myfile.json')
    expect(mine).toBeDefined()
    expect(mine!.agent).toBe('test-agent-d')
    expect(mine!.file_size).toBe(1024)
  })
})

// --- Unified Audit Log Query ---

describe('queryAuditLog', () => {
  // the config and store rows the queries below look for
  beforeEach(async () => {
    await logConfigChange('CHANNEL_TOKEN', 'old-token', 'new-token', 'test-admin')
    await logConfigChange('MAIN_AGENT_ID', null, 'marveen', 'test-admin')
    await logStoreFileEvent('test/myfile.json', 'create', 0, 1024, 'test-agent-d')
  })

  it('queries config source', async () => {
    const { entries } = await queryAuditLog({ sources: ['config'], limit: 50 })
    expect(entries.some(e => e.source === 'config')).toBe(true)
  })

  it('queries store source', async () => {
    const { entries } = await queryAuditLog({ sources: ['store'], limit: 50 })
    expect(entries.some(e => e.source === 'store')).toBe(true)
  })

  it('queries all sources when empty array', async () => {
    const { entries } = await queryAuditLog({ sources: [], limit: 50 })
    expect(entries.length).toBeGreaterThan(0)
  })

  it('filters by q (full-text search)', async () => {
    const { entries } = await queryAuditLog({ sources: ['config'], q: 'CHANNEL_TOKEN', limit: 10 })
    expect(entries.every(e => JSON.stringify(e).includes('CHANNEL_TOKEN'))).toBe(true)
  })

  it('queries idea source without crashing', async () => {
    const { entries } = await queryAuditLog({ sources: ['idea'], limit: 10 })
    expect(Array.isArray(entries)).toBe(true)
  })

  it('queries diary source (daily_logs + memories)', async () => {
    const { entries } = await queryAuditLog({ sources: ['diary'], limit: 10 })
    expect(Array.isArray(entries)).toBe(true)
  })

  it('filters by from/to timestamps', async () => {
    const now = Math.floor(Date.now() / 1000)
    const { entries } = await queryAuditLog({ sources: ['config'], from: now - 60, to: now + 60, limit: 50 })
    expect(Array.isArray(entries)).toBe(true)
  })
})

describe('queryAuditLog pagination (offset + total)', () => {
  const ACTOR = 'test-page-actor'

  beforeEach(async () => {
    for (let i = 0; i < 25; i++) {
      await logConfigChange(`test-page-key-${i}`, null, String(i), ACTOR)
    }
  })

  it('reports a total independent of limit, not just the returned page length', async () => {
    const { entries, total } = await queryAuditLog({ sources: ['config'], q: ACTOR, limit: 10 })
    expect(entries.length).toBe(10)
    expect(total).toBeGreaterThanOrEqual(25)
  })

  it('offset pages are contiguous and non-overlapping', async () => {
    const page1 = await queryAuditLog({ sources: ['config'], q: ACTOR, limit: 10, offset: 0 })
    const page2 = await queryAuditLog({ sources: ['config'], q: ACTOR, limit: 10, offset: 10 })
    const page3 = await queryAuditLog({ sources: ['config'], q: ACTOR, limit: 10, offset: 20 })

    expect(page1.entries.length).toBe(10)
    expect(page2.entries.length).toBe(10)
    expect(page3.entries.length).toBeGreaterThanOrEqual(5)

    const ids1 = page1.entries.map(e => e.id)
    const ids2 = page2.entries.map(e => e.id)
    const ids3 = page3.entries.map(e => e.id)
    // No id appears on more than one page.
    expect(new Set([...ids1, ...ids2, ...ids3]).size).toBe(ids1.length + ids2.length + ids3.length)

    // Same DESC ordering as an unpaged, larger fetch: the concatenation of
    // the three pages must equal the first 25+ rows of a single big fetch.
    const unpaged = await queryAuditLog({ sources: ['config'], q: ACTOR, limit: 30 })
    expect([...ids1, ...ids2, ...ids3]).toEqual(unpaged.entries.map(e => e.id))
  })

  it('an out-of-range offset returns an empty page but keeps the real total', async () => {
    const { entries, total } = await queryAuditLog({ sources: ['config'], q: ACTOR, limit: 10, offset: 10_000 })
    expect(entries).toEqual([])
    expect(total).toBeGreaterThanOrEqual(25)
  })

  it('defaults offset to 0 when omitted', async () => {
    const withDefault = await queryAuditLog({ sources: ['config'], q: ACTOR, limit: 5 })
    const explicitZero = await queryAuditLog({ sources: ['config'], q: ACTOR, limit: 5, offset: 0 })
    expect(withDefault.entries.map(e => e.id)).toEqual(explicitZero.entries.map(e => e.id))
  })
})

// --- Audit Log Prune ---

describe('pruneAuditLogs', () => {
  it('runs without throwing and reports what it removed (audit-retention-prune.test.ts pins the detail)', async () => {
    const r = await pruneAuditLogs()
    expect(r.deletedTotal).toBe(0)
  })

  // hook_audit_log previously had no automatic sweep at all: pruneHookAuditLog()
  // only ever ran via a manual POST /api/hook-audit/prune call. This pins the
  // fix -- pruneAuditLogs() must now also sweep it, using its own `ts` column
  // (not created_at, which hook_audit_log doesn't have).
  it('also prunes hook_audit_log rows older than AUDIT_LOG_RETENTION_DAYS', async () => {
    const now = Math.floor(Date.now() / 1000)
    const oldTs = now - 200 * 86400 // well past the 90-day default retention
    await dbx.run(
      "INSERT INTO hook_audit_log (ts, agent_id, hook_type, verdict) VALUES (?, ?, ?, ?)",
      oldTs, 'test-hook-agent-old', 'PreToolUse', 'allow',
    )
    await dbx.run(
      "INSERT INTO hook_audit_log (ts, agent_id, hook_type, verdict) VALUES (?, ?, ?, ?)",
      now, 'test-hook-agent-fresh', 'PreToolUse', 'allow',
    )

    await pruneAuditLogs()

    const remaining = await dbx.all<{ agent_id: string }>(
      "SELECT agent_id FROM hook_audit_log WHERE agent_id IN ('test-hook-agent-old', 'test-hook-agent-fresh')",
    )
    const remainingIds = remaining.map(r => r.agent_id)
    expect(remainingIds).not.toContain('test-hook-agent-old')
    expect(remainingIds).toContain('test-hook-agent-fresh')
  })

  // otel_spans.start_ms is milliseconds, unlike every other audit table's
  // second-resolution timestamp column -- this pins that pruneOtelSpans()
  // computes its cutoff in ms (a Math.floor(Date.now()/1000) regression here
  // would prune everything, since a second-based cutoff is ~1000x too old).
  it('also prunes otel_spans rows older than OTEL_SPAN_RETENTION_DAYS', async () => {
    const now = Date.now()
    const oldStartMs = now - 60 * 86400000 // well past the 30-day default retention
    await dbx.run(
      "INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms) VALUES (?, ?, ?, ?, ?)",
      'trace-test-otel-old', 'span-test-otel-old', 'test-otel-agent', 'test.op', oldStartMs,
    )
    await dbx.run(
      "INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms) VALUES (?, ?, ?, ?, ?)",
      'trace-test-otel-fresh', 'span-test-otel-fresh', 'test-otel-agent', 'test.op', now,
    )

    await pruneAuditLogs()

    const remaining = await dbx.all<{ trace_id: string }>(
      "SELECT trace_id FROM otel_spans WHERE trace_id IN ('trace-test-otel-old', 'trace-test-otel-fresh')",
    )
    const remainingIds = remaining.map(r => r.trace_id)
    expect(remainingIds).not.toContain('trace-test-otel-old')
    expect(remainingIds).toContain('trace-test-otel-fresh')
  })
})

// --- Message log pruning (conversation_log + agent_messages) ---

describe('pruneConversationLog / pruneAgentMessages', () => {
  it('pruneConversationLog deletes rows older than MESSAGE_LOG_RETENTION_DAYS', async () => {
    const now = Math.floor(Date.now() / 1000)
    const oldTs = now - 200 * 86400 // well past the 90-day default retention
    await dbx.run(
      "INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      'test-convlog-agent', 'chat-1', 'in', 'msg-old', 'old message', oldTs,
    )
    await dbx.run(
      "INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      'test-convlog-agent', 'chat-1', 'in', 'msg-fresh', 'fresh message', now,
    )

    await pruneConversationLog()

    const remaining = await dbx.all<{ message_id: string }>(
      "SELECT message_id FROM conversation_log WHERE agent_id = 'test-convlog-agent'",
    )
    const remainingIds = remaining.map(r => r.message_id)
    expect(remainingIds).not.toContain('msg-old')
    expect(remainingIds).toContain('msg-fresh')
  })

  // Deliberately no status carve-out: a message still 'pending' 200 days
  // later is pruned the same as a 'done' one, matching every other age-only
  // prune function in this file.
  it('pruneAgentMessages deletes rows older than MESSAGE_LOG_RETENTION_DAYS regardless of status', async () => {
    const now = Math.floor(Date.now() / 1000)
    const oldTs = now - 200 * 86400
    await dbx.run(
      "INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at) VALUES (?, ?, ?, ?, ?)",
      'test-msg-agent', 'test-to', 'old pending message', 'pending', oldTs,
    )
    await dbx.run(
      "INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at) VALUES (?, ?, ?, ?, ?)",
      'test-msg-agent', 'test-to', 'fresh done message', 'done', now,
    )

    await pruneAgentMessages()

    const remaining = await dbx.all<{ content: string }>(
      "SELECT content FROM agent_messages WHERE from_agent = 'test-msg-agent'",
    )
    const remainingContents = remaining.map(r => r.content)
    expect(remainingContents).not.toContain('old pending message')
    expect(remainingContents).toContain('fresh done message')
  })
})

// --- Message Trace Stamping ---

describe('stampMessageTrace', () => {
  it('stamps trace on a pending message', async () => {
    const msg = await createAgentMessage('test-from', 'test-to', 'trace test')
    const ok = await stampMessageTrace(msg.id, 'trace-test-001', 'span-001', null)
    expect(ok).toBe(true)
    // Second stamp on same message returns false (already has trace_id)
    const ok2 = await stampMessageTrace(msg.id, 'trace-test-002', 'span-002', null)
    expect(ok2).toBe(false)
  })
})

// --- Approval Expiry ---

describe('expireTimedOutApprovals', () => {
  it('expires approvals past their timeout', async () => {
    const pastTimeout = Math.floor(Date.now() / 1000) - 10
    await dbx.run(
      `INSERT INTO approvals (id, agent_id, category, action_description, status, timeout_at, requested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      'test-exp-1', 'test-agent-approvals', 'code_exec', 'run tests', 'pending', pastTimeout, pastTimeout - 100,
    )
    // the timeout sweeper is a named system job (the decision guard, migration 0012, refuses any other context)
    const count = await asSystem(() => expireTimedOutApprovals())
    expect(count).toBeGreaterThanOrEqual(1)
    const row = await dbx.get<{ status: string }>("SELECT status FROM approvals WHERE id = 'test-exp-1'")
    expect(row!.status).toBe('timeout')
  })
})

// --- OTel Spans ---

describe('upsertOtelSpan / closeOtelSpan / getOtelTrace / listOtelTraces', () => {
  const traceId = 'trace-test-otel-1'

  it('upsertOtelSpan inserts a new span', async () => {
    await upsertOtelSpan({
      trace_id: traceId,
      span_id: 'span-a',
      parent_span_id: null,
      agent_id: 'test-agent-d',
      operation: 'test-op',
      start_ms: Date.now(),
      attributes: null,
    })
    const trace = await getOtelTrace(traceId)
    expect(trace.length).toBe(1)
    expect(trace[0].operation).toBe('test-op')
    expect(trace[0].status).toBe('running')
  })

  it('upsertOtelSpan updates existing span on conflict', async () => {
    // the row the conflict path updates
    await upsertOtelSpan({
      trace_id: traceId,
      span_id: 'span-a',
      parent_span_id: null,
      agent_id: 'test-agent-d',
      operation: 'test-op',
      start_ms: Date.now(),
      attributes: null,
    })
    await upsertOtelSpan({
      trace_id: traceId,
      span_id: 'span-a',
      parent_span_id: null,
      agent_id: 'test-agent-d',
      operation: 'test-op',
      start_ms: Date.now(),
      end_ms: Date.now() + 100,
      status: 'ok',
      attributes: null,
    })
    const trace = await getOtelTrace(traceId)
    expect(trace[0].status).toBe('ok')
    expect(trace[0].end_ms).not.toBeNull()
  })

  it('closeOtelSpan updates the span status and end_ms', async () => {
    await upsertOtelSpan({
      trace_id: traceId,
      span_id: 'span-b',
      parent_span_id: 'span-a',
      agent_id: 'test-agent-d',
      operation: 'child-op',
      start_ms: Date.now(),
      attributes: null,
    })
    const ok = await closeOtelSpan(traceId, 'span-b', Date.now() + 50, 'ok')
    expect(ok).toBe(true)
    const trace = await getOtelTrace(traceId)
    const spanB = trace.find(s => s.span_id === 'span-b')
    expect(spanB?.status).toBe('ok')
  })

  it('closeOtelSpan returns false for non-existent span', async () => {
    // a foreign open span in the same trace: an UPDATE without its WHERE would close it and return true
    await upsertOtelSpan({
      trace_id: traceId,
      span_id: 'span-foreign',
      parent_span_id: null,
      agent_id: 'test-agent-d',
      operation: 'foreign-op',
      start_ms: Date.now(),
      attributes: null,
    })
    expect(await closeOtelSpan(traceId, 'no-span', 0, 'ok')).toBe(false)
    const trace = await getOtelTrace(traceId)
    expect(trace.find(s => s.span_id === 'span-foreign')?.status).toBe('running')
  })

  it('listOtelTraces returns summaries of root spans', async () => {
    // the root span the summary is built from
    await upsertOtelSpan({
      trace_id: traceId,
      span_id: 'span-a',
      parent_span_id: null,
      agent_id: 'test-agent-d',
      operation: 'test-op',
      start_ms: Date.now(),
      attributes: null,
    })
    const traces = await listOtelTraces(50)
    expect(Array.isArray(traces)).toBe(true)
    const mine = traces.find(t => t.trace_id === traceId)
    expect(mine).toBeDefined()
    expect(mine!.root_operation).toBe('test-op')
  })
})
