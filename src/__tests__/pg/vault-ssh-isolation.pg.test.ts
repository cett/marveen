// The SSH vault tables (migrations 0001, 0035, 0036 on the SQLite side; 0001 and 0009 here): a tenant sees its own keys and
// servers through the app role and nothing of another tenant, a row cannot be written under another tenant, and a server
// can only point at a key that exists. The structure (columns, the foreign key, the tenant_id columns, the policies) is in
// the schema snapshot; this file is the behaviour. `npm run test:pg`. Fixtures are neutral: tenant-a, tenant-b, key-a, srv-a.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type pg from 'pg'
import type { DbContext } from '../../db/context.js'
import { PG_SET_CONTEXT_SQL, pgContextValues } from '../../db/pg/dbx.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
  // the admin pool is the oracle and bypasses row-level security: one key and one server per tenant
  await db.pool.query(`INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, created_at, tenant_id)
    VALUES ('key-a', 'a', 'u', 'vk-a', 'pk', 'fp-a', 1, 'tenant-a'), ('key-b', 'b', 'u', 'vk-b', 'pk', 'fp-b', 1, 'tenant-b')`)
  await db.pool.query(`INSERT INTO vault_ssh_servers (id, name, host, username, ssh_key_id, created_at, updated_at, tenant_id)
    VALUES ('srv-a', 'a', 'h', 'u', 'key-a', 1, 1, 'tenant-a'), ('srv-b', 'b', 'h', 'u', 'key-b', 1, 1, 'tenant-b')`)
}, 60000)

afterAll(async () => {
  if (db) await db.close()
})

/** Runs `fn` on a connection of `pool` inside one transaction with the context set the way the facade sets it; always rolled back. */
async function inContext<T>(pool: pg.Pool, ctx: DbContext | undefined, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    if (ctx) await c.query({ text: PG_SET_CONTEXT_SQL, values: pgContextValues(ctx) })
    return await fn(c)
  } finally {
    await c.query('ROLLBACK').catch(() => undefined)
    c.release()
  }
}
const asApp = <T>(ctx: DbContext | undefined, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => inContext(db.appPool, ctx, fn)
const TENANT_A: DbContext = { role: 'tenant', tenantId: 'tenant-a' }
const TENANT_B: DbContext = { role: 'tenant', tenantId: 'tenant-b' }

async function ids(c: pg.PoolClient, table: 'vault_ssh_keys' | 'vault_ssh_servers'): Promise<string[]> {
  const r = await c.query<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`)
  return r.rows.map((x) => x.id)
}

describe('the SSH vault is isolated per tenant through the app role', () => {
  it('the oracle sees both tenants (the rows exist, so the isolation cells below are not vacuous)', async () => {
    const keys = await db.pool.query('SELECT id FROM vault_ssh_keys ORDER BY id')
    const servers = await db.pool.query('SELECT id FROM vault_ssh_servers ORDER BY id')
    expect(keys.rows.map((x) => x.id)).toEqual(['key-a', 'key-b'])
    expect(servers.rows.map((x) => x.id)).toEqual(['srv-a', 'srv-b'])
  })

  it('tenant-a sees its own key and server and not the other tenant', async () => {
    await asApp(TENANT_A, async (c) => {
      expect(await ids(c, 'vault_ssh_keys')).toEqual(['key-a'])
      expect(await ids(c, 'vault_ssh_servers')).toEqual(['srv-a'])
    })
  })

  it('tenant-b sees its own key and server and not the other tenant', async () => {
    await asApp(TENANT_B, async (c) => {
      expect(await ids(c, 'vault_ssh_keys')).toEqual(['key-b'])
      expect(await ids(c, 'vault_ssh_servers')).toEqual(['srv-b'])
    })
  })

  it('without a context nothing is visible', async () => {
    await asApp(undefined, async (c) => {
      expect(await ids(c, 'vault_ssh_keys')).toEqual([])
      expect(await ids(c, 'vault_ssh_servers')).toEqual([])
    })
  })

  it('a key cannot be written under another tenant (42501), and an own one can', async () => {
    await expect(asApp(TENANT_A, (c) => c.query(
      "INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, created_at, tenant_id) VALUES ('key-x', 'x', 'u', 'vk', 'pk', 'fp', 1, 'tenant-b')",
    ))).rejects.toMatchObject({ code: '42501' })
    await expect(asApp(TENANT_A, (c) => c.query(
      "INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, created_at, tenant_id) VALUES ('key-y', 'y', 'u', 'vk', 'pk', 'fp', 1, 'tenant-a')",
    ))).resolves.toBeDefined()
  })

  it('a server cannot be moved to another tenant by an UPDATE of tenant_id (42501)', async () => {
    await expect(asApp(TENANT_A, (c) => c.query("UPDATE vault_ssh_servers SET tenant_id = 'tenant-b' WHERE id = 'srv-a'")))
      .rejects.toMatchObject({ code: '42501' })
  })

  it('a server points only at a key that exists: a missing key is refused (23503)', async () => {
    await expect(asApp(TENANT_A, (c) => c.query(
      "INSERT INTO vault_ssh_servers (id, name, host, username, ssh_key_id, created_at, updated_at, tenant_id) VALUES ('srv-z', 'z', 'h', 'u', 'no-such-key', 1, 1, 'tenant-a')",
    ))).rejects.toMatchObject({ code: '23503' })
  })
})
