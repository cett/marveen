// Per-launch secret files for agent sessions.
//
// A provider API key must never sit in the launch command line: tmux receives that command as one
// argv element, and `ps` shows it to every local user. Instead the launcher writes the vault value to
// a 0600 file under STORE_DIR/runtime-secrets, and the launch shell reads it with $(cat) and deletes the
// file in the same chain. Same idea as the fleet OAuth token file (FLEET_OAUTH_TOKEN_PATH).
//
// Lifetime: written right before `tmux new-session`, removed by the launch shell after the read, removed
// again when the tmux call itself fails, and removed on stop. A restart always writes it again, so no
// caller needs the file to outlive the first read.

import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'

export type RuntimeSecretSlot = 'api-key' | 'provider'
/** Whose launch the file belongs to: an agent id, or a worker session name. */
export type RuntimeSecretScope = { agent: string } | { worker: string }

const SLOTS: readonly RuntimeSecretSlot[] = ['api-key', 'provider']
// Same shape as an agent id or session name: no slash, no dot, so a name can never climb out of its directory.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/** Read on each call (not at import), so the store location is always the current one. */
export function runtimeSecretsDir(): string {
  return join(STORE_DIR, 'runtime-secrets')
}

// Local copy: this module sits below provider-dispatch.ts in the import graph.
function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function scopeDirAndName(scope: RuntimeSecretScope): { dir: string; name: string } {
  const kind = 'agent' in scope ? 'agent' : 'worker'
  const name = 'agent' in scope ? scope.agent : scope.worker
  if (!NAME_RE.test(name)) throw new Error('runtime-secret: invalid scope name')
  return { dir: join(runtimeSecretsDir(), kind), name }
}

/** The file for one slot of one scope. */
export function runtimeSecretPath(scope: RuntimeSecretScope, slot: RuntimeSecretSlot): string {
  if (!SLOTS.includes(slot)) throw new Error(`runtime-secret: unknown slot ${String(slot)}`)
  const { dir, name } = scopeDirAndName(scope)
  return join(dir, `${name}.${slot}`)
}

/**
 * Writes the raw value (no shell syntax) with mode 0600 in a 0700 directory. Overwrites a stale file.
 * The value is never logged; callers must not include it in error messages either.
 */
export function writeRuntimeSecret(scope: RuntimeSecretScope, slot: RuntimeSecretSlot, value: string): string {
  const path = runtimeSecretPath(scope, slot)
  const dir = join(path, '..')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  writeFileSync(path, value, { mode: 0o600 })
  // The mode argument applies only when the file is created; enforce it on overwrite as well.
  chmodSync(path, 0o600)
  return path
}

/** Removes every slot file of a scope. A missing file is not an error. */
export function removeRuntimeSecrets(scope: RuntimeSecretScope): void {
  for (const slot of SLOTS) {
    try {
      unlinkSync(runtimeSecretPath(scope, slot))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
}

/**
 * Shell fragment for the launch chain: read the file into an env var, then delete it. Ends with ` && ` so
 * it can be prepended to the rest of the launch command. The path is built from validated parts and
 * quoted, never assembled inside the shell.
 */
export function readAndRemoveSecretExport(varName: string, path: string): string {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(varName)) throw new Error('runtime-secret: invalid variable name')
  const quoted = shSingleQuote(path)
  return `export ${varName}="$(cat ${quoted})" && rm -f ${quoted} && `
}
