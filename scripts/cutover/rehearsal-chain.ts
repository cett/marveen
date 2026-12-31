// Rehearsal only: applies the migration files of one directory (the old chain) to the rehearsal cluster, as the owner
// role. The password comes from the passfile PGPASSFILE names, which rehearsal.sh writes into its own temp directory.
import pg from 'pg'
import { applyPgMigrations } from '../../src/db-migrations-pg.js'

const [dir, port] = process.argv.slice(2)
if (!dir || !port || port === '5432') throw new Error('usage: rehearsal-chain.ts <migrations-dir> <port other than 5432>')

const pool = new pg.Pool({ host: '127.0.0.1', port: Number(port), user: 'marveen_owner', database: 'marveen', max: 2 })
try {
  const result = await applyPgMigrations(pool, { dir })
  console.log(`rehearsal: ${result.applied.length} migration(s) applied`)
} finally {
  await pool.end()
}
