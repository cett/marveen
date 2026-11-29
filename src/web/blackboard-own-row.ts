// The blackboard post of a fleet agent about ITS OWN row (POST /api/blackboard, the `ownRowOfFleetAgent` branch).
//
// Why a system context. The agent's request runs as `runAs.agent(agentId, <its tenant context>)`. Under row-level security
// (FORCEd, `tenant_id = app.tenant() OR privileged`) such a context cannot write the row of an agent that serves two or more
// tenants: the row is stamped `_multi_` (resolveAgentTenant), and
//   - resolveAgentTenant itself reads `tenant_agent_availability` under the same policy, so it sees only the context tenant's
//     availability row and answers that tenant instead of `_multi_`,
//   - the placeholder INSERT then conflicts with the existing `_multi_` row (DO NOTHING, 0 rows) and the locked read cannot see
//     it either: "the row was removed twice while it was being written", an HTTP 500.
// A shared-only branch would need the same privileged read to find out whether the agent IS shared, so the job is uniform: the
// result for an agent that serves one tenant is unchanged (the privileged resolveAgentTenant answers the same tenant), and
// an agent with no availability row stays `default`.
//
// What the privilege may touch, and what it never decides:
//   - the AUTHORIZATION happens before the job, in the route: the caller is a fleet_agent token and the body names the token's
//     own agent (callerMayActAs). Any other agent's row, any other principal and the admin routes do not come here.
//   - the agent id is a PARAMETER of the job and the route passes the TOKEN's agent id, never a value read from the body.
//   - the statements are the ones the request ran before: the row of that agent (fleet_blackboard), its history entry, the
//     audit row of that agent and the availability read of resolveAgentTenant. No RLS policy is touched.
//   - upsertBlackboard calls deactivatePlanForAgent (src/db/agents.ts) after a `done` post that changed the row, so that plan-binding
//     deactivation runs in the privileged job too; it is keyed on the same agent id (the token's), nothing else is reached.
//   - the AUDIT row is stamped with the tenant of the request's context (the caller passes it), NOT with `_multi_` and not with the
//     tenant the row has: an audit row whose tenant is not the context's is exactly the hook_audit_log refusal (42501) of a shared agent.
import { runAs } from '../db/context.js'
import { upsertBlackboard, blackboardRowExistsForAgent, writeAgentAuditLog, type BlackboardRow } from '../db.js'

/** The fields a post may carry; the same shape upsertBlackboard takes. */
export interface OwnBlackboardPost {
  task_ref?: string | null
  status?: string
  summary: string
  blocked_by?: string | null
  blocked_reason?: string | null
  resolved_by?: string | null
}

/**
 * Posts the row of `agentId` (the TOKEN's agent, authorized by the route) and files the audit row, in one named system job.
 * `contextTenantId` is the tenant of the request's context (the audit row's tenant). Returns the row as written. An audit failure
 * never fails the post (as before); a failure of the write itself propagates, so the route answers 500 as it always did.
 */
export function postOwnBlackboardRow(
  agentId: string,
  contextTenantId: string,
  data: OwnBlackboardPost,
): Promise<BlackboardRow> {
  // `runAs.system` with the DEFAULT options, not `systemJob` (which opens the context with inheritTrace: false): this is part of
  // the request, not a background job started by a timer, so the audit row keeps the trace of the request that posted.
  return runAs.system('blackboard-own-row', async () => {
    const hadExisting = await blackboardRowExistsForAgent(agentId)
    const row = await upsertBlackboard(agentId, data)
    try {
      await writeAgentAuditLog({
        agent_id: agentId,
        entity: 'blackboard',
        action: hadExisting ? 'update' : 'create',
        entity_id: row.id,
        detail: { status: data.status ?? 'active', task_ref: data.task_ref ?? null },
        tenant_id: contextTenantId,
      })
    } catch { /* audit failure must not abort the write */ }
    return row
  })
}
