// The heartbeat readers on PostgreSQL take the tenant scope: a tenant id narrows the kanban and planned counts and the lists to
// that tenant's cards; null reads every tenant, as before. The scoped SQL is the same statement on both backends.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgDbx } from '../../db/pg/index.js'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { countPlannedKanbanCards, getHeartbeatKanbanSummary } from '../../db/agents.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(createPgDbx(db.pool), 'pg')
  const now = Math.floor(Date.now() / 1000)
  const card = (id: string, tenant: string, status: string, priority: string) => db.pool.query(
    'INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ($1, $2, $3, $4, $5, $5, $6)',
    [id, `title ${id}`, status, priority, now, tenant],
  )
  await card('pg-card-acme', 'acme', 'waiting', 'urgent')
  await card('pg-card-default', 'default', 'waiting', 'urgent')
  await card('pg-card-default-planned', 'default', 'planned', 'normal')
})

afterAll(async () => {
  setBackend(null)
  if (db) await db.close()
})

describe('the heartbeat readers on PostgreSQL honour the tenant scope', () => {
  it('a tenant id narrows the lists and the planned count to that tenant', async () => {
    const acme = await getHeartbeatKanbanSummary('acme')
    expect(acme.urgent.map((c) => c.id)).toEqual(['pg-card-acme'])
    expect(acme.waiting.map((c) => c.id)).toEqual(['pg-card-acme'])
    expect(await countPlannedKanbanCards('acme')).toBe(0)
  })

  it('null reads every tenant', async () => {
    const all = await getHeartbeatKanbanSummary(null)
    expect(all.urgent.map((c) => c.id).sort()).toEqual(['pg-card-acme', 'pg-card-default'].sort())
    expect(await countPlannedKanbanCards(null)).toBe(1)
  })
})
