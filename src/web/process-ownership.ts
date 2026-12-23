// Whose process is it? The one rule every process reaper of this install asks before it sends a signal
// (channel-poller-reap.ts, and scripts/channels.sh through reap-own-cli.ts).
//
// A process is ours only when BOTH hold:
//   1. socket (always): the socket path of its TMUX variable is the socket of OUR tmux server;
//   2. home: its <PROVIDER>_STATE_DIR is exactly a channel state dir of this install (no prefix or substring match).
//      A process that HAS a state dir is judged by it alone. Only one with none at all (the main channels session, which
//      is launched without it) may be ours by MARVEEN_INSTALL_ROOT, the marker every main launch path sets. Children
//      inherit the marker, which is why it never outranks the socket or a state dir.
// Anything that cannot be established (environment not readable, a variable missing or ambiguous, the socket query
// failed) is "unknown", and a reaper treats unknown like foreign: no signal is sent. A leftover that stays alive costs
// a 409 loop; a signal sent to another install stops its agents.
//
// The environment of another process holds tokens. Only the three kinds of value above are ever taken out of it; the raw
// text is never returned, stored, logged or put into an error.
//
// A leaf module: no logger, no config (the shell path runs it in a small CLI whose stdout is a contract).

import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'

/** The channel providers with a state dir variable. `whatsapp` exists in channels.sh only. */
export const STATE_DIR_PROVIDERS = ['telegram', 'slack', 'discord', 'googlechat', 'teams', 'whatsapp'] as const

/** The marker of the main agent's launch paths: the real path of the install it belongs to. */
export const INSTALL_ROOT_ENV = 'MARVEEN_INSTALL_ROOT'

export function stateDirVar(provider: string): string {
  return `${provider.toUpperCase()}_STATE_DIR`
}

/** The only values taken out of another process' environment. A key that is absent is not set. */
export type ProcessIdentity = Record<string, string>

/** The value of a key that occurs more than once. Not the same as absent: the identity cannot be judged then. A NUL
 *  cannot be part of an environment value, so no real value equals it. */
export const AMBIGUOUS = '\0ambiguous'

const IDENTITY_KEYS = ['TMUX', INSTALL_ROOT_ENV, ...STATE_DIR_PROVIDERS.map(stateDirVar)]

export interface OwnershipDeps {
  platform: NodeJS.Platform
  /** Runs a binary with an argument vector (no shell) and returns its stdout; throws on a non-zero exit. `env` is added
   *  to the environment of the call. */
  run: (file: string, args: string[], env?: Record<string, string>) => string
  readFile: (path: string) => string
  realpath: (path: string) => string
}

export const realOwnershipDeps: OwnershipDeps = {
  platform: process.platform,
  run: (file, args, env) => execFileSync(file, args, {
    timeout: 5000, encoding: 'utf-8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...env },
  }),
  readFile: (path) => readFileSync(path, 'utf-8'),
  realpath: (path) => realpathSync(path),
}

/**
 * What a `ps` call that reads another process' environment adds to its own. macOS `ps` escapes non-ASCII values without a
 * UTF-8 locale, so an accented install path would never match. Elsewhere nothing is forced: a locale that is not
 * installed there would turn a working one into the C locale.
 */
export function psLocale(platform: NodeJS.Platform): Record<string, string> {
  return platform === 'darwin' ? { LC_ALL: 'en_US.UTF-8' } : {}
}

// --- reading the identity ---------------------------------------------------------------------------------------

/** Linux: /proc/<pid>/environ is NUL separated, so every entry is exact. A repeated key is ambiguous. */
export function parseEnviron(environ: string): ProcessIdentity {
  const found: ProcessIdentity = {}
  for (const entry of environ.split('\0')) {
    const eq = entry.indexOf('=')
    if (eq <= 0) continue
    const key = entry.slice(0, eq)
    if (!IDENTITY_KEYS.includes(key)) continue
    found[key] = key in found ? AMBIGUOUS : entry.slice(eq + 1)
  }
  return found
}

/**
 * macOS: `ps eww` prints the argv and then the environment, space separated. The argv is cut off first (it is what
 * `ps -ww` without `e` prints), so a `TMUX=` written on a command line never poses as a variable. A value runs to the
 * next ` NAME=`, so a path with spaces stays whole. A key that occurs more than once is marked AMBIGUOUS.
 * Returns undefined when there is no environment to read (another user's process, or the two reads disagree).
 */
export function parsePsEnv(withEnv: string, argvOnly: string): ProcessIdentity | undefined {
  const argv = argvOnly.replace(/\n+$/, '')
  const full = withEnv.replace(/\n+$/, '')
  if (!argv || !full.startsWith(`${argv} `)) return undefined
  const env = full.slice(argv.length)
  const found: ProcessIdentity = {}
  for (const key of IDENTITY_KEYS) {
    const starts: number[] = []
    const needle = ` ${key}=`
    for (let at = env.indexOf(needle); at >= 0; at = env.indexOf(needle, at + 1)) starts.push(at + needle.length)
    if (starts.length === 0) continue
    if (starts.length > 1) {
      found[key] = AMBIGUOUS
      continue
    }
    const rest = env.slice(starts[0])
    const next = / [A-Za-z_][A-Za-z0-9_]*=/.exec(rest)
    found[key] = next ? rest.slice(0, next.index) : rest
  }
  return found
}

/** undefined = the environment could not be read. */
export function readProcessIdentity(pid: number, deps: OwnershipDeps = realOwnershipDeps): ProcessIdentity | undefined {
  try {
    if (deps.platform === 'linux') return parseEnviron(deps.readFile(`/proc/${pid}/environ`))
    const locale = psLocale(deps.platform)
    const argvOnly = deps.run('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], locale)
    const withEnv = deps.run('/bin/ps', ['eww', '-o', 'command=', '-p', String(pid)], locale)
    return parsePsEnv(withEnv, argvOnly)
  } catch {
    // The error of a failed `ps eww` may carry its output, that is, the environment: it is dropped, not reported.
    return undefined
  }
}

// --- the rule ---------------------------------------------------------------------------------------------------

/** Which channel state dirs count as home for the reaper that asks. */
export type Home =
  /** Any channel state dir of this install: the main one or one of an agent under <root>/agents/. */
  | { kind: 'install'; projectRoot: string }
  /** Exactly one state dir, for a reaper that works on one agent. `mainOfRoot` is set when that agent is the MAIN one:
   *  then a process with no state dir at all is at home by the marker of this install. */
  | { kind: 'dir'; envVar: string; stateDir: string; mainOfRoot?: string }

export type Verdict = 'own' | 'foreign' | 'unknown'

function isInstallStateDir(value: string, provider: string, projectRoot: string): boolean {
  if (value === join(projectRoot, '.claude', 'channels', provider)) return true
  const agents = join(projectRoot, 'agents') + sep
  if (!value.startsWith(agents)) return false
  const name = value.slice(agents.length).split(sep)[0] ?? ''
  // join() collapses `.` and `..`, so a name of that kind cannot compare equal
  return name !== '' && value === join(projectRoot, 'agents', name, '.claude', 'channels', provider)
}

function tryRealpath(path: string, realpath: OwnershipDeps['realpath']): string | undefined {
  try {
    return realpath(path)
  } catch {
    return undefined
  }
}

/** `/tmp/...` and `/private/tmp/...` name one socket. The directory is resolved: the socket file itself may be gone. */
function canonicalSocket(path: string, realpath: OwnershipDeps['realpath']): string | undefined {
  const dir = tryRealpath(dirname(path), realpath)
  return dir === undefined ? undefined : join(dir, basename(path))
}

/** Pure: the verdict for one identity. `mySocket` is the answer of the own tmux server, undefined when it gave none. */
export function judgeOwnership(
  identity: ProcessIdentity | undefined,
  mySocket: string | undefined,
  home: Home,
  realpath: OwnershipDeps['realpath'],
): Verdict {
  if (identity === undefined || !mySocket) return 'unknown'
  // a doubled state dir must not read as "no state dir", or the marker would decide for it
  if (Object.values(identity).includes(AMBIGUOUS)) return 'unknown'
  const theirSocket = (identity['TMUX'] ?? '').split(',')[0]
  if (!theirSocket) return 'unknown'
  const mine = canonicalSocket(mySocket, realpath)
  const theirs = canonicalSocket(theirSocket, realpath)
  if (mine === undefined || theirs === undefined) return 'unknown'
  if (mine !== theirs) return 'foreign'

  // an empty state dir variable is still one: the marker does not get to decide for such a process
  const stateDirs = STATE_DIR_PROVIDERS.filter((p) => identity[stateDirVar(p)] !== undefined)
  if (stateDirs.length === 0) {
    const root = home.kind === 'install' ? home.projectRoot : home.mainOfRoot
    const marker = identity[INSTALL_ROOT_ENV]
    if (!marker) return 'unknown'
    if (root === undefined) return 'foreign'
    const realRoot = tryRealpath(root, realpath)
    if (realRoot === undefined) return 'unknown'
    return marker === realRoot ? 'own' : 'foreign'
  }
  if (home.kind === 'dir') {
    return identity[home.envVar] === home.stateDir ? 'own' : 'foreign'
  }
  return stateDirs.some((p) => isInstallStateDir(identity[stateDirVar(p)]!, p, home.projectRoot)) ? 'own' : 'foreign'
}

/**
 * The socket path of the tmux server this process talks to. `start-server` in the same call makes the answer the same
 * when no session is left (the case right after the last session was killed); such a server exits again at once.
 */
export function ownTmuxSocket(tmuxPath: string, deps: OwnershipDeps = realOwnershipDeps): string | undefined {
  try {
    return deps.run(tmuxPath, ['start-server', ';', 'display-message', '-p', '#{socket_path}']).trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * The pids of `pids` that are provably ours. Every pid that cannot be judged is reported once through `onUnknown`
 * (the pid only) and left out.
 */
export function ownPids(
  pids: number[],
  home: Home,
  opts: { tmuxPath: string; onUnknown: (pid: number) => void; deps?: OwnershipDeps },
): number[] {
  if (pids.length === 0) return []
  const deps = opts.deps ?? realOwnershipDeps
  const socket = ownTmuxSocket(opts.tmuxPath, deps)
  return pids.filter((pid) => {
    const verdict = judgeOwnership(socket ? readProcessIdentity(pid, deps) : undefined, socket, home, deps.realpath)
    if (verdict === 'unknown') opts.onUnknown(pid)
    return verdict === 'own'
  })
}
