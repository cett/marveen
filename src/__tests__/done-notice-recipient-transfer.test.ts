// The done-notice recipient (src/web/vault-reserved.ts) and the fleet export/import: an export opens under the
// exporter's own password, so the entry is not in it; an import replaces vault.json and the key as a whole, so it must
// neither take the entry from the bundle nor silently lose the local one. Real vault.ts crypto on a temp store.

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { existsSync, readFileSync, unlinkSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { useTestDb } from './helpers/with-test-db.js'

const { TMP_ROOT, STORE_DIR, TASKS_DIR } = vi.hoisted(() => {
  const { mkdtempSync, mkdirSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'done-notice-transfer-'))
  const store = join(root, 'store')
  mkdirSync(store, { recursive: true })
  return { TMP_ROOT: root, STORE_DIR: store, TASKS_DIR: join(root, 'tasks') }
})

// The main agent's channel pairing is written under the home directory: keep it in the throwaway root.
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => TMP_ROOT }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../web/keychain.js', () => ({
  isKeychainAvailable: vi.fn().mockReturnValue(false),
  keychainStore: vi.fn(),
  keychainRetrieve: vi.fn().mockReturnValue(null),
  keychainRetrieveStatus: vi.fn().mockReturnValue({ status: 'empty', value: null }),
}))
vi.mock('../web/agent-config.js', () => ({ AGENTS_BASE_DIR: '/mock/agents', listAgentNames: () => [] }))
vi.mock('../web/scheduled-tasks-io.js', () => ({ SCHEDULED_TASKS_DIR: TASKS_DIR }))
vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR }))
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

import { setSecret, setDoneNoticeRecipient, readDoneNoticeRecipient, getSecret } from '../web/vault.js'
import { exportFleet, importFleet, _decryptForTest } from '../web/fleet-transfer.js'
import { listVaultBindings, replaceVaultBindings } from '../db/vault-bindings.js'

const ID = 'done-notice-recipient'
const ADDRESS = 'notify-recipient@example.invalid'
const OTHER = 'someone-else@example.invalid'
const PASSWORD = 'correct-horse-battery-staple'
const VAULT_JSON = join(STORE_DIR, 'vault.json')
const VAULT_KEY = join(STORE_DIR, '.vault-key')

useTestDb()

beforeEach(() => {
  for (const f of [VAULT_JSON, VAULT_KEY]) if (existsSync(f)) unlinkSync(f)
})
afterAll(() => rmSync(TMP_ROOT, { recursive: true, force: true }))

const storedIds = () => (JSON.parse(readFileSync(VAULT_JSON, 'utf-8')).entries as Array<{ id: string }>).map(e => e.id)

async function decryptedExport(): Promise<any> {
  const wrapper = JSON.parse((await exportFleet({ vaultPassword: PASSWORD })).data)
  return JSON.parse(_decryptForTest(wrapper.blob, PASSWORD))
}

/** A bundle made on this install that carries a recipient entry all the same (hand-built; an export holds none). */
async function bundleWithRecipient(address: string): Promise<any> {
  setSecret('other-secret', 'x', 'value-1')
  setDoneNoticeRecipient(address)
  const planted = JSON.parse(readFileSync(VAULT_JSON, 'utf-8')).entries.find((e: any) => e.id === ID)
  const fleet = await decryptedExport()
  fleet.vault.entries.push(planted)
  return fleet
}

const apply = async (fleet: unknown) => await importFleet(JSON.stringify(fleet), { apply: true, humanSession: true }) as any
const warningsOf = (result: unknown) => JSON.stringify(result)

describe('fleet export', () => {
  it('leaves the entry and any binding of it out, and keeps the rest', async () => {
    setSecret('other-secret', 'x', 'value-1')
    setDoneNoticeRecipient(ADDRESS)
    await replaceVaultBindings('default', [
      { vaultSecretId: ID, envVar: 'VAR_A', targets: [] },
      { vaultSecretId: 'other-secret', envVar: 'VAR_B', targets: [] },
    ])

    const fleet = await decryptedExport()

    expect(fleet.vault.entries.map((e: any) => e.id)).toEqual(['other-secret'])
    expect(fleet.vault.bindings.map((b: any) => b.vaultSecretId)).toEqual(['other-secret'])
    expect(JSON.stringify(fleet)).not.toContain(ADDRESS)
  })
})

describe('fleet import', () => {
  it('keeps the local entry when the incoming key opens it, and does not take the one of the bundle', async () => {
    const fleet = await bundleWithRecipient(OTHER)
    setDoneNoticeRecipient(ADDRESS)

    const result = await apply(fleet)

    expect(result.ok).toBe(true)
    expect(readDoneNoticeRecipient()).toBe(ADDRESS)
    // last: the vault checks a key against the first entry
    expect(storedIds()).toEqual(['other-secret', ID])
    expect(getSecret('other-secret')).toBe('value-1')
    expect(warningsOf(result)).toContain('nem importálható')
    expect(warningsOf(result)).not.toContain('Mentsd újra')
  })

  it('drops the local entry the incoming key cannot open, and says so', async () => {
    setSecret('other-secret', 'x', 'value-1')
    const fleet = await decryptedExport()
    // this install has a key of its own
    unlinkSync(VAULT_JSON)
    unlinkSync(VAULT_KEY)
    setDoneNoticeRecipient(ADDRESS)

    const result = await apply(fleet)

    expect(result.ok).toBe(true)
    expect(storedIds()).toEqual(['other-secret'])
    expect(readDoneNoticeRecipient()).toBeNull()
    expect(getSecret('other-secret')).toBe('value-1')
    expect(warningsOf(result)).toContain('Mentsd újra')
  })

  it('does not write the entry of a bundle onto an install that has none', async () => {
    const fleet = await bundleWithRecipient(OTHER)
    unlinkSync(VAULT_JSON)
    unlinkSync(VAULT_KEY)

    const result = await apply(fleet)

    expect(result.ok).toBe(true)
    expect(storedIds()).toEqual(['other-secret'])
    expect(readDoneNoticeRecipient()).toBeNull()
  })

  it('does not restore a binding of the entry', async () => {
    setSecret('other-secret', 'x', 'value-1')
    const fleet = await decryptedExport()
    fleet.vault.bindings = [
      { vaultSecretId: ID, envVar: 'VAR_A', targets: [] },
      { vaultSecretId: 'other-secret', envVar: 'VAR_B', targets: [] },
    ]
    writeFileSync(VAULT_JSON, JSON.stringify({ entries: [] }))

    const result = await apply(fleet)

    expect(result.ok).toBe(true)
    expect((await listVaultBindings('default')).map(b => b.vaultSecretId)).toEqual(['other-secret'])
  })
})
