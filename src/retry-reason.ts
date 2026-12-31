// The one durable mark kept in pending_task_retries.last_reason. Dependency-free: the database layer writes it and the
// schedule runner reads it.
//
// A retry row of a run whose prompt was cleared out of the input box unsent has, unlike every other retry, an upper age
// limit. The mark therefore has to survive the later attempts that overwrite last_reason: it stays as a prefix
// ('parked-cleared:busy'), kept by updatePendingTaskRetry in SQL so a tick that loaded the row earlier cannot drop it.

export const PARKED_CLEARED_REASON = 'parked-cleared'

export function isParkedClearedReason(reason: string | null): boolean {
  return reason === PARKED_CLEARED_REASON || (reason?.startsWith(`${PARKED_CLEARED_REASON}:`) ?? false)
}

/** The verdict of the last attempt, without the parked-cleared mark. */
export function baseRetryReason(reason: string | null): string | null {
  return reason?.startsWith(`${PARKED_CLEARED_REASON}:`) ? reason.slice(PARKED_CLEARED_REASON.length + 1) : reason
}
