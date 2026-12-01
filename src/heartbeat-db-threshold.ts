// The heartbeat's database-size warning threshold, in one leaf module (no imports). The heartbeat judges the size with it,
// and the Kanban summary's privileged system block reports the same judgement: one threshold, not two.

/** The SQLite install's threshold in MB (unchanged since the first heartbeat). */
export const HEARTBEAT_DB_WARN_MB_SQLITE = 100

/**
 * The PostgreSQL threshold: 4x the live database size at the cutover (551.6 MiB on 2026-11-28), rounded up to a GiB, so
 * 3 GiB. It protects against disk and backup growth. The frozen SQLite file never feeds it (see getDatabaseSizeBytes).
 */
export const HEARTBEAT_DB_WARN_MB_PG = 3 * 1024

export function dbWarnMB(backend: 'sqlite' | 'pg'): number {
  return backend === 'pg' ? HEARTBEAT_DB_WARN_MB_PG : HEARTBEAT_DB_WARN_MB_SQLITE
}

/**
 * Judges a size in bytes against the backend's threshold. `sizeMB` is rounded to one decimal; `dbWarning` compares the exact
 * size, so exactly at the threshold is not a warning and one byte above it is.
 */
export function judgeDbSize(backend: 'sqlite' | 'pg', sizeBytes: number): { sizeMB: number; dbWarning: boolean; warnMB: number } {
  const exactMB = sizeBytes / (1024 * 1024)
  const warnMB = dbWarnMB(backend)
  return { sizeMB: Math.round(exactMB * 10) / 10, dbWarning: exactMB > warnMB, warnMB }
}
