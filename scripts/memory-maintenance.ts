// The memory maintenance over every tenant (src/db/memory-maintenance-all.ts): tier resort, version pruning and link upkeep.
// Prints totals only. Exits 0 when clean, 42 when some memories could not be linked (a finding), 1 when a tenant failed.
//
// Usage: npm run memory-maintenance              the run itself (the nightly command task runs scripts/memory-maintenance.sh)
//        npm run memory-maintenance -- --dry-run  read only: how much the run would move and delete now
//
// It runs through scripts/with-config.ts, which turns the logger off for this command: a log line of the database or link
// code may carry an error object, and nothing of a tenant's rows may reach the output.
import './lib/log-to-stderr.js'
import { exitUnlessPgOnlyCliEntryAllowed } from '../src/db/pg/cli-entry.js'

// The one switch. Anything else is refused before the database is opened: a mistyped --dry-run must not run for real.
const args = process.argv.slice(2)
if (args.length > 1 || (args.length === 1 && args[0] !== '--dry-run')) {
  process.stderr.write('usage: memory-maintenance [--dry-run]\n')
  process.exit(2)
}

// PostgreSQL-only build: with no URL the refusal comes BEFORE the run (and so config.ts) is imported.
exitUnlessPgOnlyCliEntryAllowed('memory-maintenance')
let closePgBackend: (() => Promise<void>) | undefined
try {
  const boot = await import('../src/db/pg-boot.js')
  closePgBackend = boot.closePgBackend
  const { runMemoryMaintenanceCli } = await import('../src/db/memory-maintenance-all.js')
  await boot.bootPgBackend({ migrateUrl: '' })
  process.exitCode = await runMemoryMaintenanceCli(args.length === 1)
} catch {
  process.stderr.write('memory-maintenance: the database could not be opened\n')
  process.exitCode = 1
} finally {
  await closePgBackend?.()
}
