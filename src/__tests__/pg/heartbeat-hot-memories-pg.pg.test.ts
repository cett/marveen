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
  // the other agent's own hot row (the heartbeat must not count the main agent's rows by id), and a warm row of the main agent
  await db.pool.query(
    "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, tenant_id) VALUES ('c', 'heartbeat own hot', 'semantic', $1, $1, 'heartbeat', 'hot', 'tenant-t1')",
    [now - 60],
  )
  await db.pool.query(
    "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, tenant_id) VALUES ('c', 'fresh but warm', 'semantic', $1, $1, 'agent-main', 'warm', 'tenant-t1')",
    [now - 60],
  )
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

  it('counts only the given agent and only hot rows: the heartbeat id sees its own row, the main agent sees neither that nor the warm one, an agent with no rows sees 0', async () => {
    const forHeartbeat = await asAdmin(() => dbx.get<{ n: number }>(HEARTBEAT_NEW_HOT_MEMORIES_SQL, 'heartbeat'))
    expect(forHeartbeat?.n).toBe(1)
    expect(await asAdmin(() => dbx.get<{ n: number }>(HEARTBEAT_NEW_HOT_MEMORIES_SQL, 'agent-main'))).toEqual({ n: 2 })
    expect(await asAdmin(() => dbx.get<{ n: number }>(HEARTBEAT_NEW_HOT_MEMORIES_SQL, 'nobody'))).toEqual({ n: 0 })
  })
})
