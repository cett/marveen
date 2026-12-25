// Split from the former monolithic src/db.ts (see db/index.ts for the
// re-export surface and boot orchestration).
//
// Read/write access to system_config (migration 0051) plus the one-time
// migrator that copies existing store/config-overrides.json entries into it,
// as part of the wider zero-install work. config.ts's cfg() reads this same
// table too, but through its OWN standalone read-only connection rather than
// through this module -- see the comment above readSystemConfigTable() in
// config.ts for why (importing this module there would cycle back through
// connection.ts's config.ts import).



import { dbx, type Dbx, type SqlOps, type Tx } from './facade.js'
import { advisoryLockKeyed } from './dialect.js'
import { cacheAfterWriteAsync, cachedSystemConfig, cachedSystemConfigList } from './config-cache.js'



export interface SystemConfigRow {
  key: string
  value: string
  updated_at: number
  source: string
}

// Reads are served from the synchronous write-through cache (config-cache.ts) once initDatabase() has loaded
// it for the current connection; until then (and for a connection the cache was not loaded for) they read the
// table, exactly as before. The reads stay synchronous when the db layer turns async.
export function getSystemConfig(key: string): SystemConfigRow | undefined {
  return cachedSystemConfig(key) ?? undefined
}

// The row as the database holds it NOW, past the write-through cache. For a key whose contract is that a
// hand edit or a rollback done outside this process shows without a restart (RBAC_MODE): the cache assumes a
// single writer and would keep serving the old value.
export async function getSystemConfigUncached(key: string): Promise<SystemConfigRow | undefined> {
  return dbx.get<SystemConfigRow>('SELECT key, value, updated_at, source FROM system_config WHERE key = ?', key)
}

export function listSystemConfig(): SystemConfigRow[] {
  return cachedSystemConfigList() ?? []
}

const UPSERT_SQL = `INSERT INTO system_config (key, value, updated_at, source) VALUES (?, ?, unixepoch(), ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, source = excluded.source`

// Upsert. source defaults to 'db' (an operator/admin set this directly,
// as opposed to 'migrated_from_json' -- see migrateConfigOverridesToSystemConfig).
// `ops` is the handle to write on: the transaction handle when the caller holds one (a body on Postgres may not
// call the outer dbx), `dbx` otherwise. The cache read-back then runs on the same handle.
export async function setSystemConfig(key: string, value: string, source: string = 'db', ops: SqlOps = dbx): Promise<void> {
  await ops.run(UPSERT_SQL, key, value, source)
  await cacheAfterWriteAsync(key, ops)
}

/**
 * Read-modify-write of one key that cannot lose an update. The current value is read FROM THE DATABASE inside an
 * immediate transaction (never from the cache: the cache is the other writer's last word only after its commit),
 * `mutate` turns it into the next value, and the write is part of the same transaction. Two overlapping calls
 * therefore both land: the second sees what the first wrote. The cache follows the commit.
 *
 * SQLite: the connection's transaction lock is what serialises the calls (`mode: 'immediate'` is the lock taken up
 * front). PostgreSQL has no such lock (one connection per transaction, READ COMMITTED, `immediate` is ignored), and a
 * row lock cannot do it either, because the key may have no row yet: the first statement of the body is a
 * transaction-scoped advisory lock on the key, so a second call for the same key waits for the first to commit and
 * reads what it wrote. (Only the callers of this function are serialised: a plain `setSystemConfig` is a blind upsert.)
 *
 * `mutate` runs under the connection's transaction lock: pure code only, no I/O, no awaits. Returning `undefined`
 * leaves the row alone (no write, no `updated_at` bump). Resolves to whether a write happened.
 */
export async function updateSystemConfig(
  key: string,
  mutate: (current: string | undefined) => string | undefined,
  source: string = 'db',
): Promise<boolean> {
  const lock = advisoryLockKeyed('sysconfig:', key)
  const wrote = await dbx.tx(async (tx) => {
    if (lock) await tx.run(lock.sql, ...lock.params)
    const row = await tx.get<{ value: string }>('SELECT value FROM system_config WHERE key = ?', key)
    const next = mutate(row?.value)
    if (next === undefined) return false
    await tx.run(UPSERT_SQL, key, next, source)
    return true
  }, { mode: 'immediate' })
  if (wrote) {
    await cacheAfterWriteAsync(key)
  }
  return wrote
}

/**
 * Write several keys as one unit: one transaction, and the cache follows the commit for all of them in one
 * synchronous step, so a reader never sees half of the group (the writes were atomic against the event loop
 * while they were synchronous; three awaited `setSystemConfig` calls would not be).
 * `ops` is where the unit is opened from: `dbx` by default (its own transaction), or the handle of the transaction
 * the caller holds (then it is a savepoint of that one, and the cache read-back runs on that handle).
 */
export async function setSystemConfigMany(
  entries: ReadonlyArray<readonly [string, string]>,
  source: string = 'db',
  ops: Dbx | Tx = dbx,
): Promise<void> {
  if (entries.length === 0) return
  await ops.tx(async (tx) => {
    for (const [key, value] of entries) await tx.run(UPSERT_SQL, key, value, source)
  }, { mode: 'immediate' })
  for (const [key] of entries) {
    await cacheAfterWriteAsync(key, ops)
  }
}

// Insert only when the key has no row yet; an existing row is never touched. Returns true when this
// call created the row. For one-time backfills that must be safe to repeat on every boot.
export async function insertSystemConfigIfAbsent(key: string, value: string, source: string): Promise<boolean> {
  const info = await dbx.run(
    `INSERT INTO system_config (key, value, updated_at, source) VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    key,
    value,
    Math.floor(Date.now() / 1000),
    source,
  )
  if (info.changes > 0) {
    await cacheAfterWriteAsync(key)
  }
  return info.changes > 0
}

// Hard delete, not a value clear -- for keys that may hold secret material
// (e.g. federation peer tokens), leaving a stale row with an empty value is
// worse than removing it outright. Used by removeFederationStore().
export async function deleteSystemConfig(key: string): Promise<void> {
  await dbx.run('DELETE FROM system_config WHERE key = ?', key)
  await cacheAfterWriteAsync(key)
}
