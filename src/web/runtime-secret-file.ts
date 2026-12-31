// Per-launch secret files for agent sessions.
//
// A provider API key must never sit in the launch command line: tmux receives that command as one
// argv element, and `ps` shows it to every local user. Instead the launcher writes the vault value to
// a 0600 file under STORE_DIR/runtime-secrets, and the launch shell reads it with $(cat) and deletes the
// file in the same chain. Same idea as the fleet OAuth token file (FLEET_OAUTH_TOKEN_PATH).
//
// Every launch gets its own file name (a random token), so two starts of one agent never touch each
// other's file. The shell refuses to start when the file is missing or empty: no silent keyless launch.
//
// Lifetime: written right before `tmux new-session`, removed by the launch shell after the read, removed
// again by the launcher for its own files when the tmux call fails, removed on stop (every file of the
// scope), and swept at dashboard boot (before any agent or worker starts).

import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'

export type RuntimeSecretSlot = 'api-key' | 'provider'
/** Whose launch the file belongs to: an agent id, or a worker session name. */
export type RuntimeSecretScope = { agent: string } | { worker: string }

const SLOTS: readonly RuntimeSecretSlot[] = ['api-key', 'provider']
// Same shape as an agent id or session name: no slash, no dot, so a name can never climb out of its directory.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const TOKEN_RE = /^[0-9a-f]{16}$/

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

/** A fresh random token for one launch. The file name carries it, so no two launches share a file. */
export function newLaunchToken(): string {
  return randomBytes(8).toString('hex')
}

/** The file of one slot of one launch: `<scope>.<slot>.<token>` in the scope's directory. */
export function runtimeSecretPath(scope: RuntimeSecretScope, slot: RuntimeSecretSlot, token: string): string {
  if (!SLOTS.includes(slot)) throw new Error(`runtime-secret: unknown slot ${String(slot)}`)
  if (!TOKEN_RE.test(token)) throw new Error('runtime-secret: invalid launch token')
  const { dir, name } = scopeDirAndName(scope)
  return join(dir, `${name}.${slot}.${token}`)
}

/**
 * Writes the raw value (no shell syntax) with mode 0600 in a 0700 directory. The file is created exclusively,
 * so an existing file is never overwritten. The value is never logged; callers must not include it in error
 * messages either.
 */
export function writeRuntimeSecret(scope: RuntimeSecretScope, slot: RuntimeSecretSlot, token: string, value: string): string {
  const path = runtimeSecretPath(scope, slot, token)
  const dir = join(path, '..')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  writeFileSync(path, value, { mode: 0o600, flag: 'wx' })
  return path
}

/** Removes one file this launch wrote. A missing file is not an error, and no other file is touched. */
export function removeRuntimeSecretFile(path: string): void {
  try {
    unlinkSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

/**
 * Removes every key file of a scope: the launch files (`<scope>.<slot>.<token>`) and, from an earlier layout,
 * `<scope>.<slot>`. Other scopes are never matched, because scope names contain no dot.
 */
export function removeRuntimeSecrets(scope: RuntimeSecretScope): void {
  const { dir, name } = scopeDirAndName(scope)
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  const ownFile = new RegExp(`^${name}\\.(?:${SLOTS.join('|')})(?:\\.[0-9a-f]{16})?$`)
  for (const entry of entries) {
    if (ownFile.test(entry)) removeRuntimeSecretFile(join(dir, entry))
  }
}

/**
 * Boot sweep: removes every regular file left in runtimeSecretsDir()/agent and /worker. Called once at dashboard
 * start, before any agent or worker is launched, so a key file from a crashed launch cannot outlive the process
 * that wrote it. Touches nothing outside those two directories and never throws: failures are counted.
 */
export function sweepRuntimeSecrets(): { removed: number; failed: number } {
  let removed = 0
  let failed = 0
  for (const kind of ['agent', 'worker']) {
    const dir = join(runtimeSecretsDir(), kind)
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch (err) {
      // A directory that was never created holds nothing to sweep.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') failed++
      continue
    }
    for (const entry of entries) {
      const path = join(dir, entry)
      try {
        if (lstatSync(path).isFile()) {
          unlinkSync(path)
          removed++
        }
      } catch {
        failed++
      }
    }
  }
  return { removed, failed }
}

/**
 * Shell fragment for the launch chain: read the file into an env var, and only then export it and delete the
 * file. If the file is missing, unreadable or empty, the chain prints a message on stderr and ends the shell with
 * status 1, so the agent does not start keyless. Ends with ` && ` so it can be prepended to the rest of the
 * launch command. The path is built from validated parts and quoted, never assembled inside the shell.
 */
export function readAndRemoveSecretExport(varName: string, path: string): string {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(varName)) throw new Error('runtime-secret: invalid variable name')
  const quoted = shSingleQuote(path)
  const message = shSingleQuote(`${varName}: the runtime secret file is missing, unreadable or empty; the agent does not start`)
  return `${varName}="$(cat ${quoted} 2>/dev/null)" && [ -s ${quoted} ] && export ${varName} && rm -f ${quoted} || { echo ${message} >&2; exit 1; } && `
}
