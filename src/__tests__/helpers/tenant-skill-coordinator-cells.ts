// Cells for "a tenant skill is generated only under an agent that serves one tenant, the coordinated tenant counted".
// Shared by the SQLite run (__tests__/tenant-skill-coordinator.test.ts) and the PostgreSQL run as the app role
// (__tests__/pg/tenant-skill-coordinator.pg.test.ts). Real database, real regen, real files. Neutral fixtures. The
// caller of this module provides the mocks (home, config, agents).
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createSkill, createTenant, setTenantAgentAvailability, updateTenant } from '../../db.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import {
  generateTenantSkillFilesForAgent, regenSingleSkillFile, regenSkillFilesFromSQL, regenTenantSkillFiles,
} from '../../web/skill-regen.js'

export const COORDINATOR_CELL_AGENTS = ['agent-a', 'agent-b', 'agent-c']

const SKILL = 'co-b-notes'
const SYSTEM = { kind: 'system' as const, id: null }
const inSystem = <T>(fn: () => Promise<T>): Promise<T> => runAs.system('coordinator-cells', fn)
const asGlobalAdmin = <T>(fn: () => Promise<T>): Promise<T> => runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, fn)
const enable = (tenant: string, agent: string) => asGlobalAdmin(() => setTenantAgentAvailability(tenant, agent, true))
const coordinate = (tenant: string, agent: string) => inSystem(() => updateTenant(tenant, { main_agent_id: agent }))

/**
 * @param root   the temp directory of this run
 * @param reset  empties the database before each cell
 */
export function defineTenantSkillCoordinatorCells(root: () => string, reset: () => Promise<void>): void {
  const fileOf = (agent: string) => join(root(), 'project', 'agents', agent, '.claude', 'skills', SKILL, 'SKILL.md')
  const has = (agent: string) => existsSync(fileOf(agent))

  beforeEach(async () => {
    await reset()
    rmSync(join(root(), 'project'), { recursive: true, force: true })
    for (const a of COORDINATOR_CELL_AGENTS) mkdirSync(join(root(), 'project', 'agents', a, '.claude', 'skills'), { recursive: true })
    await inSystem(async () => {
      await createTenant('co-a', 'A')
      await createTenant('co-b', 'B')
      await createSkill({ id: SKILL, name: 'notes', description: 'd', content: '---\nname: notes\ndescription: d\n---\nbody\n', tenant_id: 'co-b', is_global: false }, SYSTEM)
    })
    // agent-b serves co-b only; agent-a is enabled for co-b, each cell decides whether it also coordinates co-a
    await enable('co-b', 'agent-a')
    await enable('co-b', 'agent-b')
  })

  const passes: [string, () => Promise<unknown>][] = [
    ['the single-skill regen', () => regenSingleSkillFile(SKILL, true)],
    ['the per-tenant regen', () => regenTenantSkillFiles('co-b', true)],
    ['the bulk regen', () => regenSkillFilesFromSQL(false, true)],
    ['the agent start', () => generateTenantSkillFilesForAgent('agent-a', true).then(() => generateTenantSkillFilesForAgent('agent-b', true))],
  ]

  describe('the coordinator of another tenant is a shared agent', () => {
    it.each(passes)('%s writes nothing into its folder', async (_name, pass) => {
      await coordinate('co-a', 'agent-a')
      await pass()
      expect(has('agent-a')).toBe(false)
      expect(has('agent-b')).toBe(true)
    })

    it.each(passes.slice(0, 3))('%s takes an already written copy away', async (_name, pass) => {
      await regenSingleSkillFile(SKILL, true)
      expect(has('agent-a')).toBe(true)
      await coordinate('co-a', 'agent-a')
      await pass()
      expect(has('agent-a')).toBe(false)
      expect(has('agent-b')).toBe(true)
    })

    it('an agent that serves only one tenant still receives it, coordinator or not', async () => {
      await coordinate('co-b', 'agent-c') // coordinates the tenant it is also enabled for: one served tenant, not two
      await enable('co-b', 'agent-c')
      await regenSingleSkillFile(SKILL, true)
      expect(has('agent-a')).toBe(true)
      expect(has('agent-b')).toBe(true)
      expect(has('agent-c')).toBe(true)
    })
  })
}
