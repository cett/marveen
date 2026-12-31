// The fleet environment names. Each name has a primary form, FLEET_<X>, and a legacy form, MARVEEN_<X>. Both are accepted.
// When both are set and their values differ, the process refuses to start. An empty value counts as set.
//
// This module imports nothing, so any reader can load it first. Every reader calls resolveFleetEnv(); no reader depends
// on the order in which modules load. Only the names listed in FLEET_ENV_SUFFIXES have a primary form. Other MARVEEN_
// names keep their own readers.
//
// Children: mirrorFleetEnvForChildren() copies the value to the other name in process.env, so a child process that reads
// either form sees it. It is called once at the process entry (src/index.ts), not by the readers.

export const FLEET_ENV_SUFFIXES = ['SCRIPTS_DIR', 'ENV', 'AGENT_TIMEOUT_MS', 'SANDBOX_FULL_BOOT'] as const
export type FleetEnvSuffix = (typeof FLEET_ENV_SUFFIXES)[number]

type EnvLike = Record<string, string | undefined>

/** Both forms of one name are set and differ. The message names the variables and never their values. */
export class FleetEnvConflictError extends Error {
  readonly names: readonly [string, string]

  constructor(primary: string, legacy: string) {
    super(`${primary} and ${legacy} are both set and differ: set only one of them (the process refuses to start)`)
    this.name = 'FleetEnvConflictError'
    this.names = [primary, legacy]
  }
}

export function fleetEnvNames(suffix: FleetEnvSuffix): { primary: string; legacy: string } {
  return { primary: `FLEET_${suffix}`, legacy: `MARVEEN_${suffix}` }
}

/** Throws FleetEnvConflictError for the first in-scope name whose two forms are both set and differ. */
export function assertFleetEnvConsistent(env: EnvLike = process.env): void {
  for (const suffix of FLEET_ENV_SUFFIXES) {
    const { primary, legacy } = fleetEnvNames(suffix)
    const p = env[primary]
    const l = env[legacy]
    if (p !== undefined && l !== undefined && p !== l) throw new FleetEnvConflictError(primary, legacy)
  }
}

/**
 * The effective value of one in-scope name: the primary form when set, else the legacy form, else undefined.
 * Refuses (throws) when both forms are set and differ. Pure: it does not change env.
 */
export function resolveFleetEnv(suffix: FleetEnvSuffix, env: EnvLike = process.env): string | undefined {
  assertFleetEnvConsistent(env)
  const { primary, legacy } = fleetEnvNames(suffix)
  return env[primary] ?? env[legacy]
}

/**
 * Copies a set value to the other form, in process.env, so child processes receive both names. Idempotent. Refuses
 * (throws) on a conflict. Call it once at the process entry, before any child is started.
 */
export function mirrorFleetEnvForChildren(env: EnvLike = process.env): void {
  assertFleetEnvConsistent(env)
  for (const suffix of FLEET_ENV_SUFFIXES) {
    const { primary, legacy } = fleetEnvNames(suffix)
    const value = env[primary] ?? env[legacy]
    if (value === undefined) continue
    env[primary] = value
    env[legacy] = value
  }
}
