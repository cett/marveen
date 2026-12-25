// Who a synchronous cache (system_config, model_profile_map, agent_settings) belongs to: the backend epoch.
//
// `dbxBackendEpoch()` counts every `useDbxBackend` call, and a cache filled under one epoch is not served under another.
// A cache that belongs to a previous test's database is therefore never read by the next test.
//
// Pure helpers, no cache state: each cache module keeps its own rows and calls these.
import { dbxBackendEpoch } from './facade.js'

export interface CacheOwner {
  /** The backend epoch the fill belongs to. */
  epoch: number
}

/** The owner a fill started now would have. */
export function ownerNow(): CacheOwner {
  return { epoch: dbxBackendEpoch() }
}

/** True when `owner` is still the current owner: the same backend epoch. */
export function ownerLive(owner: CacheOwner | null): boolean {
  return owner !== null && owner.epoch === dbxBackendEpoch()
}

/** The error a synchronous reader throws when nothing was loaded (instead of a TypeError on a missing map). */
export function notLoadedInPg(loader: string): Error {
  return new Error(`cache not loaded in PG mode: call ${loader}`)
}
