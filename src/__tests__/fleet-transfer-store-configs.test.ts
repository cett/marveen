// Round-trip coverage for the four new store/*.json fields in fleet export/import
// (P3): modelFallback/federation/costopsConfig use OVERWRITE semantics (same as
// the pre-existing autonomy/autoRestart/agentsDesired/norbertPersonal fields --
// fleet operational policy, consistent with the identity-takeover model).
//
// federation moved from store/federation.json to the system_config row
// 'federation_config_json' (#985 group 5/8's deferred part) -- like autonomy
// below, it now round-trips through db/federation.ts's raw get/set, not the
// file helpers the rest of this suite exercises. Still P3 whole-value
// overwrite semantics, same as before.
//
// egressAllowlist moved from a store/*.json file to the egress_allowlist DB
// table (migration 0056, #985/#984) -- like autonomy below, it is now
// round-tripped as a row array via INSERT OR IGNORE (still MERGE/union
// semantics: a security allowlist should only ever grow via import, never
// silently narrow a target's own approved domains), not through the file
// helpers the rest of this suite exercises.
//
// agentsDesired/modelFallback/terminalInputEnabled moved from
// store/agents-desired.json, store/model-fallback.json, and
// store/terminal-input.json to system_config rows (#985 group 5/8) -- like
// autonomy below, they round-trip through their own store modules'
// raw-field getters/setters now, not the file helpers. See the doc comments on
// readModelFallbackFieldsRaw()/writeModelFallbackFieldsRaw() and
// readTerminalInputEnabledRaw() in the respective store modules for why an
// unset field is left ABSENT on export (never filled with a code-level
// default) and left UNTOUCHED on import (never reset) when absent.
//
// Uses the REAL node:fs (pointed at a throwaway temp dir via PROJECT_ROOT/STORE_DIR)
// so writeFileSync/readFileSync/existsSync behave exactly as in production -- see
// fleet-transfer-schedules.test.ts for why a mocked fs is unsafe here (it would
// also break db-migrations.ts's real migration-file loading). db.js is real too
// (in-memory SQLite), but unused by this file's assertions directly.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { dbx } from '../db.js'
import { deleteSystemConfig } from '../db/system-config.js'
import { useTestDb } from './helpers/with-test-db.js'

const { TMP_ROOT, STORE_DIR, TASKS_DIR } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync, mkdirSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  const root = mkdtempSync(join(tmpdir(), 'fleet-store-configs-test-'))
  const store = join(root, 'store')
  mkdirSync(store, { recursive: true })
  return { TMP_ROOT: root, STORE_DIR: store, TASKS_DIR: join(root, 'tasks') }
})

afterAll(() => {
  const { rmSync } = require('node:fs') // eslint-disable-line @typescript-eslint/no-require-imports
  rmSync(TMP_ROOT, { recursive: true, force: true })
})

// The main agent's channel pairing is written under the home directory: keep it in the throwaway root, not the real one.
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => TMP_ROOT }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../web/agent-config.js', () => ({ AGENTS_BASE_DIR: '/mock/agents', listAgentNames: () => [] }))
vi.mock('../web/atomic-write.js', async (importOriginal) => {
  const { writeFileSync } = await import('node:fs')
  return {
    atomicWriteFileSync: (path: string, content: string) => writeFileSync(path, content, 'utf-8'),
  }
})
vi.mock('../web/scheduled-tasks-io.js', () => ({ SCHEDULED_TASKS_DIR: TASKS_DIR }))
vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: STORE_DIR }))
vi.mock('../config.js', () => ({
  PROJECT_ROOT: TMP_ROOT,
  STORE_DIR,
  MAIN_AGENT_ID: 'agent-a',
  BOT_NAME: 'TestBot',
  BRAND_NAME: 'TestBot',
  OWNER_NAME: 'test',
  CHANNEL_PROVIDER: 'telegram',
}))
vi.mock('../web/vault-bindings.js', () => ({ getBindings: () => [] }))
// The test database (useTestDb below) is real, so listVaultBindings/replaceVaultBindings
// (imported by fleet-transfer.ts straight from '../db/vault-bindings.js', not
// through the '../web/vault-bindings.js' mock above) hit the real vault_bindings
// table -- no mock needed for those two, only the unrelated web-layer getBindings().
vi.mock('../env.js', () => ({ updateEnvFile: vi.fn() }))

import { readFileSync, writeFileSync, existsSync, rmSync as rmSyncReal } from 'node:fs'
import { join } from 'node:path'
import { getFederationConfigRaw, setFederationConfigRaw } from '../db/federation.js'
import { getFederationConfig, invalidateFederationConfigCache } from '../web/federation/config.js'

function writeStoreJson(name: string, obj: unknown) {
  writeFileSync(join(STORE_DIR, name), JSON.stringify(obj, null, 2), 'utf-8')
}

function readStoreJson(name: string): any {
  return JSON.parse(readFileSync(join(STORE_DIR, name), 'utf-8'))
}

function clearStoreFile(name: string) {
  const p = join(STORE_DIR, name)
  if (existsSync(p)) rmSyncReal(p)
}

// A fresh database each test (the SQLite in-memory one, or a PostgreSQL clone): federation's system_config row starts absent.
useTestDb()

beforeEach(() => {
  vi.clearAllMocks()
  clearStoreFile('costops-config.json')
})

describe('exportFleet -- store/*.json config fields', () => {
  it('reads federation from system_config and the remaining file-backed field (costopsConfig) from disk', async () => {
    const { exportFleet } = await import('../web/fleet-transfer.js')
    await setFederationConfigRaw(JSON.stringify({ enabled: true, systemId: 'source-system' }))
    writeStoreJson('costops-config.json', { version: 1, currency: 'USD', budgets: [] })

    const result = await exportFleet()
    const fleet = JSON.parse(result.data)
    expect(fleet.dashboardSettings.federation).toEqual({ enabled: true, systemId: 'source-system' })
    expect(fleet.dashboardSettings.costopsConfig.currency).toBe('USD')
  })

  // The scheduler's own state (the in-flight mirror and the boot marker) belongs to THIS process and install: a copy
  // would make the target believe in injections it never made, or a boot it did not have. The export copies an
  // explicit list of keys; this pins that none of these is on it, wherever the value would end up in the document.
  it('does not carry the scheduler state keys (in-flight mirror, boot marker) into the export', async () => {
    const { exportFleet } = await import('../web/fleet-transfer.js')
    const { setSystemConfig } = await import('../db.js')
    await setSystemConfig('scheduled_inflight', JSON.stringify({ 'task-x@agent-x': { taskName: 'task-x', marker: 'inflight-sentinel-1' } }))
    await setSystemConfig('last_boot', JSON.stringify({ boot_id: 'boot-sentinel-2', started_at: 1, prev_shutdown: 'clean' }))
    await setSystemConfig('clean_shutdown', JSON.stringify({ boot_id: 'boot-sentinel-2', at: 2 }))
    const result = await exportFleet()
    for (const needle of ['scheduled_inflight', 'last_boot', 'clean_shutdown', 'inflight-sentinel-1', 'boot-sentinel-2']) {
      expect(result.data).not.toContain(needle)
    }
  })

  it('returns empty objects when the files do not exist', async () => {
    const { exportFleet } = await import('../web/fleet-transfer.js')
    const result = await exportFleet()
    const fleet = JSON.parse(result.data)
    expect(fleet.dashboardSettings.modelFallback).toEqual({})
    expect(fleet.dashboardSettings.federation).toEqual({})
    expect(fleet.dashboardSettings.costopsConfig).toEqual({})
  })
})

describe('importFleet apply -- overwrite fields (federation/costopsConfig)', () => {
  it('overwrites the existing target system_config row wholesale with the source value', async () => {
    const { exportFleet, importFleet } = await import('../web/fleet-transfer.js')
    await setFederationConfigRaw(JSON.stringify({ enabled: true, systemId: 'source-system' }))
    const exported = await exportFleet()

    await setFederationConfigRaw(JSON.stringify({ enabled: false, systemId: 'target-own-system' }))

    const applied = await importFleet(exported.data, { apply: true }) as any
    expect(applied.ok).toBe(true)
    expect(JSON.parse(getFederationConfigRaw()!)).toEqual({ enabled: true, systemId: 'source-system' })
  })

  it('does not touch the target row when the source value is empty', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    await setFederationConfigRaw(JSON.stringify({ enabled: true, systemId: 'target-keeps-this' }))
    const fleetJson = JSON.stringify(baseFleetWith({ federation: {} }))
    await importFleet(fleetJson, { apply: true })
    expect(JSON.parse(getFederationConfigRaw()!)).toEqual({ enabled: true, systemId: 'target-keeps-this' })
  })

  // QA (PR #528 fixup round): the write used to be unconditional -- an
  // invalid source document would overwrite the target's own working config
  // with something the fail-closed reader then disables on its very next
  // read. A "successful" import that quietly kills the target's federation.
  it('an invalid source config is not written -- the target keeps its own config, and a warning is reported', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    await setFederationConfigRaw(JSON.stringify({ enabled: true, systemId: 'target-keeps-this' }))
    const fleetJson = JSON.stringify(baseFleetWith({
      federation: { enabled: true, peers: [{ id: 'x', baseUrl: 'https://peer.example', inboundToken: 'too-short' }] },
    }))
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true) // the rest of the import still applies -- this is a warning, not a hard failure
    expect(JSON.parse(getFederationConfigRaw()!)).toEqual({ enabled: true, systemId: 'target-keeps-this' })
    expect(applied.warnings?.some((w: string) => w.includes('federáció'))).toBe(true)
  })

  it('root-is-not-an-object source config is likewise refused, not written', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    await setFederationConfigRaw(JSON.stringify({ enabled: true, systemId: 'target-keeps-this' }))
    const fleetJson = JSON.stringify(baseFleetWith({ federation: { enabled: true, peers: 'not-an-array' } }))
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(JSON.parse(getFederationConfigRaw()!)).toEqual({ enabled: true, systemId: 'target-keeps-this' })
    expect(applied.warnings?.some((w: string) => w.includes('federáció'))).toBe(true)
  })

  // Followup: the raw-row assertions above (getFederationConfigRaw) don't
  // exercise the module-level cache in web/federation/config.ts that the rest
  // of the app actually reads through (getFederationConfig()). Warm that
  // cache with the target's OWN config, apply a valid import, and confirm
  // getFederationConfig() reflects the NEW value -- this fails if the
  // invalidateFederationConfigCache() call after the write is ever removed,
  // since the cache would otherwise keep serving the pre-import value.
  it('a valid import invalidates the getFederationConfig() cache, not just the DB row', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    await setFederationConfigRaw(JSON.stringify({ enabled: false, systemId: 'target-own-system' }))
    invalidateFederationConfigCache()
    expect(getFederationConfig()).toEqual(expect.objectContaining({ enabled: false, systemId: 'target-own-system' }))

    const fleetJson = JSON.stringify(baseFleetWith({ federation: { enabled: true, systemId: 'source-new-system' } }))
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)

    expect(getFederationConfig()).toEqual(expect.objectContaining({ enabled: true, systemId: 'source-new-system' }))
  })
})

// egressAllowlist moved from a store/*.json file to the egress_allowlist DB
// table (migration 0056) -- round-tripped as a row array, like autonomy
// below, not through the file helpers the rest of this suite exercises.
// Every fresh initDatabase(':memory:') seeds the 204 domains migrations 0056
// + 0059 bake in (199 + a 7-host quarantine-seed supplement), so assertions
// build on top of that baseline rather than assuming an empty table.
describe('exportFleet/importFleet -- egressAllowlist (DB-backed)', () => {
  it('exports egress_allowlist rows as an array, including the 204 migration-seeded domains', async () => {
    const { insertEgressAllowlistEntry } = await import('../db.js')
    await insertEgressAllowlistEntry({ value: 'source.example.com', type: 'domain', tenant_id: 'default' })
    const { exportFleet } = await import('../web/fleet-transfer.js')
    const fleet = JSON.parse((await exportFleet()).data)
    expect(fleet.dashboardSettings.egressAllowlist).toHaveLength(205) // 204 seeded, plus the one inserted here
    expect(fleet.dashboardSettings.egressAllowlist).toContainEqual(
      expect.objectContaining({ value: 'source.example.com', type: 'domain', tenant_id: 'default' }),
    )
  })

  it('unions source rows into the target, keeping target-only entries and never overwriting an existing one', async () => {
    const { insertEgressAllowlistEntry, listEgressAllowlistRows } = await import('../db.js')
    await insertEgressAllowlistEntry({ value: 'source.example.com', type: 'domain', tenant_id: 'default', added_by: 'source-op' })
    await insertEgressAllowlistEntry({ value: 'shared.example.com', type: 'domain', tenant_id: 'default', added_by: 'source-op' })
    const { exportFleet } = await import('../web/fleet-transfer.js')
    const exported = await exportFleet()

    // Fresh "target": the two source rows are removed (the 204 seeded defaults stay, as a re-initialised database has them).
    await dbx.run("DELETE FROM egress_allowlist WHERE value IN ('source.example.com', 'shared.example.com')")
    await insertEgressAllowlistEntry({ value: 'target-only.example.com', type: 'domain', tenant_id: 'default', added_by: 'target-op' })
    await insertEgressAllowlistEntry({ value: 'shared.example.com', type: 'domain', tenant_id: 'default', added_by: 'target-op' })

    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(exported.data, { apply: true }) as any
    expect(applied.ok).toBe(true)

    const rows = await listEgressAllowlistRows(null)
    expect(rows.some((r) => r.value === 'source.example.com')).toBe(true)
    expect(rows.some((r) => r.value === 'target-only.example.com')).toBe(true)
    // Target's own row for a value both sides had must survive untouched --
    // INSERT OR IGNORE never fires an UPDATE.
    expect(rows.find((r) => r.value === 'shared.example.com')?.added_by).toBe('target-op')
  })

  it('import does nothing when the source has no egress rows (the 204 seeded defaults are untouched)', async () => {
    const fleetJson = JSON.stringify(baseFleetWith({ egressAllowlist: [] }))
    const { importFleet, exportFleet } = await import('../web/fleet-transfer.js')
    await importFleet(fleetJson, { apply: true })
    expect(JSON.parse((await exportFleet()).data).dashboardSettings.egressAllowlist).toHaveLength(204)
  })
})

// autonomy moved from a store/*.json file to the autonomy_categories DB
// table -- round-tripped as a row array, not read/written through the file
// helpers the rest of this suite exercises.
describe('exportFleet/importFleet -- autonomy (DB-backed)', () => {
  it('exports autonomy_categories rows as an array', async () => {
    const { upsertAutonomyCategory } = await import('../db.js')
    await upsertAutonomyCategory({ key: 'custom_category', label: 'Custom', level: 2, locked: 0, max_level: 3, timeout_minutes: null, updated_by: 'db' })
    const { exportFleet } = await import('../web/fleet-transfer.js')
    const fleet = JSON.parse((await exportFleet()).data)
    // 15 defaults (migration 0053) + the one upserted above.
    expect(fleet.dashboardSettings.autonomy).toHaveLength(16)
    expect(fleet.dashboardSettings.autonomy).toContainEqual(
      expect.objectContaining({ key: 'custom_category', label: 'Custom', level: 2, max_level: 3 }),
    )
  })

  it('exports the 15 default categories that migration 0053 seeds on a fresh DB', async () => {
    const { exportFleet } = await import('../web/fleet-transfer.js')
    const fleet = JSON.parse((await exportFleet()).data)
    expect(fleet.dashboardSettings.autonomy).toHaveLength(15)
  })

  it('import upserts each row into autonomy_categories without touching categories absent from the snapshot', async () => {
    const { upsertAutonomyCategory, getAutonomyCategory } = await import('../db.js')
    // Target-only category, not present in the imported snapshot.
    await upsertAutonomyCategory({ key: 'target_only', label: 'Target only', level: 1, locked: 0, max_level: 3, timeout_minutes: null, updated_by: 'db' })

    const fleetJson = JSON.stringify(baseFleetWith({
      autonomy: [{ key: 'deploy_retry', label: 'Deploy retry (source)', level: 3, locked: 0, max_level: 3, timeout_minutes: 15, updated_at: 1, updated_by: 'migrated_from_json' }],
    }))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true, humanSession: true }) as any
    expect(applied.ok).toBe(true)

    expect(await getAutonomyCategory('deploy_retry')).toEqual(expect.objectContaining({ label: 'Deploy retry (source)', level: 3, timeout_minutes: 15 }))
    expect(await getAutonomyCategory('target_only')).toEqual(expect.objectContaining({ label: 'Target only' }))
  })

  it('import does nothing when the source has no autonomy rows (the 15 seeded defaults are untouched)', async () => {
    const fleetJson = JSON.stringify(baseFleetWith({ autonomy: [] }))
    const { importFleet, exportFleet } = await import('../web/fleet-transfer.js')
    await importFleet(fleetJson, { apply: true })
    expect(JSON.parse((await exportFleet()).data).dashboardSettings.autonomy).toHaveLength(15)
  })
})

// agentsDesired/modelFallback/terminalInputEnabled moved from store/*.json
// files to system_config rows (#985 group 5/8) -- round-tripped through their
// own store modules' getters/setters, not the file helpers above.
describe('exportFleet/importFleet -- agentsDesired/modelFallback/terminalInputEnabled (DB-backed)', () => {
  // 'agent-a' is this suite's MAIN_AGENT_ID, and the main agent is never part of the desired set, so these use 'agent-c'.
  it('exports agentsDesired as a sorted name array', async () => {
    const { setDesiredAgents } = await import('../web/agent-desired-state.js')
    await setDesiredAgents(['agent-b', 'agent-c'])
    const { exportFleet } = await import('../web/fleet-transfer.js')
    expect(JSON.parse((await exportFleet()).data).dashboardSettings.agentsDesired).toEqual(['agent-b', 'agent-c'])
  })

  it('import replaces the target agentsDesired set wholesale', async () => {
    const { setDesiredAgents, getDesiredAgents } = await import('../web/agent-desired-state.js')
    await setDesiredAgents(['target-only'])
    const fleetJson = JSON.stringify(baseFleetWith({ agentsDesired: ['agent-c', 'agent-b'] }))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    expect([...getDesiredAgents()].sort()).toEqual(['agent-b', 'agent-c'])
  })

  it('exports only the modelFallback fields an operator actually set, no code-level defaults', async () => {
    const { setSystemConfig } = await import('../db.js')
    await setSystemConfig('model_fallback_enabled', '1')
    await setSystemConfig('model_fallback_chain', JSON.stringify(['a', 'b']))
    const { exportFleet } = await import('../web/fleet-transfer.js')
    expect(JSON.parse((await exportFleet()).data).dashboardSettings.modelFallback).toEqual({ enabled: true, chain: ['a', 'b'] })
  })

  it('import sets only the fields the source snapshot carries, leaving the rest of the target untouched', async () => {
    const { writeModelFallbackFieldsRaw, readModelFallbackFieldsRaw } = await import('../web/model-fallback-store.js')
    await writeModelFallbackFieldsRaw({ enabled: false, chain: ['target-own-chain-a', 'target-own-chain-b'], revertAfterMinutes: 5 })
    const fleetJson = JSON.stringify(baseFleetWith({ modelFallback: { enabled: true, revertAfterMinutes: 999 } }))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    // enabled/revertAfterMinutes came from the source; chain was absent from
    // the source snapshot, so the target's own chain must survive untouched.
    expect(readModelFallbackFieldsRaw()).toEqual({
      enabled: true,
      chain: ['target-own-chain-a', 'target-own-chain-b'],
      revertAfterMinutes: 999,
    })
  })

  it('omits terminalInputEnabled from the export when never explicitly set', async () => {
    const { exportFleet } = await import('../web/fleet-transfer.js')
    expect('terminalInputEnabled' in JSON.parse((await exportFleet()).data).dashboardSettings).toBe(false)
  })

  it('exports terminalInputEnabled once explicitly set, and import applies it', async () => {
    const { writeTerminalInputEnabled } = await import('../web/terminal-input-store.js')
    await writeTerminalInputEnabled(true)
    const { exportFleet } = await import('../web/fleet-transfer.js')
    expect(JSON.parse((await exportFleet()).data).dashboardSettings.terminalInputEnabled).toBe(true)

    await deleteSystemConfig('terminal_input_enabled') // fresh target, toggle defaults back to OFF
    const fleetJson = JSON.stringify(baseFleetWith({ terminalInputEnabled: true }))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    const { readTerminalInputEnabled } = await import('../web/terminal-input-store.js')
    expect(readTerminalInputEnabled()).toBe(true)
  })

  it('import leaves the target toggle untouched when the source snapshot omits it', async () => {
    const { writeTerminalInputEnabled, readTerminalInputEnabled } = await import('../web/terminal-input-store.js')
    await writeTerminalInputEnabled(true)
    const fleetJson = JSON.stringify(baseFleetWith({}))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    expect(readTerminalInputEnabled()).toBe(true)
  })
})

// costBudgets moved from the `budgets` field inside store/costops-config.json
// to the cost_budgets DB table (#985 group 6/8) -- round-tripped through
// listCostBudgets()/replaceCostBudgets(), not the file helpers above.
describe('exportFleet/importFleet -- costBudgets (DB-backed)', () => {
  it('exports cost_budgets rows as an array', async () => {
    const { replaceCostBudgets } = await import('../db/cost-budgets.js')
    await replaceCostBudgets('default', [{ id: 'global-monthly', amount: 5_000_000 }])
    const { exportFleet } = await import('../web/fleet-transfer.js')
    const fleet = JSON.parse((await exportFleet()).data)
    expect(fleet.dashboardSettings.costBudgets).toHaveLength(1)
    expect(fleet.dashboardSettings.costBudgets[0]).toMatchObject({ id: 'global-monthly', amount: 5_000_000 })
  })

  it('import replaces the target budget set wholesale', async () => {
    const { replaceCostBudgets, listCostBudgets } = await import('../db/cost-budgets.js')
    await replaceCostBudgets('default', [{ id: 'target-only', amount: 1 }])
    const fleetJson = JSON.stringify(baseFleetWith({
      costBudgets: [{ id: 'global-monthly', amount: 5_000_000 }],
    }))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    const rows = await listCostBudgets('default')
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe('global-monthly')
  })

  it('import does nothing when the source has no costBudgets array', async () => {
    const { replaceCostBudgets, listCostBudgets } = await import('../db/cost-budgets.js')
    await replaceCostBudgets('default', [{ id: 'target-only', amount: 1 }])
    const fleetJson = JSON.stringify(baseFleetWith({ costBudgets: undefined }))
    const { importFleet } = await import('../web/fleet-transfer.js')
    await importFleet(fleetJson, { apply: true })
    expect(await listCostBudgets('default')).toHaveLength(1)
  })

  // PR #524 merge-előtti javítás: an EMPTY costBudgets array must not wipe
  // the target's own budgets -- an empty array can mean "old-format export,
  // this field genuinely absent" or "source fleet has zero budgets
  // configured", neither of which justifies deleting what the target already
  // has (same Object.keys(...).length guard idiom as costopsConfig).
  it('import does NOT wipe the target budgets when the source costBudgets array is empty', async () => {
    const { replaceCostBudgets, listCostBudgets } = await import('../db/cost-budgets.js')
    await replaceCostBudgets('default', [{ id: 'target-only', amount: 1 }])
    const fleetJson = JSON.stringify(baseFleetWith({ costBudgets: [] }))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    expect(await listCostBudgets('default')).toHaveLength(1)
    expect((await listCostBudgets('default'))[0].id).toBe('target-only')
    expect(applied.warnings?.some((w: string) => w.includes('costBudgets üres volt'))).toBe(true)
  })

  // PR #524 merge-előtti javítás: a malformed entry (missing id, non-number
  // amount) must be dropped via validateConfig() before the DB write, not
  // crash the whole import against cost_budgets' NOT NULL columns -- the
  // valid entries in the same snapshot still land.
  it('import drops an invalid costBudgets entry instead of throwing, and still imports the valid ones', async () => {
    const { listCostBudgets } = await import('../db/cost-budgets.js')
    const fleetJson = JSON.stringify(baseFleetWith({
      costBudgets: [
        { amount: 100 }, // missing id
        { id: 'bad-amount', amount: 'not-a-number' }, // non-number amount
        { id: 'good', amount: 50 },
      ],
    }))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    const rows = await listCostBudgets('default')
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe('good')
    expect(applied.warnings?.some((w: string) => w.includes('costBudgets') && w.includes('érvénytelen'))).toBe(true)
  })

  // A second QA pass before merge: every entry invalid -> validatedConfig.budgets
  // is empty even though the SOURCE array was non-empty. The "don't wipe on
  // empty" guard must apply to the VALIDATED/deduped result, not the raw
  // source length -- otherwise replaceCostBudgets('default', []) still runs
  // and wipes the target.
  it('import does NOT wipe the target when every source entry is invalid', async () => {
    const { replaceCostBudgets, listCostBudgets } = await import('../db/cost-budgets.js')
    await replaceCostBudgets('default', [{ id: 'target-only', amount: 1 }])
    const fleetJson = JSON.stringify(baseFleetWith({
      costBudgets: [
        { amount: 100 }, // missing id
        { id: 'bad-amount', amount: 'not-a-number' }, // non-number amount
      ],
    }))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    const rows = await listCostBudgets('default')
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe('target-only')
    expect(applied.warnings?.some((w: string) => w.includes('egyetlen érvényes bejegyzés sem maradt'))).toBe(true)
  })

  // A second QA pass before merge: a duplicated id in the source used
  // to hit cost_budgets' PRIMARY KEY(id, tenant_id) mid-write and throw.
  // First occurrence wins, same as migrateCostBudgetsFromFile()'s
  // INSERT OR IGNORE.
  it('import de-dupes a repeated id in the source instead of throwing, first entry wins', async () => {
    const { listCostBudgets } = await import('../db/cost-budgets.js')
    const fleetJson = JSON.stringify(baseFleetWith({
      costBudgets: [
        { id: 'dup', amount: 111 },
        { id: 'dup', amount: 222 },
        { id: 'unique', amount: 50 },
      ],
    }))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    const rows = await listCostBudgets('default')
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.id === 'dup')?.amount).toBe(111)
    expect(applied.warnings?.some((w: string) => w.includes('costBudgets') && w.includes('duplikált id'))).toBe(true)
  })
})

// vaultBindings moved from the `bindings` field inside store/vault-bindings.json
// (encrypted-export VaultExport.bindings, not dashboardSettings) to the
// vault_bindings DB table (#985 group 7/8) -- round-tripped through
// listVaultBindings()/replaceVaultBindings(). Unlike costBudgets above,
// import goes through importVaultSection(), gated on `fleet.vault` being
// present (not dashboardSettings), so these fixtures add a top-level `vault`
// key instead of a dashboardSettings override.
describe('exportFleet/importFleet -- vaultBindings (DB-backed, vault section)', () => {
  it('exports vault_bindings rows as the VaultExport.bindings array (requires a real .vault-key file)', async () => {
    const { replaceVaultBindings } = await import('../db/vault-bindings.js')
    await replaceVaultBindings('default', [{ vaultSecretId: 's1', envVar: 'API_KEY', targets: [{ mcpFilePath: '/mcp.json', serverName: 'srv' }] }])
    writeFileSync(join(STORE_DIR, '.vault-key'), 'test-vault-key-material', 'utf-8')
    writeFileSync(join(STORE_DIR, 'vault.json'), JSON.stringify({ entries: [] }), 'utf-8')

    const { exportFleet, _decryptForTest } = await import('../web/fleet-transfer.js')
    const exported = await exportFleet({ vaultPassword: 'test-password-12345' })
    const wrapper = JSON.parse(exported.data)
    const fleet = JSON.parse(_decryptForTest(wrapper.blob, 'test-password-12345'))
    expect(fleet.vault.bindings).toHaveLength(1)
    expect(fleet.vault.bindings[0]).toMatchObject({ vaultSecretId: 's1', envVar: 'API_KEY' })
  })

  it('import replaces the target binding set wholesale', async () => {
    const { replaceVaultBindings, listVaultBindings } = await import('../db/vault-bindings.js')
    await replaceVaultBindings('default', [{ vaultSecretId: 'target-only', envVar: 'X', targets: [] }])
    const fleetJson = JSON.stringify(fleetWithVault([{ vaultSecretId: 's1', envVar: 'API_KEY', targets: [] }]))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    const rows = await listVaultBindings('default')
    expect(rows).toHaveLength(1)
    expect(rows[0].vaultSecretId).toBe('s1')
  })

  it('import does NOT wipe the target bindings when the source array is empty', async () => {
    const { replaceVaultBindings, listVaultBindings } = await import('../db/vault-bindings.js')
    await replaceVaultBindings('default', [{ vaultSecretId: 'target-only', envVar: 'X', targets: [] }])
    const fleetJson = JSON.stringify(fleetWithVault([]))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    expect(await listVaultBindings('default')).toHaveLength(1)
    expect((await listVaultBindings('default'))[0].vaultSecretId).toBe('target-only')
    expect(applied.warnings?.some((w: string) => w.includes('vault bindings üres volt'))).toBe(true)
  })

  it('import drops an invalid entry (missing vaultSecretId/envVar) instead of throwing, keeps the valid ones', async () => {
    const { listVaultBindings } = await import('../db/vault-bindings.js')
    const fleetJson = JSON.stringify(fleetWithVault([
      { envVar: 'NO_SECRET_ID', targets: [] },
      { vaultSecretId: 'no-env-var', targets: [] },
      { vaultSecretId: 'good', envVar: 'OK', targets: [] },
    ]))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    const rows = await listVaultBindings('default')
    expect(rows).toHaveLength(1)
    expect(rows[0].vaultSecretId).toBe('good')
    expect(applied.warnings?.some((w: string) => w.includes('vault bindings') && w.includes('érvénytelen'))).toBe(true)
  })

  it('import does NOT wipe the target when every source entry is invalid', async () => {
    const { replaceVaultBindings, listVaultBindings } = await import('../db/vault-bindings.js')
    await replaceVaultBindings('default', [{ vaultSecretId: 'target-only', envVar: 'X', targets: [] }])
    const fleetJson = JSON.stringify(fleetWithVault([
      { envVar: 'NO_SECRET_ID', targets: [] },
    ]))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    const rows = await listVaultBindings('default')
    expect(rows).toHaveLength(1)
    expect(rows[0].vaultSecretId).toBe('target-only')
    expect(applied.warnings?.some((w: string) => w.includes('egyetlen érvényes bejegyzés sem maradt'))).toBe(true)
  })

  it('import de-dupes a repeated (vaultSecretId, envVar) pair instead of throwing, first entry wins', async () => {
    const { listVaultBindings } = await import('../db/vault-bindings.js')
    const fleetJson = JSON.stringify(fleetWithVault([
      { vaultSecretId: 'dup', envVar: 'API_KEY', targets: [{ mcpFilePath: '/first', serverName: 'srv' }] },
      { vaultSecretId: 'dup', envVar: 'API_KEY', targets: [{ mcpFilePath: '/second', serverName: 'srv' }] },
      { vaultSecretId: 'unique', envVar: 'OTHER', targets: [] },
    ]))
    const { importFleet } = await import('../web/fleet-transfer.js')
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    const rows = await listVaultBindings('default')
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.vaultSecretId === 'dup')?.targets).toEqual([{ mcpFilePath: '/first', serverName: 'srv' }])
    expect(applied.warnings?.some((w: string) => w.includes('vault bindings') && w.includes('duplikált'))).toBe(true)
  })
})

function fleetWithVault(bindings: unknown[]) {
  return {
    ...baseFleetWith({}),
    vault: { vaultKey: 'test-key', entries: [], bindings },
  }
}

function baseFleetWith(dashboardSettingsOverrides: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    exportedAt: '2026-01-01T00:00:00.000Z',
    sourceHost: 'test-host',
    agents: [],
    skills: [],
    scheduledTasks: [],
    memories: [],
    dailyLogs: [],
    kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
    ideaBox: { ideas: [], comments: [], statusLog: [] },
    schedules: [],
    importSources: [],
    dashboardSettings: {
      autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {},
      modelFallback: {}, federation: {}, costopsConfig: {}, egressAllowlist: {},
      ...dashboardSettingsOverrides,
    },
  }
}
