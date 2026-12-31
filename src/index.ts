// The process entry (package.json start and dev, the launchers and the watchdog all name dist/index.js). It is the bootstrap:
// on a PostgreSQL install it loads the system_config snapshot BEFORE the application (main.ts) is imported, because config.ts
// reads its overrides when it evaluates.//
// This file imports nothing that imports config.ts: env.ts, the secret resolver, db/pg/url.ts, and the snapshot modules only.
// Keep it that way: a static import of config.ts here would evaluate it before the snapshot is set.
//
// A failed snapshot read throws here, before main.ts is imported: the process exits non-zero and nothing else starts.
import { ensureConfigSnapshot } from './config-bootstrap.js'
import { assertPgOnlyEntryWithRetry, capturePgCredentials, refusalExitCode } from './db/pg/url.js'
import { FleetEnvConflictError, mirrorFleetEnvForChildren } from './fleet-env.js'

// This build is PostgreSQL-only: with no URL the process refuses HERE, before config.ts (which would open an existing SQLite
// file read-only and so can create its -wal/-shm side files) and before any database exists. Exit 78 = refused on purpose;
// the Linux units list it in RestartPreventExitStatus. stderr, not the logger: the logger imports config.ts.
// An UNREADABLE layer (a secret mount that is not ready, a file that cannot be read) is waited for, about 30 s, then exit 75:
// the unit restarts it. The lower layers are never read in its place.
// Both forms of a fleet name (FLEET_X and MARVEEN_X) set and different: refuse to start, naming the variables only.
// Exit 78, as the PostgreSQL refusal does, so the units do not restart it. Otherwise the other form is copied for children.
try {
  mirrorFleetEnvForChildren()
} catch (err) {
  if (!(err instanceof FleetEnvConflictError)) throw err
  process.stderr.write(`${err.message}\n`)
  process.exit(78)
}
capturePgCredentials()
try {
  await assertPgOnlyEntryWithRetry('dashboard boot')
} catch (err) {
  const code = refusalExitCode(err)
  if (code === undefined) throw err
  process.stderr.write(`${(err as Error).message}\n`)
  process.exit(code)
}

await ensureConfigSnapshot()
await import('./main.js')
