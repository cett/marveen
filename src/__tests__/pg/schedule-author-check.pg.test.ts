// The author check over scheduled tasks read from PostgreSQL: 28 default-tenant rows whose author is the enabled admin with no
// tenant all pass with one user lookup; with that admin disabled all 28 are blocked as inactive. The backfill that gives existing
// rows their author is a SQLite migration step (migration 0096) and is not repeated here: the PostgreSQL twin is DDL-only by design.
// Seeded through the owner pool, read as an admin request. Privacy: neutral fixtures only.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { dbx } from '../../db/facade.js'
import { createAuthorChecker, type AuthorUser } from '../../web/schedule-author.js'
import { rowToTask } from '../../web/scheduled-tasks-io.js'

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
})

beforeEach(async () => {
  await db.pool.query('DELETE FROM schedules')
  await db.pool.query('DELETE FROM dashboard_users')
  await db.pool.query(
    "INSERT INTO dashboard_users (id, username, password_hash, created_at, updated_at, disabled, role, tenant_id) VALUES (1, 'admin-a', 'h', 1, 1, 0, 'admin', NULL)",
  )
  const ins = "INSERT INTO schedules (id, prompt, description, schedule, agent, type, enabled, tenant_id, command, status, created_at, updated_at, author_user_id) VALUES ($1, 'p', 'd', '0 9 * * *', 'agent-a', $2, 1, 'default', $3, 'live', 1, 1, 1)"
  for (const [type, n] of [['command', 9], ['heartbeat', 12], ['task', 7]] as const) {
    for (let i = 0; i < n; i++) await db.pool.query(ins, [`${type}-${i}`, type, type === 'command' ? 'echo hi' : null])
  }
  await bootPgBackend({ url: db.appUrl })
})
afterEach(async () => { await closePgBackend() })
afterAll(async () => { if (db) await db.close() })

const asAdmin = <T>(fn: () => Promise<T>): Promise<T> =>
  runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, fn)

const lookup = () => vi.fn((id: number) => asAdmin(() => dbx.get<AuthorUser>('SELECT disabled, role, tenant_id FROM dashboard_users WHERE id = ?', id)))

describe('the author check over the 28 scheduled tasks read from PostgreSQL', () => {
  it('all 28 pass with one user lookup while the admin is enabled', async () => {
    const rows = await asAdmin(() => dbx.all<Parameters<typeof rowToTask>[0]>('SELECT * FROM schedules ORDER BY id'))
    const tasks = rows.map(rowToTask)
    expect(tasks).toHaveLength(28)
    expect(tasks.every(x => Number(x.authorUserId) === 1 && x.tenantId === 'default')).toBe(true)
    const look = lookup()
    const check = createAuthorChecker(look as unknown as Parameters<typeof createAuthorChecker>[0])
    expect(await Promise.all(tasks.map(check))).toEqual(Array(28).fill('ok'))
    expect(look).toHaveBeenCalledTimes(1)
  })

  it('with the admin disabled all 28 are blocked as inactive', async () => {
    await db.pool.query('UPDATE dashboard_users SET disabled = 1 WHERE id = 1')
    const rows = await asAdmin(() => dbx.all<Parameters<typeof rowToTask>[0]>('SELECT * FROM schedules ORDER BY id'))
    const tasks = rows.map(rowToTask)
    const check = createAuthorChecker(lookup() as unknown as Parameters<typeof createAuthorChecker>[0])
    expect(await Promise.all(tasks.map(check))).toEqual(Array(28).fill('inactive'))
  })
})
