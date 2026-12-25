// A synchronous write-through cache of the `system_config` table (PostgreSQL).
//
// Why: the configuration readers (`getEffectiveSettingValue` and the callers on the hot paths) are synchronous. Their
// reads are served from memory and only the writes go to the database.
//
//   - load: `loadSystemConfigCacheAsync()` at the boot (db/pg-boot.ts) and after a bulk write,
//   - read: `cachedSystemConfig` / `cachedSystemConfigList` answer from the cache; an unloaded cache is an error that
//     names the loader,
//   - write: the DATABASE FIRST, THEN the cache (write-through). The row put in the cache is the row the database holds
//     after the write (its `updated_at` comes from the database clock),
//   - the cache belongs to one backend epoch (cache-owner.ts): a cache filled under one backend is never served under
//     another (a test after a test, a recovery path after a re-boot).
//
// Single writer: the dashboard process. A write by another process is not seen here until the cross-process
// invalidation exists; a test with one connection does not see it.

import { dbx, noteUnbootedRead, type SqlOps } from './facade.js'
import { notLoadedInPg, ownerLive, ownerNow, type CacheOwner } from './cache-owner.js'
import type { SystemConfigRow } from './system-config.js'

const SELECT_ALL = 'SELECT key, value, updated_at, source FROM system_config ORDER BY key'

let rows: Map<string, SystemConfigRow> | null = null
let owner: CacheOwner | null = null
// Read order. Every read of this cache takes a number when it is ISSUED; `applied` holds the number of the last
// single-key read applied per key, `floor` the number of the last full load applied. Process-wide and never reset: a
// number is never handed out twice, so a read from an earlier backend epoch cannot overtake a newer one.
let issued = 0
let floor = 0
const applied = new Map<string, number>()
// Full loads that have been issued and have not finished yet. A write that finds the cache not loaded while one of them
// runs cannot know whether that load's snapshot predates the write, so it starts a newer full load (see
// cacheAfterWriteAsync).
let loadsInFlight = 0

/** Forget the cache (the next reads fail with the loader's name until the next load). */
export function clearSystemConfigCache(): void {
  rows = null
  owner = null
}

function live(): Map<string, SystemConfigRow> | null {
  return rows !== null && ownerLive(owner) ? rows : null
}

/** A synchronous reader: an unloaded cache is an error that names the loader. */
function liveForRead(): Map<string, SystemConfigRow> | null {
  const map = live()
  if (map === null) { noteUnbootedRead('loadSystemConfigCacheAsync()'); throw notLoadedInPg('loadSystemConfigCacheAsync()') }
  return map
}

export function cachedSystemConfig(key: string): SystemConfigRow | undefined | null {
  const map = liveForRead()
  if (map === null) return null
  const row = map.get(key)
  return row === undefined ? undefined : { ...row }
}

export function cachedSystemConfigList(): SystemConfigRow[] | null {
  const map = liveForRead()
  if (map === null) return null
  return [...map.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((r) => ({ ...r }))
}

/**
 * Load the cache through the facade (`dbx.all`: a plain SELECT). The cache then belongs to that backend's epoch. If the
 * backend was switched while the rows were read, they belong to nobody and are dropped.
 */
export async function loadSystemConfigCacheAsync(): Promise<void> {
  const mine = ownerNow()
  const seq = ++issued
  let all: SystemConfigRow[]
  loadsInFlight++
  try {
    all = await dbx.all<SystemConfigRow>(SELECT_ALL)
  } finally {
    loadsInFlight--
  }
  // a newer full load is already applied: this snapshot is older than it
  if (!ownerLive(mine) || seq < floor) return
  const next: Map<string, SystemConfigRow> = new Map()
  for (const row of all) next.set(row.key, row)
  // a key whose single read was issued after this load and applied meanwhile keeps the value the cache holds now
  // (including "absent"): that read is newer than this snapshot
  const current = rows
  if (current !== null) {
    for (const [key, mark] of applied) {
      if (mark <= seq) continue
      const kept = current.get(key)
      if (kept === undefined) next.delete(key)
      else next.set(key, kept)
    }
  }
  floor = seq
  rows = next
  owner = mine
}

/**
 * After a write, from an async writer: the row is read back with an awaited `dbx.get` and put in the cache (only if the
 * cache is live for this backend).
 * Order: a read may apply only if no later-issued read of the same key, and no later-issued full load, has been applied
 * already. A read sees every commit finished before it was issued, so the cache never goes back to an earlier read, and
 * the highest-numbered read always applies: the final state equals the database.
 * `ops` is the handle the read-back runs on: the transaction handle of a writer that has not committed yet (the outer
 * dbx is refused inside a transaction body on PG, and would not see the uncommitted row anyway). The cache then holds the
 * uncommitted value; a caller whose transaction rolls back re-reads the cache afterwards.
 */
export async function cacheAfterWriteAsync(key: string, ops: SqlOps = dbx): Promise<void> {
  if (live() === null) {
    // The first full load is still reading: its snapshot may predate this write, and it would then stay in the cache.
    // A full load started now is issued after the write's commit and has the larger number, so it is the one applied;
    // the older snapshot is dropped on arrival (seq < floor). Nothing is loaded when no load is running.
    // A write inside the caller's transaction (ops is not the outer dbx) is not committed yet: the caller reloads after
    // its commit.
    if (loadsInFlight > 0 && ops === dbx) await loadSystemConfigCacheAsync()
    return
  }
  const mine = ownerNow()
  const seq = ++issued
  const row = await ops.get<SystemConfigRow>('SELECT key, value, updated_at, source FROM system_config WHERE key = ?', key)
  // the backend was switched meanwhile: the row belongs to nobody
  if (!ownerLive(mine)) return
  // a newer full load, or a newer read of this key, is already in the cache: this read is older than it
  if (seq < floor || (applied.get(key) ?? 0) > seq) return
  // the map as it is NOW, not the one checked before the await: a reload in the meantime replaced it
  const map = live()
  if (map === null) return
  applied.set(key, seq)
  if (row === undefined) map.delete(key)
  else map.set(key, row)
}
