// The retention count reaches backup-keep under the APP role with row-level security on.
// The backup script reads its count from the config snapshot, which the loader fills with one query on system_config. That
// table is FORCE row-level security; without a context the app role sees no row, so the one-time purge marker is missing and
// backup-keep refuses ("the one-time settings purge has not run"): retention never runs on PostgreSQL.
// Setup writes through the admin pool (the superuser, as every test does); the read is the loader's own, as the app role.
// Runs through `npm run test:pg` (MARVEEN_PG_TEST_URL).
import { describe, it, expect } from 'vitest'
import pg from 'pg'
import { createPgTestDb } from '../helpers/pg-test-db.js'
import { loadSystemConfigSnapshot } from '../../config-snapshot-loader.js'
import { decideBackupKeep } from '../../backup-retention.js'
import { INERT_PURGE_MARKER_KEY } from '../../db/inert-settings-purge.js'

describe('backup retention under the app role with RLS on', () => {
  it('the snapshot the backup script reads carries the stored BACKUP_KEEP and the purge marker', async () => {
    const db = await createPgTestDb()
    const admin = new pg.Client({ connectionString: db.url })
    try {
      await admin.connect()
      await admin.query(
        'INSERT INTO system_config (key, value) VALUES ($1, $2), ($3, $4) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
        [INERT_PURGE_MARKER_KEY, '2026-12-24T00:00:00.000Z', 'BACKUP_KEEP', '7'],
      )

      const snap = await loadSystemConfigSnapshot(db.appUrl)

      expect(snap[INERT_PURGE_MARKER_KEY]).toBeDefined()
      expect(snap.BACKUP_KEEP).toBe('7')
      expect(decideBackupKeep({
        markerPresent: snap[INERT_PURGE_MARKER_KEY] !== undefined,
        stored: snap.BACKUP_KEEP,
        env: undefined,
      })).toEqual({ ok: true, keep: 7, from: 'stored' })
    } finally {
      await admin.end()
      await db.close()
    }
  })
})
