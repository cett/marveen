// The entry check of the operator CLIs (scripts/agent-tokens.ts, dashboard-user.ts, regen-skills.ts, budget-alert-check.ts), as a
// function a thin script entry calls BEFORE it imports its body. The body imports config.ts, and on SQLite config.ts opens the
// SQLite file of the install (read-only, `fileMustExist`, but a read-only open of a WAL database can still create the
// -wal/-shm side files), so the refusal has to come first, not from inside the body.
//
// A leaf like db/pg/url.ts (it imports that and nothing of the application): safe to import before config.ts.
import { assertPgOnlyCliEntry, refusalExitCode } from './url.js'

/**
 * Passes silently when the CLI may run (a PostgreSQL URL resolves, or the caller named a store of its own, see
 * assertPgOnlyCliEntry). Otherwise prints the refusal on stderr and exits with its code (78): nothing was opened.
 * Any other error is rethrown, never swallowed.
 */
export function exitUnlessPgOnlyCliEntryAllowed(entry: string): void {
  try {
    assertPgOnlyCliEntry(entry)
  } catch (err) {
    const code = refusalExitCode(err)
    if (code === undefined) throw err
    process.stderr.write(`${(err as Error).message}\n`)
    process.exit(code)
  }
}
