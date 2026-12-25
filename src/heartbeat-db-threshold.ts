// The heartbeat's database-size warning threshold, in one leaf module (no imports). The heartbeat judges the size with it,
// and the Kanban summary's privileged system block reports the same judgement: one threshold, not two.

/**
 * The threshold in MB: 4x the live database size at the cutover (551.6 MiB on 2026-11-28), rounded up to a GiB, so
 * 3 GiB. It protects against disk and backup growth.
 */
export const HEARTBEAT_DB_WARN_MB_PG = 3 * 1024

/**
 * Judges a size in bytes against the threshold. `sizeMB` is rounded to one decimal; `dbWarning` compares the exact
 * size, so exactly at the threshold is not a warning and one byte above it is.
 */
export function judgeDbSize(sizeBytes: number): { sizeMB: number; dbWarning: boolean; warnMB: number } {
  const exactMB = sizeBytes / (1024 * 1024)
  const warnMB = HEARTBEAT_DB_WARN_MB_PG
  return { sizeMB: Math.round(exactMB * 10) / 10, dbWarning: exactMB > warnMB, warnMB }
}
