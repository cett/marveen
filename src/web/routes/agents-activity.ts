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
import { logger } from '../../logger.js'
import { detectPermissionMode } from '../../pane-state.js'
import { agentRunStateFrom, agentSessionName, capturePane, paneCommandsSnapshot, sessionsSnapshot, type SessionsSnapshot } from '../agent-process.js'
import { captureTmuxAsync, PANE_COMMANDS_ARGS, parsePaneCommands } from '../agent-process-session.js'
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
  cachedPass = null
  passInFlight = null
  remoteViews.clear()
  remoteProbing.clear()
  remoteGeneration += 1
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

/** Where one pass reads tmux from: spawned on demand (the polled route) or gathered beforehand (the live view). */
interface ActivityProbe {
  mainPane(): string | null
  /** 'unknown': a remote host that no probe has answered yet. */
  runState(name: string, host: string | null): AgentRunState | 'unknown'
  agentPane(name: string, host: string | null): string | null
  /** Foreground command of a LOCAL session, null when unknown. */
  command(session: string): string | null
}

function assembleEntries(probe: ActivityProbe): ActivityEntry[] {
  const entries: ActivityEntry[] = []

  // Main agent runs in the --channels session, not agent-<name>.
  const mainPane = probe.mainPane()
  const mainRunning = mainPane !== null
  entries.push({
    name: MAIN_AGENT_ID,
    isMain: true,
    running: mainRunning,
    state: label(mainRunning, mainPane, mainRunning ? probe.command(MAIN_CHANNELS_SESSION) : null),
    mode: modeOf(mainRunning, mainPane),
    tail: tailOf(mainPane),
  })

  for (const name of listAgentNames()) {
    const host = readAgentRemoteHost(name)
    const runState = probe.runState(name, host)
    const running = runState === 'running'
    const pane = running ? probe.agentPane(name, host) : null
    const paneCommand = running && !host ? probe.command(agentSessionName(name)) : null
    const state = runState === 'unreachable' || runState === 'unknown' ? runState : label(running, pane, paneCommand)
    entries.push({ name, isMain: false, running, state, mode: modeOf(running, pane), tail: tailOf(pane) })
  }
  return entries
}

function buildActivityEntries(): ActivityEntry[] {
  // Both shared snapshots are taken lazily, at most once per pass: a fleet with nothing running spawns neither.
  let paneCommands: Map<string, string> | null = null
  let sessions: SessionsSnapshot | null = null
  return assembleEntries({
    mainPane: () => capturePane(MAIN_CHANNELS_SESSION),
    // Remote agents: resolve run state + pane through the short-TTL caches so this polled endpoint never blocks the
    // event loop on an ssh timeout. Local agents decide from the one shared list-sessions snapshot.
    runState: (name, host) => {
      if (host) return agentRunStateCached(name, true)
      sessions ??= sessionsSnapshot(null)
      return agentRunStateFrom(sessions, name, null)
    },
    agentPane: (name, host) => host
      ? remotePaneCache.getOrRefresh(name, Date.now(), () => capturePane(agentSessionName(name), host), null)
      : capturePane(agentSessionName(name)),
    command: (session) => {
      paneCommands ??= paneCommandsSnapshot()
      return paneCommands.get(session) ?? null
    },
  })
}

// ── The same pass without blocking the event loop (live view) ────────────────

export interface ActivityPass {
  entries: ActivityEntry[]
  /** Agent name -> start of its running session, unix seconds. Absent when not running or unknown. */
  runningSince: Map<string, number>
}

// Each spawn costs the event loop a few milliseconds even when its result is awaited, so they go out a few at a time.
const ASYNC_PASS_CONCURRENCY = 4
// The creation time comes first and a space separates: digits cannot contain it, a session name may.
const SESSIONS_WITH_CREATED_ARGS = ['list-sessions', '-F', '#{session_created} #{session_name}']

async function inBatches<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += ASYNC_PASS_CONCURRENCY) {
    await Promise.all(items.slice(i, i + ASYNC_PASS_CONCURRENCY).map(work))
  }
}

async function sessionsAsync(host: string | null): Promise<{ snap: SessionsSnapshot; created: Map<string, number> }> {
  const created = new Map<string, number>()
  try {
    const names: string[] = []
    for (const line of (await captureTmuxAsync(host, SESSIONS_WITH_CREATED_ARGS)).split('\n')) {
      const space = line.indexOf(' ')
      if (space < 0) continue
      const name = line.slice(space + 1).trim()
      if (!name) continue
      names.push(name)
      const at = Number(line.slice(0, space))
      if (Number.isInteger(at) && at > 0) created.set(name, at)
    }
    return { snap: { out: names.join('\n'), status: undefined }, created }
  } catch (err) {
    return { snap: { out: null, status: (err as { status?: number | null }).status }, created }
  }
}

const paneAsync = (session: string, host: string | null): Promise<string | null> =>
  captureTmuxAsync(host, ['capture-pane', '-t', session, '-p']).catch(() => null)

// ── Remote hosts: last-known value, refreshed in the background ──────────────
//
// An ssh host that does not answer costs seconds (the connect timeout). A pass therefore never waits for a remote host:
// it reads what the last FINISHED probe of that host saw, and starts the next probe once that answer is older than
// REMOTE_PROBE_TTL_MS. One probe per host at a time. Until the first one finishes, the host's agents are 'unknown'.

export const REMOTE_PROBE_TTL_MS = 3000

interface RemoteView {
  /** When the probe FINISHED: a slow probe must not leave an answer that is already expired. */
  at: number
  snap: SessionsSnapshot
  created: Map<string, number>
  panes: Map<string, string | null>
}
const remoteViews = new Map<string, RemoteView>()
const remoteProbing = new Set<string>()
// Bumped by resetActivityCache: the answer of a probe started before a reset must not come back after it.
let remoteGeneration = 0

function refreshRemoteHost(host: string, names: readonly string[]): void {
  const view = remoteViews.get(host)
  const age = view ? Date.now() - view.at : null
  if (remoteProbing.has(host) || (age !== null && age >= 0 && age < REMOTE_PROBE_TTL_MS)) return
  remoteProbing.add(host)
  const generation = remoteGeneration
  void (async () => {
    const { snap, created } = await sessionsAsync(host)
    const panes = new Map<string, string | null>()
    await inBatches(names.filter((n) => agentRunStateFrom(snap, n, host) === 'running'), async (n) => {
      panes.set(n, await paneAsync(agentSessionName(n), host))
    })
    if (generation === remoteGeneration) remoteViews.set(host, { at: Date.now(), snap, created, panes })
  })()
    .catch((err: unknown) => { logger.warn({ err, host }, 'activity pass: remote probe failed') })
    .finally(() => { if (generation === remoteGeneration) remoteProbing.delete(host) })
}

async function buildActivityPassAsync(): Promise<ActivityPass> {
  const agents = listAgentNames().map((name) => ({ name, host: readAgentRemoteHost(name) }))

  const remoteAgents = new Map<string, string[]>()
  for (const a of agents) if (a.host) remoteAgents.set(a.host, [...(remoteAgents.get(a.host) ?? []), a.name])
  for (const [host, names] of remoteAgents) refreshRemoteHost(host, names)

  const local = await sessionsAsync(null)
  const commands = await captureTmuxAsync(null, PANE_COMMANDS_ARGS)
    .then(parsePaneCommands, () => new Map<string, string>())
  const mainPane = await paneAsync(MAIN_CHANNELS_SESSION, null)

  const runState = (name: string, host: string | null): AgentRunState | 'unknown' => {
    if (!host) return agentRunStateFrom(local.snap, name, null)
    const view = remoteViews.get(host)
    return view ? agentRunStateFrom(view.snap, name, host) : 'unknown'
  }
  const panes = new Map<string, string | null>()
  await inBatches(agents.filter((a) => !a.host && runState(a.name, null) === 'running'), async (a) => {
    panes.set(a.name, await paneAsync(agentSessionName(a.name), null))
  })

  const runningSince = new Map<string, number>()
  const mainSince = local.created.get(MAIN_CHANNELS_SESSION)
  if (mainSince !== undefined) runningSince.set(MAIN_AGENT_ID, mainSince)
  for (const a of agents) {
    const created = a.host ? remoteViews.get(a.host)?.created : local.created
    const since = created?.get(agentSessionName(a.name))
    if (since !== undefined) runningSince.set(a.name, since)
  }

  const entries = assembleEntries({
    mainPane: () => mainPane,
    runState,
    agentPane: (name, host) => (host ? remoteViews.get(host)?.panes.get(name) : panes.get(name)) ?? null,
    command: (session) => commands.get(session) ?? null,
  })
  return { entries, runningSince }
}

let cachedPass: { at: number; pass: ActivityPass } | null = null
let passInFlight: Promise<ActivityPass> | null = null

/**
 * The unfiltered pass for the live view: shared for ACTIVITY_CACHE_TTL_MS counted from the END of the pass, and by
 * callers that arrive while it runs.
 */
export function collectActivityPassAsync(): Promise<ActivityPass> {
  const now = Date.now()
  if (cachedPass && now >= cachedPass.at && now - cachedPass.at < ACTIVITY_CACHE_TTL_MS) return Promise.resolve(cachedPass.pass)
  passInFlight ??= buildActivityPassAsync()
    .then((pass) => {
      cachedPass = { at: Date.now(), pass }
      return pass
    })
    .finally(() => { passInFlight = null })
  return passInFlight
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
