// The launched entry of the channel coordinator (launchd runs dist/channel-coordinator.js with KeepAlive; the unit names this
// path and is unchanged). It is the bootstrap: on a PostgreSQL install it loads the system_config snapshot BEFORE the body
// (channel-coordinator-main.ts) is imported, because config.ts reads its overrides when it evaluates. An install on SQLite
// skips the snapshot and starts as before.
//
// This file imports nothing that imports config.ts (config-bootstrap.ts, logger.ts, the URL and snapshot modules only). A
// static import of the body here would evaluate config.ts before the snapshot is set.
//
// The entry guard lives here: the body does not run itself when imported (tests import it), the bootstrap runs its main().
import { pathToFileURL } from 'node:url'
import { ensureConfigSnapshot } from './config-bootstrap.js'
import { assertPgOnlyEntryWithRetry, capturePgCredentials, refusalExitCode } from './db/pg/url.js'
import { logger } from './logger.js'

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // PostgreSQL-only build: with no URL the coordinator refuses before config.ts is evaluated (it would open an existing SQLite
  // file read-only) and before any database exists. Exit 78 = refused on purpose (launchd restarts it anyway, the log says so).
  // An unreadable layer is waited for (about 30 s), then exit 75; the lower layers are never read in its place.
  capturePgCredentials()
  try {
    await assertPgOnlyEntryWithRetry('channel coordinator')
  } catch (err) {
    const code = refusalExitCode(err)
    if (code === undefined) throw err
    process.stderr.write(`${(err as Error).message}\n`)
    process.exit(code)
  }
  try {
    await ensureConfigSnapshot()
  } catch (err) {
    logger.error({ err }, 'channel-coordinator: snapshot step failed, exiting before the poller starts')
    process.exit(1)
  }
  const body = await import('./channel-coordinator-main.js')
  body.main().catch((err: unknown) => {
    const refused = refusalExitCode(err)
    logger.error({ err }, refused === undefined ? 'channel-coordinator: crashed' : 'channel-coordinator: refused to boot')
    body.releaseLock()
    process.exit(refused ?? 1)
  })
}
