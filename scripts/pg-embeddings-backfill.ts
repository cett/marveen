// Fills the missing search vectors on PostgreSQL: an operator command (src/db/embeddings-backfill.ts says what it fills).
//
//   tsx scripts/with-config.ts pg-embeddings-backfill
//
// It boots the serving backend with the app URL (MARVEEN_PG_URL), the same role the dashboard runs as, and never changes the
// schema. It goes through the with-config runner: config.ts reads the system_config snapshot at import time, and the runner
// loads it before this file is imported. The URL is never printed; the report holds counts only, and the runner sends the log
// lines to stderr (with-config.ts).
// Exit codes: 0 done (also when the embedder left rows pending), 2 usage or connection error.

import { resolvePgUrl } from '../src/db/pg/url.js'
import { bootPgBackend, closePgBackend, sanitizeError } from '../src/db/pg-boot.js'
import { runEmbeddingsStage } from '../src/db/embeddings-backfill.js'

const USAGE = 'usage: pg-embeddings-backfill.ts (no arguments)\n'

async function main(args: string[]): Promise<number> {
  // no argument is known: a mistyped flag (a wished-for dry run) must not start a run that writes
  if (args.length > 0) {
    process.stderr.write(USAGE)
    return 2
  }
  const appUrl = resolvePgUrl()
  if (!appUrl) {
    process.stderr.write('embeddings: MARVEEN_PG_URL is not set (the app role of the database)\n')
    return 2
  }
  try {
    // migrateUrl '' : the boot only checks that the schema is current; this command never changes it
    await bootPgBackend({ migrateUrl: '' })
    const report = await runEmbeddingsStage()
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    return 0
  } catch (err) {
    process.stderr.write(`embeddings: ${sanitizeError(err, appUrl).message}\n`)
    return 2
  } finally {
    await closePgBackend().catch(() => undefined)
  }
}

// main() catches what a run can throw; this is the last net, and a raw rejection is never printed (it could quote the URL).
// exitCode, not exit(): the report on a piped stdout is flushed before the process ends.
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  () => {
    process.stderr.write('embeddings: the run failed before it could start\n')
    process.exitCode = 2
  },
)
