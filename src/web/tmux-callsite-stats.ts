// Diagnostic: which call site spawns how many tmux processes.
//
// The dashboard process spawns tmux synchronously from many places; the measured rate (several spawns per second,
// more with several browser tabs open) is real load on the event loop, and a plain `capture-pane -p` stream of
// unknown origin is part of it. This module names the origin: per `(tmux subcommand, first stack frame outside the
// wrapper module)` it counts calls and, once per window, logs the top entries.
//
// Opt-in. agent-process-session.ts creates a collector only when MARVEEN_TMUX_CALLSITE_STATS=1 was set at module
// load; unset, no collector exists, no timer runs and no stack is captured (the hot path is one `if`).
//
// Coverage limit: only the two wrappers in agent-process-session.ts (runTmux, captureTmux) feed it. A call site
// that runs `execFileSync(TMUX, ...)` itself (for example channel-monitor or stuck-tool-call-watcher) is NOT counted.
//
// Privacy: the log line carries the subcommand name, a `relative/path.ts:line` and numbers. No pane text, no target
// session name, no other tmux argument.

import { logger } from '../logger.js'

export const TMUX_CALLSITE_STATS_ENV = 'MARVEEN_TMUX_CALLSITE_STATS'
const WINDOW_MS = 60_000
const TOP_N = 8
// A wrapper chain (captureTmux <- capturePane <- caller) is a few frames deep; the default limit of 10 is enough,
// but the limit is raised for the one capture so a deeper helper chain cannot push the real caller out.
const STACK_DEPTH = 16

/** True when the env value asks for the collector. Read once by the caller, at module load. */
export function callSiteStatsEnabled(value: string | undefined): boolean {
  return value === '1'
}

export interface CallSiteEntry { sub: string; site: string; count: number; perSec: number }

export interface CallSiteStats {
  /** Count one tmux spawn. `ownFile` is the wrapper module's basename without extension; its frames are skipped. */
  record(sub: string, ownFile: string): void
  /** Log the top entries of the window and reset. A window without any call logs nothing. */
  flush(): void
}

/** Longest tail of a stack line reduceFrame looks at (a real frame is a few hundred characters). */
const FRAME_LINE_CAP = 2048

/**
 * Reduce one V8 stack line to `relative/path.ts:line`, or null when the line has no file position.
 * Handles `at fn (file:///a/src/x.ts:12:3)`, `at /a/src/x.ts:12:3` and `at async fn (/a/dist/x.js:9:1)`.
 */
export function reduceFrame(line: string): { file: string; where: string } | null {
  // Bounded on both sides: the path run has an upper bound, and only the tail of the line is looked at (the pattern is
  // anchored at the end, a frame line is far shorter than the cap), so a hostile or corrupt stack line cannot make the
  // lazy run search again from every opener.
  const m = /\(?((?:file:\/\/)?[^()\s]{1,1024}?):(\d+):\d+\)?\s*$/.exec(line.trim().slice(-FRAME_LINE_CAP))
  if (!m) return null
  const raw = m[1].replace(/^file:\/\//, '')
  const idx = Math.max(raw.lastIndexOf('/src/'), raw.lastIndexOf('/dist/'))
  const rel = idx >= 0 ? raw.slice(idx + 1) : raw.slice(raw.lastIndexOf('/') + 1)
  return { file: raw.slice(raw.lastIndexOf('/') + 1), where: `${rel}:${m[2]}` }
}

/** First frame whose file is neither the wrapper module nor this module; 'unknown' when the stack has none. */
export function callerSite(stack: string | undefined, ownFile: string): string {
  if (!stack) return 'unknown'
  for (const line of stack.split('\n').slice(1)) {
    const f = reduceFrame(line)
    if (!f) continue
    const base = f.file.replace(/\.(?:ts|js)$/, '')
    if (base === ownFile || base === 'tmux-callsite-stats') continue
    return f.where
  }
  return 'unknown'
}

export function createCallSiteStats(): CallSiteStats {
  const counts = new Map<string, { sub: string; site: string; count: number }>()
  let windowStart = Date.now()
  let timer: ReturnType<typeof setInterval> | null = null

  function flush(): void {
    const now = Date.now()
    const elapsedSec = Math.max((now - windowStart) / 1000, 1)
    if (counts.size > 0) {
      const top: CallSiteEntry[] = [...counts.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, TOP_N)
        .map((e) => ({ sub: e.sub, site: e.site, count: e.count, perSec: Math.round((e.count / elapsedSec) * 100) / 100 }))
      logger.info({ top, distinct: counts.size }, 'tmux call sites')
    }
    counts.clear()
    windowStart = now
  }

  return {
    record(sub: string, ownFile: string): void {
      if (!timer) {
        // Started on the first recorded call, unref'd so the collector never keeps the process alive.
        windowStart = Date.now()
        timer = setInterval(flush, WINDOW_MS)
        timer.unref?.()
      }
      const prev = Error.stackTraceLimit
      Error.stackTraceLimit = STACK_DEPTH
      const stack = new Error().stack
      Error.stackTraceLimit = prev
      const site = callerSite(stack, ownFile)
      const key = `${sub}\u0000${site}`
      const hit = counts.get(key)
      if (hit) hit.count++
      else counts.set(key, { sub, site, count: 1 })
    },
    flush,
  }
}
