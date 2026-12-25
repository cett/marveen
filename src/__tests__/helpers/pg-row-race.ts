// A real race for one row on PostgreSQL. `Promise.all` alone overlaps two writes only by the luck of the event loop;
// here a third connection holds the row lock, every competitor is started and seen WAITING on it (each on its own
// connection), and only then is the lock released. The writes are therefore in flight at the same time, and the one
// that goes second re-checks its WHERE against the row the first one committed.
//
// PostgreSQL only (SELECT ... FOR UPDATE, pg_stat_activity): a file that uses it is in the PORTED list. The test pool
// has four connections (helpers/pg-test-db.ts): the holder, the poll and at most two competitors.

import { dbx } from '../../db.js'
import { interleave, waitBlockedOnLock } from './interleave.js'

export async function raceOnLockedRow<T>(lockSql: string, params: unknown[], competitors: Array<() => Promise<T>>): Promise<T[]> {
  const il = interleave()
  il.hold('locked')
  const holder = dbx.tx(async (tx) => {
    if (!await tx.get(lockSql, ...params)) throw new Error('raceOnLockedRow: the row to lock does not exist')
    await il.pass('locked')
  })
  await il.reached('locked')
  const running = competitors.map((start) => start())
  try {
    await waitBlockedOnLock(dbx, competitors.length)
  } finally {
    il.open('locked')
  }
  await holder
  return await Promise.all(running)
}
