// The read of the per-tenant count on PostgreSQL (src/db/tenant-counts.ts readTenantCounts): one GROUP BY tenant_id per table, so
// two tenants with their own rows are counted separately, and a tenant with no rows in a table counts zero there. Runs as the
// application role on the isolated cluster (the same harness as the other PG cells).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { readTenantCounts } from '../../db/tenant-counts.js'

let db: PgTestDb
beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})
afterAll(async () => { setBackend(null); await db.close() })

beforeEach(async () => {
  await db.pool.query("DELETE FROM memories WHERE content LIKE 'tc-%'")
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tc-a', 'Count A', 1), ('tc-b', 'Count B', 1) ON CONFLICT DO NOTHING")
})

async function addMemories(tenant: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await db.pool.query(
      "INSERT INTO memories (tenant_id, chat_id, content, sector, created_at, accessed_at) VALUES ($1, 'tc-chat', $2, 'semantic', 1, 1)",
      [tenant, `tc-${tenant}-${i}`],
    )
  }
}

describe('the per-tenant count reads every tenant, one GROUP BY per table, on PostgreSQL', () => {
  it('two tenants with their own memories are counted separately; a tenant with none in a table counts zero there', async () => {
    await addMemories('tc-a', 3)
    await addMemories('tc-b', 1)
    const { tenants, counts } = await readTenantCounts()
    expect(tenants).toEqual(expect.arrayContaining(['tc-a', 'tc-b']))
    expect(counts.memories['tc-a']).toBe(3)
    expect(counts.memories['tc-b']).toBe(1)
    expect(counts.artifacts['tc-a'] ?? 0).toBe(0)
  })
})
