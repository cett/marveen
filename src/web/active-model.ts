import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

// Claude Code writes one .jsonl session log per session under
// ~/.claude/projects/<encoded-working-dir>/. Every assistant turn carries the
// model id that answered it. We use that to surface the *live* running model
// (vs. the configured value in agent-config.json), so the dashboard can show
// what the running process is actually using, including across restarts.
//
// When an agent is launched with --continue, Claude Code appends to the same
// session jsonl across restarts, so the latest "model" field may reflect a
// pre-restart turn rather than the freshly-spawned process. Callers that know
// when the current session started should pass sinceUnixSec; we then ignore
// any line whose own timestamp predates that, leaving the caller to fall back
// to the configured model until the new session writes its first turn.
const cache = new Map<string, { value: string | null; expiresAt: number }>()
const TTL_MS = 3000

// Resolve the session-log directory Claude Code writes for a working dir.
// Logs live under <config-root>/projects/<encoded-working-dir>/, where the
// config root is ~/.claude by default but an alternate one when the agent was
// launched with CLAUDE_CONFIG_DIR. Pass that absolute config root as configDir
// so we read the right project dir for agents on a non-default config.
export function projectsDirFor(workingDir: string, configDir?: string, homeDirOverride?: string): string {
  const base = configDir ?? join(homeDirOverride ?? homedir(), '.claude')
  const encoded = workingDir.replace(/[/.]/g, '-')
  return join(base, 'projects', encoded)
}

// The readings of ONE transcript entry, shared by the synchronous readers below and the asynchronous tail reader.

/** The model that answered this entry, or null (not an assistant turn, or a synthetic `<...>` model). */
function modelOfEntry(entry: unknown): string | null {
  const model = (entry as { message?: { model?: unknown } } | null)?.message?.model
  return typeof model === 'string' && !model.startsWith('<') ? model : null
}

/** The context size recorded by this entry (input + cache read + cache creation), 0 when it records none. */
function contextTokensOfEntry(entry: unknown): number {
  const u = (entry as { message?: { usage?: Record<string, unknown> } } | null)?.message?.usage
  if (!u || typeof u !== 'object') return 0
  return (Number(u.input_tokens) || 0)
    + (Number(u.cache_read_input_tokens) || 0)
    + (Number(u.cache_creation_input_tokens) || 0)
}

/** Whole seconds of the entry's own timestamp, or null when it has none. */
function unixSecOfEntry(entry: unknown): number | null {
  const ts = (entry as { timestamp?: unknown } | null)?.timestamp
  if (typeof ts !== 'string') return null
  const sec = Math.floor(new Date(ts).getTime() / 1000)
  return Number.isFinite(sec) ? sec : null
}

export function readActiveModelFromProjectDir(workingDir: string, sinceUnixSec?: number, configDir?: string): string | null {
  const now = Date.now()
  const cacheKey = `${workingDir}:${sinceUnixSec ?? ''}:${configDir ?? ''}`
  const cached = cache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.value
  let value: string | null = null
  try {
    const dir = projectsDirFor(workingDir, configDir)
    if (!existsSync(dir)) {
      cache.set(cacheKey, { value: null, expiresAt: now + TTL_MS })
      return null
    }
    const jsonls = readdirSync(dir)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => ({ f, mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    if (jsonls.length === 0) {
      cache.set(cacheKey, { value: null, expiresAt: now + TTL_MS })
      return null
    }
    const content = readFileSync(join(dir, jsonls[0].f), 'utf-8')
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (!line) continue
      try {
        const entry = JSON.parse(line)
        const model = modelOfEntry(entry)
        if (model === null) continue
        if (sinceUnixSec !== undefined) {
          const lineUnix = unixSecOfEntry(entry)
          if (lineUnix === null || lineUnix < sinceUnixSec) continue
        }
        value = model
        break
      } catch { /* skip malformed JSON line */ }
    }
  } catch { /* fall through */ }
  cache.set(cacheKey, { value, expiresAt: now + TTL_MS })
  return value
}

export interface ContextTokensReading {
  /** Tokens, or null when the context cannot be measured. */
  tokens: number | null
  /** Why `tokens` is null (diagnostic, shown in the gate's alert); null when measured. */
  unmeasurableReason: string | null
}

const ctxCache = new Map<string, { value: ContextTokensReading; expiresAt: number }>()

// Current context size of the live session, in tokens. Claude Code records a
// `usage` object on each assistant turn; the context that gets re-read every
// turn is input_tokens + cache_read_input_tokens + cache_creation_input_tokens
// (output_tokens is the new reply, not context). We scan the newest transcript
// from the end for the last turn carrying a usage and sum those three. Returns
// null when there is no transcript / no usage yet (fresh session). This is what
// the dashboard surfaces so the operator can see a session growing heavy and
// decide to restart it.
//
// `opts.sessionStartMs` (the live claude process's start time) pins the reading
// to the ACTIVE session: a transcript last written before that moment belongs
// to a previous session, so it is not this session's context -- a freshly
// restarted session has no transcript of its own until its first turn, and
// without the pin the newest file is the OLD session's, whose 400k+ reading
// made the gate see a huge context in a brand-new session. A session with no
// transcript of its own yet has accumulated nothing: 0, not null (null means
// "cannot measure", which the gate fail-closes on and eventually alerts about).
//
// The same holds once the session HAS a transcript but it carries no usage line
// yet (the first turn is still running, or only non-assistant lines so far):
// pinned to the active session that is 0 too. null stays reserved for what is
// genuinely unreadable -- missing project dir, a read error, or a non-empty
// transcript in which no line parses. Without a session start the newest file
// cannot be attributed to the live session, so there "no usage" stays null.
export function readContextTokensFromProjectDir(
  workingDir: string,
  configDir?: string,
  opts: { sessionStartMs?: number | null } = {},
): number | null {
  return readContextTokensDetailed(workingDir, configDir, opts).tokens
}

/** Same measurement as readContextTokensFromProjectDir, plus why it is null. */
export function readContextTokensDetailed(
  workingDir: string,
  configDir?: string,
  opts: { sessionStartMs?: number | null } = {},
): ContextTokensReading {
  const now = Date.now()
  const sessionStartMs = opts.sessionStartMs ?? null
  const cacheKey = `${workingDir}:${configDir ?? ''}:${sessionStartMs ?? ''}`
  const cached = ctxCache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.value
  let value: ContextTokensReading
  try {
    value = measureContext(workingDir, configDir, sessionStartMs)
  } catch (err) {
    value = { tokens: null, unmeasurableReason: `transcript read error: ${err instanceof Error ? err.message : String(err)}` }
  }
  ctxCache.set(cacheKey, { value, expiresAt: now + TTL_MS })
  return value
}

function measureContext(workingDir: string, configDir: string | undefined, sessionStartMs: number | null): ContextTokensReading {
  const unmeasurable = (reason: string): ContextTokensReading => ({ tokens: null, unmeasurableReason: reason })
  const dir = projectsDirFor(workingDir, configDir)
  if (!existsSync(dir)) return unmeasurable(`transcript directory missing (${dir})`)
  const jsonls = readdirSync(dir)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => ({ f, mtime: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  if (sessionStartMs !== null && (jsonls.length === 0 || jsonls[0].mtime < sessionStartMs)) {
    return { tokens: 0, unmeasurableReason: null }
  }
  if (jsonls.length === 0) return unmeasurable('no transcript file in the project directory')
  const lines = readFileSync(join(dir, jsonls[0].f), 'utf-8').split('\n')
  let nonEmpty = 0
  let parsed = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    nonEmpty++
    try {
      const entry = JSON.parse(line)
      parsed++
      // A compaction written after the last usage line ends the reading. Until the next turn's usage the session holds
      // the compacted context, so the boundary's postTokens is its size, or null (unmeasurable) when it has none. The
      // pre-compaction usage would read near 100% against the compaction point the same boundary sets.
      if (entry?.type === 'system' && entry?.subtype === 'compact_boundary') {
        const post = Number(entry?.compactMetadata?.postTokens)
        return Number.isFinite(post) && post > 0
          ? { tokens: post, unmeasurableReason: null }
          : unmeasurable('compaction boundary without postTokens')
      }
      const total = contextTokensOfEntry(entry)
      if (total > 0) return { tokens: total, unmeasurableReason: null }
    } catch { /* skip malformed JSON line */ }
  }
  if (nonEmpty > 0 && parsed === 0) return unmeasurable(`newest transcript ${jsonls[0].f} is not parseable`)
  // The newest transcript is readable but holds no usage line.
  if (sessionStartMs !== null) return { tokens: 0, unmeasurableReason: null }
  return unmeasurable('newest transcript has no usage line and the session start is unknown')
}

/**
 * Wall-clock mtime (ms) of the newest transcript for a working dir, or null
 * when there is none (fresh session, unreadable dir, agent on a remote host).
 *
 * This is the cheapest "when did this session last do anything" signal, and
 * the honest one: Claude Code appends to the jsonl on every turn, so the
 * file's mtime is written BY the session, outside the dashboard process. A
 * clock kept in dashboard memory dies with the dashboard, and a
 * count-the-sweeps streak measures the sweep interval rather than the agent.
 * Neither survives a restart; this does.
 *
 * What it does NOT measure: whether the agent is working right now. A single
 * long tool call (a 30-minute Bash, a subagent) appends nothing while it runs,
 * so the transcript goes quiet while real work is in flight. Callers must pair
 * this with a live-work signal -- the guard uses paneIdle -- and never treat a
 * stale mtime on its own as "finished".
 *
 * The mtime is already computed inside readContextTokensFromProjectDir to pick
 * the newest file; this exposes it rather than recomputing the selection
 * differently, so the two always describe the SAME transcript.
 */
export function readTranscriptMtimeFromProjectDir(workingDir: string, configDir?: string): number | null {
  try {
    const dir = projectsDirFor(workingDir, configDir)
    if (!existsSync(dir)) return null
    let newest: number | null = null
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue
      const m = statSync(join(dir, f)).mtimeMs
      if (newest === null || m > newest) newest = m
    }
    return newest
  } catch { return null }
}

// ── Asynchronous tail reader (live view) ─────────────────────────────────────
//
// The synchronous readers above load the whole transcript. A long session's file is tens of megabytes, and a caller
// that reads every agent's transcript in one pass would stall the event loop. This reader takes the END of the newest
// transcript only, growing the window while the answer is not in it, and never blocks on file I/O.

export const TRANSCRIPT_TAIL_START_BYTES = 256 * 1024
export const TRANSCRIPT_TAIL_MAX_BYTES = 4 * 1024 * 1024

export interface TranscriptTail {
  model: string | null
  /** Context size in tokens; null when unknown (never 0). */
  tokens: number | null
}

async function newestTranscript(dir: string): Promise<{ path: string; mtimeMs: number } | null> {
  let newest: { path: string; mtimeMs: number } | null = null
  for (const f of await readdir(dir)) {
    if (!f.endsWith('.jsonl')) continue
    const path = join(dir, f)
    const { mtimeMs } = await stat(path)
    if (!newest || mtimeMs > newest.mtimeMs) newest = { path, mtimeMs }
  }
  return newest
}

/**
 * Model and context size of the live session. `sinceUnixSec` is the session start: a newest transcript last written
 * before it belongs to an earlier session (both answers null), and a model named by an older line is ignored (a
 * `--continue` session appends to the same file). The context size has no line filter: a continued conversation
 * carries its context over. Every failure reads as unknown.
 */
export async function readTranscriptTail(
  workingDir: string,
  sinceUnixSec: number | null,
  configDir?: string,
): Promise<TranscriptTail> {
  const found: TranscriptTail = { model: null, tokens: null }
  try {
    const newest = await newestTranscript(projectsDirFor(workingDir, configDir))
    if (!newest) return found
    if (sinceUnixSec !== null && Math.floor(newest.mtimeMs / 1000) < sinceUnixSec) return found
    const handle = await open(newest.path, 'r')
    try {
      const { size } = await handle.stat()
      const limit = Math.min(size, TRANSCRIPT_TAIL_MAX_BYTES)
      for (let window = TRANSCRIPT_TAIL_START_BYTES; ; window *= 4) {
        const length = Math.min(window, limit)
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, size - length)
        const lines = buffer.toString('utf-8', 0, bytesRead).split('\n')
        if (length < size) lines.shift() // cut in the middle of a line
        const olderModel = readTailLines(lines, sinceUnixSec, found)
        const complete = found.tokens !== null && (found.model !== null || olderModel)
        if (complete || length >= limit) return found
      }
    } finally {
      await handle.close()
    }
  } catch {
    return found
  }
}

/**
 * Fills the missing fields of `found` from the lines, newest first. True when a line older than the session was reached:
 * then no earlier byte can name the model of this session.
 */
function readTailLines(lines: string[], sinceUnixSec: number | null, found: TranscriptTail): boolean {
  let olderModel = false
  for (let i = lines.length - 1; i >= 0; i--) {
    if (found.tokens !== null && (found.model !== null || olderModel)) break
    const line = lines[i]!.trim()
    if (!line) continue
    let entry: unknown
    try { entry = JSON.parse(line) } catch { continue }
    if (found.tokens === null) {
      const total = contextTokensOfEntry(entry)
      if (total > 0) found.tokens = total
    }
    if (found.model !== null || olderModel) continue
    if (sinceUnixSec !== null) {
      const sec = unixSecOfEntry(entry)
      if (sec === null) continue
      if (sec < sinceUnixSec) { olderModel = true; continue }
    }
    found.model = modelOfEntry(entry)
  }
  return olderModel
}
