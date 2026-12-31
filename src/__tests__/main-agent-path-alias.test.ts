// /api/marveen* was renamed to /api/main-agent*. The old name stays as an alias, and both names must get the SAME
// authorisation verdict for every role. web.ts rewrites the old name before any gate, so the cells run the same
// chain: normalizeRequestPath -> requiresAuth -> applyRbacGate. The expected column is the verdict of the old path
// BEFORE the rename, so a table entry left on the old name (both forms would fall back to admin only) fails too.
//
// Privacy: neutral fixtures only.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AuthResult } from '../web/auth-gate.js'
import { requiresAuth } from '../web/auth-gate.js'
import { applyRbacGate } from '../web/authz.js'
import { ALL_ROLES, type Role } from '../web/rbac.js'
import { normalizeRequestPath } from '../web/routes/main-agent.js'
import { SUNSET_DATE, applyDeprecationHeaders } from '../web/routes/versioning.js'

const ROLES: readonly Role[] = [...ALL_ROLES, 'fleet_agent']

function principal(role: Role): AuthResult {
  if (role === 'fleet_agent') return { kind: 'token', role, tokenName: 'token-a', agentId: 'agent-a', tenantId: 'default' } as AuthResult
  return { kind: 'session', user: 'user-a', role, tenantId: role === 'admin' ? null : 'tenant-a' } as AuthResult
}

function verdict(role: Role, method: string, rawPath: string): string {
  const { path } = normalizeRequestPath(rawPath)
  if (!requiresAuth(path, method)) return 'public'
  const res = { writeHead: vi.fn(), setHeader: vi.fn(), end: vi.fn() }
  if (applyRbacGate(principal(role), method, path, res as never, 'enforce')) return 'allow'
  return `deny ${res.writeHead.mock.calls[0]?.[0]}`
}

const EVERY_ROLE = (_role: Role): string => 'allow'
const ADMIN_ONLY = (role: Role): string => (role === 'admin' ? 'allow' : 'deny 403')
const PUBLIC = (_role: Role): string => 'public'

const ROUTES: ReadonlyArray<[string, string, (role: Role) => string]> = [
  ['GET', '', EVERY_ROLE],
  ['PUT', '', ADMIN_ONLY],
  ['POST', '', ADMIN_ONLY],
  ['DELETE', '', ADMIN_ONLY],
  ['POST', '/restart', ADMIN_ONLY],
  ['GET', '/avatar', PUBLIC],
  ['POST', '/avatar', ADMIN_ONLY],
  ['GET', '/unknown', ADMIN_ONLY],
]

const FORMS = ['/api/marveen', '/api/v1/marveen', '/api/main-agent', '/api/v1/main-agent'] as const

describe('old and new main agent paths get the same verdict', () => {
  const cells = ROUTES.flatMap(([method, suffix, expected]) => FORMS.map((form) => [method, form + suffix, expected] as const))

  it.each(cells)('%s %s', (method, rawPath, expected) => {
    for (const role of ROLES) expect(verdict(role, method, rawPath), role).toBe(expected(role))
  })
})

describe('normalizeRequestPath', () => {
  it.each([
    ['/api/marveen', '/api/main-agent', true],
    ['/api/v1/marveen', '/api/main-agent', true],
    ['/api/marveen/restart', '/api/main-agent/restart', true],
    ['/api/v1/marveen/avatar', '/api/main-agent/avatar', true],
    ['/api/main-agent', '/api/main-agent', true], // the unversioned form is itself a legacy alias
    ['/api/v1/main-agent', '/api/main-agent', false],
    ['/api/v1/main-agent/avatar', '/api/main-agent/avatar', false],
  ])('%s -> %s (deprecated: %s)', (raw, path, deprecated) => {
    expect(normalizeRequestPath(raw)).toMatchObject({ path, deprecated })
  })

  it.each([
    '/api/marveenx',
    '/api/marveen-x/restart',
    '/api/agents/marveen',
    '/api/v1/agents/marveen/avatar',
    '/marveen',
    '/api/v1x/marveen',
  ])('leaves %s alone', (raw) => {
    expect(normalizeRequestPath(raw).path).not.toContain('main-agent')
  })

  it('the alias carries the one Sunset date of the legacy paths', () => {
    const headers: Record<string, string> = {}
    if (normalizeRequestPath('/api/v1/marveen').deprecated) applyDeprecationHeaders({ setHeader: (n, v) => { headers[n] = v } })
    expect(headers).toMatchObject({ Deprecation: 'true', Sunset: SUNSET_DATE })
  })
})

// The cells above prove the function; this pins that the request pipeline uses it, before the auth gate.
// Source-level on purpose, like the other web.ts wiring tests: booting startWebServer() writes tokens and dirs.
describe('web.ts wiring', () => {
  const src = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8')

  it('normalizes every request path through the alias, once, before the auth gate', () => {
    const call = 'normalizeRequestPath(url.pathname)'
    expect(src.split(call)).toHaveLength(2)
    expect(src).not.toMatch(/\bnormalizePath\(/)
    expect(src.indexOf(call)).toBeLessThan(src.indexOf('resolveAuth(req, url, path, method'))
  })
})
