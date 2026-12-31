// A disabled tenant is refused on every credential that acts for it, and gets everything back on re-enable
// (`npm run test:pg`). Real PostgreSQL with forced row-level security (app role), the real gate over HTTP
// (helpers/gate-http-server.ts), the tenant disabled through the real admin route.
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { setTenantAgentAvailability } from '../../db.js'
import { runAs } from '../../db/context.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { GATE_FILE_TOKEN, startGateServer, type GateServer } from '../helpers/gate-http-server.js'
import { SESSION_COOKIE_NAME } from '../../web/auth-gate.js'
import { createSession, _clearSessionCacheForTest } from '../../web/auth-sessions.js'
import { createDeviceKey } from '../../web/auth-device-keys.js'
import { hashPassword } from '../../web/password-hash.js'
import { tryHandleAdminB2b } from '../../web/routes/admin-b2b.js'
import { tryHandleAuth } from '../../web/routes/auth.js'
import { tryHandleMemories } from '../../web/routes/memories.js'

type Headers = Record<string, string>

let db: PgTestDb
let gate: GateServer
const q = (sql: string, p: unknown[] = []) => db.pool.query(sql, p)

beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx())
  gate = await startGateServer([tryHandleAuth, tryHandleAdminB2b, tryHandleMemories])
})
afterAll(async () => {
  await gate.close()
  setBackend(null)
  await db.close()
})
beforeEach(async () => {
  _clearSessionCacheForTest()
  gate.setMode('enforce')
  await q('DELETE FROM auth_sessions')
  await q('DELETE FROM dashboard_users')
  await q('DELETE FROM api_tokens')
  await q('DELETE FROM device_keys')
  await q('DELETE FROM memories')
  await q('DELETE FROM tenant_agent_availability')
  await q('DELETE FROM agent_tenant_context')
  await q("DELETE FROM tenants WHERE id <> 'default'")
  await q("INSERT INTO tenants (id, display_name, created_at) VALUES ('default','Default',1) ON CONFLICT DO NOTHING")
  await q("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-a','Tenant A',1), ('tenant-b','Tenant B',1)")
  await q("UPDATE tenants SET main_agent_id = 'agent-main-a' WHERE id = 'tenant-a'")
  await serve('tenant-a', 'agent-a')
})

const serve = (tenantId: string, agentId: string) =>
  q('INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES ($1,$2,1)', [tenantId, agentId])

async function user(name: string, role: string, tenantId: string | null, password?: string): Promise<number> {
  const hash = password ? await hashPassword(password) : 'x'
  const r = await q(`INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, role, tenant_id)
    VALUES ($1,$2,1,1,$3,$4) RETURNING id`, [name, hash, role, tenantId])
  return Number(r.rows[0].id)
}

async function sessionFor(username: string, role: string, tenantId: string | null): Promise<Headers> {
  const id = await user(username, role, tenantId)
  const value = await runAs.system('boot-sequence', () => createSession({ userId: id, username }))
  return { cookie: `${SESSION_COOKIE_NAME}=${value}` }
}

let tokenSeq = 0
async function token(role: string, tenantId: string, agentId: string | null = null): Promise<Headers> {
  const raw = `test-token-${++tokenSeq}`
  await q('INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, agent_id) VALUES ($1,$2,$3,$4,1,$5)',
    [createHash('sha256').update(raw).digest('hex'), `name-${tokenSeq}`, role, tenantId, agentId])
  return { authorization: `Bearer ${raw}` }
}
// A fleet_agent token stores no tenant of its own: the column keeps its default.
const fleetToken = (agentId: string) => token('fleet_agent', 'default', agentId)

async function deviceKey(tenantId: string): Promise<Headers> {
  const minted = await runAs.system('boot-sequence', () => createDeviceKey('device-a'))
  await q('UPDATE device_keys SET tenant_id = $1 WHERE id = $2', [tenantId, minted.id])
  return { authorization: `Bearer ${minted.key}` }
}

async function setDisabled(tenantId: string, disabled: boolean): Promise<void> {
  const admin = await sessionFor(`user-admin-${++tokenSeq}`, 'admin', null)
  expect((await gate.call('PATCH', `/api/v1/admin/tenants/${tenantId}`, admin, { disabled })).status).toBe(200)
}

const read = (h: Headers) => gate.call('GET', '/api/v1/memories', h)
const write = (h: Headers, agentId = 'agent-a') => gate.call('POST', '/api/v1/memories', h, { content: 'probe note', agent_id: agentId })
const stored = async (): Promise<string> =>
  (await q('SELECT tenant_id, count(*)::int AS n FROM memories GROUP BY tenant_id ORDER BY tenant_id')).rows
    .map((r: { tenant_id: string; n: number }) => `${r.tenant_id}:${r.n}`).join(',')

// label, credential of tenant-a, the agent its writes name, may it write while enabled
const credentials: Array<[string, () => Promise<Headers>, string, boolean]> = [
  ['api token, role agent', () => token('agent', 'tenant-a'), 'agent-a', true],
  ['api token, role read_only', () => token('read_only', 'tenant-a'), 'agent-a', false],
  ['api token, role viewer', () => token('viewer', 'tenant-a'), 'agent-a', false],
  ['fleet_agent token of an enabled agent', () => fleetToken('agent-a'), 'agent-a', true],
  ['fleet_agent token of the tenant main agent', () => fleetToken('agent-main-a'), 'agent-main-a', true],
  ['browser session', () => sessionFor('user-a', 'agent', 'tenant-a'), 'agent-a', true],
  ['device key', () => deviceKey('tenant-a'), 'agent-a', false],
]

describe('a disabled tenant is refused, and gets back in once re-enabled', () => {
  const cells = credentials.flatMap((c) => (['enforce', 'shadow'] as const).map((mode) => [c[0], mode, c[1], c[2], c[3]] as const))

  it.each(cells)('%s, RBAC %s', async (_label, mode, make, agentId, writes) => {
    const headers = await make()
    gate.setMode(mode)
    expect((await read(headers)).status).toBe(200)
    if (writes) expect((await write(headers, agentId)).status).toBe(200)

    await setDisabled('tenant-a', true)
    const before = await stored()
    expect((await read(headers)).status).toBe(401)
    expect((await write(headers, agentId)).status).toBe(401)
    // neither in its own tenant nor in 'default'
    expect(await stored()).toBe(before)

    await setDisabled('tenant-a', false)
    expect((await read(headers)).status).toBe(200)
    if (writes) expect((await write(headers, agentId)).status).toBe(200)
  })
})

describe('what a disabled tenant does not take with it', () => {
  it('the dashboard token, a global admin session and another tenant', async () => {
    const other = await token('agent', 'tenant-b')
    const admin = await sessionFor('user-b', 'admin', null)
    await setDisabled('tenant-a', true)
    expect((await read({ authorization: `Bearer ${GATE_FILE_TOKEN}` })).status).toBe(200)
    expect((await read(admin)).status).toBe(200)
    expect((await read(other)).status).toBe(200)
  })

  it('a main agent that also serves default keeps acting in default', async () => {
    await serve('default', 'agent-main-a')
    const headers = await fleetToken('agent-main-a')
    await setDisabled('tenant-a', true)
    expect((await write(headers, 'agent-main-a')).status).toBe(200)
    expect(await stored()).toBe('default:1')
  })

  it('a main agent that also serves another tenant keeps acting there', async () => {
    await serve('tenant-b', 'agent-main-a')
    await setDisabled('tenant-a', true)
    const headers = await fleetToken('agent-main-a')
    expect((await write(headers, 'agent-main-a')).status).toBe(200)
    expect(await stored()).toBe('tenant-b:1')
  })

  it("the fleet's main agent is not locked out when it is set as a disabled tenant's main agent", async () => {
    await q("UPDATE tenants SET main_agent_id = $1 WHERE id = 'tenant-a'", [MAIN_AGENT_ID])
    const headers = await fleetToken(MAIN_AGENT_ID)
    await setDisabled('tenant-a', true)
    expect((await read(headers)).status).toBe(200)
  })

  it("an agent of a disabled tenant with a 'default' context row is refused like the rest of its tenant", async () => {
    const headers = await fleetToken('agent-a')
    await setDisabled('tenant-a', true)
    await q("INSERT INTO agent_tenant_context (agent_id, tenant_id, status) VALUES ('agent-a', 'default', 'default')")
    expect((await write(headers)).status).toBe(401)
    expect(await stored()).toBe('')
  })

  it("the same row leaves an agent in 'default' that also serves an enabled tenant", async () => {
    await serve('tenant-b', 'agent-a')
    const headers = await fleetToken('agent-a')
    await setDisabled('tenant-a', true)
    await q("INSERT INTO agent_tenant_context (agent_id, tenant_id, status) VALUES ('agent-a', 'default', 'default')")
    expect((await write(headers)).status).toBe(200)
    expect(await stored()).toBe('default:1')
  })

  it("the fleet's main agent enabled for that one tenant only: disabled and switched off alike", async () => {
    await serve('tenant-a', MAIN_AGENT_ID)
    const headers = await fleetToken(MAIN_AGENT_ID)
    await setDisabled('tenant-a', true)
    expect((await read(headers)).status).toBe(200)
    expect((await write(headers, MAIN_AGENT_ID)).status).toBe(200)

    await setDisabled('tenant-a', false)
    await runAs.system('boot-sequence', () => setTenantAgentAvailability('tenant-a', MAIN_AGENT_ID, false))
    expect((await write(headers, MAIN_AGENT_ID)).status).toBe(200)
  })

  it('a fleet-internal agent with no tenant is untouched', async () => {
    const headers = await fleetToken('agent-internal')
    await setDisabled('tenant-a', true)
    expect((await read(headers)).status).toBe(200)
  })
})

describe('an agent taken off its tenant does not fall back to \'default\'', () => {
  const assign = (tenantId: string, agentId: string, enabled: boolean) =>
    runAs.system('boot-sequence', () => setTenantAgentAvailability(tenantId, agentId, enabled))

  it('it is refused, and gets back in once switched on again', async () => {
    const headers = await fleetToken('agent-a')
    await assign('tenant-a', 'agent-a', false)
    expect((await read(headers)).status).toBe(401)
    expect((await write(headers)).status).toBe(401)
    expect(await stored()).toBe('')

    await assign('tenant-a', 'agent-a', true)
    expect((await write(headers)).status).toBe(200)
    expect(await stored()).toBe('tenant-a:1')
  })

  it.each([
    ["given back to 'default' by its row", 'agent-a', () => assign('default', 'agent-a', true)],
    ['still the main agent of an enabled tenant', 'agent-a', () => q("UPDATE tenants SET main_agent_id = 'agent-a' WHERE id = 'tenant-b'")],
    ["the fleet's main agent", MAIN_AGENT_ID, async () => {}],
  ] as Array<[string, string, () => Promise<unknown>]>)('it works when it is %s', async (_label, agentId, keep) => {
    const headers = await fleetToken(agentId)
    await assign('tenant-a', agentId, false)
    await keep()
    expect((await write(headers, agentId)).status).toBe(200)
  })

  it('a fleet-internal agent that never had a tenant is untouched by it', async () => {
    const headers = await fleetToken('agent-internal')
    await assign('tenant-a', 'agent-a', false)
    expect((await write(headers, 'agent-internal')).status).toBe(200)
    expect(await stored()).toBe('default:1')
  })
})

describe('fail closed', () => {
  it('a tenant without a row is refused like a disabled one', async () => {
    expect((await read(await token('agent', 'tenant-ghost'))).status).toBe(401)
    expect((await read(await sessionFor('user-a', 'agent', 'tenant-ghost'))).status).toBe(401)
  })

  it('a tenant lookup that fails refuses, and the same credentials work once it answers again', async () => {
    const api = await token('agent', 'tenant-a')
    const session = await sessionFor('user-a', 'agent', 'tenant-a')
    const device = await deviceKey('tenant-a')
    await q('ALTER TABLE tenants RENAME TO tenants_unreachable')
    try {
      for (const headers of [api, session, device]) expect((await read(headers)).status).toBe(401)
      // control: a credential that names no tenant does not depend on the lookup
      expect((await read({ authorization: `Bearer ${GATE_FILE_TOKEN}` })).status).toBe(200)
    } finally {
      await q('ALTER TABLE tenants_unreachable RENAME TO tenants')
    }
    for (const headers of [api, session, device]) expect((await read(headers)).status).toBe(200)
  })
})

describe('login', () => {
  const login = (username: string, password: string) => gate.call('POST', '/api/v1/auth/login', {}, { username, password })

  it('a user of a disabled tenant gets the answer of a wrong password, and logs in again after re-enable', async () => {
    await user('user-login-a', 'agent', 'tenant-a', 'correct-password-1')
    expect((await login('user-login-a', 'correct-password-1')).status).toBe(200)
    const wrong = await login('user-login-a', 'wrong-password-1')
    await setDisabled('tenant-a', true)
    await q('DELETE FROM auth_sessions')
    const refused = await login('user-login-a', 'correct-password-1')
    expect(refused).toEqual(wrong)
    expect(refused.status).toBe(401)
    expect((await q('SELECT 1 FROM auth_sessions')).rowCount).toBe(0)
    await setDisabled('tenant-a', false)
    expect((await login('user-login-a', 'correct-password-1')).status).toBe(200)
  })

  it('a global account logs in while a tenant is disabled', async () => {
    await user('user-login-g', 'admin', null, 'correct-password-2')
    await setDisabled('tenant-a', true)
    expect((await login('user-login-g', 'correct-password-2')).status).toBe(200)
  })
})
