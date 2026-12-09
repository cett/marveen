import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { RouteContext } from '../web/routes/types.js'

// ── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('../db.js', () => ({
  listApiTokenRows: vi.fn(),
  mintApiToken: vi.fn(),
  revokeApiTokenInScope: vi.fn(),
  rotateApiTokenInScope: vi.fn(),
  apiTokenScope: vi.fn(),
  assertValidTokenTenant: vi.fn(),
  ApiTokenAlreadyRevokedError: class ApiTokenAlreadyRevokedError extends Error {},
  ApiTokenNotFoundError: class ApiTokenNotFoundError extends Error {},
  ApiTokenScopeError: class ApiTokenScopeError extends Error {},
  ApiTokenTenantMismatchError: class ApiTokenTenantMismatchError extends Error {},
  InvalidTokenTenantError: class InvalidTokenTenantError extends Error {
    constructor(readonly reason: string) { super(reason) }
  },
}))

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn() },
}))

import * as db from '../db.js'
import { tryHandleAdminTokens } from '../web/routes/tokens.js'
import { normalizePath } from '../web/routes/versioning.js'

// ── Helpers ───────────────────────────────────────────────────────────────────

// Mirrors the web.ts dispatch flow: normalizePath strips /v1 before ctx.path
// is set so the handler always sees /api/admin/... not /api/v1/admin/...
// This is the regression test for the path-normalization bug: if tokens.ts still matches /api/v1/...,
// every case below would return false (unhandled) and all expects would fail.
function makeCtx(method: string, rawPath: string, body?: object): { ctx: RouteContext; out: { status: number; body: any } } {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = new EventEmitter() as any
  req.method = method
  req.headers = {}
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: any) { try { out.body = JSON.parse(b?.toString() || 'null') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420${rawPath}`)
  const { path } = normalizePath(url.pathname)
  return {
    ctx: { req, res, path, method, url, role: 'admin', auth: { kind: 'session', user: 'admin-user' } } as RouteContext,
    out,
  }
}

// Minimal token row as returned from SQLite.
const SAMPLE_TOKEN_ROW = {
  id: 1,
  token_hash: 'abc123hash',
  name: 'ci-token',
  role: 'agent',
  tenant_id: 'default',
  created_at: 1800000000,
  expires_at: null,
  revoked_at: null,
  last_used_at: null,
  rotated_from: null,
  agent_id: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  // Every tenant the tests name exists; the refusals are covered against the real db in token-blank-tenant.test.ts.
  vi.mocked(db.assertValidTokenTenant).mockImplementation((id: unknown) => Promise.resolve(id as string))
  // A global admin session by default (any tenant); the tenant and refused scopes have their own cells below.
  vi.mocked(db.apiTokenScope).mockReturnValue({ kind: 'privileged' })
})

// ── GET /api/v1/admin/tokens ──────────────────────────────────────────────────

describe('GET /api/v1/admin/tokens', () => {
  it('returns token list without token_hash field', async () => {
    vi.mocked(db.listApiTokenRows).mockResolvedValue([SAMPLE_TOKEN_ROW])

    const { ctx, out } = makeCtx('GET', '/api/v1/admin/tokens')
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(Array.isArray(out.body)).toBe(true)
    expect(out.body).toHaveLength(1)
    expect(out.body[0].token_hash).toBeUndefined()
    expect(out.body[0].name).toBe('ci-token')
  })

  it('returns empty list when no tokens exist', async () => {
    vi.mocked(db.listApiTokenRows).mockResolvedValue([])

    const { ctx, out } = makeCtx('GET', '/api/v1/admin/tokens')
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body).toEqual([])
  })
})

// ── POST /api/v1/admin/tokens (create) ───────────────────────────────────────

describe('POST /api/v1/admin/tokens', () => {
  it('creates a token and returns 201 with raw token value', async () => {
    vi.mocked(db.mintApiToken).mockResolvedValue(SAMPLE_TOKEN_ROW)

    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', { name: 'ci-token', role: 'agent' })
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(201)
    // Raw token must be present once; hash must never be returned.
    expect(typeof out.body.token).toBe('string')
    expect(out.body.token.length).toBeGreaterThan(0)
    expect(out.body.token_hash).toBeUndefined()
    expect(out.body.name).toBe('ci-token')
    // Only the hash of the raw value is handed to the persistence layer.
    const stored = vi.mocked(db.mintApiToken).mock.calls[0][0]
    expect(stored.tokenHash).not.toBe(out.body.token)
    expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('returns 400 when name is missing', async () => {
    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', { role: 'agent' })
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(400)
    expect(out.body.error).toBe('required')
    expect(out.body.field).toBe('name')
  })

  it('returns 400 for invalid role', async () => {
    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', { name: 'ci-token', role: 'superuser' })
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(400)
    expect(out.body.error).toBe('invalid_value')
    expect(out.body.field).toBe('role')
    expect(out.body.hint).toMatch(/role must be one of/)
  })

  it('returns 400 for invalid JSON body', async () => {
    const buf = Buffer.from('not-json')
    const req = new EventEmitter() as any
    req.method = 'POST'
    req.headers = {}
    setImmediate(() => { req.emit('data', buf); req.emit('end') })
    const out = { status: 200, body: null as any }
    const res = {
      writeHead(s: number) { out.status = s },
      end(b?: any) { try { out.body = JSON.parse(b?.toString() || 'null') } catch { out.body = b } },
    } as any
    const url = new URL('http://localhost:3420/api/v1/admin/tokens')
    const { path } = normalizePath(url.pathname)
    const ctx = { req, res, path, method: 'POST', url, role: 'admin', auth: { kind: 'session', user: 'admin-user' } } as RouteContext

    const handled = await tryHandleAdminTokens(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(400)
    expect(out.body.error).toBe('parse_error')
  })
})

// ── POST /api/v1/admin/tokens/:id/rotate ─────────────────────────────────────

// The server's own token names are not for an admin API caller to pick: a second active row under one of them
// is reported by `agent-tokens check` as multiple_active (and its `--rotate` fix revokes the real token too),
// and the name is the audit principal.
describe('POST /api/v1/admin/tokens: reserved names', () => {
  const RESERVED = [
    'operator', 'dashboard', 'main-agent:alpha', 'fleet-agent:alpha',
    'Operator', 'OPERATOR', 'DASHBOARD', 'Main-Agent:Alpha', 'FLEET-AGENT:alpha',
    ' operator ', '\toperator', 'oper ator', 'dash board', 'main-agent: alpha', 'fleet- agent :alpha',
    'fleet-agent:', 'main-agent:',
    'ｏｐｅｒａｔｏｒ', 'opera​tor', 'fleet-agent​:alpha',
  ]

  it.each(RESERVED)('refuses %j with 409 conflict (reserved_name) and writes nothing', async (name) => {
    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', { name, role: 'admin' })
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(409)
    expect(out.body).toMatchObject({ error: 'conflict', field: 'name', reason: 'reserved_name' })
    expect(db.mintApiToken).not.toHaveBeenCalled()
  })

  it('refuses a reserved name with every role, a fleet_agent token included', async () => {
    for (const body of [
      { name: 'fleet-agent:alpha', role: 'fleet_agent', agent_id: 'alpha' },
      { name: 'Operator', role: 'read_only' },
      { name: 'dashboard', role: 'viewer', tenant_id: 'acme' },
    ]) {
      const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', body)
      await tryHandleAdminTokens(ctx)
      expect(out.status).toBe(409)
    }
    expect(db.mintApiToken).not.toHaveBeenCalled()
  })

  it.each(['ci-token', 'operators', 'operator-2', 'ci-dashboard', 'dashboard-ci', 'main-agent', 'fleet-agent', 'browser 2026-10-25 ab12'])(
    'a free name (%j) still creates the token: 201',
    async (name) => {
      vi.mocked(db.mintApiToken).mockResolvedValue({ ...SAMPLE_TOKEN_ROW, name })

      const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', { name, role: 'admin' })
      await tryHandleAdminTokens(ctx)

      expect(out.status).toBe(201)
      expect(vi.mocked(db.mintApiToken).mock.calls[0][0].name).toBe(name)
    },
  )
})

describe('POST /api/v1/admin/tokens/:id/rotate', () => {
  it('rotates a valid token and returns new raw token', async () => {
    const newRow = { ...SAMPLE_TOKEN_ROW, id: 2, rotated_from: 1 }
    vi.mocked(db.rotateApiTokenInScope).mockResolvedValue(newRow)

    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens/1/rotate')
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(typeof out.body.token).toBe('string')
    expect(out.body.token_hash).toBeUndefined()
    expect(out.body.rotated_from).toBe(1)
    expect(db.rotateApiTokenInScope).toHaveBeenCalledTimes(1)
    // id, the hash of the raw value (never the raw value), now, and no expiry override
    const [id, hash, now, days] = vi.mocked(db.rotateApiTokenInScope).mock.calls[0]
    expect(id).toBe(1)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toBe(out.body.token)
    expect(now).toEqual(expect.any(Number))
    expect(days).toBeNull()
  })

  it('passes expires_in_days to the db function', async () => {
    vi.mocked(db.rotateApiTokenInScope).mockResolvedValue({ ...SAMPLE_TOKEN_ROW, id: 2 })
    const { ctx } = makeCtx('POST', '/api/v1/admin/tokens/1/rotate', { expires_in_days: 7 })
    await tryHandleAdminTokens(ctx)
    expect(vi.mocked(db.rotateApiTokenInScope).mock.calls[0][3]).toBe(7)
  })

  it('returns 409, not 500, when the token is revoked (also when a concurrent rotation or revoke wins)', async () => {
    vi.mocked(db.rotateApiTokenInScope).mockRejectedValue(new db.ApiTokenAlreadyRevokedError(1))

    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens/1/rotate')
    expect(await tryHandleAdminTokens(ctx)).toBe(true)

    expect(out.status).toBe(409)
    expect(out.body.error).toBe('conflict')
  })

  it('returns 404 when token not found (or not visible to the calling tenant)', async () => {
    vi.mocked(db.rotateApiTokenInScope).mockRejectedValue(new db.ApiTokenNotFoundError(999))

    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens/999/rotate')
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(404)
    expect(out.body.error).toBe('not_found')
  })

  it('returns 403 for a db context that may not use the writers', async () => {
    vi.mocked(db.rotateApiTokenInScope).mockRejectedValue(new db.ApiTokenScopeError('agent_context'))
    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens/1/rotate')
    await tryHandleAdminTokens(ctx)
    expect(out.status).toBe(403)
  })
})

// ── DELETE /api/v1/admin/tokens/:id/revoke ───────────────────────────────────

describe('DELETE /api/v1/admin/tokens/:id/revoke', () => {
  it('revokes a valid token and returns { revoked: true, id }', async () => {
    vi.mocked(db.revokeApiTokenInScope).mockResolvedValue(SAMPLE_TOKEN_ROW)

    const { ctx, out } = makeCtx('DELETE', '/api/v1/admin/tokens/1/revoke')
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body.revoked).toBe(true)
    expect(out.body.id).toBe(1)
    expect(db.revokeApiTokenInScope).toHaveBeenCalledWith(1, expect.any(Number))
  })

  it('returns 404 when token not found (or not visible to the calling tenant)', async () => {
    vi.mocked(db.revokeApiTokenInScope).mockRejectedValue(new db.ApiTokenNotFoundError(999))

    const { ctx, out } = makeCtx('DELETE', '/api/v1/admin/tokens/999/revoke')
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(404)
    expect(out.body.error).toBe('not_found')
  })

  it('returns 409 when token already revoked', async () => {
    vi.mocked(db.revokeApiTokenInScope).mockRejectedValue(new db.ApiTokenAlreadyRevokedError(1))

    const { ctx, out } = makeCtx('DELETE', '/api/v1/admin/tokens/1/revoke')
    const handled = await tryHandleAdminTokens(ctx)

    expect(handled).toBe(true)
    expect(out.status).toBe(409)
    expect(out.body.error).toBe('conflict')
  })

  it('returns 403 for a db context that may not use the writers', async () => {
    vi.mocked(db.revokeApiTokenInScope).mockRejectedValue(new db.ApiTokenScopeError('public_context'))
    const { ctx, out } = makeCtx('DELETE', '/api/v1/admin/tokens/1/revoke')
    await tryHandleAdminTokens(ctx)
    expect(out.status).toBe(403)
  })
})

// ── the tenant wall and the principal check of the route (the db functions are mocked here; the real ones run in
//    src/__tests__/pg/api-token-job.pg.test.ts) ──────────────────────────────────────────────────────────────────

describe('the route refuses before any db write', () => {
  it('a tenant context and a body tenant_id that differs: 403, mintApiToken is never called', async () => {
    vi.mocked(db.apiTokenScope).mockReturnValue({ kind: 'tenant', tenantId: 'acme' })
    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', { name: 'ci-token', role: 'read_only', tenant_id: 'other' })
    await tryHandleAdminTokens(ctx)
    expect(out.status).toBe(403)
    expect(out.body).toMatchObject({ error: 'forbidden', field: 'tenant_id' })
    expect(db.mintApiToken).not.toHaveBeenCalled()
    expect(db.assertValidTokenTenant).not.toHaveBeenCalled()
  })

  it('a tenant context and an omitted tenant_id (the neutral default) that is not its tenant: 403', async () => {
    vi.mocked(db.apiTokenScope).mockReturnValue({ kind: 'tenant', tenantId: 'acme' })
    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', { name: 'ci-token', role: 'read_only' })
    await tryHandleAdminTokens(ctx)
    expect(out.status).toBe(403)
    expect(db.mintApiToken).not.toHaveBeenCalled()
  })

  it('a tenant context and its own tenant: the mint goes through', async () => {
    vi.mocked(db.apiTokenScope).mockReturnValue({ kind: 'tenant', tenantId: 'acme' })
    vi.mocked(db.mintApiToken).mockResolvedValue({ ...SAMPLE_TOKEN_ROW, tenant_id: 'acme' })
    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', { name: 'ci-token', role: 'admin', tenant_id: 'acme' })
    await tryHandleAdminTokens(ctx)
    expect(out.status).toBe(201)
    expect(vi.mocked(db.mintApiToken).mock.calls[0][0].tenantId).toBe('acme')
  })

  it('a db context that may not use the writers (an agent request): 403 before any db call', async () => {
    vi.mocked(db.apiTokenScope).mockImplementation(() => { throw new db.ApiTokenScopeError('agent_context') })
    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', { name: 'ci-token', role: 'read_only' })
    await tryHandleAdminTokens(ctx)
    expect(out.status).toBe(403)
    expect(db.mintApiToken).not.toHaveBeenCalled()
  })

  it('the db function refuses a tenant mismatch on its own: that is a 403 as well, not a 500', async () => {
    vi.mocked(db.mintApiToken).mockRejectedValue(new db.ApiTokenTenantMismatchError())
    const { ctx, out } = makeCtx('POST', '/api/v1/admin/tokens', { name: 'ci-token', role: 'read_only' })
    await tryHandleAdminTokens(ctx)
    expect(out.status).toBe(403)
  })

  it.each(['read_only', 'agent', 'viewer', undefined] as const)('a principal with role %s: mint (admin or not), rotate and revoke are 403 and call nothing', async (role) => {
    for (const [method, path, body] of [
      ['POST', '/api/v1/admin/tokens', { name: 'ci-token', role: 'admin' }],
      ['POST', '/api/v1/admin/tokens', { name: 'ci-token', role: 'read_only' }],
      ['POST', '/api/v1/admin/tokens/1/rotate', undefined],
      ['DELETE', '/api/v1/admin/tokens/1/revoke', undefined],
    ] as const) {
      const { ctx, out } = makeCtx(method, path, body as object | undefined)
      ;(ctx as { role?: string }).role = role
      await tryHandleAdminTokens(ctx)
      expect(out.status, `${method} ${path}`).toBe(403)
    }
    expect(db.mintApiToken).not.toHaveBeenCalled()
    expect(db.rotateApiTokenInScope).not.toHaveBeenCalled()
    expect(db.revokeApiTokenInScope).not.toHaveBeenCalled()
  })
})
