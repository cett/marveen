// The six via_parent child tables have a foreign key with ON DELETE CASCADE, validated and not deferrable, on the baseline.
// Cells: (a) a parent delete as the application role under forced row-level security removes the children (the referential
// action is not hidden by the child policy); (b) an insert of a child with no parent fails for each via_parent table (the loop
// is over VIA_PARENT_CHILDREN, so a table added later is covered or fails here). The migration-0010 guard and runner cells
// are gone: they measured the old migration step only. Neutral fixtures (agent-a, tenant-x).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dbx } from '../../db/facade.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { VIA_PARENT_CHILDREN } from '../../db/orphan-children.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const NOW = Math.floor(Date.now() / 1000)

/** One child row whose parent is `parent` (a positional-free insert; the parent column is the last value). */
const CHILD_INSERT: Record<string, (parent: string) => { sql: string; params: unknown[] }> = {
  kanban_card_events: (p) => ({ sql: "INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ($1, 'planned', 'agent-a', $2)", params: [p, NOW] }),
  kanban_card_labels: (p) => ({ sql: 'INSERT INTO kanban_card_labels (card_id, label_id, created_at) VALUES ($1, $2, $3)', params: [p, 'lbl-none', NOW] }),
  kanban_comments: (p) => ({ sql: "INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES ($1, 'agent-a', 'note', $2)", params: [p, NOW] }),
  idea_comments: (p) => ({ sql: "INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES ($1, 'agent-a', 'note', $2)", params: [p, NOW] }),
  idea_status_log: (p) => ({ sql: "INSERT INTO idea_status_log (idea_id, to_status, actor, created_at) VALUES ($1, 'open', 'agent-a', $2)", params: [p, NOW] }),
  skill_revision_files: (p) => ({ sql: "INSERT INTO skill_revision_files (revision_id, rel_path, content) VALUES ($1, 'f.txt', '\\x00'::bytea)", params: [p] }),
}

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-x', 'Tenant X', 1) ON CONFLICT DO NOTHING")
  await db.pool.query("INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ('c-parent', 'c', 'planned', 'normal', $1, $1, 'tenant-x')", [NOW])
  await db.pool.query("INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ('c-parent', 'planned', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES ('c-parent', 'agent-a', 'note', $1)", [NOW])
  await db.pool.query("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES ('lbl-c', 'c', '#000000', $1, 'tenant-x') ON CONFLICT DO NOTHING", [NOW])
  await db.pool.query("INSERT INTO kanban_card_labels (card_id, label_id, created_at) VALUES ('c-parent', 'lbl-c', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_box (id, title, source, created_at, updated_at, tenant_id) VALUES ('i-parent', 'i', 'test', $1, $1, 'tenant-x')", [NOW])
  await db.pool.query("INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES ('i-parent', 'agent-a', 'note', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_status_log (idea_id, to_status, actor, created_at) VALUES ('i-parent', 'open', 'agent-a', $1)", [NOW])
  await db.pool.query(
    "INSERT INTO skill_revisions (id, skill_id, tenant_id, seq, action, author_kind) VALUES (901, 'skill-x', 'tenant-x', 1, 'create', 'agent')",
  )
  await db.pool.query("INSERT INTO skill_revision_files (revision_id, rel_path, content) VALUES (901, 'f.txt', '\\x00'::bytea)")
  // the application role: the parent delete runs under the child policy and the forced row-level security
  await bootPgBackend({ url: db.appUrl })
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

/** The number of child rows of one table with one parent value, read as the privileged system context. */
const childRows = (table: string, fk: string, parent: string | number): Promise<number> =>
  runAs.system('via-parent-count', async () => {
    const row = await dbx.get<{ n: number | string }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${fk} = ?`, parent)
    return Number(row?.n ?? 0)
  })

describe('a parent delete as the application role removes its children (forced row-level security, referential action)', () => {
  it('positive control: the children of the three parents are visible before the delete', async () => {
    expect(await childRows('kanban_card_events', 'card_id', 'c-parent')).toBe(1)
    expect(await childRows('kanban_comments', 'card_id', 'c-parent')).toBe(1)
    expect(await childRows('kanban_card_labels', 'card_id', 'c-parent')).toBe(1)
    expect(await childRows('idea_comments', 'idea_id', 'i-parent')).toBe(1)
    expect(await childRows('idea_status_log', 'idea_id', 'i-parent')).toBe(1)
    expect(await childRows('skill_revision_files', 'revision_id', 901)).toBe(1)
  })

  it('the six keys are validated and not deferrable (pg_constraint): a NOT VALID or a deferrable key would weaken the guarantee', async () => {
    const names = [
      'kanban_card_events_card_id_fkey', 'kanban_card_labels_card_id_fkey', 'kanban_comments_card_id_fkey',
      'idea_comments_idea_id_fkey', 'idea_status_log_idea_id_fkey', 'skill_revision_files_revision_id_fkey',
    ]
    const r = await db.pool.query('SELECT conname, convalidated, condeferrable FROM pg_constraint WHERE conname = ANY($1::text[])', [names])
    expect(r.rows).toHaveLength(6)
    for (const row of r.rows) {
      expect(row.convalidated, row.conname).toBe(true)
      expect(row.condeferrable, row.conname).toBe(false)
    }
  })

  it('the kanban card, the idea and the skill revision deleted as marveen_app take their children with them', async () => {
    await runAs.tenant('tenant-x', () => dbx.run("DELETE FROM kanban_cards WHERE id = 'c-parent'"))
    await runAs.tenant('tenant-x', () => dbx.run("DELETE FROM idea_box WHERE id = 'i-parent'"))
    await runAs.tenant('tenant-x', () => dbx.run('DELETE FROM skill_revisions WHERE id = 901'))
    expect(await childRows('kanban_card_events', 'card_id', 'c-parent')).toBe(0)
    expect(await childRows('kanban_comments', 'card_id', 'c-parent')).toBe(0)
    expect(await childRows('kanban_card_labels', 'card_id', 'c-parent')).toBe(0)
    expect(await childRows('idea_comments', 'idea_id', 'i-parent')).toBe(0)
    expect(await childRows('idea_status_log', 'idea_id', 'i-parent')).toBe(0)
    expect(await childRows('skill_revision_files', 'revision_id', 901)).toBe(0)
  })
})

describe('an insert of a child with no parent is refused by a foreign key, for each via_parent table', () => {
  it('every table of VIA_PARENT_CHILDREN has an insert template here, and the insert fails with a foreign-key violation', async () => {
    for (const t of VIA_PARENT_CHILDREN) {
      const template = CHILD_INSERT[t.child]
      expect(template, `no insert template for ${t.child}: add one, the foreign key is checked for it`).toBeDefined()
      // revision_id is a bigint: its missing parent is a number that no row has
      const { sql, params } = template!(t.child === 'skill_revision_files' ? '999999' : 'no-such-parent')
      await expect(db.pool.query(sql, params), t.child).rejects.toThrow(/foreign key|violates foreign key/i)
    }
  })
})
