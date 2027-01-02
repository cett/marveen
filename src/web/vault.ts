import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, createCipheriv, createDecipheriv, scryptSync } from 'node:crypto'
import { STORE_DIR } from '../paths.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { isKeychainAvailable, keychainStore, keychainRetrieveStatus } from './keychain.js'
import { DONE_NOTICE_RECIPIENT_ID, isDoneNoticeRecipientId } from './vault-reserved.js'
import { logger } from '../logger.js'

// Under STORE_DIR (FLEET_STORE_DIR when set, PROJECT_ROOT/store otherwise), like every other store file,
// so an isolated instance reads and writes its own vault instead of the worktree's.
const VAULT_PATH = join(STORE_DIR, 'vault.json')
const VAULT_KEY_PATH = join(STORE_DIR, '.vault-key')
const VAULT_KEY_MIGRATED = join(STORE_DIR, '.vault-key.migrated')
const ALGORITHM = 'aes-256-gcm'
const KEY_LENGTH = 32
const IV_LENGTH = 16
const TAG_LENGTH = 16
const SALT_LENGTH = 32

interface VaultEntry {
  id: string
  label: string
  encrypted: string  // base64(salt + iv + tag + ciphertext)
  tenant_id: string
  createdAt: string
  updatedAt: string
}

const DEFAULT_TENANT = 'default'

interface VaultStore {
  entries: VaultEntry[]
}

// Thrown when the master key cannot be established SAFELY. Callers surface it
// as a loud error -- generating a replacement key here would silently orphan
// every existing secret (VAULTUJKULCS822: 49 secrets nearly lost 2026-08-22).
export class VaultKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VaultKeyError'
  }
}

// Strict loader for KEY DECISIONS: a missing vault.json is a legitimate
// first run (empty), but an EXISTING-yet-unreadable one must never be treated
// as empty -- that would re-open the silent-new-key class through a corrupted
// or permission-broken file (PR #1048 review finding).
function loadVaultEntriesForKeyCheck(): VaultEntry[] {
  if (!existsSync(VAULT_PATH)) return []
  try {
    const store = JSON.parse(readFileSync(VAULT_PATH, 'utf-8'))
    if (!Array.isArray(store?.entries)) throw new Error('entries is not an array')
    return store.entries
  } catch (err: any) {
    throw new VaultKeyError(
      'store/vault.json exists but cannot be read or parsed -- refusing master-key decisions ' +
      `on a possibly corrupted vault (${err.message}). Repair or restore vault.json first.`
    )
  }
}

function vaultEntryCount(): number {
  return loadVaultEntriesForKeyCheck().length
}

// True iff the candidate master key decrypts the vault (trial-decrypts the
// first entry; an empty vault is opened by any key by definition).
function keyOpensVault(master: Buffer): boolean {
  const entries = loadVaultEntriesForKeyCheck()
  if (!entries.length) return true
  try {
    decryptWithKey(master, entries[0].encrypted)
    return true
  } catch {
    return false
  }
}

function getMasterKey(): Buffer {
  const entryCount = vaultEntryCount()

  if (isKeychainAvailable()) {
    if (existsSync(VAULT_KEY_PATH)) {
      const fileKey = readFileSync(VAULT_KEY_PATH, 'utf-8').trim()
      const fileKeyBuf = Buffer.from(fileKey, 'base64')
      // A wrong .vault-key (e.g. one produced by the old silent-generate path)
      // must never reach the Keychain and must never clobber .vault-key.migrated
      // -- in the 2026-08-22 incident .migrated held the ONLY good copy of the
      // real key, and this rename was one step from destroying it.
      if (!keyOpensVault(fileKeyBuf)) {
        throw new VaultKeyError(
          'store/.vault-key does not decrypt vault.json -- refusing to use or migrate it. ' +
          'Restore the correct master key (check store/.vault-key.migrated and backups).'
        )
      }
      try {
        keychainStore(fileKey)
        renameSync(VAULT_KEY_PATH, VAULT_KEY_MIGRATED)
        logger.info('Vault master key migrated from file to macOS Keychain (verified against vault.json first)')
      } catch (err: any) {
        logger.warn({ err: err.message }, 'Keychain migration failed, keeping file-based key')
      }
      return fileKeyBuf
    }

    const read = keychainRetrieveStatus()
    if (read.status === 'ok') return Buffer.from(read.value as string, 'base64')

    if (read.status === 'unavailable') {
      // Locked keychain / timeout / auth failure: the key may well EXIST, we
      // just cannot read it. Generating a replacement here is exactly the bug
      // that nearly destroyed 49 secrets -- fail closed instead.
      throw new VaultKeyError(
        'macOS Keychain did not answer (locked keychain?) -- refusing to continue. ' +
        'Unlock the login keychain and retry. No new master key was generated.'
      )
    }

    // status === 'empty': the keychain ANSWERED and there is no item.
    if (entryCount > 0) {
      throw new VaultKeyError(
        `vault.json holds ${entryCount} entr(y/ies) but no master key exists in the Keychain or key file -- ` +
        'refusing to generate a new key (it would silently orphan every secret). Restore the key from backup.'
      )
    }

    const newKey = randomBytes(64).toString('base64')
    try {
      keychainStore(newKey)
      logger.info('New vault master key stored in macOS Keychain')
    } catch (err: any) {
      logger.warn({ err: err.message }, 'Keychain store failed, falling back to file')
      atomicWriteFileSync(VAULT_KEY_PATH, newKey, { mode: 0o600 })
    }
    return Buffer.from(newKey, 'base64')
  }

  if (!existsSync(VAULT_KEY_PATH)) {
    if (entryCount > 0) {
      throw new VaultKeyError(
        `vault.json holds ${entryCount} entr(y/ies) but store/.vault-key is missing -- ` +
        'refusing to generate a new key. Restore the key file from backup.'
      )
    }
    const key = randomBytes(64).toString('base64')
    atomicWriteFileSync(VAULT_KEY_PATH, key, { mode: 0o600 })
  }
  return Buffer.from(readFileSync(VAULT_KEY_PATH, 'utf-8').trim(), 'base64')
}

function deriveKey(master: Buffer, salt: Buffer): Buffer {
  return scryptSync(master, salt, KEY_LENGTH)
}

function encrypt(plaintext: string): string {
  const master = getMasterKey()
  const salt = randomBytes(SALT_LENGTH)
  const key = deriveKey(master, salt)
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH })
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([salt, iv, tag, encrypted]).toString('base64')
}

function decryptWithKey(master: Buffer, packed: string): string {
  const buf = Buffer.from(packed, 'base64')
  const MIN_PACKED_LEN = SALT_LENGTH + IV_LENGTH + TAG_LENGTH
  if (buf.length < MIN_PACKED_LEN) {
    throw new VaultKeyError(
      `Corrupt vault entry: expected at least ${MIN_PACKED_LEN} bytes, got ${buf.length}.`
    )
  }
  const salt = buf.subarray(0, SALT_LENGTH)
  const iv = buf.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH)
  const tag = buf.subarray(SALT_LENGTH + IV_LENGTH, SALT_LENGTH + IV_LENGTH + TAG_LENGTH)
  const ciphertext = buf.subarray(SALT_LENGTH + IV_LENGTH + TAG_LENGTH)
  const key = deriveKey(master, salt)
  // authTagLength pinned explicitly (matches encrypt()'s TAG_LENGTH) so a
  // malformed/short tag fails loudly instead of GCM silently accepting a
  // weaker-than-intended tag length (#817, Semgrep gcm-no-tag-length).
  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH })
  decipher.setAuthTag(tag)
  return decipher.update(ciphertext) + decipher.final('utf-8')
}

function decrypt(packed: string): string {
  return decryptWithKey(getMasterKey(), packed)
}

// Every existing vault.json entry pre-dates tenant isolation and carries no
// tenant_id -- normalise it to 'default' on read so callers never have to
// special-case a missing field (all 7 pre-existing fleet secrets backfill
// this way, without a separate startup migration).
function readVault(): VaultStore {
  try {
    const store = JSON.parse(readFileSync(VAULT_PATH, 'utf-8')) as VaultStore
    store.entries = (store.entries ?? []).map(e => ({ ...e, tenant_id: e.tenant_id ?? DEFAULT_TENANT }))
    return store
  }
  catch { return { entries: [] } }
}

function writeVault(store: VaultStore): void {
  atomicWriteFileSync(VAULT_PATH, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 })
}

export function listSecrets(): Array<{ id: string, label: string, tenant_id: string, createdAt: string, updatedAt: string }> {
  return readVault().entries.map(({ id, label, tenant_id, createdAt, updatedAt }) => ({ id, label, tenant_id, createdAt, updatedAt }))
}

// (tenant_id, id) is the compound key for every operation below. Without it,
// a tenant-scoped caller could write/read/delete an entry that shadows or
// clobbers another tenant's (or the fleet-default) secret of the same id.
// Every internal caller (agents-crud.ts, connectors.ts sync/bindings,
// getSecretsForEnv) calls these without a tenantId, which resolves to
// 'default' -- they only ever touch fleet-level secrets, never a tenant's.
export function setSecret(id: string, label: string, value: string, tenantId: string = DEFAULT_TENANT): void {
  // The reserved id has one writer, setDoneNoticeRecipient() below (vault-reserved.ts).
  if (isDoneNoticeRecipientId(id)) throw new ReservedSecretError(id)
  writeSecret(id, label, value, tenantId)
}

function writeSecret(id: string, label: string, value: string, tenantId: string): void {
  const store = readVault()
  const now = new Date().toISOString()
  const idx = store.entries.findIndex(e => e.id === id && e.tenant_id === tenantId)
  const entry: VaultEntry = { id, label, encrypted: encrypt(value), tenant_id: tenantId, createdAt: now, updatedAt: now }
  if (idx >= 0) {
    entry.createdAt = store.entries[idx].createdAt
    store.entries[idx] = entry
  } else {
    store.entries.push(entry)
  }
  writeVault(store)
}

export function getSecret(id: string, tenantId: string = DEFAULT_TENANT): string | null {
  // Every generic reader comes through here (the value route, bindings, the resolver scripts, a provider key id, an
  // import source's token ref): for the reserved id they all get "not there", and nothing is decrypted.
  if (isDoneNoticeRecipientId(id)) {
    logger.warn({ vaultSecretId: id }, 'vault: generic read of a reserved secret refused')
    return null
  }
  const store = readVault()
  const entry = store.entries.find(e => e.id === id && e.tenant_id === tenantId)
  if (!entry) return null
  return decrypt(entry.encrypted)
}

// Thrown by the generic writers for a reserved id (vault-reserved.ts). The message names the id, never a value.
export class ReservedSecretError extends Error {
  constructor(id: string) {
    super(`vault: "${id}" is reserved; only a person logged in to the dashboard writes or deletes it`)
    this.name = 'ReservedSecretError'
  }
}

/**
 * The dedicated reader of the done-notice recipient: this one id of the default tenant, nothing else. Used by
 * scripts/done-notice-recipient.mjs (the sender) and the change detection. null = no entry. Throws VaultKeyError (or
 * the decryption error) when the vault cannot be read: unlike readVault(), a broken vault.json is not "empty" here.
 */
export function readDoneNoticeRecipient(): string | null {
  const entry = loadVaultEntriesForKeyCheck()
    .find(e => e.id === DONE_NOTICE_RECIPIENT_ID && (e.tenant_id ?? DEFAULT_TENANT) === DEFAULT_TENANT)
  return entry ? decrypt(entry.encrypted) : null
}

/**
 * For the fleet import, which replaces the key and vault.json as a whole: does the incoming master key open a value
 * that is stored here now? Touches neither the Keychain nor any file.
 */
export function vaultKeyOpens(vaultKey: string, encrypted: string): boolean {
  try {
    decryptWithKey(Buffer.from(vaultKey, 'base64'), encrypted)
    return true
  } catch {
    return false
  }
}

/** The only writer of the reserved id. The caller (the dashboard route) has already required a signed-in admin. */
export function setDoneNoticeRecipient(address: string): void {
  writeSecret(DONE_NOTICE_RECIPIENT_ID, DONE_NOTICE_RECIPIENT_ID, address, DEFAULT_TENANT)
}

export function deleteSecret(id: string, tenantId: string = DEFAULT_TENANT): boolean {
  if (isDoneNoticeRecipientId(id)) throw new ReservedSecretError(id)
  return removeSecret(id, tenantId)
}

/** The only delete of the reserved id, with the same precondition as setDoneNoticeRecipient(). */
export function deleteDoneNoticeRecipient(tenantId: string = DEFAULT_TENANT): boolean {
  return removeSecret(DONE_NOTICE_RECIPIENT_ID, tenantId)
}

function removeSecret(id: string, tenantId: string): boolean {
  const store = readVault()
  const before = store.entries.length
  store.entries = store.entries.filter(e => !(e.id === id && e.tenant_id === tenantId))
  if (store.entries.length === before) return false
  writeVault(store)
  return true
}

// Deletes every vault entry belonging to a tenant -- called from
// deleteTenant() so a removed tenant's encrypted API keys / SSH private
// keys never survive as orphans in the flat JSON store (#789/#788).
export function purgeSecretsForTenant(tenantId: string): number {
  const store = readVault()
  const before = store.entries.length
  store.entries = store.entries.filter(e => e.tenant_id !== tenantId)
  const removed = before - store.entries.length
  if (removed > 0) writeVault(store)
  return removed
}

// True while vault.json still holds an entry of this tenant. After deleteTenant() committed its SQL part and the
// vault write then failed, the entries of the deleted tenant stay here: the tenant routes use this to refuse a
// new tenant with that id (it would inherit them) and to let the delete be repeated for an id with no tenant row.
export function secretsExistForTenant(tenantId: string): boolean {
  return readVault().entries.some(e => e.tenant_id === tenantId)
}

// Looks up which tenant actually owns an entry, regardless of the caller's
// own tenant -- used by routes for the cross-tenant ownership check (404 for
// a non-admin whose tenant doesn't match) and to let an admin fetch/delete an
// entry that belongs to any tenant without needing to guess it up front.
export function findSecretTenant(id: string): string | null {
  const entry = readVault().entries.find(e => e.id === id)
  return entry ? entry.tenant_id : null
}

export function getSecretsForEnv(envMap: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, vaultId] of Object.entries(envMap)) {
    const value = getSecret(vaultId)
    if (value !== null) result[key] = value
  }
  return result
}
