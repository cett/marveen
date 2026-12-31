// Migration 0010: the six via_parent child tables have a foreign key with ON DELETE CASCADE, and the migration refuses to run
// while an orphan row exists. Cells: (a) a parent delete as the application role under forced row-level security removes
// the children (the referential action is not hidden by the child policy); (b) an insert of a child with no parent fails for
// each via_parent table (the loop is over VIA_PARENT_CHILDREN, so a table added later is covered or fails here); (c) the
// guard: a database at schema 0009 with one orphan row refuses 0010 and names the table. Neutral fixtures (agent-a, tenant-x).
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dbx } from '../../db/facade.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { VIA_PARENT_CHILDREN } from '../../db/orphan-children.js'
import { applyPgMigrations, loadPgMigrationFiles } from '../../db-migrations-pg.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const NOW = Math.floor(Date.now() / 1000)
const MIGRATION_0010 = readFileSync(join(__dirname, '..', '..', 'migrations-pg', '0010_via_parent_foreign_keys.sql'), 'utf8')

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

describe('the migration guard: a database at schema 0009 with one orphan row refuses 0010 and names the table', () => {
  it('positive control: the 0010 foreign keys are in place on the fresh database', async () => {
    const r = await db.pool.query("SELECT COUNT(*)::int AS n FROM pg_constraint WHERE conname LIKE '%_fkey' AND conname IN ('kanban_card_events_card_id_fkey','idea_comments_idea_id_fkey','skill_revision_files_revision_id_fkey')")
    expect(r.rows[0].n).toBe(3)
  })

  it('with the six keys dropped, one orphan row in each table in turn: the file refuses and names that table; no key is added', async () => {
    const names = [
      ['kanban_card_events', 'kanban_card_events_card_id_fkey'], ['kanban_card_labels', 'kanban_card_labels_card_id_fkey'],
      ['kanban_comments', 'kanban_comments_card_id_fkey'], ['idea_comments', 'idea_comments_idea_id_fkey'],
      ['idea_status_log', 'idea_status_log_idea_id_fkey'], ['skill_revision_files', 'skill_revision_files_revision_id_fkey'],
    ]
    for (const [table, name] of names) await db.pool.query(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`)
    // One orphan at a time, in each of the six tables: the guard must name THAT table. A guard that covers one table only
    // passes a single-table check, so each table gets its own case, and the orphan is removed again before the next one.
    // Each table gets a LIVE parent and one valid child (neither may be counted) before its one orphan. An empty table would let
    // a guard that counts every row, or none, pass; with the live child in the table the count must be exactly the orphan.
    await db.pool.query("INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ('live-card', 'live', 'planned', 'normal', 1, 1, 'default') ON CONFLICT DO NOTHING")
    await db.pool.query("INSERT INTO idea_box (id, title, source, created_at, updated_at, tenant_id) VALUES ('live-idea', 'live', 'test', 1, 1, 'default') ON CONFLICT DO NOTHING")
    await db.pool.query("INSERT INTO skill_revisions (id, skill_id, tenant_id, seq, action, author_kind) VALUES (903, 'skill-live', 'default', 1, 'create', 'agent') ON CONFLICT DO NOTHING")
    const live: Record<string, string | number> = {
      kanban_card_events: 'live-card', kanban_card_labels: 'live-card', kanban_comments: 'live-card',
      idea_comments: 'live-idea', idea_status_log: 'live-idea', skill_revision_files: 903,
    }
    for (const t of VIA_PARENT_CHILDREN) {
      const valid = CHILD_INSERT[t.child](String(live[t.child]))
      await db.pool.query(valid.sql, valid.params)
      const { sql, params } = CHILD_INSERT[t.child](t.child === 'skill_revision_files' ? '999999' : 'ghost-parent')
      await db.pool.query(sql, params)
      await expect(db.pool.query(MIGRATION_0010), t.child).rejects.toThrow(new RegExp(`migration 0010 refused: 1 orphan row\\(s\\) in ${t.child},`))
      await db.pool.query(`DELETE FROM ${t.child} WHERE ${t.fk} = $1`, [params[0]])
    }
    const left = await db.pool.query("SELECT COUNT(*)::int AS n FROM pg_constraint WHERE conname IN ('kanban_card_events_card_id_fkey','idea_status_log_idea_id_fkey')")
    expect(left.rows[0].n).toBe(0)
  })
})

describe('the real migration runner, as the owner under forced row-level security, from schema 0009', () => {
  // The runner is given only the files up to 0010 and the database has no schema_version row from 0010 on, so the cell stays what it
  // says (a database at 0009 meeting 0010) however many migrations come after 0010: with the later rows left in place the runner
  // refuses the missing 0010 as out of order, and with the later files in the directory it would also apply them.
  let upTo0010Dir = ''
  beforeAll(() => {
    upTo0010Dir = mkdtempSync(join(tmpdir(), 'pg-migrations-to-0010-'))
    for (const f of loadPgMigrationFiles()) if (f.version <= 10) copyFileSync(f.path, join(upTo0010Dir, basename(f.path)))
  })
  afterAll(() => { rmSync(upTo0010Dir, { recursive: true, force: true }) })

  /** Back to schema 0009: none of the six keys, and no schema_version row from 0010 on. The superuser pool does it (the schema and the keys are the owner's). */
  const backTo0009 = async (d: PgTestDb): Promise<void> => {
    for (const t of VIA_PARENT_CHILDREN) await d.pool.query(`ALTER TABLE ${t.child} DROP CONSTRAINT IF EXISTS ${t.child}_${t.fk}_fkey`)
    await d.pool.query('DELETE FROM schema_version WHERE version >= 10')
  }

  it('a clean database (valid children with live parents) is migrated by the runner: the six keys are in place', async () => {
    const fresh = await createPgTestDb()
    try {
      await backTo0009(fresh)
      await fresh.pool.query("INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ('live-card', 'live', 'planned', 'normal', $1, $1, 'default')", [NOW])
      await fresh.pool.query("INSERT INTO idea_box (id, title, source, created_at, updated_at, tenant_id) VALUES ('live-idea', 'live', 'test', $1, $1, 'default')", [NOW])
      await fresh.pool.query("INSERT INTO skill_revisions (id, skill_id, tenant_id, seq, action, author_kind) VALUES (903, 'skill-live', 'default', 1, 'create', 'agent')")
      const parents: Record<string, string | number> = {
        kanban_card_events: 'live-card', kanban_card_labels: 'live-card', kanban_comments: 'live-card',
        idea_comments: 'live-idea', idea_status_log: 'live-idea', skill_revision_files: 903,
      }
      for (const t of VIA_PARENT_CHILDREN) {
        const { sql, params } = CHILD_INSERT[t.child](String(parents[t.child]))
        await fresh.pool.query(sql, params)
      }
      await applyPgMigrations(fresh.ownerPool, { dir: upTo0010Dir })
      const keys = await fresh.pool.query(
        "SELECT COUNT(*)::int AS n FROM pg_constraint WHERE conname IN ('kanban_card_events_card_id_fkey','kanban_card_labels_card_id_fkey','kanban_comments_card_id_fkey','idea_comments_idea_id_fkey','idea_status_log_idea_id_fkey','skill_revision_files_revision_id_fkey')",
      )
      expect(keys.rows[0].n).toBe(6)
      const v = await fresh.pool.query('SELECT COUNT(*)::int AS n FROM schema_version WHERE version = 10')
      expect(v.rows[0].n).toBe(1)
    } finally {
      await fresh.close()
    }
  }, 120000) // a fresh database per cell: under a loaded machine the template clone alone can pass the 30 s default

  it('a database with one orphan row is refused by the runner: the error names the table and no key is added', async () => {
    const fresh = await createPgTestDb()
    try {
      await backTo0009(fresh)
      // a live parent and a valid child in the same table: only the orphan may be counted
      await fresh.pool.query("INSERT INTO idea_box (id, title, source, created_at, updated_at, tenant_id) VALUES ('live-idea', 'live', 'test', 1, 1, 'default') ON CONFLICT DO NOTHING")
      await fresh.pool.query("INSERT INTO idea_status_log (idea_id, to_status, actor, created_at) VALUES ('live-idea', 'open', 'agent-a', $1)", [NOW])
      await fresh.pool.query("INSERT INTO idea_status_log (idea_id, to_status, actor, created_at) VALUES ('ghost-idea', 'open', 'agent-a', $1)", [NOW])
      await expect(applyPgMigrations(fresh.ownerPool, { dir: upTo0010Dir })).rejects.toThrow(/migration 0010 refused: 1 orphan row\(s\) in idea_status_log,/)
      const keys = await fresh.pool.query("SELECT COUNT(*)::int AS n FROM pg_constraint WHERE conname = 'idea_status_log_idea_id_fkey'")
      expect(keys.rows[0].n).toBe(0)
    } finally {
      await fresh.close()
    }
  }, 120000)
})
