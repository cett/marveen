import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Default worker home for an agent id. Derived from MAIN_AGENT_ID exactly like
 * the session name (WORKERHOME1): a sandbox or renamed install booted with its
 * own MAIN_AGENT_ID must never resolve to -- and write into -- the default
 * install's live worker config dir (the 2026-07-28 same-host sandbox boot
 * seeded credentials into the live default worker config dir this way).
 * An install that keeps the historical default id keeps the historical worker
 * path, so existing installs see no migration and their Keychain path-hash
 * (configDirKeychainService) is unchanged; any other id derives its own dir,
 * which hashes to its own Keychain service automatically.
 *
 * Lives in its own module so that agent-worker.ts and agent-process-config.ts
 * (the shared-roots consent stamp) resolve the same directory without a cycle.
 */
export function workerHomeFor(agentId: string, variant: 'slow' | 'fast'): string {
  return join(homedir(), `.${agentId}-worker${variant === 'fast' ? '-fast' : ''}`)
}
