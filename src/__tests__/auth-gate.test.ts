import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import type http from 'node:http'
import { createTenant, createDashboardUser, adminPatchDashboardUser, insertApiToken, revokeApiToken, dbx } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { createHash } from 'node:crypto'
import { resolveAuth, requiresAuth, parseCookies, SESSION_COOKIE_NAME, resolveAgentIdHeader } from '../web/auth-gate.js'
import { createSession, _clearSessionCacheForTest } from '../web/auth-sessions.js'
import { _seedFederationConfigForTest, _clearFederationConfigForTest } from '../web/federation/config.js'

// CRITICAL FLEET-REGRESSION SUITE.
//
// The whole fleet's curl calls depend on the bearer lane staying byte-identical
// after the inline web.ts gate was extracted into resolveAuth. These tests lock
// that contract: bearer accepted with users present AND absent, the SSE ?token=
// path, federation endpoint-scoping, and the /api/auth/status shape.

const TOKEN = 'a'.repeat(64)

// Minimal IncomingMessage stand-in: the gate only reads .headers.
function mkReq(headers: Record<string, string | undefined> = {}): http.IncomingMessage {
  return { headers } as unknown as http.IncomingMessage
}

function mkUrl(path: string, query = ''): URL {
  return new URL(`http://127.0.0.1:3420${path}${query}`)
}

useTestDb()

beforeAll(() => {
  process.env.NODE_ENV = 'test'
})

beforeEach(async () => {
  _clearSessionCacheForTest()
  // each test gets a fresh database (useTestDb), so the tenant is created per test; a token can only carry the id of an existing tenant
  await createTenant('tenant-a', 'Tenant A')
})

describe('resolveAgentIdHeader (optional caller-identity signal, never auth-bearing)', () => {
  it('returns the lowercased, trimmed header value', () => {
    expect(resolveAgentIdHeader(mkReq({ 'x-agent-id': ' Zack ' }))).toBe('zack')
  })
  it('returns undefined when absent or empty', () => {
    expect(resolveAgentIdHeader(mkReq({}))).toBeUndefined()
    expect(resolveAgentIdHeader(mkReq({ 'x-agent-id': '   ' }))).toBeUndefined()
  })
  it('takes the first value when duplicated (Node folds repeated headers into an array)', () => {
    expect(resolveAgentIdHeader(mkReq({ 'x-agent-id': ['jarvis', 'zack'] as unknown as string }))).toBe('jarvis')
  })
})

describe('requiresAuth (gated-path predicate)', () => {
  it('leaves the public probes ungated', () => {
    expect(requiresAuth('/api/auth/status', 'GET')).toBe(false)
    expect(requiresAuth('/api/auth/login', 'POST')).toBe(false)
    expect(requiresAuth('/api/auth/enroll-browser', 'POST')).toBe(false)
    expect(requiresAuth('/api/main-agent/avatar', 'GET')).toBe(false)
    expect(requiresAuth('/api/agents/zara/avatar', 'GET')).toBe(false)
  })
  it('gates every other /api/* path and the fleet manifest', () => {
    expect(requiresAuth('/api/memories', 'GET')).toBe(true)
    expect(requiresAuth('/api/memories', 'POST')).toBe(true)
    expect(requiresAuth('/api/auth/users', 'POST')).toBe(true)
    // Only the enrollment POST is public; the code-issuing route and any other verb are gated.
    expect(requiresAuth('/api/auth/enroll-browser', 'GET')).toBe(true)
    expect(requiresAuth('/api/admin/browser-enroll-codes', 'POST')).toBe(true)
    expect(requiresAuth('/.well-known/fleetq', 'GET')).toBe(true)
  })
  it('gates the docs viewer -- not a public endpoint despite serving plain markdown', () => {
    expect(requiresAuth('/api/docs/user-guide/en/01-overview.md', 'GET')).toBe(true)
  })
  it('does not gate non-api static paths', () => {
    expect(requiresAuth('/', 'GET')).toBe(false)
    expect(requiresAuth('/app.js', 'GET')).toBe(false)
  })
})

describe('bearer lane (byte-identical, users absent AND present)', () => {
  it('accepts a valid bearer with ZERO users configured', async () => {
    // fresh in-memory DB: no dashboard_users rows
    const r = await resolveAuth(mkReq({ authorization: `Bearer ${TOKEN}` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'token' })
  })

  it('accepts the SAME valid bearer once a user EXISTS (no behavior drift)', async () => {
    await createDashboardUser('operator', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const r = await resolveAuth(mkReq({ authorization: `Bearer ${TOKEN}` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'token' })
  })

  it('rejects a wrong bearer with no cookie -> none (401 upstream)', async () => {
    const r = await resolveAuth(mkReq({ authorization: 'Bearer wrong' }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'none' })
  })

  it('rejects a missing Authorization header -> none', async () => {
    const r = await resolveAuth(mkReq(), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'none' })
  })
})

describe('SSE pane-stream ?token= lane', () => {
  const path = '/api/agents/zara/pane/stream'
  it('accepts the token via query on the SSE path', async () => {
    const r = await resolveAuth(mkReq(), mkUrl(path, `?token=${TOKEN}`), path, 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'token' })
  })
  it('rejects a wrong token via query', async () => {
    const r = await resolveAuth(mkReq(), mkUrl(path, '?token=nope'), path, 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'none' })
  })
  it('does NOT honor ?token= on a non-SSE path', async () => {
    const r = await resolveAuth(mkReq(), mkUrl('/api/memories', `?token=${TOKEN}`), '/api/memories', 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'none' })
  })
  it('accepts a session cookie on the SSE path (cookie-only EventSource)', async () => {
    const u = await createDashboardUser('sse-user', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const cookie = await createSession({ userId: u.id, username: u.username })
    const r = await resolveAuth(mkReq({ cookie: `${SESSION_COOKIE_NAME}=${cookie}` }), mkUrl(path), path, 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'session', user: 'sse-user', userId: u.id })
  })
})

describe('session cookie lane', () => {
  it('resolves a valid session cookie to its user', async () => {
    const u = await createDashboardUser('alice', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const cookie = await createSession({ userId: u.id, username: u.username })
    const r = await resolveAuth(mkReq({ cookie: `${SESSION_COOKIE_NAME}=${cookie}` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'session', user: 'alice', userId: u.id })
  })

  // Session cookie now takes precedence over the legacy file-token when both are
  // present (e.g., browser with localStorage token + active session login).
  // Fleet API callers (curl, notify.sh, channels probe) never carry a session
  // cookie so their bearer-only flows are unaffected -- see regression tests below.
  it('session cookie wins over legacy file-token when both are present', async () => {
    const u = await createDashboardUser('bob', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const cookie = await createSession({ userId: u.id, username: u.username })
    const r = await resolveAuth(
      mkReq({ authorization: `Bearer ${TOKEN}`, cookie: `${SESSION_COOKIE_NAME}=${cookie}` }),
      mkUrl('/api/memories'),
      '/api/memories',
      'GET',
      TOKEN,
      false,
    )
    expect(r).toEqual({ kind: 'session', user: 'bob', userId: u.id })
  })

  it('rejects an unknown/garbage cookie value -> none', async () => {
    const r = await resolveAuth(mkReq({ cookie: `${SESSION_COOKIE_NAME}=deadbeef` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'none' })
  })
})

describe('session-priority regression: bearer-only fleet calls unchanged', () => {
  // Fleet agents (curl, notify.sh, channels probe) use Bearer only -- no cookie.
  // The session-priority reorder must not affect them.
  it('bearer alone (no cookie) still resolves to token', async () => {
    const r = await resolveAuth(
      mkReq({ authorization: `Bearer ${TOKEN}` }),
      mkUrl('/api/memories'),
      '/api/memories',
      'GET',
      TOKEN,
      false,
    )
    expect(r).toEqual({ kind: 'token' })
  })

  it('bearer alone, no session, no db -- token unchanged (zero-user install)', async () => {
    const r = await resolveAuth(
      mkReq({ authorization: `Bearer ${TOKEN}` }),
      mkUrl('/api/kanban'),
      '/api/kanban',
      'GET',
      TOKEN,
      false, // no DB
    )
    expect(r).toEqual({ kind: 'token' })
  })

  it('invalid session cookie + valid bearer -> falls through to token (stale cookie ignored)', async () => {
    const r = await resolveAuth(
      mkReq({ authorization: `Bearer ${TOKEN}`, cookie: `${SESSION_COOKIE_NAME}=stale-garbage` }),
      mkUrl('/api/memories'),
      '/api/memories',
      'GET',
      TOKEN,
      false,
    )
    expect(r).toEqual({ kind: 'token' })
  })
})

describe('SSE pane-stream ?token= and device-key unaffected by session-priority', () => {
  const ssePath = '/api/agents/zara/pane/stream'

  it('SSE ?token= without session cookie still resolves to token', async () => {
    const r = await resolveAuth(mkReq(), mkUrl(ssePath, `?token=${TOKEN}`), ssePath, 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'token' })
  })

  it('SSE path: valid session cookie wins over ?token= (browser EventSource with session)', async () => {
    const u = await createDashboardUser('sse-session-user', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const cookie = await createSession({ userId: u.id, username: u.username })
    const r = await resolveAuth(
      mkReq({ cookie: `${SESSION_COOKIE_NAME}=${cookie}` }),
      mkUrl(ssePath, `?token=${TOKEN}`),
      ssePath,
      'GET',
      TOKEN,
      false,
    )
    expect(r).toEqual({ kind: 'session', user: 'sse-session-user', userId: u.id })
  })
})

describe('federation endpoint scoping is preserved', () => {
  // Federation is disabled by default (no federation_config_json row in
  // system_config), so identifyFederationCaller returns null: a fed token
  // can never authenticate.
  it('does not authenticate an arbitrary token on the manifest endpoint, with a real peer configured', async () => {
    // A real enabled peer is stored, so the arbitrary token is compared against it and refused; the real token still passes.
    const PEER_TOKEN = 'c'.repeat(64)
    await _seedFederationConfigForTest({
      enabled: true,
      peers: [{ id: 'arthur', baseUrl: 'https://macbook.example.ts.net', inboundToken: PEER_TOKEN, outboundToken: 'd'.repeat(64) }],
    })
    try {
      const r = await resolveAuth(mkReq({ authorization: 'Bearer some-peer-token' }), mkUrl('/api/federation/manifest'), '/api/federation/manifest', 'GET', TOKEN, false)
      expect(r).toEqual({ kind: 'none' })
      const real = await resolveAuth(mkReq({ authorization: `Bearer ${PEER_TOKEN}` }), mkUrl('/api/federation/manifest'), '/api/federation/manifest', 'GET', TOKEN, false)
      expect(real).toEqual({ kind: 'federation', peer: 'arthur' })
    } finally {
      await _clearFederationConfigForTest()
    }
  })
  it('still accepts the dashboard bearer on a federation endpoint', async () => {
    const r = await resolveAuth(mkReq({ authorization: `Bearer ${TOKEN}` }), mkUrl('/api/federation/inbox'), '/api/federation/inbox', 'POST', TOKEN, false)
    expect(r).toEqual({ kind: 'token' })
  })
  it('federation scoping does not leak onto a non-federation path', async () => {
    const r = await resolveAuth(mkReq({ authorization: 'Bearer some-peer-token' }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'none' })
  })
})

describe('parseCookies', () => {
  it('parses multiple pairs and trims whitespace', () => {
    expect(parseCookies('a=1; b=2;  c=3')).toEqual({ a: '1', b: '2', c: '3' })
  })
  it('returns empty for no header', () => {
    expect(parseCookies(undefined)).toEqual({})
  })
  it('keeps the first occurrence of a duplicated name', () => {
    expect(parseCookies('mv_session=first; mv_session=second')).toEqual({ mv_session: 'first' })
  })
})

describe('DB-backed lookups (dbLookups = true)', () => {
  const sha = (raw: string) => createHash('sha256').update(raw).digest('hex')
  const NOW = Math.floor(Date.now() / 1000)

  it('a session resolves its role and tenant from dashboard_users', async () => {
    const u = await createDashboardUser('lookup-user', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    // A tenant-less agent is a row from before the tenant-less rule (adminPatchDashboardUser refuses to write one now), so the
    // fixture writes it directly: the lookup must still resolve what is stored.
    await dbx.run("UPDATE dashboard_users SET role = 'agent' WHERE id = ?", u.id)
    const cookie = await createSession({ userId: u.id, username: u.username })
    const r = await resolveAuth(mkReq({ cookie: `${SESSION_COOKIE_NAME}=${cookie}` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, true)
    expect(r).toEqual({ kind: 'session', user: 'lookup-user', userId: u.id, role: 'agent', tenantId: null })
  })

  // A result with an identity but no role and no tenant acts as a 'viewer' of 'default', so the session is refused.
  it('a disabled user is refused', async () => {
    // first-user bootstrap: the first user of an empty table becomes the global admin. Each test starts with an empty database,
    // so other-admin takes that automatic admin role; disabled-user is then a viewer, not an admin. The final-admin guard is not in play.
    await createDashboardUser('other-admin', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const u = await createDashboardUser('disabled-user', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    // the session is issued BEFORE the user is disabled: on PostgreSQL app.auth_session_create refuses a disabled user
    const cookie = await createSession({ userId: u.id, username: u.username })
    await adminPatchDashboardUser(u.id, { disabled: true })
    const r = await resolveAuth(mkReq({ cookie: `${SESSION_COOKIE_NAME}=${cookie}` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, true)
    expect(r).toEqual({ kind: 'none' })
  })

  it('a registered API token resolves with its own role and tenant', async () => {
    await insertApiToken({ tokenHash: sha('registered-token'), name: 'ci', role: 'viewer', tenantId: 'tenant-a', createdAt: NOW, expiresAt: null })
    const r = await resolveAuth(mkReq({ authorization: 'Bearer registered-token' }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, true)
    expect(r).toEqual({ kind: 'token', role: 'viewer', tenantId: 'tenant-a', tokenName: 'ci' })
  })

  it('a revoked API token is refused and never falls through to the dashboard token', async () => {
    const row = await insertApiToken({ tokenHash: sha(TOKEN), name: 'dashboard-copy', role: 'admin', tenantId: 'default', createdAt: NOW, expiresAt: null })
    await revokeApiToken(row.id, NOW)
    const r = await resolveAuth(mkReq({ authorization: `Bearer ${TOKEN}` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, true)
    expect(r).toEqual({ kind: 'none' })
  })

  it('the same registered token is not looked up when DB lookups are off', async () => {
    await insertApiToken({ tokenHash: sha('offline-token'), name: 'ci2', role: 'viewer', tenantId: 'tenant-a', createdAt: NOW, expiresAt: null })
    const r = await resolveAuth(mkReq({ authorization: 'Bearer offline-token' }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN, false)
    expect(r).toEqual({ kind: 'none' })
  })
})

// The authentication path is asynchronous now (api_tokens and device_keys go through the db facade). Two things
// must not change with it: a revoke takes effect on the very next request (no cache in front of the lookup), and
// a database failure denies instead of falling through to the legacy file-token fallback, which would grant admin.
describe('auth path: revocation is immediate, a database failure fails closed', () => {
  const sha = (raw: string) => createHash('sha256').update(raw).digest('hex')
  const NOW = Math.floor(Date.now() / 1000)
  const bearer = (raw: string) => mkReq({ authorization: `Bearer ${raw}` })
  // A file token no earlier test registered or revoked in this shared database.
  const FILE_TOKEN = 'f'.repeat(64)
  const ask = (raw: string) => resolveAuth(bearer(raw), mkUrl('/api/memories'), '/api/memories', 'GET', FILE_TOKEN, true)

  afterEach(() => { vi.restoreAllMocks() })

  it('a token is accepted, then refused on the very next request once it is revoked', async () => {
    const row = await insertApiToken({ tokenHash: sha('short-lived'), name: 'ci-revoke', role: 'viewer', tenantId: 'tenant-a', createdAt: NOW, expiresAt: null })
    expect(await ask('short-lived')).toMatchObject({ kind: 'token', tokenName: 'ci-revoke' })
    await revokeApiToken(row.id, NOW)
    expect(await ask('short-lived')).toEqual({ kind: 'none' })
  })

  it('a database failure on the token lookup rejects: it never resolves to a principal', async () => {
    vi.spyOn(dbx, 'get').mockRejectedValue(new Error('database unavailable'))
    await expect(ask('registered-or-not')).rejects.toThrow('database unavailable')
  })

  it('a database failure does not let the dashboard file token through the legacy fallback', async () => {
    // FILE_TOKEN is the file token: with a healthy database and no row for it, the fallback grants admin (the
    // "bearer lane" tests above). With the lookup failing, the answer must be a rejection, not that grant.
    vi.spyOn(dbx, 'get').mockRejectedValue(new Error('database unavailable'))
    await expect(ask(FILE_TOKEN)).rejects.toThrow('database unavailable')
  })

  it('the legacy fallback still answers for the file token while the database is healthy (the control)', async () => {
    expect(await ask(FILE_TOKEN)).toEqual({ kind: 'token' })
  })
})
