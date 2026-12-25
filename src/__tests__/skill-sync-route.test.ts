// Route tests for POST /api/skill-sync, the DB half of skill-sql-sync.py.
// A real test database, no mocks.

import { describe, it, expect, beforeEach } from 'vitest'
import { Readable } from 'node:stream'
import {
  createSkill, getSkill, getSkillFile, createTenant, grantSkillAccess, setTenantAgentAvailability, dbx,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { tryHandleSkillSync } from '../web/routes/skill-sync.js'
import { SHARED_AGENT_SKILL_HINT } from '../web/skill-write-refusal.js'
import type { RouteContext } from '../web/routes/types.js'

useTestDb()

async function post(body: unknown): Promise<{ status: number; body: any }> {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  // a real stream: the body stays buffered until the route listens, which may be after its database lookups
  const req = Readable.from([buf]) as unknown as Readable & { method: string; headers: Record<string, string> }
  req.method = 'POST'
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader(_k: string, _v: string) {},
    end(b?: string | Buffer) {
      if (!b) return
      const str = Buffer.isBuffer(b) ? b.toString('utf-8') : b
      try { out.body = JSON.parse(str) } catch { out.body = str }
    },
  }
  const url = new URL('http://localhost:3420/api/skill-sync')
  const ctx = { req, res, path: url.pathname, method: 'POST', url, role: 'admin', tenantId: null } as unknown as RouteContext
  expect(await tryHandleSkillSync(ctx)).toBe(true)
  return out
}

const b64 = (s: string) => Buffer.from(s).toString('base64')

describe('kind: skill', () => {
  it('creates the row for an unknown file-backed id: a global one as fleet, an agent one in its home tenant', async () => {
    const res = await post({ kind: 'skill', skill_id: 'global/my-skill', content: '---\nname: my-skill\n---\nbody' })
    expect(res.body).toEqual({ ok: true, message: 'upserted global/my-skill' })
    expect(await getSkill('global/my-skill')).toMatchObject({ name: 'my-skill', tenant_id: 'fleet', is_global: 1, content: '---\nname: my-skill\n---\nbody' })

    await post({ kind: 'skill', skill_id: 'agent/zed/other', content: 'x' })
    expect(await getSkill('agent/zed/other')).toMatchObject({ is_global: 0, tenant_id: 'default' })
  })

  it('stamps the one tenant the agent serves, and refuses a new skill of an agent that serves two by name', async () => {
    await createTenant('co-x', 'Co X')
    await createTenant('co-y', 'Co Y')
    await setTenantAgentAvailability('co-x', 'agent-a', true)
    expect((await post({ kind: 'skill', skill_id: 'agent/agent-a/one', content: 'x' })).status).toBe(200)
    expect(await getSkill('agent/agent-a/one')).toMatchObject({ tenant_id: 'co-x' })

    await setTenantAgentAvailability('co-y', 'agent-a', true)
    const res = await post({ kind: 'skill', skill_id: 'agent/agent-a/two', content: 'x' })
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'conflict', hint: SHARED_AGENT_SKILL_HINT })
    expect(await getSkill('agent/agent-a/two')).toBeUndefined()
    // neither tenant is named in the refusal
    expect(JSON.stringify(res.body)).not.toMatch(/co-x|co-y/)
  })

  it('updates only content and updated_at of an existing row, and strips the generated header', async () => {
    await createSkill({ id: 'global/s', name: 's', description: 'keep me', content: 'old', tenant_id: 'fleet', is_global: true }, { kind: 'system', id: null })
    await dbx.run('UPDATE skills SET updated_at = 1 WHERE id = ?', 'global/s')
    await post({ kind: 'skill', skill_id: 'global/s', content: '---\nname: s\n---\n<!-- GENERATED from the skills DB (skill global/s) -->\nnew' })
    const row = (await getSkill('global/s'))!
    expect(row.description).toBe('keep me')
    expect(row.content).toBe('---\nname: s\n---\nnew')
    expect(row.updated_at).toBeGreaterThan(1)
  })

  it('rejects an id that is not file-backed', async () => {
    const res = await post({ kind: 'skill', skill_id: 'global/../etc', content: 'x' })
    expect(res.status).toBe(400)
    expect((await post({ kind: 'skill', skill_id: 'fleet-thing', content: 'x' })).status).toBe(400)
  })

  it('a write-back that introduces a privilege block on an existing live skill is queued pending, the live content untouched', async () => {
    await createSkill({ id: 'global/p', name: 'p', content: 'plain body', tenant_id: 'fleet', is_global: true }, { kind: 'system', id: null })
    const res = await post({ kind: 'skill', skill_id: 'global/p', content: '---\nname: p\ndescription: d\nallowed-tools: Bash\n---\nbody' })
    expect(res.body).toMatchObject({ ok: true, pending: true })
    const row = (await getSkill('global/p'))!
    expect(row.status).toBe('live')
    expect(row.content).toBe('plain body')
  })

  it('a brand-new file-backed skill with a privilege block is queued pending_review instead of upserted live', async () => {
    const res = await post({ kind: 'skill', skill_id: 'global/new-priv', content: '---\nname: new-priv\ndescription: d\nallowed-tools: Bash\n---\nbody' })
    expect(res.body).toMatchObject({ ok: true, pending: true })
    const row = (await getSkill('global/new-priv'))!
    expect(row.status).toBe('pending_review')
  })
})

describe('kind: tenant', () => {
  beforeEach(async () => {
    await createTenant('co-x', 'Co X')
    await createSkill({ id: 'co-x-helper', name: 'helper', content: 'old', tenant_id: 'co-x' }, { kind: 'system', id: null })
  })

  it('updates the tenant row for an agent available to that tenant', async () => {
    await setTenantAgentAvailability('co-x', 'agent-a', true)
    const res = await post({ kind: 'tenant', header_id: 'co-x-helper', agent_id: 'agent-a', dir_name: 'co-x-helper', content: 'edited' })
    expect(res.body).toEqual({ ok: true, message: 'updated tenant skill co-x-helper' })
    expect((await getSkill('co-x-helper'))!.content).toBe('edited')
  })

  it('also accepts an agent available only to a tenant the skill is granted to', async () => {
    await createTenant('co-y', 'Co Y')
    await grantSkillAccess('co-x-helper', 'co-y')
    await setTenantAgentAvailability('co-y', 'agent-b', true)
    const res = await post({ kind: 'tenant', header_id: 'co-x-helper', agent_id: 'agent-b', dir_name: 'co-x-helper', content: 'edited by grantee' })
    expect(res.body.ignored).toBeUndefined()
    expect((await getSkill('co-x-helper'))!.content).toBe('edited by grantee')
  })

  it('ignores a forged header: unqualified agent, wrong directory, fleet or missing row', async () => {
    await setTenantAgentAvailability('co-x', 'agent-a', false)
    const noAccess = await post({ kind: 'tenant', header_id: 'co-x-helper', agent_id: 'agent-a', dir_name: 'co-x-helper', content: 'evil' })
    expect(noAccess.body).toMatchObject({ ok: true, ignored: true })
    await setTenantAgentAvailability('co-x', 'agent-a', true)
    const wrongDir = await post({ kind: 'tenant', header_id: 'co-x-helper', agent_id: 'agent-a', dir_name: 'something-else', content: 'evil' })
    expect(wrongDir.body.ignored).toBe(true)
    await createSkill({ id: 'global/f', name: 'f', content: 'old', tenant_id: 'fleet', is_global: true }, { kind: 'system', id: null })
    expect((await post({ kind: 'tenant', header_id: 'global/f', agent_id: 'agent-a', dir_name: 'global-f', content: 'evil' })).body.ignored).toBe(true)
    expect((await post({ kind: 'tenant', header_id: 'nope', agent_id: 'agent-a', dir_name: 'nope', content: 'evil' })).body.ignored).toBe(true)
    expect((await getSkill('co-x-helper'))!.content).toBe('old')
    expect((await getSkill('global/f'))!.content).toBe('old')
  })
})

describe('kind: companion', () => {
  beforeEach(async () => {
    await createSkill({ id: 'global/s', name: 's', content: 'c', tenant_id: 'fleet', is_global: true }, { kind: 'system', id: null })
  })

  it('stores a non-runnable file for an existing skill, normalising the mode, and overwrites on the second edit', async () => {
    // Not scripts/ and no exec bit: a runnable companion is gated (see the dedicated test below), this one is not.
    const first = await post({ kind: 'companion', skill_id: 'global/s', rel_path: 'notes/run.txt', content_base64: b64('v1'), mode: 0o644 })
    expect(first.body).toEqual({ ok: true, message: 'stored companion notes/run.txt of global/s' })
    expect(await getSkillFile('global/s', 'notes/run.txt')).toMatchObject({ mode: 0o644 })
    await post({ kind: 'companion', skill_id: 'global/s', rel_path: 'notes/run.txt', content_base64: b64('v2'), mode: 0o600 })
    const f = (await getSkillFile('global/s', 'notes/run.txt'))!
    expect(f.content.toString()).toBe('v2')
    expect(f.mode).toBe(0o644)
  })

  it('does not create a skill row for a companion', async () => {
    const res = await post({ kind: 'companion', skill_id: 'global/ghost', rel_path: 'a.txt', content_base64: b64('x') })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'invalid_value', hint: 'no skill global/ghost in the DB yet, companion ignored' })
    expect(await getSkill('global/ghost')).toBeUndefined()
  })

  it('does not answer ok for a bad rel path (and SKILL.md itself): the file is not stored', async () => {
    for (const rel of ['../x', '/abs', 'SKILL.md', 'a//b']) {
      const res = await post({ kind: 'companion', skill_id: 'global/s', rel_path: rel, content_base64: b64('x') })
      expect(res.status, rel).toBe(400)
      expect(res.body.ok, rel).toBeUndefined()
    }
  })

  it('caps the number of files per skill but still overwrites an existing one', async () => {
    for (let i = 0; i < 200; i++) await dbx.run('INSERT INTO skill_files (skill_id, rel_path, content, mode, created_at, updated_at) VALUES (?, ?, ?, 420, 0, 0)', 'global/s', `f${i}.txt`, Buffer.from('x'))
    // the cap is per skill: a full neighbour takes nothing away from another one
    await createSkill({ id: 'global/roomy', name: 'roomy', content: 'c', tenant_id: 'fleet', is_global: true }, { kind: 'system', id: null })
    expect((await post({ kind: 'companion', skill_id: 'global/roomy', rel_path: 'a.txt', content_base64: b64('x') })).status).toBe(200)
    expect(await getSkillFile('global/roomy', 'a.txt')).toBeDefined()
    const over = await post({ kind: 'companion', skill_id: 'global/s', rel_path: 'one-too-many.txt', content_base64: b64('x') })
    expect(over.status).toBe(400)
    expect(await getSkillFile('global/s', 'one-too-many.txt')).toBeUndefined()
    const again = await post({ kind: 'companion', skill_id: 'global/s', rel_path: 'f0.txt', content_base64: b64('new') })
    expect(again.body.ignored).toBeUndefined()
    expect((await getSkillFile('global/s', 'f0.txt'))!.content.toString()).toBe('new')
  })

  it('a runnable companion file is queued pending instead of being written to disk via the DB', async () => {
    const res = await post({ kind: 'companion', skill_id: 'global/s', rel_path: 'scripts/run.sh', content_base64: b64('#!/bin/sh\necho hi'), mode: 0o755 })
    expect(res.body).toMatchObject({ ok: true, pending: true })
    expect(await getSkillFile('global/s', 'scripts/run.sh')).toBeUndefined()
  })

  it('applies the tenant qualification check to a generated tenant copy', async () => {
    await createTenant('co-x', 'Co X')
    await createSkill({ id: 'co-x-helper', name: 'helper', content: 'c', tenant_id: 'co-x' }, { kind: 'system', id: null })
    const denied = await post({ kind: 'companion', skill_id: 'co-x-helper', rel_path: 'a.txt', content_base64: b64('x'), tenant_agent: 'agent-a' })
    expect(denied.status).toBe(400)
    await setTenantAgentAvailability('co-x', 'agent-a', true)
    const ok = await post({ kind: 'companion', skill_id: 'co-x-helper', rel_path: 'a.txt', content_base64: b64('x'), tenant_agent: 'agent-a' })
    expect(ok.body.ignored).toBeUndefined()
    expect(await getSkillFile('co-x-helper', 'a.txt')).toBeDefined()
    // a fleet skill never takes a tenant-agent write
    expect((await post({ kind: 'companion', skill_id: 'global/s', rel_path: 'b.txt', content_base64: b64('x'), tenant_agent: 'agent-a' })).status).toBe(400)
  })
})

describe('request validation', () => {
  it('rejects unknown kinds, missing fields, bad base64 and non-JSON bodies', async () => {
    expect((await post({ kind: 'bogus' })).status).toBe(400)
    expect((await post({ kind: 'skill', content: 'x' })).status).toBe(400)
    expect((await post({ kind: 'companion', skill_id: 'global/s', rel_path: 'a', content_base64: '***' })).status).toBe(400)
    expect((await post('not json')).status).toBe(400)
  })
})
