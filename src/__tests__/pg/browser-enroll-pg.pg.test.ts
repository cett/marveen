// POST /api/auth/enroll-browser on PostgreSQL, as the APP role under forced row-level security, through the real request opener.
// The route is public: a request without a credential runs as the `public` context (runAsRequest, role public), and its one
// write is the api_tokens insert of the minted admin token. The public context may not write a token (the policy refuses it),
// so the one write runs in the named system job `browser-enroll` (db/api-tokens.ts enrollBrowserApiToken), entered only AFTER the
// single-use code was consumed. Its scope is fixed in code (tenant default, role admin, no expiry); the tenants policy is NOT widened
// for the public context (the tenants check runs inside the job). Before this change the enrolment answered 500 on PostgreSQL.
// Neutral fixtures.
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { insertApiToken } from '../../db.js'
import { dbx } from '../../db/facade.js'
import { tryHandleBrowserEnroll } from '../../web/routes/browser-enroll.js'
import { _resetEnrollCodesForTest, issueEnrollCode } from '../../web/browser-enroll-codes.js'
import type { RouteContext } from '../../web/routes/types.js'

const made: PgTestDb[] = []
afterEach(async () => { await closePgBackend() })
afterAll(async () => { for (const d of made) await d.close() })
beforeEach(() => { _resetEnrollCodesForTest() })

interface Out { status: number; body: any }

function makeCtx(body: object): { ctx: RouteContext; out: Out } {
  const req = new EventEmitter() as any
  req.method = 'POST'
  req.headers = {}
  const buf = Buffer.from(JSON.stringify(body))
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out: Out = { status: 200, body: null }
  const res = {
    setHeader() {},
    writeHead(s: number) { out.status = s },
    end(b?: any) { try { out.body = JSON.parse(b?.toString() || 'null') } catch { out.body = b } },
  } as any
  const path = '/api/auth/enroll-browser'
  const url = new URL(`http://localhost:3420${path}`)
  return { ctx: { req, res, path, method: 'POST', url, role: undefined, tenantId: null, auth: undefined } as unknown as RouteContext, out }
}

/** A public request: no credential, so the request opener runs it as the public context. */
async function publicEnroll(body: object): Promise<Out> {
  const { ctx, out } = makeCtx(body)
  await runAsRequest({ authenticated: false, role: undefined, tenantId: null }, () => tryHandleBrowserEnroll(ctx))
  return out
}

async function bootedDb(): Promise<PgTestDb> {
  const db = await createPgTestDb()
  made.push(db)
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default', 'Default', 1) ON CONFLICT DO NOTHING")
  await bootPgBackend({ url: db.appUrl })
  return db
}

describe('browser enrollment on PostgreSQL: the one insert runs in the named job `browser-enroll`', () => {
  it('a valid code from a public request mints an admin token of the default tenant: 201, the row is as fixed in code, the code is consumed once', async () => {
    const db = await bootedDb()
    const { code } = issueEnrollCode()
    const r = await publicEnroll({ code })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(typeof r.body.token).toBe('string')
    const rows = (await db.pool.query('SELECT token_hash, role, tenant_id, expires_at, agent_id, revoked_at, name FROM api_tokens WHERE id = $1', [r.body.id])).rows
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ role: 'admin', tenant_id: 'default', expires_at: null, agent_id: null, revoked_at: null, name: r.body.name })
    expect(rows[0].token_hash).toBe(createHash('sha256').update(r.body.token).digest('hex'))
    // second use of the same code: refused, no second row
    const before = Number((await db.pool.query("SELECT COUNT(*) AS n FROM api_tokens WHERE role = 'admin'")).rows[0].n)
    const again = await publicEnroll({ code })
    expect(again.status).toBe(401)
    expect(Number((await db.pool.query("SELECT COUNT(*) AS n FROM api_tokens WHERE role = 'admin'")).rows[0].n)).toBe(before)
  })

  it('nothing of the scope comes from the request: a body that names another tenant, role or name is ignored', async () => {
    const db = await bootedDb()
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-t1', 'Tenant 1', 1) ON CONFLICT DO NOTHING")
    const { code } = issueEnrollCode()
    const r = await publicEnroll({ code, tenant_id: 'tenant-t1', role: 'read_only', name: 'chosen-by-caller' })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const row = (await db.pool.query('SELECT role, tenant_id, name FROM api_tokens WHERE id = $1', [r.body.id])).rows[0]
    expect(row).toMatchObject({ role: 'admin', tenant_id: 'default' })
    expect(row.name).not.toBe('chosen-by-caller')
  })

  it('a wrong code from a public request: 401 and no api_tokens row at all', async () => {
    const db = await bootedDb()
    const before = Number((await db.pool.query('SELECT COUNT(*) AS n FROM api_tokens')).rows[0].n)
    const r = await publicEnroll({ code: 'not-a-code' })
    expect(r.status).toBe(401)
    expect(Number((await db.pool.query('SELECT COUNT(*) AS n FROM api_tokens')).rows[0].n)).toBe(before)
  })

  it('the tenants policy is NOT widened: the public context still cannot see the default tenant row, so the bare writer refuses it (the job reads it on its own handle)', async () => {
    const db = await bootedDb()
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default', 'Default', 1) ON CONFLICT DO NOTHING")
    // the row exists (the admin pool sees it); the public context does not (tenants: own tenant or privileged only)
    expect(await db.pool.query("SELECT id FROM tenants WHERE id = 'default'").then((r) => r.rows.length)).toBe(1)
    const seen = await runAs.public('http-public', () => dbx.get('SELECT id FROM tenants WHERE id = ?', 'default'))
    expect(seen).toBeUndefined()
    const err = await runAs.public('http-public', () => insertApiToken({ tokenHash: 'a'.repeat(64), name: 'probe', role: 'admin', tenantId: 'default', createdAt: 1, expiresAt: null })).then(() => null, (e: any) => e)
    expect(err?.name).toBe('InvalidTokenTenantError')
    expect(err?.reason).toBe('unknown')
  })

  it('the api_tokens policy still refuses a bare public insert (SQLSTATE 42501): only the named job carries the enrolment', async () => {
    const db = await bootedDb()
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default', 'Default', 1) ON CONFLICT DO NOTHING")
    const err = await runAs.public('http-public', () => dbx.run(
      "INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, expires_at, agent_id) VALUES (?, 'probe', 'admin', 'default', 1, NULL, NULL)",
      'b'.repeat(64),
    )).then(() => null, (e: any) => e)
    expect(err?.code).toBe('42501')
  })
})
