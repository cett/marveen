// The one place that decides whether an owner-only cell can run in this process.
//
// The break-glass CLIs (agent-tokens, dashboard-user) refuse their mutating verbs inside an agent session, by design (exit 77).
// A cell that spawns the real script with a mutating verb therefore cannot pass there. Such a cell is skipped by name, with the
// reason given by the caller, and the refusal cells in agent-session-guard.test.ts run in every session.
//
// A skip must never be silent in CI. If the CI environment variable is set AND this process is inside an agent session, the
// owner-only cells cannot run where they are supposed to, which is a configuration error: skipOwnerOnlyCell() throws at
// collection time instead of skipping.
import { agentSessionGuard, realGuardDeps } from '../../agent-session-guard.js'

/** True when this test process runs inside an agent session, where the break-glass CLIs refuse their mutating verbs. */
export const INSIDE_AGENT_SESSION: boolean = agentSessionGuard(realGuardDeps()).refuse

/**
 * The skip flag for a cell that spawns a break-glass CLI with a mutating verb. Returns true (skip) only inside an agent session
 * outside CI. Throws when CI is set and the guard refuses here: that is a configuration error, not a skip.
 */
export function skipOwnerOnlyCell(reason: string): boolean {
  if (!INSIDE_AGENT_SESSION) return false
  if (process.env.CI) {
    throw new Error(`${reason}: CI is set and this process runs inside an agent session, so the owner-only cells cannot run here. `
      + 'Configuration error, not a skip: run the suite from a normal terminal or the CI runner.')
  }
  return true
}
