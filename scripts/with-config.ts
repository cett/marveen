// The one way to run the scripts that load config.ts (phase F1). Usage: tsx scripts/with-config.ts <name> [args...]
//
// config.ts evaluates its system_config overrides at import time, so on a PostgreSQL install the snapshot must be set before
// a script is imported. This runner does that: it loads the snapshot (ensureConfigSnapshot, a no-op without a PostgreSQL URL), then imports
// the named script, which sees its own name and its arguments as if it had been run directly.
//
// The name must be one of the scripts below: the runner is not a general loader. The database access of each script is
// its own, not this runner's: a script boots the backend it needs (budget-alert-check boots PostgreSQL when MARVEEN_PG_URL is set).
//
// dashboard-user is NOT here, on purpose: it is an admin command, and the auth-admin gate of the hooks matches the command
// line that names the script directly. Routing it through this runner would let the gate pass a command it refuses. It keeps
// its direct npm script and loads the snapshot itself, before its body is imported (the same two calls as this runner).
import { ensureConfigSnapshot } from '../src/config-bootstrap.js'
import { setConfigSnapshot } from '../src/config-snapshot.js'
import { MEMORY_MAINTENANCE_USAGE, memoryMaintenanceMode } from './lib/memory-maintenance-args.js'

const SCRIPTS = [
  'setup',
  'status',
  'remote-access-enroll',
  'dashboard-url',
  'agent-tokens',
  'budget-alert-check',
  'backup-keep',
  'orphan-children-count',
  'pg-embeddings-backfill',
  'claude-plan-rotate-check',
  'regen-skills',
  'tenant-count',
  'memory-maintenance',
] as const

const name = process.argv[2]
if (name === undefined || !(SCRIPTS as readonly string[]).includes(name)) {
  console.error(`usage: tsx scripts/with-config.ts <${SCRIPTS.join('|')}> [args]`)
  process.exit(2)
}

// the script sees its own path as argv[1] and its own arguments from argv[2], as when it is run directly
process.argv.splice(2, 1)
process.argv[1] = new URL(`./${name}.ts`, import.meta.url).pathname
// A command whose stdout is its output for the caller sends its log lines to stderr: a JSON report (orphan-children-count,
// backup-keep, pg-embeddings-backfill), or a heartbeat that prints only when it acts (claude-plan-rotate-check, silent on
// stdout when there is nothing to do). The logger reads this at import, so it is set here, before the script is imported
// (nothing on the static import path of this file loads the logger).
if (name === 'orphan-children-count' || name === 'backup-keep' || name === 'pg-embeddings-backfill' || name === 'claude-plan-rotate-check') {
  process.env['LOG_TO_STDERR'] ??= '1'
}
// The memory maintenance runs over every tenant and may print totals only, so no log line at all. Set, not defaulted: a
// LOG_LEVEL=debug in the environment must not bring the error objects back.
if (name === 'memory-maintenance') process.env['LOG_LEVEL'] = 'silent'
// Its switches are judged here, before the snapshot: a refused command line must not open the database at all.
if (name === 'memory-maintenance' && memoryMaintenanceMode(process.argv.slice(2)) === undefined) {
  console.error(MEMORY_MAINTENANCE_USAGE)
  process.exit(2)
}

// A snapshot that cannot be read is an operator problem (no server, a wrong URL), not a bug: one line and exit 1, not the stack
// trace of an uncaught top-level rejection. Only this step is caught; an error thrown by the script itself keeps its stack.
// One script goes on: budget-alert-check, whose weekly quota check reads files only. It gets an empty snapshot, so its
// settings come from .env; its own database boot then fails and the run still exits 1.
try {
  await ensureConfigSnapshot()
} catch (err) {
  console.error(`with-config: ${err instanceof Error ? err.message : String(err)}`)
  if (name !== 'budget-alert-check') process.exit(1)
  setConfigSnapshot({})
}
await import(`./${name}.ts`)
