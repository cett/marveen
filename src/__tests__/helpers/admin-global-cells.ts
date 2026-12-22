// The rule: the admin role is accepted only for a global account (no tenant, or the 'default' tenant). The cells run on
// SQLite (admin-global-only.test.ts) and on PostgreSQL (pg/admin-global-only.pg.test.ts): the caller sets up the database
// behind `dbx` before each test, then these cells seed it in a system context and drive the gate over real HTTP, composed
// the way web.ts composes it (resolveAuth, the two tenant refusals, the RBAC gate, then the route).

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import http from 'node:http'
import { Readable } from 'node:stream'
import type { AddressInfo } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import {
  createDashboardUser, createTenant, dbx, insertApiToken, listApiTokenRows, getApiTokenRowById, revokeApiToken,
  rotateApiToken, replaceActiveApiToken, setTenantAgentAvailability,
} from '../../db.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import {
  resolveAuth, requiresAuth, answerInvalidTenantToken, answerScopedAdminRefusal, SESSION_COOKIE_NAME,
} from '../../web/auth-gate.js'
import { resolveRole, resolveTenantId, type RbacMode } from '../../web/authz.js'
import { runRbacGate } from '../../web/rbac-shadow-log.js'
import { createSession, _clearSessionCacheForTest } from '../../web/auth-sessions.js'
import { createDeviceKey, _clearDeviceKeyCacheForTest } from '../../web/auth-device-keys.js'
import { createAuthorChecker } from '../../web/schedule-author.js'
import { tryHandleAdminTokens } from '../../web/routes/tokens.js'
import type { RouteContext } from '../../web/routes/types.js'

const FILE_TOKEN = 'f'.repeat(64)
const HASH = '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5'
const NOW = 1_800_000_000
const HINT = 'The admin role is accepted only for a global account'

const sha = (raw: string) => createHash('sha256').update(raw).digest('hex')
const system = <T>(fn: () => Promise<T>): Promise<T> => runAs.system('test-seed', fn)

/** A stored token row written by raw SQL: the writers refuse an admin row of another tenant, an older database may hold one. */
async function storedToken(raw: string, role: string, tenantId: string, name = raw): Promise<number> {
  return system(async () => {
    await dbx.run('INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES (?, ?, ?, ?, ?)', sha(raw), name, role, tenantId, NOW)
    return (await dbx.get<{ id: number }>('SELECT id FROM api_tokens WHERE token_hash = ?', sha(raw)))!.id
  })
}

async function user(name: string, role: string, tenantId: string | null): Promise<{ id: number; username: string }> {
  return system(async () => {
    const u = await createDashboardUser(name, HASH)
    await dbx.run('UPDATE dashboard_users SET role = ?, tenant_id = ? WHERE id = ?', role, tenantId, u.id)
    return u
  })
}

async function sessionHeaders(name: string, role: string, tenantId: string | null): Promise<Record<string, string>> {
  const u = await user(name, role, tenantId)
  const token = await system(() => createSession({ userId: u.id, username: u.username }))
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` }
}

const bearer = (raw: string): Record<string, string> => ({ authorization: `Bearer ${raw}` })

export function adminGlobalCells(): void {
  let server: http.Server
  let port: number
  let mode: RbacMode
  let reached: Array<{ role: string; tenantId: string | null }>

  beforeEach(async () => {
    _clearSessionCacheForTest()
    _clearDeviceKeyCacheForTest()
    await system(async () => {
      await createTenant('tenant-x', 'Tenant X')
      await createTenant('tenant-y', 'Tenant Y')
    })
    mode = 'enforce'
    reached = []
    server = http.createServer((req, res) => {
      void runAs.system('http-gate', async () => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const method = req.method ?? 'GET'
        const auth = await resolveAuth(req, url, url.pathname, method, FILE_TOKEN, true)
        if (requiresAuth(url.pathname, method) && auth.kind === 'none') { res.writeHead(401); res.end('{}'); return }
        if (answerInvalidTenantToken(auth, url.pathname, method, res)) return
        if (answerScopedAdminRefusal(auth, url.pathname, method, res)) return
        if (requiresAuth(url.pathname, method) && !await runRbacGate(auth, method, url.pathname, res, mode)) return
        reached.push({ role: resolveRole(auth), tenantId: resolveTenantId(auth) })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"ok":true}')
      }).catch((err: unknown) => {
        res.writeHead(500)
        res.end(String(err))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const request = (method: string, path: string, headers: Record<string, string>) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        let body = ''
        res.on('data', (c) => { body += c })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      req.on('error', reject)
      req.end()
    })

  describe('the gate: an admin of a non-default tenant is refused', () => {
    const refused: Array<[string, () => Promise<Record<string, string>>]> = [
      ['admin token', async () => { await storedToken('tok-x', 'admin', 'tenant-x'); return bearer('tok-x') }],
      ['admin session', () => sessionHeaders('user-x', 'admin', 'tenant-x')],
      ['admin session with a blank tenant', () => sessionHeaders('user-blank', 'admin', '')],
    ]
    const cells = refused.flatMap(([label, make]) => (['enforce', 'shadow'] as const).flatMap((m) =>
      (['GET', 'POST'] as const).map((method) => [label, m, method, make] as const)))

    it.each(cells)('%s, RBAC %s, %s: 403 and the route is not reached', async (_label, m, method, make) => {
      const headers = await make()
      mode = m
      const r = await request(method, '/api/memories', headers)
      expect(r.status, r.body).toBe(403)
      expect(JSON.parse(r.body)).toEqual({ error: 'forbidden', hint: HINT })
      expect(reached).toHaveLength(0)
    })

    it('a public route stays public for the same account', async () => {
      await storedToken('tok-x', 'admin', 'tenant-x')
      const r = await request('GET', '/api/auth/status', bearer('tok-x'))
      expect(r.status, r.body).toBe(200)
    })
  })

  describe('the gate: what passes', () => {
    const passes: Array<[string, () => Promise<Record<string, string>>, { role: string; tenantId: string | null }]> = [
      ['a named default-tenant admin token', async () => {
        await system(() => insertApiToken({ tokenHash: sha('tok-main'), name: 'main-agent:agent-a', role: 'admin', tenantId: 'default', createdAt: NOW, expiresAt: null, agentId: 'agent-a' }))
        return bearer('tok-main')
      }, { role: 'admin', tenantId: 'default' }],
      ['the operator token', async () => {
        await system(() => insertApiToken({ tokenHash: sha('tok-op'), name: 'operator', role: 'admin', tenantId: 'default', createdAt: NOW, expiresAt: null }))
        return bearer('tok-op')
      }, { role: 'admin', tenantId: 'default' }],
      ['the enrolled dashboard token', async () => { await storedToken('tok-dash', 'admin', 'default', 'dashboard'); return bearer('tok-dash') }, { role: 'admin', tenantId: 'default' }],
      ['the file token', () => Promise.resolve(bearer(FILE_TOKEN)),{ role: 'admin', tenantId: 'default' }],
      ['an admin session with no tenant', () => sessionHeaders('user-global', 'admin', null), { role: 'admin', tenantId: null }],
      ["an admin session of the 'default' tenant", () => sessionHeaders('user-default', 'admin', 'default'), { role: 'admin', tenantId: 'default' }],
      ['the fleet_agent role in a non-default tenant', async () => {
        await system(async () => {
          await setTenantAgentAvailability('tenant-x', 'agent-a', true)
          await insertApiToken({ tokenHash: sha('tok-fleet'), name: 'fleet-agent:agent-a', role: 'fleet_agent', tenantId: 'default', createdAt: NOW, expiresAt: null, agentId: 'agent-a' })
        })
        return bearer('tok-fleet')
      }, { role: 'fleet_agent', tenantId: 'tenant-x' }],
      ['the agent role in a non-default tenant', () => sessionHeaders('user-member', 'agent', 'tenant-x'), { role: 'agent', tenantId: 'tenant-x' }],
      ['a device key', async () => bearer((await system(() => createDeviceKey('device-a'))).key), { role: 'agent', tenantId: 'default' }],
    ]
    const cells = passes.flatMap(([label, make, who]) => (['GET', 'POST'] as const).map((method) => [label, method, make, who] as const))

    it.each(cells)('%s, %s: reaches the route', async (_label, method, make, who) => {
      const r = await request(method, '/api/memories', await make())
      expect(r.status, r.body).toBe(200)
      expect(reached).toEqual([who])
    })
  })

  describe('the token writers: an admin token takes the default tenant only', () => {
    /** The token route, called as a global admin session inside the db context the web server opens for it. */
    async function tokens(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
      const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {} })
      const out = { status: 200, body: {} as Record<string, unknown> }
      const res = {
        writeHead(s: number) { out.status = s },
        setHeader() {},
        end(b?: string) { if (b) out.body = JSON.parse(b.toString()) as Record<string, unknown> },
      }
      const ctx = {
        req, res, path, method, url: new URL(`http://localhost:3420${path}`), role: 'admin', tenantId: null,
        auth: { kind: 'session', user: 'user-global' },
      } as unknown as RouteContext
      await runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, () => tryHandleAdminTokens(ctx))
      return out
    }
    const rows = () => system(() => listApiTokenRows())

    it('the insert refuses it and stores nothing; the other roles keep their tenant', async () => {
      await expect(system(() => insertApiToken({ tokenHash: sha('a'), name: 'a', role: 'admin', tenantId: 'tenant-x', createdAt: NOW, expiresAt: null })))
        .rejects.toMatchObject({ name: 'InvalidTokenTenantError', reason: 'admin_not_default' })
      expect(await rows()).toHaveLength(0)
      for (const role of ['agent', 'read_only', 'viewer']) {
        const row = await system(() => insertApiToken({ tokenHash: sha(role), name: role, role, tenantId: 'tenant-x', createdAt: NOW, expiresAt: null }))
        expect(row.tenant_id).toBe('tenant-x')
      }
    })

    it('mint: 400 invalid_value on tenant_id, no row', async () => {
      const r = await tokens('POST', '/api/admin/tokens', { name: 'probe', role: 'admin', tenant_id: 'tenant-x' })
      expect(r.status).toBe(400)
      expect(r.body).toEqual({ error: 'invalid_value', field: 'tenant_id', hint: 'an admin token takes the default tenant only' })
      expect(await rows()).toHaveLength(0)
    })

    it('rotate of a stored row: 400, the row stays as it was and nothing replaces it', async () => {
      const id = await storedToken('tok-x', 'admin', 'tenant-x')
      const r = await tokens('POST', `/api/admin/tokens/${id}/rotate`, {})
      expect(r.status).toBe(400)
      expect(r.body).toMatchObject({ error: 'invalid_value', field: 'tenant_id' })
      expect(r.body.token).toBeUndefined()
      expect((await system(() => getApiTokenRowById(id)))?.revoked_at).toBeNull()
      expect(await rows()).toHaveLength(1)
    })

    it('revoke of a stored row still works', async () => {
      const id = await storedToken('tok-x', 'admin', 'tenant-x')
      const r = await tokens('DELETE', `/api/admin/tokens/${id}/revoke`)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect((await system(() => getApiTokenRowById(id)))?.revoked_at).not.toBeNull()
    })

    it('a default-tenant admin token is minted and rotated as before', async () => {
      const minted = await tokens('POST', '/api/admin/tokens', { name: 'probe', role: 'admin' })
      expect(minted.status, JSON.stringify(minted.body)).toBe(201)
      expect(minted.body.tenant_id).toBe('default')
      const rotated = await tokens('POST', `/api/admin/tokens/${String(minted.body.id)}/rotate`, {})
      expect(rotated.status, JSON.stringify(rotated.body)).toBe(200)
      expect(rotated.body.tenant_id).toBe('default')
    })

    it('the boot rotation path does not start throwing on a stored row', async () => {
      const id = await storedToken('tok-x', 'admin', 'tenant-x')
      const next = await system(async () => rotateApiToken((await getApiTokenRowById(id))!, sha('tok-x-next'), NOW, null))
      expect(next.tenant_id).toBe('tenant-x')
    })

    it("after a revoke, issuing the name again mints a 'default' row", async () => {
      const id = await storedToken('tok-x', 'admin', 'tenant-x', 'main-agent:agent-a')
      await system(() => revokeApiToken(id, NOW))
      const { row, rotated } = await system(() => replaceActiveApiToken({
        fileHash: sha('tok-x'), tokenHash: sha(randomBytes(8).toString('hex')), name: 'main-agent:agent-a', role: 'admin', agentId: 'agent-a', now: NOW + 1,
      }))
      expect(rotated).toBe(false)
      expect(row.tenant_id).toBe('default')
    })
  })

  describe('the task author check: only a global admin skips the tenant comparison', () => {
    const verdict = (authorUserId: number, tenantId: string) => system(() => createAuthorChecker()({ authorUserId, tenantId }))

    it('an admin of a non-default tenant follows the tenant rule', async () => {
      const u = await user('user-x', 'admin', 'tenant-x')
      expect(await verdict(u.id, 'tenant-y')).toBe('inactive')
      expect(await verdict(u.id, 'default')).toBe('inactive')
      expect(await verdict(u.id, 'tenant-x')).toBe('ok')
    })

    it.each([['no tenant', null], ["the 'default' tenant", 'default']])('an admin with %s is ok on every tenant', async (_l, tenant) => {
      const u = await user('user-global', 'admin', tenant)
      expect(await verdict(u.id, 'tenant-y')).toBe('ok')
      expect(await verdict(u.id, 'default')).toBe('ok')
    })
  })
}
