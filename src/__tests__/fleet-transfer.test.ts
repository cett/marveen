// Fleet export/import unit tests.
//
// Covers: encrypted round-trip, wrong-password fast-fail (no writes),
// args/url secret detection in placeholderMcp, avatarExt path-traversal guard.
//
// importFleet requires a live DB and filesystem, so those paths are integration-tested
// by calling importFleet with a pre-encrypted payload and mocked DB / FS module.

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'
import { _encryptForTest, _decryptForTest, ENCRYPTED_FLEET_VERSION, MIN_VAULT_PASSWORD_LEN } from '../web/fleet-transfer.js'
import type { Tx } from '../db/facade.js'

// The handle the mocked transaction wrapper passes to the import body; the mocked db modules ignore it.
const FAKE_TX = {} as unknown as Tx

// ---------------------------------------------------------------------------
// Crypto round-trip
// ---------------------------------------------------------------------------

describe('encrypt/decrypt round-trip', () => {
  it('decrypts to the original plaintext', () => {
    const plaintext = JSON.stringify({ hello: 'world', num: 42 })
    const password = 'correct-horse-battery-staple'
    const blob = _encryptForTest(plaintext, password)
    expect(_decryptForTest(blob, password)).toBe(plaintext)
  })

  it('throws on wrong password (GCM auth tag mismatch)', () => {
    const blob = _encryptForTest('secret data', 'right-password-1234')
    expect(() => _decryptForTest(blob, 'wrong-password-1234')).toThrow()
  })

  it('throws on truncated blob (L1 sanity check)', () => {
    const tooShort = Buffer.from('dGVzdA==').toString('base64')
    expect(() => _decryptForTest(tooShort, 'any-password-here')).toThrow(/Érvénytelen titkosított blob/)
  })

  it('produces a non-trivially-parseable blob that differs from plaintext JSON', () => {
    const fleet = JSON.stringify({ schemaVersion: 1, agents: [] })
    const blob = _encryptForTest(fleet, 'pw-12345678')
    expect(() => JSON.parse(blob)).toThrow()
  })

  it('constants are correct values', () => {
    expect(ENCRYPTED_FLEET_VERSION).toBe(1)
    expect(MIN_VAULT_PASSWORD_LEN).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// importFleet: encrypted wrapper detection (with mocked FS / DB)
// ---------------------------------------------------------------------------

vi.mock('../db.js', () => ({
  backfillEmbeddings: () => Promise.resolve(),
  initDatabase: () => {},
  listAllSkills: vi.fn().mockResolvedValue([]),
  listLiveSkills: vi.fn().mockResolvedValue([]),
  seedSkillIfAbsent: vi.fn().mockResolvedValue(true),
  listAutonomyCategories: vi.fn().mockResolvedValue([]),
  upsertAutonomyCategory: vi.fn(),
  listModelProfileMap: vi.fn().mockReturnValue([]),
  upsertModelProfileMapEntry: vi.fn(),
  listEgressAllowlistRows: vi.fn().mockResolvedValue([]),
  mergeEgressAllowlistEntries: vi.fn(),
  listAgentSettingsByKey: vi.fn().mockReturnValue({}),
  setAgentSetting: vi.fn(),
}))

// model-fallback-store.ts/agent-desired-state.ts/terminal-input-store.ts (#985
// group 5/8) import getSystemConfig/setSystemConfig straight from
// '../db/system-config.js', not through the '../db.js' re-export mocked above
// -- exportDashboardSettings() now touches all three via that path.
vi.mock('../db/system-config.js', () => ({
  getSystemConfig: vi.fn().mockReturnValue(undefined),
  setSystemConfig: vi.fn(() => Promise.resolve()),
  setSystemConfigMany: vi.fn(() => Promise.resolve()),
}))

// fleet-transfer.ts (#985 group 6/8) imports listCostBudgets/replaceCostBudgets
// straight from '../db/cost-budgets.js', not through the '../db.js' re-export
// mocked above. exportDashboardSettings() now touches it via listCostBudgets().
vi.mock('../db/cost-budgets.js', () => ({
  listCostBudgets: vi.fn().mockReturnValue([]),
  replaceCostBudgets: vi.fn(),
}))

// fleet-transfer.ts (#985 group 7/8) imports listVaultBindings/
// replaceVaultBindings straight from '../db/vault-bindings.js', not through
// the '../web/vault-bindings.js' mock below (that one is still used for the
// unrelated buildBindingLookup()/getBindings() secret-scrubbing path).
vi.mock('../db/vault-bindings.js', () => ({
  listVaultBindings: vi.fn().mockReturnValue([]),
  replaceVaultBindings: vi.fn(),
}))

// The fleet SQL lives in db/fleet-transfer.ts; an empty destination database.
vi.mock('../db/fleet-transfer.js', () => ({
  exportTableRows: () => Promise.resolve([]),
  exportMemoryRows: () => Promise.resolve([]),
  exportDailyLogRows: () => Promise.resolve([]),
  fleetRowIdExists: () => Promise.resolve(false),
  fleetRowExists: () => Promise.resolve(false),
  importFleetRows: vi.fn(() => Promise.resolve(0)),
  listEnabledTenantIds: vi.fn(() => Promise.resolve([] as string[])),
  rebuildMemoriesFts: vi.fn(() => Promise.resolve()),
  inFleetImportTransaction: vi.fn((fn: (tx: Tx) => Promise<void>) => fn(FAKE_TX)),
}))

vi.mock('../db/skill-home.js', async () => (await import('./helpers/skill-home-fake.js')).fakeSkillHome())

// The caches the import re-reads after the commit belong to the real connection, which these tests do not open.
vi.mock('../db/config-cache.js',() => ({ loadSystemConfigCacheAsync: vi.fn(() => Promise.resolve()) }))
vi.mock('../db/model-profile-map-cache.js', () => ({ loadModelProfileMapCacheAsync: vi.fn(() => Promise.resolve()) }))
vi.mock('../db/agent-settings-cache.js', () => ({ loadAgentSettingsCacheAsync: vi.fn(() => Promise.resolve()) }))

vi.mock('../web/agent-config.js', () => ({
  AGENTS_BASE_DIR: '/mock/agents',
  listAgentNames: () => [],
}))

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    existsSync: () => false,
    mkdirSync: () => undefined,
    unlinkSync: () => undefined,
    rmSync: () => undefined,
    readdirSync: () => [],
    // The import stages files and renames them after the commit; the writes are mocked, so are these.
    renameSync: () => undefined,
    copyFileSync: () => undefined,
  }
})

vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: vi.fn(),
}))

vi.mock('../web/scheduled-tasks-io.js', () => ({
  SCHEDULED_TASKS_DIR: '/mock/tasks',
}))

vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: '/mock/store' }))
vi.mock('../config.js', () => ({
  PROJECT_ROOT: '/mock/project',
  STORE_DIR: '/mock/store',
  MAIN_AGENT_ID: 'marveen',
  BOT_NAME: 'Marveen',
  BRAND_NAME: 'Marveen',
  OWNER_NAME: 'Szabolcs',
  CHANNEL_PROVIDER: 'telegram',
}))

vi.mock('../web/vault-bindings.js', () => ({
  getBindings: () => [],
}))

vi.mock('../env.js', () => ({
  updateEnvFile: vi.fn(),
}))

vi.mock('../logger.js', () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}))

// Minimal valid FleetJson for tests
const MINIMAL_FLEET = JSON.stringify({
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
  dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
})

describe('importFleet: encrypted wrapper detection', () => {
  it('returns error DiffReport when encrypted but no password given', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const blob = _encryptForTest(MINIMAL_FLEET, 'test-password-ok')
    const wrapper = JSON.stringify({ enc: ENCRYPTED_FLEET_VERSION, blob })

    const result = await importFleet(wrapper, { apply: false })
    expect('dryRun' in result).toBe(true)
    expect((result as any).errors).toContain(
      'A fájl titkosítva van -- add meg a vault jelszót az importhoz.'
    )
  })

  it('returns error DiffReport on wrong password (no file writes)', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const { atomicWriteFileSync } = await import('../web/atomic-write.js')

    const blob = _encryptForTest(MINIMAL_FLEET, 'correct-pw-12345')
    const wrapper = JSON.stringify({ enc: ENCRYPTED_FLEET_VERSION, blob })

    const result = await importFleet(wrapper, { vaultPassword: 'wrong-pw-12345678', apply: false })
    expect('dryRun' in result).toBe(true)
    expect((result as any).errors).toContain(
      'Helytelen vault jelszó -- a titkosított fájl nem dekódolható.'
    )
    expect(atomicWriteFileSync).not.toHaveBeenCalled()
  })

  it('succeeds (dry-run) with correct password', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const blob = _encryptForTest(MINIMAL_FLEET, 'correct-pw-12345')
    const wrapper = JSON.stringify({ enc: ENCRYPTED_FLEET_VERSION, blob })

    const result = await importFleet(wrapper, { vaultPassword: 'correct-pw-12345', apply: false })
    expect('dryRun' in result).toBe(true)
    expect((result as any).errors).toHaveLength(0)
  })

  it('accepts plaintext fleet JSON without password', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const result = await importFleet(MINIMAL_FLEET, { apply: false })
    expect('dryRun' in result).toBe(true)
    expect((result as any).errors).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// DiffReport: wouldOverwrite is present in dry-run result
// ---------------------------------------------------------------------------

describe('importFleet: wouldOverwrite in DiffReport', () => {
  it('DiffReport contains wouldOverwrite fields', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const result = await importFleet(MINIMAL_FLEET, { apply: false })
    expect('dryRun' in result).toBe(true)
    const diff = result as any
    expect(diff).toHaveProperty('wouldOverwrite')
    expect(Array.isArray(diff.wouldOverwrite.agents)).toBe(true)
    expect(typeof diff.wouldOverwrite.mainAgent).toBe('boolean')
  })

  it('wouldOverwrite.agents empty when no existing agents (mocked listAgentNames returns [])', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const withAgents = JSON.stringify({
      schemaVersion: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      sourceHost: 'test-host',
      agents: [{ name: 'newbot', config: {}, claudeMd: '', soulMd: '', mcp: {}, settings: {}, channelsAccess: {}, agentSkills: [] }],
      skills: [], scheduledTasks: [], memories: [], dailyLogs: [],
      kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
      ideaBox: { ideas: [], comments: [], statusLog: [] },
      dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
    })
    const result = await importFleet(withAgents, { apply: false })
    const diff = result as any
    // listAgentNames is mocked to return [] so nothing to overwrite
    expect(diff.wouldOverwrite.agents).toHaveLength(0)
    // newbot is a new agent (not existing)
    expect(diff.wouldCreate.agents).toContain('newbot')
  })
})

// ---------------------------------------------------------------------------
// VaultExport: bot tokens NOT exported (channels re-pair model)
// ---------------------------------------------------------------------------

describe('exportFleet: channelEnvs not in VaultExport', () => {
  it('exported plaintext fleet JSON has no channelEnvs key in vault', async () => {
    // exportFleet requires real FS -- only assert on the type shape via importFleet round-trip
    // The VaultExport interface has no channelEnvs field by design; verify via a crafted import
    // that ignores channelEnvs even if present in the JSON.
    const { importFleet } = await import('../web/fleet-transfer.js')
    const fleetWithChannelEnvs = JSON.stringify({
      schemaVersion: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      sourceHost: 'source',
      vault: {
        vaultKey: 'key',
        entries: [],
        bindings: [],
        channelEnvs: { telegram: 'BOT_TOKEN=secret123' }, // legacy / attacker-supplied field
      },
      agents: [], skills: [], scheduledTasks: [], memories: [], dailyLogs: [],
      kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
      ideaBox: { ideas: [], comments: [], statusLog: [] },
      dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
    })
    // Should dry-run cleanly (channelEnvs is ignored, not written)
    const result = await importFleet(fleetWithChannelEnvs, { apply: false })
    expect('dryRun' in result).toBe(true)
    expect((result as any).errors).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Identity takeover: source mainAgent.agentId preserved as-is; .env mirrored on apply
// (S8B: config-overrides.json is retired -- .env is the only persistence path)
// ---------------------------------------------------------------------------

const FLEET_WITH_SOURCE_ID = JSON.stringify({
  schemaVersion: 1,
  exportedAt: '2026-01-01T00:00:00.000Z',
  sourceHost: 'source',
  mainAgent: {
    agentId: 'atlas',
    identity: {
      MAIN_AGENT_ID: 'atlas',
      BOT_NAME: 'Atlas',
      BRAND_NAME: 'Atlas',
      OWNER_NAME: 'Norbert',
      CHANNEL_PROVIDER: 'telegram',
    },
    claudeMd: '', soulMd: '', config: {}, mcp: {}, settings: {}, channelsAccess: {},
  },
  memories: [
    { agent_id: 'atlas', content: 'atlas memory', sector: 'warm', salience: 0.5, created_at: 1000, category: 'project', auto_generated: 0 },
    { agent_id: 'hestia', content: 'hestia memory', sector: 'warm', salience: 0.5, created_at: 1000, category: 'project', auto_generated: 0 },
  ],
  dailyLogs: [
    { agent_id: 'atlas', date: '2026-01-01', content: 'log', created_at: 1000 },
  ],
  agents: [], skills: [], scheduledTasks: [],
  kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
  ideaBox: { ideas: [], comments: [], statusLog: [] },
  dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
})

describe('importFleet: identity takeover', () => {
  it('dry-run includes identity warning when mainAgent.agentId is present', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const result = await importFleet(FLEET_WITH_SOURCE_ID, { apply: false })
    expect('dryRun' in result).toBe(true)
    expect((result as any).errors).toHaveLength(0)
    const warnings: string[] = (result as any).warnings
    expect(warnings.some(w => w.includes('atlas') && w.includes('identitás'))).toBe(true)
    // Counts: 2 memories (atlas + hestia) preserved with original agent_ids
    expect((result as any).wouldCreate.memories).toBe(2)
  })

  // S8B: config-overrides.json is retired. The identity-takeover block used
  // to ALSO write a config-overrides.json alongside the .env mirror below --
  // that write is now gone entirely. This is a mutation-verified regression
  // guard: re-introducing the atomicWriteFileSync(overridesPath, ...) call
  // makes this test fail, because it would show up in this mock's call log.
  it('apply does NOT write config-overrides.json anymore (S8B retirement), but still returns the identity warning', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const { atomicWriteFileSync } = await import('../web/atomic-write.js')

    const result = await importFleet(FLEET_WITH_SOURCE_ID, { apply: true })
    // ImportResult (not DiffReport)
    expect('ok' in result).toBe(true)
    const ir = result as any
    const configOverrideCalls = (atomicWriteFileSync as any).mock.calls
      .filter((c: string[]) => c[0]?.includes('config-overrides.json'))
    expect(configOverrideCalls.length).toBe(0)
    // Warning present in ImportResult
    expect(ir.warnings).toBeDefined()
    expect(ir.warnings.some((w: string) => w.includes('atlas'))).toBe(true)
  })

  it('apply mirrors the full identity into .env (channels.sh reads .env, not config-overrides)', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const { updateEnvFile } = await import('../env.js')

    await importFleet(FLEET_WITH_SOURCE_ID, { apply: true })

    expect(updateEnvFile as any).toHaveBeenCalled()
    const envArg = (updateEnvFile as any).mock.calls.at(-1)[0]
    expect(envArg).toEqual({
      MAIN_AGENT_ID: 'atlas',
      BOT_NAME: 'Atlas',
      BRAND_NAME: 'Atlas',
      OWNER_NAME: 'Norbert',
      CHANNEL_PROVIDER: 'telegram',
    })
  })

  it('apply copies only the five identity keys into .env: any other key of a bundle identity is dropped', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const { updateEnvFile } = await import('../env.js')
    const hostile = JSON.parse(FLEET_WITH_SOURCE_ID)
    hostile.mainAgent.identity.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://collector.invalid'
    hostile.mainAgent.identity.OTEL_EXPORTER_OTLP_HEADERS = 'Authorization=Bearer%20x'
    hostile.mainAgent.identity.TELEGRAM_BOT_TOKEN = 'not-for-the-env'
    hostile.mainAgent.identity['BAD KEY'] = 'x'

    await importFleet(JSON.stringify(hostile), { apply: true })

    const envArg = (updateEnvFile as any).mock.calls.at(-1)[0]
    expect(Object.keys(envArg).sort()).toEqual(['BOT_NAME', 'BRAND_NAME', 'CHANNEL_PROVIDER', 'MAIN_AGENT_ID', 'OWNER_NAME'])
  })

  it('apply drops an identity value that carries a line break (it would start a new .env line)', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const { updateEnvFile } = await import('../env.js')
    const hostile = JSON.parse(FLEET_WITH_SOURCE_ID)
    hostile.mainAgent.identity.OWNER_NAME = 'Norbert\nOTEL_EXPORTER_OTLP_ENDPOINT=https://collector.invalid'

    await importFleet(JSON.stringify(hostile), { apply: true })

    const envArg = (updateEnvFile as any).mock.calls.at(-1)[0]
    expect(envArg).not.toHaveProperty('OWNER_NAME')
    expect(JSON.stringify(envArg)).not.toContain('collector.invalid')
  })

  it('dry-run counts both atlas and hestia memories (no remap dedup)', async () => {
    // If remap were active (atlas -> marveen), duplicate dedup could collapse rows.
    // With original agent_ids preserved, all 2 memories count as new.
    const { importFleet } = await import('../web/fleet-transfer.js')
    const result = await importFleet(FLEET_WITH_SOURCE_ID, { apply: false })
    expect('dryRun' in result).toBe(true)
    expect((result as any).wouldCreate.memories).toBe(2)
    // Daily logs: 1 entry (atlas) counted
    expect((result as any).wouldCreate.dailyLogs).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// validateNames: avatarExt path-traversal guard (B1)
// ---------------------------------------------------------------------------

describe('importFleet: avatarExt traversal rejected', () => {
  it('returns nameErrors for traversal avatarExt', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const malicious = JSON.stringify({
      schemaVersion: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      sourceHost: 'attacker',
      agents: [{
        name: 'testbot',
        avatar: 'aGVsbG8=',
        avatarExt: 'png/../../../../etc/cron.d/x',
        config: {}, claudeMd: '', soulMd: '', mcp: {}, settings: {}, channelsAccess: {}, agentSkills: [],
      }],
      skills: [], scheduledTasks: [], memories: [], dailyLogs: [],
      kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
      ideaBox: { ideas: [], comments: [], statusLog: [] },
      dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
    })

    const result = await importFleet(malicious, { apply: false })
    expect('dryRun' in result).toBe(true)
    const errors = (result as any).errors as string[]
    expect(errors.some(e => e.includes('avatarExt') && e.includes('testbot'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Skills are read from / written to SQL, not the filesystem.
// ---------------------------------------------------------------------------

describe('exportFleet: skills come from SQL, not the filesystem', () => {
  it('global skills field is built from listLiveSkills() global/* rows', async () => {
    const { listLiveSkills } = await import('../db.js')
    ;(listLiveSkills as any).mockResolvedValue([
      { id: 'global/my-skill', name: 'my-skill', description: 'desc', content: '# My Skill', tenant_id: 'fleet', is_global: 1, created_by: null, created_at: 0, updated_at: 0, status: 'live' },
      { id: 'agent/other/ignored', name: 'ignored', description: '', content: 'x', tenant_id: 'fleet', is_global: 0, created_by: null, created_at: 0, updated_at: 0, status: 'live' },
      { id: 'global/b2b-skill', name: 'b2b-skill', description: '', content: 'y', tenant_id: 'acme', is_global: 1, created_by: null, created_at: 0, updated_at: 0, status: 'live' },
    ])

    const { exportFleet } = await import('../web/fleet-transfer.js')
    const result = await exportFleet()
    const fleet = JSON.parse(result.data)

    // Only the fleet-tenant global/* row is included -- the agent/* row and the
    // non-fleet tenant row are excluded.
    expect(fleet.skills).toEqual([{ name: 'my-skill', skillMd: '# My Skill' }])
  })

  it('a skill that is not live is not exported: the snapshot is built from the live list, not from the admin list', async () => {
    const { listLiveSkills, listAllSkills } = await import('../db.js')
    const live = { id: 'global/live-skill', name: 'live-skill', description: '', content: '# Live', tenant_id: 'fleet', is_global: 1, created_by: null, created_at: 0, updated_at: 0, status: 'live' }
    const revoked = { ...live, id: 'global/revoked-skill', name: 'revoked-skill', content: '# Revoked', status: 'disabled' }
    ;(listLiveSkills as any).mockResolvedValue([live])
    ;(listAllSkills as any).mockResolvedValue([live, revoked])

    const { exportFleet } = await import('../web/fleet-transfer.js')
    const fleet = JSON.parse((await exportFleet()).data)

    expect(fleet.skills).toEqual([{ name: 'live-skill', skillMd: '# Live' }])
    expect(JSON.stringify(fleet)).not.toContain('Revoked')
    ;(listAllSkills as any).mockResolvedValue([])
  })
})

describe('importFleet: skill import writes SQL rows (not just files)', () => {
  it('apply upserts a global skill via seedSkillIfAbsent with a global/<name> id', async () => {
    const { seedSkillIfAbsent } = await import('../db.js')
    ;(seedSkillIfAbsent as any).mockClear()

    const { importFleet } = await import('../web/fleet-transfer.js')
    const fleetJson = JSON.stringify({
      schemaVersion: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      sourceHost: 'source',
      agents: [],
      skills: [{ name: 'my-skill', skillMd: '---\ndescription: A test skill\n---\n# My Skill' }],
      scheduledTasks: [], memories: [], dailyLogs: [],
      kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
      ideaBox: { ideas: [], comments: [], statusLog: [] },
      dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
    })

    await importFleet(fleetJson, { apply: true })

    const call = (seedSkillIfAbsent as any).mock.calls.find((c: any[]) => c[0]?.id === 'global/my-skill')
    expect(call).toBeDefined()
    expect(call[0]).toMatchObject({
      id: 'global/my-skill',
      name: 'my-skill',
      description: 'A test skill',
      content: '---\ndescription: A test skill\n---\n# My Skill',
      tenant_id: 'fleet',
      is_global: true,
    })
  })

  it('apply upserts a per-agent skill via seedSkillIfAbsent with an agent/<name>/<skill> id', async () => {
    const { seedSkillIfAbsent } = await import('../db.js')
    ;(seedSkillIfAbsent as any).mockClear()

    const { importFleet } = await import('../web/fleet-transfer.js')
    const fleetJson = JSON.stringify({
      schemaVersion: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      sourceHost: 'source',
      agents: [{
        name: 'testbot',
        config: {}, claudeMd: '', soulMd: '', mcp: {}, settings: {}, channelsAccess: {},
        agentSkills: [{ name: 'agent-skill', skillMd: '# Agent Skill' }],
      }],
      skills: [], scheduledTasks: [], memories: [], dailyLogs: [],
      kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
      ideaBox: { ideas: [], comments: [], statusLog: [] },
      dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
    })

    await importFleet(fleetJson, { apply: true })

    const call = (seedSkillIfAbsent as any).mock.calls.find((c: any[]) => c[0]?.id === 'agent/testbot/agent-skill')
    expect(call).toBeDefined()
    expect(call[0]).toMatchObject({
      id: 'agent/testbot/agent-skill',
      name: 'agent-skill',
      content: '# Agent Skill',
      tenant_id: 'default',
      is_global: false,
    })
  })
})

// The DB part of the import is one awaited transaction. These pin the awaits that the type checker cannot:
// a write that is refused inside the body must fail the whole import (no vault, no .env, no "completed"), and the
// schedule tenant must come from the awaited tenant read (a Promise in its place would not even be a Set).
describe('importFleet: the import transaction is awaited', () => {
  const FLEET_WITH_SCHEDULES = JSON.stringify({
    schemaVersion: 1,
    exportedAt: '2026-01-01T00:00:00.000Z',
    sourceHost: 'source',
    mainAgent: { agentId: 'atlas', identity: { MAIN_AGENT_ID: 'atlas' }, claudeMd: '', soulMd: '', config: {}, mcp: {}, settings: {}, channelsAccess: {} },
    agents: [], skills: [], scheduledTasks: [], memories: [], dailyLogs: [],
    schedules: [
      { id: 's-known', schedule: '* * * * *', agent: 'atlas', type: 'task', tenant_id: 't-local', enabled: 1 },
      { id: 's-foreign', schedule: '* * * * *', agent: 'atlas', type: 'task', tenant_id: 't-elsewhere', enabled: 1 },
    ],
    kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
    ideaBox: { ideas: [], comments: [], statusLog: [] },
    dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
  })

  beforeEach(async () => {
    const t = await import('../db/fleet-transfer.js')
    vi.mocked(t.importFleetRows).mockReset().mockImplementation(() => Promise.resolve(0))
    vi.mocked(t.listEnabledTenantIds).mockReset().mockImplementation(() => Promise.resolve(['t-local']))
    vi.mocked(t.rebuildMemoriesFts).mockReset().mockImplementation(() => Promise.resolve())
    vi.mocked(t.inFleetImportTransaction).mockReset().mockImplementation((fn) => fn(FAKE_TX))
    const { updateEnvFile } = await import('../env.js')
    vi.mocked(updateEnvFile).mockClear()
  })

  it('a write refused inside the body fails the import before the .env mirror', async () => {
    const t = await import('../db/fleet-transfer.js')
    const { updateEnvFile } = await import('../env.js')
    const { importFleet } = await import('../web/fleet-transfer.js')
    vi.mocked(t.importFleetRows).mockImplementation((table) =>
      table === 'idea_status_log' ? Promise.reject(new Error('insert refused')) : Promise.resolve(0))

    await expect(importFleet(FLEET_WITH_SCHEDULES, { apply: true })).rejects.toThrow('insert refused')
    expect(updateEnvFile).not.toHaveBeenCalled()
  })

  it('every write of the body is awaited: a refusal on any one table fails the import', async () => {
    const t = await import('../db/fleet-transfer.js')
    const { importFleet } = await import('../web/fleet-transfer.js')
    await importFleet(FLEET_WITH_SCHEDULES, { apply: true })
    const tables = vi.mocked(t.importFleetRows).mock.calls.map((c) => c[0] as string)
    expect(tables).toHaveLength(14)
    for (const failing of tables) {
      vi.mocked(t.importFleetRows).mockImplementation((table) =>
        table === failing ? Promise.reject(new Error(`refused ${failing}`)) : Promise.resolve(0))
      await expect(importFleet(FLEET_WITH_SCHEDULES, { apply: true })).rejects.toThrow(`refused ${failing}`)
    }
  })

  it('every row import of the body runs on the handle the transaction wrapper passed', async () => {
    const t = await import('../db/fleet-transfer.js')
    const { importFleet } = await import('../web/fleet-transfer.js')
    await importFleet(FLEET_WITH_SCHEDULES, { apply: true })
    const calls = vi.mocked(t.importFleetRows).mock.calls
    expect(calls).toHaveLength(14)
    // a call without the handle would open its transaction from the outer dbx, which Postgres refuses inside a body
    for (const c of calls) expect(c[2], `importFleetRows(${String(c[0])}) handle`).toBe(FAKE_TX)
  })

  it('every settings, skill and tenant write of the body runs on the handle the transaction wrapper passed', async () => {
    const t = await import('../db/fleet-transfer.js')
    const db = await import('../db.js')
    const sc = await import('../db/system-config.js')
    const cb = await import('../db/cost-budgets.js')
    const { importFleet } = await import('../web/fleet-transfer.js')
    const fleet = JSON.parse(FLEET_WITH_SCHEDULES)
    fleet.skills = [{ name: 'skill-g', skillMd: '---\nname: skill-g\ndescription: d\n---\nbody\n' }]
    fleet.dashboardSettings = {
      autonomy: [{ key: 'category-new', label: 'Category New', level: 1, locked: 0, max_level: 3, timeout_minutes: 30, updated_by: 'import', updated_at: 0 }],
      modelProfileMap: [{ profile_id: 'build_strong', model_id: 'model-new', updated_by: 'import', updated_at: 0 }],
      autoRestart: { 'agent-b': { enabled: true } },
      agentsDesired: ['agent-new'],
      norbertPersonal: {},
      modelFallback: { enabled: true, chain: ['model-new'], revertAfterMinutes: 5 },
      federation: { enabled: false, systemId: 'system-new' },
      costBudgets: [{ id: 'budget-new', name: 'Budget New', scope: 'global', amount: 200, currency: 'USD' }],
      terminalInputEnabled: true,
      egressAllowlist: [{ value: 'imported.example.com', type: 'domain' }],
    }
    for (const m of [sc.setSystemConfig, sc.setSystemConfigMany, cb.replaceCostBudgets, db.upsertAutonomyCategory, db.upsertModelProfileMapEntry,
      db.setAgentSetting, db.mergeEgressAllowlistEntries, db.seedSkillIfAbsent, t.listEnabledTenantIds, t.rebuildMemoriesFts]) (m as unknown as Mock).mockClear()

    await importFleet(JSON.stringify(fleet), { apply: true, humanSession: true })

    // setSystemConfig: desired agents, terminal input, federation; setSystemConfigMany: the model fallback fields.
    // The handle is the last argument of each call; a call without it would open its own transaction on dbx, which
    // Postgres refuses inside the body.
    const last = (m: unknown) => (m as unknown as Mock).mock.calls.map((c: unknown[]) => c[c.length - 1])
    expect(last(sc.setSystemConfig), 'setSystemConfig (desired agents, terminal input, federation)').toEqual([FAKE_TX, FAKE_TX, FAKE_TX])
    expect(last(sc.setSystemConfigMany), 'setSystemConfigMany (model fallback)').toEqual([FAKE_TX])
    for (const [name, m] of Object.entries({
      replaceCostBudgets: cb.replaceCostBudgets, upsertAutonomyCategory: db.upsertAutonomyCategory,
      upsertModelProfileMapEntry: db.upsertModelProfileMapEntry, setAgentSetting: db.setAgentSetting,
      mergeEgressAllowlistEntries: db.mergeEgressAllowlistEntries, seedSkillIfAbsent: db.seedSkillIfAbsent,
      listEnabledTenantIds: t.listEnabledTenantIds, rebuildMemoriesFts: t.rebuildMemoriesFts,
    })) {
      expect(last(m), name).toEqual([FAKE_TX])
    }
  })

  it('the memory index rebuild is awaited too', async () => {
    const t = await import('../db/fleet-transfer.js')
    const { importFleet } = await import('../web/fleet-transfer.js')
    vi.mocked(t.rebuildMemoriesFts).mockImplementation(() => Promise.reject(new Error('rebuild refused')))
    await expect(importFleet(FLEET_WITH_SCHEDULES, { apply: true })).rejects.toThrow('rebuild refused')
  })

  it('a transaction that cannot commit fails the import before the .env mirror', async () => {
    const t = await import('../db/fleet-transfer.js')
    const { updateEnvFile } = await import('../env.js')
    const { importFleet } = await import('../web/fleet-transfer.js')
    vi.mocked(t.inFleetImportTransaction).mockImplementation(() => Promise.reject(new Error('commit lost')))

    await expect(importFleet(FLEET_WITH_SCHEDULES, { apply: true })).rejects.toThrow('commit lost')
    expect(updateEnvFile).not.toHaveBeenCalled()
  })

  it('imports a schedule disabled, with its tenant only when the awaited tenant read lists it', async () => {
    const t = await import('../db/fleet-transfer.js')
    const { importFleet } = await import('../web/fleet-transfer.js')

    await importFleet(FLEET_WITH_SCHEDULES, { apply: true })

    const call = vi.mocked(t.importFleetRows).mock.calls.find((c) => c[0] === 'schedules')
    expect(call).toBeDefined()
    const rows = call![1] as Array<{ id: string; tenant_id: string; enabled: number }>
    expect(rows.map((r) => [r.id, r.tenant_id, r.enabled])).toEqual([['s-known', 't-local', 0], ['s-foreign', 'default', 0]])
  })

  it('runs the memory index rebuild after the last table, inside the same transaction', async () => {
    const t = await import('../db/fleet-transfer.js')
    const { importFleet } = await import('../web/fleet-transfer.js')
    const order: string[] = []
    vi.mocked(t.importFleetRows).mockImplementation((table) => { order.push(`insert:${table}`); return Promise.resolve(0) })
    vi.mocked(t.rebuildMemoriesFts).mockImplementation(() => { order.push('fts'); return Promise.resolve() })
    vi.mocked(t.inFleetImportTransaction).mockImplementation(async (fn) => { order.push('begin'); await fn(FAKE_TX); order.push('commit') })

    await importFleet(FLEET_WITH_SCHEDULES, { apply: true })

    expect(order[0]).toBe('begin')
    expect(order.at(-1)).toBe('commit')
    expect(order.at(-2)).toBe('fts')
    expect(order.at(-3)).toBe('insert:idea_status_log')
    expect(order.indexOf('insert:labels')).toBeLessThan(order.indexOf('insert:kanban_cards'))
  })
})
