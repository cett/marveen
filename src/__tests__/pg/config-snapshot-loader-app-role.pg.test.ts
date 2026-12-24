// The config snapshot loader reads system_config as the APP role with row-level security on. The table is FORCE RLS and
// privileged-only, so the loader's read must run in a privileged context: without it the app role sees no row and every
// stored setting is silently ignored. Setup writes through the admin pool (the superuser, as every test does); the read is
// the loader's own, as the app role.
// Runs through `npm run test:pg` (MARVEEN_PG_TEST_URL).
import { describe, it, expect } from 'vitest'
import pg from 'pg'
import { createPgTestDb } from '../helpers/pg-test-db.js'
import { loadSystemConfigSnapshot } from '../../config-snapshot-loader.js'

describe('config snapshot loader under the app role with RLS on', () => {
  it('returns the stored settings the app role cannot see directly', async () => {
    const db = await createPgTestDb()
    const admin = new pg.Client({ connectionString: db.url })
    try {
      await admin.connect()
      await admin.query(
        'INSERT INTO system_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
        ['SCHEDULER_TZ', 'Europe/Budapest'],
      )

      const snap = await loadSystemConfigSnapshot(db.appUrl)

      expect(snap.SCHEDULER_TZ).toBe('Europe/Budapest')
    } finally {
      await admin.end()
      await db.close()
    }
  })

  // The server closes the loader's connection while its read waits on a lock. The read must reject with the fixed message
  // (SQLSTATE 57P01 here), and the closed connection must not leave an unhandled error event behind.
  it('a connection the server closes during the read is a rejected read with its SQLSTATE, and no unhandled error', async () => {
    const db = await createPgTestDb()
    const locker = new pg.Client({ connectionString: db.url })
    const admin = new pg.Client({ connectionString: db.url })
    const unhandled: unknown[] = []
    const onUncaught = (err: unknown): void => { unhandled.push(err) }
    process.on('uncaughtException', onUncaught)
    try {
      await locker.connect()
      await admin.connect()
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE system_config IN ACCESS EXCLUSIVE MODE')

      const read = loadSystemConfigSnapshot(db.appUrl).then(() => null, (e: Error) => e)

      // the loader's read is waiting on the lock: find its backend and close it from the server side
      let pid: number | undefined
      for (let i = 0; i < 100 && pid === undefined; i++) {
        await new Promise((r) => setTimeout(r, 50))
        const res = await admin.query(
          "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query = 'SELECT key, value FROM system_config'",
        )
        pid = res.rows[0]?.pid
      }
      expect(pid).toBeDefined()
      await admin.query('SELECT pg_terminate_backend($1)', [pid])

      const err = await read
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toBe('system_config snapshot could not be read (SQLSTATE 57P01)')
      await new Promise((r) => setTimeout(r, 200))
      expect(unhandled).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
      await locker.query('ROLLBACK').catch(() => undefined)
      await locker.end().catch(() => undefined)
      await admin.end().catch(() => undefined)
      await db.close()
    }
  })
})
