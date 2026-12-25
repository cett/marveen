// A synchronous write-through cache of the `system_config` table.
//
// Why: the configuration readers (`getEffectiveSettingValue` and 56 calls in 23 files, the model fallback,
// the schedule runner, the terminal input switch, ...) are synchronous and sit on hot paths. They must NOT
// become asynchronous when the db layer does, so their reads are served from memory and only the writes go
// to the database (and, later, through the facade).
//
//   - load: `initDatabase()` fills the cache after the migrations (every start, every re-initialisation),
//   - read: `getSystemConfig` / `listSystemConfig` answer from the cache, no statement is prepared,
//   - write: the DATABASE FIRST, THEN the cache (write-through). The row put in the cache is the row the
//     database holds after the write (its `updated_at` comes from the database clock),
//   - the cache belongs to one connection handle: if the handle changed (a test or a recovery path called
//     `initDatabase()` or the connection initialiser directly) the cache is ignored and the table is read,
//     until the next load. A cache for a closed handle is never served.
//
// Single writer: the dashboard process is the only one that writes `system_config`. `scripts/eval/recall-eval.ts`
// writes an ISOLATED COPY of the database, `config.ts` reads the table through its own read-only connection at
// load time (not through this cache). If any other process ever writes the table, this cache goes stale; a
// script or a test that writes the table directly calls `reloadSystemConfigCache()`.

import { db } from './connection.js'
import { dbx, dbxDialect, type SqlOps } from './facade.js'
import { notLoadedInPg, ownerLive, ownerNow, type CacheOwner } from './cache-owner.js'
import type { SystemConfigRow } from './system-config.js'

const SELECT_ALL = 'SELECT key, value, updated_at, source FROM system_config ORDER BY key'

let rows: Map<string, SystemConfigRow> | null = null
let owner: CacheOwner | null = null
// PG read order (see cacheAfterWriteAsync and loadSystemConfigCacheAsync). Every PG read of this cache takes a number
// when it is ISSUED; `applied` holds the number of the last single-key read applied per key, `floor` the number of the
// last full load applied. Process-wide and never reset: a number is never handed out twice, so a read from an earlier
// backend epoch cannot overtake a newer one.
let issued = 0
let floor = 0
const applied = new Map<string, number>()
// Full loads on PG that have been issued and have not finished yet. A write that finds the cache not loaded while one of
// them runs cannot know whether that load's snapshot predates the write, so it starts a newer full load (see
// cacheAfterWriteAsync).
let loadsInFlight = 0

function readTable(): SystemConfigRow[] {
  return db.prepare(SELECT_ALL).all() as SystemConfigRow[]
}

/** Load the cache from the table for the CURRENT connection. Called by `initDatabase()` after the migrations. */
export function loadSystemConfigCache(): void {
  const next = new Map<string, SystemConfigRow>()
  for (const row of readTable()) next.set(row.key, row)
  rows = next
  owner = { handle: db, epoch: null }
}

/** Re-read the table: for a script or a test that wrote `system_config` directly. */
export function reloadSystemConfigCache(): void {
  loadSystemConfigCache()
}

/** Forget the cache (the next reads go to the table until the next load). */
export function clearSystemConfigCache(): void {
  rows = null
  owner = null
}

/** A synchronous reader: on the PG backend an unloaded cache is an error that names the loader. */
function liveForRead(): ReturnType<typeof live> {
  const map = live()
  if (map === null && dbxDialect() === 'pg') throw notLoadedInPg('loadSystemConfigCacheAsync()')
  return map
}

function live(): Map<string, SystemConfigRow> | null {
  return rows !== null && ownerLive(owner) ? rows : null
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

/** After a write: put the row the database now holds in the cache (only if the cache is live). */
export function cacheAfterWrite(key: string): void {
  const map = live()
  if (map === null) return
  const row = db.prepare('SELECT key, value, updated_at, source FROM system_config WHERE key = ?').get(key) as
    | SystemConfigRow
    | undefined
  if (row === undefined) map.delete(key)
  else map.set(key, row)
}

/** After a bulk write (the migrators): re-read the table if the cache is live; a cache that is not loaded stays unloaded. */
export function refreshSystemConfigCacheIfLive(): void {
  if (live() !== null) loadSystemConfigCache()
}

/**
 * Load the cache through the facade (`dbx.all`: a plain SELECT, the same text on both engines). On the PG backend the
 * cache then belongs to that backend's epoch; on SQLite it belongs to the handle, as the synchronous load makes it.
 * If the backend was switched while the rows were read, they belong to nobody and are dropped.
 */
export async function loadSystemConfigCacheAsync(): Promise<void> {
  const mine = ownerNow()
  // null on SQLite: no ordering there, the SQLite loads and read-backs are unchanged
  const seq = dbxDialect() === 'pg' ? ++issued : null
  let all: SystemConfigRow[]
  if (seq !== null) loadsInFlight++
  try {
    all = await dbx.all<SystemConfigRow>(SELECT_ALL)
  } finally {
    if (seq !== null) loadsInFlight--
  }
  // a newer full load is already applied: this snapshot is older than it
  if (!ownerLive(mine) || (seq !== null && seq < floor)) return
  const next: Map<string, SystemConfigRow> = new Map()
  for (const row of all) next.set(row.key, row)
  // a key whose single read was issued after this load and applied meanwhile keeps the value the cache holds now
  // (including "absent"): that read is newer than this snapshot
  const current = rows
  if (current !== null && seq !== null) {
    for (const [key, mark] of applied) {
      if (mark <= seq) continue
      const kept = current.get(key)
      if (kept === undefined) next.delete(key)
      else next.set(key, kept)
    }
  }
  if (seq !== null) floor = seq
  rows = next
  owner = mine
}

/**
 * After a write, from an async writer: on the PG backend the row is read back with an awaited `dbx.get` and put in the
 * cache (only if the cache is live for this backend); on SQLite it is the synchronous read-back of cacheAfterWrite.
 * Known limit on PG: a write made by another process is not seen until the cross-process invalidation of P2-5;
 * a test with one connection does not see it.
 * Order on PG: a read may apply only if no later-issued read of the same key, and no later-issued full load, has been
 * applied already. A read sees every commit finished before it was issued, so the cache never goes back to an
 * earlier read, and the highest-numbered read always applies: the final state equals the database.
 * `ops` is the handle the read-back runs on: the transaction handle of a writer that has not committed yet (the
 * outer dbx is refused inside a transaction body on PG, and would not see the uncommitted row anyway). The cache
 * then holds the uncommitted value; a caller whose transaction rolls back re-reads the cache afterwards.
 */
export async function cacheAfterWriteAsync(key: string, ops: SqlOps = dbx): Promise<void> {
  if (dbxDialect() !== 'pg') {
    cacheAfterWrite(key)
    return
  }
  if (live() === null) {
    // The first full load is still reading: its snapshot may predate this write, and it would then stay in the cache.
    // A full load started now is issued after the write's commit and has the larger number, so it is the one applied;
    // the older snapshot is dropped on arrival (seq < floor). Nothing is loaded when no load is running (unchanged).
    // A write inside the caller's transaction (ops is not the outer dbx) is not committed yet: the caller reloads after
    // its commit, as the comment on loadSystemConfigCacheAsync says.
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
