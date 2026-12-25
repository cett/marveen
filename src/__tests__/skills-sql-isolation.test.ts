import { describe, it, expect, vi } from 'vitest'
import { Readable } from 'node:stream'
import {
  createSkill, getSkill, updateSkill, deleteSkill,
  listSkillsForTenant, listAllSkills,
  grantSkillAccess, revokeSkillAccess, listSkillAccess,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { tryHandleSkills } from '../web/routes/skills.js'
import type { RouteContext } from '../web/routes/types.js'

// The access routes regenerate the skill's file: stubbed, or the test writes into the checkout's own agents/ directory.
vi.mock('../web/skill-regen.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/skill-regen.js')>()),
  regenSingleSkillFile: vi.fn().mockResolvedValue({ reason: 'ok' }),
  removeGeneratedSkillFile: vi.fn().mockResolvedValue({ removed: true, reason: null }),
  removeGeneratedCompanionFile: vi.fn().mockResolvedValue(undefined),
}))

function makeSkillCtx(
  method: string, path: string,
  opts: { role?: string; tenantId?: string | null; body?: object } = {},
): { ctx: RouteContext; out: { status: number; body: unknown } } {
  const buf = opts.body ? Buffer.from(JSON.stringify(opts.body)) : Buffer.alloc(0)
  // a real stream: the body stays buffered until the route listens, which may be after its database lookups
  const req = Readable.from(buf.length ? [buf] : []) as any
  req.method = method
  req.headers = {}
  const out = { status: 200, body: null as unknown }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b ?? '{}') } catch { out.body = b } },
    setHeader: () => {},
    pipe: () => {},
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = {
    req, res, path: url.pathname, method, url,
    role: opts.role ?? 'viewer',
    tenantId: opts.tenantId !== undefined ? opts.tenantId : 'default-tenant',
    auth: opts.role === 'admin' && opts.tenantId === null ? { kind: 'session', user: 'probe-admin' } : undefined,
  } as RouteContext
  return { ctx, out }
}

// Integration tests on a real test database.
// Verifies tenant isolation for SQL-backed skills (716).

useTestDb()

const SYSTEM = { kind: 'system' as const, id: null }
const ids = async (tenantId: string): Promise<string[]> => (await listSkillsForTenant(tenantId)).map(s => s.id).sort()

describe('SQL skills tenant isolation (716)', () => {
  it('tenant A cannot see tenant B skills via listSkillsForTenant', async () => {
    await createSkill({ id: 'iso-acme-skill', name: 'Acme Skill', content: 'content A', tenant_id: 'iso-acme' }, SYSTEM)
    await createSkill({ id: 'iso-corp-skill', name: 'Corp Skill', content: 'content B', tenant_id: 'iso-corp' }, SYSTEM)

    const acmeSkills = await listSkillsForTenant('iso-acme')
    expect(acmeSkills.some(s => s.id === 'iso-acme-skill')).toBe(true)
    expect(acmeSkills.some(s => s.id === 'iso-corp-skill')).toBe(false)

    const corpSkills = await listSkillsForTenant('iso-corp')
    expect(corpSkills.some(s => s.id === 'iso-corp-skill')).toBe(true)
    expect(corpSkills.some(s => s.id === 'iso-acme-skill')).toBe(false)
  })

  it('fleet skills (tenant_id=fleet, is_global=1) are NOT visible to B2B tenants by default', async () => {
    await createSkill({ id: 'iso-acme-skill', name: 'Acme Skill', content: 'content A', tenant_id: 'iso-acme' }, SYSTEM)
    await createSkill({ id: 'fleet-priv-skill', name: 'Fleet Private', content: 'fleet content', tenant_id: 'fleet', is_global: true }, SYSTEM)

    const visibleToTenant = await listSkillsForTenant('iso-acme')
    expect(visibleToTenant.some(s => s.id === 'fleet-priv-skill')).toBe(false)
    expect(visibleToTenant.map(s => s.id)).toEqual(['iso-acme-skill'])
  })

  it('fleet skill becomes visible after explicit grantSkillAccess', async () => {
    await createSkill({ id: 'fleet-granted-skill', name: 'Fleet Granted', content: 'fleet content', tenant_id: 'fleet', is_global: true }, SYSTEM)
    await grantSkillAccess('fleet-granted-skill', 'iso-acme', 'admin')

    const skills = await listSkillsForTenant('iso-acme')
    expect(skills.some(s => s.id === 'fleet-granted-skill')).toBe(true)
    // the grant names one tenant
    expect(await ids('iso-corp')).toEqual([])
  })

  it('revokeSkillAccess removes the visibility for the granted tenant', async () => {
    await createSkill({ id: 'fleet-revoke-skill', name: 'Fleet Revoke', content: 'content', tenant_id: 'fleet', is_global: true }, SYSTEM)
    await grantSkillAccess('fleet-revoke-skill', 'iso-acme', 'admin')
    await grantSkillAccess('fleet-revoke-skill', 'iso-corp', 'admin')
    await revokeSkillAccess('fleet-revoke-skill', 'iso-acme')

    const skills = await listSkillsForTenant('iso-acme')
    expect(skills.some(s => s.id === 'fleet-revoke-skill')).toBe(false)
    expect(await ids('iso-corp')).toEqual(['fleet-revoke-skill'])
  })

  it('deleteSkill cascades skill_tenant_access rows', async () => {
    await createSkill({ id: 'cascade-skill', name: 'Cascade', content: 'content', tenant_id: 'iso-acme' }, SYSTEM)
    await grantSkillAccess('cascade-skill', 'iso-corp', 'admin')
    await createSkill({ id: 'keep-skill', name: 'Keep', content: 'content', tenant_id: 'iso-acme' }, SYSTEM)
    await grantSkillAccess('keep-skill', 'iso-corp', 'admin')

    await deleteSkill('cascade-skill', SYSTEM)

    const corpSkills = await listSkillsForTenant('iso-corp')
    expect(corpSkills.some(s => s.id === 'cascade-skill')).toBe(false)
    const access = await listSkillAccess('cascade-skill')
    expect(access).toHaveLength(0)
    expect(await listSkillAccess('keep-skill')).toHaveLength(1)
  })

  it('updateSkill updates content and description', async () => {
    await createSkill({ id: 'update-skill', name: 'Update Me', content: 'v1', tenant_id: 'iso-acme' }, SYSTEM)
    await createSkill({ id: 'other-skill', name: 'Other', content: 'v1', tenant_id: 'iso-corp' }, SYSTEM)
    const result = await updateSkill('update-skill', { content: 'v2', description: 'updated desc' }, SYSTEM)
    expect(result.outcome === 'updated' && result.skill.content).toBe('v2')
    expect(result.outcome === 'updated' && result.skill.description).toBe('updated desc')
    expect((await getSkill('other-skill'))?.content).toBe('v1')
  })

  it('updateSkill on non-existent id returns not_found', async () => {
    await createSkill({ id: 'other-skill', name: 'Other', content: 'v1', tenant_id: 'iso-corp' }, SYSTEM)
    const result = await updateSkill('does-not-exist-xyz', { content: 'x' }, SYSTEM)
    expect(result.outcome).toBe('not_found')
    expect((await getSkill('other-skill'))?.content).toBe('v1')
  })

  it('getSkill returns undefined for unknown id', async () => {
    await createSkill({ id: 'other-skill', name: 'Other', content: 'v1', tenant_id: 'iso-corp' }, SYSTEM)
    expect(await getSkill('no-such-skill-xyz')).toBeUndefined()
  })

  it('listAllSkills returns skills from all tenants', async () => {
    await createSkill({ id: 'all-acme', name: 'All Acme', content: 'ca', tenant_id: 'iso-acme-all' }, SYSTEM)
    await createSkill({ id: 'all-corp', name: 'All Corp', content: 'cb', tenant_id: 'iso-corp-all' }, SYSTEM)
    await createSkill({ id: 'all-fleet', name: 'All Fleet', content: 'cc', tenant_id: 'fleet', is_global: true }, SYSTEM)

    const all = await listAllSkills()
    expect(all.some(s => s.id === 'all-acme')).toBe(true)
    expect(all.some(s => s.id === 'all-corp')).toBe(true)
    expect(all.some(s => s.id === 'all-fleet')).toBe(true)
  })

  it('grantSkillAccess is idempotent (double-grant does not throw)', async () => {
    await createSkill({ id: 'idempotent-skill', name: 'Idempotent', content: 'c', tenant_id: 'iso-acme' }, SYSTEM)
    await grantSkillAccess('idempotent-skill', 'iso-corp', 'admin')
    await expect(grantSkillAccess('idempotent-skill', 'iso-corp', 'admin')).resolves.not.toThrow()
    expect(await listSkillAccess('idempotent-skill')).toHaveLength(1)
  })
})

describe('SQL skills route: IDOR null-tenant guard (716 security)', () => {
  it('GET /api/skills/sql/:id returns 404 when caller has no tenant scope (fail-closed)', async () => {
    await createSkill({ id: 'idor-test-skill', name: 'IDOR Test', content: 'secret', tenant_id: 'victim-tenant' }, SYSTEM)
    const { ctx, out } = makeSkillCtx('GET', '/api/skills/sql/idor-test-skill', { role: 'viewer', tenantId: null })
    await tryHandleSkills(ctx)
    expect(out.status).toBe(404)
  })

  it('GET /api/skills/sql/:id returns skill when caller has matching tenant', async () => {
    await createSkill({ id: 'idor-own-skill', name: 'Own Skill', content: 'mine', tenant_id: 'my-tenant' }, SYSTEM)
    const { ctx, out } = makeSkillCtx('GET', '/api/skills/sql/idor-own-skill', { role: 'viewer', tenantId: 'my-tenant' })
    await tryHandleSkills(ctx)
    expect(out.status).toBe(200)
    expect((out.body as { id: string }).id).toBe('idor-own-skill')
  })

  it('GET /api/skills/sql/:id returns 404 for cross-tenant without grant (mutation-proof)', async () => {
    await createSkill({ id: 'idor-other-skill', name: 'Other Skill', content: 'theirs', tenant_id: 'other-tenant' }, SYSTEM)
    const { ctx, out } = makeSkillCtx('GET', '/api/skills/sql/idor-other-skill', { role: 'viewer', tenantId: 'attacker-tenant' })
    await tryHandleSkills(ctx)
    expect(out.status).toBe(404)
  })
})

describe('SQL skills route: slash-containing skill IDs decode correctly', () => {
  it('GET /api/skills/sql/:id finds the skill when the id contains an encoded slash', async () => {
    await createSkill({ id: 'agent/agent-a/foo', name: 'Slashed Skill', content: 'x', tenant_id: 'my-tenant' }, SYSTEM)
    const { ctx, out } = makeSkillCtx('GET', '/api/skills/sql/agent%2Fagent-a%2Ffoo', { role: 'viewer', tenantId: 'my-tenant' })
    await tryHandleSkills(ctx)
    expect(out.status).toBe(200)
    expect((out.body as { id: string }).id).toBe('agent/agent-a/foo')
  })

  it('grant and revoke access work for a slash-containing skill id', async () => {
    await createSkill({ id: 'agent/agent-a/access', name: 'Slashed Access', content: 'x', tenant_id: 'fleet', is_global: true }, SYSTEM)
    await grantSkillAccess('agent/agent-a/access', 'kept-tenant', 'admin')

    const grant = makeSkillCtx('POST', '/api/skills/sql/agent%2Fagent-a%2Faccess/access', { role: 'admin', tenantId: null, body: { tenant_id: 'granted-tenant' } })
    await tryHandleSkills(grant.ctx)
    expect(grant.out.status).toBe(200)
    expect((await listSkillAccess('agent/agent-a/access')).some(g => g.tenant_id === 'granted-tenant')).toBe(true)

    const revoke = makeSkillCtx('DELETE', '/api/skills/sql/agent%2Fagent-a%2Faccess/access/granted-tenant', { role: 'admin', tenantId: null })
    await tryHandleSkills(revoke.ctx)
    expect(revoke.out.status).toBe(200)
    expect((await listSkillAccess('agent/agent-a/access')).some(g => g.tenant_id === 'granted-tenant')).toBe(false)
    expect((await listSkillAccess('agent/agent-a/access')).map(g => g.tenant_id)).toEqual(['kept-tenant'])
  })
})
