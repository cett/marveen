// The shipped hot-memory statement runs on PostgreSQL unchanged: the baseline defines the unixepoch() function the SQLite text
// calls, so the count needs no PostgreSQL form. Seeded through the admin pool, read on a backend booted as the app role.
// Privacy: neutral fixtures only.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { dbx } from '../../db/facade.js'
import { HEARTBEAT_NEW_HOT_MEMORIES_SQL, countNewHotMemories } from '../../db/agents.js'

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-t1', 'Tenant 1', 1) ON CONFLICT DO NOTHING")
  const now = Math.floor(Date.now() / 1000)
  const mem = (content: string, createdAt: number) => db.pool.query(
    "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, tenant_id) VALUES ('c', $1, 'semantic', $2, $2, 'agent-main', 'hot', 'tenant-t1')",
    [content, createdAt],
  )
  await mem('hot fresh one', now - 60)
  await mem('hot fresh two', now - 3500)
  await mem('hot old', now - 7200)
})

beforeEach(async () => { await bootPgBackend({ url: db.appUrl }) })
afterEach(async () => { await closePgBackend() })
afterAll(async () => { if (db) await db.close() })

const asAdmin = <T>(fn: () => Promise<T>): Promise<T> =>
  runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, fn)

describe('the shipped hot-memory statement on PostgreSQL', () => {
  it('runs as written (unixepoch() is in the PostgreSQL baseline) and counts the fresh hot memories of the hour', async () => {
    const row = await asAdmin(() => dbx.get<{ n: number }>(HEARTBEAT_NEW_HOT_MEMORIES_SQL, 'agent-main'))
    expect(row?.n).toBe(2)
  })

  it('the count function gives the same number on PostgreSQL', async () => {
    expect(await asAdmin(() => countNewHotMemories('agent-main', null))).toBe(2)
  })
})
