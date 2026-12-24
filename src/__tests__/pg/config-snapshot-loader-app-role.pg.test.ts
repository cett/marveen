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
})
