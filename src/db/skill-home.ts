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

import { parseCanonicalSkillId } from '../skill-class.js'
import { getServedTenantIds } from './agents.js'
import { runAs, SKILL_HOME_JOB } from './context.js'

/** The home tenant of an agent, or null for a shared agent. */
export async function resolveSkillHomeTenant(agentId: string): Promise<string | null> {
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
