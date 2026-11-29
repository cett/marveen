// The heartbeat summary's readers on PostgreSQL as the app role, under real row-level security: a tenant context sees only its
// own tenant's kanban cards and hot memories (the scoped SQL and the policy agree), an admin context sees both tenants, and the
// hot-memory count runs at all on PostgreSQL (unixepoch() is SQLite-only: the cutoff is a parameter there).
// Rows are seeded through the admin pool (the oracle that the row exists); the reads run on a backend booted as the app role.
// Privacy: neutral fixtures only.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { countNewHotMemories, countPlannedKanbanCards, getHeartbeatKanbanSummary } from '../../db/agents.js'

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
  const now = Math.floor(Date.now() / 1000)
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-t1', 'Tenant 1', 1), ('tenant-t2', 'Tenant 2', 1) ON CONFLICT DO NOTHING")
  const card = (id: string, tenant: string, status: string, priority: string) => db.pool.query(
    'INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ($1, $2, $3, $4, $5, $5, $6)',
    [id, `title ${id}`, status, priority, now, tenant],
  )
  await card('rls-card-t1', 'tenant-t1', 'waiting', 'urgent')
  await card('rls-card-t2', 'tenant-t2', 'waiting', 'urgent')
  await card('rls-card-t1-planned', 'tenant-t1', 'planned', 'normal')
  const mem = (content: string, tenant: string, createdAt: number) => db.pool.query(
    "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, tenant_id) VALUES ('c', $1, 'semantic', $2, $2, 'agent-main', 'hot', $3)",
    [content, createdAt, tenant],
  )
  await mem('hot t1 fresh', 'tenant-t1', now - 60)
  await mem('hot t2 fresh', 'tenant-t2', now - 60)
  await mem('hot t1 old', 'tenant-t1', now - 7200)
})

beforeEach(async () => { await bootPgBackend({ url: db.appUrl }) })
afterEach(async () => { await closePgBackend() })
afterAll(async () => { if (db) await db.close() })

const asTenant = <T>(tenant: string, fn: () => Promise<T>): Promise<T> =>
  runAsRequest({ authenticated: true, role: 'agent', tenantId: tenant }, fn)
const asAdmin = <T>(fn: () => Promise<T>): Promise<T> =>
  runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, fn)

describe('the heartbeat readers on PostgreSQL, as the app role under row-level security', () => {
  it('a tenant-scoped read sees only its own tenant\'s cards', async () => {
    const s = await asTenant('tenant-t1', () => getHeartbeatKanbanSummary('tenant-t1'))
    expect(s.urgent.map((c) => c.id)).toEqual(['rls-card-t1'])
    expect(s.waiting.map((c) => c.id)).toEqual(['rls-card-t1'])
    expect(await asTenant('tenant-t1', () => countPlannedKanbanCards('tenant-t1'))).toBe(1)
  })

  it('an unscoped read inside a tenant context is still bounded by the policy (the scope and RLS agree)', async () => {
    const s = await asTenant('tenant-t1', () => getHeartbeatKanbanSummary(null))
    expect(s.urgent.map((c) => c.id)).toEqual(['rls-card-t1'])
  })

  it('an admin context with no tenant reads both tenants', async () => {
    const s = await asAdmin(() => getHeartbeatKanbanSummary(null))
    expect(s.urgent.map((c) => c.id).sort()).toEqual(['rls-card-t1', 'rls-card-t2'])
  })

  it('the hot-memory count runs on PostgreSQL and counts the tenant\'s own fresh hot memories only', async () => {
    expect(await asTenant('tenant-t1', () => countNewHotMemories('agent-main', 'tenant-t1'))).toBe(1)
    expect(await asAdmin(() => countNewHotMemories('agent-main', null))).toBe(2)
  })
})
