// The retention count for scripts/backup.sh, when BACKUP_KEEP is not set in its shell environment. Prints the count (digits
// only) on stdout and exits 0. Otherwise one line on stderr and exit 1: backup.sh then writes the archive and prunes nothing.
//
// Run through the config runner, which loads the PostgreSQL snapshot first: tsx scripts/with-config.ts backup-keep
// On SQLite the stored values are read from the database file, read-only: no migration, no purge, no write.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigSnapshot } from '../src/config-snapshot.js'
import { STORE_DIR } from '../src/paths.js'
import { readEnvFile } from '../src/env.js'
import { DB_FILENAME } from '../src/config.js'
import { INERT_PURGE_MARKER_KEY } from '../src/db/inert-settings-purge.js'
import { decideBackupKeep, readStoredRetentionRows } from '../src/backup-retention.js'

const KEY = 'BACKUP_KEEP'

function storedRows(): Record<string, string> {
  const snapshot = getConfigSnapshot()
  if (snapshot !== undefined) return { ...snapshot }
  const file = join(STORE_DIR, DB_FILENAME)
  if (!existsSync(file)) throw new Error('no database file to read the stored settings from')
  return readStoredRetentionRows(file, [INERT_PURGE_MARKER_KEY, KEY])
}

try {
  const rows = storedRows()
  const decision = decideBackupKeep({
    markerPresent: rows[INERT_PURGE_MARKER_KEY] !== undefined,
    stored: rows[KEY],
    env: readEnvFile([KEY])[KEY],
  })
  if (!decision.ok) {
    console.error(`backup-keep: ${decision.reason}`)
    process.exit(1)
  }
  process.stdout.write(`${decision.keep}\n`)
} catch (err) {
  console.error(`backup-keep: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
