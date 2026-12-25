// dashboard_users.role on PostgreSQL: the column defaults to viewer, the CHECK accepts the four roles and refuses any other value.
// The SQLite file dashboard-users-rbac.test.ts pinned the same cells on its migration 0018 (the role column of the SQLite chain).
import { afterAll, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const made: PgTestDb[] = []
afterAll(async () => { for (const d of made) await d.close() })

async function freshDb(): Promise<PgTestDb> {
  const db = await createPgTestDb()
  made.push(db)
  return db
}

async function addUser(db: PgTestDb, username: string, role?: string): Promise<void> {
  if (role === undefined) {
    await db.pool.query('INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES ($1, $2, 1, 1)', [username, 'h'])
  } else {
    await db.pool.query('INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, role) VALUES ($1, $2, 1, 1, $3)', [username, 'h', role])
  }
}

describe('dashboard_users.role on PostgreSQL', () => {
  it('a login without a role is a viewer (the column default)', async () => {
    const db = await freshDb()
    await addUser(db, 'user-a')
    const row = (await db.pool.query("SELECT role FROM dashboard_users WHERE username = 'user-a'")).rows[0]
    expect(row.role).toBe('viewer')
  })

  it('the CHECK accepts each of the four roles', async () => {
    const db = await freshDb()
    for (const role of ['admin', 'agent', 'read_only', 'viewer']) {
      await expect(addUser(db, `user-${role}`, role)).resolves.toBeUndefined()
    }
    expect((await db.pool.query('SELECT COUNT(*)::int AS n FROM dashboard_users')).rows[0].n).toBe(4)
  })

  it('the CHECK refuses any other role (check violation 23514) and writes no row', async () => {
    const db = await freshDb()
    await expect(addUser(db, 'user-x', 'superuser')).rejects.toMatchObject({ code: '23514' })
    expect((await db.pool.query('SELECT COUNT(*)::int AS n FROM dashboard_users')).rows[0].n).toBe(0)
  })
})
