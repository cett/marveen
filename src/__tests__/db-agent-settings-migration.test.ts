// importAgentSettingsFromFile: the one-time file import of agent_settings and its boot-sync twin (db/index.ts's
// migrator). SQLite only: the function is the SQLite side of the boot chain and stays on SQLite until the boot chain is
// ported (K5a). Same per-test STORE_DIR isolation as db-cost-budgets.test.ts, since that function reads the JSON side-cars
// from STORE_DIR. Moved out of db-agent-settings.test.ts (which is PostgreSQL only now), cells unchanged.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { rmSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let dbMod: typeof import('../db.js')
let storeDir: string

beforeEach(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'db-agent-settings-migration-test-'))
  process.env['MARVEEN_STORE_DIR'] = storeDir
  vi.resetModules()
  dbMod = await import('../db.js')
  dbMod.initDatabase(':memory:')
})

afterEach(() => {
  delete process.env['MARVEEN_STORE_DIR']
  rmSync(storeDir, { recursive: true, force: true })
})

describe('importAgentSettingsFromFile (boot-sync twin)', () => {
  it('returns 0 for an empty entries object', () => {
    expect(dbMod.importAgentSettingsFromFile('auto_restart', {}, () => 'default')).toBe(0)
  })

  it('imports every entry, stamping the resolved tenant', () => {
    const migrated = dbMod.importAgentSettingsFromFile(
      'auto_restart',
      { 'agent-a': { enabled: true }, 'agent-b': { enabled: false } },
      (id) => (id === 'agent-a' ? 'eszter' : 'default'),
    )
    expect(migrated).toBe(2)
    // the real boot order (db/index.ts) loads the cache AFTER the migrators run; calling the
    // migrator directly, bypassing that orchestration, needs the same explicit reload.
    dbMod.reloadAgentSettingsCache()
    expect(dbMod.getAgentSetting('agent-a', 'auto_restart')?.tenant_id).toBe('eszter')
    expect(dbMod.getAgentSetting('agent-b', 'auto_restart')?.tenant_id).toBe('default')
  })

  it('is idempotent: a second run does not overwrite an operator-set row', async () => {
    dbMod.importAgentSettingsFromFile('auto_restart', { 'agent-a': { enabled: true } }, () => 'default')
    dbMod.reloadAgentSettingsCache()
    await dbMod.setAgentSetting('agent-a', 'auto_restart', { enabled: false })
    const secondRun = dbMod.importAgentSettingsFromFile('auto_restart', { 'agent-a': { enabled: true } }, () => 'default')
    expect(secondRun).toBe(0)
    expect(dbMod.getAgentSetting('agent-a', 'auto_restart')?.setting_value).toBe(JSON.stringify({ enabled: false }))
  })

  it('skips a null/undefined entry, keeps the rest', () => {
    expect(dbMod.importAgentSettingsFromFile('auto_restart', { 'agent-a': null, 'agent-b': { enabled: true } }, () => 'default')).toBe(1)
  })
})
