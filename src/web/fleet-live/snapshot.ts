// The data behind the fleet live view: one picture of the fleet, for GET /api/fleet-live and for the stream (hub.ts).
//
// Two steps. readFleetState reads EVERYTHING through FleetLiveSources (sources.ts holds the real ones), unfiltered.
// composeSnapshot narrows that state to one caller and joins it: synchronous and pure, so one shared state serves
// every subscriber, and the rules are testable without tmux, files or a database.
//
// TENANT NARROWING. With a tenant, the nodes are the members and the centre of that tenant's picture (the same
// derivation as GET /api/team/graph?view=tenants). Whatever carries its own tenant (blackboard row, approval, tool
// span, message) is kept only when it names THIS tenant: a shared agent is a member of several tenants, and its work
// for one of them must not show in another's view. An item with no tenant, or the shared '_multi_' one, names none.
//
// CONFINEMENT. A caller that may see one tenant only (a token bound to an agent) is narrowed to it here, after the
// membership was derived from the full rows: a membership read under row-level security does not see the other
// tenants' availability rows, and would put their agents into the default cluster.

import type { Approval, BlackboardRow } from '../../db.js'
import type { LastToolSpanRow, MessageEdgeRow } from '../../db/fleet-live.js'
import type { ActivityPass } from '../routes/agents-activity.js'

/** How far back a message still draws an edge between two agents. */
export const LIVE_EDGE_WINDOW_SECONDS = 24 * 3600
/** A tool call older than this is no longer shown on its agent. */
export const LAST_TOOL_LOOKBACK_MS = 3600 * 1000
const TOOL_SUMMARY_MAX_CHARS = 200

export interface FleetCluster {
  id: string
  name: string
  rootId: string | null
  nodeIds: string[]
}

export interface FleetTopology {
  /** The agents of the picture, in its stable order. */
  agentIds: string[]
  clusters: FleetCluster[]
}

export interface AgentRuntime {
  label: string
  model: string | null
  /** 1..100, null when unknown (never 0). */
  contextPercent: number | null
}

export interface FleetLiveSources {
  mainAgentId: string
  activity(): Promise<ActivityPass>
  /** Every agent, and the cluster of every tenant. */
  topology(): Promise<FleetTopology>
  runtime(agentId: string, running: boolean, runningSince: number | null): Promise<AgentRuntime>
  blackboard(): Promise<BlackboardRow[]>
  pendingApprovals(): Promise<Approval[]>
  /** The newest tool span of each agent PER TENANT, so that every tenant filter has its own newest. */
  lastTools(agentIds: string[], sinceMs: number): Promise<LastToolSpanRow[]>
  messageEdges(sinceSec: number): Promise<MessageEdgeRow[]>
}

export interface FleetNode {
  id: string
  label: string
  isMain: boolean
  /** ActivityState of the pane, plus 'unreachable' for a remote agent behind a dead ssh link. */
  state: string
  runningSince: number | null
  model: string | null
  contextPercent: number | null
  blackboard: {
    status: string
    summary: string
    taskRef: string | null
    blockedBy: string | null
    blockedReason: string | null
    updatedAt: number
  } | null
  approvals: { id: string; category: string; requestedAt: number; timeoutAt: number | null }[]
  lastTool: { name: string; summary: string | null; at: number; ok: boolean } | null
}

export interface FleetEdge {
  from: string
  to: string
  count: number
  lastAt: number
}

export interface FleetSnapshot {
  /** Unix seconds, like every time field below. */
  generatedAt: number
  tenant: string | null
  edgeWindowSeconds: number
  tenants: FleetCluster[]
  nodes: FleetNode[]
  edges: FleetEdge[]
}

/** Everything a picture is made of, unfiltered. */
export interface FleetState {
  pass: ActivityPass
  topology: FleetTopology
  runtime: ReadonlyMap<string, AgentRuntime>
  board: BlackboardRow[]
  approvals: Approval[]
  tools: LastToolSpanRow[]
  edgeRows: MessageEdgeRow[]
}

export interface FleetScope {
  /** The ?tenant= filter of the request. */
  tenantId: string | null
  /** The only tenant this caller may see, null when it may see all of them. */
  confine: string | null
}

/** The tenant filter that applies to a caller, or 'nothing' when it asked for a tenant it may not see. */
export function scopeTenant(scope: FleetScope): { tenantId: string | null } | 'nothing' {
  const { tenantId, confine } = scope
  if (confine === null) return { tenantId }
  return tenantId === null || tenantId === confine ? { tenantId: confine } : 'nothing'
}

export function toolOf(row: LastToolSpanRow): NonNullable<FleetNode['lastTool']> {
  let attrs: { tool_name?: unknown; input_summary?: unknown } = {}
  try { attrs = row.attributes ? JSON.parse(row.attributes) as typeof attrs : {} } catch { /* malformed: the operation names the tool */ }
  return {
    name: typeof attrs.tool_name === 'string' ? attrs.tool_name : row.operation.replace(/^tool\./, ''),
    summary: typeof attrs.input_summary === 'string' ? attrs.input_summary.slice(0, TOOL_SUMMARY_MAX_CHARS) : null,
    at: Math.floor(Number(row.end_ms ?? row.start_ms) / 1000),
    ok: row.status !== 'error',
  }
}

/** Sender -> recipient counts between agents of the picture, summed over the tenants the view keeps. */
function edgesOf(rows: MessageEdgeRow[], nodeIds: ReadonlyMap<string, string>, tenantId: string | null): FleetEdge[] {
  const edges = new Map<string, FleetEdge>()
  for (const row of rows) {
    if (tenantId !== null && row.tenant_id !== tenantId) continue
    const from = nodeIds.get(row.from_agent.toLowerCase())
    const to = nodeIds.get(row.to_agent.toLowerCase())
    if (from === undefined || to === undefined || from === to) continue
    const key = JSON.stringify([from, to])
    const edge = edges.get(key)
    if (edge) {
      edge.count += Number(row.n)
      edge.lastAt = Math.max(edge.lastAt, Number(row.last_at))
    } else {
      edges.set(key, { from, to, count: Number(row.n), lastAt: Number(row.last_at) })
    }
  }
  return [...edges.values()].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0))
}

/** `known` spares the topology read when the caller still holds a fresh one. */
export async function readFleetState(sources: FleetLiveSources, now: number, known?: FleetTopology): Promise<FleetState> {
  const [pass, topology] = await Promise.all([sources.activity(), known ?? sources.topology()])
  const ids = topology.agentIds
  const [board, approvals, tools, edgeRows] = await Promise.all([
    sources.blackboard(),
    sources.pendingApprovals(),
    sources.lastTools(ids, now - LAST_TOOL_LOOKBACK_MS),
    sources.messageEdges(Math.floor(now / 1000) - LIVE_EDGE_WINDOW_SECONDS),
  ])
  const activity = new Map(pass.entries.map((e) => [e.name, e]))
  const runtime = new Map<string, AgentRuntime>()
  // One agent at a time: each runtime read touches files, and a fleet-wide burst would hold the event loop.
  for (const id of ids) {
    runtime.set(id, await sources.runtime(id, activity.get(id)?.running === true, pass.runningSince.get(id) ?? null))
  }
  return { pass, topology, runtime, board, approvals, tools, edgeRows }
}

const endOf = (row: LastToolSpanRow): number => Number(row.end_ms ?? row.start_ms)

export function composeSnapshot(state: FleetState, scope: FleetScope, mainAgentId: string, now: number): FleetSnapshot {
  const head = { generatedAt: Math.floor(now / 1000), edgeWindowSeconds: LIVE_EDGE_WINDOW_SECONDS }
  const scoped = scopeTenant(scope)
  if (scoped === 'nothing') return { ...head, tenant: scope.tenantId, tenants: [], nodes: [], edges: [] }
  const { tenantId } = scoped
  const clusters = state.topology.clusters.filter((t) => tenantId === null || t.id === tenantId)
  const ids = tenantId === null ? state.topology.agentIds : clusters[0]?.nodeIds ?? []
  const mine = (row: { tenant_id?: string | null }): boolean => tenantId === null || row.tenant_id === tenantId

  // Agent ids are matched without case: the rows carry whatever the writer posted.
  const byLower = new Map(ids.map((id) => [id.toLowerCase(), id]))
  const activity = new Map(state.pass.entries.map((e) => [e.name, e]))
  const boardOf = new Map(state.board.filter(mine).map((r) => [r.agent_id.toLowerCase(), r]))
  const toolOfAgent = new Map<string, LastToolSpanRow>()
  for (const row of state.tools.filter(mine)) {
    const held = toolOfAgent.get(row.agent_id)
    if (!held || endOf(row) > endOf(held)) toolOfAgent.set(row.agent_id, row)
  }
  const approvals = state.approvals.filter(mine)

  const nodes: FleetNode[] = ids.map((id) => {
    const runtime = state.runtime.get(id)
    const row = boardOf.get(id.toLowerCase())
    const tool = toolOfAgent.get(id)
    return {
      id,
      label: runtime?.label ?? id,
      isMain: id === mainAgentId,
      state: activity.get(id)?.state ?? 'unknown',
      runningSince: state.pass.runningSince.get(id) ?? null,
      model: runtime?.model ?? null,
      contextPercent: runtime?.contextPercent ?? null,
      blackboard: row
        ? {
            status: row.status,
            summary: row.summary,
            taskRef: row.task_ref,
            blockedBy: row.blocked_by,
            blockedReason: row.blocked_reason,
            updatedAt: Number(row.updated_at),
          }
        : null,
      approvals: approvals
        .filter((a) => a.agent_id.toLowerCase() === id.toLowerCase())
        .map((a) => ({
          id: a.id,
          category: a.category,
          requestedAt: Number(a.requested_at),
          timeoutAt: a.timeout_at === null || a.timeout_at === undefined ? null : Number(a.timeout_at),
        })),
      lastTool: tool ? toolOf(tool) : null,
    }
  })

  return { ...head, tenant: tenantId, tenants: clusters, nodes, edges: edgesOf(state.edgeRows, byLower, tenantId) }
}

export async function buildFleetSnapshot(
  opts: { tenantId: string | null; confine?: string | null; now?: number },
  sources: FleetLiveSources,
): Promise<FleetSnapshot> {
  const now = opts.now ?? Date.now()
  const state = await readFleetState(sources, now)
  return composeSnapshot(state, { tenantId: opts.tenantId, confine: opts.confine ?? null }, sources.mainAgentId, now)
}
