// The two CLASSES of a row of the skills table, told apart by this file alone.
//
// `skills.tenant_id` is the row-level-security owner of the row. It used to carry the distribution class as well
// ('fleet' = generated at the canonical path, anything else = a tenant skill copied to the agents of its tenant). Since
// an agent's own skills are owned by the agent's home tenant, the class comes from the id:
//
//   install skill  the tenant is 'fleet', or the id is canonical (`agent/<agentId>/<dir>`, `global/<dir>`): one SKILL.md
//                  at one canonical path (resolveSkillPath in web/skill-regen.ts)
//   tenant skill   everything else (`<tenant>-<slug>`): generated under the agents of the owner and grantee tenants
//
// The class says WHERE a row's file goes, not WHETHER it may be written: that is invariant I1 (db/skill-home.ts).

export type CanonicalSkillId = { scope: 'global' } | { scope: 'agent'; agentId: string; dir: string }

/** The parts of a canonical id, or null for any other id. Structural only: path safety stays with resolveSkillPath. */
export function parseCanonicalSkillId(id: string): CanonicalSkillId | null {
  const parts = id.split('/')
  if (parts.some(p => p === '' || p === '.' || p === '..')) return null
  if (parts.length === 2 && parts[0] === 'global') return { scope: 'global' }
  if (parts.length === 3 && parts[0] === 'agent') return { scope: 'agent', agentId: parts[1]!, dir: parts[2]! }
  return null
}

/** True for a row generated at its canonical path (never copied to the agents of a tenant). */
export function isInstallSkill(row: { id: string; tenant_id: string }): boolean {
  return row.tenant_id === 'fleet' || parseCanonicalSkillId(row.id) !== null
}
