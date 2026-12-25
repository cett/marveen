// pruneBlackboardHistory on PostgreSQL, with the real query, as the memory-decay system job runs it (runAs.system, the
// application role). The SQLite file db-blackboard-history.test.ts tested its own copy of the table, so the TTL cut had no
// test that ran the product function until these cells.
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { pruneBlackboardHistory } from '../../db/agents.js'

const made: PgTestDb[] = []
afterEach(async () => { await closePgBackend() })
afterAll(async () => { for (const d of made) await d.close() })

const DAY = 86400

/** A database over two tenants with the application role booted. The rows are written by the owner (it bypasses row-level security). */
async function bootedDb(): Promise<PgTestDb> {
  const db = await createPgTestDb()
  made.push(db)
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-t1', 'Tenant 1', 1), ('tenant-t2', 'Tenant 2', 1) ON CONFLICT DO NOTHING")
  await bootPgBackend({ url: db.appUrl })
  return db
}

async function addHistory(db: PgTestDb, tenant: string, createdAt: number, summary: string): Promise<void> {
  await db.pool.query(
    'INSERT INTO fleet_blackboard_history (agent_id, status, summary, tenant_id, created_at) VALUES ($1, $2, $3, $4, $5)',
    ['agent-a', 'done', summary, tenant, createdAt],
  )
}

const remaining = async (db: PgTestDb) =>
  (await db.pool.query('SELECT summary FROM fleet_blackboard_history ORDER BY id')).rows.map((r) => r.summary as string)

describe('pruneBlackboardHistory on PostgreSQL (the memory-decay system job)', () => {
  it('drops the rows older than the TTL in every tenant, keeps the recent ones, and returns the number it deleted', async () => {
    const db = await bootedDb()
    const now = Math.floor(Date.now() / 1000)
    await addHistory(db, 'tenant-t1', now - 31 * DAY, 'old t1')
    await addHistory(db, 'tenant-t2', now - 40 * DAY, 'old t2')
    await addHistory(db, 'tenant-t1', now - 1 * DAY, 'recent t1')
    await addHistory(db, 'tenant-t2', now - 2 * DAY, 'recent t2')

    const deleted = await runAs.system('memory-decay', () => pruneBlackboardHistory())

    expect(deleted).toBe(2)
    expect(await remaining(db)).toEqual(['recent t1', 'recent t2'])
  })

  it('the cut is at the TTL in days: a row just inside the window stays, a row just outside goes, and a second run deletes nothing', async () => {
    const db = await bootedDb()
    const now = Math.floor(Date.now() / 1000)
    await addHistory(db, 'tenant-t1', now - 30 * DAY - 60, 'a minute outside')
    await addHistory(db, 'tenant-t1', now - 30 * DAY + 3600, 'an hour inside')

    expect(await runAs.system('memory-decay', () => pruneBlackboardHistory(30))).toBe(1)
    expect(await remaining(db)).toEqual(['an hour inside'])
    expect(await runAs.system('memory-decay', () => pruneBlackboardHistory(30))).toBe(0)
    expect(await remaining(db)).toEqual(['an hour inside'])
  })
})
