import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

// Docker Swarm / k8s secret-mount base directory.
// Override with SECRET_MOUNT_DIR in tests or non-standard deployments.
// Default matches both Docker secrets (/run/secrets) and k8s projected volumes.
const SECRET_MOUNT_CONFIGURED = process.env['SECRET_MOUNT_DIR'] !== undefined
const SECRET_DIR = (process.env['SECRET_MOUNT_DIR'] ?? '/run/secrets').replace(/\/+$/, '')

/**
 * One layer's answer for one key, with three states (G2d):
 *  - found: a non-empty value was read;
 *  - absent: nothing is there (the file or the directory is missing as described below, or the file is empty);
 *  - unreadable: the layer exists or should exist, and reading it failed. `code` is the errno code only, never a path
 *    and never content.
 */
export type LayerRead =
  | { state: 'found'; value: string }
  | { state: 'absent' }
  | { state: 'unreadable'; code: string }

/** The errno code of a read error (ENOENT, EACCES, ...), or UNKNOWN when the error carries none. Safe to log. */
export function errnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'UNKNOWN'
}

/**
 * Read one key from the secret mount, with the three states.
 *
 * The key file missing while its mount directory exists is ABSENT (the layer has no value for this key). A missing mount
 * directory is UNREADABLE when the operator configured the mount (SECRET_MOUNT_DIR is set): the mount is not ready, and the
 * lower layers must not answer for it. With no configured mount at all (the default /run/secrets on a machine that never
 * mounts secrets) the missing directory is simply ABSENT, so the .env layer answers as it always did.
 * Any other read error (EACCES, EPERM, EIO, EISDIR, ELOOP, ENOTDIR, ...) is UNREADABLE.
 *
 * Uses readFileSync with try/catch rather than existsSync + read to avoid the TOCTOU race between the existence check and the read.
 */
export function readSecretLayer(key: string): LayerRead {
  // A configured mount whose directory is empty (SECRET_MOUNT_DIR set to "" or to "/") would read the key from the working
  // directory: fail closed instead, the same as a mount that is not ready.
  if (SECRET_MOUNT_CONFIGURED && SECRET_DIR === '') return { state: 'unreadable', code: 'EMPTY_MOUNT_DIR' }
  try {
    const val = readFileSync(join(SECRET_DIR, key), 'utf-8').trim()
    return val.length > 0 ? { state: 'found', value: val } : { state: 'absent' }
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') return { state: 'unreadable', code: errnoCode(err) }
  }
  try {
    return statSync(SECRET_DIR).isDirectory() ? { state: 'absent' } : { state: 'unreadable', code: 'ENOTDIR' }
  } catch (err) {
    const code = errnoCode(err)
    if (code === 'ENOENT' && !SECRET_MOUNT_CONFIGURED) return { state: 'absent' }
    return { state: 'unreadable', code }
  }
}

/**
 * Read a secret from the filesystem secret-mount directory, for the callers that do not need the three states (the
 * config snapshot's secret lookups). Returns the trimmed file content, or undefined when the layer does not answer
 * (absent or unreadable), so callers fall back to the next layer -- .env or registry default.
 */
export function resolveSecret(key: string): string | undefined {
  const layer = readSecretLayer(key)
  return layer.state === 'found' ? layer.value : undefined
}
