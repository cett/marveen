// Kanban: the phase and the percent of a card (S4b). POST /api/kanban and PUT /api/kanban/:id take them. A value outside
// the allowed set is a 400 before anything is written (no rounding, no clamping: 12.5, "50", 101 and -1 are refused). An
// absent field stays as it is on PUT; an explicit null clears it. A foreign-tenant card answers 404.
// Real in-memory database (SQLite, the default test backend), the real routes, the top-level catch of web.ts emulated.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import type http from 'node:http'
import { createKanbanCard, createTenant } from '../db.js'
import { dbx } from '../db/facade.js'
import { useTestDb } from './helpers/with-test-db.js'
import { resolveAuth } from '../web/auth-gate.js'
import { checkPermission, resolveRole, resolveTenantId } from '../web/authz.js'
import { tryHandleKanban } from '../web/routes/kanban.js'
import { normalizePath } from '../web/routes/versioning.js'
import { isInvalidJsonBodyError, json } from '../web/http-helpers.js'
import type { RouteContext } from '../web/routes/types.js'

vi.mock('../web/llm-breakdown.js', () => ({ generateBreakdown: vi.fn() }))

interface Reply { status: number; body: any }
interface CtxOpts { role?: string; tenantId?: string | null; auth?: unknown }

async function call(method: string, rawPath: string, raw: string | undefined, o: CtxOpts = {}): Promise<Reply> {
  const authReq = { headers: { authorization: 'Bearer the-file-token' } } as unknown as http.IncomingMessage
  const auth = await resolveAuth(authReq, new URL('http://x/api/me'), '/api/me', 'GET', 'the-file-token', true)
  // a stream that holds its body until it is read (an emitter that fires on a timer loses the body on PostgreSQL)
  const req = Readable.from(raw ? [Buffer.from(raw)] : []) as unknown as http.IncomingMessage
  req.method = method
  req.headers = {}
  const out: Reply = { status: 200, body: {} }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) {
      if (!b) return
      try { out.body = JSON.parse(Buffer.isBuffer(b) ? b.toString('utf-8') : b) } catch { /* not JSON */ }
    },
  } as unknown as http.ServerResponse
  const url = new URL(`http://localhost:3420${normalizePath(rawPath).path}`)
  const decision = checkPermission(auth, method, url.pathname)
  if (!decision.allowed) return { status: decision.status, body: { error: 'denied' } }
  const ctx = {
    req, res, path: url.pathname, method, url,
    role: o.role ?? resolveRole(auth), tenantId: o.tenantId !== undefined ? o.tenantId : resolveTenantId(auth),
    auth: o.auth,
  } as unknown as RouteContext
  try {
    await tryHandleKanban(ctx)
  } catch (err) {
    if (isInvalidJsonBodyError(err, req)) json(res, { error: 'parse_error', hint: 'Invalid JSON body' }, 400)
    else { json(res, { error: 'internal_error', hint: 'Szerver hiba' }, 500) }
  }
  return out
}

useTestDb()

beforeEach(async () => {
  await createTenant('tenant-x', 'Tenant X')
})

const ADMIN = { role: 'admin', tenantId: null, auth: { kind: 'session', user: 'user-a' } } as const
const TENANT = { role: 'agent', tenantId: 'tenant-x', auth: { kind: 'session', user: 'user-a' } } as const
const row = (id: string) => dbx.get<{ phase: string | null; progress: number | null; title: string }>('SELECT * FROM kanban_cards WHERE id = ?', id)
// COUNT(*) is a bigint on PostgreSQL (a string in the driver): the cast keeps the cells comparing numbers
const count = async (): Promise<number> => (await dbx.get<{ n: number }>('SELECT COUNT(*)::int AS n FROM kanban_cards'))!.n
const post = (body: unknown, o: CtxOpts = ADMIN) => call('POST', '/api/kanban', JSON.stringify(body), o)
const put = (id: string, body: unknown, o: CtxOpts = ADMIN) => call('PUT', `/api/kanban/${id}`, JSON.stringify(body), o)

async function seed(id: string, tenant = 'tenant-x', extra: { phase?: string | null; progress?: number | null } = {}): Promise<void> {
  await createKanbanCard({ id, title: `card ${id}`, tenant_id: tenant })
  await dbx.run('UPDATE kanban_cards SET phase = ?, progress = ? WHERE id = ?', extra.phase ?? null, extra.progress ?? null, id)
}

describe('POST /api/kanban: phase and progress', () => {
  it('stores every allowed phase and the whole percents 0, 50 and 100', async () => {
    for (const phase of ['plan', 'dev', 'gates', 'ci', 'review', 'qa', 'merge', 'measure']) {
      const r = await post({ title: `p ${phase}`, phase, progress: 50 })
      expect(r.status, phase).toBe(200)
      expect(await row(r.body.id)).toMatchObject({ phase, progress: 50 })
    }
    for (const progress of [0, 100]) {
      const r = await post({ title: `pct ${progress}`, progress })
      expect((await row(r.body.id))!.progress).toBe(progress)
    }
  })

  it('stores null when the fields are absent or null', async () => {
    const r = await post({ title: 'plain', phase: null, progress: null })
    expect(await row(r.body.id)).toMatchObject({ phase: null, progress: null })
  })

  it.each([
    ['an unknown phase', { phase: 'xyz' }],
    ['an empty phase', { phase: '' }],
    ['a phase in capitals', { phase: 'DEV' }],
    ['a number as phase', { phase: 3 }],
    ['a percent above 100', { progress: 101 }],
    ['a negative percent', { progress: -1 }],
    ['a fraction', { progress: 12.5 }],
    ['a percent as text', { progress: '50' }],
    ['a text that is not a number', { progress: 'abc' }],
  ])('refuses %s with 400 and writes nothing', async (_label, extra) => {
    const before = await count()
    const r = await post({ title: 'refused', ...extra })
    expect(r.status).toBe(400)
    expect(await count()).toBe(before)
  })
})

describe('PUT /api/kanban/:id: phase and progress', () => {
  it('leaves both fields as they are when the body does not name them', async () => {
    await seed('KEEP', 'tenant-x', { phase: 'review', progress: 75 })
    const r = await put('KEEP', { title: 'renamed' }, TENANT)
    expect(r.status).toBe(200)
    expect(await row('KEEP')).toMatchObject({ phase: 'review', progress: 75, title: 'renamed' })
  })

  it('a full-card PUT that sends the fields back keeps them', async () => {
    await seed('FULL', 'tenant-x', { phase: 'qa', progress: 40 })
    const r = await put('FULL', { title: 'card FULL', phase: 'qa', progress: 40 }, TENANT)
    expect(r.status).toBe(200)
    expect(await row('FULL')).toMatchObject({ phase: 'qa', progress: 40 })
  })

  it('an explicit null clears one field and keeps the other', async () => {
    await seed('CLR', 'tenant-x', { phase: 'dev', progress: 30 })
    await put('CLR', { progress: null }, TENANT)
    expect(await row('CLR')).toMatchObject({ phase: 'dev', progress: null })
    await put('CLR', { phase: null }, TENANT)
    expect(await row('CLR')).toMatchObject({ phase: null, progress: null })
  })

  it('a valid value is written, a refused one leaves the stored value untouched', async () => {
    await seed('GUARD', 'tenant-x', { phase: 'plan', progress: 10 })
    expect((await put('GUARD', { phase: 'ci', progress: 60 }, TENANT)).status).toBe(200)
    expect(await row('GUARD')).toMatchObject({ phase: 'ci', progress: 60 })
    expect((await put('GUARD', { phase: 'ci', progress: 101 }, TENANT)).status).toBe(400)
    expect(await row('GUARD')).toMatchObject({ phase: 'ci', progress: 60 })
  })

  it('a foreign-tenant card answers 404 and is not changed', async () => {
    await seed('FOREIGN', 'default', { phase: 'dev', progress: 20 })
    const r = await put('FOREIGN', { phase: 'merge', progress: 90 }, TENANT)
    expect(r.status).toBe(404)
    expect(await row('FOREIGN')).toMatchObject({ phase: 'dev', progress: 20 })
  })
})
