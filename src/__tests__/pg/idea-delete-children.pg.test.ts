// An idea delete leaves no comment or status-log row behind on PostgreSQL. The same reasoning as the card delete: the child
// policy hides a child whose parent is gone. A positive control precedes the delete; the counts are read in a privileged
// system context. Neutral fixtures (agent-a, tenant-x).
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
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-x', 'Tenant X', 1) ON CONFLICT DO NOTHING")
  for (const id of ['g0-idea-a', 'g0-idea-b']) {
    await db.pool.query("INSERT INTO idea_box (id, title, created_at, updated_at, tenant_id) VALUES ($1, $1, $2, $2, 'tenant-x')", [id, NOW])
  }
  await db.pool.query("INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES ('g0-idea-a', 'agent-a', 'note', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES ('g0-idea-a', 'agent-a', 'second', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_status_log (idea_id, from_status, to_status, actor, created_at) VALUES ('g0-idea-a', 'new', 'open', 'agent-a', $1)", [NOW])
  await db.pool.query("INSERT INTO idea_status_log (idea_id, to_status, actor, created_at) VALUES ('g0-idea-b', 'new', 'agent-a', $1)", [NOW])
  // the application role: the delete runs under the child policy
  await bootPgBackend({ url: db.appUrl })
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

/** The number of child rows of one idea, read as the privileged system context. */
const childCount = (table: string, idea: string): Promise<number> =>
  runAs.system('g0-idea-count', async () => {
    const row = await dbx.get<{ n: number | string }>(`SELECT COUNT(*) AS n FROM ${table} WHERE idea_id = ?`, idea)
    return Number(row?.n ?? 0)
  })

describe('deleting an idea leaves no comment or status-log row behind (privileged reader)', () => {
  it('positive control: the children of idea A are visible before the delete', async () => {
    expect(await childCount('idea_comments', 'g0-idea-a')).toBe(2)
    expect(await childCount('idea_status_log', 'g0-idea-a')).toBe(1)
  })

  it('after the delete, idea A has no comment and no status-log row, and the delete still reports true', async () => {
    expect(await runAs.tenant('tenant-x', () => deleteIdea('g0-idea-a'))).toBe(true)
    expect(await childCount('idea_comments', 'g0-idea-a')).toBe(0)
    expect(await childCount('idea_status_log', 'g0-idea-a')).toBe(0)
  })

  it('the neighbour is untouched: idea B keeps its status-log row', async () => {
    expect(await childCount('idea_status_log', 'g0-idea-b')).toBe(1)
  })
})
