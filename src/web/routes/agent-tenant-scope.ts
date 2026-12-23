import type { RouteContext } from './types.js'
import { getEnabledAgentsForTenant, isTenantAgentEnabled } from '../../db.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { resolveSkillHomeTenant } from '../../db/skill-home.js'
import { isGlobalAdmin } from './global-admin.js'

// One definition of "which agents may this caller see", shared by every
// agent-reading endpoint so the Agents grid, the org chart and the per-agent
// sub-resources can never drift apart again (the org chart once listed every
// agent while the grid was correctly scoped).
//
// Rule: admin sees everything. Any other role -- including an unresolved one --
// sees only the agents explicitly enabled=1 for its tenant in
// tenant_agent_availability (deny-by-default, see
// 0026_tenant_agent_availability.sql). The check is on the role, never on
// tenantId === null (see RouteContext.tenantId).

type Caller = Pick<RouteContext, 'role' | 'tenantId'>

export function isAdminCaller(ctx: Caller): boolean {
  return ctx.role === 'admin'
}

/** Names the caller may see; null means "no filter" (admin). */
export async function visibleAgentSet(ctx: Caller): Promise<Set<string> | null> {
  if (isAdminCaller(ctx)) return null
  return new Set(await getEnabledAgentsForTenant(ctx.tenantId ?? 'default'))
}

export async function callerCanSeeAgent(ctx: Caller, name: string): Promise<boolean> {
  if (isAdminCaller(ctx)) return true
  return isTenantAgentEnabled(ctx.tenantId ?? 'default', name)
}

/**
 * May the caller WRITE the skills of this agent (its skills directory and its agent/ rows)? Seeing an agent is not enough:
 * the write routes replace and delete files, which no database policy protects.
 *
 * A global admin may write any agent. A tenant admin may write an agent whose home tenant is its own (the tenant that owns
 * the agent's own skills, src/db/skill-home.ts). A shared agent has no home tenant, so only a global admin writes it. The
 * main agent is a global admin's too, whatever tenant it is enabled for: its directory is the fleet-wide ~/.claude/skills.
 */
export async function callerMayWriteAgent(ctx: RouteContext, agentId: string): Promise<boolean> {
  if (isGlobalAdmin(ctx)) return true
  if (ctx.role !== 'admin' || agentId === MAIN_AGENT_ID) return false
  return await resolveSkillHomeTenant(agentId) === ctx.tenantId
}

/** Narrow the tenant-membership fields of an agent summary to what the caller
 *  may know. Admin gets them untouched. Everyone else keeps only their OWN
 *  tenant: an agent shared with another tenant must not reveal that tenant's
 *  id or display name. */
export function scopeTenantFieldsToCaller<T extends {
  primaryTenantId?: string | null
  tenantIds?: string[]
  tenantNames?: Record<string, string>
}>(summary: T, ctx: Caller): T {
  if (isAdminCaller(ctx)) return summary
  const own = ctx.tenantId ?? 'default'
  const out: T = { ...summary }
  if (out.tenantIds !== undefined) out.tenantIds = out.tenantIds.filter(id => id === own)
  if (out.tenantNames !== undefined) {
    out.tenantNames = own in out.tenantNames ? { [own]: out.tenantNames[own] } : {}
  }
  if (out.primaryTenantId !== undefined && out.primaryTenantId !== own) out.primaryTenantId = null
  return out
}
