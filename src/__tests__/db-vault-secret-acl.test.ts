import { describe, it, expect } from 'vitest'
import { dbx, replaceSecretAcl, listSecretAcl, listAllSecretAcls, deleteSecretAcl } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

describe('migration 0090: vault_secret_acl', () => {
  it('creates the table with the (secret, tenant, grantee) primary key and no value column', async () => {
    const cols = await dbx.all<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'vault_secret_acl'",
    )
    expect(cols.map(c => c.column_name).sort()).toEqual(['created_at', 'grantee', 'tenant_id', 'vault_secret_id'])
    const pk = await dbx.all<{ attname: string }>(
      `SELECT a.attname FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = 'vault_secret_acl'::regclass AND i.indisprimary
        ORDER BY array_position(i.indkey, a.attnum)`,
    )
    expect(pk.map(c => c.attname)).toEqual(['vault_secret_id', 'tenant_id', 'grantee'])
  })

  it('is not seeded: a fresh database has no row, so every secret is open', async () => {
    const r = await dbx.get<{ n: number }>('SELECT COUNT(*) AS n FROM vault_secret_acl')
    expect(Number(r?.n)).toBe(0)
  })

  it('rejects a duplicate (secret, tenant, grantee) at the database level', async () => {
    await dbx.run("INSERT INTO vault_secret_acl (vault_secret_id, tenant_id, grantee) VALUES ('s1', 'default', 'scope:user')")
    await expect(
      dbx.run("INSERT INTO vault_secret_acl (vault_secret_id, tenant_id, grantee) VALUES ('s1', 'default', 'scope:user')"),
    ).rejects.toThrow(/unique|duplicate|primary/i)
  })
})

describe('listSecretAcl / replaceSecretAcl / deleteSecretAcl', () => {
  it('lists an empty array for a secret nobody listed (open)', async () => {
    await replaceSecretAcl('tenant-x', 'nope', ['agent:agent-z'])
    expect(await listSecretAcl('default', 'nope')).toEqual([])
    expect(await listSecretAcl('tenant-x', 'nope')).toEqual(['agent:agent-z'])
  })

  it('replaces the whole set: the previous grantees are gone, the new ones are sorted', async () => {
    await replaceSecretAcl('default', 's1', ['agent:agent-b', 'agent:agent-a'])
    expect(await listSecretAcl('default', 's1')).toEqual(['agent:agent-a', 'agent:agent-b'])
    await replaceSecretAcl('default', 's1', ['scope:project'])
    expect(await listSecretAcl('default', 's1')).toEqual(['scope:project'])
  })

  it('a repeated grantee in the input collapses to one row (no PK error)', async () => {
    await replaceSecretAcl('default', 's1', ['agent:agent-a', 'agent:agent-a', 'agent:agent-a'])
    expect(await listSecretAcl('default', 's1')).toEqual(['agent:agent-a'])
  })

  it('an empty array opens the secret again', async () => {
    await replaceSecretAcl('default', 's1', ['agent:agent-a'])
    await replaceSecretAcl('default', 's1', [])
    expect(await listSecretAcl('default', 's1')).toEqual([])
  })

  it('does not touch the list of another secret', async () => {
    await replaceSecretAcl('default', 's1', ['agent:agent-a'])
    await replaceSecretAcl('default', 's2', ['agent:agent-b'])
    await replaceSecretAcl('default', 's1', [])
    expect(await listSecretAcl('default', 's2')).toEqual(['agent:agent-b'])
  })

  it('isolates tenants: the same secret id has one list per tenant', async () => {
    await replaceSecretAcl('default', 's1', ['agent:agent-a'])
    await replaceSecretAcl('tenant-x', 's1', ['agent:agent-b'])
    expect(await listSecretAcl('default', 's1')).toEqual(['agent:agent-a'])
    expect(await listSecretAcl('tenant-x', 's1')).toEqual(['agent:agent-b'])
    await replaceSecretAcl('tenant-x', 's1', [])
    expect(await listSecretAcl('default', 's1')).toEqual(['agent:agent-a'])
  })

  it('deleteSecretAcl drops the list of that secret and tenant only', async () => {
    await replaceSecretAcl('default', 's1', ['agent:agent-a'])
    await replaceSecretAcl('default', 's2', ['agent:agent-a'])
    await replaceSecretAcl('tenant-x', 's1', ['agent:agent-a'])
    await deleteSecretAcl('default', 's1')
    expect(await listSecretAcl('default', 's1')).toEqual([])
    expect(await listSecretAcl('default', 's2')).toEqual(['agent:agent-a'])
    expect(await listSecretAcl('tenant-x', 's1')).toEqual(['agent:agent-a'])
  })

  it('deleteSecretAcl on a secret without a list is a no-op, not an error', async () => {
    await replaceSecretAcl('tenant-x', 'nope', ['agent:agent-z'])
    await expect(deleteSecretAcl('default', 'nope')).resolves.toBeUndefined()
    expect(await listSecretAcl('tenant-x', 'nope')).toEqual(['agent:agent-z'])
  })

  // The transaction proof: an insert that fails half way (a NOT NULL violation on the
  // second grantee) must roll the DELETE back. Without the transaction the old set is
  // already gone when the error surfaces, and the secret silently turns "open".
  it('a failure in the middle of a replace leaves the previous set untouched (one transaction)', async () => {
    await replaceSecretAcl('default', 's1', ['agent:agent-a', 'agent:agent-b'])
    await expect(
      replaceSecretAcl('default', 's1', ['agent:agent-c', null as unknown as string]),
    ).rejects.toThrow()
    expect(await listSecretAcl('default', 's1')).toEqual(['agent:agent-a', 'agent:agent-b'])
  })
})

describe('listAllSecretAcls', () => {
  it('groups the grantees by secret, only for the asked tenant, and omits open secrets', async () => {
    await replaceSecretAcl('default', 's2', ['scope:user', 'agent:agent-a'])
    await replaceSecretAcl('default', 's1', ['agent:agent-b'])
    await replaceSecretAcl('tenant-x', 's3', ['agent:agent-a'])
    expect(await listAllSecretAcls('default')).toEqual({
      s1: ['agent:agent-b'],
      s2: ['agent:agent-a', 'scope:user'],
    })
  })

  it('is an empty object when nothing is listed', async () => {
    await replaceSecretAcl('tenant-x', 's3', ['agent:agent-a'])
    expect(await listAllSecretAcls('default')).toEqual({})
  })
})
