// The admin users writers (POST, PATCH, DELETE /api/admin/users) against real PostgreSQL with forced row-level security, the backend
// booted as the APP role (`npm run test:pg`). The main-agent bearer is role `admin` in the tenant `default`, so its request context
// is a TENANT one: it sees only its own tenant's users, and a global admin row is invisible to it. The answers below were measured
// on the isolated server before they were pinned (g2a): every one is a clear 4xx or the right 2xx, none is a 500 or a silent write.
// The cells run the REAL route handler behind `dispatchBehindAdminScopeGuard` and read the result through the admin pool, the oracle.
// Fixtures are neutral. The switch APPROVAL_HUMAN_ONLY_ENFORCE is off here (its default); with it on, the route refuses a bearer
// before the database (pinned in session-only-user-routes.test.ts).
import { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { runAs } from '../../db/context.js'
import { loadSystemConfigCacheAsync } from '../../db/config-cache.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { answerRlsRefusal } from '../../web/rls-refusal-response.js'
import { dispatchBehindAdminScopeGuard } from '../../web/admin-scope-guard.js'
import type { RouteContext } from '../../web/routes/types.js'
import { tryHandleAdminB2b } from '../../web/routes/admin-b2b.js'
import { normalizePath } from '../../web/routes/versioning.js'

let db: PgTestDb
beforeAll(async () => { db = await createPgTestDb(); setBackend(db.appDbx(), 'pg') })
afterAll(async () => { setBackend(null); await db.close() })

interface Who { role: string; tenantId: string | null; kind: 'token' | 'session'; user?: string }
const MAIN_BEARER: Who = { role: 'admin', tenantId: 'default', kind: 'token' }
const GLOBAL_ADMIN_SESSION: Who = { role: 'admin', tenantId: null, kind: 'session', user: 'user-admin' }

async function call(method: string, reqPath: string, who: Who, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {} as Record<string, string> })
  const out = { status: 200, body: {} as Record<string, unknown> }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = { raw: String(b) } } },
    setHeader() {}, headersSent: false,
  } as never
  const url = new URL(`http://localhost:3420${reqPath}`)
  const { path } = normalizePath(url.pathname)
  const ctx = {
    req, res, path, method, url, role: who.role, tenantId: who.tenantId ?? undefined,
    auth: who.kind === 'token' ? { kind: 'token', tokenName: 'probe' } : { kind: 'session', user: who.user ?? 'user-admin' },
  } as unknown as RouteContext
  const dispatch = (): Promise<boolean> => tryHandleAdminB2b(ctx)
  try {
    await runAsRequest({ authenticated: true, role: who.role, tenantId: who.tenantId }, () => dispatchBehindAdminScopeGuard(ctx, dispatch))
  } catch (err) {
    // The catch of the request handler: a database refusal is 403, anything else the generic 500.
    if (!answerRlsRefusal(err, res, method, path)) { out.status = 500; out.body = { error: 'internal_error' } }
  }
  return out
}

const usersSnapshot = async (): Promise<string> => JSON.stringify((await db.pool.query('SELECT username, role, tenant_id FROM dashboard_users ORDER BY username')).rows)
const userId = async (username: string): Promise<number> => Number((await db.pool.query('SELECT id FROM dashboard_users WHERE username = $1', [username])).rows[0].id)

beforeEach(async () => {
  await db.pool.query('DELETE FROM config_change_log')
  await db.pool.query('DELETE FROM dashboard_users')
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default', 'Default', 1), ('tenant-t1', 'Tenant 1', 1) ON CONFLICT DO NOTHING")
  // a global admin, a tenant-t1 user, a default-tenant user
  await db.pool.query(`INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, role, tenant_id) VALUES
    ('user-admin', 'x', 1, 1, 'admin', NULL),
    ('user-t1', 'x', 1, 1, 'agent', 'tenant-t1'),
    ('user-default', 'x', 1, 1, 'agent', 'default')`)
  await runAs.system('boot-sequence', () => loadSystemConfigCacheAsync())
})

const NEW_AGENT = (tenantId: string | null) => ({ username: 'probe-new', password: 'twelve-chars-pw', role: 'agent', tenant_id: tenantId })

describe('the main-agent bearer (tenant default) on the users writers', () => {
  // g2a2 (requested by the coordinator): what the bearer gets for POST role=admin with tenant_id=default. Measured, then pinned.
  it('POST role admin into the default tenant (g2a2): the answer is recorded as it is', async () => {
    const before = await usersSnapshot()
    const r = await call('POST', '/api/admin/users', MAIN_BEARER, { username: 'probe-adm2', password: 'twelve-chars-pw', role: 'admin', tenant_id: 'default' })
    // known, session-only guard enforce switched OFF (APPROVAL_HUMAN_ONLY_ENFORCE): today the route's own rule refuses it, because an
    // admin role needs a global account (tenant null). Nothing is created. If this cell turns 201, an agent token could create a
    // dashboard admin while the switch is off: that is an escalation path to report to the owner, not a test to update.
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', field: 'tenant_id', hint: 'Action requires a global admin account' })
    expect(await usersSnapshot()).toBe(before)
  })

  it('POST into another tenant: 404 tenant_not_found (the tenant row is hidden from its context; the hint says not found or disabled), nothing written', async () => {
    const before = await usersSnapshot()
    const r = await call('POST', '/api/admin/users', MAIN_BEARER, NEW_AGENT('tenant-t1'))
    expect(r.status).toBe(404)
    expect(r.body).toEqual({ error: 'not_found', field: 'tenant_id', hint: 'Tenant not found or disabled' })
    expect(await usersSnapshot()).toBe(before)
  })

  it('POST a global admin (tenant null): 403, the database refused the row (42501 answered as 403), nothing written', async () => {
    const before = await usersSnapshot()
    const r = await call('POST', '/api/admin/users', MAIN_BEARER, { username: 'probe-adm', password: 'twelve-chars-pw', role: 'admin', tenant_id: null })
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: "The database refused this operation for the caller's scope." })
    expect(await usersSnapshot()).toBe(before)
  })

  it('POST into its own tenant: 201, one agent row in default (measured: the bearer may manage its own tenant while the switch is off)', async () => {
    const r = await call('POST', '/api/admin/users', MAIN_BEARER, NEW_AGENT('default'))
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ username: 'probe-new', role: 'agent', tenant_id: 'default' })
    expect(JSON.stringify(r.body)).not.toMatch(/password|hash/)
    const row = (await db.pool.query("SELECT tenant_id FROM dashboard_users WHERE username = 'probe-new'")).rows
    expect(row).toEqual([{ tenant_id: 'default' }])
  })

  it.each([
    ['PATCH', 'a tenant-t1 user', 'user-t1', { disabled: true }],
    ['PATCH', 'the global admin', 'user-admin', { disabled: true }],
    ['DELETE', 'a tenant-t1 user', 'user-t1', undefined],
    ['DELETE', 'the global admin', 'user-admin', undefined],
  ])('%s of %s: 404 user_not_found (the row is invisible from its context), nothing changes', async (method, _label, username, body) => {
    const before = await usersSnapshot()
    const r = await call(method, `/api/admin/users/${await userId(username)}`, MAIN_BEARER, body)
    expect(r.status).toBe(404)
    expect(r.body).toEqual({ error: 'not_found', field: 'userId', hint: 'User not found' })
    expect(await usersSnapshot()).toBe(before)
  })

  it('PATCH a user of its own tenant: 200, the flag is written', async () => {
    const r = await call('PATCH', `/api/admin/users/${await userId('user-default')}`, MAIN_BEARER, { display_name: 'Probe Name' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ username: 'user-default', display_name: 'Probe Name', tenant_id: 'default' })
  })

  it('DELETE a user of its own tenant: 200, the row is gone', async () => {
    const r = await call('DELETE', `/api/admin/users/${await userId('user-default')}`, MAIN_BEARER)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true })
    const left = (await db.pool.query("SELECT count(*) AS n FROM dashboard_users WHERE username = 'user-default'")).rows[0]
    expect(Number(left.n)).toBe(0)
  })
})

describe('the global admin SESSION on the same writers', () => {
  it('PATCH a tenant-t1 user: 200, the disabled flag is written', async () => {
    const r = await call('PATCH', `/api/admin/users/${await userId('user-t1')}`, GLOBAL_ADMIN_SESSION, { disabled: true })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ username: 'user-t1', disabled: true })
  })

  it('DELETE its own account: 403 (self protection), nothing changes', async () => {
    const before = await usersSnapshot()
    const r = await call('DELETE', `/api/admin/users/${await userId('user-admin')}`, GLOBAL_ADMIN_SESSION)
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: 'Cannot delete your own account' })
    expect(await usersSnapshot()).toBe(before)
  })

  it('the last active admin: a second global admin is disabled, then deleted: 403 last administrator, the row stays', async () => {
    await db.pool.query("INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, role, tenant_id) VALUES ('user-admin2', 'x', 1, 1, 'admin', NULL)")
    const off = await call('PATCH', `/api/admin/users/${await userId('user-admin2')}`, GLOBAL_ADMIN_SESSION, { disabled: true })
    expect(off.status).toBe(200)
    // the disabled admin is no longer in the active count; the fast path counts the active admins, so one left refuses the delete
    const r = await call('DELETE', `/api/admin/users/${await userId('user-admin2')}`, GLOBAL_ADMIN_SESSION)
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: 'Cannot remove the last administrator' })
    const left = (await db.pool.query("SELECT count(*) AS n FROM dashboard_users WHERE username = 'user-admin2'")).rows[0]
    expect(Number(left.n)).toBe(1)
  })
})
