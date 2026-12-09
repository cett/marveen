// The token routes (POST /api/admin/tokens, rotate, revoke) and the wall between tenants, through the REAL route handler inside the
// request opener the web server uses, against real PostgreSQL with forced row-level security (the backend booted as the APP role).
// A tenant admin writes the tokens of its OWN tenant and nothing else: it cannot mint a token for another tenant and it cannot
// rotate or revoke another tenant's token, whatever role the token has.
//
// Why a route cell on top of the SQL cells of control-plane-writers.pg.test.ts: the route reads tenant_id from the request body
// and has no tenant check of its own; today the wall is made by the database (the tenant row of another tenant is not visible, a
// token row of another tenant is not visible or not writable). A later change gives the admin-token writes a named privileged
// job, and a job that is simply privileged would lift that wall. These cells stay green in every order of the E1 commits: they
// assert only that the answer is a refusal (never 201 or 200) and that the database is unchanged, and they pin the answers as
// measured. A global admin session (no tenant, the privileged request context) is the positive control. Neutral fixtures.
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { answerRlsRefusal } from '../../web/rls-refusal-response.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { tryHandleAdminTokens } from '../../web/routes/tokens.js'
import type { RouteContext } from '../../web/routes/types.js'

let db: PgTestDb
beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})
afterAll(async () => { setBackend(null); await db.close() })

interface Who { role: string; tenantId: string | null; kind: 'token' | 'session' }
const TENANT_1_ADMIN: Who = { role: 'admin', tenantId: 'tenant-t1', kind: 'token' }
const GLOBAL_ADMIN_SESSION: Who = { role: 'admin', tenantId: null, kind: 'session' }

async function call(method: string, path: string, who: Who, body?: unknown): Promise<{ status: number; body: any }> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {} })
  const out = { status: 200, body: {} as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = { raw: String(b) } } },
    setHeader() {}, headersSent: false,
  } as never
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = {
    req, res, path: url.pathname, method, url, role: who.role, tenantId: who.tenantId ?? undefined,
    auth: who.kind === 'token' ? { kind: 'token', tokenName: 'probe' } : { kind: 'session', user: 'user-admin' },
  } as unknown as RouteContext
  try {
    await runAsRequest({ authenticated: true, role: who.role, tenantId: who.tenantId }, () => tryHandleAdminTokens(ctx))
  } catch (err) {
    // The catch of the request handler: a database refusal is 403, anything else the generic 500.
    if (!answerRlsRefusal(err, res, method, url.pathname)) { out.status = 500; out.body = { error: 'internal_error' } }
  }
  return out
}

const nameOf = (p: string) => `${p}-${randomBytes(3).toString('hex')}`
const countByName = async (name: string): Promise<number> =>
  Number((await db.pool.query('SELECT COUNT(*) AS n FROM api_tokens WHERE name = $1', [name])).rows[0].n)

let t2Admin: { id: number; name: string }
let t2ReadOnly: { id: number; name: string }

async function seedTenant2Token(role: string, prefix: string): Promise<{ id: number; name: string }> {
  const name = nameOf(prefix)
  const r = await db.pool.query('INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES ($1, $2, $3, $4, 1) RETURNING id',
    [randomBytes(32).toString('hex'), name, role, 'tenant-t2'])
  return { id: r.rows[0].id as number, name }
}

beforeEach(async () => {
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-t1', 'Tenant 1', 1), ('tenant-t2', 'Tenant 2', 1) ON CONFLICT DO NOTHING")
  t2Admin = await seedTenant2Token('admin', 'probe-t2-admin')
  t2ReadOnly = await seedTenant2Token('read_only', 'probe-t2-ro')
})

describe('a tenant admin minting a token for ANOTHER tenant through POST /api/admin/tokens: refused, no row', () => {
  it.each(['read_only', 'admin'])('role %s for tenant-t2 from a tenant-t1 admin bearer: not 201, nothing written', async (role) => {
    const name = nameOf('probe-cross')
    const r = await call('POST', '/api/admin/tokens', TENANT_1_ADMIN, { name, role, tenant_id: 'tenant-t2' })
    expect(r.status, JSON.stringify(r.body)).not.toBe(201)
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(r.body.token).toBeUndefined()
    expect(await countByName(name)).toBe(0)
  })

  it('the answer: the route refuses a body tenant_id that is not the tenant of the calling context (403 forbidden), before any db call', async () => {
    const r = await call('POST', '/api/admin/tokens', TENANT_1_ADMIN, { name: nameOf('probe-cross'), role: 'read_only', tenant_id: 'tenant-t2' })
    expect(r.status).toBe(403)
    expect(r.body).toMatchObject({ error: 'forbidden', field: 'tenant_id' })
  })

  it('a fleet_agent token (stored under the tenant default whatever the body says) is refused for a tenant-t1 admin too: 403, no row', async () => {
    const name = nameOf('probe-fleet')
    const r = await call('POST', '/api/admin/tokens', TENANT_1_ADMIN, { name, role: 'fleet_agent', agent_id: MAIN_AGENT_ID })
    expect(r.status, JSON.stringify(r.body)).toBe(403)
    expect(await countByName(name)).toBe(0)
  })
})

describe('a tenant admin rotating or revoking a token of ANOTHER tenant: not found, the token is untouched', () => {
  it.each(['admin', 'read_only'] as const)('rotate a tenant-t2 %s token from a tenant-t1 admin bearer: 404, still active, no replacement', async (kind) => {
    const target = kind === 'admin' ? t2Admin : t2ReadOnly
    const r = await call('POST', `/api/admin/tokens/${target.id}/rotate`, TENANT_1_ADMIN, {})
    expect(r.status, JSON.stringify(r.body)).toBe(404)
    expect(r.body.token).toBeUndefined()
    expect(Number((await db.pool.query('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND revoked_at IS NULL', [target.id])).rows[0].n)).toBe(1)
    expect(Number((await db.pool.query('SELECT COUNT(*) AS n FROM api_tokens WHERE rotated_from = $1', [target.id])).rows[0].n)).toBe(0)
  })

  it.each(['admin', 'read_only'] as const)('revoke a tenant-t2 %s token from a tenant-t1 admin bearer: 404, still active', async (kind) => {
    const target = kind === 'admin' ? t2Admin : t2ReadOnly
    const r = await call('DELETE', `/api/admin/tokens/${target.id}/revoke`, TENANT_1_ADMIN)
    expect(r.status, JSON.stringify(r.body)).toBe(404)
    expect(Number((await db.pool.query('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND revoked_at IS NULL', [target.id])).rows[0].n)).toBe(1)
  })

  it('the list of a tenant-t1 admin shows no tenant-t2 token', async () => {
    const r = await call('GET', '/api/admin/tokens', TENANT_1_ADMIN)
    expect(r.status).toBe(200)
    const ids = (r.body as Array<{ id: number }>).map(t => t.id)
    expect(ids).not.toContain(t2Admin.id)
    expect(ids).not.toContain(t2ReadOnly.id)
  })
})

describe('positive controls: what must keep working', () => {
  it('a tenant-t1 admin bearer mints a read_only token for its OWN tenant: 201 and the row is tenant-t1', async () => {
    const name = nameOf('probe-own')
    const r = await call('POST', '/api/admin/tokens', TENANT_1_ADMIN, { name, role: 'read_only', tenant_id: 'tenant-t1' })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect((await db.pool.query('SELECT tenant_id, role FROM api_tokens WHERE name = $1', [name])).rows).toEqual([{ tenant_id: 'tenant-t1', role: 'read_only' }])
  })

  it('a tenant-t1 admin bearer rotates and revokes its OWN read_only token', async () => {
    const own = await db.pool.query('INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES ($1, $2, $3, $4, 1) RETURNING id',
      [randomBytes(32).toString('hex'), nameOf('probe-own-ro'), 'read_only', 'tenant-t1'])
    const id = own.rows[0].id as number
    const rotated = await call('POST', `/api/admin/tokens/${id}/rotate`, TENANT_1_ADMIN, {})
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200)
    const revoked = await call('DELETE', `/api/admin/tokens/${rotated.body.id}/revoke`, TENANT_1_ADMIN)
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200)
  })

  it('a global admin session (no tenant, the privileged request context) mints a read_only token for tenant-t2: 201', async () => {
    const name = nameOf('probe-global')
    const r = await call('POST', '/api/admin/tokens', GLOBAL_ADMIN_SESSION, { name, role: 'read_only', tenant_id: 'tenant-t2' })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect((await db.pool.query('SELECT tenant_id FROM api_tokens WHERE name = $1', [name])).rows).toEqual([{ tenant_id: 'tenant-t2' }])
  })
})
