// A card delete leaves no child row behind on PostgreSQL. The child policy shows a child only through a visible parent, so a
// child left after its parent is gone is invisible to every tenant and stays for ever. Each count is read in a privileged
// system context (the policy cannot hide a row from it), with a positive control before the delete, so an empty read cannot
// pass for a clean delete. Neutral fixtures (agent-a, tenant-x).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dbx } from '../../db/facade.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { deleteKanbanCard } from '../../db/kanban.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

let db: PgTestDb
const NOW = Math.floor(Date.now() / 1000)

beforeAll(async () => {
  db = await createPgTestDb()
  // the application role: the delete runs under the child policy, so a child left behind after its parent is hidden
  await bootPgBackend({ url: db.appUrl })
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-x', 'Tenant X', 1) ON CONFLICT DO NOTHING")
  for (const id of ['g0-card-a', 'g0-card-b']) {
    await db.pool.query(
      "INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ($1, $1, 'planned', 'normal', $2, $2, 'tenant-x')",
      [id, NOW],
    )
  }
  for (const card of ['g0-card-a', 'g0-card-b']) {
    await db.pool.query("INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ($1, 'planned', 'agent-a', $2)", [card, NOW])
  }
  await db.pool.query("INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ('g0-card-a', 'waiting', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES ('g0-card-a', 'agent-a', 'note', $1)", [NOW])
  await db.pool.query("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES ('g0-label', 'g0', '#000000', $1, 'tenant-x') ON CONFLICT DO NOTHING", [NOW])
  await db.pool.query("INSERT INTO kanban_card_labels (card_id, label_id, created_at) VALUES ('g0-card-a', 'g0-label', $1)", [NOW])
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

/** The number of child rows of one card, read as the privileged system context (the policy cannot hide them there). */
const childCount = (table: string, card: string): Promise<number> =>
  runAs.system('g0-count', async () => {
    const row = await dbx.get<{ n: number | string }>(`SELECT COUNT(*) AS n FROM ${table} WHERE card_id = ?`, card)
    return Number(row?.n ?? 0)
  })

describe('deleting a card leaves no child row of it behind (privileged reader)', () => {
  it('positive control: the children of card A are visible before the delete', async () => {
    expect(await childCount('kanban_card_events', 'g0-card-a')).toBe(2)
    expect(await childCount('kanban_comments', 'g0-card-a')).toBe(1)
    expect(await childCount('kanban_card_labels', 'g0-card-a')).toBe(1)
  })

  it('after the delete, card A has no event, comment or label row', async () => {
    expect(await runAs.tenant('tenant-x', () => deleteKanbanCard('g0-card-a'))).toBe(true)
    expect(await childCount('kanban_card_events', 'g0-card-a')).toBe(0)
    expect(await childCount('kanban_comments', 'g0-card-a')).toBe(0)
    expect(await childCount('kanban_card_labels', 'g0-card-a')).toBe(0)
  })

  it('the neighbour is untouched: card B keeps its event row', async () => {
    expect(await childCount('kanban_card_events', 'g0-card-b')).toBe(1)
  })
})
