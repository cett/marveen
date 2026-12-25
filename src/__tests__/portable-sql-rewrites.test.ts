import { describe, it, expect } from 'vitest'
import {
  createAgentMessage,
  saveAgentMemory,
  upsertMemoryLink,
  addKanbanComment,
  createKanbanCard,
  seedScheduleIfAbsent,
  seedSkillIfAbsent,
  addLabelToCard,
  insertEgressAllowlistEntry,
  dbx,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// The PostgreSQL side of the SQL rewrites the SQLite build made:
//   INSERT OR IGNORE        -> INSERT ... ON CONFLICT DO NOTHING
//   .run().lastInsertRowid  -> INSERT ... RETURNING id
//   INSERT OR REPLACE       -> an explicit upsert (ON CONFLICT DO UPDATE)
// ON CONFLICT DO NOTHING absorbs key conflicts only; INSERT OR IGNORE also
// swallowed NOT NULL and CHECK violations. The file-fed seed paths keep that
// "bad row is skipped" behaviour with an explicit guard, pinned here.
// Reads go through dbx.

useTestDb()

const seedOpts = {
  prompt: 'p', description: 'd', schedule: '0 * * * *', agent: 'agent-a',
  type: 'task' as const, enabled: true, tenant_id: null,
  skip_if_busy: false, force_send: false,
}

describe('RETURNING id replaces lastInsertRowid', () => {
  it('createAgentMessage returns the row id and ids increase', async () => {
    const a = await createAgentMessage('a', 'rw-' + Math.random(), 'x')
    const b = await createAgentMessage('a', 'rw-' + Math.random(), 'y')
    expect(Number.isInteger(Number(a.id))).toBe(true)
    expect(Number(b.id)).toBeGreaterThan(Number(a.id))
    const row = await dbx.get<{ content: string }>('SELECT content FROM agent_messages WHERE id = ?', b.id)
    expect(row!.content).toBe('y')
  })

  it('addKanbanComment returns the id of the comment it wrote', async () => {
    await createKanbanCard({ id: 'rw-card', title: 'rw card' })
    const c = await addKanbanComment('rw-card', 'someone', 'hello')
    const row = await dbx.get<{ content: string }>('SELECT content FROM kanban_comments WHERE id = ?', c.id)
    expect(row!.content).toBe('hello')
  })

  it('upsertMemoryLink returns the same id when the link is updated', async () => {
    const m1 = (await saveAgentMemory('agent-a', 'link source', 'hot')).id
    const m2 = (await saveAgentMemory('agent-a', 'link target', 'hot')).id
    const first = await upsertMemoryLink(m1, m2, 'semantic', 0.4)
    // An unrelated insert in between moves the sequence on; the upsert must
    // still report the link's own row.
    await saveAgentMemory('agent-a', 'unrelated insert', 'hot')
    const again = await upsertMemoryLink(m1, m2, 'semantic', 0.9)
    expect(again).toBe(first)
    const row = await dbx.get<{ weight: number }>('SELECT weight FROM memory_links WHERE id = ?', first)
    expect(Number(row!.weight)).toBe(0.9)
  })
})

describe('ON CONFLICT DO NOTHING keeps the insert-if-absent behaviour', () => {
  it('addLabelToCard twice leaves one row', async () => {
    await createKanbanCard({ id: 'rw-label-card', title: 'label card' })
    await dbx.run("INSERT INTO labels (id, name, color, created_at) VALUES ('rw-l', 'rw-l', '#fff', 1)")
    await addLabelToCard('rw-label-card', 'rw-l')
    await addLabelToCard('rw-label-card', 'rw-l')
    const n = await dbx.get<{ n: number | string }>('SELECT COUNT(*) AS n FROM kanban_card_labels WHERE card_id = ?', 'rw-label-card')
    expect(Number(n!.n)).toBe(1)
  })

  it('an egress allowlist entry added twice stays one row', async () => {
    await insertEgressAllowlistEntry({ value: 'rw.example.test', type: 'domain' })
    await insertEgressAllowlistEntry({ value: 'rw.example.test', type: 'domain' })
    const n = await dbx.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM egress_allowlist WHERE value = 'rw.example.test'")
    expect(Number(n!.n)).toBe(1)
  })

  it('seedScheduleIfAbsent inserts once and reports an existing row as false', async () => {
    expect(await seedScheduleIfAbsent('rw-sched', seedOpts)).toBe(true)
    expect(await seedScheduleIfAbsent('rw-sched', { ...seedOpts, prompt: 'changed' })).toBe(false)
    const row = await dbx.get<{ prompt: string }>("SELECT prompt FROM schedules WHERE id = 'rw-sched'")
    expect(row!.prompt).toBe('p')
  })
})

describe('file-fed seeds still skip a row the table would reject', () => {
  it('a schedule with an unknown type is skipped, not thrown', async () => {
    expect(await seedScheduleIfAbsent('rw-bad-type', { ...seedOpts, type: 'weekly' as never })).toBe(false)
    expect(await dbx.get("SELECT 1 AS one FROM schedules WHERE id = 'rw-bad-type'")).toBeUndefined()
  })

  it('a schedule without a cron expression or agent is skipped', async () => {
    expect(await seedScheduleIfAbsent('rw-no-cron', { ...seedOpts, schedule: undefined as never })).toBe(false)
    expect(await seedScheduleIfAbsent('rw-no-agent', { ...seedOpts, agent: undefined as never })).toBe(false)
  })

  it('a skill without a name or content is skipped', async () => {
    const ok = { id: 'rw-skill', name: 'n', description: 'd', content: 'c', tenant_id: 'default', is_global: false }
    expect(await seedSkillIfAbsent({ ...ok, id: 'rw-skill-1', name: undefined as never }, { kind: 'system', id: null })).toBe(false)
    expect(await seedSkillIfAbsent({ ...ok, id: 'rw-skill-2', content: undefined as never }, { kind: 'system', id: null })).toBe(false)
    expect(await seedSkillIfAbsent(ok, { kind: 'system', id: null })).toBe(true)
    expect(await seedSkillIfAbsent(ok, { kind: 'system', id: null })).toBe(false)
  })
})

describe('fleet import: a row the table would reject is skipped', () => {
  it('breaksTableRules flags a missing NOT NULL column and an out-of-list CHECK value', async () => {
    const { breaksTableRules } = await import('../web/fleet-transfer.js')
    expect(breaksTableRules({ title: 'a', created_at: 1 }, ['title', 'created_at'])).toBe(false)
    expect(breaksTableRules({ title: 'a' }, ['title', 'created_at'])).toBe(true)
    expect(breaksTableRules({ created_at: null }, ['created_at'])).toBe(true)
    expect(breaksTableRules({ status: 'new' }, [], { status: ['new', 'done'] })).toBe(false)
    expect(breaksTableRules({ status: 'bogus' }, [], { status: ['new', 'done'] })).toBe(true)
    expect(breaksTableRules({}, [], { status: ['new'] })).toBe(true)
  })
})

describe('failPendingFederatedMessages without instr()', () => {
  const pending = async (to: string) => (await createAgentMessage('local-a', to, 'pending ' + to)).id
  const status = async (id: number) =>
    (await dbx.get<{ status: string }>('SELECT status FROM agent_messages WHERE id = ?', id))!.status

  it("a peer id with '_' is a literal, and case does not matter", async () => {
    const { failPendingFederatedMessages } = await import('../db.js')
    // 'per' matches the peer id 'pe_r' only if the underscore were a LIKE wildcard; it must stay a literal.
    const exact = await pending('pe_r/agent-x')
    const wildcard = await pending('per/agent-x')
    const upper = await pending('PE_R/Agent-Y')
    const local = await pending('local-agent')
    const failed = await failPendingFederatedMessages('pe_r', 'peer gone')
    expect(failed.sort()).toEqual([exact, upper].sort())
    expect(await status(exact)).toBe('failed')
    expect(await status(upper)).toBe('failed')
    expect(await status(wildcard)).toBe('pending')
    expect(await status(local)).toBe('pending')
  })

  it('no peer id fails every pending qualified message and nothing else', async () => {
    const { failPendingFederatedMessages } = await import('../db.js')
    const other = await pending('other-peer/agent-z')
    const local = await pending('local-agent-2')
    expect(await failPendingFederatedMessages(undefined, 'all gone')).toContain(other)
    expect(await status(other)).toBe('failed')
    expect(await status(local)).toBe('pending')
  })
})

describe('INSERT OR REPLACE became an explicit upsert', () => {
  it('setSession replaces session id, timestamp and count of an existing chat in place', async () => {
    const { setSession, getSession } = await import('../db.js')
    await setSession('rw-chat', 'sess-1', 3)
    await setSession('rw-chat', 'sess-2', 0)
    expect(await getSession('rw-chat')).toEqual({ sessionId: 'sess-2', messageCount: 0 })
    const n = await dbx.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM sessions WHERE chat_id = 'rw-chat'")
    expect(Number(n!.n)).toBe(1)
  })
})
