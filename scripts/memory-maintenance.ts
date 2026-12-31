// The memory maintenance over every tenant (src/db/memory-maintenance-all.ts): tier resort, version pruning and link upkeep.
// Prints totals only. Exits 0 when clean, 42 when some memories could not be linked (a finding), 1 when a tenant failed.
//
// Usage: npm run memory-maintenance -- --apply    the run itself, it writes (the nightly command task runs
//                                                 scripts/memory-maintenance.sh, which passes --apply)
//        npm run memory-maintenance -- --dry-run  read only: how much the run would move and delete now
//        with neither, both, or anything else: the usage line and exit 2, the database is not opened
//
// It runs through scripts/with-config.ts, which turns the logger off for this command: a log line of the database or link
// code may carry an error object, and nothing of a tenant's rows may reach the output.
import './lib/log-to-stderr.js'
import { exitUnlessPgOnlyCliEntryAllowed } from '../src/db/pg/cli-entry.js'
import { MEMORY_MAINTENANCE_USAGE, memoryMaintenanceMode } from './lib/memory-maintenance-args.js'

// The runner has already refused a bad command line; this is for a run of this file without it.
const mode = memoryMaintenanceMode(process.argv.slice(2))
if (mode === undefined) {
  process.stderr.write(`${MEMORY_MAINTENANCE_USAGE}\n`)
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
  process.exitCode = await runMemoryMaintenanceCli(mode !== 'apply')
} catch {
  process.stderr.write('memory-maintenance: the database could not be opened\n')
  process.exitCode = 1
} finally {
  await closePgBackend?.()
}
