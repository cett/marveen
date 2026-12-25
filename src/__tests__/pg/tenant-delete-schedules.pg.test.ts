// deleteTenant on PostgreSQL and the schedules: the schedules of the deleted tenant go and are named in the result; the fleet
// schedules (the `default` tenant, which cannot be deleted) and another tenant's schedules stay. schedules.tenant_id is NOT NULL
// (0001_baseline.sql), so the fleet is not a NULL row here: it is the default tenant's rows.
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { deleteTenant } from '../../db/observability.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

vi.mock('../../web/vault.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../web/vault.js')>()),
  purgeSecretsForTenant: vi.fn().mockResolvedValue(0),
}))

const made: PgTestDb[] = []
afterEach(async () => { await closePgBackend() })
afterAll(async () => { for (const d of made) await d.close() })

async function bootedDb(): Promise<PgTestDb> {
  const db = await createPgTestDb()
  made.push(db)
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default', 'Default', 1), ('tenant-x', 'Tenant X', 1), ('tenant-y', 'Tenant Y', 1) ON CONFLICT DO NOTHING")
  await db.pool.query(
    `INSERT INTO schedules (id, prompt, schedule, agent, tenant_id) VALUES
       ('x-daily', 'p', '0 9 * * *', 'agent-x', 'tenant-x'),
       ('fleet-daily', 'p', '0 9 * * *', 'agent-a', 'default'),
       ('y-daily', 'p', '0 9 * * *', 'agent-y', 'tenant-y')`,
  )
  await bootPgBackend({ url: db.appUrl })
  return db
}

describe('deleteTenant on PostgreSQL: the schedules', () => {
  it('deletes the schedules of the tenant and names them in the result; the fleet (default) and another tenant keep theirs', async () => {
    const db = await bootedDb()
    const result = await runAs.admin('tenant-delete-schedules', () => deleteTenant('tenant-x'))
    expect(result.scheduleNames).toEqual(['x-daily'])
    const left = (await db.pool.query('SELECT id FROM schedules ORDER BY id')).rows.map((r) => r.id)
    expect(left).toEqual(['fleet-daily', 'y-daily'])
  })
})
