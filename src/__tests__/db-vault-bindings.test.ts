import { describe, it, expect } from 'vitest'
import { dbx, listVaultBindings, upsertVaultBinding, deleteVaultBinding, deleteVaultBindingsForSecret, replaceVaultBindings } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// The legacy vault-bindings.json import is tested in db-vault-bindings-migration.test.ts (SQLite, goes with the migration code).
useTestDb()

describe('listVaultBindings / upsertVaultBinding / deleteVaultBinding', () => {
  it('returns an empty array when nothing was ever set', async () => {
    await upsertVaultBinding('other-tenant', { vaultSecretId: 's9', envVar: 'FOREIGN', targets: [] })
    expect(await listVaultBindings('default')).toEqual([])
    expect(await listVaultBindings('other-tenant')).toHaveLength(1)
  })

  it('upsertVaultBinding persists a binding, readable via listVaultBindings', async () => {
    await upsertVaultBinding('default', {
      vaultSecretId: 's1', envVar: 'API_KEY',
      targets: [{ mcpFilePath: '/mcp.json', serverName: 'srv' }],
    })
    const rows = await listVaultBindings('default')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({
      vaultSecretId: 's1', envVar: 'API_KEY',
      targets: [{ mcpFilePath: '/mcp.json', serverName: 'srv' }],
    })
  })

  it('upsertVaultBinding replaces the targets of an existing (vaultSecretId, envVar) pair', async () => {
    await upsertVaultBinding('default', { vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/a', serverName: 'x' }] })
    await upsertVaultBinding('default', { vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/b', serverName: 'y' }] })
    const rows = await listVaultBindings('default')
    expect(rows).toHaveLength(1)
    expect(rows[0].targets).toEqual([{ mcpFilePath: '/b', serverName: 'y' }])
  })

  it('deleteVaultBinding removes the matching row and returns true', async () => {
    await upsertVaultBinding('default', { vaultSecretId: 's1', envVar: 'API_KEY', targets: [] })
    expect(await deleteVaultBinding('default', 's1', 'API_KEY')).toBe(true)
    expect(await listVaultBindings('default')).toEqual([])
  })

  it('deleteVaultBinding returns false when nothing matched', async () => {
    await upsertVaultBinding('other-tenant', { vaultSecretId: 'nope', envVar: 'NOPE', targets: [] })
    expect(await deleteVaultBinding('default', 'nope', 'NOPE')).toBe(false)
    expect(await listVaultBindings('other-tenant')).toHaveLength(1)
  })

  it('scopes reads/writes by tenant_id', async () => {
    await upsertVaultBinding('default', { vaultSecretId: 's1', envVar: 'API_KEY', targets: [] })
    await upsertVaultBinding('other-tenant', { vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/x', serverName: 'y' }] })
    expect((await listVaultBindings('default'))[0].targets).toEqual([])
    expect((await listVaultBindings('other-tenant'))[0].targets).toEqual([{ mcpFilePath: '/x', serverName: 'y' }])
  })
})

describe('deleteVaultBindingsForSecret', () => {
  it('deletes every binding for the secret and returns the deleted rows (with their targets)', async () => {
    await upsertVaultBinding('default', { vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/a', serverName: 'x' }] })
    await upsertVaultBinding('default', { vaultSecretId: 's1', envVar: 'OTHER', targets: [] })
    await upsertVaultBinding('default', { vaultSecretId: 's2', envVar: 'UNRELATED', targets: [] })

    const deleted = await deleteVaultBindingsForSecret('default', 's1')

    expect(deleted).toHaveLength(2)
    expect(deleted.find(b => b.envVar === 'API_KEY')?.targets).toEqual([{ mcpFilePath: '/a', serverName: 'x' }])
    const remaining = await listVaultBindings('default')
    expect(remaining).toHaveLength(1)
    expect(remaining[0].vaultSecretId).toBe('s2')
  })

  it('returns an empty array when the secret has no bindings', async () => {
    await upsertVaultBinding('other-tenant', { vaultSecretId: 'nope', envVar: 'NOPE', targets: [] })
    expect(await deleteVaultBindingsForSecret('default', 'nope')).toEqual([])
    expect(await listVaultBindings('other-tenant')).toHaveLength(1)
  })

  // The tenant filter is part of the DELETE: another tenant's binding of the same vault secret id is not this tenant's to delete.
  // Without `AND tenant_id = ?` both rows go, and the other tenant loses its binding and the RETURNING list shows two rows.
  it('deletes only the calling tenant\'s bindings: the same secret id bound by another tenant survives', async () => {
    await upsertVaultBinding('default', { vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/a', serverName: 'x' }] })
    await upsertVaultBinding('other-tenant', { vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/o', serverName: 'y' }] })

    const deleted = await deleteVaultBindingsForSecret('default', 's1')

    expect(deleted).toHaveLength(1)
    expect(deleted[0].targets).toEqual([{ mcpFilePath: '/a', serverName: 'x' }])
    expect(await listVaultBindings('default')).toEqual([])
    expect(await listVaultBindings('other-tenant')).toEqual([
      { vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/o', serverName: 'y' }] },
    ])
  })
})

describe('replaceVaultBindings', () => {
  it('is a whole-value replace: a binding dropped from the new set disappears, not just left un-upserted', async () => {
    await replaceVaultBindings('default', [
      { vaultSecretId: 's1', envVar: 'API_KEY', targets: [] },
      { vaultSecretId: 's2', envVar: 'OTHER', targets: [] },
    ])
    await replaceVaultBindings('default', [{ vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/new', serverName: 'srv' }] }])
    const rows = await listVaultBindings('default')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ vaultSecretId: 's1', targets: [{ mcpFilePath: '/new', serverName: 'srv' }] })
  })

  it('scopes replace by tenant_id, leaving other tenants untouched', async () => {
    await replaceVaultBindings('default', [{ vaultSecretId: 's1', envVar: 'API_KEY', targets: [] }])
    await replaceVaultBindings('other-tenant', [{ vaultSecretId: 's-other', envVar: 'X', targets: [] }])
    await replaceVaultBindings('default', [])
    expect(await listVaultBindings('default')).toEqual([])
    expect(await listVaultBindings('other-tenant')).toHaveLength(1)
  })
})

// SECURITY (plan #984, group 7): the table holds binding metadata only --
// never an actual secret value. A row's only string-shaped fields are
// vault_secret_id (a reference/id, not the secret itself), env_var, and the
// targets JSON (file paths + server names). This test pins that schema
// shape so a future column addition can't silently reintroduce a
// value-holding field without failing here.
describe('vault_bindings table holds no secret-value column', () => {
  it('every column is metadata-shaped (id/ref/env-var/targets/tenant/timestamps), never a "value"/"secret" column', async () => {
    const columns = (await dbx.all<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'vault_bindings'",
    )).map(c => c.column_name)
    expect(columns.sort()).toEqual(
      ['vault_secret_id', 'env_var', 'targets', 'tenant_id', 'created_at', 'updated_at'].sort(),
    )
    expect(columns.some(c => /value|secret_value|^password$|^token$/i.test(c) && c !== 'vault_secret_id')).toBe(false)
  })
})
