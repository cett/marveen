// The retention count for scripts/backup.sh, when BACKUP_KEEP is not set in its shell environment. Prints the count (digits
// only) on stdout and exits 0. Otherwise one line on stderr and exit 1: backup.sh then writes the archive and prunes nothing.
//
// Run through the config runner, which loads the PostgreSQL snapshot first: tsx scripts/with-config.ts backup-keep
// The stored values come from that snapshot only. The imports stay leaves on purpose: nothing here may load config.ts or
// the database layer, so the retention does not depend on a package the database layer needs.
import { getConfigSnapshot } from '../src/config-snapshot.js'
import { readEnvFile } from '../src/env.js'
import { INERT_PURGE_MARKER_KEY } from '../src/db/inert-purge-marker.js'
import { decideBackupKeep } from '../src/backup-retention.js'

const KEY = 'BACKUP_KEEP'

try {
  const rows = getConfigSnapshot()
  if (rows === undefined) throw new Error('no PostgreSQL configuration, so the stored settings cannot be read')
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
