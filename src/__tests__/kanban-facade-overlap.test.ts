// The kanban facade conversion (W3-3): what a synchronous write used to guarantee by running to the end
// without a yield now holds because the write is one statement or one transaction. Real test database; the overlap cells
// race on real connections (helpers/pg-row-race.ts).
//   - the dispatch guard is claimed by ONE conditional UPDATE: of two dispatchers only one wins;
//   - the auto-breakdown (subtasks + parent comment) is one transaction: a failing subtask leaves nothing;
//   - promoting an idea (the cards and the idea's status change) is one transaction: a failing second step leaves
//     no orphan card, a failing card leaves the idea untouched;
//   - the delete and the breakdown audits run in the same transaction, each in a savepoint: a failing audit is
//     logged and rolls back only itself, the card change stays.

import { describe, it, expect } from 'vitest'
import {
  createKanbanCard, getKanbanCard, getKanbanComments, getChildCards, deleteKanbanCard,
  createKanbanSubtasks, promoteIdeaToKanban, createIdea, getIdeaById, getIdeaStatusLog, markKanbanCardDispatched, releaseKanbanCardDispatch, markScheduledTaskKanbanWaiting, moveKanbanCard,
} from '../db.js'
import { useTestDb, testDdl } from './helpers/with-test-db.js'
import { raceOnLockedRow } from './helpers/pg-row-race.js'

const { dbx } = useTestDb()

const LOCK_CARD = 'SELECT id FROM kanban_cards WHERE id = ? FOR UPDATE'
const count = async (sql: string, ...params: unknown[]) => Number((await dbx.get<{ c: number }>(sql, ...params))!.c)
const auditRows = (entity: string, action: string) =>
  count('SELECT COUNT(*) AS c FROM agent_audit_log WHERE entity = ? AND action = ?', entity, action)
// A trigger that raises `message` for a row of `table` (all rows, or those `when` matches).
async function failWrites(name: string, event: 'INSERT' | 'UPDATE', table: string, message: string, when?: string): Promise<void> {
  await testDdl(dbx, `CREATE FUNCTION ${name}_fn() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION '${message}'; END $fn$`)
  await testDdl(dbx, `CREATE TRIGGER ${name} BEFORE ${event} ON ${table} FOR EACH ROW ${when ? `WHEN (${when}) ` : ''}EXECUTE FUNCTION ${name}_fn()`)
}
const blockAuditWrites = () => failWrites('block_audit', 'INSERT', 'agent_audit_log', 'audit blocked')

describe('the dispatch guard', () => {
  it('is claimed by exactly one of two overlapping dispatchers', async () => {
    await createKanbanCard({ id: 'c1', title: 'Card', assignee: 'agent-a' })
    const results = await raceOnLockedRow(LOCK_CARD, ['c1'], [() => markKanbanCardDispatched('c1'), () => markKanbanCardDispatched('c1')])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect((await getKanbanCard('c1'))?.dispatched_at).not.toBeNull()
  })

  it('is false for a card that does not exist and for a card already claimed', async () => {
    expect(await markKanbanCardDispatched('nope')).toBe(false)
    await createKanbanCard({ id: 'c1', title: 'Card' })
    expect(await markKanbanCardDispatched('c1')).toBe(true)
    expect(await markKanbanCardDispatched('c1')).toBe(false)
  })

  it('can be claimed again once it was released (a wake-up that could not be sent)', async () => {
    await createKanbanCard({ id: 'c1', title: 'Card' })
    expect(await markKanbanCardDispatched('c1')).toBe(true)
    await releaseKanbanCardDispatch('c1')
    expect((await getKanbanCard('c1'))?.dispatched_at).toBeNull()
    expect(await markKanbanCardDispatched('c1')).toBe(true)
  })
})

describe('createKanbanSubtasks (auto-breakdown)', () => {
  const subtasks = [
    { title: 'First', description: 'a', assignee: 'agent-a', priority: 'high' },
    { title: 'Second', description: 'b', assignee: null, priority: 'normal' },
  ]

  it('writes the subtasks under the parent, with its tenant and project, and one summary comment', async () => {
    await createKanbanCard({ id: 'p1', title: 'Parent', project: 'proj', tenant_id: 'default' })
    const ids = await createKanbanSubtasks('p1', subtasks, 'bot')
    expect(ids).toHaveLength(2)
    const children = await getChildCards('p1')
    expect(children.map((c) => c.id).sort()).toEqual([...ids].sort())
    expect(children.every((c) => c.project === 'proj' && c.depth === 1)).toBe(true)
    const comments = await getKanbanComments('p1')
    expect(comments).toHaveLength(1)
    expect(comments[0]).toMatchObject({ author: 'bot' })
    expect(comments[0].content).toContain(ids.join(', '))
    expect(await auditRows('kanban', 'create')).toBe(3) // the parent and the two subtasks
  })

  it('leaves no child and no comment when one subtask fails', async () => {
    await createKanbanCard({ id: 'p1', title: 'Parent' })
    await failWrites('fail_second', 'INSERT', 'kanban_cards', 'insert blocked', "NEW.title = 'Second'")
    await expect(createKanbanSubtasks('p1', subtasks, 'bot')).rejects.toThrow(/insert blocked/)
    expect(await getChildCards('p1')).toHaveLength(0)
    expect(await getKanbanComments('p1')).toHaveLength(0)
  })

  it('keeps the subtasks when an audit write fails (the failure is logged, not rethrown)', async () => {
    await createKanbanCard({ id: 'p1', title: 'Parent' })
    await blockAuditWrites()
    const ids = await createKanbanSubtasks('p1', subtasks, 'bot')
    expect(await getChildCards('p1')).toHaveLength(2)
    expect(await getKanbanComments('p1')).toHaveLength(1)
    expect(ids).toHaveLength(2)
  })

  it('throws for a parent that does not exist and writes nothing', async () => {
    await expect(createKanbanSubtasks('missing', subtasks, 'bot')).rejects.toThrow(/Parent card not found/)
    expect(await count('SELECT COUNT(*) AS c FROM kanban_cards')).toBe(0)
  })
})

describe('deleteKanbanCard and its audit', () => {
  it('commits the delete and its audit row together', async () => {
    await createKanbanCard({ id: 'c1', title: 'Card', assignee: 'agent-a' })
    expect(await deleteKanbanCard('c1')).toBe(true)
    expect(await getKanbanCard('c1')).toBeUndefined()
    expect(await auditRows('kanban', 'delete')).toBe(1)
  })

  it('keeps the delete when the audit write fails', async () => {
    await createKanbanCard({ id: 'c1', title: 'Card' })
    await blockAuditWrites()
    expect(await deleteKanbanCard('c1')).toBe(true)
    expect(await getKanbanCard('c1')).toBeUndefined()
    expect(await auditRows('kanban', 'delete')).toBe(0)
  })

  it('writes no audit row for a card that does not exist', async () => {
    expect(await deleteKanbanCard('nope')).toBe(false)
    expect(await auditRows('kanban', 'delete')).toBe(0)
  })
})

describe('markScheduledTaskKanbanWaiting (the fire-timeout watchdog)', () => {
  it('moves the active card with that title to waiting and returns its id', async () => {
    await createKanbanCard({ id: 'c1', title: 'nightly-backup', status: 'in_progress' })
    expect(await markScheduledTaskKanbanWaiting('nightly-backup', 'default')).toBe('c1')
    expect((await getKanbanCard('c1'))?.status).toBe('waiting')
  })

  it('returns null when no active card has that title', async () => {
    expect(await markScheduledTaskKanbanWaiting('nope', 'default')).toBeNull()
  })

  it('does not drag a card back into waiting when it left its status meanwhile (compare-and-set)', async () => {
    await createKanbanCard({ id: 'c1', title: 'nightly-backup', status: 'in_progress' })
    // The CAS the watchdog relies on: a move that expects the status it read is refused for a card that moved on.
    await moveKanbanCard('c1', 'done', 0, 'owner')
    expect(await moveKanbanCard('c1', 'waiting', 0, 'scheduler', undefined, { expectedStatus: 'in_progress' })).toBe(false)
    expect((await getKanbanCard('c1'))?.status).toBe('done')
    // Overlapping with a move to done, the watchdog either runs first (the done move wins afterwards) or loses the CAS.
    await createKanbanCard({ id: 'c2', title: 'other-task', status: 'in_progress' })
    await raceOnLockedRow<unknown>(LOCK_CARD, ['c2'], [() => moveKanbanCard('c2', 'done', 0, 'owner'), () => markScheduledTaskKanbanWaiting('other-task', 'default')])
    expect((await getKanbanCard('c2'))?.status).toBe('done')
  })
})

describe('promoteIdeaToKanban (promote and promote-breakdown)', () => {
  const cardCount = () => count('SELECT COUNT(*) AS c FROM kanban_cards')
  const seedIdea = () => createIdea({ id: 'i1', title: 'Idea', description: null, category: 'x', status: 'new', source: 'test', kanban_id: null, impact: null, effort: null, tenant_id: 'default' })
  const log = { from: 'new', actor: 'bot', note: 'promote:detail' }
  const parent = { id: 'p1', title: 'Parent' }
  const children = [{ id: 'k1', title: 'First', parent_id: 'p1' }, { id: 'k2', title: 'Second', parent_id: 'p1' }]

  it('writes the cards, points the idea at the first one and logs exactly one status change', async () => {
    await seedIdea()
    expect(await promoteIdeaToKanban('i1', [parent, ...children], log)).toBe(true)
    expect(await cardCount()).toBe(3)
    expect((await getChildCards('p1')).map((c) => c.id).sort()).toEqual(['k1', 'k2'])
    const idea = await getIdeaById('i1')
    expect([idea?.status, idea?.kanban_id]).toEqual(['kanban', 'p1'])
    expect(await getIdeaStatusLog('i1')).toHaveLength(1)
    expect(await auditRows('kanban', 'create')).toBe(3)
  })

  it('leaves no orphan card when the idea write fails after the cards were written', async () => {
    await seedIdea()
    await failWrites('fail_idea', 'UPDATE', 'idea_box', 'idea blocked')
    await expect(promoteIdeaToKanban('i1', [parent], log)).rejects.toThrow(/idea blocked/)
    expect(await cardCount()).toBe(0)
    expect((await getIdeaById('i1'))?.status).toBe('new')
  })

  it('leaves no parent, no child and an untouched idea when one child fails', async () => {
    await seedIdea()
    await failWrites('fail_second', 'INSERT', 'kanban_cards', 'insert blocked', "NEW.title = 'Second'")
    await expect(promoteIdeaToKanban('i1', [parent, ...children], log)).rejects.toThrow(/insert blocked/)
    expect(await cardCount()).toBe(0)
    expect(await getIdeaStatusLog('i1')).toHaveLength(0)
    expect((await getIdeaById('i1'))?.kanban_id).toBeNull()
  })

  it('keeps the cards and the idea change when an audit write fails', async () => {
    await seedIdea()
    await blockAuditWrites()
    expect(await promoteIdeaToKanban('i1', [parent, ...children], log)).toBe(true)
    expect(await cardCount()).toBe(3)
    expect((await getIdeaById('i1'))?.status).toBe('kanban')
  })

  it('returns false and writes no card for an idea that is gone', async () => {
    expect(await promoteIdeaToKanban('gone', [parent], log)).toBe(false)
    expect(await cardCount()).toBe(0)
  })
})
