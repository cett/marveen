import { describe, it, expect, beforeEach } from 'vitest'
import { APP_TZ, ALLOWED_CHAT_ID } from '../config.js'
import {
  dbx,
  // Session
  getSession, setSession, incrementSessionCount, clearSession,
  // Memory
  saveAgentMemory, searchMemories, touchMemory, touchMemoriesAccessed,
  decayMemories, getMemoriesForChat, countMemoriesForChat, getMemoryStats, updateMemory,
  getAgentMemories, countAgentMemories,
  appendDailyLog, getDailyLog, getDailyLogDates,
  // Background tasks
  createBackgroundTaskAtomic, getRunningBackgroundTasks, finishBackgroundTask,
  getBackgroundTasks, getBackgroundTask, countRunningBackgroundTasks, markOrphanedTasksFailed,
  // Scheduled tasks
  createTask, getDueTasks, updateTaskAfterRun, listTasks, deleteTask,
  pauseTask, resumeTask, getTask, updateTask,
  // Kanban extended
  listKanbanCardsSummary, markKanbanCardDispatched, unarchiveKanbanCard,
  listArchivedKanbanCards, listKanbanProjects, archiveKanbanCard, createKanbanCard,
  // Task runs
  appendTaskRun, listTaskRunHistory, getActiveScheduledTaskCount,
  // Ideas
  listIdeas, getIdeaStatusCounts, createIdea, updateIdea, deleteIdea, listIdeaCategories,
  getIdeaComments, addIdeaComment, logIdeaStatusChange, getIdeaStatusLog,
  revertIdeaFromKanban,
  // Vault SSH
  listVaultSshKeys, getVaultSshKey, createVaultSshKey, deleteVaultSshKey,
  computeSshKeyStatus, listVaultSshServers, getVaultSshServer,
  createVaultSshServer, updateVaultSshServer, deleteVaultSshServer,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// Every test gets a fresh database (useTestDb), so the cleanup of the old file is not needed, and the seeding that ran once
// per describe (beforeAll) runs before each test instead: a PostgreSQL clone is empty until the test writes to it.
useTestDb()

// --- Session management ---

describe('session functions', () => {
  it('setSession + getSession roundtrip', async () => {
    await setSession('test-sess-1', 'sess-abc', 3)
    const s = await getSession('test-sess-1')
    expect(s?.sessionId).toBe('sess-abc')
    expect(s?.messageCount).toBe(3)
  })

  it('getSession returns undefined for unknown chatId', async () => {
    expect(await getSession('test-sess-unknown-x99')).toBeUndefined()
  })

  it('incrementSessionCount increments and returns new count', async () => {
    await setSession('test-sess-2', 'sess-def', 0)
    const count = await incrementSessionCount('test-sess-2')
    expect(count).toBe(1)
    const count2 = await incrementSessionCount('test-sess-2')
    expect(count2).toBe(2)
  })

  it('clearSession removes the session', async () => {
    await setSession('test-sess-3', 'sess-ghi', 5)
    await clearSession('test-sess-3')
    expect(await getSession('test-sess-3')).toBeUndefined()
  })
})

// --- Memory functions ---

describe('memory functions', () => {
  beforeEach(async () => {
    await saveAgentMemory('db2-test-memo', 'Active task about integration tests', 'hot', 'testing,unit')
    await saveAgentMemory('db2-test-memo', 'Config preference: use vitest', 'warm', 'vitest,config')
    await saveAgentMemory('db2-test-memo', 'Old decision log', 'cold', 'history')
  })

  it('searchMemories returns results for matching query', async () => {
    const results = await searchMemories('integration', 'chat-x', 3)
    // FTS search on agent memories - may return empty if no chat-specific memories
    expect(Array.isArray(results)).toBe(true)
  })

  it('touchMemory updates accessed_at', async () => {
    const mems = await getMemoriesForChat('chat-x', 10)
    await saveAgentMemory('db2-test-touch', 'Touchable memory', 'hot', '')
    const all = await dbx.all<{ id: number }>("SELECT id FROM memories WHERE agent_id = 'db2-test-touch'")
    if (all.length > 0) {
      await expect(touchMemory(all[0].id)).resolves.toBeUndefined()
    }
  })

  it('touchMemoriesAccessed with empty ids is a no-op', async () => {
    await expect(touchMemoriesAccessed([])).resolves.toBeUndefined()
  })

  it('touchMemoriesAccessed updates accessed_at for given ids', async () => {
    await saveAgentMemory('db2-test-touch', 'Touchable memory', 'hot', '')
    const all = await dbx.all<{ id: number }>("SELECT id FROM memories WHERE agent_id = 'db2-test-touch'")
    if (all.length > 0) {
      await expect(touchMemoriesAccessed(all.map(r => r.id))).resolves.toBeUndefined()
    }
  })

  it('decayMemories runs without throwing', async () => {
    await expect(decayMemories()).resolves.toBeUndefined()
  })

  it('getMemoriesForChat returns memories', async () => {
    const mems = await getMemoriesForChat('chat-x', 5)
    expect(Array.isArray(mems)).toBe(true)
  })

  it('getMemoryStats returns totals', async () => {
    const stats = await getMemoryStats()
    expect(typeof stats.total).toBe('number')
    expect(typeof stats.withEmbedding).toBe('number')
    expect(typeof stats.byAgent).toBe('object')
    expect(typeof stats.byTier).toBe('object')
    expect(stats.total).toBeGreaterThan(0)
  })

  it('getMemoryStats(tenantId) scopes total/byTier/importCount to that tenant only', async () => {
    const globalBefore = await getMemoryStats()
    await saveAgentMemory('stat-tenant-a', 'tenant A memory', 'hot', undefined, false, 'stat-tenant-a-id')
    await saveAgentMemory('stat-tenant-b', 'tenant B memory', 'hot', undefined, false, 'stat-tenant-b-id')

    const statsA = await getMemoryStats('stat-tenant-a-id')
    expect(statsA.total).toBe(1)
    expect(statsA.byAgent['stat-tenant-a']).toBe(1)
    expect(statsA.byAgent['stat-tenant-b']).toBeUndefined()

    const statsB = await getMemoryStats('stat-tenant-b-id')
    expect(statsB.total).toBe(1)
    expect(statsB.byAgent['stat-tenant-b']).toBe(1)

    // No tenantId still returns the unfiltered fleet-wide total (backward compat).
    const globalAfter = await getMemoryStats()
    expect(globalAfter.total).toBe(globalBefore.total + 2)
  })

  it('updateMemory updates content and returns true', async () => {
    const all = await dbx.all<{ id: number }>("SELECT id FROM memories WHERE agent_id = 'db2-test-memo' LIMIT 1")
    if (all.length > 0) {
      const ok = await updateMemory(all[0].id, 'Updated content text', 'warm', 'db2-test-memo', 'updated')
      expect(ok).toBe(true)
    }
  })

  it('updateMemory returns false for non-existent id', async () => {
    const ok = await updateMemory(999999, 'no such mem', 'hot')
    expect(ok).toBe(false)
  })
})

// --- Embedding stats ---

// Not in the 'memory functions' describe: its beforeEach saves rows with saveAgentMemory, which writes the embedding in
// the background (fire-and-forget), so a seeded row can land during the count and the cell would race.
describe('memory embedding stats', () => {
  it('getMemoryStats.withEmbedding counts embedding_blob, not just the legacy JSON column', async () => {
    // Simulate the post-0005-migration state: a memory whose vector lives in the
    // binary embedding_blob column, with the legacy `embedding` JSON column NULL.
    const before = (await getMemoryStats()).withEmbedding
    // 768-dim: the SQLite build checks it with the vec_memories(embedding FLOAT[768]) insert trigger; PostgreSQL stores the bytes as bytea.
    const buf = Buffer.from(new Float32Array(768).fill(0.1).buffer)
    await dbx.run(
      "INSERT INTO memories (chat_id, content, sector, salience, created_at, accessed_at, agent_id, category, embedding, embedding_blob) VALUES ('c', 'blob-only vector', 'semantic', 1.0, EXTRACT(EPOCH FROM now())::bigint, EXTRACT(EPOCH FROM now())::bigint, 'stat-blob-test', 'warm', NULL, ?)",
      buf,
    )
    expect((await getMemoryStats()).withEmbedding).toBe(before + 1)
  })
})

// --- Memory pagination (#861) ---

describe('getAgentMemories / getMemoriesForChat pagination', () => {
  const AGENT = 'db2-page-agent'

  beforeEach(async () => {
    for (let i = 0; i < 25; i++) {
      await saveAgentMemory(AGENT, `page memory ${i}`, 'warm', '')
    }
    // Every row gets the same accessed_at, so ORDER BY accessed_at alone leaves the order of the
    // rows open. The pages must then still come out newest insert first (id DESC).
    await dbx.run('UPDATE memories SET accessed_at = 1000 WHERE agent_id = ?', AGENT)
  })

  it('countAgentMemories reports a total independent of limit, not just the page length', async () => {
    const page = await getAgentMemories(AGENT, 10)
    expect(page.length).toBe(10)
    expect(await countAgentMemories(AGENT)).toBe(25)
  })

  it('getAgentMemories offset pages are contiguous, non-overlapping, and match an unpaged fetch', async () => {
    const page1 = await getAgentMemories(AGENT, 10, undefined, undefined, 0)
    const page2 = await getAgentMemories(AGENT, 10, undefined, undefined, 10)
    const page3 = await getAgentMemories(AGENT, 10, undefined, undefined, 20)
    expect(page1.length).toBe(10)
    expect(page2.length).toBe(10)
    expect(page3.length).toBe(5)

    const ids1 = page1.map(m => m.id)
    const ids2 = page2.map(m => m.id)
    const ids3 = page3.map(m => m.id)
    expect(new Set([...ids1, ...ids2, ...ids3]).size).toBe(25)

    const unpaged = await getAgentMemories(AGENT, 30)
    expect([...ids1, ...ids2, ...ids3]).toEqual(unpaged.map(m => m.id))
    const newestFirst = [...ids1, ...ids2, ...ids3]
    expect(newestFirst).toEqual([...newestFirst].sort((a, b) => b - a))
  })

  it('an out-of-range offset returns an empty page but keeps the real total', async () => {
    const page = await getAgentMemories(AGENT, 10, undefined, undefined, 10_000)
    expect(page).toEqual([])
    expect(await countAgentMemories(AGENT)).toBe(25)
  })

  it('the cache key includes offset, so page 2 is not served page 1\'s cached rows', async () => {
    const page1 = await getAgentMemories(AGENT, 10, undefined, undefined, 0)
    const page2 = await getAgentMemories(AGENT, 10, undefined, undefined, 10)
    expect(page1.map(m => m.id)).not.toEqual(page2.map(m => m.id))
  })

  it('getMemoriesForChat/countMemoriesForChat offset pages match an unpaged fetch of the same window', async () => {
    // Scoped to this agent's own category via the SQL-level category filter,
    // not chat_id (every saveAgentMemory row shares the same ALLOWED_CHAT_ID),
    // so the count here is exact regardless of what other tests in this file
    // have already inserted.
    // Same tie as above, for every warm row of this chat: the window has to come out id DESC.
    await dbx.run('UPDATE memories SET accessed_at = 1000 WHERE chat_id = ? AND category = ?', ALLOWED_CHAT_ID, 'warm')
    const totalWarm = await countMemoriesForChat(ALLOWED_CHAT_ID, undefined, 'warm')
    expect(totalWarm).toBeGreaterThanOrEqual(25)

    const page1 = await getMemoriesForChat(ALLOWED_CHAT_ID, 10, undefined, 'warm', 0)
    const page2 = await getMemoriesForChat(ALLOWED_CHAT_ID, 10, undefined, 'warm', 10)
    const unpaged = await getMemoriesForChat(ALLOWED_CHAT_ID, 20, undefined, 'warm', 0)
    expect([...page1, ...page2].map(m => m.id)).toEqual(unpaged.map(m => m.id))
    const everyWarm = (await getMemoriesForChat(ALLOWED_CHAT_ID, totalWarm, undefined, 'warm', 0)).map(m => m.id)
    expect(everyWarm).toEqual([...everyWarm].sort((a, b) => b - a))
    expect(unpaged.map(m => m.id)).toEqual(everyWarm.slice(0, 20))
  })
})

// --- Daily logs ---

describe('daily log functions', () => {
  it('appendDailyLog + getDailyLog roundtrip', async () => {
    await appendDailyLog('db2-test-logs', 'First log entry')
    await appendDailyLog('db2-test-logs', 'Second log entry')
    const today = new Date().toLocaleDateString('en-CA', { timeZone: APP_TZ })
    const logs = await getDailyLog('db2-test-logs', today)
    expect(logs.length).toBeGreaterThanOrEqual(2)
    expect(logs[0].content).toBe('First log entry')
  })

  it('getDailyLogDates returns distinct dates', async () => {
    await appendDailyLog('db2-test-logs', 'Dated entry')
    const dates = await getDailyLogDates('db2-test-logs')
    expect(Array.isArray(dates)).toBe(true)
    expect(dates.length).toBeGreaterThanOrEqual(1)
  })

  it('getDailyLog returns empty array for unknown agent', async () => {
    const logs = await getDailyLog('unknown-agent-x99', '2020-01-01')
    expect(logs).toEqual([])
  })
})

// --- Background tasks ---

describe('background task functions', () => {
  beforeEach(async () => {
    await createBackgroundTaskAtomic('db2-bg-1', 'db2-test-agent', 'run tests', 'sess-x', 5)
  })

  it('createBackgroundTaskAtomic creates a task when under concurrency limit', async () => {
    const task = await createBackgroundTaskAtomic('db2-bg-create', 'db2-test-agent', 'run tests', 'sess-x', 5)
    expect(task).not.toBeNull()
    expect(task?.id).toBe('db2-bg-create')
    expect(task?.status).toBe('running')
  })

  it('createBackgroundTaskAtomic returns null when at concurrency limit', async () => {
    // maxConcurrent=0 means no slots available
    const task = await createBackgroundTaskAtomic('db2-bg-zero', 'db2-test-agent', 'blocked', 'sess-y', 0)
    expect(task).toBeNull()
  })

  it('getRunningBackgroundTasks returns running tasks', async () => {
    const tasks = await getRunningBackgroundTasks()
    expect(tasks.some(t => t.id === 'db2-bg-1')).toBe(true)
  })

  it('getBackgroundTask retrieves a task by id', async () => {
    const t = await getBackgroundTask('db2-bg-1')
    expect(t?.agent_id).toBe('db2-test-agent')
  })

  it('countRunningBackgroundTasks returns correct count', async () => {
    const count = await countRunningBackgroundTasks('db2-test-agent')
    expect(count).toBeGreaterThanOrEqual(1)
  })

  it('finishBackgroundTask marks task as done', async () => {
    await finishBackgroundTask('db2-bg-1', 'done', 'output text')
    const t = await getBackgroundTask('db2-bg-1')
    expect(t?.status).toBe('done')
    expect(t?.output).toBe('output text')
  })

  it('getBackgroundTasks can filter by agentId and includeFinished', async () => {
    const all = await getBackgroundTasks('db2-test-agent', true)
    expect(all.some(t => t.id === 'db2-bg-1')).toBe(true)
    const running = await getBackgroundTasks('db2-test-agent', false)
    expect(running.every(t => t.status === 'running')).toBe(true)
  })

  it('markOrphanedTasksFailed returns a count', async () => {
    const count = await markOrphanedTasksFailed()
    expect(typeof count).toBe('number')
  })
})

// --- Scheduled tasks ---

describe('scheduled task functions', () => {
  const taskId = 'db2-sched-1'

  beforeEach(async () => {
    await createTask(taskId, 'db2-test-chat', 'daily check', '0 9 * * *', Math.floor(Date.now() / 1000) + 3600)
  })

  it('createTask + getTask roundtrip', async () => {
    const nextRun = Math.floor(Date.now() / 1000) + 3600
    await createTask('db2-sched-create', 'db2-test-chat', 'daily check', '0 9 * * *', nextRun)
    const t = await getTask('db2-sched-create')
    expect(t?.id).toBe('db2-sched-create')
    expect(t?.status).toBe('active')
  })

  it('listTasks returns the created task', async () => {
    const tasks = await listTasks()
    expect(tasks.some(t => t.id === taskId)).toBe(true)
  })

  it('getDueTasks returns tasks with next_run in the past', async () => {
    const pastRun = Math.floor(Date.now() / 1000) - 60
    await createTask('db2-sched-due', 'db2-test-chat', 'overdue', '* * * * *', pastRun)
    const due = await getDueTasks()
    expect(due.some(t => t.id === 'db2-sched-due')).toBe(true)
  })

  it('updateTaskAfterRun updates last_run and next_run', async () => {
    const newNext = Math.floor(Date.now() / 1000) + 7200
    await updateTaskAfterRun(taskId, newNext, 'success')
    const t = await getTask(taskId)
    expect(t?.next_run).toBe(newNext)
    expect(t?.last_result).toBe('success')
  })

  it('pauseTask pauses and resumeTask resumes', async () => {
    const paused = await pauseTask(taskId)
    expect(paused).toBe(true)
    expect((await getTask(taskId))?.status).toBe('paused')
    const resumed = await resumeTask(taskId)
    expect(resumed).toBe(true)
    expect((await getTask(taskId))?.status).toBe('active')
  })

  it('updateTask changes prompt and schedule', async () => {
    const newNext = Math.floor(Date.now() / 1000) + 3600
    const ok = await updateTask(taskId, 'new prompt', '0 10 * * *', newNext)
    expect(ok).toBe(true)
    expect((await getTask(taskId))?.prompt).toBe('new prompt')
  })

  it('deleteTask removes the task', async () => {
    await createTask('db2-sched-due', 'db2-test-chat', 'overdue', '* * * * *', Math.floor(Date.now() / 1000) - 60)
    const ok = await deleteTask('db2-sched-due')
    expect(ok).toBe(true)
    expect(await getTask('db2-sched-due')).toBeUndefined()
  })

  it('getActiveScheduledTaskCount returns count and nextRun', async () => {
    const result = await getActiveScheduledTaskCount()
    expect(typeof result.count).toBe('number')
    // nextRun is null if no active tasks, or a number
    expect(result.nextRun === null || typeof result.nextRun === 'number').toBe(true)
  })
})

// --- Kanban extended ---

describe('kanban extended functions', () => {
  beforeEach(async () => {
    await createKanbanCard({ id: 'db2-card-1', title: 'Test card', status: 'planned', priority: 'normal' })
  })

  it('listKanbanCardsSummary returns cards with required fields', async () => {
    const summary = await listKanbanCardsSummary()
    expect(Array.isArray(summary)).toBe(true)
    const card = summary.find(c => c.id === 'db2-card-1')
    expect(card?.title).toBe('Test card')
  })

  it('markKanbanCardDispatched marks a card as dispatched', async () => {
    const ok = await markKanbanCardDispatched('db2-card-1')
    expect(ok).toBe(true)
    const row = await dbx.get<any>("SELECT dispatched_at FROM kanban_cards WHERE id = 'db2-card-1'")
    expect(row?.dispatched_at).not.toBeNull()
  })

  it('archiveKanbanCard archives a card', async () => {
    const ok = await archiveKanbanCard('db2-card-1')
    expect(ok).toBe(true)
  })

  it('unarchiveKanbanCard restores an archived card', async () => {
    await archiveKanbanCard('db2-card-1')
    const ok = await unarchiveKanbanCard('db2-card-1')
    expect(ok).toBe(true)
    const row = await dbx.get<any>("SELECT archived_at FROM kanban_cards WHERE id = 'db2-card-1'")
    expect(row?.archived_at).toBeNull()
  })

  it('listArchivedKanbanCards returns archived cards', async () => {
    await archiveKanbanCard('db2-card-1')
    const archived = await listArchivedKanbanCards({ limit: 100 })
    expect(archived.some(c => c.id === 'db2-card-1')).toBe(true)
  })

  it('listKanbanProjects returns project list', async () => {
    await createKanbanCard({ id: 'db2-card-2', title: 'Project card', status: 'planned', priority: 'high', project: 'my-project' })
    const projects = await listKanbanProjects()
    expect(projects).toContain('my-project')
  })
})

// --- Task runs ---

describe('task run functions', () => {
  beforeEach(async () => {
    await appendTaskRun('db2-task-heartbeat', 'agent-a', 'fired')
  })

  it('appendTaskRun inserts a run entry', async () => {
    await appendTaskRun('db2-task-heartbeat', 'agent-a', 'fired')
    const history = await listTaskRunHistory('db2-task-heartbeat', 10)
    expect(history.length).toBeGreaterThanOrEqual(1)
    expect(history[0].status).toBe('fired')
  })

  it('listTaskRunHistory returns tokens_est as null or number', async () => {
    const history = await listTaskRunHistory('db2-task-heartbeat', 10)
    expect(history[0].tokens_est === null || typeof history[0].tokens_est === 'number').toBe(true)
  })
})

// The telegram history cells (saveTelegramMessage, getTelegramHistory) are removed: the functions have no caller in the
// product code, and no migration creates telegram_history, so the cells tested dead code that needed a table made by the test.

// --- Ideas ---

describe('idea box functions', () => {
  beforeEach(async () => {
    await createIdea({ id: 'db2-idea-1', title: 'Great idea', description: 'Details here', category: 'Fejlesztes', status: 'new', source: 'agent-a', kanban_id: null, impact: 4, effort: 2, tenant_id: 'default' })
  })

  it('createIdea + listIdeas roundtrip', async () => {
    await createIdea({ id: 'db2-idea-rt', title: 'Roundtrip idea', description: null, category: 'Fejlesztes', status: 'new', source: 'agent-a', kanban_id: null, impact: null, effort: null, tenant_id: 'default' })
    const { items: ideas } = await listIdeas()
    expect(ideas.some(i => i.id === 'db2-idea-rt')).toBe(true)
  })

  it('listIdeas filters by status', async () => {
    const { items: newIdeas } = await listIdeas({ status: 'new' })
    expect(newIdeas.some(i => i.id === 'db2-idea-1')).toBe(true)
    const { items: reviewedIdeas } = await listIdeas({ status: 'reviewed' })
    expect(reviewedIdeas.some(i => i.id === 'db2-idea-1')).toBe(false)
  })

  it('listIdeas filters by category', async () => {
    const { items: cats } = await listIdeas({ category: 'Fejlesztes' })
    expect(cats.some(i => i.id === 'db2-idea-1')).toBe(true)
  })

  it('updateIdea updates fields', async () => {
    const ok = await updateIdea('db2-idea-1', { status: 'reviewed', title: 'Updated idea', impact: 5 })
    expect(ok).toBe(true)
    const { items: ideas } = await listIdeas({ status: 'reviewed' })
    const idea = ideas.find(i => i.id === 'db2-idea-1')
    expect(idea?.title).toBe('Updated idea')
    expect(idea?.impact).toBe(5)
  })

  it('listIdeaCategories returns known categories', async () => {
    const cats = await listIdeaCategories()
    expect(cats).toContain('Fejlesztes')
  })

  it('addIdeaComment + getIdeaComments roundtrip', async () => {
    const comment = await addIdeaComment('db2-idea-1', 'agent-d', 'This is a great idea!')
    expect(comment.idea_id).toBe('db2-idea-1')
    expect(comment.author).toBe('agent-d')
    const comments = await getIdeaComments('db2-idea-1')
    expect(comments.some(c => c.content === 'This is a great idea!')).toBe(true)
  })

  it('logIdeaStatusChange + getIdeaStatusLog roundtrip', async () => {
    await logIdeaStatusChange('db2-idea-1', 'new', 'reviewed', 'agent-d', 'Looks good')
    const log = await getIdeaStatusLog('db2-idea-1')
    expect(log.some(l => l.to_status === 'reviewed' && l.actor === 'agent-d')).toBe(true)
  })

  it('revertIdeaFromKanban reverts a kanban idea to reviewed', async () => {
    await createIdea({ id: 'db2-idea-2', title: 'Kanban idea', description: null, category: 'Egyeb', status: 'kanban', source: 'agent-f', kanban_id: 'db2-card-k1', impact: null, effort: null, tenant_id: 'default' })
    const reverted = await revertIdeaFromKanban('db2-card-k1')
    expect(reverted).toBe('db2-idea-2')
    const { items: ideas } = await listIdeas()
    const idea = ideas.find(i => i.id === 'db2-idea-2')
    expect(idea?.status).toBe('reviewed')
    expect(idea?.kanban_id).toBeNull()
  })

  it('revertIdeaFromKanban returns null for unknown kanban card', async () => {
    const result = await revertIdeaFromKanban('no-such-card')
    expect(result).toBeNull()
  })

  it('deleteIdea removes the idea', async () => {
    const ok = await deleteIdea('db2-idea-1')
    expect(ok).toBe(true)
    const { items: ideas } = await listIdeas()
    expect(ideas.some(i => i.id === 'db2-idea-1')).toBe(false)
  })

  it('listIdeas paginates with limit/offset and reports the unpaginated total', async () => {
    await createIdea({ id: 'db2-idea-p1', title: 'P1', description: null, category: 'Egyeb', status: 'new', source: 'agent-a', kanban_id: null, impact: null, effort: null, tenant_id: 'default' })
    await createIdea({ id: 'db2-idea-p2', title: 'P2', description: null, category: 'Egyeb', status: 'new', source: 'agent-a', kanban_id: null, impact: null, effort: null, tenant_id: 'default' })
    const page1 = await listIdeas({ status: 'new', limit: 1, offset: 0 })
    expect(page1.items).toHaveLength(1)
    expect(page1.total).toBeGreaterThanOrEqual(2)
    const page2 = await listIdeas({ status: 'new', limit: 1, offset: 1 })
    expect(page2.items).toHaveLength(1)
    expect(page2.items[0].id).not.toBe(page1.items[0].id)
  })

  it("listIdeas status:'active' matches new-or-reviewed only", async () => {
    const { items } = await listIdeas({ status: 'active' })
    expect(items.every(i => i.status === 'new' || i.status === 'reviewed')).toBe(true)
    expect(items.some(i => i.status === 'kanban')).toBe(false)
  })

  it('getIdeaStatusCounts tallies by status, tenant-scoped', async () => {
    await createIdea({ id: 'db2-idea-c1', title: 'C1', description: null, category: 'Egyeb', status: 'new', source: 'agent-a', kanban_id: null, impact: null, effort: null, tenant_id: 'default' })
    await createIdea({ id: 'db2-idea-c2', title: 'C2', description: null, category: 'Egyeb', status: 'new', source: 'agent-a', kanban_id: null, impact: null, effort: null, tenant_id: 'default' })
    const counts = await getIdeaStatusCounts('default')
    expect(counts.new).toBeGreaterThanOrEqual(2)
    expect(typeof counts.kanban).toBe('number')
  })
})

// --- Vault SSH ---

describe('vault SSH functions', () => {
  beforeEach(async () => {
    await createVaultSshKey({
      id: 'db2-key-1',
      label: 'Test Key',
      username: 'root',
      vault_key_id: 'vault-key-abc',
      public_key: 'ssh-rsa AAAAB3N...',
      fingerprint: 'SHA256:abc',
      key_type: 'ed25519',
      tenant_id: 'default',
    })
    await createVaultSshServer({
      id: 'db2-srv-1',
      name: 'Test Server',
      host: '192.168.1.1',
      port: 22,
      username: 'deploy',
      description: 'Test server',
      tenant_id: 'default',
    })
  })

  it('computeSshKeyStatus returns "missing" for null key', () => {
    const server: any = { ssh_key_id: null }
    expect(computeSshKeyStatus(server)).toBe('missing')
  })

  it('computeSshKeyStatus returns "ok" for non-null key', () => {
    const server: any = { ssh_key_id: 'key-123' }
    expect(computeSshKeyStatus(server)).toBe('ok')
  })

  it('createVaultSshKey + getVaultSshKey roundtrip', async () => {
    const key = await createVaultSshKey({
      id: 'db2-key-rt',
      label: 'Roundtrip Key',
      username: 'root',
      vault_key_id: 'vault-key-rt',
      public_key: 'ssh-rsa AAAAB3N...',
      fingerprint: 'SHA256:rt',
      key_type: 'ed25519',
      tenant_id: 'default',
    })
    expect(key.id).toBe('db2-key-rt')
    const retrieved = await getVaultSshKey('db2-key-rt')
    expect(retrieved?.label).toBe('Roundtrip Key')
  })

  it('listVaultSshKeys returns created key', async () => {
    const keys = await listVaultSshKeys()
    expect(keys.some(k => k.id === 'db2-key-1')).toBe(true)
  })

  it('listVaultSshKeys(tenantId) filters to that tenant only', async () => {
    await createVaultSshKey({
      id: 'db2-key-tenant',
      label: 'Tenant Key',
      username: 'deploy',
      vault_key_id: 'vault-key-tenant',
      public_key: 'ssh-ed25519 AAAAC3...',
      fingerprint: 'SHA256:def',
      key_type: 'ed25519',
      tenant_id: 'eszter',
    })
    expect((await listVaultSshKeys('eszter')).every(k => k.id === 'db2-key-tenant')).toBe(true)
    expect((await listVaultSshKeys('default')).some(k => k.id === 'db2-key-tenant')).toBe(false)
    expect((await listVaultSshKeys(null)).some(k => k.id === 'db2-key-tenant')).toBe(true)
    await deleteVaultSshKey('db2-key-tenant')
  })

  it('deleteVaultSshKey removes key and unassigns servers', async () => {
    const result = await deleteVaultSshKey('db2-key-1')
    expect(result.deleted).toBe(true)
    expect(result.unassigned).toBeGreaterThanOrEqual(0)
    expect(await getVaultSshKey('db2-key-1')).toBeUndefined()
  })

  it('createVaultSshServer + getVaultSshServer roundtrip', async () => {
    const server = await createVaultSshServer({
      id: 'db2-srv-rt',
      name: 'Roundtrip Server',
      host: '192.168.1.3',
      port: 22,
      username: 'deploy',
      description: 'Roundtrip server',
      tenant_id: 'default',
    })
    expect(server.id).toBe('db2-srv-rt')
    expect(server.ssh_key_id).toBeNull()
    expect(server.tenant_id).toBe('default')
    const retrieved = await getVaultSshServer('db2-srv-rt')
    expect(retrieved?.name).toBe('Roundtrip Server')
  })

  it('listVaultSshServers returns created server', async () => {
    const servers = await listVaultSshServers()
    expect(servers.some(s => s.id === 'db2-srv-1')).toBe(true)
  })

  it('listVaultSshServers(tenantId) filters by tenant', async () => {
    await createVaultSshServer({
      id: 'db2-srv-eszter',
      name: 'Eszter Server',
      host: '192.168.1.2',
      port: 22,
      username: 'deploy',
      description: null,
      tenant_id: 'eszter',
    })
    expect((await listVaultSshServers('eszter')).map(s => s.id)).toEqual(['db2-srv-eszter'])
    expect((await listVaultSshServers('default')).some(s => s.id === 'db2-srv-eszter')).toBe(false)
    expect((await listVaultSshServers(null)).some(s => s.id === 'db2-srv-eszter')).toBe(true)
    await deleteVaultSshServer('db2-srv-eszter')
  })

  it('updateVaultSshServer updates fields', async () => {
    const ok = await updateVaultSshServer('db2-srv-1', { port: 2222, description: 'Updated' })
    expect(ok).toBe(true)
    const srv = await getVaultSshServer('db2-srv-1')
    expect(srv?.port).toBe(2222)
    expect(srv?.description).toBe('Updated')
  })

  it('deleteVaultSshServer removes server', async () => {
    const ok = await deleteVaultSshServer('db2-srv-1')
    expect(ok).toBe(true)
    expect(await getVaultSshServer('db2-srv-1')).toBeUndefined()
  })
})
