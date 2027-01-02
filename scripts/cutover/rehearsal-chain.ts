// Rehearsal only: applies the migration files of one directory (the old chain, or the new baseline for the reference
// database) to the rehearsal cluster, as the owner role. The password comes from the passfile PGPASSFILE names, which
// rehearsal.sh writes into its own temp directory.
import pg from 'pg'
import { applyPgMigrations } from '../../src/db-migrations-pg.js'

const [dir, host, port, database, user] = process.argv.slice(2)
if (!dir || !host || !port || !database || !user || port === '5432') {
  throw new Error('usage: rehearsal-chain.ts <migrations-dir> <host> <port other than 5432> <database> <owner role>')
}

const pool = new pg.Pool({ host, port: Number(port), user, database, max: 2 })
try {
  const result = await applyPgMigrations(pool, { dir })
  console.log(`rehearsal: ${result.applied.length} migration(s) applied`)
} finally {
  await pool.end()
}
