import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// The one-time import of the legacy vault-bindings.json file into the table. It is a SQLite-era step: on PostgreSQL
// migrateVaultBindingsFromFile is skipped (skipOnPg, src/db/vault-bindings.ts) and the data moves with the SQLite to
// PostgreSQL transfer, so these cells stay on SQLite and go away with the migration code (K5a).
//
// Per-test STORE_DIR isolation (same pattern as db-vault-secret-acl.test.ts): each test gets its own module instance,
// since STORE_DIR is a module-level const in config.ts resolved once, at import time.
let dbMod: typeof import('../db.js')
let storeDir: string

beforeEach(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'db-vault-bindings-migration-test-'))
  process.env['MARVEEN_STORE_DIR'] = storeDir
  vi.resetModules()
  dbMod = await import('../db.js')
  dbMod.initDatabase(':memory:')
})

afterEach(() => {
  delete process.env['MARVEEN_STORE_DIR']
  rmSync(storeDir, { recursive: true, force: true })
})

function bindingsPath(): string {
  return join(storeDir, 'vault-bindings.json')
}

describe('migrateVaultBindingsFromFile', () => {
  it('returns 0 and writes nothing when the file does not exist', async () => {
    expect(dbMod.migrateVaultBindingsFromFile()).toBe(0)
    expect(await dbMod.listVaultBindings('default')).toEqual([])
  })

  it('backfills every binding from an existing file into tenant=default', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(bindingsPath(), JSON.stringify({
      bindings: [
        { vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/mcp.json', serverName: 'srv' }] },
        { vaultSecretId: 's2', envVar: 'OTHER', targets: [] },
      ],
    }))

    const migrated = dbMod.migrateVaultBindingsFromFile()

    expect(migrated).toBe(2)
    const rows = await dbMod.listVaultBindings('default')
    expect(rows).toHaveLength(2)
    expect(rows.find(r => r.vaultSecretId === 's1')?.targets).toEqual([{ mcpFilePath: '/mcp.json', serverName: 'srv' }])
  })

  it('is idempotent: a second run does not overwrite an operator-set row', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(bindingsPath(), JSON.stringify({
      bindings: [{ vaultSecretId: 's1', envVar: 'API_KEY', targets: [] }],
    }))
    dbMod.migrateVaultBindingsFromFile()

    await dbMod.upsertVaultBinding('default', { vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/operator-added', serverName: 'srv' }] })
    const secondRun = dbMod.migrateVaultBindingsFromFile()

    expect(secondRun).toBe(0)
    expect((await dbMod.listVaultBindings('default'))[0].targets).toEqual([{ mcpFilePath: '/operator-added', serverName: 'srv' }])
  })

  it('skips a corrupt JSON file without throwing', () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(bindingsPath(), 'not valid json')
    expect(() => dbMod.migrateVaultBindingsFromFile()).not.toThrow()
    expect(dbMod.migrateVaultBindingsFromFile()).toBe(0)
  })

  it('skips a binding entry with a missing vaultSecretId or envVar, keeps the rest', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(bindingsPath(), JSON.stringify({
      bindings: [
        { envVar: 'NO_SECRET_ID', targets: [] },
        { vaultSecretId: 'no-env-var', targets: [] },
        { vaultSecretId: 's-ok', envVar: 'OK', targets: [] },
      ],
    }))
    expect(dbMod.migrateVaultBindingsFromFile()).toBe(1)
    expect(await dbMod.listVaultBindings('default')).toHaveLength(1)
  })

  it('returns 0 when the file has no bindings array', () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(bindingsPath(), JSON.stringify({}))
    expect(dbMod.migrateVaultBindingsFromFile()).toBe(0)
  })

  it('defaults a missing/non-array targets field to an empty array instead of throwing', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(bindingsPath(), JSON.stringify({
      bindings: [{ vaultSecretId: 's1', envVar: 'API_KEY' }],
    }))
    expect(dbMod.migrateVaultBindingsFromFile()).toBe(1)
    expect((await dbMod.listVaultBindings('default'))[0].targets).toEqual([])
  })
})
