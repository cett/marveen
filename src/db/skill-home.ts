// The HOME TENANT of an agent: the tenant that owns the agent's own skills (rows `agent/<agentId>/<dir>`), and the
// invariant built on it.
//
// Home tenant, from the SERVED SET of the agent (getServedTenantIds), never from the context of the current call:
//   0 served   -> 'default'
//   1 served   -> that tenant
//   2+ served  -> none (a shared agent): its directory is visible from every tenant it serves, so a tenant-owned file
//                 there would leak; nobody stamps a new row for it
//
// Invariant I1: a canonical file is generated only from a row whose tenant is 'fleet', or the home tenant of the agent
// named in the id. A `global/` row is generated only as 'fleet'. So a tenant cannot plant a file into the directory of
// an agent of another tenant, whatever it managed to write into the table.

import { MAIN_AGENT_ID } from '../config.js'
import { parseCanonicalSkillId } from '../skill-class.js'
import { getServedTenantIds } from './agents.js'
import { runAs, SKILL_HOME_JOB } from './context.js'
import { getSkill } from './tasks.js'

/** The one spelling an agent id has (what sanitizeAgentName produces). */
const AGENT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** The home tenant of an agent; null for a shared agent and for an id that is not spelled as an agent id. */
export async function resolveSkillHomeTenant(agentId: string): Promise<string | null> {
  // 'Agent-B' serves no tenant and would answer 'default', while on a case-insensitive file system its directory IS the
  // one of 'agent-b'. Another spelling of a name has no home, so no row of it is stamped or generated.
  if (agentId !== MAIN_AGENT_ID && !AGENT_ID.test(agentId)) return null
  // The served set spans tenants: a tenant or agent context sees its own tenant's rows only under row-level security and
  // would answer 'default' for an agent of another tenant. The narrow system context hands back ONE value.
  return runAs.system(SKILL_HOME_JOB, async () => {
    const served = await getServedTenantIds(agentId)
    if (served.length === 0) return 'default'
    return served.length === 1 ? served[0]! : null
  })
}

/**
 * I1 for a list of install-class rows: the ones whose canonical file may be generated, and the others (a canonical row
 * of a tenant that is not the home tenant of its agent). Each agent's home tenant is read once.
 */
export async function splitByHomeTenant<T extends { id: string; tenant_id: string }>(rows: readonly T[]): Promise<{ home: T[]; foreign: T[] }> {
  const homes = new Map<string, string | null>()
  const out: { home: T[]; foreign: T[] } = { home: [], foreign: [] }
  for (const row of rows) {
    if (row.tenant_id === 'fleet') { out.home.push(row); continue }
    const canonical = parseCanonicalSkillId(row.id)
    if (canonical?.scope !== 'agent') { out.foreign.push(row); continue }
    let home = homes.get(canonical.agentId)
    if (home === undefined) {
      home = await resolveSkillHomeTenant(canonical.agentId)
      homes.set(canonical.agentId, home)
    }
    ;(home === row.tenant_id ? out.home : out.foreign).push(row)
  }
  return out
}

/** I1 for one install-class row. */
export async function mayGenerateCanonicalFile(row: { id: string; tenant_id: string }): Promise<boolean> {
  return (await splitByHomeTenant([row])).home.length === 1
}

/**
 * The tenant a writer stamps on a NEW row of this id: the home tenant of the agent in an `agent/` id, 'fleet' for any
 * other id. null = the agent is shared, and nobody stamps a row for it: the writer refuses by name. The value goes into
 * the row only, never into an error message.
 */
export async function resolveNewSkillRowTenant(id: string): Promise<string | null> {
  const canonical = parseCanonicalSkillId(id)
  return canonical?.scope === 'agent' ? resolveSkillHomeTenant(canonical.agentId) : 'fleet'
}

/**
 * Whether a row with this id exists in ANY tenant: one boolean. For a delete that removed nothing in the caller's scope,
 * to tell "there is no row" (a skill that lives on disk only) from "there is a row the caller may not delete".
 */
export async function skillRowExistsAnywhere(id: string): Promise<boolean> {
  return runAs.system(SKILL_HOME_JOB, async () => await getSkill(id) !== undefined)
}
