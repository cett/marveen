// Cells for "the served set of an agent is the same whoever starts the regen". The regen is started by a request of
// tenant co-a, whose context sees neither the availability rows nor the tenant row of co-b under row-level security:
// an agent shared with co-b (enabled there, or its coordinator) must still get no copy of a co-a skill. The requests go
// through the server's gate in its order (token lookup, RBAC in enforce mode, request context, admin scope guard, route).
// Shared by the SQLite run (__tests__/tenant-skill-context.test.ts) and the PostgreSQL run as the app role
// (__tests__/pg/tenant-skill-context.pg.test.ts). Neutral fixtures. The caller of this module provides the mocks.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it } from 'vitest'
import { createSkill, createTenant, dbx, setTenantAgentAvailability, updateTenant } from '../../db.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { answerInvalidTenantToken, requiresAuth, resolveAuth } from '../../web/auth-gate.js'
import { resolveRole, resolveTenantId } from '../../web/authz.js'
import { runRbacGate } from '../../web/rbac-shadow-log.js'
import { dispatchBehindAdminScopeGuard } from '../../web/admin-scope-guard.js'
import { answerRlsRefusal } from '../../web/rls-refusal-response.js'
import { normalizePath } from '../../web/routes/versioning.js'
import { tryHandleSkills } from '../../web/routes/skills.js'
import {
  generateTenantSkillFilesForAgent, regenSingleSkillFile, regenSkillFilesFromSQL, regenTenantSkillFiles,
} from '../../web/skill-regen.js'
import type { RouteContext } from '../../web/routes/types.js'

/** agent-a: co-a, and coordinator of co-b. agent-s: co-a and co-b. agent-b: co-a only (the control). */
export const CONTEXT_CELL_AGENTS = ['agent-a', 'agent-b', 'agent-s']

const SKILL = 'co-a-notes'
const SYSTEM = { kind: 'system' as const, id: null }
const inSystem = <T>(fn: () => Promise<T>): Promise<T> => runAs.system('context-cells', fn)
const asGlobalAdmin = <T>(fn: () => Promise<T>): Promise<T> => runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, fn)
const enable = (tenant: string, agent: string) => asGlobalAdmin(() => setTenantAgentAvailability(tenant, agent, true))
const md = (body: string) => `---\nname: notes\ndescription: d\n---\n${body}\n`

async function mintToken(role: 'admin' | 'fleet_agent', tenantId: string, agentId: string | null): Promise<string> {
  const raw = randomBytes(24).toString('hex')
  await inSystem(() => dbx.run(
    'INSERT INTO api_tokens (token_hash, name, role, tenant_id, agent_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    createHash('sha256').update(raw).digest('hex'), `probe-${raw.slice(0, 8)}`, role, tenantId, agentId, 1,
  ))
  return raw
}

/** One request in the order src/web.ts serves it: the whole handler in the gate's system context, the route in the
 *  caller's. 599 = no route took it. */
function request(token: string, method: string, target: string, body?: unknown): Promise<number> {
  return runAs.system('http-gate', () => handle(token, method, target, body))
}

async function handle(token: string, method: string, target: string, body?: unknown): Promise<number> {
  const data = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = Object.assign(Readable.from(data), { method, url: target, headers: { authorization: `Bearer ${token}`, host: 'localhost' } as Record<string, string>, socket: {} })
  const out = { status: 200 }
  const res = { writeHead(s: number) { out.status = s }, end() {}, setHeader() {}, headersSent: false } as never
  const url = new URL(`http://localhost${target}`)
  const { path } = normalizePath(url.pathname)
  try {
    const auth = await resolveAuth(req as never, url, path, method, 'unused-token', true)
    if (requiresAuth(path, method) && auth.kind === 'none') return 401
    if (answerInvalidTenantToken(auth, path, method, res)) return out.status
    if (auth.kind !== 'token') return 598
    if (!await runRbacGate(auth, method, path, res, 'enforce')) return out.status
    const role = resolveRole(auth)
    const tenantId = resolveTenantId(auth)
    const agentId = role === 'fleet_agent' ? auth.agentId : undefined
    const ctx = { req, res, path, method, url, role, tenantId, agentId, tokenAgentId: auth.agentId, auth: { kind: 'token', tokenName: auth.tokenName } } as unknown as RouteContext
    await runAsRequest({ authenticated: true, role, tenantId, agentId }, () => dispatchBehindAdminScopeGuard(ctx, async () => {
      if (await tryHandleSkills(ctx)) return true
      out.status = 599
      return false
    }))
  } catch (err) {
    if (!answerRlsRefusal(err, res, method, path)) throw err
  }
  return out.status
}

/**
 * @param root   the temp directory of this run
 * @param reset  empties the database before each cell
 */
export function defineTenantSkillContextCells(root: () => string, reset: () => Promise<void>): void {
  const has = (agent: string) => existsSync(join(root(), 'project', 'agents', agent, '.claude', 'skills', SKILL, 'SKILL.md'))
  const holders = () => CONTEXT_CELL_AGENTS.filter(has)

  /** The skill as a row, no file written yet. */
  const seedSkill = () => inSystem(() => createSkill({ id: SKILL, name: 'notes', description: 'd', content: md('one'), tenant_id: 'co-a', is_global: false }, SYSTEM))
  /** The two shared agents become shared: one enabled in co-b, one made its coordinator. */
  const share = async () => {
    await enable('co-b', 'agent-s')
    await inSystem(() => updateTenant('co-b', { main_agent_id: 'agent-a' }))
  }

  beforeEach(async () => {
    await reset()
    rmSync(join(root(), 'project'), { recursive: true, force: true })
    for (const a of CONTEXT_CELL_AGENTS) mkdirSync(join(root(), 'project', 'agents', a, '.claude', 'skills'), { recursive: true })
    await inSystem(async () => {
      await createTenant('co-a', 'A')
      await createTenant('co-b', 'B')
    })
    for (const a of CONTEXT_CELL_AGENTS) await enable('co-a', a)
  })

  const writes: [string, boolean, (token: string) => Promise<number>, number][] = [
    ['POST /api/skills/sql', false, (t) => request(t, 'POST', '/api/skills/sql', { name: 'notes', content: md('one') }), 201],
    ['PUT /api/skills/sql/<id>', true, (t) => request(t, 'PUT', `/api/skills/sql/${SKILL}`, { content: md('two') }), 200],
    ['PUT of a companion file', true, (t) => request(t, 'PUT', `/api/skills/sql/${SKILL}/files/${encodeURIComponent('references/a.md')}`, { content: 'x' }), 201],
  ]

  describe('a regen started by a request of tenant co-a', () => {
    it.each(writes)('%s: only the agent that serves co-a alone gets the skill', async (_name, seeded, write, status) => {
      await share()
      if (seeded) await seedSkill()
      expect(await write(await mintToken('admin', 'co-a', null))).toBe(status)
      expect(holders()).toEqual(['agent-b'])
    })

    // Writes that leave the text alone: a copy is taken away only while it still equals the row, so a write that changes
    // the text leaves the old copy in place (read as hand-edited by reconcileTenantSkill, whatever the caller).
    const sameText: [string, (token: string) => Promise<number>, number][] = [
      ['PUT /api/skills/sql/<id> of the name', (t) => request(t, 'PUT', `/api/skills/sql/${SKILL}`, { name: 'renamed' }), 200],
      ['PUT of a companion file', writes[2]![2], 201],
    ]

    it.each(sameText)('%s: takes the copies away from agents that became shared', async (_name, write, status) => {
      await seedSkill()
      await inSystem(() => regenSingleSkillFile(SKILL, true))
      expect(holders()).toEqual(CONTEXT_CELL_AGENTS)
      await share()
      expect(await write(await mintToken('admin', 'co-a', null))).toBe(status)
      expect(holders()).toEqual(['agent-b'])
    })

    it('the token of an agent of co-a cannot start a tenant skill regen', async () => {
      await share()
      await seedSkill()
      const token = await mintToken('fleet_agent', 'co-a', 'agent-b')
      expect([
        await request(token, 'POST', '/api/skills/sql', { name: 'other', content: md('one') }),
        await request(token, 'PUT', `/api/skills/sql/${SKILL}`, { content: md('two') }),
        await request(token, 'PUT', `/api/skills/sql/${SKILL}/files/${encodeURIComponent('references/a.md')}`, { content: 'x' }),
      ]).toEqual([403, 403, 404])
      expect(holders()).toEqual([])
    })
  })

  // The entry points themselves, called from a tenant and from an agent context (the agent start of a tenant request).
  describe.each([
    ['tenant', <T>(fn: () => Promise<T>) => runAs.tenant('co-a', fn)],
    ['agent', <T>(fn: () => Promise<T>) => runAs.agent('agent-b', 'co-a', fn)],
  ] as const)('a regen called from a %s context', (_kind, within) => {
    it.each([
      ['regenSingleSkillFile', () => regenSingleSkillFile(SKILL, true)],
      ['regenTenantSkillFiles', () => regenTenantSkillFiles('co-a', true)],
      ['regenSkillFilesFromSQL', () => regenSkillFilesFromSQL(false, true)],
      ['generateTenantSkillFilesForAgent', async () => { for (const a of CONTEXT_CELL_AGENTS) await generateTenantSkillFilesForAgent(a, true) }],
    ] as [string, () => Promise<unknown>][])('%s writes nothing to a shared agent', async (_name, pass) => {
      await share()
      await seedSkill()
      await within(pass)
      expect(holders()).toEqual(['agent-b'])
    })
  })
}
