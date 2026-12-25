/**
 * The entry refusal of a credential-minting script that has NO read verb (scripts/dashboard-url.ts, scripts/remote-access-enroll.ts).
 * The dashboard-user and agent-tokens CLIs refuse only their mutating verbs; these two scripts do one thing, and that thing mints a
 * credential (a browser enrollment code signed with the operator token, an SSH key in authorized_keys plus a device admin token), so
 * a process that runs inside an agent session is refused at the entry point, BEFORE the body (config, the dashboard client, the
 * enrollment modules) is imported: exit 77, ONE stderr line, ONE audit row that names the script only. An owner terminal is unchanged.
 *
 * The signals and the named residuals are the ones of src/agent-session-guard.ts (the environment marker MARVEEN_AGENT_SESSION and the
 * agent-pane ancestry; MARVEEN_AGENT_ID is deliberately no signal). Fail direction as there: an unreadable process table is no signal.
 * The audit row is best effort: the stderr line is written FIRST and the exit code is 77 whether or not the row could be written (a
 * database that cannot be opened must not turn the refusal into a run).
 *
 * This module imports only agent-session-guard (node:child_process): nothing here opens the database or reads the config until the
 * refusal has been decided, and then only the audit path does.
 */
import { agentSessionGuard, realGuardDeps, type GuardDeps } from './agent-session-guard.js'

export interface EntryRefusalIo {
  stderr: (text: string) => void
  /** One audit row: the script name, nothing else (no argument, no key line, no path). */
  audit: (script: string) => Promise<void>
}

/** The audit row of the real run: the same system job and boot as the other break-glass CLIs (the serving pool on the
 *  application role, no migrate URL). Imported lazily: only a refusal gets here. */
async function auditToDatabase(script: string): Promise<void> {
  // the refusal prints ONE line: the database boot (migration and schema lines) is silenced, and stdout is never written
  process.env.LOG_LEVEL = 'silent'
  process.env.LOG_TO_STDERR = '1'
  const { ensureConfigSnapshot } = await import('./config-bootstrap.js')
  await ensureConfigSnapshot()
  const { resolvePgUrl } = await import('./db/pg/url.js')
  const { bootPgBackend, closePgBackend } = await import('./db/pg-boot.js')
  const { logConfigChange } = await import('./db.js')
  const { systemJob } = await import('./db/background-jobs.js')
  try {
    if (resolvePgUrl() !== undefined) await bootPgBackend({ migrateUrl: '' })
    else throw new Error('break-glass-entry-refusal: no PostgreSQL database is configured (MARVEEN_PG_URL)')
    await systemJob('break-glass-entry-refusal', () => logConfigChange('security.cli_refused', null, script, 'cli'))()
  } finally {
    await closePgBackend()
  }
}

const realIo: EntryRefusalIo = {
  stderr: (text) => { process.stderr.write(text) },
  audit: auditToDatabase,
}

/** The decision alone: the refusal reason, or undefined when the process may run. Pure (every input is in `guard`). */
export function entryRefusalFor(guard: GuardDeps): string | undefined {
  const verdict = agentSessionGuard(guard)
  return verdict.refuse ? verdict.reason : undefined
}

/**
 * Refuse the script when it runs inside an agent session. Returns 77 (the caller exits with it) after the one stderr line and the
 * audit attempt, or undefined when the script may run.
 */
export async function refuseScriptInAgentSession(
  script: string, guard: GuardDeps = realGuardDeps(), io: EntryRefusalIo = realIo,
): Promise<77 | undefined> {
  const reason = entryRefusalFor(guard)
  if (reason === undefined) return undefined
  io.stderr(`${script}: refused: ${reason}. Run it from a normal terminal.\n`)
  try {
    await io.audit(script)
  } catch {
    // the refusal stands without its audit row; the line above is already out
  }
  return 77
}
