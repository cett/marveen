// An idea delete leaves no comment or status-log row behind on PostgreSQL, and writes exactly one closing audit row. The same
// reasoning as the card delete: the child policy hides a child whose parent is gone. Counts are read in a privileged system
// context, after a positive control. Neutral fixtures (agent-a, tenant-x, tenant-y).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dbx } from '../../db/facade.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { deleteIdea } from '../../db/misc.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

let db: PgTestDb
const NOW = Math.floor(Date.now() / 1000)

beforeAll(async () => {
  db = await createPgTestDb()
  await db.pool.query(
    "INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-x', 'Tenant X', 1), ('tenant-y', 'Tenant Y', 1) ON CONFLICT DO NOTHING",
  )
  for (const [id, tenant] of [['g0-idea-a', 'tenant-x'], ['g0-idea-b', 'tenant-x'], ['g0-idea-c', 'tenant-y']]) {
    await db.pool.query('INSERT INTO idea_box (id, title, source, created_at, updated_at, tenant_id) VALUES ($1, $1, \'test\', $2, $2, $3)', [id, NOW, tenant])
  }
  await db.pool.query("INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES ('g0-idea-a', 'agent-a', 'note', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES ('g0-idea-a', 'agent-a', 'second', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_status_log (idea_id, from_status, to_status, actor, created_at) VALUES ('g0-idea-a', 'new', 'open', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_status_log (idea_id, to_status, actor, created_at) VALUES ('g0-idea-b', 'new', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_status_log (idea_id, to_status, actor, created_at) VALUES ('g0-idea-c', 'new', 'agent-a', $1)", [NOW])
  // the application role: the delete runs under the child policy
  await bootPgBackend({ url: db.appUrl })
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

/** Rows read as the privileged system context (the policy cannot hide them there). */
const sysRows = <T>(label: string, sql: string, ...params: unknown[]): Promise<T[]> =>
  runAs.system(label, async () => (await dbx.all(sql, ...params)) as T[])

/** The number of child rows of one idea. */
const childCount = async (table: string, idea: string): Promise<number> => {
  const [row] = await sysRows<{ n: number | string }>('g0-idea-count', `SELECT COUNT(*) AS n FROM ${table} WHERE idea_id = ?`, idea)
  return Number(row?.n ?? 0)
}

/** The closing audit rows of one idea's delete. */
const deleteAuditRows = (idea: string) =>
  sysRows<{ entity: string; action: string; entity_id: string; tenant_id: string | null; detail: string | null }>(
    'g0-idea-audit',
    'SELECT entity, action, entity_id, tenant_id, detail FROM agent_audit_log WHERE entity = ? AND entity_id = ? AND action = ?',
    'idea', idea, 'delete',
  )

describe('deleting an idea leaves no child row behind and writes one closing audit row (privileged reader)', () => {
  it('positive control: the children of idea A are visible and no delete row exists yet', async () => {
    expect(await childCount('idea_comments', 'g0-idea-a')).toBe(2)
    expect(await childCount('idea_status_log', 'g0-idea-a')).toBe(1)
    expect(await deleteAuditRows('g0-idea-a')).toHaveLength(0)
  })

  it('after the delete: no comment or status-log row, the delete reports true, exactly one audit row with title and status only', async () => {
    expect(await runAs.tenant('tenant-x', () => deleteIdea('g0-idea-a'))).toBe(true)
    expect(await childCount('idea_comments', 'g0-idea-a')).toBe(0)
    expect(await childCount('idea_status_log', 'g0-idea-a')).toBe(0)

    const rows = await deleteAuditRows('g0-idea-a')
    expect(rows).toHaveLength(1)
    expect(rows[0].tenant_id).toBe('tenant-x')
    expect(JSON.parse(rows[0].detail ?? 'null')).toEqual({ title: 'g0-idea-a', status: 'new' })
  })

  it('the neighbour is untouched: idea B keeps its status-log row and has no delete row', async () => {
    expect(await childCount('idea_status_log', 'g0-idea-b')).toBe(1)
    expect(await deleteAuditRows('g0-idea-b')).toHaveLength(0)
  })

  it('a refused delete (idea C is in another tenant) returns false, writes no row and touches nothing', async () => {
    expect(await runAs.tenant('tenant-x', () => deleteIdea('g0-idea-c'))).toBe(false)
    expect(await deleteAuditRows('g0-idea-c')).toHaveLength(0)
    expect(await childCount('idea_status_log', 'g0-idea-c')).toBe(1)
    const [still] = await sysRows<{ n: number | string }>('g0-idea-c-exists', 'SELECT COUNT(*) AS n FROM idea_box WHERE id = ?', 'g0-idea-c')
    expect(Number(still.n)).toBe(1)
  })
})
