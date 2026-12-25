import { describe, it, expect, beforeAll } from 'vitest'
import {
  dbx,
  getSession,
  setSession,
  clearSession,
  saveMemory,
  recentMemories,
  decayMemories,
  getMemoriesForChat,
  buildFtsMatchExpression,
  upsertPendingTaskRetry,
  insertPendingTaskRetryIfNew,
  updatePendingTaskRetry,
  listPendingTaskRetries,
  getPendingTaskRetry,
  deletePendingTaskRetry,
  deletePendingTaskRetryById,
  markPendingTaskRetryAlert,
  clearPendingTaskRetryAlert,
  createApproval,
  listApprovals,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// Teszt adatbázis: useTestDb ad minden tesztnek friss, eldobható adatbázist, így a teszt SOHA nem ír a
// valodi store/claudeclaw.db-be (kulonben a sessions/memories/pending-task insertek -- pl. "Szeretem a kavet" --
// prod junk-memoriakent landolnak).
useTestDb()

beforeAll(() => {
  process.env.NODE_ENV = 'test'
})

describe('sessions', () => {
  it('munkamenetet ment es visszaolvas', async () => {
    await setSession('test-chat-1', 'session-abc')
    const s = await getSession('test-chat-1')
    expect(s?.sessionId).toBe('session-abc')
    expect(s?.messageCount).toBe(0)
  })

  it('munkamenetet felulir', async () => {
    await setSession('test-chat-2', 'old-session')
    await setSession('test-chat-2', 'new-session')
    expect((await getSession('test-chat-2'))?.sessionId).toBe('new-session')
  })

  it('munkamenetet torol', async () => {
    await setSession('test-chat-3', 'session-xyz')
    await clearSession('test-chat-3')
    expect(await getSession('test-chat-3')).toBeUndefined()
  })

  it('undefined ad vissza ha nem letezik', async () => {
    expect(await getSession('nem-letezik')).toBeUndefined()
  })
})

describe('memories', () => {
  it('emlek mentest es lekerdezest vegez', async () => {
    await saveMemory('mem-chat-1', 'Szeretem a kavét', 'semantic')
    const mems = await recentMemories('mem-chat-1', 5)
    expect(mems.length).toBeGreaterThan(0)
    expect(mems[0].content).toBe('Szeretem a kavét')
    expect(mems[0].sector).toBe('semantic')
  })

  it('epizodikus emleket ment', async () => {
    await saveMemory('mem-chat-2', 'Mai megbeszeles eredmenye', 'episodic')
    const mems = await getMemoriesForChat('mem-chat-2')
    expect(mems.length).toBeGreaterThan(0)
    expect(mems[0].sector).toBe('episodic')
  })

  it('leepulesi soprest vegrehajt hiba nelkul', async () => {
    await expect(decayMemories()).resolves.toBeUndefined()
  })

  it('recentMemories tenant filter is SQL-level (not post-LIMIT application filter)', async () => {
    // Mutation guard: if tenant_id = ? were applied after LIMIT instead of inside the
    // WHERE clause, a query for 4 tenant-a rows from a pool of 8 mixed rows (4+4)
    // would return only ~2 results. The SQL-level filter must come before LIMIT.
    const now = Math.floor(Date.now() / 1000)
    const chatId = 'tenant-mutation-chat'
    for (let i = 0; i < 4; i++) {
      await dbx.run(
        'INSERT INTO memories (chat_id, content, sector, salience, created_at, accessed_at, tenant_id) VALUES (?, ?, ?, 1.0, ?, ?, ?)',
        chatId, `tenant-a memory ${i}`, 'semantic', now + i, now + i, 'tenant-a',
      )
      await dbx.run(
        'INSERT INTO memories (chat_id, content, sector, salience, created_at, accessed_at, tenant_id) VALUES (?, ?, ?, 1.0, ?, ?, ?)',
        chatId, `tenant-b memory ${i}`, 'semantic', now + i, now + i, 'tenant-b',
      )
    }
    const results = await recentMemories(chatId, 4, 'tenant-a')
    expect(results).toHaveLength(4)
    expect(results.every((m) => m.tenant_id === 'tenant-a')).toBe(true)
  })
})

describe('approvals', () => {
  it('listApprovals tenant filter is SQL-level (not post-LIMIT application filter)', async () => {
    // Mutation guard: if tenant_id = ? were applied after LIMIT instead of inside
    // the WHERE clause, a query for 4 tenant-a rows from a pool of 8 mixed rows
    // (4+4) would return fewer than 4 results. The SQL-level filter must come
    // before LIMIT (per 626/704 pagination lesson).
    const now = Math.floor(Date.now() / 1000)
    const chatId = 'approvals-mutation-chat'
    for (let i = 0; i < 4; i++) {
      await dbx.run(
        `INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id)
         VALUES (?, ?, 'cat', 'desc', 'pending', ?, ?)`,
        `appr-a-${i}`, chatId, now + i, 'tenant-a',
      )
      await dbx.run(
        `INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id)
         VALUES (?, ?, 'cat', 'desc', 'pending', ?, ?)`,
        `appr-b-${i}`, chatId, now + i, 'tenant-b',
      )
    }
    const results = await listApprovals({ limit: 4, tenantId: 'tenant-a' })
    // Must get exactly 4 tenant-a rows even though the table has 8 mixed rows
    expect(results.length).toBe(4)
    expect(results.every((a) => a.tenant_id === 'tenant-a')).toBe(true)
  })

  it('createApproval stores tenant_id and listApprovals returns it', async () => {
    const appr = await createApproval({
      id: 'appr-t-create',
      agent_id: 'agent-x',
      category: 'test',
      action_description: 'test action',
      tenant_id: 'tenant-create-test',
    })
    expect(appr.tenant_id).toBe('tenant-create-test')

    const found = await listApprovals({ tenantId: 'tenant-create-test' })
    expect(found.length).toBeGreaterThan(0)
    expect(found[0].tenant_id).toBe('tenant-create-test')
  })

  it('createApproval with no tenant_id stores the default tenant (the column is NOT NULL)', async () => {
    const appr = await createApproval({
      id: 'appr-t-null',
      agent_id: 'agent-y',
      category: 'test',
      action_description: 'fleet action without tenant',
    })
    expect(appr.tenant_id).toBe('default')
    expect((await listApprovals({ tenantId: 'default' })).map((a) => a.id)).toContain('appr-t-null')
  })
})

describe('buildFtsMatchExpression', () => {
  it('produces prefix-matched tokens for a plain query', () => {
    expect(buildFtsMatchExpression('hello world')).toBe('hello* world*')
  })

  it('returns empty string for whitespace-only or empty input', () => {
    expect(buildFtsMatchExpression('')).toBe('')
    expect(buildFtsMatchExpression('   ')).toBe('')
    expect(buildFtsMatchExpression('!!!***???')).toBe('')
  })

  it('lowercases to neutralize FTS5 AND/OR/NOT/NEAR operators', () => {
    const out = buildFtsMatchExpression('foo OR bar AND baz NOT qux')
    // No uppercase operator keywords should survive as standalone tokens.
    expect(out).not.toMatch(/\bOR\b/)
    expect(out).not.toMatch(/\bAND\b/)
    expect(out).not.toMatch(/\bNOT\b/)
    expect(out).toBe('foo* or* bar* and* baz* not* qux*')
  })

  it('strips FTS5 punctuation (quotes, parens, colons); * is ours', () => {
    const out = buildFtsMatchExpression('"foo" (bar) baz qux:zap')
    expect(out).not.toMatch(/["():]/)
    // Every * in the output is our own prefix-match suffix, appended to a token.
    // No bare *, no doubled **.
    expect(out).not.toMatch(/\*\*/)
    expect(out).not.toMatch(/(^| )\*/)
    expect(out).toBe('foo* bar* baz* qux* zap*')
  })

  it('caps at 20 tokens', () => {
    const many = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ')
    const out = buildFtsMatchExpression(many)
    expect(out.split(' ').length).toBe(20)
  })

  it('truncates individual tokens longer than 64 chars', () => {
    const long = 'a'.repeat(200)
    const out = buildFtsMatchExpression(long)
    // 64 'a's + '*'
    expect(out).toBe('a'.repeat(64) + '*')
  })

  it('preserves unicode letters and digits', () => {
    expect(buildFtsMatchExpression('Árvíztűrő 42')).toBe('árvíztűrő* 42*')
  })
})

describe('pending task retries', () => {
  // Every test gets its own database (useTestDb), so no fixture cleanup is needed here.

  it('inserts a new row on first upsert', async () => {
    await upsertPendingTaskRetry('task-a', 'main', 1_000_000, 'busy')
    const row = await getPendingTaskRetry('task-a', 'main')
    expect(row).toMatchObject({
      task_name: 'task-a',
      agent_name: 'main',
      first_attempt: 1_000_000,
      last_attempt: 1_000_000,
      attempt_count: 1,
      last_reason: 'busy',
      alert_sent_at: null,
    })
  })

  it('bumps attempt_count and last_attempt on subsequent upserts, preserves first_attempt', async () => {
    await upsertPendingTaskRetry('task-b', 'main', 2_000_000, 'busy')
    await upsertPendingTaskRetry('task-b', 'main', 2_000_500, 'busy')
    await upsertPendingTaskRetry('task-b', 'main', 2_001_000, 'busy')
    const row = (await getPendingTaskRetry('task-b', 'main'))!
    expect(row.first_attempt).toBe(2_000_000)
    expect(row.last_attempt).toBe(2_001_000)
    expect(row.attempt_count).toBe(3)
  })

  it('lists entries ordered by first_attempt ASC', async () => {
    await upsertPendingTaskRetry('task-old', 'main', 3_000_000, 'busy')
    await upsertPendingTaskRetry('task-new', 'main', 4_000_000, 'busy')
    const rows = (await listPendingTaskRetries()).filter(r => ['task-old', 'task-new'].includes(r.task_name))
    expect(rows[0].task_name).toBe('task-old')
    expect(rows[1].task_name).toBe('task-new')
  })

  it('deletes by (name, agent) returning true; false when absent', async () => {
    await upsertPendingTaskRetry('task-c', 'main', 5_000_000, 'busy')
    expect(await deletePendingTaskRetry('task-c', 'main')).toBe(true)
    expect(await deletePendingTaskRetry('task-c', 'main')).toBe(false)
  })

  it('deletes by id returning true; false when absent', async () => {
    await upsertPendingTaskRetry('task-d', 'main', 6_000_000, 'busy')
    const row = (await getPendingTaskRetry('task-d', 'main'))!
    expect(await deletePendingTaskRetryById(row.id)).toBe(true)
    expect(await deletePendingTaskRetryById(row.id)).toBe(false)
  })

  it('markAlert sets alert_sent_at only once (subsequent calls no-op)', async () => {
    await upsertPendingTaskRetry('task-e', 'main', 7_000_000, 'busy')
    expect(await markPendingTaskRetryAlert('task-e', 'main', 7_000_100)).toBe(true)
    expect(await markPendingTaskRetryAlert('task-e', 'main', 7_000_200)).toBe(false)
    const row = (await getPendingTaskRetry('task-e', 'main'))!
    expect(row.alert_sent_at).toBe(7_000_100)
  })

  it('separate (name, agent) pairs are distinct rows', async () => {
    await upsertPendingTaskRetry('task-f', 'agent-1', 8_000_000, 'busy')
    await upsertPendingTaskRetry('task-f', 'agent-2', 8_000_000, 'busy')
    const rows = (await listPendingTaskRetries()).filter(r => r.task_name === 'task-f')
    expect(rows).toHaveLength(2)
  })

  it('insertPendingTaskRetryIfNew inserts once then refuses', async () => {
    expect(await insertPendingTaskRetryIfNew('task-new-only', 'main', 9_000_000, 'busy')).toBe(true)
    expect(await insertPendingTaskRetryIfNew('task-new-only', 'main', 9_000_100, 'busy')).toBe(false)
    const row = (await getPendingTaskRetry('task-new-only', 'main'))!
    // first_attempt stays at the original (9_000_000), not the second call
    expect(row.first_attempt).toBe(9_000_000)
    expect(row.attempt_count).toBe(1)
  })

  it('updatePendingTaskRetry only mutates existing rows (no insert)', async () => {
    // No row yet -> returns false, no row created
    expect(await updatePendingTaskRetry('task-upd-only', 'main', 10_000_000, 'busy')).toBe(false)
    expect(await getPendingTaskRetry('task-upd-only', 'main')).toBeUndefined()

    // After insert, update bumps attempt_count + last_attempt
    await insertPendingTaskRetryIfNew('task-upd-only', 'main', 10_000_000, 'busy')
    expect(await updatePendingTaskRetry('task-upd-only', 'main', 10_000_500, 'error')).toBe(true)
    const row = (await getPendingTaskRetry('task-upd-only', 'main'))!
    expect(row.last_attempt).toBe(10_000_500)
    expect(row.attempt_count).toBe(2)
    expect(row.last_reason).toBe('error')
  })

  it('clearPendingTaskRetryAlert resets alert_sent_at so the next tick can retry', async () => {
    await insertPendingTaskRetryIfNew('task-clear-alert', 'main', 11_000_000, 'busy')
    await markPendingTaskRetryAlert('task-clear-alert', 'main', 11_000_100)
    expect((await getPendingTaskRetry('task-clear-alert', 'main'))!.alert_sent_at).toBe(11_000_100)

    expect(await clearPendingTaskRetryAlert('task-clear-alert', 'main')).toBe(true)
    expect((await getPendingTaskRetry('task-clear-alert', 'main'))!.alert_sent_at).toBeNull()

    // After clear, markAlert succeeds again
    expect(await markPendingTaskRetryAlert('task-clear-alert', 'main', 11_000_200)).toBe(true)
  })
})
