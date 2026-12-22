// Cells for "may this caller write the target agent?" on the routes that write an agent's skill directory or rows.
// Shared by the SQLite run (__tests__/agent-write-scope.test.ts) and the PostgreSQL run as the app role under forced
// row-level security (__tests__/pg/agent-write-scope.pg.test.ts). The real route handlers run inside `runAsRequest`,
// with real files under a temp home and project. Each refused cell compares a snapshot of disk, skill rows and
// revisions before and after. Neutral fixtures. The caller of this module provides the mocks (home, config, agents).
// The handlers are called without the server's gate. A tenant admin here tests the route's own guard: in the served order
// the gate refuses that account first, because the admin role is accepted only for a global account (admin-global-cells.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it } from 'vitest'
import { createSkill, createTenant, dbx, grantSkillAccess, putSkillFile, setTenantAgentAvailability } from '../../db.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { answerRlsRefusal } from '../../web/rls-refusal-response.js'
import { normalizePath } from '../../web/routes/versioning.js'
import { tryHandleSkills } from '../../web/routes/skills.js'
import { tryHandleAgentsSkills } from '../../web/routes/agents-skills.js'
import type { RouteContext } from '../../web/routes/types.js'

export const WRITE_SCOPE_AGENTS = ['agent-a', 'agent-b', 'agent-s', 'agent-d']
export const WRITE_SCOPE_MAIN = 'agent-main'

export interface Who { role: string; tenantId: string | null; agentId?: string; session?: boolean }
const ADMIN_A: Who = { role: 'admin', tenantId: 'co-a' }
const MAIN_BEARER: Who = { role: 'admin', tenantId: 'default' }
const GLOBAL_SESSION: Who = { role: 'admin', tenantId: null, session: true }

type Handler = (ctx: RouteContext) => Promise<boolean>

async function call(method: string, path: string, who: Who, body?: unknown, contentType?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const raw = body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))]
  const req = Object.assign(Readable.from(raw), { method, headers: contentType ? { 'content-type': contentType } : {} })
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
    auth: who.session ? { kind: 'session', user: 'user-a' } : { kind: 'token', tokenName: 'probe' },
  } as unknown as RouteContext
  const handlers: Handler[] = [tryHandleAgentsSkills, tryHandleSkills]
  try {
    await runAsRequest({ authenticated: true, role: who.role, tenantId: who.tenantId, agentId: who.agentId }, async () => {
      for (const h of handlers) if (await h(ctx)) return true
      out.status = 599
      return false
    })
  } catch (err) {
    if (!answerRlsRefusal(err, res, method, norm)) { out.status = 500; out.body = { error: 'internal_error', detail: String(err) } }
  }
  return out
}

// ---- a minimal zip writer (stored entries), as in skill-import-quarantine.test.ts ----
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc32 = (b: Buffer): number => { let c = 0xffffffff; for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
function zipOne(entryName: string, text: string): Buffer {
  const name = Buffer.from(entryName)
  const data = Buffer.from(text)
  const crc = crc32(data)
  const lh = Buffer.alloc(30)
  lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14)
  lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26)
  const ch = Buffer.alloc(46)
  ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16)
  ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28)
  ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); ch.writeUInt32LE(0, 42)
  const cd = Buffer.concat([ch, name])
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10)
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(30 + name.length + data.length, 16)
  return Buffer.concat([lh, name, data, cd, end])
}

const md = (name: string, body: string) => `---\nname: ${name}\ndescription: d\n---\n${body}\n`
const enc = encodeURIComponent
const BOUNDARY = 'XBOUNDARYX'
const multipart = (archive: Buffer) => Buffer.concat([
  Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.skill"\r\nContent-Type: application/zip\r\n\r\n`),
  archive,
  Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
])
const SYSTEM = { kind: 'system' as const, id: null }
const inSystem = <T>(fn: () => Promise<T>): Promise<T> => runAs.system('write-scope-test', fn)

/**
 * @param root    the temp directory of this run (`<root>/home`, `<root>/project`)
 * @param reset   empties the database before each cell
 */
export function defineAgentWriteScopeCells(root: () => string, reset: () => Promise<void>): void {
  const homeSkills = () => join(root(), 'home', '.claude', 'skills')
  const mainProjectSkills = () => join(root(), 'project', '.claude', 'skills')
  const agentSkills = (a: string) => join(root(), 'project', 'agents', a, '.claude', 'skills')

  function writeSkill(dirRoot: string, name: string, body: string): void {
    mkdirSync(join(dirRoot, name), { recursive: true })
    writeFileSync(join(dirRoot, name, 'SKILL.md'), md(name, body))
  }
  const textOf = (dirRoot: string, name: string): string | null => {
    const p = join(dirRoot, name, 'SKILL.md')
    return existsSync(p) ? readFileSync(p, 'utf-8') : null
  }
  const row = (id: string, tenant: string, body: string, isGlobal = false) => inSystem(() =>
    createSkill({ id, name: id.slice(id.lastIndexOf('/') + 1), description: 'd', content: md(id.slice(id.lastIndexOf('/') + 1), body), tenant_id: tenant, is_global: isGlobal }, SYSTEM))
  const rowExists = async (id: string) => (await inSystem(() => dbx.all('SELECT id FROM skills WHERE id = ?', id))).length > 0

  /** Everything a refused write must leave as it was: files, skill rows, revisions. */
  async function snapshot(): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir)) {
        const p = join(dir, entry)
        if (statSync(p).isDirectory()) { out.set(`dir:${relative(root(), p)}`, ''); walk(p) } else out.set(`file:${relative(root(), p)}`, readFileSync(p, 'utf-8'))
      }
    }
    walk(join(root(), 'home', '.claude'))
    walk(join(root(), 'project'))
    await inSystem(async () => {
      for (const r of await dbx.all<{ id: string }>('SELECT id, tenant_id, status, content, is_global FROM skills')) out.set(`row:${r.id}`, JSON.stringify(r))
      for (const r of await dbx.all<{ skill_id: string; seq: number }>('SELECT * FROM skill_revisions')) out.set(`revision:${r.skill_id}#${r.seq}`, JSON.stringify(r))
      for (const r of await dbx.all<{ skill_id: string; rel_path: string }>('SELECT skill_id, rel_path, updated_at FROM skill_files')) out.set(`companion:${r.skill_id}/${r.rel_path}`, JSON.stringify(r))
      for (const r of await dbx.all<{ skill_id: string; tenant_id: string }>('SELECT skill_id, tenant_id FROM skill_tenant_access')) out.set(`grant:${r.skill_id}@${r.tenant_id}`, '')
    })
    return out
  }
  const changedKeys = (before: Map<string, string>, after: Map<string, string>): string[] =>
    [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k)).sort()

  /** The request and what it changed, so a red cell says both the status and the written paths / rows. */
  async function effect(run: () => Promise<{ status: number }>): Promise<{ status: number; changed: string[] }> {
    const before = await snapshot()
    const { status } = await run()
    return { status, changed: changedKeys(before, await snapshot()) }
  }
  const REFUSED = { status: 404, changed: [] as string[] }

  const assign = (who: Who, skill: string, agents: string[]) => call('POST', `/api/skills/${skill}/assign`, who, { agents })
  const del = (who: Who, agent: string, skill: string) => call('DELETE', `/api/agents/${agent}/skills/${skill}`, who)
  const put = (who: Who, agent: string, skill: string) => call('PUT', `/api/skills/${skill}?agent=${agent}`, who, { content: md(skill, 'planted') })
  const imp = (who: Who, agent: string, skill: string) =>
    call('POST', `/api/agents/${agent}/skills/import`, who, multipart(zipOne(`${skill}/SKILL.md`, md(skill, 'planted'))), `multipart/form-data; boundary=${BOUNDARY}`)
  const create = (who: Who, agent: string, skill: string) => call('POST', `/api/agents/${agent}/skills`, who, { name: skill, description: 'd' })
  const sqlPath = (id: string) => `/api/skills/sql/${enc(id)}`

  beforeEach(async () => {
    await reset()
    rmSync(join(root(), 'home'), { recursive: true, force: true })
    rmSync(join(root(), 'project'), { recursive: true, force: true })
    mkdirSync(homeSkills(), { recursive: true })
    mkdirSync(mainProjectSkills(), { recursive: true })
    for (const a of WRITE_SCOPE_AGENTS) mkdirSync(agentSkills(a), { recursive: true })
    await inSystem(async () => {
      await createTenant('co-a', 'A')
      await createTenant('co-b', 'B')
      // agent-d has no assignment: its home tenant is 'default'. agent-s is shared.
      await setTenantAgentAvailability('co-a', 'agent-a', true)
      await setTenantAgentAvailability('co-b', 'agent-b', true)
      await setTenantAgentAvailability('co-a', 'agent-s', true)
      await setTenantAgentAvailability('co-b', 'agent-s', true)
    })
    // two global skills: one with a row, one that lives on disk only
    writeSkill(homeSkills(), 'tool', 'global text')
    await row('global/tool', 'fleet', 'global text', true)
    writeSkill(homeSkills(), 'loose', 'global loose text')
  })

  describe('assign: a tenant admin and the agent of another tenant', () => {
    it('a target with its own row and copy is refused and nothing changes', async () => {
      writeSkill(agentSkills('agent-b'), 'tool', 'b text')
      await row('agent/agent-b/tool', 'co-b', 'b text')
      expect(await effect(() => assign(ADMIN_A, 'tool', ['agent-b']))).toEqual(REFUSED)
    })
    it('a target with a disk-only copy of a global skill that has a row is refused', async () => {
      writeSkill(agentSkills('agent-b'), 'tool', 'b text')
      expect(await effect(() => assign(ADMIN_A, 'tool', ['agent-b']))).toEqual(REFUSED)
    })
    it('a global skill without a row does not overwrite the copy of the target', async () => {
      writeSkill(agentSkills('agent-b'), 'loose', 'b text')
      expect(await effect(() => assign(ADMIN_A, 'loose', ['agent-b']))).toEqual(REFUSED)
    })
    it('one foreign target refuses the whole request: the own agent gets nothing either', async () => {
      expect(await effect(() => assign(ADMIN_A, 'loose', ['agent-a', 'agent-b']))).toEqual(REFUSED)
    })
    it('a shared agent and an agent of the default tenant are refused', async () => {
      expect(await effect(() => assign(ADMIN_A, 'loose', ['agent-s']))).toEqual(REFUSED)
      expect(await effect(() => assign(ADMIN_A, 'loose', ['agent-d']))).toEqual(REFUSED)
    })
    it('unassign (agents: []) leaves the copies of foreign, shared and default-tenant agents', async () => {
      for (const a of ['agent-b', 'agent-s', 'agent-d']) writeSkill(agentSkills(a), 'loose', `${a} text`)
      writeSkill(agentSkills('agent-b'), 'tool', 'b text')
      await row('agent/agent-b/tool', 'co-b', 'b text')
      expect(await effect(() => assign(ADMIN_A, 'loose', []))).toEqual({ status: 200, changed: [] })
      expect(await effect(() => assign(ADMIN_A, 'tool', []))).toEqual({ status: 200, changed: [] })
    })
    it('unassign by a tenant admin still removes the copy of the own agent', async () => {
      writeSkill(agentSkills('agent-a'), 'loose', 'a text')
      writeSkill(agentSkills('agent-b'), 'loose', 'b text')
      expect((await assign(ADMIN_A, 'loose', [])).status).toBe(200)
      expect(textOf(agentSkills('agent-a'), 'loose')).toBeNull()
      expect(textOf(agentSkills('agent-b'), 'loose')).toContain('b text')
    })
  })

  describe('DELETE agent skill: a tenant admin and an agent it may not write', () => {
    it.each(['agent-b', 'agent-s', 'agent-d'])('a disk-only skill of %s stays', async (agent) => {
      writeSkill(agentSkills(agent), 'local', 'text')
      expect(await effect(() => del(ADMIN_A, agent, 'local'))).toEqual(REFUSED)
    })
    it('a skill with a row of another tenant stays', async () => {
      writeSkill(agentSkills('agent-b'), 'notes', 'b text')
      await row('agent/agent-b/notes', 'co-b', 'b text')
      expect(await effect(() => del(ADMIN_A, 'agent-b', 'notes'))).toEqual(REFUSED)
    })
    it('the main agent: a disk-only global skill stays', async () => {
      expect(await effect(() => del(ADMIN_A, WRITE_SCOPE_MAIN, 'loose'))).toEqual(REFUSED)
    })
    it('the main agent assigned to the tenant is still not writable by its admin', async () => {
      await inSystem(() => setTenantAgentAvailability('co-a', WRITE_SCOPE_MAIN, true))
      expect(await effect(() => del(ADMIN_A, WRITE_SCOPE_MAIN, 'loose'))).toEqual(REFUSED)
    })
    // The RBAC table stops these callers first; in RBAC shadow mode it only records, and the route is what is left.
    it.each(['agent', 'viewer', 'fleet_agent'])('a %s of the own tenant is no admin: refused', async (role) => {
      writeSkill(agentSkills('agent-a'), 'local', 'a text')
      const who: Who = { role, tenantId: 'co-a', agentId: role === 'fleet_agent' ? 'agent-a' : undefined }
      expect(await effect(() => del(who, 'agent-a', 'local'))).toEqual(REFUSED)
    })
  })

  describe('PUT ?agent=, import and create: a tenant admin and an agent it may not write', () => {
    it('PUT ?agent= on a skill with a row', async () => {
      writeSkill(agentSkills('agent-b'), 'notes', 'b text')
      await row('agent/agent-b/notes', 'co-b', 'b text')
      expect(await effect(() => put(ADMIN_A, 'agent-b', 'notes'))).toEqual(REFUSED)
    })
    it('PUT ?agent= on a disk-only skill', async () => {
      writeSkill(agentSkills('agent-b'), 'local', 'b text')
      expect(await effect(() => put(ADMIN_A, 'agent-b', 'local'))).toEqual(REFUSED)
    })
    it('PUT ?agent= on the main agent', async () => {
      writeSkill(mainProjectSkills(), 'local', 'main text')
      expect(await effect(() => put(ADMIN_A, WRITE_SCOPE_MAIN, 'local'))).toEqual(REFUSED)
    })
    it('import into the agent of another tenant', async () => {
      expect(await effect(() => imp(ADMIN_A, 'agent-b', 'demo'))).toEqual(REFUSED)
    })
    it('import into the main agent (a global quarantine row)', async () => {
      expect(await effect(() => imp(ADMIN_A, WRITE_SCOPE_MAIN, 'demo'))).toEqual(REFUSED)
    })
    it('create a skill on the agent of another tenant', async () => {
      expect(await effect(() => create(ADMIN_A, 'agent-b', 'fresh'))).toEqual(REFUSED)
    })
  })

  describe('the SQL skill routes: a tenant admin and the agent/ rows of an agent it may not write', () => {
    const id = 'agent/agent-b/notes'
    const file = enc('references/a.md')
    const TENANT_SESSION: Who = { role: 'admin', tenantId: 'co-a', session: true }
    // every character as a percent escape: the same segment to the route
    const overEncoded = (s: string) => [...Buffer.from(s)].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('')

    beforeEach(async () => {
      writeSkill(agentSkills('agent-b'), 'notes', 'b text')
      await row(id, 'co-b', 'b text')
      await inSystem(async () => {
        await putSkillFile(id, 'references/a.md', Buffer.from('b ref'), undefined, SYSTEM)
        await grantSkillAccess(id, 'co-b')
      })
    })

    it.each([
      ['PUT on the row', () => call('PUT', sqlPath(id), ADMIN_A, { content: md('notes', 'planted') })],
      ['PUT that creates a row', () => call('PUT', sqlPath('agent/agent-b/fresh'), ADMIN_A, { content: md('fresh', 'planted') })],
      ['PUT with an over-encoded id on /api/v1', () => call('PUT', `/api/v1/skills/sql/${overEncoded(id)}`, ADMIN_A, { content: md('notes', 'planted') })],
      ['DELETE', () => call('DELETE', sqlPath(id), ADMIN_A)],
      ['PUT of a companion file', () => call('PUT', `${sqlPath(id)}/files/${file}`, ADMIN_A, { content: 'planted' })],
      ['DELETE of a companion file', () => call('DELETE', `${sqlPath(id)}/files/${file}`, ADMIN_A)],
      ['revoke', () => call('POST', `${sqlPath(id)}/revoke`, ADMIN_A, { reason: 'probe' })],
      ['grant', () => call('POST', `${sqlPath(id)}/access`, ADMIN_A, { tenant_id: 'co-a' })],
      ['grant removal', () => call('DELETE', `${sqlPath(id)}/access/co-b`, ADMIN_A)],
      ['PUT on a row of the main agent', () => call('PUT', sqlPath(`agent/${WRITE_SCOPE_MAIN}/fresh`), ADMIN_A, { content: md('fresh', 'planted') })],
      ['PUT on an agent/ id that names no agent', () => call('PUT', sqlPath('agent/Agent-B/notes'), ADMIN_A, { content: md('notes', 'planted') })],
    ])('%s', async (_label, request) => {
      expect(await effect(request)).toEqual(REFUSED)
    })

    it('a decision on a pending revision of that skill', async () => {
      expect((await imp(GLOBAL_SESSION, 'agent-b', 'demo')).status).toBe(202)
      const pending = await inSystem(() => dbx.get<{ id: number }>('SELECT id FROM skill_revisions WHERE skill_id = ?', 'agent/agent-b/demo'))
      expect(await effect(() => call('POST', `/api/skills/sql/revisions/${pending!.id}/decide`, TENANT_SESSION, { decision: 'activate' }))).toEqual(REFUSED)
    })

    it('the own agent, a global admin and the own token of the agent write as before', async () => {
      const own = 'agent/agent-a/mine'
      expect((await call('PUT', sqlPath(own), ADMIN_A, { content: md('mine', 'one') })).status).toBe(201)
      expect((await call('PUT', `${sqlPath(own)}/files/${file}`, ADMIN_A, { content: 'ref' })).status).toBe(201)
      expect((await call('DELETE', sqlPath(own), ADMIN_A)).status).toBe(200)
      expect((await call('PUT', sqlPath(id), GLOBAL_SESSION, { content: md('notes', 'two') })).status).toBe(200)
      expect((await call('PUT', sqlPath(id), { role: 'fleet_agent', tenantId: 'co-b', agentId: 'agent-b' }, { content: md('notes', 'three') })).status).toBe(200)
    })
  })

  describe('what keeps working', () => {
    it('a tenant admin on the own agent: create, PUT, assign, import, delete', async () => {
      expect((await create(ADMIN_A, 'agent-a', 'fresh')).status).toBe(200)
      expect(textOf(agentSkills('agent-a'), 'fresh')).not.toBeNull()
      expect((await put(ADMIN_A, 'agent-a', 'fresh')).status).toBe(200)
      expect(textOf(agentSkills('agent-a'), 'fresh')).toContain('planted')
      expect((await assign(ADMIN_A, 'loose', ['agent-a'])).status).toBe(200)
      expect(textOf(agentSkills('agent-a'), 'loose')).toContain('global loose text')
      expect((await imp(ADMIN_A, 'agent-a', 'demo')).status).toBe(202)
      expect((await del(ADMIN_A, 'agent-a', 'loose')).status).toBe(200)
      expect(textOf(agentSkills('agent-a'), 'loose')).toBeNull()
      expect((await del(ADMIN_A, 'agent-a', 'fresh')).status).toBe(200)
      expect(await rowExists('agent/agent-a/fresh')).toBe(false)
    })

    it.each([['the main-agent bearer', MAIN_BEARER], ['a global session', GLOBAL_SESSION]])('%s writes any agent', async (_label, who) => {
      expect((await assign(who, 'loose', ['agent-b', 'agent-s', 'agent-d'])).status).toBe(200)
      expect(textOf(agentSkills('agent-b'), 'loose')).toContain('global loose text')
      expect(textOf(agentSkills('agent-s'), 'loose')).toContain('global loose text')
      writeSkill(agentSkills('agent-b'), 'local', 'b text')
      expect((await del(who, 'agent-b', 'local')).status).toBe(200)
      expect(textOf(agentSkills('agent-b'), 'local')).toBeNull()
      expect((await del(who, WRITE_SCOPE_MAIN, 'loose')).status).toBe(200)
      expect(textOf(homeSkills(), 'loose')).toBeNull()
    })

    it('a global session updates and imports on the agent of a tenant', async () => {
      writeSkill(agentSkills('agent-b'), 'notes', 'b text')
      await row('agent/agent-b/notes', 'co-b', 'b text')
      expect((await put(GLOBAL_SESSION, 'agent-b', 'notes')).status).toBe(200)
      expect(textOf(agentSkills('agent-b'), 'notes')).toContain('planted')
      expect((await imp(GLOBAL_SESSION, 'agent-b', 'demo')).status).toBe(202)
    })
  })
}
