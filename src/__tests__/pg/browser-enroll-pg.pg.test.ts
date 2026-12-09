// POST /api/auth/enroll-browser on PostgreSQL, as the APP role under forced row-level security, through the real request opener.
// The route is public: a request without a credential runs as the `public` context (runAsRequest, role public), and its one
// write is the api_tokens insert of the minted admin token. The public context may not write a token (the policy refuses it),
// so on PostgreSQL the enrollment answers 500 "failed to create token" today. This file pins that measured fact (E0): the cell
// flips in E1, when the one write goes through the named job `browser-enroll` after the code is consumed. Neutral fixtures.
import { EventEmitter } from 'node:events'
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
  await bootPgBackend({ url: db.appUrl })
  return db
}

describe('browser enrollment on PostgreSQL (E0: measured today)', () => {
  it('a valid code from a public request does not mint a token: 500, and no admin token row is written', async () => {
    const db = await bootedDb()
    const before = Number((await db.pool.query("SELECT COUNT(*) AS n FROM api_tokens WHERE role = 'admin'")).rows[0].n)
    const { code } = issueEnrollCode()
    const r = await publicEnroll({ code })
    expect(r.status).toBe(500)
    expect(r.body).toMatchObject({ error: 'internal_error', hint: 'failed to create token' })
    const after = Number((await db.pool.query("SELECT COUNT(*) AS n FROM api_tokens WHERE role = 'admin'")).rows[0].n)
    expect(after).toBe(before)
  })

  it('the 500 comes from the tenant check that runs first: the public context cannot see the default tenant row', async () => {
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

  it('the api_tokens policy refuses the same public insert on its own (SQLSTATE 42501), once the tenant check is passed', async () => {
    const db = await bootedDb()
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default', 'Default', 1) ON CONFLICT DO NOTHING")
    const err = await runAs.public('http-public', () => dbx.run(
      "INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, expires_at, agent_id) VALUES (?, 'probe', 'admin', 'default', 1, NULL, NULL)",
      'b'.repeat(64),
    )).then(() => null, (e: any) => e)
    expect(err?.code).toBe('42501')
  })

  it('a wrong code from a public request is still refused before any write: 401', async () => {
    await bootedDb()
    const r = await publicEnroll({ code: 'not-a-code' })
    expect(r.status).toBe(401)
    expect(r.body).toMatchObject({ error: 'unauthorized' })
  })
})
