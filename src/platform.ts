import { execSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { readEnvFile } from './env.js'
import { resolveFleetEnv } from './fleet-env.js'

export type PlatformType = 'macos' | 'linux-server' | 'linux-gui'

function detect(): PlatformType {
  const override = resolveFleetEnv('ENV')
  if (override === 'macos' || override === 'linux-server' || override === 'linux-gui') return override
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'linux') {
    const hasDisplay = !!(process.env['DISPLAY'] || process.env['WAYLAND_DISPLAY'] || process.env['XDG_SESSION_TYPE'])
    return hasDisplay ? 'linux-gui' : 'linux-server'
  }
  return 'linux-server'
}

export const PLATFORM: PlatformType = detect()

// Standard install locations probed when `which` cannot resolve a binary. A
// transient PATH gap is the failure this guards against: the 04:00 auto-update
// finalizer restarts the dashboard with only NODE_PIN_DIR prepended to PATH, so
// /opt/homebrew/bin (where `claude` and `tmux` live) is briefly absent and
// `which claude` fails -- even though the binary is present on disk. Probing
// these dirs recovers the real path instead of hard-failing.
// The user-level dirs cover the two most common `claude` install locations
// (native installer -> ~/.local/bin, bun -> ~/.bun/bin) -- exactly the layout
// on bootcamp/AVX-fallback boxes, which would otherwise still hard-fail during
// a PATH gap (#632 follow-up).
const KNOWN_BIN_DIRS = [
  join(homedir(), '.local', 'bin'),
  join(homedir(), '.bun', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
]

// Resolve a binary to an absolute path, or null if it cannot be found on PATH
// or in any known install dir. Never throws for a missing binary (only for an
// invalid name), so callers can decide whether absence is fatal.
export function tryResolveFromPath(name: string): string | null {
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new Error('Invalid binary name: ' + name)
  try {
    return execSync(`which ${name}`, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    for (const dir of KNOWN_BIN_DIRS) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
    return null
  }
}

export function resolveFromPath(name: string): string {
  const resolved = tryResolveFromPath(name)
  if (!resolved) throw new Error(`Required binary not found on PATH: ${name}`)
  return resolved
}

// Lazy, memoised binary resolver. Unlike a module-level `resolveFromPath(...)`
// const -- which throws at IMPORT time and takes the whole dashboard (and the
// scheduler that lives in it) down if the binary is transiently unresolvable --
// this defers resolution to first use. A boot that happens during a PATH gap
// therefore succeeds; only the first actual use of the binary can throw, and
// that call site can handle it. The resolved path is cached after the first
// successful lookup.
//
// `recorded` is the location the installer wrote down (a TMUX_BIN value in .env): it wins when it is an absolute
// path that still exists. It is checked on every call, so a binary that moved falls back to the search below and
// a recorded value that is gone never sticks. No recorded value, or a stale one: the search (`which`, then the
// known install dirs); a binary that is nowhere throws the explicit error of resolveFromPath.
export function makeLazyBinResolver(name: string, opts: { recorded?: () => string | undefined } = {}): () => string {
  let cached: string | null = null
  return () => {
    const recorded = opts.recorded?.()
    if (recorded && isAbsolute(recorded) && existsSync(recorded)) return recorded
    if (cached === null) cached = resolveFromPath(name)
    return cached
  }
}

/**
 * The tmux binary: the location recorded at install time (TMUX_BIN), else the lazy search.
 * The installer writes the value to .env, which readEnvFile reads but never copies into process.env (the dashboard
 * process starts with a bare launchd environment), so the process environment is asked first and .env second.
 */
export const tmuxBin = makeLazyBinResolver('tmux', {
  recorded: () => process.env['TMUX_BIN'] || readEnvFile(['TMUX_BIN'])['TMUX_BIN'] || undefined,
})
