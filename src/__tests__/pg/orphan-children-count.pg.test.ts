// The orphan count (src/db/orphan-children.ts) on PostgreSQL, read as the application role in the privileged system context:
// a child whose parent is gone is counted, a child with a live parent is not, and the count changes nothing. Neutral fixtures.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { countOrphanChildRows } from '../../db/orphan-children.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

let db: PgTestDb
const NOW = Math.floor(Date.now() / 1000)

beforeAll(async () => {
  db = await createPgTestDb()
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-x', 'Tenant X', 1) ON CONFLICT DO NOTHING")
  await db.pool.query("INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ('g0c-live', 'live', 'planned', 'normal', $1, $1, 'tenant-x')", [NOW])
  // The orphan rows below need the keys of migration 0010 absent: this fixture makes the orphans on purpose, and the count is what
  // this file tests. The keys are dropped here, as the owner, in this throw-away database only.
  await db.pool.query('ALTER TABLE kanban_card_events DROP CONSTRAINT IF EXISTS kanban_card_events_card_id_fkey')
  await db.pool.query('ALTER TABLE kanban_comments DROP CONSTRAINT IF EXISTS kanban_comments_card_id_fkey')
  await db.pool.query('ALTER TABLE idea_status_log DROP CONSTRAINT IF EXISTS idea_status_log_idea_id_fkey')
  // a live child and an orphan event; an orphan comment; a live idea with an orphan status-log row
  await db.pool.query("INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ('g0c-live', 'planned', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ('g0c-gone', 'planned', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES ('g0c-gone', 'agent-a', 'orphan', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_box (id, title, source, created_at, updated_at, tenant_id) VALUES ('g0c-idea', 'live', 'test', $1, $1, 'tenant-x')", [NOW])
  await db.pool.query("INSERT INTO idea_status_log (idea_id, to_status, actor, created_at) VALUES ('g0c-idea-gone', 'new', 'agent-a', $1)", [NOW])
  await bootPgBackend({ url: db.appUrl })
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

describe('the orphan count, as the privileged system context', () => {
  it('counts the orphan rows per child table and does not count the rows whose parent is live', async () => {
    const counts = await countOrphanChildRows()
    expect(counts.kanban_card_events).toBe(1)
    expect(counts.kanban_comments).toBe(1)
    expect(counts.kanban_card_labels).toBe(0)
    expect(counts.idea_comments).toBe(0)
    expect(counts.idea_status_log).toBe(1)
    expect(counts.skill_revision_files).toBe(0)
  })

  it('changes nothing: the orphan rows are still there after the count', async () => {
    await countOrphanChildRows()
    const row = await db.pool.query("SELECT COUNT(*)::int AS n FROM kanban_card_events WHERE card_id = 'g0c-gone'")
    expect(row.rows[0].n).toBe(1)
  })
})
