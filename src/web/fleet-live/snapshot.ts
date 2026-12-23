// The data behind GET /api/fleet-live: one picture of the fleet for the live view.
//
// buildFleetSnapshot only joins and filters; every read comes through FleetLiveSources (sources.ts holds the real
// ones), so the rules are testable without tmux, files or a database.
//
// TENANT NARROWING. With a tenant, the nodes are the members and the centre of that tenant's picture (the same
// derivation as GET /api/team/graph?view=tenants). Whatever carries its own tenant (blackboard row, approval, tool
// span, message) is kept only when it names THIS tenant: a shared agent is a member of several tenants, and its work
// for one of them must not show in another's view. An item with no tenant, or the shared '_multi_' one, names none.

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
  topology(tenantId: string | null): Promise<FleetTopology>
  runtime(agentId: string, running: boolean, runningSince: number | null): Promise<AgentRuntime>
  blackboard(tenantId: string | null): Promise<BlackboardRow[]>
  pendingApprovals(tenantId: string | null): Promise<Approval[]>
  lastTools(agentIds: string[], sinceMs: number, tenantId: string | null): Promise<LastToolSpanRow[]>
  /** Unfiltered by tenant: one cached read serves every tenant filter. */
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

function toolOf(row: LastToolSpanRow): NonNullable<FleetNode['lastTool']> {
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

export async function buildFleetSnapshot(
  opts: { tenantId: string | null; now?: number },
  sources: FleetLiveSources,
): Promise<FleetSnapshot> {
  const { tenantId } = opts
  const now = opts.now ?? Date.now()
  const [pass, topology] = await Promise.all([sources.activity(), sources.topology(tenantId)])
  const ids = topology.agentIds
  const [board, approvals, tools, edgeRows] = await Promise.all([
    sources.blackboard(tenantId),
    sources.pendingApprovals(tenantId),
    sources.lastTools(ids, now - LAST_TOOL_LOOKBACK_MS, tenantId),
    sources.messageEdges(Math.floor(now / 1000) - LIVE_EDGE_WINDOW_SECONDS),
  ])

  // Agent ids are matched without case: the rows carry whatever the writer posted.
  const byLower = new Map(ids.map((id) => [id.toLowerCase(), id]))
  const activity = new Map(pass.entries.map((e) => [e.name, e]))
  const boardOf = new Map(board.map((r) => [r.agent_id.toLowerCase(), r]))
  const toolRowOf = new Map(tools.map((r) => [r.agent_id, r]))

  const nodes: FleetNode[] = []
  // One agent at a time: each runtime read touches files, and a fleet-wide burst would hold the event loop.
  for (const id of ids) {
    const entry = activity.get(id)
    const runningSince = pass.runningSince.get(id) ?? null
    const runtime = await sources.runtime(id, entry?.running === true, runningSince)
    const row = boardOf.get(id.toLowerCase())
    const tool = toolRowOf.get(id)
    nodes.push({
      id,
      label: runtime.label,
      isMain: id === sources.mainAgentId,
      state: entry?.state ?? 'unknown',
      runningSince,
      model: runtime.model,
      contextPercent: runtime.contextPercent,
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
    })
  }

  return {
    generatedAt: Math.floor(now / 1000),
    tenant: tenantId,
    edgeWindowSeconds: LIVE_EDGE_WINDOW_SECONDS,
    tenants: topology.clusters,
    nodes,
    edges: edgesOf(edgeRows, byLower, tenantId),
  }
}
