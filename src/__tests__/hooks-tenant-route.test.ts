// /api/hooks/*: the facts and the one own-row write that the tenant gates of the hooks ask the dashboard in PG mode.
// Real in-memory SQLite (no mocks). Neutral fixtures only (agent-a, agent-b, tenant-x, tenant-y).
//
// What these cells pin (each has a red a removed guard would give):
//   - the caller is the agent the TOKEN names; an agent_id in the body is ignored, and no token agent is a 403
//   - a message counts only when it is addressed to the caller (another agent's msg_id reads as "not found")
//   - the skill answer carries only the named skills and never a skill's content
//   - the RBAC rows are explicit: removing one would drop the route to the admin:all fallback an agent token does not hold
import { describe, it, expect, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { dbx } from '../db/facade.js'
import { useTestDb } from './helpers/with-test-db.js'
import { tryHandleHooksTenant } from '../web/routes/hooks-tenant.js'
import { HOOK_SKILL_HEAD_CHARS } from '../db/hook-tenant-reads.js'
import { frontmatterName } from '../web/skill-frontmatter-name.js'
import { tenantSkillDirName } from '../web/skill-regen.js'
import { generatedTexts } from './helpers/skill-text-generator.js'
import { ENDPOINT_PERMISSION_TABLE, hasPermission, resolveRequiredPermission, type Role } from '../web/rbac.js'
import type { RouteContext } from '../web/routes/types.js'

useTestDb()

function call(method: string, path: string, body: unknown, tokenAgentId: string | undefined, role: string = 'fleet_agent') {
  const buf = Buffer.from(JSON.stringify(body))
  const req = new EventEmitter() as unknown as NodeJS.EventEmitter & { method: string; headers: Record<string, string> }
  req.method = method
  req.headers = {}
  setImmediate(() => { (req as NodeJS.EventEmitter).emit('data', buf); (req as NodeJS.EventEmitter).emit('end') })
  const out = { status: 200, body: null as unknown }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) { if (b) { const s = Buffer.isBuffer(b) ? b.toString('utf-8') : b; try { out.body = JSON.parse(s) } catch { out.body = s } } },
  }
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = { req, res, path: url.pathname, method, url, role, tokenAgentId, tenantId: null } as unknown as RouteContext
  return { ctx, out }
}

async function run(method: string, path: string, body: unknown, tokenAgentId: string | undefined, role?: string) {
  const { ctx, out } = call(method, path, body, tokenAgentId, role)
  expect(await tryHandleHooksTenant(ctx)).toBe(true)
  return out
}

const facts = (sources: unknown[], agent: string | undefined = 'agent-a') => run('POST', '/api/hooks/tenant-facts', { sources }, agent)

async function seed(): Promise<void> {
  const now = 1700000000
  for (const t of [['tenant-x', 'main-x'], ['tenant-y', null]] as const) {
    await dbx.run('INSERT INTO tenants (id, display_name, created_at, main_agent_id) VALUES (?, ?, ?, ?)', t[0], t[0], now, t[1])
  }
  await dbx.run('INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES (?, ?, 1)', 'tenant-x', 'agent-a')
  await dbx.run('INSERT INTO tenant_channel_bindings (agent_id, channel, external_id, tenant_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', 'agent-a', 'telegram', '111', 'tenant-x', 'test', now, now)
  await dbx.run('INSERT INTO tenant_channel_bindings (agent_id, channel, external_id, tenant_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', 'agent-a', 'inter-agent', 'partner-bot', 'tenant-x', 'test', now, now)
  const msg = (id: number, from: string, to: string, tenant: string | null) =>
    dbx.run("INSERT INTO agent_messages (id, from_agent, to_agent, content, status, created_at, tenant_id) VALUES (?, ?, ?, 'x', 'done', ?, ?)", id, from, to, now, tenant)
  await msg(10, 'coord', 'agent-a', 'default')
  await msg(11, 'coord', 'agent-a', 'tenant-x')
  await msg(12, 'coord', 'agent-b', 'tenant-y')
  await msg(13, 'partner-bot', 'agent-a', 'default')
}

beforeEach(async () => { await seed() })

describe('who the caller is', () => {
  it('refuses a token that names no agent, on all three routes (403, nothing read or written)', async () => {
    for (const [m, p, b] of [['POST', '/api/hooks/tenant-facts', { sources: [] }], ['PUT', '/api/hooks/tenant-context', { status: 'default', tenant_id: 'default', source: 'local' }], ['POST', '/api/hooks/skill-gate', { targets: [] }]] as const) {
      const out = await run(m, p, b, undefined, 'admin')
      expect(out.status, p).toBe(403)
    }
    expect(await dbx.get('SELECT 1 FROM agent_tenant_context')).toBeUndefined()
  })

  it('ignores an agent_id in the body: the row is written for the token agent', async () => {
    const out = await run('PUT', '/api/hooks/tenant-context', { agent_id: 'agent-b', status: 'default', tenant_id: 'default', source: 'local' }, 'agent-a')
    expect(out.status).toBe(200)
    expect(await dbx.get('SELECT 1 FROM agent_tenant_context WHERE agent_id = ?', 'agent-b')).toBeUndefined()
    expect(await dbx.get('SELECT 1 FROM agent_tenant_context WHERE agent_id = ?', 'agent-a')).toBeDefined()
  })
})

describe('tenant-facts', () => {
  it('returns the message of the caller with its tenant and the serves fact', async () => {
    const out = await facts([{ kind: 'message', msg_id: 11 }])
    expect(out.status).toBe(200)
    const b = out.body as { sources: { message: { to_agent: string; tenant_id: string } | null; inter_agent_binding: string | null }[]; serves: Record<string, boolean> }
    expect(b.sources[0]!.message).toMatchObject({ to_agent: 'agent-a', tenant_id: 'tenant-x' })
    expect(b.serves['tenant-x']).toBe(true)
  })

  it('reads another agent\'s msg_id, and a missing one, as "not found" (the same unknown as today), and leaks no tenant', async () => {
    const out = await facts([{ kind: 'message', msg_id: 12 }, { kind: 'message', msg_id: 999 }])
    const b = out.body as { sources: { message: unknown }[]; serves: Record<string, boolean> }
    expect(b.sources.map((s) => s.message)).toEqual([null, null])
    expect(b.serves).toEqual({})
    expect(JSON.stringify(out.body)).not.toContain('tenant-y')
  })

  it('answers the same message for the agent it is addressed to only', async () => {
    const out = await facts([{ kind: 'message', msg_id: 12 }], 'agent-b')
    expect((out.body as { sources: { message: { tenant_id: string } }[] }).sources[0]!.message.tenant_id).toBe('tenant-y')
  })

  it('returns the binding of a channel, the inter-agent binding of a message sender, and a task of the caller only', async () => {
    await dbx.run("INSERT INTO schedules (id, agent, tenant_id, schedule) VALUES ('job-a', 'agent-a', 'tenant-x', '* * * * *')")
    const out = await facts([
      { kind: 'channel', channel: 'telegram', external_id: '111' },
      { kind: 'channel', channel: 'telegram', external_id: '404' },
      { kind: 'message', msg_id: 13 },
      { kind: 'scheduled', name: 'job-a' },
      { kind: 'scheduled', name: 'nope' },
    ])
    const s = (out.body as { sources: { binding?: string | null; message?: { tenant_id: string | null } | null; inter_agent_binding?: string | null; schedule?: { tenant_id: string | null } | null }[] }).sources
    expect(s[0]!.binding).toBe('tenant-x')
    expect(s[1]!.binding).toBeNull()
    expect(s[2]!.message).toMatchObject({ tenant_id: 'default' })
    expect(s[2]!.inter_agent_binding).toBe('tenant-x')
    expect(s[3]!.schedule).toEqual({ tenant_id: 'tenant-x' })
    expect(s[4]!.schedule).toBeNull()
    const other = await facts([{ kind: 'scheduled', name: 'job-a' }], 'agent-b')
    expect((other.body as { sources: { schedule: unknown }[] }).sources[0]!.schedule).toBeNull()
  })

  it('serves is false for a tenant the agent is not enabled for', async () => {
    await dbx.run("INSERT INTO agent_messages (id, from_agent, to_agent, content, status, created_at, tenant_id) VALUES (20, 'coord', 'agent-a', 'x', 'done', 1, 'tenant-y')")
    const out = await facts([{ kind: 'message', msg_id: 20 }])
    expect((out.body as { serves: Record<string, boolean> }).serves).toEqual({ 'tenant-y': false })
  })

  it('rejects a malformed source list with 400', async () => {
    for (const bad of [[{ kind: 'channel', channel: 'telegram' }], [{ kind: 'message', msg_id: 'x' }], [{ kind: 'other' }], 'nope']) {
      expect((await facts(bad as unknown[])).status).toBe(400)
    }
    expect((await facts(Array.from({ length: 21 }, () => ({ kind: 'message', msg_id: 1 })))).status).toBe(400)
  })
})

describe('tenant-context (the caller\'s own row)', () => {
  const put = (b: Record<string, unknown>, agent = 'agent-a') => run('PUT', '/api/hooks/tenant-context', b, agent)
  const row = (agent = 'agent-a') => dbx.get<{ status: string; tenant_id: string; source: string; session_id: string }>('SELECT status, tenant_id, source, session_id FROM agent_tenant_context WHERE agent_id = ?', agent)

  it('replaces the old row: a newer prompt never leaves the previous tenant behind', async () => {
    expect((await put({ status: 'bound', tenant_id: 'tenant-x', source: 's1', session_id: 'a' })).status).toBe(200)
    expect((await put({ status: 'unknown', tenant_id: '', source: 'hook-error', session_id: 'b' })).status).toBe(200)
    expect(await row()).toEqual({ status: 'unknown', tenant_id: '', source: 'hook-error', session_id: 'b' })
    expect((await dbx.all('SELECT 1 FROM agent_tenant_context')).length).toBe(1)
  })

  it('refuses to record a tenant the caller may not assert: default with another tenant, bound for a tenant it does not serve, bound with the default tenant', async () => {
    for (const b of [
      { status: 'default', tenant_id: 'tenant-x', source: 's' }, // would read as a served tenant without the serves check
      { status: 'bound', tenant_id: 'tenant-y', source: 's' }, // agent-a is not enabled for tenant-y
      { status: 'bound', tenant_id: 'default', source: 's' },
      { status: 'bound', tenant_id: 'no-such-tenant', source: 's' },
    ]) expect((await put(b)).status, JSON.stringify(b)).toBe(403)
    expect(await row()).toBeUndefined()
    expect((await put({ status: 'default', tenant_id: 'default', source: 's' })).status).toBe(200)
    expect((await put({ status: 'bound', tenant_id: 'tenant-x', source: 's' })).status).toBe(200)
  })

  // The context-downgrade trace: a context that WAS bound to a tenant and is now the default one leaves ONE agent_audit_log row.
  // It DETECTS, it does not block: the answer is the same 200 {ok:true} either way. Only bound -> default counts.
  const downgrades = () => dbx.all<{ agent_id: string; entity: string; entity_id: string | null; tenant_id: string | null; detail: string | null }>(
    "SELECT agent_id, entity, entity_id, tenant_id, detail FROM agent_audit_log WHERE action = 'context_downgrade' ORDER BY id")
  const BOUND = { status: 'bound', tenant_id: 'tenant-x', source: 'src-bound', session_id: 'sess-1' }
  const DEFAULT = { status: 'default', tenant_id: 'default', source: 'channel:telegram:123456', session_id: 'sess-2' }

  it('bound -> default leaves exactly one row, naming the PREVIOUS tenant, with no content, and the answer is unchanged', async () => {
    expect((await put(BOUND)).status).toBe(200)
    const out = await put(DEFAULT)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true })
    const rows = await downgrades()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ agent_id: 'agent-a', entity: 'agent', entity_id: 'agent-a', tenant_id: 'tenant-x' })
    // the row is the PREVIOUS tenant's: it carries exactly the previous tenant, the previous source and the new status, nothing of the new context
    const detail = JSON.parse(rows[0]!.detail!) as Record<string, unknown>
    expect(Object.keys(detail).sort()).toEqual(['new_status', 'previous_source', 'previous_tenant'])
    expect(detail).toEqual({ previous_tenant: 'tenant-x', previous_source: 'src-bound', new_status: 'default' })
    // neither the external id inside the new source nor the new session id reaches the previous tenant's row
    expect(rows[0]!.detail).not.toContain('123456')
    expect(rows[0]!.detail).not.toContain('sess-2')
    // the new row still REPLACES the old one (the detection changes nothing about the write)
    expect(await row()).toEqual({ status: 'default', tenant_id: 'default', source: 'channel:telegram:123456', session_id: 'sess-2' })
  })

  it.each([
    'channel:telegram:123456', 'message:42', 'scheduled:nightly-job', 'local', 'weird:thing:9', '',
  ])('the new source %j and the new session id never appear in the row', async (src) => {
    await put(BOUND)
    await put({ ...DEFAULT, source: src, session_id: 'sess-new-9' })
    const rows = await downgrades()
    expect(rows).toHaveLength(1)
    expect(Object.keys(JSON.parse(rows[0]!.detail!) as object).sort()).toEqual(['new_status', 'previous_source', 'previous_tenant'])
    expect(rows[0]!.detail).not.toContain('sess-new-9')
    if (src) expect(rows[0]!.detail).not.toContain(src)
  })

  it.each([
    ['default -> default', [DEFAULT, DEFAULT]],
    ['unknown -> default', [{ status: 'unknown', tenant_id: '', source: 'e', session_id: 's' }, DEFAULT]],
    ['conflict -> default', [{ status: 'conflict', tenant_id: '', source: 'e', session_id: 's' }, DEFAULT]],
    ['bound -> bound (the same tenant again)', [BOUND, BOUND]],
    ['bound -> unknown', [BOUND, { status: 'unknown', tenant_id: '', source: 'e', session_id: 's' }]],
    ['bound -> conflict', [BOUND, { status: 'conflict', tenant_id: '', source: 'e', session_id: 's' }]],
    ['default -> bound', [DEFAULT, BOUND]],
    ['the very first row is a default one (no previous row)', [DEFAULT]],
  ] as Array<[string, Array<Record<string, unknown>>]>)('%s writes no row', async (_n, steps) => {
    for (const s of steps) expect((await put(s)).status).toBe(200)
    expect(await downgrades()).toEqual([])
  })

  it('bound -> a DIFFERENT served tenant writes no row (a normal change of conversation, not a downgrade)', async () => {
    await dbx.run('INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES (?, ?, 1)', 'tenant-y', 'agent-a')
    expect((await put(BOUND)).status).toBe(200)
    expect((await put({ status: 'bound', tenant_id: 'tenant-y', source: 'other', session_id: 's3' })).status).toBe(200)
    expect(await downgrades()).toEqual([])
  })

  it('a refused record (403) writes no row and leaves the bound row as it was', async () => {
    expect((await put(BOUND)).status).toBe(200)
    expect((await put({ status: 'default', tenant_id: 'tenant-x', source: 'forged' })).status).toBe(403) // a default context names the default tenant only
    expect(await downgrades()).toEqual([])
    expect(await row()).toEqual({ status: 'bound', tenant_id: 'tenant-x', source: 'src-bound', session_id: 'sess-1' })
  })

  it('every downgrade counts: bound, default, bound, default is two rows, and a repeated default adds none', async () => {
    for (const s of [BOUND, DEFAULT, DEFAULT, BOUND, DEFAULT]) expect((await put(s)).status).toBe(200)
    expect(await downgrades()).toHaveLength(2)
  })

  it('the row belongs to the agent that downgraded: another agent\'s downgrade is its own row, and the first agent\'s context is untouched', async () => {
    await dbx.run('INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES (?, ?, 1)', 'tenant-x', 'agent-b')
    await put(BOUND)
    await put(BOUND, 'agent-b')
    await put(DEFAULT, 'agent-b')
    const rows = await downgrades()
    expect(rows.map((r) => r.agent_id)).toEqual(['agent-b'])
    expect((await row('agent-a'))?.status).toBe('bound')
  })

  it('refuses bound/default without a tenant and unknown/conflict with one, and an unknown status', async () => {
    for (const b of [
      { status: 'bound', tenant_id: '', source: 's' }, { status: 'default', tenant_id: '', source: 's' },
      { status: 'unknown', tenant_id: 'tenant-x', source: 's' }, { status: 'conflict', tenant_id: 'tenant-x', source: 's' },
      { status: 'weird', tenant_id: '', source: 's' }, { status: 'default', tenant_id: 'default' },
    ]) expect((await put(b)).status, JSON.stringify(b)).toBe(400)
    expect(await row()).toBeUndefined()
  })
})

describe('skill-gate', () => {
  beforeEach(async () => {
    const ins = (id: string, name: string, content: string, tenant: string) =>
      dbx.run('INSERT INTO skills (id, name, content, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)', id, name, content, tenant)
    await ins('skill-one', 'Skill One', '---\nname: front-one\n---\nSECRET-BODY-1', 'tenant-x')
    await ins('Skill-Two', 'Two', 'SECRET-BODY-2', 'tenant-y')
    await ins('skill-fleet', 'Fleet', 'x', 'fleet')
    await dbx.run('INSERT INTO skill_tenant_access (skill_id, tenant_id) VALUES (?, ?)', 'Skill-Two', 'tenant-x')
  })
  const gate = (targets: unknown[], agent = 'agent-a') => run('POST', '/api/hooks/skill-gate', { targets }, agent)
  const target = (kind: string, value: string) => ({ kind, value, folded: value.toLowerCase() })

  it('returns only the skills a target names, with the grant of the caller\'s tenant, and never a skill\'s content', async () => {
    await run('PUT', '/api/hooks/tenant-context', { status: 'bound', tenant_id: 'tenant-x', source: 's', session_id: 'q' }, 'agent-a')
    const out = await gate([target('skill', 'front-one'), target('dir', 'skill-two')])
    const b = out.body as { skills: { id: string; tenant_id: string; granted: string[]; names: string[] }[] }
    expect(b.skills.map((s) => s.id).sort()).toEqual(['Skill-Two', 'skill-one'])
    expect(b.skills.find((s) => s.id === 'Skill-Two')!.granted).toEqual(['tenant-x'])
    expect(b.skills.find((s) => s.id === 'Skill-Two')!.tenant_id).toBe('*')
    expect(b.skills.find((s) => s.id === 'skill-one')!.tenant_id).toBe('tenant-x')
    // another tenant's id never leaves the server: neither as the owner of Skill-Two nor as a grantee
    expect(JSON.stringify(out.body)).not.toContain('tenant-y')
    expect(b.skills.find((s) => s.id === 'skill-one')!.names).toContain('front-one')
    const text = JSON.stringify(out.body)
    expect(text).not.toContain('SECRET-BODY')
    expect(text).not.toContain('"content"')
  })

  it('a name that matches nothing returns no skill (no catalog), and a fleet skill is never listed', async () => {
    const out = await gate([target('skill', 'nothing-here'), target('skill', 'skill-fleet')])
    expect((out.body as { skills: unknown[] }).skills).toEqual([])
  })

  // An agent's own skills are canonical rows of its home tenant. agent-a serves tenant-x alone (seed), so that is its home.
  describe('canonical rows of agents', () => {
    beforeEach(async () => {
      const ins = (id: string, name: string, tenant: string) =>
        dbx.run('INSERT INTO skills (id, name, content, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)', id, name, 'x', tenant)
      await ins('agent/agent-b/shared-name', 'shared-name', 'tenant-y')
      await ins('agent/agent-a/mine', 'mine', 'tenant-x')
      await ins('agent/agent-a/stale', 'stale', 'tenant-y')
    })
    const listed = async (name: string) => ((await gate([target('skill', name)])).body as { skills: { id: string; names: string[] }[] }).skills

    it('the row of another agent does not match the caller\'s call of that name', async () => {
      expect(await listed('shared-name')).toEqual([])
    })

    it('the caller\'s own row of its home tenant is not gated', async () => {
      expect(await listed('mine')).toEqual([])
    })

    it('the caller\'s own row of another tenant stays gated, under the directory name of its file', async () => {
      const rows = await listed('stale')
      expect(rows.map((s) => s.id)).toEqual(['agent/agent-a/stale'])
      expect(rows[0]!.names).toContain('stale')
    })
  })

  // The gate reads a bounded head of every skill (HOOK_SKILL_HEAD_CHARS) and the full content only when the head cannot decide.
  // These cells pin that the answer stays EXACTLY the one a full read gives: a long frontmatter is not a way past the gate.
  describe('the bounded head read', () => {
    const insert = (id: string, content: string) =>
      dbx.run('INSERT INTO skills (id, name, content, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)', id, `col-${id}`, content, 'tenant-x')
    const ids = async (value: string) => ((await gate([target('skill', value)])).body as { skills: { id: string }[] }).skills.map((s) => s.id).sort()

    it('a frontmatter name that sits only past the head is still a hit (the long frontmatter)', async () => {
      const content = `---\ndescription: ${'d'.repeat(HOOK_SKILL_HEAD_CHARS + 500)}\nname: far-name\n---\nbody`
      expect(content.indexOf('far-name')).toBeGreaterThan(HOOK_SKILL_HEAD_CHARS)
      await insert('long-fm', content)
      expect(await ids('far-name')).toEqual(['long-fm'])
    })

    it('a cut inside the closing fence (after "\\n-", "\\n--" and "\\n---") gives the same answer as the full read', async () => {
      // the head ends exactly after 1, 2 or 3 dashes of the closing fence; the name line sits BEFORE the fence in all three
      for (const dashes of [1, 2, 3]) {
        const opening = '---\nname: cut-name\ndescription: '
        const fence = '\n---'
        const pad = 'p'.repeat(HOOK_SKILL_HEAD_CHARS - opening.length - 1 - dashes)
        const content = `${opening}${pad}${fence}\nbody-after-the-fence`
        expect(content.slice(0, HOOK_SKILL_HEAD_CHARS).endsWith(`\n${'-'.repeat(dashes)}`)).toBe(true)
        await insert(`cut-${dashes}`, content)
      }
      expect(await ids('cut-name')).toEqual(['cut-1', 'cut-2', 'cut-3'])
    })

    it('a long body without a frontmatter is no hit, even when the body itself contains a name line', async () => {
      await insert('plain-long', `# notes\nname: not-a-frontmatter-name\n${'x'.repeat(HOOK_SKILL_HEAD_CHARS * 3)}`)
      expect(await ids('not-a-frontmatter-name')).toEqual([])
    })

    it('a frontmatter that is closed inside the head and a long body after it: the name is read, the body is never needed', async () => {
      await insert('closed-long', `---\nname: closed-name\n---\n${'x'.repeat(HOOK_SKILL_HEAD_CHARS * 2)}`)
      expect(await ids('closed-name')).toEqual(['closed-long'])
    })

    it('a frontmatter that never closes reads as no name, however long (the same as the full read)', async () => {
      await insert('open-long', `---\nname: open-name\n${'x'.repeat(HOOK_SKILL_HEAD_CHARS * 2)}`)
      expect(await ids('open-name')).toEqual([])
    })

    it('the answers equal the full-read answers on generated texts, short and padded past the head', async () => {
      const rows: Array<{ id: string; content: string }> = []
      let i = 0
      for (const text of generatedTexts(150)) {
        rows.push({ id: `g${i}-short`, content: text })
        // the same text with a padding line right after the opening fence: the frontmatter now runs past the head
        rows.push({ id: `g${i}-long`, content: text.replace(/^---\n/, `---\n# ${'x'.repeat(HOOK_SKILL_HEAD_CHARS)}\n`) })
        i++
      }
      for (const r of rows) await insert(r.id, r.content)
      // the oracle is the old route: names = [name column, the frontmatter name of the FULL content, the directory name]
      const oracle = new Map<string, string[]>()
      for (const r of rows) {
        const names = [`col-${r.id}`, frontmatterName(r.content), tenantSkillDirName(r.id)].filter((n): n is string => Boolean(n))
        oracle.set(r.id, [...new Set(names)])
      }
      const fmNames = [...new Set(rows.map((r) => frontmatterName(r.content)).filter((n): n is string => Boolean(n)))]
      expect(fmNames.length).toBeGreaterThan(5)
      for (let k = 0; k < fmNames.length; k += 50) {
        const batch = fmNames.slice(k, k + 50)
        const out = (await gate(batch.map((v) => target('skill', v)))).body as { skills: { id: string; names: string[] }[] }
        const got = new Map(out.skills.filter((s) => oracle.has(s.id)).map((s) => [s.id, s.names]))
        const want = new Map([...oracle].filter(([, names]) => names.some((n) => batch.includes(n))))
        expect([...got].sort()).toEqual([...want].sort())
      }
    })
  })

  it('the directory match is case-insensitive through the casefolded value the hook sends', async () => {
    const out = await gate([{ kind: 'dir', value: 'SKILL-TWO', folded: 'skill-two' }])
    expect((out.body as { skills: { id: string }[] }).skills.map((s) => s.id)).toEqual(['Skill-Two'])
  })

  it('carries the context row and the serves fact of the caller, and nobody else\'s', async () => {
    await run('PUT', '/api/hooks/tenant-context', { status: 'bound', tenant_id: 'tenant-x', source: 's', session_id: 'q' }, 'agent-a')
    await dbx.run("INSERT INTO agent_tenant_context (agent_id, tenant_id, status, source, session_id, updated_at) VALUES ('agent-b', 'tenant-y', 'bound', 's', 'q', 1)")
    const out = await gate([target('skill', 'x')])
    const b = out.body as { context: { status: string; tenant_id: string }; serves: boolean }
    expect(b.context).toMatchObject({ status: 'bound', tenant_id: 'tenant-x' })
    expect(b.serves).toBe(true)
    const other = await gate([target('skill', 'x')], 'agent-b')
    expect((other.body as { serves: boolean }).serves).toBe(false) // agent-b is not enabled for tenant-y
  })

  it('without a context the answer names no tenant at all (owner masked, grants empty)', async () => {
    const out = await gate([target('skill', 'front-one'), target('dir', 'skill-two')])
    const b = out.body as { skills: { tenant_id: string; granted: string[] }[] }
    expect(b.skills.map((s) => s.tenant_id)).toEqual(['*', '*'])
    expect(b.skills.map((s) => s.granted)).toEqual([[], []])
    expect(JSON.stringify(out.body)).not.toMatch(/tenant-[xy]/)
  })

  it('no context row: context null (the hook then has no tenant)', async () => {
    const out = await gate([target('skill', 'x')])
    expect(out.body).toMatchObject({ context: null, serves: true })
  })
})

describe('the RBAC rows of /api/hooks/*', () => {
  const rows: [string, string, string][] = [
    ['POST', '/api/hooks/tenant-facts', 'hook-gate:read'], ['POST', '/api/hooks/skill-gate', 'hook-gate:read'], ['PUT', '/api/hooks/tenant-context', 'hook-gate:write'],
    ['POST', '/api/hooks/watchdog-facts', 'hook-gate:read'],
    ['POST', '/api/hooks/watchdog-record', 'hook-gate:write'],
  ]
  it('are explicit table rows (not the admin:all fallback an agent token does not hold)', () => {
    for (const [m, p, perm] of rows) {
      expect(ENDPOINT_PERMISSION_TABLE.some((e) => e.method === m && e.pathPattern === p && e.permission === perm), `${m} ${p}`).toBe(true)
      expect(resolveRequiredPermission(m, p), `${m} ${p}`).toBe(perm)
    }
  })
  it('are held by fleet_agent and admin and by no tenant-user role', () => {
    for (const [, , perm] of rows) {
      for (const r of ['fleet_agent', 'admin'] as Role[]) expect(hasPermission(r, perm as never), `${r} ${perm}`).toBe(true)
      for (const r of ['agent', 'read_only', 'viewer'] as Role[]) expect(hasPermission(r, perm as never), `${r} ${perm}`).toBe(false)
    }
  })
  it('an unlisted sibling path has no row (null = the gate treats it as admin:all, which an agent token does not hold)', () => {
    expect(resolveRequiredPermission('POST', '/api/hooks/other')).toBeNull()
    expect(resolveRequiredPermission('POST', '/api/hooks/tenant-facts/extra')).toBeNull()
  })
})
