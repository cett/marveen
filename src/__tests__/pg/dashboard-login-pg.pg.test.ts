// The dashboard's two credentials on PostgreSQL, as the APP role under forced row-level security (E0, measured today):
//   (a) password login: POST /api/auth/login from a request without a credential (the public context), through the real
//       request opener. The login lookup is the privileged function app.auth_login_user, and the session row is written by
//       app.auth_session_create, so the policy should not hide the user from the login.
//   (b) an existing browser token: the bearer is resolved by the auth gate, which runs as the system context (http-gate), and
//       the request then runs as the token's own tenant. The tenant row is visible to that context, so the token should work.
// Neutral fixtures (a dashboard user "user-a", tenant "default" as on a fresh install). Pins today's outcome.
import { EventEmitter } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { createDashboardUser } from '../../db/sessions.js'
import { hashPassword } from '../../web/password-hash.js'
import { insertApiToken } from '../../db.js'
import { resolveApiToken } from '../../web/auth-gate.js'
import { tryHandleAuth } from '../../web/routes/auth.js'
import type { RouteContext } from '../../web/routes/types.js'

const made: PgTestDb[] = []
afterEach(async () => { await closePgBackend() })
afterAll(async () => { for (const d of made) await d.close() })

interface Out { status: number; body: any; headers: Record<string, string> }

function makeCtx(method: string, path: string, body: object): { ctx: RouteContext; out: Out } {
  const req = new EventEmitter() as any
  req.method = method
  req.headers = {}
  req.socket = { remoteAddress: '127.0.0.1' }
  const buf = Buffer.from(JSON.stringify(body))
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out: Out = { status: 200, body: null, headers: {} }
  const res = {
    setHeader(k: string, v: string) { out.headers[k] = v },
    writeHead(s: number, h?: Record<string, string>) { out.status = s; Object.assign(out.headers, h ?? {}) },
    end(b?: any) { try { out.body = JSON.parse(b?.toString() || 'null') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  return { ctx: { req, res, path, method, url, role: undefined, tenantId: null, auth: undefined } as unknown as RouteContext, out }
}

describe('dashboard credentials on PostgreSQL (E0: measured today)', () => {
  it('(a) password login from a public request: 200 and a session cookie for the fixture user', async () => {
    const db = await createPgTestDb()
    made.push(db)
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default', 'Default', 1) ON CONFLICT DO NOTHING")
    const password = `pw-${randomBytes(6).toString('hex')}-long`
    const hash = await hashPassword(password)
    await bootPgBackend({ url: db.appUrl })
    await runAs.system('e0-fixture-user', () => createDashboardUser('user-a', hash))
    const { ctx, out } = makeCtx('POST', '/api/auth/login', { username: 'user-a', password })
    await runAsRequest({ authenticated: false, role: undefined, tenantId: null }, () => tryHandleAuth(ctx))
    expect(out.status).toBe(200)
    expect(String(out.headers['Set-Cookie'] ?? '')).toMatch(/mv_session=/)
  })

  it('(b) an existing browser token (role admin, default tenant) resolves through the gate on PostgreSQL', async () => {
    const db = await createPgTestDb()
    made.push(db)
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default', 'Default', 1) ON CONFLICT DO NOTHING")
    await bootPgBackend({ url: db.appUrl })
    const raw = randomBytes(32).toString('hex')
    const tokenHash = createHash('sha256').update(raw).digest('hex')
    await runAs.system('e0-fixture-token', () => insertApiToken({ tokenHash, name: 'browser e0 probe', role: 'admin', tenantId: 'default', createdAt: 1, expiresAt: null }))
    const resolved = await runAs.system('http-gate', () => resolveApiToken(raw))
    expect(resolved).toMatchObject({ found: true, role: 'admin', tenantId: 'default' })
  })
})
