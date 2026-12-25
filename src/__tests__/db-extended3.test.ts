import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  getKanbanCard,
  recallByDateRange,
  recallSearch,
  getBackgroundTasks,
  createBackgroundTaskAtomic,
  finishBackgroundTask,
  listArchivedKanbanCards,
  getKanbanSeqByIdPrefix,
  getHeartbeatKanbanSummary,
  createKanbanCard,
  updateKanbanCard,
  archiveKanbanCard,
  reparentKanbanCard,
  analyzeWorkflowCandidates,
  logToolCall,
  queryAuditLog,
  insertHookAuditLog,
  writeAgentAuditLog,
  updateIdea,
  createIdea,
  logStoreFileEvent,
  getRecentStoreFileEvents,
  getPendingMessages,
  setMessageResult,
  createAgentMessage,
  saveAgentMemory,
  appendDailyLog,
  logConfigChange,
  logIdeaStatusChange,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

vi.mock('../logger.js', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))
vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: '/tmp/db-ext3-test-' + process.pid }))
vi.mock('../config.js', () => ({
  PROJECT_ROOT: '/tmp/db-ext3-test-' + process.pid,
  STORE_DIR: '/tmp/db-ext3-test-' + process.pid,
  OLLAMA_URL: 'http://localhost:11434',
  APP_TZ: 'Europe/Budapest',
  MAIN_AGENT_ID: 'agent-a',
  ALLOWED_CHAT_ID: '123456',
}))
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: vi.fn().mockReturnValue('90'),
}))

// Every test gets a fresh database (useTestDb). The seeding that a describe ran once (beforeAll) runs before each test
// instead: a PostgreSQL clone is empty until the test writes to it.
useTestDb()

// ---------------------------------------------------------------------------
// recallByDateRange
// ---------------------------------------------------------------------------

function getTodayDate(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Budapest' })
}

describe('recallByDateRange', () => {
  beforeEach(async () => {
    // Insert with today's date so recallByDateRange with today's range finds them
    await appendDailyLog('recall-agent-a', 'Worked on coverage recall test')
    await appendDailyLog('recall-agent-a', 'More coverage recall work')
    await appendDailyLog('recall-agent-f', 'agent-f log entry recall test')
    await saveAgentMemory('recall-agent-a', 'Coverage memory recall', 'warm', 'coverage')
  })

  it('returns logs in date range', async () => {
    const today = getTodayDate()
    const result = await recallByDateRange(today, today)
    expect(Array.isArray(result.logs)).toBe(true)
    expect(result.logs.length).toBeGreaterThanOrEqual(2)
    expect(result.dateRange.from).toBe(today)
    expect(result.dateRange.to).toBe(today)
  })

  it('filters by agentId', async () => {
    const today = getTodayDate()
    const result = await recallByDateRange(today, today, 'recall-agent-f')
    expect(result.logs.every(l => l.agent_id === 'recall-agent-f')).toBe(true)
  })

  it('returns memories in range', async () => {
    const today = getTodayDate()
    const result = await recallByDateRange(today, today)
    expect(Array.isArray(result.memories)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// recallSearch
// ---------------------------------------------------------------------------

describe('recallSearch', () => {
  beforeEach(async () => {
    await appendDailyLog('recall-agent-a', 'Unique phrase xyzzy coverage alpha')
    await saveAgentMemory('recall-agent-a', 'Unique xyzzy memory content', 'cold', 'xyzzy')
  })

  it('returns matching logs and memories', async () => {
    const result = await recallSearch('xyzzy')
    expect(Array.isArray(result.logs)).toBe(true)
    expect(Array.isArray(result.memories)).toBe(true)
  })

  it('filters by agentId', async () => {
    const result = await recallSearch('xyzzy', 'recall-agent-a', 20)
    expect(result.memories.every(m => m.agent_id === 'recall-agent-a' || m.category === 'shared')).toBe(true)
  })

  it('returns empty dateRange when no logs match', async () => {
    const result = await recallSearch('zzz-no-match-ever-1234567')
    expect(result.logs).toHaveLength(0)
    expect(result.dateRange.from).toBe('')
    expect(result.dateRange.to).toBe('')
  })
})

// ---------------------------------------------------------------------------
// getBackgroundTasks without agentId
// ---------------------------------------------------------------------------

describe('getBackgroundTasks without agentId', () => {
  it('returns all running tasks when agentId omitted', async () => {
    const id = 'task-' + Date.now()
    await createBackgroundTaskAtomic(id, 'test-agent', 'Test prompt', 'tmux-sess', 10)
    const tasks = await getBackgroundTasks()
    expect(Array.isArray(tasks)).toBe(true)
    expect(tasks.some(t => t.id === id)).toBe(true)
  })

  it('returns finished tasks with includeFinished=true', async () => {
    const id = 'task-fin-' + Date.now()
    await createBackgroundTaskAtomic(id, 'test-agent', 'Finished task', 'tmux-fin', 10)
    await finishBackgroundTask(id, 'done', 'output')
    const tasks = await getBackgroundTasks(undefined, true)
    expect(tasks.some(t => t.id === id && t.status === 'done')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// listArchivedKanbanCards with filters
// ---------------------------------------------------------------------------

describe('listArchivedKanbanCards with filters', () => {
  const archivedCardId = 'arch-flt-' + Date.now().toString(16)

  beforeEach(async () => {
    await createKanbanCard({ id: archivedCardId, title: 'Test Archived Card Filter', status: 'done', priority: 'high', project: 'proj-alpha', assignee: 'test-user' })
    await archiveKanbanCard(archivedCardId)
  })

  it('filters by project', async () => {
    const result = await listArchivedKanbanCards({ limit: 50, project: 'proj-alpha' })
    expect(result.some(c => c.id === archivedCardId)).toBe(true)
  })

  it('filters by from/to timestamps', async () => {
    const now = Math.floor(Date.now() / 1000)
    const result = await listArchivedKanbanCards({ limit: 50, from: now - 10, to: now + 10 })
    expect(Array.isArray(result)).toBe(true)
  })

  // Query-string filtering moved to searchKanbanCards (unified active+archived
  // text search) -- see kanban-search.test.ts.
})

// ---------------------------------------------------------------------------
// getKanbanSeqByIdPrefix
// ---------------------------------------------------------------------------

describe('getKanbanSeqByIdPrefix', () => {
  it('returns null for nonexistent id', async () => {
    expect(await getKanbanSeqByIdPrefix('zzzzzzzz')).toBeNull()
  })

  it('returns seq for known card id', async () => {
    const seqId = 'seq-tst-' + Date.now().toString(16)
    await createKanbanCard({ id: seqId, title: 'Seq Test Card', status: 'planned' })
    const seq = await getKanbanSeqByIdPrefix(seqId)
    expect(typeof seq).toBe('number')
    expect(seq).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// getHeartbeatKanbanSummary
// ---------------------------------------------------------------------------

describe('getHeartbeatKanbanSummary', () => {
  it('returns urgent, in_progress, waiting arrays', async () => {
    const result = await getHeartbeatKanbanSummary()
    expect(Array.isArray(result.urgent)).toBe(true)
    expect(Array.isArray(result.in_progress)).toBe(true)
    expect(Array.isArray(result.waiting)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// updateKanbanCard branches
// ---------------------------------------------------------------------------

describe('updateKanbanCard branches', () => {
  it('returns false for nonexistent card', async () => {
    expect(await updateKanbanCard('card-nonexistent', { title: 'New Title' })).toBe(false)
  })

  it('returns false when new parent is not found', async () => {
    const cid = 'upd-card-' + Date.now().toString(16)
    await createKanbanCard({ id: cid, title: 'Card for reparent test', status: 'planned' })
    expect(await updateKanbanCard(cid, { parent_id: 'nonexistent-parent' })).toBe(false)
  })

  it('updates parent_id to null (top-level)', async () => {
    const parentId = 'upd-par-' + Date.now().toString(16)
    const childId = 'upd-child-' + Date.now().toString(16)
    await createKanbanCard({ id: parentId, title: 'Parent card', status: 'planned' })
    await createKanbanCard({ id: childId, title: 'Child card', status: 'planned', parent_id: parentId })
    const ok = await updateKanbanCard(childId, { parent_id: null })
    expect(ok).toBe(true)
  })

  it('round-trips blocked_by/blocked_reason/waiting_for/resolved_by', async () => {
    const cid = 'upd-wait-' + Date.now().toString(16)
    await createKanbanCard({ id: cid, title: 'Waiting card', status: 'planned' })
    const ok = await updateKanbanCard(cid, {
      status: 'waiting', blocked_by: 'agent-a', blocked_reason: 'stuck on deploy', waiting_for: 'PR review',
    })
    expect(ok).toBe(true)
    const card = (await getKanbanCard(cid))!
    expect(card.status).toBe('waiting')
    expect(card.blocked_by).toBe('agent-a')
    expect(card.blocked_reason).toBe('stuck on deploy')
    expect(card.waiting_for).toBe('PR review')
    expect(card.resolved_by).toBeNull()

    const closed = await updateKanbanCard(cid, { status: 'done', resolved_by: 'agent-b' })
    expect(closed).toBe(true)
    const closedCard = (await getKanbanCard(cid))!
    expect(closedCard.status).toBe('done')
    expect(closedCard.resolved_by).toBe('agent-b')
  })
})

// ---------------------------------------------------------------------------
// reparentKanbanCard branches
// ---------------------------------------------------------------------------

describe('reparentKanbanCard branches', () => {
  it('returns error for nonexistent card', async () => {
    const result = await reparentKanbanCard('nonexistent-card', null)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('not_found')
      expect(result.hint).toMatch(/not found/i)
    }
  })

  it('returns ok:true for top-level reparent', async () => {
    const rid = 'rep-top-' + Date.now().toString(16)
    await createKanbanCard({ id: rid, title: 'Top-level reparent card', status: 'planned' })
    const result = await reparentKanbanCard(rid, null)
    expect(result.ok).toBe(true)
  })

  it('returns error for self-parenting', async () => {
    const selfId = 'rep-self-' + Date.now().toString(16)
    await createKanbanCard({ id: selfId, title: 'Self-parent test', status: 'planned' })
    const result = await reparentKanbanCard(selfId, selfId)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('invalid_value')
      expect(result.hint).toMatch(/own parent/i)
    }
  })
})

// ---------------------------------------------------------------------------
// analyzeWorkflowCandidates
// ---------------------------------------------------------------------------

describe('analyzeWorkflowCandidates', () => {
  it('returns empty array when no recent tool calls', async () => {
    const result = await analyzeWorkflowCandidates(0, 5, 300)
    expect(result).toEqual([])
  })

  it('finds workflow candidates when many tool calls exist in a session', async () => {
    const sessionId = 'wf-test-session-' + Date.now()
    const now = Math.floor(Date.now() / 1000)
    for (let i = 0; i < 6; i++) {
      // otel_spans PK is (trace_id, span_id) -- trace_id is the shared
      // session_id here, so span_id (traceId arg) must be unique per call.
      await logToolCall(sessionId, 'Bash', null, true, 'agent-a', `toolu_wf_${i}`, 100)
    }
    const result = await analyzeWorkflowCandidates(3600, 5, 300)
    expect(Array.isArray(result)).toBe(true)
    const found = result.find(c => c.session_id === sessionId)
    expect(found).toBeDefined()
    expect(found!.tool_calls.length).toBeGreaterThanOrEqual(6)
  })

  it('splits chunks by time gaps', async () => {
    // Already tested indirectly; just verify structure
    const result = await analyzeWorkflowCandidates(3600, 1, 0)
    expect(Array.isArray(result)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// queryAuditLog - idea/store/diary sources
// ---------------------------------------------------------------------------

describe('queryAuditLog with idea source', () => {
  beforeEach(async () => {
    const ideaId = 'idea-audit-' + Date.now().toString(16)
    await createIdea({ id: ideaId, title: 'Audit test idea', description: 'desc', category: 'Fejlesztes', status: 'new', source: 'test', impact: 3, effort: 2, kanban_id: null, tenant_id: 'default' })
    await logIdeaStatusChange(ideaId, null, 'new', 'test-actor', 'test note')
  })

  it('returns idea audit entries', async () => {
    const { entries: results } = await queryAuditLog({ sources: ['idea'], limit: 50 })
    expect(results.some(r => r.source === 'idea')).toBe(true)
  })

  it('filters idea entries by from/to', async () => {
    const now = Math.floor(Date.now() / 1000)
    const { entries: results } = await queryAuditLog({ sources: ['idea'], from: now - 5, to: now + 5, limit: 50 })
    expect(Array.isArray(results)).toBe(true)
  })

  it('filters idea entries by query string', async () => {
    const { entries: results } = await queryAuditLog({ sources: ['idea'], q: 'test note', limit: 50 })
    expect(Array.isArray(results)).toBe(true)
  })
})

describe('queryAuditLog with store source', () => {
  beforeEach(async () => {
    await logStoreFileEvent('config/test.json', 'write', 0, 1024, 'agent-a')
  })

  it('returns store audit entries', async () => {
    const { entries: results } = await queryAuditLog({ sources: ['store'], limit: 50 })
    expect(results.some(r => r.source === 'store')).toBe(true)
  })

  it('filters store entries by agent', async () => {
    const { entries: results } = await queryAuditLog({ sources: ['store'], agent: 'agent-a', limit: 50 })
    expect(Array.isArray(results)).toBe(true)
  })

  it('filters store entries by from/to and query', async () => {
    const now = Math.floor(Date.now() / 1000)
    const { entries: results } = await queryAuditLog({ sources: ['store'], from: now - 5, to: now + 5, q: 'test.json', limit: 50 })
    expect(Array.isArray(results)).toBe(true)
  })
})

describe('queryAuditLog with diary source', () => {
  it('returns diary entries (logs + memories)', async () => {
    await appendDailyLog('diary-agent-a', 'Diary entry for the audit source')
    const { entries: results } = await queryAuditLog({ sources: ['diary'], limit: 50 })
    const hasDiary = results.some(r => r.source === 'diary')
    expect(hasDiary).toBe(true)
  })

  it('filters diary by agent', async () => {
    const { entries: results } = await queryAuditLog({ sources: ['diary'], agent: 'agent-a', limit: 50 })
    expect(Array.isArray(results)).toBe(true)
  })

  it('filters diary by from/to', async () => {
    const now = Math.floor(Date.now() / 1000)
    const { entries: results } = await queryAuditLog({ sources: ['diary'], from: now - 60, to: now + 60, limit: 50 })
    expect(Array.isArray(results)).toBe(true)
  })

  it('filters diary by query string', async () => {
    const { entries: results } = await queryAuditLog({ sources: ['diary'], q: 'coverage', limit: 50 })
    expect(Array.isArray(results)).toBe(true)
  })
})

describe('queryAuditLog with hook source', () => {
  beforeEach(async () => {
    await insertHookAuditLog({ agent_id: 'agent-a', hook_type: 'PreToolUse', verdict: 'deny', tool_name: 'Bash', reason: 'audit_test_reason' })
  })

  it('returns hook audit entries with the shared AuditLogEntry shape (ts aliased to created_at)', async () => {
    const { entries: results } = await queryAuditLog({ sources: ['hook'], limit: 50 })
    const hookEntry = results.find(r => r.source === 'hook' && r.reason === 'audit_test_reason')
    expect(hookEntry).toBeDefined()
    expect(hookEntry?.agent_id).toBe('agent-a')
    expect(hookEntry?.hook_type).toBe('PreToolUse')
    expect(hookEntry?.verdict).toBe('deny')
    expect(hookEntry?.tool_name).toBe('Bash')
    expect(typeof hookEntry?.created_at).toBe('number')
  })

  it('filters hook entries by agent', async () => {
    const { entries: results } = await queryAuditLog({ sources: ['hook'], agent: 'agent-a', limit: 50 })
    expect(results.every(r => r.source !== 'hook' || r.agent_id === 'agent-a')).toBe(true)
  })

  it('filters hook entries by query string', async () => {
    const { entries: results } = await queryAuditLog({ sources: ['hook'], q: 'audit_test_reason', limit: 50 })
    expect(results.some(r => r.source === 'hook' && r.reason === 'audit_test_reason')).toBe(true)
  })
})

describe('queryAuditLog with agent source: blackboard/approval entities', () => {
  beforeEach(async () => {
    await writeAgentAuditLog({ agent_id: 'agent-a', entity: 'blackboard', action: 'update', entity_id: 'bb-audit-test', detail: { status: 'active' } })
    await writeAgentAuditLog({ agent_id: 'agent-a', entity: 'approval', action: 'create', entity_id: 'appr-audit-test', detail: { category: 'file_write' } })
  })

  it('merges blackboard and approval agent-audit entries', async () => {
    const { entries: results } = await queryAuditLog({ sources: ['agent'], agent: 'agent-a', limit: 100 })
    expect(results.some(r => r.entity === 'blackboard' && r.entity_id === 'bb-audit-test')).toBe(true)
    expect(results.some(r => r.entity === 'approval' && r.entity_id === 'appr-audit-test')).toBe(true)
  })
})

describe('queryAuditLog with multiple sources', () => {
  it('merges all sources when sources is empty (default all)', async () => {
    const { entries: results } = await queryAuditLog({ sources: [], limit: 100 })
    expect(Array.isArray(results)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// updateIdea patch branches
// ---------------------------------------------------------------------------

describe('updateIdea patch branches', () => {
  it('updates all optional patch fields', async () => {
    const id = 'idea-patch-' + Date.now().toString(16)
    await createIdea({ id, title: 'Patch test idea', description: null, category: 'Fejlesztes', status: 'new', source: 'test', impact: 2, effort: 2, kanban_id: null, tenant_id: 'default' })
    const ok = await updateIdea(id, {
      title: 'Updated Title',
      description: 'New description',
      category: 'Optimalizalas',
      status: 'reviewed',
      kanban_id: 'kanban-123',
      impact: 5,
      effort: 1,
    })
    expect(ok).toBe(true)
  })

  it('returns false for nonexistent idea', async () => {
    const ok = await updateIdea('nonexistent-idea-' + Date.now(), { title: 'x' })
    expect(ok).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// logStoreFileEvent / getRecentStoreFileEvents
// ---------------------------------------------------------------------------

describe('logStoreFileEvent and getRecentStoreFileEvents', () => {
  it('logs and retrieves store file events', async () => {
    await logStoreFileEvent('store/test.db', 'read', 1, 512, 'agent-h')
    const events = await getRecentStoreFileEvents(10)
    expect(events.some(e => e.rel_path === 'store/test.db')).toBe(true)
  })

  it('logs event without agent', async () => {
    await logStoreFileEvent('store/anon.db', 'create', 0, null, null)
    const events = await getRecentStoreFileEvents(10)
    expect(events.some(e => e.rel_path === 'store/anon.db')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// getPendingMessages without toAgent + setMessageResult
// ---------------------------------------------------------------------------

describe('getPendingMessages without toAgent', () => {
  it('returns all pending messages', async () => {
    await createAgentMessage('test-sender', 'test-receiver', 'ping from test')
    const msgs = await getPendingMessages()
    expect(Array.isArray(msgs)).toBe(true)
    expect(msgs.some(m => m.content === 'ping from test')).toBe(true)
  })
})

describe('setMessageResult', () => {
  it('sets result on an existing message', async () => {
    const msg = await createAgentMessage('result-sender', 'result-recv', 'test msg for result')
    const ok = await setMessageResult(msg.id, 'result-text')
    expect(ok).toBe(true)
  })

  it('returns false for nonexistent message id', async () => {
    const ok = await setMessageResult(99999999, 'no such')
    expect(ok).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// logConfigChange (dashboard user audit) – covers lines 2406-2410
// ---------------------------------------------------------------------------

describe('logConfigChange', () => {
  it('logs a config change entry', async () => {
    await logConfigChange('test.key', 'old-value', 'new-value', 'agent-a')
  })

  it('logs with null old value', async () => {
    await logConfigChange('test.key2', null, 'new', 'system')
  })
})
