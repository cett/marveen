// The routes that would let an agent obtain a person's session or a credential of its own, against a real
// in-memory database and real dashboard sessions. With the enforce switch on and a dashboard user present,
// user management and the bearer password reset take a human session only; the credential-issuing routes
// refuse an agent's token. Whatever the switch says, no token creates the first user and an agent's token
// manages no user; with the switch off the routes refuse nothing else (the database still refuses some writes).
// The switch is flipped per test through a live getter on the config mock.
//
// The file runs twice, as the database superuser and as the app role the dashboard runs as. Row-level security
// applies to the app role only, so the cells that depend on it state both outcomes (APP_ROLE).

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'

const flags = vi.hoisted(() => ({ enforce: true }))
const notified = vi.hoisted(() => [] as string[])

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'main-agent',
  get APPROVAL_HUMAN_ONLY_ENFORCE() { return flags.enforce },
}))

// Pairing a Bridge writes SSH access lines and sends a notification: stub both, the guard in front of
// them is what these tests are about.
vi.mock('../web/bridge-enroll.js', () => ({
  bridgeEnroll: async () => ({
    bundle: 'bundle', action: 'added', deviceKeyId: 1, replacedDeviceKey: null, installId: 'install-1',
    host: '127.0.0.1', hostKeySource: 'none', warnings: [],
  }),
  sshDirOverride: () => null,
  RemoteEnrollError: class RemoteEnrollError extends Error {},
}))
vi.mock('../notify.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../notify.js')>()),
  notifySecurityEvent: async (message: string) => { notified.push(message) },
}))

import { createDashboardUser, createTenant, insertApiToken } from '../db.js'
import { useTestDb, testDdl } from './helpers/with-test-db.js'
import { testPgRole } from './helpers/pg-app-role.js'
import { createSession, _clearSessionCacheForTest } from '../web/auth-sessions.js'
import { hashPassword } from '../web/password-hash.js'
import { resolveAuth, SESSION_COOKIE_NAME } from '../web/auth-gate.js'
import { resolveRole, resolveTenantId } from '../web/authz.js'
import { RLS_REFUSAL_HINT } from '../web/rls-refusal-response.js'
import { runAs } from '../db/context.js'
import { logger } from '../logger.js'
import { tryHandleAuth } from '../web/routes/auth.js'
import { tryHandleAdminB2b } from '../web/routes/admin-b2b.js'
import { tryHandleAdminTokens } from '../web/routes/tokens.js'
import { tryHandleBrowserEnroll } from '../web/routes/browser-enroll.js'
import { tryHandleSecurity } from '../web/routes/security.js'
import { _resetEnrollCodesForTest } from '../web/browser-enroll-codes.js'
import { runAsRequest } from '../db/background-jobs.js'

const { dbx } = useTestDb()

const PASSWORD = 'correct-horse-battery-1'
const NEW_PASSWORD = 'another-long-password-2'
const FILE_TOKEN = 'dashboard-file-token'
const APP_ROLE = testPgRole() === 'app'
const HANDLERS = [tryHandleAuth, tryHandleAdminB2b, tryHandleAdminTokens, tryHandleBrowserEnroll, tryHandleSecurity]

let realHash: string
let cookies: Record<string, string>
let ids: Record<string, number>
let seededTokenId: number

beforeAll(async () => { realHash = await hashPassword(PASSWORD) })

async function makeUser(name: string, role: string, tenant: string | null): Promise<void> {
  const u = await createDashboardUser(name, realHash)
  await dbx.run('UPDATE dashboard_users SET role = ?, tenant_id = ? WHERE id = ?', role, tenant, u.id)
  cookies[name] = await createSession({ userId: u.id, username: u.username })
  ids[name] = u.id
}

beforeEach(async () => {
  flags.enforce = true
  _clearSessionCacheForTest()
  _resetEnrollCodesForTest()
  await createTenant('tenant-b', 'Tenant B')
  cookies = {}
  ids = {}
  await makeUser('owner', 'admin', null) // the first user: global admin
  await makeUser('tadmin', 'admin', 'tenant-b') // an admin, but of one tenant
  await makeUser('tagent', 'agent', 'tenant-b') // the target of the user-management calls
  seededTokenId = (await insertApiToken({ tokenHash: 'a'.repeat(64), name: 'seeded', role: 'viewer', tenantId: 'default', createdAt: 1, expiresAt: null })).id
})

interface Caller {
  auth?: RouteContext['auth']
  role?: RouteContext['role']
  tokenAgentId?: string
  tenantId?: string | null
  cookie?: string
}
const MAIN: Caller = { auth: { kind: 'token', tokenName: 'main-token' }, role: 'admin', tokenAgentId: 'main-agent', tenantId: 'default' }
const FLEET: Caller = { auth: { kind: 'token', tokenName: 'agent-d-token' }, role: 'fleet_agent', tokenAgentId: 'agent-d', tenantId: 'default' }
const SHARED: Caller = { auth: { kind: 'token' }, role: 'admin', tenantId: 'default' } // the file token: no name, no agent
const OPERATOR: Caller = { auth: { kind: 'token', tokenName: 'operator' }, role: 'admin', tenantId: 'default' }
const DEVICE: Caller = { auth: { kind: 'device', device: 'phone' } as RouteContext['auth'], role: 'agent', tenantId: 'default' }
const sessionOf = (name: string, role: RouteContext['role'], tenant: string | null = null): Caller =>
  ({ auth: { kind: 'session', user: name }, role, tenantId: tenant, cookie: cookies[name] })
const OWNER = (): Caller => sessionOf('owner', 'admin')

async function call(method: string, path: string, caller: Caller, body?: object) {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  // The body is already full when the route starts reading it: an EventEmitter that emits on setImmediate loses its
  // events on PostgreSQL, where the route reads the body after its first DB call.
  const req = Readable.from(buf.length ? [buf] : []) as any
  req.method = method
  req.headers = caller.cookie ? { cookie: `${SESSION_COOKIE_NAME}=${caller.cookie}` } : {}
  const out = { status: 200, body: null as any }
  const res = {
    setHeader() {},
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = {
    req, res, path: url.pathname, method, url, auth: caller.auth, role: caller.role, tokenAgentId: caller.tokenAgentId, tenantId: caller.tenantId,
  } as unknown as RouteContext
  // The db context the web server opens for the caller (the token writers read it).
  const handled = await runAsRequest({ authenticated: true, role: caller.role, agentId: caller.role === 'fleet_agent' ? caller.tokenAgentId : undefined, tenantId: caller.tenantId ?? null }, async () => {
    for (const h of HANDLERS) { if (await h(ctx)) return true }
    return false
  })
  expect(handled).toBe(true)
  return out
}

/** The caller the server builds for a browser that sends the dashboard's file token together with a session cookie. */
async function browserWithFileToken(cookie: string): Promise<Caller> {
  const req = { headers: { authorization: `Bearer ${FILE_TOKEN}`, cookie: `${SESSION_COOKIE_NAME}=${cookie}` } } as any
  const url = new URL('http://localhost:3420/api/auth/users')
  const auth = await runAs.system('http-gate', () => resolveAuth(req, url, url.pathname, 'POST', FILE_TOKEN, true))
  if (auth.kind !== 'session') throw new Error(`expected the session cookie to win over the file token, got ${auth.kind}`)
  return { auth: { kind: 'session', user: auth.user }, role: resolveRole(auth), tenantId: resolveTenantId(auth), cookie }
}

/** Everything the routes under test can change. */
async function snapshot(): Promise<string> {
  return JSON.stringify({
    users: await dbx.all('SELECT id, username, password_hash, role, tenant_id, disabled FROM dashboard_users ORDER BY id'),
    tokens: await dbx.all('SELECT id, name, role, revoked_at FROM api_tokens ORDER BY id'),
    keys: await dbx.all('SELECT id, name FROM device_keys ORDER BY id'),
  })
}

interface RouteCase { name: string; method: string; path: () => string; body?: () => object }

// Session-only once a dashboard user exists.
const USER_ROUTES: RouteCase[] = [
  { name: 'POST /api/auth/users', method: 'POST', path: () => '/api/auth/users', body: () => ({ username: 'newuser', password: NEW_PASSWORD }) },
  { name: 'DELETE /api/auth/users/:name', method: 'DELETE', path: () => '/api/auth/users/tagent' },
  { name: 'POST /api/auth/password (bearer)', method: 'POST', path: () => '/api/auth/password', body: () => ({ username: 'owner', new_password: NEW_PASSWORD }) },
  { name: 'POST /api/admin/users', method: 'POST', path: () => '/api/admin/users', body: () => ({ username: 'newadmin', password: NEW_PASSWORD, role: 'admin' }) },
  { name: 'PATCH /api/admin/users/:id', method: 'PATCH', path: () => `/api/admin/users/${ids.tagent}`, body: () => ({ password: NEW_PASSWORD }) },
  { name: 'DELETE /api/admin/users/:id', method: 'DELETE', path: () => `/api/admin/users/${ids.tagent}` },
]

// Refused to an agent's credential, open to the operator and to a session.
const ISSUE_ROUTES: RouteCase[] = [
  { name: 'POST /api/admin/tokens', method: 'POST', path: () => '/api/admin/tokens', body: () => ({ name: 'minted', role: 'admin' }) },
  { name: 'POST /api/admin/tokens/:id/rotate', method: 'POST', path: () => `/api/admin/tokens/${seededTokenId}/rotate`, body: () => ({}) },
  { name: 'POST /api/admin/browser-enroll-codes', method: 'POST', path: () => '/api/admin/browser-enroll-codes', body: () => ({}) },
  { name: 'POST /api/auth/device-keys', method: 'POST', path: () => '/api/auth/device-keys', body: () => ({ name: 'laptop' }) },
  { name: 'POST /api/security/bridge-enroll', method: 'POST', path: () => '/api/security/bridge-enroll', body: () => ({ key_line: 'ssh-ed25519 AAAA marveen-remote:00000000-0000-4000-8000-000000000000', name: 'laptop' }) },
]

const run = (r: RouteCase, caller: Caller) => call(r.method, r.path(), caller, r.body?.())
const isRefusal = (out: { status: number; body: any }) => out.status === 403 && out.body?.code === 'human_session_required'

describe('user management and the bearer password reset (enforce, a user exists)', () => {
  const NOT_PERSONS: Array<[string, Caller]> = [['the main agent token', MAIN], ['a fleet agent token', FLEET], ['the shared token', SHARED], ['the operator token', OPERATOR], ['a device key', DEVICE]]

  for (const route of USER_ROUTES) {
    for (const [who, caller] of NOT_PERSONS) {
      it(`refuses ${who} on ${route.name} and changes nothing`, async () => {
        const before = await snapshot()
        const out = await run(route, caller)
        expect(out.status).toBe(403)
        expect(out.body.error).toBe('forbidden')
        if (!(caller === DEVICE && route.name.includes('password'))) expect(out.body.code).toBe('human_session_required')
        expect(await snapshot()).toBe(before)
      })
    }
  }

  for (const route of USER_ROUTES.filter((r) => !r.name.includes('password'))) {
    it(`refuses a tenant admin session and a tenant agent session on ${route.name}`, async () => {
      const before = await snapshot()
      expect(isRefusal(await run(route, sessionOf('tadmin', 'admin', 'tenant-b')))).toBe(true)
      expect(isRefusal(await run(route, sessionOf('tagent', 'agent', 'tenant-b')))).toBe(true)
      expect(await snapshot()).toBe(before)
    })
  }

  for (const route of USER_ROUTES.filter((r) => !r.name.includes('password'))) {
    it(`lets the global admin session through on ${route.name}`, async () => {
      const before = await snapshot()
      const out = await run(route, OWNER())
      expect(out.status).toBeLessThan(300)
      expect(await snapshot()).not.toBe(before)
    })
  }

  it('lets any session change its own password, a tenant agent included', async () => {
    const before = await dbx.all<{ username: string; password_hash: string }>('SELECT username, password_hash FROM dashboard_users ORDER BY id')
    const out = await call('POST', '/api/auth/password', sessionOf('tagent', 'agent', 'tenant-b'), { current_password: PASSWORD, new_password: NEW_PASSWORD })
    expect(out.status).toBe(200)
    const after = await dbx.all<{ username: string; password_hash: string }>('SELECT username, password_hash FROM dashboard_users ORDER BY id')
    expect(after.filter((u, i) => u.password_hash !== before[i]!.password_hash).map((u) => u.username)).toEqual(['tagent'])
  })

  it('does not let a session reset another user by naming one: it changes its own password only', async () => {
    const out = await call('POST', '/api/auth/password', sessionOf('tagent', 'agent', 'tenant-b'), { username: 'owner', current_password: 'wrong-current-pass', new_password: NEW_PASSWORD })
    expect(out.status).toBe(401)
  })

  it('journals a refusal, and still answers 403 when the journal cannot be written', async () => {
    const out = await call('POST', '/api/auth/users', MAIN, { username: 'x-user', password: NEW_PASSWORD })
    expect(out.status).toBe(403)
    expect(await dbx.all("SELECT agent_id, entity, entity_id FROM agent_audit_log WHERE action = 'security.human_session_required'")).toEqual([
      { agent_id: 'main-token', entity: 'admin', entity_id: 'auth.user.create' },
    ])
    await testDdl(dbx, 'DROP TABLE agent_audit_log')
    const again = await call('POST', '/api/auth/users', MAIN, { username: 'x-user', password: NEW_PASSWORD })
    expect(again.status).toBe(403)
    expect(again.body.code).toBe('human_session_required')
  })

  // A database token is resolved before the cookie, so the request runs in the token's tenant context. As the app role
  // row-level security hides the global admin there and the cookie does not count.
  it('counts the global admin cookie beside a database token only where the admin row is visible, and no other cookie', async () => {
    const body = { username: 'viaboth', password: NEW_PASSWORD }
    const before = await snapshot()
    const out = await call('POST', '/api/auth/users', { ...MAIN, cookie: cookies.owner }, body)
    if (APP_ROLE) {
      expect(isRefusal(out)).toBe(true)
      expect(await snapshot()).toBe(before)
    } else {
      expect(out.status).toBe(201)
    }
    expect(isRefusal(await call('POST', '/api/auth/users', { ...MAIN, cookie: cookies.tadmin }, { ...body, username: 'viatenant' }))).toBe(true)
    expect(isRefusal(await call('POST', '/api/auth/users', { ...MAIN, cookie: 'forged-cookie' }, { ...body, username: 'viaforged' }))).toBe(true)
  })

  it('stops counting a disabled global admin as a person', async () => {
    await dbx.run("UPDATE dashboard_users SET disabled = 1 WHERE username = 'owner'")
    expect(isRefusal(await call('POST', '/api/auth/users', OWNER(), { username: 'x-user', password: NEW_PASSWORD }))).toBe(true)
  })
})

describe('the credential-issuing routes (enforce)', () => {
  for (const route of ISSUE_ROUTES) {
    for (const [who, caller] of [['the main agent token', MAIN], ['a fleet agent token', FLEET]] as Array<[string, Caller]>) {
      it(`refuses ${who} on ${route.name} and changes nothing`, async () => {
        const before = await snapshot()
        const out = await run(route, caller)
        expect(isRefusal(out)).toBe(true)
        expect(await snapshot()).toBe(before)
      })
    }

    it(`refuses the fleet_agent role on ${route.name} even when the token names no agent`, async () => {
      const before = await snapshot()
      const out = await run(route, { ...FLEET, tokenAgentId: undefined })
      expect(isRefusal(out)).toBe(true)
      expect(await snapshot()).toBe(before)
    })

    it(`refuses a device key on ${route.name}`, async () => {
      const before = await snapshot()
      const out = await run(route, DEVICE)
      expect(out.status).toBe(403)
      expect(await snapshot()).toBe(before)
    })

    for (const [who, make] of [['the operator token', () => OPERATOR], ['the shared token', () => SHARED], ['the global admin session', OWNER]] as Array<[string, () => Caller]>) {
      it(`still lets ${who} use ${route.name}`, async () => {
        expect((await run(route, make())).status).toBeLessThan(300)
      })
    }

    it(`counts the global admin cookie beside the main agent token on ${route.name} only where the admin row is visible`, async () => {
      const before = await snapshot()
      const out = await run(route, { ...MAIN, cookie: cookies.owner })
      if (APP_ROLE) {
        expect(isRefusal(out)).toBe(true)
        expect(await snapshot()).toBe(before)
      } else {
        expect(out.status).toBeLessThan(300)
      }
    })
  }
})

describe('a browser that holds the file token and the global admin cookie (enforce)', () => {
  for (const route of [...USER_ROUTES.filter((r) => !r.name.includes('password')), ...ISSUE_ROUTES]) {
    it(`resolves as the signed-in person and passes on ${route.name}`, async () => {
      const out = await run(route, await browserWithFileToken(cookies.owner!))
      expect(out.status).toBeLessThan(300)
    })
  }
})

describe('the tenant of an admin journal row', () => {
  const journal = () => dbx.all("SELECT agent_id, action, tenant_id FROM agent_audit_log WHERE entity = 'admin' ORDER BY id")
  const newUser = { username: 'x-user', password: NEW_PASSWORD }

  it('files a token caller under no tenant, a token named like a user of another tenant included', async () => {
    const namedLikeAUser: Caller = { auth: { kind: 'token', tokenName: 'tadmin' }, role: 'admin', tenantId: 'default' }
    expect(isRefusal(await call('POST', '/api/auth/users', namedLikeAUser, newUser))).toBe(true)
    expect(await journal()).toEqual([{ agent_id: 'tadmin', action: 'security.human_session_required', tenant_id: null }])
  })

  it("files a signed-in user under that user's tenant", async () => {
    expect(isRefusal(await call('POST', '/api/auth/users', sessionOf('tadmin', 'admin', 'tenant-b'), newUser))).toBe(true)
    expect(await journal()).toEqual([{ agent_id: 'tadmin', action: 'security.human_session_required', tenant_id: 'tenant-b' }])
  })

  // An admin action of a token caller is journalled under the actor 'system', which can be a user name too.
  it('files an admin action of a token caller under no tenant, a user called system elsewhere notwithstanding', async () => {
    flags.enforce = false
    await makeUser('system', 'viewer', 'tenant-b')
    const out = await call('POST', '/api/admin/users', OPERATOR, { username: 'viewer-d', password: NEW_PASSWORD, role: 'viewer', tenant_id: 'default' })
    expect(out.status).toBe(201)
    expect(await journal()).toEqual([{ agent_id: 'system', action: 'admin.user.create', tenant_id: null }])
  })
})

describe('first run: no enabled dashboard user', () => {
  beforeEach(async () => { await dbx.run('DELETE FROM dashboard_users') })

  // The first user is created from the command line only (owner decision 2026-12-25): no token creates it.
  it('does not let the bearer create the first user', async () => {
    const first = await call('POST', '/api/auth/users', MAIN, { username: 'firstuser', password: NEW_PASSWORD })
    expect(first.status).toBe(403)
    expect(await dbx.get('SELECT COUNT(*) AS n FROM dashboard_users')).toEqual({ n: 0 })
  })

  it('does not let the bearer create the first user through the admin route either', async () => {
    const out = await call('POST', '/api/admin/users', MAIN, { username: 'firstadmin', password: NEW_PASSWORD, role: 'admin' })
    expect(out.status).toBe(403)
    expect(await dbx.get('SELECT COUNT(*) AS n FROM dashboard_users')).toEqual({ n: 0 })
  })

  it('does not let the bearer create a user over a table of disabled users either', async () => {
    await createDashboardUser('dormant', realHash)
    await dbx.run('UPDATE dashboard_users SET disabled = 1')
    const before = await snapshot()
    const out = await call('POST', '/api/auth/users', MAIN, { username: 'woken', password: NEW_PASSWORD })
    expect(out.status).toBe(403)
    expect(await snapshot()).toBe(before)
  })

  // The tokens that name no agent, so nothing but the first-run rule stands between them and the first admin.
  for (const [who, caller] of [['the operator token', OPERATOR], ['the shared token', SHARED]] as Array<[string, Caller]>) {
    for (const enforce of [true, false]) {
      it(`does not let ${who} create the first user on either route (enforce ${enforce ? 'on' : 'off'})`, async () => {
        flags.enforce = enforce
        for (const path of ['/api/auth/users', '/api/admin/users']) {
          const out = await call('POST', path, caller, { username: 'firstuser', password: NEW_PASSWORD, role: 'admin' })
          expect(out.status).toBe(403)
          expect(out.body.code).toBe('first_user_cli_only')
        }
        expect(await dbx.get('SELECT COUNT(*) AS n FROM dashboard_users')).toEqual({ n: 0 })
      })
    }
  }

  // Turning a disabled account into a usable one is the other way to the first user.
  for (const [who, caller] of [['the operator token', OPERATOR], ['the shared token', SHARED], ['the main agent token', MAIN]] as Array<[string, Caller]>) {
    for (const enforce of [true, false]) {
      it(`does not let ${who} enable a disabled account at first run (enforce ${enforce ? 'on' : 'off'})`, async () => {
        flags.enforce = enforce
        const dormant = await createDashboardUser('dormant', realHash)
        await dbx.run("UPDATE dashboard_users SET disabled = 1, role = 'viewer', tenant_id = 'default'")
        const before = await snapshot()
        const out = await call('PATCH', `/api/admin/users/${dormant.id}`, caller, { disabled: false, password: NEW_PASSWORD })
        expect(out.status).toBe(403)
        expect(out.body.code).toBe('first_user_cli_only')
        expect(await snapshot()).toBe(before)
      })
    }
  }

  it('still refuses an agent token a credential on the issuing routes', async () => {
    const out = await call('POST', '/api/admin/tokens', FLEET, { name: 'minted', role: 'admin' })
    expect(isRefusal(out)).toBe(true)
  })
})

describe('without enforcement (the default)', () => {
  beforeEach(() => { flags.enforce = false; notified.length = 0 })
  afterEach(() => { vi.restoreAllMocks() })

  /** As the app role the database refuses the write: a 403 with the fixed hint, a warning in the log, no new row. */
  async function expectCreatedOrRefusedByTheDatabase(run403: () => Promise<{ status: number; body: any }>): Promise<void> {
    const warn = vi.spyOn(logger, 'warn')
    const before = await snapshot()
    const out = await run403()
    if (APP_ROLE) {
      expect(out.status).toBe(403)
      expect(out.body).toEqual({ error: 'forbidden', hint: RLS_REFUSAL_HINT })
      expect(await snapshot()).toBe(before)
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'rls-refusal', sqlstate: '42501' }), expect.any(String))
    } else {
      expect(out.status).toBe(201)
      expect(await snapshot()).not.toBe(before)
    }
  }

  // The routes refuse neither of the two tokens. A global account is still not theirs to write under row-level security.
  for (const [who, caller] of [['the operator token', OPERATOR], ['the shared token', SHARED]] as Array<[string, Caller]>) {
    for (const path of ['/api/auth/users', '/api/admin/users']) {
      it(`answers ${who} creating a global account on POST ${path} with 201, or 403 where the database refuses`, async () => {
        await expectCreatedOrRefusedByTheDatabase(() => call('POST', path, caller, { username: 'second-admin', password: NEW_PASSWORD, role: 'admin' }))
      })
    }
  }

  it('lets the operator token create a user of the default tenant that is not an admin, as either role', async () => {
    const out = await call('POST', '/api/admin/users', OPERATOR, { username: 'viewer-d', password: NEW_PASSWORD, role: 'viewer', tenant_id: 'default' })
    expect(out.status).toBe(201)
    expect(await dbx.get('SELECT role, tenant_id FROM dashboard_users WHERE username = ?', 'viewer-d')).toEqual({ role: 'viewer', tenant_id: 'default' })
  })

  it('answers a fleet agent token on the device-key route with 201, or 403 and no new key where the database refuses', async () => {
    await expectCreatedOrRefusedByTheDatabase(() => call('POST', '/api/auth/device-keys', FLEET, { name: 'laptop' }))
  })

  // Only the database's refusal becomes a 403. Every other fault leaves the route as it was and ends up a 500.
  const OTHER_FAULTS: Array<[string, string, object, string]> = [
    ['/api/auth/users', 'ALTER TABLE dashboard_users RENAME COLUMN password_hash TO password_hash_gone', { username: 'x-user', password: NEW_PASSWORD }, '42703'],
    ['/api/admin/users', 'ALTER TABLE dashboard_users RENAME COLUMN password_hash TO password_hash_gone', { username: 'x-user', password: NEW_PASSWORD, role: 'admin' }, '42703'],
    ['/api/auth/device-keys', 'ALTER TABLE device_keys RENAME COLUMN name TO name_gone', { name: 'laptop' }, '42703'],
  ]
  for (const [path, ddl, body, code] of OTHER_FAULTS) {
    it(`does not turn another database fault on POST ${path} into a 403`, async () => {
      await testDdl(dbx, ddl)
      await expect(call('POST', path, OPERATOR, body)).rejects.toMatchObject({ code })
    })
  }

  for (const route of USER_ROUTES) {
    it(`refuses the fleet_agent role on ${route.name} with the switch off, even when the token names no agent`, async () => {
      const before = await snapshot()
      const out = await run(route, { ...FLEET, tokenAgentId: undefined })
      expect(out.status).toBe(403)
      expect(out.body.code).toBe('agent_token_forbidden')
      expect(await snapshot()).toBe(before)
    })
  }

  // A user row-level security lets the token's tenant context write: without the route's own refusal the hash
  // would change here, so the cell reads the hash, the journal and the notification, not only the status.
  it('refuses the main agent token a password reset before anything is written', async () => {
    await makeUser('dagent', 'agent', 'default')
    const before = await snapshot()
    const out = await call('POST', '/api/auth/password', MAIN, { username: 'dagent', new_password: NEW_PASSWORD })
    expect(out.status).toBe(403)
    expect(out.body.code).toBe('agent_token_forbidden')
    expect(await snapshot()).toBe(before)
    expect(await dbx.all("SELECT key FROM config_change_log WHERE key = 'security.break_glass_password_reset'")).toEqual([])
    expect(notified).toEqual([])
    expect(await dbx.all("SELECT agent_id, entity_id FROM agent_audit_log WHERE action = 'security.agent_token_forbidden'")).toEqual([
      { agent_id: 'main-token', entity_id: 'auth.password.reset' },
    ])
  })

  it("keeps the operator token's break-glass reset, journalled and announced", async () => {
    await makeUser('dagent', 'agent', 'default')
    const before = await snapshot()
    expect((await call('POST', '/api/auth/password', OPERATOR, { username: 'dagent', new_password: NEW_PASSWORD })).status).toBe(200)
    expect(await snapshot()).not.toBe(before)
    expect((await dbx.all("SELECT new_value FROM config_change_log WHERE key = 'security.break_glass_password_reset'"))).toEqual([{ new_value: 'dagent' }])
    expect(notified).toHaveLength(1)
  })

  for (const route of [...USER_ROUTES, ...ISSUE_ROUTES]) {
    it(`gives nobody the session-only refusal on ${route.name}`, async () => {
      for (const caller of [MAIN, FLEET, SHARED, OPERATOR, DEVICE]) {
        const out = await run(route, caller)
        expect(out.body?.code).not.toBe('human_session_required')
      }
    })
  }

  it('keeps the main agent token away from user management (refused, nothing changes) and still lets it mint a token', async () => {
    const before = await snapshot()
    expect((await call('POST', '/api/auth/users', MAIN, { username: 'newuser', password: NEW_PASSWORD })).status).toBe(403)
    expect((await call('POST', '/api/auth/password', MAIN, { username: 'owner', new_password: NEW_PASSWORD })).status).toBe(403)
    expect((await call('POST', '/api/admin/users', MAIN, { username: 'newadmin', password: NEW_PASSWORD, role: 'admin' })).status).toBe(403)
    expect((await call('PATCH', `/api/admin/users/${ids.tagent}`, MAIN, { password: NEW_PASSWORD })).status).toBe(403)
    expect((await call('DELETE', `/api/admin/users/${ids.tagent}`, MAIN)).status).toBe(403)
    expect(await snapshot()).toBe(before)
    expect((await call('POST', '/api/admin/tokens', MAIN, { name: 'minted', role: 'admin' })).status).toBe(201)
    expect((await call('POST', '/api/admin/browser-enroll-codes', MAIN, {})).status).toBe(201)
    expect((await call('POST', '/api/auth/device-keys', MAIN, { name: 'laptop' })).status).toBe(201)
    expect(await dbx.get("SELECT COUNT(*) AS n FROM agent_audit_log WHERE action = 'security.human_session_required'")).toEqual({ n: 0 })
  })
})
