// An agent saves and deletes its OWN skills in its OWN tenant, against real PostgreSQL with forced row-level security, the
// backend booted as the APP role (`npm run test:pg`). The cells run the real route handlers inside `runAsRequest` (the
// context the web server gives the caller), the real skill regen and real files under a temp project, and read the result
// through the admin pool, the oracle. Fixtures are neutral.
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { applyPgMigrations } from '../../db-migrations-pg.js'
import { answerRlsRefusal } from '../../web/rls-refusal-response.js'
import type { RouteContext } from '../../web/routes/types.js'
import { tryHandleSkills } from '../../web/routes/skills.js'
import { tryHandleAgentsSkills } from '../../web/routes/agents-skills.js'
import { regenSkillFilesFromSQL } from '../../web/skill-regen.js'
import { normalizePath } from '../../web/routes/versioning.js'
import { runAs } from '../../db/context.js'
import { SHARED_AGENT_SKILL_HINT, SKILL_ID_TAKEN_HINT, SKILL_ROW_KEPT_HINT, SKILL_UNASSIGN_KEPT_HINT } from '../../web/skill-write-refusal.js'

const fake = vi.hoisted(() => ({ root: '/nonexistent-agent-skills-home' }))
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => `${fake.root}/home` }))
vi.mock('../../config.js', async (importOriginal) => {
  const actual = { ...(await importOriginal<typeof import('../../config.js')>()), MAIN_AGENT_ID: 'agent-main', SKILL_SQL_REGEN: true }
  Object.defineProperty(actual, 'PROJECT_ROOT', { get: () => `${fake.root}/project`, enumerable: true })
  return actual
})
// agent-d and agent-e have no tenant assignment: their home is 'default'
const AGENTS = ['agent-a', 'agent-b', 'agent-c', 'agent-s', 'agent-d', 'agent-e']
vi.mock('../../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../web/agent-config.js')>()
  const mocked = { ...actual, listAgentNames: () => AGENTS, agentDir: (name: string) => `${fake.root}/project/agents/${name}` }
  Object.defineProperty(mocked, 'AGENTS_BASE_DIR', { get: () => `${fake.root}/project/agents`, enumerable: true })
  return mocked
})

interface Who { role: string; tenantId: string | null; agentId?: string }
const agent = (agentId: string, tenantId: string): Who => ({ role: 'fleet_agent', tenantId, agentId })
const A = agent('agent-a', 'co-a')
const B = agent('agent-b', 'co-b')
const MAIN_BEARER: Who = { role: 'admin', tenantId: 'default' }
const ADMIN_OF_B: Who = { role: 'admin', tenantId: 'co-b' }

type Handler = (ctx: RouteContext) => Promise<boolean>
async function call(method: string, path: string, who: Who, body?: unknown, handler: Handler = tryHandleSkills): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {} })
  const out = { status: 200, body: {} as Record<string, unknown> }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = { raw: String(b) } } },
    setHeader() {}, headersSent: false,
  } as never
  const url = new URL(`http://localhost:3420${path}`)
  const { path: norm } = normalizePath(url.pathname)
  const ctx = {
    req, res, path: norm, method, url, role: who.role, tenantId: who.tenantId ?? undefined, tokenAgentId: who.agentId, agentId: who.agentId,
    auth: { kind: 'token', tokenName: 'probe' },
  } as unknown as RouteContext
  try {
    await runAsRequest({ authenticated: true, role: who.role, tenantId: who.tenantId, agentId: who.agentId }, () => handler(ctx))
  } catch (err) {
    if (!answerRlsRefusal(err, res, method, norm)) { out.status = 500; out.body = { error: 'internal_error', detail: String(err) } }
  }
  return out
}

const enc = encodeURIComponent
const sqlPath = (id: string) => `/api/skills/sql/${enc(id)}`
const md = (name: string, body: string) => `---\nname: ${name}\ndescription: d\n---\n${body}\n`
const skillDirOf = (agentId: string, dir: string) => agentId === 'agent-main'
  ? join(fake.root, 'project', '.claude', 'skills', dir)
  : join(fake.root, 'project', 'agents', agentId, '.claude', 'skills', dir)
const fileText = (agentId: string, dir: string, rel = 'SKILL.md'): string | null => {
  const p = join(skillDirOf(agentId, dir), rel)
  return existsSync(p) ? readFileSync(p, 'utf-8') : null
}

async function seedTenants(db: PgTestDb): Promise<void> {
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default','Default',1), ('fleet','Fleet',1), ('co-a','A',1), ('co-b','B',1) ON CONFLICT DO NOTHING")
  await db.pool.query(`INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES
    ('co-a','agent-a',1), ('co-b','agent-b',1), ('co-a','agent-c',1), ('co-a','agent-s',1), ('co-b','agent-s',1) ON CONFLICT DO NOTHING`)
}

let db: PgTestDb
beforeAll(async () => {
  fake.root = mkdtempSync(join(tmpdir(), 'agent-skills-home-'))
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})
afterAll(async () => { setBackend(null); await db.close(); rmSync(fake.root, { recursive: true, force: true }) })

beforeEach(async () => {
  await db.pool.query('DELETE FROM skill_revisions')
  await db.pool.query('DELETE FROM skills')
  await seedTenants(db)
  rmSync(join(fake.root, 'project'), { recursive: true, force: true })
  for (const a of AGENTS) mkdirSync(join(fake.root, 'project', 'agents', a, '.claude', 'skills'), { recursive: true })
})

const rowOf = async (id: string) => (await db.pool.query('SELECT tenant_id, content, status FROM skills WHERE id = $1', [id])).rows[0]

async function lifecycle(who: Who, agentId: string, tenant: string): Promise<void> {
  const id = `agent/${agentId}/notes`
  const file = enc('references/a.md')

  expect((await call('PUT', sqlPath(id), who, { content: md('notes', 'one') })).status).toBe(201)
  expect(await rowOf(id)).toMatchObject({ tenant_id: tenant, status: 'live' })
  expect(fileText(agentId, 'notes')).toContain('one')

  expect((await call('PUT', `${sqlPath(id)}/files/${file}`, who, { content: 'ref-1' })).status).toBe(201)
  expect(fileText(agentId, 'notes', 'references/a.md')).toBe('ref-1')

  expect((await call('GET', sqlPath(id), who)).status).toBe(200)

  expect((await call('PUT', sqlPath(id), who, { content: md('notes', 'two') })).status).toBe(200)
  expect(fileText(agentId, 'notes')).toContain('two')

  expect((await call('DELETE', `${sqlPath(id)}/files/${file}`, who)).status).toBe(200)
  expect(fileText(agentId, 'notes', 'references/a.md')).toBeNull()

  const del = await call('DELETE', sqlPath(id), who)
  expect(del).toEqual({ status: 200, body: { ok: true } })
  expect(await rowOf(id)).toBeUndefined()
  expect(fileText(agentId, 'notes')).toBeNull()
  // every revision of the life of the row belongs to the same tenant
  const revs = (await db.pool.query('SELECT DISTINCT tenant_id FROM skill_revisions WHERE skill_id = $1', [id])).rows
  expect(revs).toEqual([{ tenant_id: tenant }])
}

describe('an agent saves and deletes its own skill in its own tenant', () => {
  it('a sub-agent token: create, companion file, read, update, delete; disk equals the database', async () => {
    await lifecycle(A, 'agent-a', 'co-a')
  })

  it('the main-agent bearer: the same for the skill of the main agent', async () => {
    await lifecycle(MAIN_BEARER, 'agent-main', 'default')
  })

  it('a deleted skill does not come back with the next full regen', async () => {
    const id = 'agent/agent-a/gone'
    await call('PUT', sqlPath(id), A, { content: md('gone', 'x') })
    await call('DELETE', sqlPath(id), A)
    await runAs.system('skill-regen', () => regenSkillFilesFromSQL())
    expect(fileText('agent-a', 'gone')).toBeNull()
  })
})

describe('the wall between tenants', () => {
  const id = 'agent/agent-a/mine'
  beforeEach(async () => { expect((await call('PUT', sqlPath(id), A, { content: md('mine', 'own') })).status).toBe(201) })

  it('an agent of another tenant: not found on read, refused on write and delete', async () => {
    expect((await call('GET', sqlPath(id), B)).status).toBe(404)
    expect((await call('PUT', sqlPath(id), B, { content: md('mine', 'taken over') })).status).toBe(403)
    expect((await call('DELETE', sqlPath(id), B)).status).toBe(403)
    expect((await rowOf(id)).content).toContain('own')
    expect(fileText('agent-a', 'mine')).toContain('own')
  })

  it('the admin of another tenant cannot create a skill for an agent: not found at the route, no row, no file, no tenant named', async () => {
    const out = await call('PUT', sqlPath('agent/agent-a/planted'), ADMIN_OF_B, { content: md('planted', 'x') })
    expect(out.status).toBe(404)
    expect(JSON.stringify(out.body)).not.toContain('co-a')
    // a caller the route lets through is still stopped by the database
    const bearer = await call('PUT', sqlPath('agent/agent-a/planted'), MAIN_BEARER, { content: md('planted', 'x') })
    expect(bearer.status).toBe(403)
    expect(JSON.stringify(bearer.body)).not.toContain('co-a')
    expect(await rowOf('agent/agent-a/planted')).toBeUndefined()
    expect(fileText('agent-a', 'planted')).toBeNull()
  })

  it('I1: a canonical row of another tenant in the table is not generated', async () => {
    await db.pool.query("INSERT INTO skills (id, name, content, tenant_id) VALUES ('agent/agent-a/foreign', 'foreign', $1, 'co-b')", [md('foreign', 'x')])
    await runAs.system('skill-regen', () => regenSkillFilesFromSQL())
    expect(fileText('agent-a', 'foreign')).toBeNull()
    expect(fileText('agent-a', 'mine')).toContain('own')
  })

  it('DELETE on the agent route by another tenant removes nothing and says so', async () => {
    expect((await call('DELETE', '/api/agents/agent-a/skills/mine', ADMIN_OF_B, undefined, tryHandleAgentsSkills)).status).toBe(404)
    // a caller the route lets through but the database does not is told that the row stays
    const out = await call('DELETE', '/api/agents/agent-a/skills/mine', MAIN_BEARER, undefined, tryHandleAgentsSkills)
    expect(out).toEqual({ status: 409, body: { error: 'conflict', hint: SKILL_ROW_KEPT_HINT } })
    expect(fileText('agent-a', 'mine')).toContain('own')
    expect(await rowOf(id)).toBeDefined()
  })

  it('unassign by a caller that cannot delete the row: 409, the directory and the row stay', async () => {
    const source = join(fake.root, 'home', '.claude', 'skills', 'mine')
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'SKILL.md'), md('mine', 'shared source'))
    try {
      const out = await call('POST', '/api/skills/mine/assign', MAIN_BEARER, { agents: [] })
      expect(out).toEqual({ status: 409, body: { error: 'conflict', hint: SKILL_UNASSIGN_KEPT_HINT } })
      expect(fileText('agent-a', 'mine')).toContain('own')
      expect(await rowOf(id)).toMatchObject({ tenant_id: 'co-a', status: 'live' })
    } finally {
      rmSync(source, { recursive: true, force: true })
    }
  })

  it('assign to a shared agent: refused before the first copy, no directory and no row for any target', async () => {
    const source = join(fake.root, 'home', '.claude', 'skills', 'handed')
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'SKILL.md'), md('handed', 'shared source'))
    await db.pool.query("INSERT INTO skills (id, name, content, tenant_id, is_global) VALUES ('global/handed', 'handed', $1, 'fleet', 1)", [md('handed', 'shared source')])
    try {
      // agent-a alone would be assignable: it comes first, so a check made per target would leave it with a copy and a row
      expect((await call('POST', '/api/skills/handed/assign', A, { agents: ['agent-a', 'agent-s'] })).status).toBe(404)
      const out = await call('POST', '/api/skills/handed/assign', MAIN_BEARER, { agents: ['agent-a', 'agent-s'] })
      expect(out).toEqual({ status: 409, body: { error: 'conflict', hint: SHARED_AGENT_SKILL_HINT } })
      for (const agentId of ['agent-a', 'agent-s']) {
        expect(existsSync(skillDirOf(agentId, 'handed'))).toBe(false)
        expect(await rowOf(`agent/${agentId}/handed`)).toBeUndefined()
      }
    } finally {
      rmSync(source, { recursive: true, force: true })
    }
  })

  it('a sub-agent cannot write the skill of another agent of its own tenant', async () => {
    const C = agent('agent-c', 'co-a')
    expect((await call('PUT', sqlPath(id), C, { content: md('mine', 'by c') })).status).toBe(403)
    expect((await call('PUT', sqlPath('agent/agent-a/new'), C, { content: md('new', 'by c') })).status).toBe(403)
    expect((await rowOf(id)).content).toContain('own')
  })

  it('a create that hits a row the caller cannot see is a named 409, with the row and with its old revisions only', async () => {
    // the agent moved from co-a to co-b: the old row is invisible to it
    await db.pool.query("UPDATE tenant_agent_availability SET tenant_id = 'co-b' WHERE agent_id = 'agent-a'")
    try {
      const moved = agent('agent-a', 'co-b')
      const withRow = await call('PUT', sqlPath(id), moved, { content: md('mine', 'again') })
      expect(withRow).toEqual({ status: 409, body: { error: 'conflict', hint: SKILL_ID_TAKEN_HINT } })
      await db.pool.query('DELETE FROM skills WHERE id = $1', [id])
      const revisionsOnly = await call('PUT', sqlPath(id), moved, { content: md('mine', 'again') })
      expect(revisionsOnly).toEqual({ status: 409, body: { error: 'conflict', hint: SKILL_ID_TAKEN_HINT } })
      expect(await rowOf(id)).toBeUndefined()
    } finally {
      await db.pool.query("UPDATE tenant_agent_availability SET tenant_id = 'co-a' WHERE agent_id = 'agent-a'")
    }
  })

  const seedRow = (rowId: string, tenant: string, isGlobal = 0) =>
    db.pool.query("INSERT INTO skills (id, name, content, tenant_id, is_global) VALUES ($1, $1, 'seeded', $2, $3)", [rowId, tenant, isGlobal])
  const listedIds = async (who: Who) => ((await call('GET', '/api/skills/sql', who)).body['skills'] as { id: string }[]).map((r) => r.id).sort()
  const agentSkillNames = async (who: Who, agentId: string) =>
    ((await call('GET', `/api/agents/${agentId}/skills`, who, undefined, tryHandleAgentsSkills)).body as unknown as { name: string; source: string }[])
      .filter((s) => s.source === 'agent').map((s) => s.name)

  it('an agent token does not read the own skill of another agent of its tenant: list, by id, agent route', async () => {
    const C = agent('agent-c', 'co-a')
    expect((await call('PUT', sqlPath('agent/agent-c/own'), C, { content: md('own', 'c') })).status).toBe(201)
    await seedRow('global/everyone', 'fleet', 1)
    await seedRow('co-a-house', 'co-a') // a tenant-level skill: readable by the agents of the tenant, as before

    expect(await listedIds(C)).toEqual(['agent/agent-c/own', 'co-a-house', 'global/everyone'])
    expect((await call('GET', sqlPath(id), C)).status).toBe(404)
    expect((await call('GET', sqlPath('agent/agent-c/own'), C)).status).toBe(200)
    expect((await call('GET', sqlPath('global/everyone'), C)).status).toBe(200)
    expect(await agentSkillNames(C, 'agent-a')).toEqual([])
    expect(await agentSkillNames(C, 'agent-c')).toEqual(['own'])
    // the owner itself and an admin of the tenant see it as before
    expect(await agentSkillNames(A, 'agent-a')).toEqual(['mine'])
    expect(await listedIds({ role: 'admin', tenantId: 'co-a' })).toContain(id)

    // an explicit grant to the tenant is an administrator's decision, and it still shows the skill
    await db.pool.query("INSERT INTO skill_tenant_access (skill_id, tenant_id, granted_at) VALUES ($1, 'co-a', 1)", [id])
    expect(await listedIds(C)).toContain(id)
    expect((await call('GET', sqlPath(id), C)).status).toBe(200)
    expect(await agentSkillNames(C, 'agent-a')).toEqual(['mine'])
  })

  it('the same in the default tenant, where every agent without an assignment lives', async () => {
    const E = agent('agent-e', 'default')
    await seedRow('agent/agent-d/private', 'default')
    await seedRow('agent/agent-e/mine', 'default')
    await seedRow('global/everyone', 'fleet', 1)

    expect(await listedIds(E)).toEqual(['agent/agent-e/mine', 'global/everyone'])
    expect((await call('GET', sqlPath('agent/agent-d/private'), E)).status).toBe(404)
    expect((await call('GET', sqlPath('agent/agent-e/mine'), E)).status).toBe(200)
    // the main-agent bearer (an admin token of the tenant) is not an agent token: it reads the rows of the tenant's
    // agents. This is new on PostgreSQL: while those rows were 'fleet', the same read was a 404.
    expect((await call('GET', sqlPath('agent/agent-d/private'), MAIN_BEARER)).status).toBe(200)
  })

  it('a shared agent: a new skill of its own is refused by name, and no row is written', async () => {
    const out = await call('PUT', sqlPath('agent/agent-s/x'), agent('agent-s', 'co-a'), { content: md('x', 'x') })
    expect(out).toEqual({ status: 409, body: { error: 'conflict', hint: SHARED_AGENT_SKILL_HINT } })
    expect(await rowOf('agent/agent-s/x')).toBeUndefined()
  })
})

describe('migration 0014: the existing agent skills move to the home tenant', () => {
  const source = fileURLToPath(new URL('../../migrations-pg', import.meta.url))
  let before: PgTestDb
  let dir: string
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pg-before-0014-'))
    for (const f of readdirSync(source)) if (f.endsWith('.sql') && f < '0014') cpSync(join(source, f), join(dir, f))
    before = await createPgTestDb({ migrationsDir: dir })
  })
  afterAll(async () => { setBackend(db.appDbx(), 'pg'); await before.close(); rmSync(dir, { recursive: true, force: true }) })

  it('moves rows and revisions, keeps shared and global ones fleet, leaves the content alone, the sequence goes on, and the reverse of the header undoes it', async () => {
    await seedTenants(before)
    const skill = (id: string, isGlobal = 0) => before.pool.query("INSERT INTO skills (id, name, content, tenant_id, is_global, updated_at) VALUES ($1, 'n', $2, 'fleet', $3, 7)", [id, `text of ${id}`, isGlobal])
    const rev = (id: string, seq: number) => before.pool.query("INSERT INTO skill_revisions (skill_id, tenant_id, seq, action, content, author_kind) VALUES ($1, 'fleet', $2, 'create', 'old', 'system')", [id, seq])
    for (const id of ['agent/agent-a/one', 'agent/agent-main/two', 'agent/agent-s/three', 'agent/Agent-A/four']) { await skill(id); await rev(id, 1) }
    await skill('global/five', 1); await rev('global/five', 1)
    await rev('agent/agent-b/deleted', 1); await rev('agent/agent-b/deleted', 2)

    writeFileSync(join(dir, '0014_agent_skills_home_tenant.sql'), readFileSync(join(source, '0014_agent_skills_home_tenant.sql'), 'utf-8'))
    await applyPgMigrations(before.ownerPool, { dir })

    const tenants = async (sql: string) => Object.fromEntries((await before.pool.query(sql)).rows.map((r) => [r.id as string, r.tenant_id as string]))
    const expected = { 'agent/agent-a/one': 'co-a', 'agent/agent-main/two': 'default', 'agent/agent-s/three': 'fleet', 'agent/Agent-A/four': 'fleet', 'global/five': 'fleet' }
    expect(await tenants('SELECT id, tenant_id FROM skills')).toEqual(expected)
    expect(await tenants('SELECT DISTINCT skill_id AS id, tenant_id FROM skill_revisions')).toEqual({ ...expected, 'agent/agent-b/deleted': 'co-b' })
    expect((await before.pool.query("SELECT content, updated_at::int AS u FROM skills WHERE id = 'agent/agent-a/one'")).rows).toEqual([{ content: 'text of agent/agent-a/one', u: 7 }])

    // the agent can now save the migrated skill, and a new skill on the deleted id continues its revision sequence
    setBackend(before.appDbx(), 'pg')
    // (no frontmatter: a new description would be queued for review, which is not what this cell is about)
    expect((await call('PUT', sqlPath('agent/agent-a/one'), A, { content: 'after' })).status).toBe(200)
    expect((await call('PUT', sqlPath('agent/agent-b/deleted'), B, { content: md('deleted', 'back') })).status).toBe(201)
    const seq = (await before.pool.query("SELECT max(seq)::int AS m FROM skill_revisions WHERE skill_id = 'agent/agent-b/deleted'")).rows[0].m
    expect(seq).toBe(3)

    // the reverse block exactly as the header gives it, pasted by the OWNER (no superuser, row-level security forced on it)
    const header = readFileSync(join(source, '0014_agent_skills_home_tenant.sql'), 'utf-8').split('\n')
    const [first, last] = [header.indexOf('--   BEGIN;'), header.indexOf('--   COMMIT;')]
    expect(first).toBeGreaterThan(-1)
    expect(last).toBeGreaterThan(first)
    const count = async (from: string) => (await before.pool.query(`SELECT count(*)::int AS n FROM ${from}`)).rows[0].n as number
    const skillRows = await count("skills WHERE is_global = 0 AND id LIKE 'agent/%/%'")
    const revisionRows = await count("skill_revisions WHERE skill_id LIKE 'agent/%/%'")
    expect(Math.min(skillRows, revisionRows)).toBeGreaterThan(0)
    // one query of several statements answers one result per statement
    const results = await before.ownerPool.query(header.slice(first, last + 1).map((line) => line.replace(/^--/, '')).join('\n')) as unknown as { command: string; rowCount: number; rows: { count?: unknown }[] }[]
    expect(results.filter((r) => r.command === 'UPDATE').map((r) => r.rowCount)).toEqual([skillRows, revisionRows])
    // the two counts the header shows to the operator are the numbers to compare with
    expect(results.filter((r) => r.command === 'SELECT' && r.rows[0]!.count !== undefined).map((r) => Number(r.rows[0]!.count))).toEqual([skillRows, revisionRows])
    expect((await before.pool.query('SELECT DISTINCT tenant_id FROM skills')).rows).toEqual([{ tenant_id: 'fleet' }])
    expect((await before.pool.query('SELECT DISTINCT tenant_id FROM skill_revisions')).rows).toEqual([{ tenant_id: 'fleet' }])

    // the version row of 14 is gone, as the header says it must be
    expect(results.filter((r) => r.command === 'DELETE').map((r) => r.rowCount)).toEqual([1])

    // the next deploy of the new build: 0014 runs again and the rows are in their home tenant again. The skill that the
    // save above brought back on the deleted id is a live row of agent-b by now.
    expect((await applyPgMigrations(before.ownerPool, { dir })).applied).toEqual([14])
    const again = { ...expected, 'agent/agent-b/deleted': 'co-b' }
    expect(await tenants('SELECT id, tenant_id FROM skills')).toEqual(again)
    expect(await tenants('SELECT DISTINCT skill_id AS id, tenant_id FROM skill_revisions')).toEqual(again)
  })
})
