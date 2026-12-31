// Applies the baseline to the reference database of the proof (OUTSIDE-STEPS.md step 7). The window and both rehearsals
// run this same file. The directory of the migration files is the argument. The connection comes from
// CUTOVER_REFERENCE_URL (the owner role), without a password: pg reads the passfile (PGPASSFILE, or ~/.pgpass).
//
// Exit: 0 applied, 1 refused or failed, 2 usage.
import pg from 'pg'
import { applyPgMigrations } from '../../src/db-migrations-pg.js'

const REFERENCE_DATABASE = 'fleet_ref'

function usage(why: string): never {
  console.error(`reference-baseline: ${why}`)
  console.error('usage: CUTOVER_REFERENCE_URL=postgres://<owner>@<host>:<port>/fleet_ref npx tsx reference-baseline.ts <migrations-dir>')
  process.exit(2)
}

const dir = process.argv[2]
const url = process.env.CUTOVER_REFERENCE_URL
if (!dir || process.argv.length > 3) usage('the directory of the migration files is the one argument')
if (!url) usage('CUTOVER_REFERENCE_URL is not set')

// no message below holds the URL: a refused one may carry a secret
let parsed: URL
try {
  parsed = new URL(url)
} catch {
  usage('CUTOVER_REFERENCE_URL is not a URL')
}
if (parsed.password || parsed.searchParams.has('password')) usage('a password does not go into the URL: put it in the passfile')

const pool = new pg.Pool({ connectionString: url, max: 2 })
try {
  // the server's answer, not the URL's text: this script writes into no other database
  const { rows } = await pool.query<{ database: string }>('SELECT current_database() AS database')
  if (rows[0]?.database !== REFERENCE_DATABASE) {
    console.error(`reference-baseline: refused: the baseline goes only into ${REFERENCE_DATABASE}`)
    process.exitCode = 1
  } else {
    const result = await applyPgMigrations(pool, { dir })
    console.log(`reference-baseline: ${result.applied.length} migration(s) applied to ${REFERENCE_DATABASE}`)
  }
} finally {
  await pool.end()
}
