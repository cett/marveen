// The data behind GET /api/agents/activity (the live activity panel), split from agents-crud.ts.
//
// One PASS builds the UNFILTERED entries (the main agent's channels session, then every agent) and is kept for
// ACTIVITY_CACHE_TTL_MS, so several open dashboard tabs (each polls every few seconds) share one pass. A pass for N
// running local agents costs: 1 `list-sessions` (the shared snapshot) + 1 `list-panes -a` (the shared pane commands) +
// N+1 `capture-pane` (one per agent, plus the main session), instead of about three spawns per agent per request.
//
// TENANT SCOPING HAPPENS AFTER THE CACHE, per request (scopeActivityEntries). The cached pass holds the live pane tail
// of every agent and of the main session; what a caller may see is decided on every request from that caller's own
// `visible` set, never at build time. A pass built for an admin must not leak into a tenant caller's answer, and a pass
// triggered by a tenant caller must not hide anything from the admin who asks next.

import { MAIN_AGENT_ID } from '../../config.js'
import { detectPermissionMode } from '../../pane-state.js'
import { agentRunStateFrom, agentSessionName, capturePane, paneCommandsSnapshot, sessionsSnapshot, type SessionsSnapshot } from '../agent-process.js'
import { listAgentNames, readAgentRemoteHost } from '../agent-config.js'
import { MAIN_CHANNELS_SESSION } from '../main-agent.js'
import { activityState, type ActivityState } from '../pane-liveness.js'
import type { AgentRunState } from '../ssh-tmux.js'
import { agentRunStateCached, remotePaneCache } from './agents-helpers.js'

export interface ActivityEntry {
  name: string
  isMain: boolean
  running: boolean
  state: string
  mode: string | null
  tail: string[]
}

export const ACTIVITY_CACHE_TTL_MS = 2000
let cached: { at: number; entries: ActivityEntry[] } | null = null

/** Test seam: forget the cached pass. */
export function resetActivityCache(): void {
  cached = null
}

// A session that still exists is not an agent that still answers: when the CLI exits, tmux leaves a bare shell in
// the pane, which the pane text alone would read as a healthy 'idle'. activityState pairs the pane text with the
// pane's foreground command so that leftover is named 'dead' (see pane-liveness.ts). The command is read for
// LOCAL sessions only: a remote agent would need another ssh round trip on every poll, so it keeps the
// previous behaviour (no command, never 'dead').
const label = (running: boolean, pane: string | null, paneCommand: string | null = null): ActivityState =>
  activityState({ running, pane, paneCommand })

const tailOf = (pane: string | null): string[] =>
  pane === null
    ? []
    : pane
        .split('\n')
        .map((l) => l.replace(/\s+$/, ''))
        .filter((l) => l.trim().length > 0)
        .slice(-8)

// The permission mode the agent is sitting in. Every mode counts as idle for delivery, so `state` alone cannot
// distinguish "working normally" from "will stop at its first tool call waiting for an approval nobody is watching
// for" -- an agent spent hours in the second case on 2026-07-27 while the dashboard showed it as perfectly idle.
const modeOf = (running: boolean, pane: string | null): string | null =>
  running && pane !== null ? detectPermissionMode(pane) : null

function buildActivityEntries(): ActivityEntry[] {
  const entries: ActivityEntry[] = []
  // Both shared snapshots are taken lazily, at most once per pass: a fleet with nothing running spawns neither.
  let paneCommands: Map<string, string> | null = null
  const commandOf = (session: string): string | null => {
    paneCommands ??= paneCommandsSnapshot()
    return paneCommands.get(session) ?? null
  }
  let sessions: SessionsSnapshot | null = null

  // Main agent runs in the --channels session, not agent-<name>.
  const mainPane = capturePane(MAIN_CHANNELS_SESSION)
  const mainRunning = mainPane !== null
  entries.push({
    name: MAIN_AGENT_ID,
    isMain: true,
    running: mainRunning,
    state: label(mainRunning, mainPane, mainRunning ? commandOf(MAIN_CHANNELS_SESSION) : null),
    mode: modeOf(mainRunning, mainPane),
    tail: tailOf(mainPane),
  })

  for (const name of listAgentNames()) {
    // Remote agents: resolve run state + pane through the short-TTL caches so this polled endpoint never blocks the
    // event loop on an ssh timeout. Local agents decide from the one shared list-sessions snapshot.
    const host = readAgentRemoteHost(name)
    let runState: AgentRunState
    if (host) {
      runState = agentRunStateCached(name, true)
    } else {
      sessions ??= sessionsSnapshot(null)
      runState = agentRunStateFrom(sessions, name, null)
    }
    const running = runState === 'running'
    let pane: string | null = null
    if (running) {
      pane = host
        ? remotePaneCache.getOrRefresh(name, Date.now(), () => capturePane(agentSessionName(name), host), null)
        : capturePane(agentSessionName(name))
    }
    const paneCommand = running && !host ? commandOf(agentSessionName(name)) : null
    const state = runState === 'unreachable' ? 'unreachable' : label(running, pane, paneCommand)
    entries.push({ name, isMain: false, running, state, mode: modeOf(running, pane), tail: tailOf(pane) })
  }
  return entries
}

/** The unfiltered entries of the current pass: built at most once per ACTIVITY_CACHE_TTL_MS. */
export function collectActivityEntries(now: number = Date.now()): ActivityEntry[] {
  // `now < cached.at` (a clock step backwards) counts as expired.
  if (cached && now >= cached.at && now - cached.at < ACTIVITY_CACHE_TTL_MS) return cached.entries
  const entries = buildActivityEntries()
  cached = { at: now, entries }
  return entries
}

/**
 * What THIS caller may see, from the unfiltered entries. `visible === null` is an admin (everything, the main session
 * included). Otherwise only the agents in the caller's set, and never the main session (its tail is live pane output).
 * Always a new array: the cached one is never handed out.
 */
export function scopeActivityEntries(entries: readonly ActivityEntry[], visible: ReadonlySet<string> | null): ActivityEntry[] {
  if (visible === null) return [...entries]
  return entries.filter((e) => !e.isMain && visible.has(e.name))
}
