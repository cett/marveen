// The real reads behind the fleet live view. Rules that keep a watched fleet cheap: no synchronous subprocess (tmux
// is asked with execFile), transcripts are read from the end only, agent runtime is refreshed every 10 s and the
// message counts every 60 s.

import { MAIN_AGENT_ID, PROJECT_ROOT, currentBotName } from '../../config.js'
import { calibrateLimit, contextLimitForModel } from '../../context-guard.js'
import { listApprovals, listBlackboardRows } from '../../db.js'
import { currentDbContext } from '../../db/context.js'
import { dbxBackendEpoch } from '../../db/facade.js'
import {
  getExclusiveAgentsOfTenant, getLastToolSpans, getMessageEdgeRows, getMessageHead, getMessagesAfter, getSpanHead,
  getToolSpansAfter, type MessageEdgeRow,
} from '../../db/fleet-live.js'
import { readTranscriptTail } from '../active-model.js'
import { agentDir, listAgentNames, readAgentDisplayName, readAgentModel, readAgentRemoteHost } from '../agent-config.js'
import { resolveAgentConfigDir } from '../claude-plans.js'
import { readContextGuardConfig } from '../context-guard-store.js'
import { collectActivityPassAsync } from '../routes/agents-activity.js'
import { buildTenantViews, compareAgentsForView } from '../routes/team-tenant-view-data.js'
import type { FleetStreamSources } from './hub.js'
import { runningTools } from './running-tools.js'
import type { AgentRuntime, FleetCluster, FleetTopology } from './snapshot.js'

export const RUNTIME_TTL_MS = 10_000
export const EDGE_TTL_MS = 60_000
// One row per agent (unique agent_id): this is "all of them", not a window of the newest.
const BLACKBOARD_LIMIT = 1000
const APPROVAL_LIMIT = 500

/**
 * The context fill in percent, or null when unknown. The same denominator as the context guard: the operator's pinned
 * limit, else the model's window stepped up when the observation disproves it.
 */
export function contextPercentOf(tokens: number | null, pinnedLimit: number | null, model: string | null): number | null {
  if (tokens === null || tokens <= 0) return null
  const limit = pinnedLimit ?? calibrateLimit(tokens, contextLimitForModel(model))
  return Math.min(100, Math.max(1, Math.round((tokens / limit) * 100)))
}

const runtimeCache = new Map<string, { at: number; session: string; value: AgentRuntime }>()

async function runtime(id: string, running: boolean, runningSince: number | null): Promise<AgentRuntime> {
  const now = Date.now()
  const session = `${running}:${runningSince ?? ''}`
  const hit = runtimeCache.get(id)
  if (hit && hit.session === session && now >= hit.at && now - hit.at < RUNTIME_TTL_MS) return hit.value

  const isMain = id === MAIN_AGENT_ID
  const value: AgentRuntime = {
    label: isMain ? currentBotName() : readAgentDisplayName(id),
    model: null,
    contextPercent: null,
  }
  // A remote agent's transcript is on the other machine.
  if (running && (isMain || !readAgentRemoteHost(id))) {
    const tail = await readTranscriptTail(
      isMain ? PROJECT_ROOT : agentDir(id),
      runningSince,
      isMain ? undefined : resolveAgentConfigDir(id).configDir ?? undefined,
    )
    value.model = tail.model
    value.contextPercent = contextPercentOf(
      tail.tokens,
      readContextGuardConfig(id).limitTokens,
      isMain ? tail.model : readAgentModel(id),
    )
  }
  runtimeCache.set(id, { at: now, session, value })
  return value
}

const clusterOf = (t: { id: string; name: string; rootId: string | null; nodes: { id: string }[] }): FleetCluster =>
  ({ id: t.id, name: t.name, rootId: t.rootId, nodeIds: t.nodes.map((n) => n.id) })

/**
 * The agents a user of this tenant sees on the Agents screen, in its own cluster only. The derivation is the same for
 * every non-admin role; the least privileged one is passed, so one shared state serves them all.
 */
async function memberTopology(tenantId: string): Promise<FleetTopology> {
  const { tenants } = await buildTenantViews({ role: 'viewer', tenantId }, () => false)
  const clusters = tenants.map(clusterOf)
  return { agentIds: clusters[0]?.nodeIds ?? [], clusters }
}

async function topology(): Promise<FleetTopology> {
  // The route has already decided that the caller is a global admin. The view derivation asks "is this agent
  // running" only for a field the live view does not use, and the default answer spawns tmux synchronously.
  const { tenants } = await buildTenantViews({ role: 'admin', tenantId: null }, () => false)
  const clusters = tenants.map(clusterOf)
  // Every agent, also one that is in no enabled tenant's picture.
  const agents = listAgentNames()
    .map((id) => ({ id, label: readAgentDisplayName(id) }))
    .sort(compareAgentsForView)
  return { agentIds: [MAIN_AGENT_ID, ...agents.map((a) => a.id)], clusters }
}

// Kept per db context: under row-level security two callers may see different rows, and a read made for one of them
// must never answer the other.
const edgeCache = new Map<string, { at: number; epoch: number; rows: MessageEdgeRow[] }>()

async function messageEdges(sinceSec: number): Promise<MessageEdgeRow[]> {
  const ctx = currentDbContext()
  const key = JSON.stringify([ctx?.role, ctx?.tenantId, ctx?.agentId])
  const epoch = dbxBackendEpoch()
  const now = Date.now()
  const hit = edgeCache.get(key)
  if (hit && hit.epoch === epoch && now >= hit.at && now - hit.at < EDGE_TTL_MS) return hit.rows
  const rows = await getMessageEdgeRows(sinceSec)
  edgeCache.set(key, { at: now, epoch, rows })
  return rows
}

/** Test seam: forget the cached runtime and message counts. */
export function resetFleetLiveCaches(): void {
  runtimeCache.clear()
  edgeCache.clear()
}

export const fleetLiveSources: FleetStreamSources = {
  messageHead: getMessageHead,
  messagesAfter: getMessagesAfter,
  spanHead: getSpanHead,
  toolSpansAfter: getToolSpansAfter,
  mainAgentId: MAIN_AGENT_ID,
  activity: () => collectActivityPassAsync(),
  topology,
  memberTopology,
  exclusiveAgents: getExclusiveAgentsOfTenant,
  runtime,
  blackboard: () => listBlackboardRows(BLACKBOARD_LIMIT),
  pendingApprovals: () => listApprovals({ status: 'pending', limit: APPROVAL_LIMIT }),
  lastTools: getLastToolSpans,
  messageEdges,
  runningTools: (idleAgents, now) => Promise.resolve(runningTools.view(idleAgents, now)),
}
