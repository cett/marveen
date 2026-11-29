import { listBlackboardRows, getBlackboardRowById, blackboardRowExistsForAgent, getLastOutboundMessageTimes, getLastBlackboardChangeTimes, updateBlackboardRowById, blackboardRowInScope, insertBlackboardHistory, listBlackboardHistory, resolveAgentTenant, upsertBlackboard, writeAgentAuditLog, deactivatePlanForAgent, listActivePlansForAgents, type BlackboardRow, type BlackboardWriteScope, type ActivePlanForAgent } from '../../db.js'
import { postOwnBlackboardRow } from '../blackboard-own-row.js'
import { logger } from '../../logger.js'
import { readBody, json } from '../http-helpers.js'
import { denyForeignAgent } from '../fleet-agent-identity.js'
import { getEffectiveSettingValue } from '../../settings-store.js'
import { withBlackboardLock } from '../blackboard-lock.js'
import type { RouteContext } from './types.js'

// Signal values attached to each blackboard row in the GET response.
// 'a' = agent was active in messages but blackboard row is stale (forgot to update).
// 'b' = active row has not changed for a long time (completion signal likely lost).
// 'ab' = both signals apply simultaneously.
export type BlackboardSignal = 'a' | 'b' | 'ab' | null

export interface BlackboardRowWithSignal extends BlackboardRow {
  signal: BlackboardSignal
  /** #886: the agent's current Claude Plan binding, when one exists. Omitted
   *  (not null) when the agent has no active binding, so old dashboard
   *  clients that don't know the field simply never see it. */
  activePlan?: ActivePlanForAgent
}

// Pure function: compute the stale signal for one blackboard row.
// Exported for unit testing without DB access.
//
// lastChangedAt: timestamp of the last actual state change (from fleet_blackboard_history);
// falls back to row.updated_at when no history entry exists for the agent.
// This is separate from row.updated_at because upsertBlackboard always refreshes updated_at,
// even on no-op writes (e.g. schedule-runner rewriting the same summary every 15 minutes).
// Signal B must measure time-since-last-change, not time-since-last-write.
export function computeBlackboardSignal(
  row: BlackboardRow,
  lastMsgAt: number | null,
  lastChangedAt: number,
  nowSec: number,
  thresholds: { msgHours: number; bbHours: number; activeHours: number },
): BlackboardSignal {
  const { msgHours, bbHours, activeHours } = thresholds

  // Signal A: agent sent a message recently, but blackboard row is older than bbHours.
  // Uses row.updated_at: the question is whether the agent touched the blackboard at all.
  const signalA =
    lastMsgAt !== null &&
    lastMsgAt > nowSec - msgHours * 3600 &&
    row.updated_at < nowSec - bbHours * 3600

  // Signal B: active or assigned row unchanged for longer than activeHours.
  // 'assigned' means a message was delivered but the agent hasn't acknowledged it --
  // same observable symptom as a forgotten active row.
  // Uses lastChangedAt (history-based), NOT updated_at, to avoid masking by no-op writes.
  const signalB =
    (row.status === 'active' || row.status === 'assigned') &&
    lastChangedAt < nowSec - activeHours * 3600

  if (signalA && signalB) return 'ab'
  if (signalA) return 'a'
  if (signalB) return 'b'
  return null
}

// tenantId: null means unfiltered (admin, sees every tenant including shared
// '_multi_' agents); a string narrows to that tenant's own rows only.
async function listBlackboardWithSignals(limit = 10, tenantId: string | null = null): Promise<BlackboardRowWithSignal[]> {
  const rows = await listBlackboardRows(limit, tenantId)

  if (!rows.length) return []

  const msgHours = Number(getEffectiveSettingValue('BB_SIGNAL_A_MSG_HOURS'))
  const bbHours = Number(getEffectiveSettingValue('BB_SIGNAL_A_BB_HOURS'))
  const activeHours = Number(getEffectiveSettingValue('BB_SIGNAL_B_ACTIVE_HOURS'))
  const thresholds = { msgHours, bbHours, activeHours }

  // Fetch the most recent outbound message timestamp for each agent in one query.
  // agent_messages.from_agent may contain a slash-prefixed sub-path; we match on
  // the exact agent_id as stored in fleet_blackboard (lower-cased base name).
  const agentIds = rows.map((r) => r.agent_id)
  const msgRows = await getLastOutboundMessageTimes(agentIds, Math.floor(Date.now() / 1000) - msgHours * 3600)

  const lastMsgMap = new Map(msgRows.map((r) => [r.agent_id, r.last_msg_at]))

  // For Signal B: use the last actual state change from history, not updated_at.
  // updated_at is refreshed by every write (including no-op rewrites from schedule-runner),
  // so it cannot distinguish "never changed" from "written repeatedly with the same state".
  const histRows = await getLastBlackboardChangeTimes(agentIds)
  const lastChangedMap = new Map(histRows.map((r) => [r.agent_id, r.last_changed_at]))

  const nowSec = Math.floor(Date.now() / 1000)
  const activePlanMap = await listActivePlansForAgents(agentIds)

  return rows.map((row) => ({
    ...row,
    signal: computeBlackboardSignal(
      row,
      lastMsgMap.get(row.agent_id) ?? null,
      lastChangedMap.get(row.agent_id) ?? row.updated_at,
      nowSec,
      thresholds,
    ),
    ...(activePlanMap.has(row.agent_id) ? { activePlan: activePlanMap.get(row.agent_id) } : {}),
  }))
}

async function listBlackboard(limit = 10): Promise<BlackboardRow[]> {
  return listBlackboardRows(limit)
}

async function patchBlackboard(id: string, data: {
  status?: string
  summary?: string
  task_ref?: string | null
  blocked_by?: string | null
  blocked_reason?: string | null
  resolved_by?: string | null
}, scope?: BlackboardWriteScope): Promise<BlackboardRow | undefined> {
  const row = await getBlackboardRowById(id)
  // A row outside the caller's scope answers like a missing one, so ids cannot be probed across tenants.
  if (!row || !blackboardRowInScope(row, scope)) return undefined
  const status = data.status ?? row.status
  const summary = data.summary ?? row.summary
  const task_ref = Object.prototype.hasOwnProperty.call(data, 'task_ref') ? data.task_ref : row.task_ref
  // Same live/history split as upsertBlackboard: blocked_by/blocked_reason
  // only ever stick when the resulting status is 'blocked', and are cleared
  // the moment it moves away from 'blocked'.
  const blocked_by = status === 'blocked' ? (data.blocked_by ?? row.blocked_by ?? null) : null
  const blocked_reason = status === 'blocked' ? (data.blocked_reason ?? row.blocked_reason ?? null) : null
  // The scope is also part of the UPDATE itself: a row that moved to another tenant or owner since the read
  // above is not written (and then answers 404 like any row the caller may not touch).
  if (!await updateBlackboardRowById(id, { status, summary, task_ref, blocked_by, blocked_reason }, scope)) return undefined
  const updated = await getBlackboardRowById(id) as BlackboardRow
  // Only record history when the patch actually changed something.
  const changed =
    updated.status !== row.status ||
    updated.summary !== row.summary ||
    (updated.task_ref ?? null) !== (row.task_ref ?? null) ||
    (updated.blocked_by ?? null) !== (row.blocked_by ?? null) ||
    (updated.blocked_reason ?? null) !== (row.blocked_reason ?? null)
  if (changed) {
    const resolving = row.status === 'blocked' && updated.status !== 'blocked'
    await insertBlackboardHistory({
      agent_id: updated.agent_id, task_ref: updated.task_ref, status: updated.status, summary: updated.summary,
      blocked_by: updated.blocked_by, blocked_reason: updated.blocked_reason,
      resolved_by: resolving ? (data.resolved_by ?? null) : null,
    })
  }
  // #886: same "done means no live plan claim" rule as upsertBlackboard --
  // PATCH is the other write path that can flip a row to 'done'.
  if (changed && updated.status === 'done') {
    try { await deactivatePlanForAgent(updated.agent_id) } catch { /* best-effort */ }
  }
  return updated
}

/**
 * Which rows a PATCH by id may touch. Admin: any. A fleet agent: only its own agent's row (a token that
 * names no agent matches nothing). Every other role: only rows of its own tenant, so a shared ('_multi_')
 * row is never writable by id for them -- the same rule as the POST write guard and the tenant-narrowed reads.
 */
function patchScopeFor(ctx: Pick<RouteContext, 'role' | 'tenantId' | 'tokenAgentId'>): BlackboardWriteScope | undefined {
  if (ctx.role === 'admin') return undefined
  if (ctx.role === 'fleet_agent') return { ownerAgentId: ctx.tokenAgentId ?? '' }
  return { tenantId: ctx.tenantId ?? 'default' }
}

const VALID_STATUS = new Set(['active', 'done', 'blocked', 'stale', 'assigned'])

export async function tryHandleBlackboard(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  // Tenant scope for reads: admin sees everything (including shared '_multi_'
  // agents), every other role is narrowed to its own tenant. Routes MUST check
  // role === 'admin' for the bypass, not tenantId === null -- see RouteContext.
  const readTenantId: string | null = ctx.role === 'admin' ? null : (ctx.tenantId ?? 'default')

  // History endpoint must be matched before the generic /api/blackboard GET.
  if (path === '/api/blackboard/history' && method === 'GET') {
    const { url } = ctx
    const agent_id = url.searchParams.get('agent_id') ?? undefined
    const sinceRaw = url.searchParams.get('since')
    let since: number | undefined
    if (sinceRaw !== null) {
      const sinceVal = parseInt(sinceRaw, 10)
      if (isNaN(sinceVal)) { json(res, { error: 'invalid_value', field: 'since', hint: 'since must be an integer' }, 400); return true }
      since = sinceVal
    }
    const limitRaw = url.searchParams.get('limit')
    const limit = limitRaw !== null ? Math.min(Math.max(1, parseInt(limitRaw, 10) || 50), 200) : undefined
    json(res, await listBlackboardHistory({ agent_id, since, limit, tenantId: readTenantId }))
    return true
  }

  if (path === '/api/blackboard' && method === 'GET') {
    json(res, await listBlackboardWithSignals(10, readTenantId))
    return true
  }

  if (path === '/api/blackboard' && method === 'POST') {
    let body: Record<string, unknown>
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'parse_error', hint: 'invalid JSON' }, 400)
      return true
    }
    const agent_id = String(body.agent_id ?? '').trim()
    const summary = String(body.summary ?? '').trim()
    if (!agent_id) { json(res, { error: 'required', field: 'agent_id', hint: 'agent_id required' }, 400); return true }
    // A fleet agent's token names ONE agent: a post for any other agent id is a 403 before anything is read or written (no
    // tenant lookup, no privilege), in every TOKEN_IDENTITY_MODE: this is the route's own guard, not the gate's. Under
    // row-level security the tenant guard below could not tell a shared agent's row from nothing (it sees only the caller's
    // tenant), so it must never be the check for a fleet agent. Admin, tenant-user and other principals are untouched.
    if (denyForeignAgent(ctx, agent_id)) return true
    if (!summary) { json(res, { error: 'required', field: 'summary', hint: 'summary required' }, 400); return true }
    if (summary.length > 500) { json(res, { error: 'limit_exceeded', field: 'summary', hint: 'summary max 500 chars' }, 400); return true }
    const status = body.status ? String(body.status) : 'active'
    if (!VALID_STATUS.has(status)) { json(res, { error: 'invalid_value', field: 'status', hint: 'status must be active|done|blocked|stale|assigned' }, 400); return true }
    const task_ref = body.task_ref ? String(body.task_ref) : null
    const blocked_by = body.blocked_by ? String(body.blocked_by) : null
    const blocked_reason = body.blocked_reason ? String(body.blocked_reason) : null
    const resolved_by = body.resolved_by ? String(body.resolved_by) : null
    // Cross-tenant write guard: a non-admin caller may only post on behalf of
    // an agent that resolves to their own tenant. '_multi_' (shared) agents
    // can never be written by a non-admin caller either, since the sentinel
    // never equals a real ctx.tenantId. The one exception is a fleet agent's own
    // row: its token names the agent, and the gate has already required a fresh
    // tenant context for a shared one, so a shared agent can post its own state.
    const ownRowOfFleetAgent = ctx.role === 'fleet_agent' // denyForeignAgent above: a fleet_agent that got here named its own agent
    if (ctx.role !== 'admin' && !ownRowOfFleetAgent) {
      const expectedTenant = await resolveAgentTenant(agent_id)
      const callerTenant = ctx.tenantId ?? 'default'
      if (expectedTenant !== callerTenant) {
        json(res, { error: 'forbidden', hint: 'agent not in your tenant' }, 403)
        return true
      }
    }
    try {
      // Under the agent's blackboard lock, like the other check-then-write sequences on its row (message
      // assignment, the done write of a scheduled run).
      if (ownRowOfFleetAgent && ctx.tokenAgentId) {
        // A fleet agent posting its own row: the authorization above has decided (token agent == body agent). The write, the
        // history entry and the audit row run in ONE named system job (a shared agent's `_multi_` row is invisible to its
        // own tenant context under row-level security: see src/web/blackboard-own-row.ts). The agent id handed over is the
        // TOKEN's, and the audit row carries the tenant of the request context.
        const row = await withBlackboardLock(ctx.tokenAgentId, () => postOwnBlackboardRow(
          ctx.tokenAgentId!, ctx.tenantId ?? 'default', { task_ref, status, summary, blocked_by, blocked_reason, resolved_by }))
        json(res, { ok: true, row })
        return true
      }
      const { hadExisting, row } = await withBlackboardLock(agent_id, async () => ({
        hadExisting: await blackboardRowExistsForAgent(agent_id),
        row: await upsertBlackboard(agent_id, { task_ref, status, summary, blocked_by, blocked_reason, resolved_by }),
      }))
      try {
        await writeAgentAuditLog({ agent_id, entity: 'blackboard', action: hadExisting ? 'update' : 'create', entity_id: row.id, detail: { status, task_ref } })
      } catch { /* audit failure must not abort the write */ }
      json(res, { ok: true, row })
    } catch (err) {
      logger.error({ err }, 'blackboard upsert error')
      json(res, { error: 'internal_error', hint: 'internal error' }, 500)
    }
    return true
  }

  const patchMatch = path.match(/^\/api\/blackboard\/([a-zA-Z0-9-]{1,64})$/)
  if (patchMatch && method === 'PATCH') {
    const id = patchMatch[1]
    let body: Record<string, unknown>
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'parse_error', hint: 'invalid JSON' }, 400)
      return true
    }
    if (body.status !== undefined && !VALID_STATUS.has(String(body.status))) {
      json(res, { error: 'invalid_value', field: 'status', hint: 'status must be active|done|blocked|stale|assigned' }, 400)
      return true
    }
    if (body.summary !== undefined && String(body.summary).length > 500) {
      json(res, { error: 'limit_exceeded', field: 'summary', hint: 'summary max 500 chars' }, 400)
      return true
    }
    const updated = await patchBlackboard(id, {
      status: body.status !== undefined ? String(body.status) : undefined,
      summary: body.summary !== undefined ? String(body.summary) : undefined,
      task_ref: Object.prototype.hasOwnProperty.call(body, 'task_ref') ? (body.task_ref as string | null) : undefined,
      blocked_by: body.blocked_by !== undefined ? (body.blocked_by as string | null) : undefined,
      blocked_reason: body.blocked_reason !== undefined ? (body.blocked_reason as string | null) : undefined,
      resolved_by: body.resolved_by !== undefined ? (body.resolved_by as string | null) : undefined,
    }, patchScopeFor(ctx))
    if (!updated) { json(res, { error: 'not_found', hint: 'not found' }, 404); return true }
    try {
      await writeAgentAuditLog({ agent_id: updated.agent_id, entity: 'blackboard', action: 'update', entity_id: updated.id, detail: { status: updated.status, task_ref: updated.task_ref } })
    } catch { /* audit failure must not abort the write */ }
    json(res, { ok: true, row: updated })
    return true
  }

  return false
}
