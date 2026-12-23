// Cells for "an agent's own skills follow its first tenant". Shared by the SQLite run (__tests__/skill-home-move.test.ts)
// and the PostgreSQL run as the app role (__tests__/pg/skill-home-move.pg.test.ts). The writers run in the context a
// request gives their caller; the agent then uses its skill through the real routes. Neutral fixtures. The caller of
// this module provides the mocks (home, config, agents).
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it } from 'vitest'
import { createSkill, createTenant, dbx, deleteSkill, setTenantAgentAvailability, updateTenant } from '../../db.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { recordHookContext } from '../../db/hook-tenant-reads.js'
import { answerRlsRefusal } from '../../web/rls-refusal-response.js'
import { regenSingleSkillFile } from '../../web/skill-regen.js'
import { tryHandleSkills } from '../../web/routes/skills.js'
import { tryHandleHooksTenant } from '../../web/routes/hooks-tenant.js'
import type { RouteContext } from '../../web/routes/types.js'

export const MOVE_AGENTS = ['agent-a', 'agent-a-two', 'agent-c']
export const MOVE_MAIN = 'agent-main'

const SYSTEM = { kind: 'system' as const, id: null }
const inSystem = <T>(fn: () => Promise<T>): Promise<T> => runAs.system('move-test', fn)
const asGlobalAdmin = <T>(fn: () => Promise<T>): Promise<T> => runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, fn)
const asTenantAdmin = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> => runAsRequest({ authenticated: true, role: 'admin', tenantId }, fn)
const enable = (tenant: string, agent: string, on = true) => asGlobalAdmin(() => setTenantAgentAvailability(tenant, agent, on))
const md = (name: string, body: string) => `---\nname: ${name}\ndescription: d\n---\n${body}\n`

async function asAgent(agentId: string, tenantId: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {} })
  const out = { status: 200, body: {} as Record<string, unknown> }
  const res = { writeHead(s: number) { out.status = s }, end(b?: string) { out.body = JSON.parse(b?.toString() || '{}') }, setHeader() {}, headersSent: false } as never
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = {
    req, res, path: url.pathname, method, url, role: 'fleet_agent', tenantId, tokenAgentId: agentId, agentId, auth: { kind: 'token', tokenName: 'probe' },
  } as unknown as RouteContext
  try {
    await runAsRequest({ authenticated: true, role: 'fleet_agent', tenantId, agentId }, async () => await tryHandleSkills(ctx) || await tryHandleHooksTenant(ctx))
  } catch (err) {
    if (!answerRlsRefusal(err, res, method, url.pathname)) throw err
  }
  return out
}

/**
 * @param root        the temp directory of this run
 * @param reset       empties the database (and removes a `breakMoves` trigger) before each cell
 * @param breakMoves  makes every later UPDATE of a skills row fail
 */
export function defineSkillHomeMoveCells(root: () => string, reset: () => Promise<void>, breakMoves: () => Promise<void>): void {
  const fileOf = (agent: string, dir: string) => join(root(), 'project', 'agents', agent, '.claude', 'skills', dir, 'SKILL.md')

  async function seed(id: string, tenant: string, isGlobal = false): Promise<void> {
    const name = id.slice(id.lastIndexOf('/') + 1)
    await inSystem(() => createSkill({ id, name, description: 'd', content: md(name, 'one'), tenant_id: tenant, is_global: isGlobal }, SYSTEM))
  }
  const tenantOf = async (id: string) => (await inSystem(() => dbx.get<{ tenant_id: string }>('SELECT tenant_id FROM skills WHERE id = ?', id)))?.tenant_id
  const revisionTenants = async (id: string) =>
    (await inSystem(() => dbx.all<{ tenant_id: string }>('SELECT DISTINCT tenant_id FROM skill_revisions WHERE skill_id = ? ORDER BY tenant_id', id))).map((r) => r.tenant_id)
  const enabledIn = async (agent: string) =>
    (await inSystem(() => dbx.all<{ tenant_id: string }>('SELECT tenant_id FROM tenant_agent_availability WHERE agent_id = ? AND enabled = 1 ORDER BY tenant_id', agent))).map((r) => r.tenant_id)

  beforeEach(async () => {
    await reset()
    rmSync(join(root(), 'project'), { recursive: true, force: true })
    for (const a of MOVE_AGENTS) mkdirSync(join(root(), 'project', 'agents', a, '.claude', 'skills'), { recursive: true })
    await inSystem(async () => {
      await createTenant('co-a', 'A')
      await createTenant('co-b', 'B')
    })
    await seed('agent/agent-a/notes', 'default')
  })

  describe('the first tenant of an agent takes its own skills', () => {
    it('rows and revisions move, a deleted skill included; nothing else does', async () => {
      await seed('agent/agent-a/gone', 'default')
      await inSystem(() => deleteSkill('agent/agent-a/gone', SYSTEM))
      await seed('agent/agent-a-two/notes', 'default') // the name starts with the same letters
      await seed('agent/agent-c/notes', 'default')
      await seed('agent/agent-a/foreign', 'co-b')
      await seed('global/agent-a', 'fleet', true)

      await enable('co-a', 'agent-a')

      expect(await tenantOf('agent/agent-a/notes')).toBe('co-a')
      expect(await revisionTenants('agent/agent-a/notes')).toEqual(['co-a'])
      expect(await revisionTenants('agent/agent-a/gone')).toEqual(['co-a'])
      expect(await tenantOf('agent/agent-a-two/notes')).toBe('default')
      expect(await revisionTenants('agent/agent-a-two/notes')).toEqual(['default'])
      expect(await tenantOf('agent/agent-c/notes')).toBe('default')
      expect(await tenantOf('agent/agent-a/foreign')).toBe('co-b')
      expect(await tenantOf('global/agent-a')).toBe('fleet')
    })

    it('the agent then reads, updates and deletes its skill, and the skill gate lets it through', async () => {
      await regenSingleSkillFile('agent/agent-a/notes', true)
      await enable('co-a', 'agent-a')
      const path = `/api/skills/sql/${encodeURIComponent('agent/agent-a/notes')}`

      expect((await asAgent('agent-a', 'co-a', 'GET', path)).status).toBe(200)
      const gate = await asAgent('agent-a', 'co-a', 'POST', '/api/hooks/skill-gate', { targets: [{ kind: 'skill', value: 'notes', folded: 'notes' }] })
      expect(gate).toMatchObject({ status: 200, body: { skills: [] } })
      expect((await asAgent('agent-a', 'co-a', 'PUT', path, { content: md('notes', 'two') })).status).toBe(200)
      expect((await asAgent('agent-a', 'co-a', 'DELETE', path)).status).toBe(200)
      expect(existsSync(fileOf('agent-a', 'notes'))).toBe(false)
    })

    it('a new main agent of a tenant takes its skills', async () => {
      await asGlobalAdmin(() => updateTenant('co-a', { main_agent_id: 'agent-a' }))
      expect(await tenantOf('agent/agent-a/notes')).toBe('co-a')
      expect(await revisionTenants('agent/agent-a/notes')).toEqual(['co-a'])
    })

    it('a re-enabled tenant gives its main agent the skills written while it was off', async () => {
      await asGlobalAdmin(() => updateTenant('co-a', { disabled: true }))
      await asGlobalAdmin(() => updateTenant('co-a', { main_agent_id: 'agent-a' }))
      expect(await tenantOf('agent/agent-a/notes')).toBe('default')
      await asGlobalAdmin(() => updateTenant('co-a', { disabled: false }))
      expect(await tenantOf('agent/agent-a/notes')).toBe('co-a')
    })

    it('from one tenant to another only the default rows move', async () => {
      await enable('co-a', 'agent-a')
      await enable('co-a', 'agent-a', false)
      await seed('agent/agent-a/later', 'default')
      await enable('co-b', 'agent-a')
      expect(await tenantOf('agent/agent-a/notes')).toBe('co-a')
      expect(await revisionTenants('agent/agent-a/notes')).toEqual(['co-a'])
      expect(await tenantOf('agent/agent-a/later')).toBe('co-b')
    })

    it('a second tenant moves nothing: the skill stays with the first one, and the gate answers accordingly', async () => {
      await enable('co-a', 'agent-a')
      await seed('agent/agent-a/later', 'default')
      await enable('co-b', 'agent-a')
      expect(await tenantOf('agent/agent-a/later')).toBe('default')
      expect(await tenantOf('agent/agent-a/notes')).toBe('co-a')

      // The hook lets a skill of the current tenant through and denies one of another tenant ('*') that is not granted.
      for (const [current, owner] of [['co-a', 'co-a'], ['co-b', '*']] as const) {
        expect(await recordHookContext('agent-a', 'bound', current, 'channel', 'session-1')).toBe(true)
        const gate = await asAgent('agent-a', current, 'POST', '/api/hooks/skill-gate', { targets: [{ kind: 'skill', value: 'notes', folded: 'notes' }] })
        expect(gate.status).toBe(200)
        expect(gate.body['skills']).toMatchObject([{ id: 'agent/agent-a/notes', tenant_id: owner, granted: [] }])
      }
    })

    it('the default tenant and a disable move nothing', async () => {
      await enable('default', 'agent-a')
      await enable('co-a', 'agent-a', false)
      expect(await tenantOf('agent/agent-a/notes')).toBe('default')
    })

    it('running it again changes nothing', async () => {
      await enable('co-a', 'agent-a')
      const rows = () => inSystem(() => dbx.all('SELECT * FROM skill_revisions ORDER BY skill_id, seq'))
      const before = await rows()
      await enable('co-a', 'agent-a')
      expect(await rows()).toEqual(before)
    })

    it('a failing move rolls the assignment back', async () => {
      await breakMoves()
      await expect(enable('co-a', 'agent-a')).rejects.toThrow(/move refused/)
      await expect(asGlobalAdmin(() => updateTenant('co-a', { main_agent_id: 'agent-a' }))).rejects.toThrow(/move refused/)
      expect(await enabledIn('agent-a')).toEqual([])
      expect((await inSystem(() => dbx.get<{ main_agent_id: string | null }>('SELECT main_agent_id FROM tenants WHERE id = ?', 'co-a')))?.main_agent_id).toBeNull()
      expect(await tenantOf('agent/agent-a/notes')).toBe('default')
      // the revisions were updated before the statement that failed: rolled back with it
      expect(await revisionTenants('agent/agent-a/notes')).toEqual(['default'])
    })

    it('a tenant admin assigning an agent to itself does not pull its skills in', async () => {
      await asTenantAdmin('co-a', () => setTenantAgentAvailability('co-a', 'agent-a', true))
      expect(await enabledIn('agent-a')).toEqual(['co-a'])
      expect(await tenantOf('agent/agent-a/notes')).toBe('default')
      expect(await revisionTenants('agent/agent-a/notes')).toEqual(['default'])
    })

    it('the rows of the main agent stay', async () => {
      await seed(`agent/${MOVE_MAIN}/notes`, 'default')
      await enable('co-a', MOVE_MAIN)
      expect(await tenantOf(`agent/${MOVE_MAIN}/notes`)).toBe('default')
    })
  })
}
