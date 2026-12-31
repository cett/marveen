// A tenant delete and a tenant-scoped card delete leave no child row behind on PostgreSQL. The child policy shows a child only
// through a visible parent, so a child left after its parent is gone is invisible to every tenant and stays for ever. Counts
// are read in the privileged system context, after a positive control, so an empty read cannot pass for a clean delete.
// The orphan count of src/db/orphan-children.ts is checked at the end. Neutral fixtures (agent-a, tenant-x, tenant-y, tenant-z).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { dbx } from '../../db/facade.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { deleteTenant } from '../../db/observability.js'
import { deleteTenantKanbanCard } from '../../db/tenant-scoped.js'
import { countOrphanChildRows } from '../../db/orphan-children.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

// vault.json is a file outside the database: this file is about the SQL part of the delete only.
vi.mock('../../web/vault.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../web/vault.js')>()),
  purgeSecretsForTenant: () => 0,
}))

let db: PgTestDb
const NOW = Math.floor(Date.now() / 1000)

beforeAll(async () => {
  db = await createPgTestDb()
  // The explicit SQL of the delete is tested alone: the six keys of migration 0010 are dropped here, as the owner, in this throw-away
  // database (the cascade is covered by via-parent-foreign-keys.pg.test.ts).
  for (const [table, key] of [['kanban_card_events', 'kanban_card_events_card_id_fkey'], ['kanban_card_labels', 'kanban_card_labels_card_id_fkey'],
    ['kanban_comments', 'kanban_comments_card_id_fkey'], ['idea_comments', 'idea_comments_idea_id_fkey'],
    ['idea_status_log', 'idea_status_log_idea_id_fkey'], ['skill_revision_files', 'skill_revision_files_revision_id_fkey']]) {
    await db.pool.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${key}`)
  }
  await db.pool.query(
    "INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-x', 'Tenant X', 1), ('tenant-y', 'Tenant Y', 1), ('tenant-z', 'Tenant Z', 1) ON CONFLICT DO NOTHING",
  )
  // ideas: tenant-x owns x-a and x-b, tenant-y owns y-c
  for (const [id, tenant] of [['x-a', 'tenant-x'], ['x-b', 'tenant-x'], ['y-c', 'tenant-y']]) {
    await db.pool.query('INSERT INTO idea_box (id, title, source, created_at, updated_at, tenant_id) VALUES ($1, $1, \'test\', $2, $2, $3)', [id, NOW, tenant])
  }
  // skill revisions: tenant-x owns revisions 9001 and 9002 (two and one companion files), tenant-y owns 9003 (one file). The
  // file rows have no tenant column of their own; they are the rows the explicit skill_revision_files delete exists for.
  for (const [id, tenant, seq] of [[9001, 'tenant-x', 1], [9002, 'tenant-x', 2], [9003, 'tenant-y', 1]]) {
    await db.pool.query(
      "INSERT INTO skill_revisions (id, skill_id, tenant_id, seq, action, author_kind) VALUES ($1, $2, $3, $4, 'create', 'human')",
      [id, `skill-${tenant}`, tenant, seq],
    )
  }
  for (const [rev, relPath] of [[9001, 'scripts/a.sh'], [9001, 'scripts/b.sh'], [9002, 'scripts/c.sh'], [9003, 'scripts/d.sh']]) {
    await db.pool.query("INSERT INTO skill_revision_files (revision_id, rel_path, mode, content) VALUES ($1, $2, 420, '\\x01')", [rev, relPath])
  }
  await db.pool.query("INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES ('x-a', 'agent-a', 'note', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES ('x-a', 'agent-a', 'second', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES ('y-c', 'agent-a', 'other tenant', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_status_log (idea_id, from_status, to_status, actor, created_at) VALUES ('x-a', 'new', 'open', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_status_log (idea_id, to_status, actor, created_at) VALUES ('x-b', 'new', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_status_log (idea_id, to_status, actor, created_at) VALUES ('y-c', 'new', 'agent-a', $1)", [NOW])
  // kanban: tenant-x card x-a (events, comment, label), tenant-y card y-c, tenant-z cards z-a (children) and z-b (neighbour)
  for (const [id, tenant] of [['x-a', 'tenant-x'], ['y-c', 'tenant-y'], ['z-a', 'tenant-z'], ['z-b', 'tenant-z']]) {
    await db.pool.query(
      "INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ($1, $1, 'planned', 'normal', $2, $2, $3)",
      [id, NOW, tenant],
    )
  }
  await db.pool.query("INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ('x-a', 'planned', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ('x-a', 'waiting', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ('y-c', 'planned', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ('z-a', 'planned', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO kanban_card_events (card_id, to_status, actor, created_at) VALUES ('z-b', 'planned', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES ('z-a', 'agent-a', 'note', $1)", [NOW])
  await db.pool.query("INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES ('x-a', 'agent-a', 'note', $1)", [NOW])
  await db.pool.query("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES ('lbl-z', 'z', '#000000', $1, 'tenant-z') ON CONFLICT DO NOTHING", [NOW])
  await db.pool.query("INSERT INTO kanban_card_labels (card_id, label_id, created_at) VALUES ('z-a', 'lbl-z', $1)", [NOW])
  await db.pool.query("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES ('lbl-x', 'x', '#000000', $1, 'tenant-x') ON CONFLICT DO NOTHING", [NOW])
  await db.pool.query("INSERT INTO kanban_card_labels (card_id, label_id, created_at) VALUES ('x-a', 'lbl-x', $1)", [NOW])
  // the application role: the deletes run under the child policy
  await bootPgBackend({ url: db.appUrl })
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

/** Rows of a count, read as the privileged system context (the policy cannot hide them there). */
const count = (label: string, sql: string, ...params: unknown[]): Promise<number> =>
  runAs.system(label, async () => {
    const row = await dbx.get<{ n: number | string }>(sql, ...params)
    return Number(row?.n ?? 0)
  })

const ideaChildren = (table: string, idea: string) => count('x3-idea-children', `SELECT COUNT(*) AS n FROM ${table} WHERE idea_id = ?`, idea)
const revisionFiles = (revision: number) => count('x3-revision-files', 'SELECT COUNT(*) AS n FROM skill_revision_files WHERE revision_id = ?', revision)
const cardChildren = (table: string, card: string) => count('x3-card-children', `SELECT COUNT(*) AS n FROM ${table} WHERE card_id = ?`, card)

describe('a tenant delete leaves no idea child row behind (privileged reader)', () => {
  it('positive control: the children of tenant-x ideas are visible before the delete, and no orphan exists', async () => {
    expect(await ideaChildren('idea_comments', 'x-a')).toBe(2)
    expect(await ideaChildren('idea_status_log', 'x-a')).toBe(1)
    expect(await ideaChildren('idea_status_log', 'x-b')).toBe(1)
    expect(await revisionFiles(9001)).toBe(2)
    expect(await revisionFiles(9002)).toBe(1)
    expect(await revisionFiles(9003)).toBe(1)
    const orphans = await runAs.system('x3-orphans-before', () => countOrphanChildRows())
    expect(Object.values(orphans).every((n) => n === 0)).toBe(true)
  })

  it('after the tenant delete, no comment or status-log row of its ideas is left, and no orphan of any via_parent table', async () => {
    await runAs.admin('x3-tenant-delete', () => deleteTenant('tenant-x'))
    expect(await ideaChildren('idea_comments', 'x-a')).toBe(0)
    expect(await ideaChildren('idea_status_log', 'x-a')).toBe(0)
    expect(await ideaChildren('idea_status_log', 'x-b')).toBe(0)
    expect(await revisionFiles(9001)).toBe(0)
    expect(await revisionFiles(9002)).toBe(0)
    const orphans = await runAs.system('x3-orphans-after', () => countOrphanChildRows())
    expect(orphans).toEqual({
      kanban_card_events: 0, kanban_comments: 0, kanban_card_labels: 0,
      idea_comments: 0, idea_status_log: 0, skill_revision_files: 0,
    })
  })

  it('the other tenant is untouched: idea y-c keeps its comment and status-log row', async () => {
    expect(await ideaChildren('idea_comments', 'y-c')).toBe(1)
    expect(await ideaChildren('idea_status_log', 'y-c')).toBe(1)
    expect(await revisionFiles(9003)).toBe(1)
  })
})

describe('a tenant-scoped card delete leaves no child row behind (privileged reader)', () => {
  it('positive control: the children of card z-a are visible before the delete', async () => {
    expect(await cardChildren('kanban_card_events', 'z-a')).toBe(1)
    expect(await cardChildren('kanban_comments', 'z-a')).toBe(1)
    expect(await cardChildren('kanban_card_labels', 'z-a')).toBe(1)
  })

  it('a card of another tenant is refused (false) and its children and the card stay', async () => {
    expect(await runAs.tenant('tenant-y', () => deleteTenantKanbanCard('tenant-y', 'z-a'))).toBe(false)
    expect(await cardChildren('kanban_card_events', 'z-a')).toBe(1)
    expect(await cardChildren('kanban_comments', 'z-a')).toBe(1)
    expect(await cardChildren('kanban_card_labels', 'z-a')).toBe(1)
  })

  it('the SQL filters by tenant on its own: in the privileged context (no child policy) another tenant\'s card keeps its children', async () => {
    // the child policy is the second line of defence; this cell reads the SQL's own tenant filter, with the policy out of the way
    expect(await runAs.system('x3-own-filter', () => deleteTenantKanbanCard('tenant-y', 'z-a'))).toBe(false)
    expect(await cardChildren('kanban_card_events', 'z-a')).toBe(1)
    expect(await cardChildren('kanban_comments', 'z-a')).toBe(1)
    expect(await cardChildren('kanban_card_labels', 'z-a')).toBe(1)
  })

  it('after the delete by the owner, card z-a has no event, comment or label row', async () => {
    expect(await runAs.tenant('tenant-z', () => deleteTenantKanbanCard('tenant-z', 'z-a'))).toBe(true)
    expect(await cardChildren('kanban_card_events', 'z-a')).toBe(0)
    expect(await cardChildren('kanban_comments', 'z-a')).toBe(0)
    expect(await cardChildren('kanban_card_labels', 'z-a')).toBe(0)
  })

  it('the neighbour in the same tenant is untouched: card z-b keeps its event row', async () => {
    expect(await cardChildren('kanban_card_events', 'z-b')).toBe(1)
  })
})
