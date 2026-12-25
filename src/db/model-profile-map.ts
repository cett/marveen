// Read/write access to model_profile_map (migration 0054; default rows are
// hardcoded into the same migration -- there is no app-side JSON-file seed
// for this table, unlike the autonomy_categories table's now-retired
// seedAutonomyCategoriesFromJson (see migration 0053).
//
// Reads stay synchronous (model-profile-map-cache.ts, the system_config
// pattern): `agent-config.ts`'s model-resolution hot path reaches these
// transitively and must not become asynchronous. Writes go through the
// async facade -- their callers (the dashboard route, fleet-transfer's
// import) already are, or can be, async.

import { dbx, type SqlOps } from './facade.js'
import { cachedModelProfileMapEntry, cachedModelProfileMapList, cacheAfterModelProfileWriteAsync } from './model-profile-map-cache.js'

export interface ModelProfileMapRow {
  profile_id: string
  model_id: string
  updated_at: number
  updated_by: string
}

const SELECT_COLUMNS = 'profile_id, model_id, updated_at, updated_by'

export function listModelProfileMap(): ModelProfileMapRow[] {
  return cachedModelProfileMapList() ?? []
}

export function getModelProfileMapEntry(profileId: string): ModelProfileMapRow | undefined {
  return cachedModelProfileMapEntry(profileId) ?? undefined
}

export async function setModelProfileMapEntry(profileId: string, modelId: string, updatedBy: string): Promise<void> {
  await dbx.run(
    `UPDATE model_profile_map SET model_id = ?, updated_at = unixepoch(), updated_by = ? WHERE profile_id = ?`,
    modelId, updatedBy, profileId
  )
  await cacheAfterModelProfileWriteAsync(profileId)
}

// Full row upsert, used by fleet-transfer.ts import (replaces individual
// rows from an imported snapshot, mirroring upsertAutonomyCategory). `ops` is the transaction handle of a caller that
// holds one; the cache read-back after the write runs on it too.
export async function upsertModelProfileMapEntry(row: Omit<ModelProfileMapRow, 'updated_at'> & { updated_at?: number }, ops: SqlOps = dbx): Promise<void> {
  await ops.run(
    `INSERT INTO model_profile_map (profile_id, model_id, updated_at, updated_by)
     VALUES (?, ?, COALESCE(?, unixepoch()), ?)
     ON CONFLICT(profile_id) DO UPDATE SET
       model_id = excluded.model_id, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    row.profile_id, row.model_id, row.updated_at ?? null, row.updated_by
  )
  await cacheAfterModelProfileWriteAsync(row.profile_id, ops)
}
