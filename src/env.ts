import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicWriteFileSync } from './web/atomic-write.js'
import { errnoCode, type LayerRead } from './secret-resolver.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = join(__dirname, '..')

// CLAUDECLAW_ENV_DIR: test-only escape hatch so the suite can point .env
// reads/writes at a sandbox instead of the real repo root. Read at call
// time so beforeAll() wiring works even when env.ts is already in the
// module cache (production never sets it).
function resolveEnvRoot(): string {
  return process.env.CLAUDECLAW_ENV_DIR ?? PROJECT_ROOT
}

export function readEnvFile(keys?: string[]): Record<string, string> {
  const envPath = join(resolveEnvRoot(), '.env')
  let content: string
  try {
    content = readFileSync(envPath, 'utf-8')
  } catch {
    return {}
  }
  return parseEnvContent(content, keys)
}

/**
 * One key of the install's .env file, with the three states (G2d). Absent: the file does not exist, the key is not in it,
 * or its value is empty. Unreadable: any read error other than "the file does not exist" (EACCES, EISDIR, EIO, ...). The
 * error carries its errno code only, never the path or the content.
 */
export function readEnvFileLayer(key: string): LayerRead {
  let content: string
  try {
    content = readFileSync(join(resolveEnvRoot(), '.env'), 'utf-8')
  } catch (err) {
    const code = errnoCode(err)
    return code === 'ENOENT' ? { state: 'absent' } : { state: 'unreadable', code }
  }
  const value = parseEnvContent(content, [key])[key]?.trim()
  return value ? { state: 'found', value } : { state: 'absent' }
}

function parseEnvContent(content: string, keys?: string[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx === -1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    let value = trimmed.slice(eqIdx + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (keys && !keys.includes(key)) continue
    result[key] = value
  }
  return result
}

// Update (or append) the given keys in .env, preserving every other line,
// comment, and the original ordering. Used by fleet import to mirror the
// main-agent identity takeover into .env: the dashboard resolves identity via
// cfg() (system_config DB > .env), but the shell-side launchers -- most
// importantly scripts/channels.sh -- read MAIN_AGENT_ID / CHANNEL_PROVIDER
// DIRECTLY from .env. Without this mirror the dashboard shows the taken-over
// identity while channels.sh still launches `${old-id}-channels`, so the main
// agent comes up under the wrong identity (and the dashboard sees it as down).
//
// Values are written UNQUOTED: channels.sh parses with `cut -d= -f2-` and does
// no quote-stripping, so a quoted value would leak the quotes. Only non-empty
// string values are written; empty updates are a no-op (no file touch).
// A key must look like a variable name and a value must be one line: a line break in either would start a
// new .env line, i.e. let the caller write a key it did not name. Such an entry is skipped.
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const ENV_UNSAFE_VALUE_RE = /[\x00-\x1f\x7f\x85\u2028\u2029]/ // any control character or Unicode line separator

// True when `key=value` can be written as exactly one line that names only `key`. Shared with the writers
// that do not go through updateEnvFile, so they cannot be talked into a second, unintended line.
export function isSafeEnvEntry(key: string, value: string): boolean {
  return typeof key === 'string' && typeof value === 'string' && ENV_KEY_RE.test(key) && !ENV_UNSAFE_VALUE_RE.test(value)
}

export function updateEnvFile(updates: Record<string, string>): void {
  const envPath = join(resolveEnvRoot(), '.env')
  const entries = Object.entries(updates).filter(
    ([k, v]) => typeof v === 'string' && v.length > 0 && isSafeEnvEntry(k, v),
  )
  if (entries.length === 0) return

  // .env holds credentials (tokens, model overrides) -- keep it at 0600.
  // atomicWriteFileSync's tmp file defaults to the umask (0644) when no mode
  // is passed, and renameSync makes the target inherit that mode, silently
  // loosening an existing 0600 file on every write. Preserve the current
  // file's mode when it exists; default a brand-new .env to 0600.
  let content = ''
  let mode = 0o600
  try {
    content = readFileSync(envPath, 'utf-8')
    mode = statSync(envPath).mode & 0o777
  } catch {
    content = ''
  }

  const remaining = new Map(entries)
  const lines = content.length > 0 ? content.split('\n') : []
  const out = lines.map((line) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return line
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx === -1) return line
    const key = trimmed.slice(0, eqIdx).trim()
    if (!remaining.has(key)) return line
    const val = remaining.get(key)!
    remaining.delete(key)
    return `${key}=${val}`
  })

  // Append keys that were not already present.
  for (const [key, val] of remaining) {
    out.push(`${key}=${val}`)
  }

  atomicWriteFileSync(envPath, out.join('\n'), { mode })
}
