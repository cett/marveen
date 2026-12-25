// End-to-end round-trip (ST5): seeds ALL P1-P4 sections together on a "source"
// fleet (DB schedules, import_sources, the four store/*.json config fields,
// vault_ssh_keys/servers + the underlying vault secret), exports encrypted,
// resets to a fresh "target" DB + filesystem, imports with apply, and verifies
// every section landed correctly in one combined run -- not just per-table in
// isolation (that's what the four fleet-transfer-*.test.ts files above already
// cover in depth).
//
// PostgreSQL module run: the test database is one clone per test (useTestDb), so the "fresh target" is made by removing
// exactly the rows the source seed wrote (the same rows, through the same facade). The baseline egress domains stay, as
// the migrations seed them. The filesystem side (vault.json, costops-config.json) is reset as before.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { dbx, insertEgressAllowlistEntry, listEgressAllowlistRows, setSystemConfig } from '../db.js'
import { deleteFederationConfigRaw, getFederationConfigRaw, setFederationConfigRaw } from '../db/federation.js'
import { deleteSystemConfig } from '../db/system-config.js'
import { useTestDb } from './helpers/with-test-db.js'

const { TMP_ROOT, STORE_DIR, TASKS_DIR } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync, mkdirSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  const root = mkdtempSync(join(tmpdir(), 'fleet-e2e-migration-test-'))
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
vi.mock('../web/atomic-write.js', async () => {
  const { writeFileSync } = await import('node:fs')
  return { atomicWriteFileSync: (path: string, content: string) => writeFileSync(path, content, 'utf-8') }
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
vi.mock('../env.js', () => ({ updateEnvFile: vi.fn() }))

import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

useTestDb()

const SOURCE_EGRESS = ['source.example.com', 'shared.example.com']
const MODEL_FALLBACK_KEYS = ['model_fallback_enabled', 'model_fallback_chain', 'model_fallback_revert_after_minutes']

async function seedSourceFleet() {
  const now = Math.floor(Date.now() / 1000)

  await dbx.run(
    `INSERT INTO schedules (id, prompt, description, schedule, agent, type, enabled, tenant_id, created_at, updated_at)
     VALUES ('morning-chain', 'p', 'd', '0 7 * * *', 'agent-a', 'task', 1, 'default', ?, ?)`,
    now, now,
  )

  await dbx.run(
    `INSERT INTO import_sources (id, type, path, label, interval_hours, enabled, last_run_at, created_at, updated_at, tenant_id)
     VALUES ('local-docs', 'local', '/home/user/docs', 'Docs', 4, 1, ?, ?, ?, 'default')`,
    now, now, now,
  )

  await dbx.run(
    `INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, key_type, created_at, tenant_id)
     VALUES ('abc123', 'Deploy key', 'deploy', 'ssh-key-abc123', 'ssh-ed25519 AAAA test', 'SHA256:test', 'ed25519', ?, 'default')`,
    now,
  )
  await dbx.run(
    `INSERT INTO vault_ssh_servers (id, name, host, port, username, ssh_key_id, description, tenant_id, created_at, updated_at)
     VALUES ('srv-1', 'Prod server', 'prod.example.com', 22, 'deploy', 'abc123', NULL, 'default', ?, ?)`,
    now, now,
  )

  writeFileSync(join(STORE_DIR, '.vault-key'), 'fake-vault-master-key-material', 'utf-8')
  writeFileSync(join(STORE_DIR, 'vault.json'), JSON.stringify({
    entries: [{ id: 'ssh-key-abc123', label: 'SSH private key: test', encrypted: 'FAKE-CIPHERTEXT', tenant_id: 'default', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
  }), 'utf-8')

  // model-fallback is DB-backed now (system_config, #985 group 5/8), not a file.
  await setSystemConfig('model_fallback_enabled', '1')
  await setSystemConfig('model_fallback_chain', JSON.stringify(['source-chain', 'source-chain-2']))
  await setSystemConfig('model_fallback_revert_after_minutes', '60')
  await setFederationConfigRaw(JSON.stringify({ enabled: true, systemId: 'source-system' }))
  writeFileSync(join(STORE_DIR, 'costops-config.json'), JSON.stringify({ version: 1, currency: 'USD', budgets: [] }), 'utf-8')
  // egress_allowlist is DB-backed (migration 0056) -- every fresh database above already
  // carries the 199 baseline domains; these two are this test's own additions on top of that baseline.
  await insertEgressAllowlistEntry({ value: 'source.example.com', type: 'domain' })
  await insertEgressAllowlistEntry({ value: 'shared.example.com', type: 'domain' })
}

// The "fresh target": every row the source seed wrote is removed through the facade (so the synchronous caches follow),
// the filesystem side is reset, and the target's own egress domains are added back.
async function resetToFreshTarget(preserveEgressDomains: string[] | null) {
  await dbx.run('DELETE FROM schedules WHERE id = ?', 'morning-chain')
  await dbx.run('DELETE FROM import_sources WHERE id = ?', 'local-docs')
  await dbx.run('DELETE FROM vault_ssh_servers WHERE id = ?', 'srv-1')
  await dbx.run('DELETE FROM vault_ssh_keys WHERE id = ?', 'abc123')
  for (const key of MODEL_FALLBACK_KEYS) await deleteSystemConfig(key)
  await deleteFederationConfigRaw()
  await dbx.run(`DELETE FROM egress_allowlist WHERE type = 'domain' AND value IN (${SOURCE_EGRESS.map(() => '?').join(', ')})`, ...SOURCE_EGRESS)
  writeFileSync(join(STORE_DIR, 'vault.json'), JSON.stringify({ entries: [] }), 'utf-8')
  writeFileSync(join(STORE_DIR, '.vault-key'), '', 'utf-8')
  writeFileSync(join(STORE_DIR, 'costops-config.json'), '{}', 'utf-8')
  for (const domain of preserveEgressDomains ?? []) {
    await insertEgressAllowlistEntry({ value: domain, type: 'domain' })
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('end-to-end: export a fully-populated source fleet, apply onto a fresh target', () => {
  it('recreates every P1-P4 section correctly in a single combined run', async () => {
    const { exportFleet, importFleet } = await import('../web/fleet-transfer.js')
    await seedSourceFleet()

    const exported = await exportFleet({ vaultPassword: 'correct-horse-battery-staple' })

    // Fresh target: empty DB, and a target that already has its OWN egress domain
    // (to prove the merge, not overwrite, semantics survive a full combined run).
    await resetToFreshTarget(['target-only.example.com', 'shared.example.com'])

    const dry = await importFleet(exported.data, { apply: false, vaultPassword: 'correct-horse-battery-staple' }) as any
    expect(dry.errors).toEqual([])
    expect(dry.wouldCreate.schedules).toBe(1)
    expect(dry.wouldCreate.importSources).toBe(1)
    expect(dry.wouldCreate.vaultSshKeys).toBe(1)
    expect(dry.wouldCreate.vaultSshServers).toBe(1)

    const applied = await importFleet(exported.data, { apply: true, vaultPassword: 'correct-horse-battery-staple' }) as any
    expect(applied.ok).toBe(true)
    expect(applied.imported.schedules).toBe(1)
    expect(applied.imported.importSources).toBe(1)
    expect(applied.imported.vaultSshKeys).toBe(1)
    expect(applied.imported.vaultSshServers).toBe(1)

    // P1: schedule landed, force-disabled
    const schedule = await dbx.get('SELECT * FROM schedules WHERE id = ?', 'morning-chain') as any
    expect(schedule.enabled).toBe(0)

    // P2: import source landed, force-disabled, last_run_at cleared
    const source = await dbx.get('SELECT * FROM import_sources WHERE id = ?', 'local-docs') as any
    expect(source.enabled).toBe(0)
    expect(source.last_run_at).toBeNull()

    // P4: SSH key metadata + server landed, and the actual secret was re-materialized
    const key = await dbx.get('SELECT * FROM vault_ssh_keys WHERE id = ?', 'abc123') as any
    expect(key.public_key).toContain('ssh-ed25519')
    const server = await dbx.get('SELECT * FROM vault_ssh_servers WHERE id = ?', 'srv-1') as any
    expect(server.ssh_key_id).toBe('abc123')
    const targetVault = JSON.parse(readFileSync(join(STORE_DIR, 'vault.json'), 'utf-8'))
    expect(targetVault.entries.some((e: any) => e.id === 'ssh-key-abc123' && e.encrypted === 'FAKE-CIPHERTEXT')).toBe(true)

    // P3: overwrite fields replaced wholesale
    const { readModelFallbackFieldsRaw } = await import('../web/model-fallback-store.js')
    expect(readModelFallbackFieldsRaw()).toEqual({ enabled: true, chain: ['source-chain', 'source-chain-2'], revertAfterMinutes: 60 })
    expect(JSON.parse(getFederationConfigRaw()!).systemId).toBe('source-system')
    expect(JSON.parse(readFileSync(join(STORE_DIR, 'costops-config.json'), 'utf-8')).currency).toBe('USD')

    // P3: egress_allowlist MERGED (DB, migration 0056), not overwritten -- the
    // target's own domain survives alongside the 199 migration-seeded baseline
    // and the source's own domain.
    const mergedDomains = (await listEgressAllowlistRows(null)).filter((r) => r.type === 'domain').map((r) => r.value)
    expect(mergedDomains).toEqual(expect.arrayContaining(['shared.example.com', 'source.example.com', 'target-only.example.com']))
    expect(mergedDomains).toContain('github.com') // the 199-domain baseline survived the merge too
  })

  it('re-applying the same encrypted export a second time is a clean no-op (fully idempotent combined run)', async () => {
    const { exportFleet, importFleet } = await import('../web/fleet-transfer.js')
    await seedSourceFleet()
    const exported = await exportFleet({ vaultPassword: 'correct-horse-battery-staple' })

    await resetToFreshTarget(null)
    await importFleet(exported.data, { apply: true, vaultPassword: 'correct-horse-battery-staple' })
    const secondApply = await importFleet(exported.data, { apply: true, vaultPassword: 'correct-horse-battery-staple' }) as any
    expect(secondApply.ok).toBe(true)

    expect(await dbx.all('SELECT * FROM schedules WHERE id = ?', 'morning-chain')).toHaveLength(1)
    expect(await dbx.all('SELECT * FROM import_sources WHERE id = ?', 'local-docs')).toHaveLength(1)
    expect(await dbx.all('SELECT * FROM vault_ssh_keys WHERE id = ?', 'abc123')).toHaveLength(1)
    expect(await dbx.all('SELECT * FROM vault_ssh_servers WHERE id = ?', 'srv-1')).toHaveLength(1)
  })
})
