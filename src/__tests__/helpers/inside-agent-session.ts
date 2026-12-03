// The one place that decides whether an owner-only cell can run in this test process, and the process facts an in-process call
// uses when a cell tests the owner's behaviour.
//
// The break-glass CLIs (agent-tokens, dashboard-user) refuse their mutating verbs inside an agent session, by design (exit 77).
// A cell that spawns the real script with a mutating verb therefore cannot pass there. Such a cell is skipped by name, with the
// reason given by the caller, and the refusal cells in agent-session-guard.test.ts run in every session.
//
// A skip must never be silent in CI. If the CI environment variable is set AND this process is inside an agent session, the
// owner-only cells cannot run where they are supposed to, which is a configuration error: skipFor() throws at collection time
// instead of skipping.
import { agentSessionGuard, realGuardDeps, type GuardDeps } from '../../agent-session-guard.js'

/** True when this test process runs inside an agent session, where the break-glass CLIs refuse their mutating verbs. */
export const INSIDE_AGENT_SESSION: boolean = agentSessionGuard(realGuardDeps()).refuse

/**
 * The skip decision, as a pure function of the facts. Outside an agent session: false (run). Inside one outside CI: true (skip).
 * Inside one with CI set: throws, a configuration error. The caller names the reason in the error.
 */
export function skipFor(inside: boolean, ci: boolean, reason: string): boolean {
  if (!inside) return false
  if (ci) {
    throw new Error(`${reason}: CI is set and this process runs inside an agent session, so the owner-only cells cannot run here. `
      + 'Configuration error, not a skip: run the suite from a normal terminal or the CI runner.')
  }
  return true
}

/** The skip flag of this process: skipFor() with the real inside-session fact and the CI environment variable. */
export function skipOwnerOnlyCell(reason: string): boolean {
  return skipFor(INSIDE_AGENT_SESSION, Boolean(process.env.CI), reason)
}

/**
 * The process facts of an owner's shell: no marker, no ancestor, no pane. An in-process call that tests the owner's behaviour
 * passes this as the guard, so it runs the same way inside an agent session as in a normal terminal.
 */
export const OWNER_PROCESS_FACTS: GuardDeps = {
  env: {},
  pid: process.pid,
  proc: () => undefined,
  panes: () => [],
}
