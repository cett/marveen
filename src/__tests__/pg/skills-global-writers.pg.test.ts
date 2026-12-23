// The writers of an EXISTING GLOBAL skill (is_global = 1, id global/<x>) answered for a TENANT ADMIN SESSION against real PostgreSQL with
// forced row-level security, the backend booted as the APP role (`npm run test:pg`). A global row is written by a global admin only
// (requireGlobalAdmin, before the write), so a tenant admin gets 403 `Global admin only` from the route itself, and the row, its files,
// its grants and its revisions are unchanged. The database refusal stays the second lock behind it. The cells run the REAL route handler
// inside `runAsRequest` (the context the web server gives), answer a thrown error the way the request handler does, and read the result
// through the admin pool, the oracle. Fixtures are neutral.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { answerRlsRefusal } from '../../web/rls-refusal-response.js'
import type { RouteContext } from '../../web/routes/types.js'
import { tryHandleSkills } from '../../web/routes/skills.js'
import { tryHandleSkillSync } from '../../web/routes/skill-sync.js'
import { normalizePath } from '../../web/routes/versioning.js'

// The legacy file-backed PUT /api/skills/<name> looks at ~/.claude/skills/<name>: the home is a temp dir with the skill folder in it.
const fakeHome = vi.hoisted(() => ({ home: '/nonexistent-g2b-home' }))
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => fakeHome.home }))
vi.mock('../../web/agent-scaffold.js', () => ({
  generateSkillMd: vi.fn((name: string, description: string) => Promise.resolve(`---\nname: ${name}\ndescription: ${description}\n---\n`)),
}))
vi.mock('../../web/skill-regen.js', () => ({
  regenSingleSkillFile: vi.fn().mockResolvedValue({ skipped: true, reason: null }),
  removeGeneratedSkillFile: vi.fn().mockResolvedValue({ removed: true, reason: null }),
  removeGeneratedCompanionFile: vi.fn().mockResolvedValue(undefined),
}))
// The decide route reads the revision before it decides. On PostgreSQL a tenant context does not see the revision of a global skill
// (the policy hides it), so the route's own guard is not reached there. `revisionView.visible` makes the revision read answer the row
// the tenant context would NOT see: the guard must then refuse before the decision. Off by default: every other cell sees the real read.
const revisionView = vi.hoisted(() => ({ visible: false }))
vi.mock('../../db.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../db.js')>()
  return {
    ...real,
    getRevisionDetail: async (id: number) => {
      const row = await real.getRevisionDetail(id)
      if (row !== null || !revisionView.visible) return row
      return { id, skill_id: 'global/gx', tenant_id: 'fleet', status: 'pending' } as unknown as Awaited<ReturnType<typeof real.getRevisionDetail>>
    },
  }
})

const fakeAgents = vi.hoisted(() => ({ root: '/nonexistent-g2-agents' }))
vi.mock('../../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../web/agent-config.js')>()),
  listAgentNames: () => ['agent-b'],
  agentDir: (name: string) => join(fakeAgents.root, name),
}))

let db: PgTestDb
beforeAll(async () => {
  fakeHome.home = mkdtempSync(join(tmpdir(), 'g2b-home-'))
  mkdirSync(join(fakeHome.home, '.claude', 'skills', 'gx'), { recursive: true })
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
  fakeAgents.root = mkdtempSync(join(tmpdir(), 'g2-agents-'))
  mkdirSync(join(fakeAgents.root, 'agent-b', '.claude', 'skills', 'gz-agent-probe'), { recursive: true })
  writeFileSync(join(fakeAgents.root, 'agent-b', '.claude', 'skills', 'gz-agent-probe', 'SKILL.md'), '---\nname: gz-agent-probe\ndescription: probe\n---\nbody')
})
afterAll(async () => { setBackend(null); await db.close() })

interface Who { role: string; tenantId: string | null; kind: 'token' | 'session'; tokenAgentId?: string }
const MAIN_BEARER: Who = { role: 'admin', tenantId: 'default', kind: 'token' }
const GLOBAL_ADMIN_SESSION: Who = { role: 'admin', tenantId: null, kind: 'session' }
const TENANT_ADMIN_SESSION: Who = { role: 'admin', tenantId: 'tenant-t1', kind: 'session' }
// a fleet-agent token: the role of an ordinary agent, tied to its own agent id (a neutral fixture name)
const FLEET_TOKEN: Who = { role: 'fleet_agent', tenantId: 'default', kind: 'token', tokenAgentId: 'agent-b' }

async function call(method: string, path: string, who: Who, body?: unknown, headers: Record<string, string> = {}, handler: (ctx: RouteContext) => Promise<boolean> = tryHandleSkills): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))]), { method, headers })
  const out = { status: 200, body: {} as Record<string, unknown> }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = { raw: String(b) } } },
    setHeader() {}, headersSent: false,
  } as never
  const url = new URL(`http://localhost:3420${path}`)
  const { path: norm } = normalizePath(url.pathname)
  const ctx = {
    req, res, path: norm, method, url, role: who.role, tenantId: who.tenantId ?? undefined, tokenAgentId: who.tokenAgentId, agentId: who.tokenAgentId,
    auth: who.kind === 'token' ? { kind: 'token', tokenName: 'probe' } : { kind: 'session', user: 'user-t1-admin' },
  } as unknown as RouteContext
  try {
    await runAsRequest({ authenticated: true, role: who.role, tenantId: who.tenantId }, () => handler(ctx))
  } catch (err) {
    // The catch of the request handler: a database refusal is 403, anything else the generic 500.
    if (!answerRlsRefusal(err, res, method, norm)) { out.status = 500; out.body = { error: 'internal_error' } }
  }
  return out
}

// The hint of a refused global skill write, pinned as TEXT here (not imported): a reworded or leaked-into hint must fail a cell.
const GLOBAL_SKILL_HINT = 'A global skill is changed from the dashboard by the global-admin session, not with the main-agent token.'
const GX = encodeURIComponent('global/gx')
const FILE = encodeURIComponent('references/a.md')
let revisionId = 0

beforeEach(async () => {
  await db.pool.query("DELETE FROM skill_revisions WHERE skill_id = 'global/gx' OR tenant_id IN ('tenant-t1','tenant-t2')")
  await db.pool.query("DELETE FROM skill_tenant_access WHERE skill_id = 'global/gx'")
  await db.pool.query("DELETE FROM skill_files WHERE skill_id IN ('global/gx', 'tenant-t1-own')")
  await db.pool.query("DELETE FROM skills WHERE id IN ('global/gx', 'tenant-t1-own') OR id LIKE 'tenant-t1-gz-%'")
  await db.pool.query("DELETE FROM skills WHERE id IN ('global/gz-put', 'global/gz-put-s', 'global/gz-put-b', 'global/gz-legacy-admin')")
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('fleet', 'Fleet', 1), ('tenant-t1', 'Tenant 1', 1), ('tenant-t2', 'Tenant 2', 1) ON CONFLICT DO NOTHING")
  await db.pool.query(`INSERT INTO skills (id, name, description, content, tenant_id, is_global, status) VALUES
    ('global/gx', 'gx', 'global description', 'global text', 'fleet', 1, 'live'),
    ('tenant-t1-own', 'own', '', 'tenant text', 'tenant-t1', 0, 'live')`)
  await db.pool.query("INSERT INTO skill_files (skill_id, rel_path, content, mode) VALUES ('global/gx', 'references/a.md', 'a', 420), ('global/gx', 'references/b.md', 'b', 420)")
  await db.pool.query("INSERT INTO skill_tenant_access (skill_id, tenant_id, granted_by) VALUES ('global/gx', 'tenant-t2', 'probe')")
  const rev = await db.pool.query("INSERT INTO skill_revisions (skill_id, tenant_id, seq, action, author_kind, status, content) VALUES ('global/gx', 'fleet', 2, 'modify', 'agent', 'pending', 'proposed text') RETURNING id")
  revisionId = Number(rev.rows[0].id)
})

// everything a refused write could have touched: the row, its files, its grants, its revisions, the skill count
const state = async (): Promise<string> => JSON.stringify({
  skill: (await db.pool.query("SELECT id, name, description, content, status, is_global, tenant_id FROM skills WHERE id = 'global/gx'")).rows,
  files: (await db.pool.query("SELECT rel_path, encode(content, 'hex') AS content, mode FROM skill_files WHERE skill_id = 'global/gx' ORDER BY rel_path")).rows,
  grants: (await db.pool.query("SELECT tenant_id FROM skill_tenant_access WHERE skill_id = 'global/gx' ORDER BY tenant_id")).rows,
  revisions: (await db.pool.query("SELECT id, status, content FROM skill_revisions WHERE skill_id = 'global/gx' ORDER BY id")).rows,
  skills: Number((await db.pool.query('SELECT count(*) AS n FROM skills')).rows[0].n),
})

const WRITERS: Array<{ name: string; method: string; path: () => string; body?: unknown }> = [
  { name: 'POST /api/skills/sql (create, is_global)', method: 'POST', path: () => '/api/skills/sql', body: { name: 'gz-new', content: 'text', is_global: true } },
  { name: 'PUT /api/skills/sql/<global id>', method: 'PUT', path: () => `/api/skills/sql/${GX}`, body: { content: 'changed text' } },
  { name: 'DELETE /api/skills/sql/<global id>', method: 'DELETE', path: () => `/api/skills/sql/${GX}` },
  { name: 'PUT /api/skills/sql/<global id>/files/<rel>', method: 'PUT', path: () => `/api/skills/sql/${GX}/files/${FILE}`, body: { content: 'changed file' } },
  { name: 'DELETE /api/skills/sql/<global id>/files/<rel>', method: 'DELETE', path: () => `/api/skills/sql/${GX}/files/${FILE}` },
  { name: 'POST /api/skills/sql/<global id>/revoke', method: 'POST', path: () => `/api/skills/sql/${GX}/revoke`, body: { reason: 'probe reason' } },
  { name: 'POST /api/skills/sql/<global id>/access', method: 'POST', path: () => `/api/skills/sql/${GX}/access`, body: { tenant_id: 'tenant-t1' } },
  { name: 'DELETE /api/skills/sql/<global id>/access/<tenant>', method: 'DELETE', path: () => `/api/skills/sql/${GX}/access/tenant-t2` },
  { name: 'PUT /api/skills/<name> (file-backed legacy)', method: 'PUT', path: () => '/api/skills/gx', body: { content: '---\nname: gx\ndescription: changed\n---\nchanged' } },
]

describe('a tenant ADMIN SESSION on a writer of a global skill: 403 Global admin only, nothing written', () => {
  it.each(WRITERS)('$name', async (w) => {
    const before = await state()
    const r = await call(w.method, w.path(), TENANT_ADMIN_SESSION, w.body)
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: 'Global admin only' })
    expect(await state()).toBe(before)
  })
})

describe('the revision decide of a global skill: the revision is hidden from a tenant context (the policy hides the revisions of a global skill)', () => {
  it('404 not_found, the same answer as for a missing id: the decide guard is not reached on PostgreSQL, the row and the revision are unchanged', async () => {
    const before = await state()
    const r = await call('POST', `/api/skills/sql/revisions/${revisionId}/decide`, TENANT_ADMIN_SESSION, { decision: 'activate' })
    expect(r.status).toBe(404)
    expect(r.body).toEqual({ error: 'not_found' })
    expect(await state()).toBe(before)
  })

  it('the route guard refuses a tenant admin decide of a global revision BEFORE the decision, when the revision read returns it: 403 Global admin only, the revision stays pending', async () => {
    const before = await state()
    revisionView.visible = true
    try {
      const r = await call('POST', `/api/skills/sql/revisions/${revisionId}/decide`, TENANT_ADMIN_SESSION, { decision: 'activate' })
      expect(r.status).toBe(403)
      expect(r.body).toEqual({ error: 'forbidden', hint: 'Global admin only' })
    } finally {
      revisionView.visible = false
    }
    expect(await state()).toBe(before)
    const rev = (await db.pool.query('SELECT status FROM skill_revisions WHERE id = $1', [revisionId])).rows[0]
    expect(rev.status).toBe('pending')
  })
})

describe('the same writers for the callers that are global admins: the guard grants and removes nothing', () => {
  it('the global admin SESSION updates the global row (not refused by the guard)', async () => {
    const r = await call('PUT', `/api/skills/sql/${GX}`, GLOBAL_ADMIN_SESSION, { content: 'changed text' })
    expect(r.status).not.toBe(403)
    expect(r.body.hint).not.toBe('Global admin only')
  })

  it('the main-agent bearer (an admin token of the default tenant is a global admin) deletes the global row through the named job', async () => {
    const r = await call('DELETE', `/api/skills/sql/${GX}`, MAIN_BEARER)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true })
    const left = (await db.pool.query("SELECT count(*) AS n FROM skills WHERE id = 'global/gx'")).rows[0]
    expect(Number(left.n)).toBe(0)
  })

  it('a tenant-own skill is still written by its tenant admin session (the guard is for global rows only)', async () => {
    const r = await call('PUT', `/api/skills/sql/${encodeURIComponent('tenant-t1-own')}`, TENANT_ADMIN_SESSION, { description: 'tenant changed' })
    expect([200, 202]).toContain(r.status)
    expect(r.body.hint).toBeUndefined()
  })
})

// The four writers that had no route guard of their own (G2 global gate): each is refused for a tenant admin session before its
// write, with the route's own hint, and the global-admin session is not refused by the guard. Before the route guard they answered
// the generic RLS 403 from the database (the second lock), with a different hint and a moved rlsRefusals counter.
describe('the global writers without a route guard are refused before the write, for a tenant admin session', () => {
  const globalRows = async (): Promise<number> => Number((await db.pool.query("SELECT count(*) AS n FROM skills WHERE id LIKE 'global/%'")).rows[0].n)

  it('PUT create of a global id (the create branch): 403 Global admin only, no row', async () => {
    const before = await globalRows()
    const r = await call('PUT', `/api/skills/sql/${encodeURIComponent('global/gz-put')}`, TENANT_ADMIN_SESSION, { content: 'text' })
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: 'Global admin only' })
    expect(await globalRows()).toBe(before)
  })

  it('PUT promotion of a tenant row by is_global true: 403 Global admin only, the row stays tenant-own', async () => {
    const r = await call('PUT', `/api/skills/sql/${encodeURIComponent('tenant-t1-own')}`, TENANT_ADMIN_SESSION, { is_global: true })
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: 'Global admin only' })
    const row = (await db.pool.query("SELECT is_global FROM skills WHERE id = 'tenant-t1-own'")).rows[0]
    expect(Number(row.is_global)).toBe(0)
  })

  it('the global admin session is not refused by the promotion guard', async () => {
    const r = await call('PUT', `/api/skills/sql/${encodeURIComponent('tenant-t1-own')}`, GLOBAL_ADMIN_SESSION, { description: 'admin text' })
    expect(r.body.hint).not.toBe('Global admin only')
  })

  it('POST /api/skills (legacy create of global/<name>): 403 Global admin only, nothing on disk, no row', async () => {
    const before = await globalRows()
    const r = await call('POST', '/api/skills', TENANT_ADMIN_SESSION, { name: 'gz-legacy', description: 'probe description' })
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: 'Global admin only' })
    expect(existsSync(join(fakeHome.home, '.claude', 'skills', 'gz-legacy'))).toBe(false)
    expect(await globalRows()).toBe(before)
  })

  it('POST /api/skills/import (archive, always global): 403 Global admin only, nothing extracted', async () => {
    const skillsDir = join(fakeHome.home, '.claude', 'skills')
    const listing = readdirSync(skillsDir).sort()
    const boundary = 'xb-g2-probe'
    const multipart = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="probe.zip"\r\nContent-Type: application/zip\r\n\r\nPK\r\n--${boundary}--\r\n`,
    )
    const r = await call('POST', '/api/skills/import', TENANT_ADMIN_SESSION, multipart, { 'content-type': `multipart/form-data; boundary=${boundary}` })
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: 'Global admin only' })
    expect(readdirSync(skillsDir).sort()).toEqual(listing)
  })
})

// The allow half of the four guards (the review of 353fdaf01): the global-admin session, and the bearer of the main agent (an
// admin of the default tenant, a global admin), are not refused by the guard. A guard that refused everyone would fail these.
describe('the global-admin callers pass the four global guards (the guard grants nothing and removes nothing)', () => {
  const globalRows = async (): Promise<number> => Number((await db.pool.query("SELECT count(*) AS n FROM skills WHERE id LIKE 'global/%'")).rows[0].n)

  it('PUT promotion by is_global true on a tenant-own row, by the global admin session: not refused, the row becomes global', async () => {
    const r = await call('PUT', `/api/skills/sql/${encodeURIComponent('tenant-t1-own')}`, GLOBAL_ADMIN_SESSION, { is_global: true })
    expect(r.body.hint).not.toBe('Global admin only')
    expect([200, 202]).toContain(r.status)
    const row = (await db.pool.query("SELECT is_global FROM skills WHERE id = 'tenant-t1-own'")).rows[0]
    expect(Number(row.is_global)).toBe(1)
  })

  it('PUT create of a global id by the global admin session: not refused, the row exists', async () => {
    const r = await call('PUT', `/api/skills/sql/${encodeURIComponent('global/gz-put-s')}`, GLOBAL_ADMIN_SESSION, { content: 'admin text' })
    expect(r.body.hint, JSON.stringify(r.body)).not.toBe('Global admin only')
    expect([200, 201, 202], JSON.stringify(r.body)).toContain(r.status)
    const n = Number((await db.pool.query("SELECT count(*) AS n FROM skills WHERE id = 'global/gz-put-s'")).rows[0].n)
    expect(n).toBe(1)
  })

  it('a global skill is changed from the dashboard: refused by the database for the bearer (a tenant context), answered with the way out: PUT create of a global id by the main bearer', async () => {
    // the bearer is an admin of the default tenant: the route guard lets it through, and the database's own policy refuses an
    // insert of a global row from a tenant context (the second lock). The answer is 403 forbidden as ever; only the hint names the way out. Pinned as measured.
    const r = await call('PUT', `/api/skills/sql/${encodeURIComponent('global/gz-put-b')}`, MAIN_BEARER, { content: 'admin text' })
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: GLOBAL_SKILL_HINT })
    const n = Number((await db.pool.query("SELECT count(*) AS n FROM skills WHERE id = 'global/gz-put-b'")).rows[0].n)
    expect(n).toBe(0)
  })

  it('POST /api/skills (legacy create) by the global admin session: not refused by the guard', async () => {
    const r = await call('POST', '/api/skills', GLOBAL_ADMIN_SESSION, { name: 'gz-legacy-admin', description: 'admin probe description' })
    // generateSkillMd is stubbed (the scaffold is not the subject): the global admin gets the create's own answer and the file
    // is written on the fake home. A route that answers nothing would show status 200 with an empty body: not accepted.
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    // the row exists (the skill files are written by the regen step, which the cells stub)
    expect(Number((await db.pool.query("SELECT count(*) AS n FROM skills WHERE id = 'global/gz-legacy-admin'")).rows[0].n)).toBe(1)
  })

  it('POST /api/skills/import by the global admin session: not refused by the guard (the fake archive is not a zip: 400 or 500 is the answer)', async () => {
    const boundary = 'xb-g2-admin'
    const multipart = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="probe.zip"\r\nContent-Type: application/zip\r\n\r\nPK\r\n--${boundary}--\r\n`,
    )
    const before = await globalRows()
    const r = await call('POST', '/api/skills/import', GLOBAL_ADMIN_SESSION, multipart, { 'content-type': `multipart/form-data; boundary=${boundary}` })
    expect(r.body.hint).not.toBe('Global admin only')
    expect([400, 500]).toContain(r.status)
    expect(await globalRows()).toBe(before)
  })
})


// The main-agent bearer is a global admin for the route guard and a tenant context for the database: every writer of a global skill
// is refused by the database (403 forbidden, the token is unchanged) and now says where a global skill is changed. The row, its
// files, its grants and its revisions stay as they were. The two callers that are refused EARLIER keep their own, different answers.
describe('the main bearer on every writer of a global skill: 403 forbidden with the way out, nothing written', () => {
  // the row DELETE goes through the named system job for the global admin (it succeeds, not a refusal); a grant DELETE is a 404 for
  // the bearer (its own cell below)
  const BEARER_WRITERS = WRITERS.filter(w => w.name !== 'DELETE /api/skills/sql/<global id>' && !w.name.includes('/access/<tenant>'))

  it.each(BEARER_WRITERS)('$name', async (w) => {
    const before = await state()
    const r = await call(w.method, w.path(), MAIN_BEARER, w.body)
    expect(r.status, JSON.stringify(r.body)).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: GLOBAL_SKILL_HINT })
    expect(await state()).toBe(before)
  })

  it('DELETE of a grant of a global skill by the bearer is not a refusal at all: the policy shows it no grant row to delete, 404 as before, nothing changes', async () => {
    const before = await state()
    const r = await call('DELETE', `/api/skills/sql/${GX}/access/tenant-t2`, MAIN_BEARER)
    expect(r.status, JSON.stringify(r.body)).toBe(404)
    expect(r.body.hint).not.toBe(GLOBAL_SKILL_HINT)
    expect(await state()).toBe(before)
  })

  it('the hint names no table, policy, column or SQL word', () => {
    expect(GLOBAL_SKILL_HINT).not.toMatch(/skills?_|policy|rls|row-level|select|insert|update|delete|42501|tenant_id|is_global/i)
  })

  it('skill-sync write-back of a global skill (the hook path): the same 403 and hint, the row is unchanged', async () => {
    const before = await state()
    const r = await call('POST', '/api/skill-sync', MAIN_BEARER, { kind: 'skill', skill_id: 'global/gx', content: 'changed by write-back' }, {}, tryHandleSkillSync)
    expect(r.status, JSON.stringify(r.body)).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: GLOBAL_SKILL_HINT })
    expect(await state()).toBe(before)
  })

  it('skill-sync write-back of a companion file of a global skill: the same 403 and hint, the files are unchanged', async () => {
    const before = await state()
    const r = await call('POST', '/api/skill-sync', MAIN_BEARER, { kind: 'companion', skill_id: 'global/gx', rel_path: 'references/a.md', content_base64: Buffer.from('changed by write-back').toString('base64') }, {}, tryHandleSkillSync)
    expect(r.status, JSON.stringify(r.body)).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: GLOBAL_SKILL_HINT })
    expect(await state()).toBe(before)
  })

  it('the hint is for a GLOBAL write only: the database refusal of a write that targets no global skill keeps the generic hint', async () => {
    // the main bearer on the agent-local branch of an agent of a tenant (the row is not global, and the route lets this
    // caller through): the database refuses its 'default' context, with the generic hint
    await db.pool.query("INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES ('tenant-t2', 'agent-b', 1)")
    try {
      const r = await call('PUT', `/api/skills/${encodeURIComponent('gz-agent-probe')}?agent=agent-b`, MAIN_BEARER, { content: '---\nname: gz-agent-probe\ndescription: probe\n---\nbody' })
      expect(r.status, JSON.stringify(r.body)).toBe(403)
      expect(r.body).toEqual({ error: 'forbidden', hint: "The database refused this operation for the caller's scope." })
    } finally {
      await db.pool.query("DELETE FROM tenant_agent_availability WHERE agent_id = 'agent-b'")
    }
  })

  it('a tenant admin session and a fleet token get their OWN answers on the same write, not the way-out hint', async () => {
    const w = { path: `/api/skills/sql/${GX}`, body: { content: 'changed text' } }
    const before = await state()
    const tenantAdmin = await call('PUT', w.path, TENANT_ADMIN_SESSION, w.body)
    expect(tenantAdmin.status).toBe(403)
    expect(tenantAdmin.body).toEqual({ error: 'forbidden', hint: 'Global admin only' })
    const fleet = await call('PUT', w.path, FLEET_TOKEN, w.body)
    expect(fleet.status, JSON.stringify(fleet.body)).toBeGreaterThanOrEqual(400)
    expect(fleet.body.hint).not.toBe(GLOBAL_SKILL_HINT)
    expect(tenantAdmin.body.hint).not.toBe(GLOBAL_SKILL_HINT)
    expect(await state()).toBe(before)
    // and the fleet token on the write-back route: its own refusal text (own agent skills only), not the way-out hint
    const sync = await call('POST', '/api/skill-sync', FLEET_TOKEN, { kind: 'skill', skill_id: 'global/gx', content: 'x' }, {}, tryHandleSkillSync)
    expect(sync.status).toBe(403)
    expect(sync.body).toEqual({ error: 'forbidden', hint: 'A fleet agent token writes back its own agent skills only (agent/<name>/<skill>)' })
    expect(await state()).toBe(before)
  })
})

// The agent-local branch of the PUT (?agent=<id>) writes the agent's own row. A tenant admin writes only an agent whose home
// tenant is its own; agent-b has none here, so the route answers "not found". Pinned on PostgreSQL: the tenant admin gets a
// refusal, no row appears; the global admin gets 200 on the same request.
describe('the agent-local PUT (?agent=) on PostgreSQL: a tenant admin is refused, the global admin is answered 200', () => {
  const agentRows = async (): Promise<number> => Number((await db.pool.query("SELECT count(*) AS n FROM skills WHERE id LIKE 'agent/agent-b/gz-agent-probe%'")).rows[0].n)
  beforeEach(async () => {
    await db.pool.query("DELETE FROM skill_revisions WHERE skill_id LIKE 'agent/agent-b/gz-agent-probe%'")
    await db.pool.query("DELETE FROM skills WHERE id LIKE 'agent/agent-b/gz-agent-probe%'")
  })

  it('tenant admin session PUT ?agent=agent-b: not 200, no agent row is written', async () => {
    const before = await agentRows()
    const r = await call('PUT', `/api/skills/${encodeURIComponent('gz-agent-probe')}?agent=agent-b`, TENANT_ADMIN_SESSION, { content: '---\nname: gz-agent-probe\ndescription: probe\n---\nbody' })
    expect(r.status, JSON.stringify(r.body)).toBe(404)
    expect(r.body).toEqual({ error: 'not_found', hint: 'Skill not found' })
    expect(await agentRows()).toBe(before)
  })

  it('global admin session PUT ?agent=agent-b: 200 on the same request', async () => {
    const r = await call('PUT', `/api/skills/${encodeURIComponent('gz-agent-probe')}?agent=agent-b`, GLOBAL_ADMIN_SESSION, { content: '---\nname: gz-agent-probe\ndescription: probe\n---\nbody' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await agentRows()).toBe(1)
  })
})
