// The credentials of a DELETED tenant's agents must not turn into credentials of 'default' (`npm run test:pg`).
// Real PostgreSQL with forced row-level security (app role), the real gate over HTTP (helpers/gate-http-server.ts),
// the tenant deleted through the real admin route. Neutral fixtures; the keychain is stubbed.
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { runAs } from '../../db/context.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { GATE_FILE_TOKEN, startGateServer, type GateServer } from '../helpers/gate-http-server.js'
import { SESSION_COOKIE_NAME } from '../../web/auth-gate.js'
import { createSession, _clearSessionCacheForTest } from '../../web/auth-sessions.js'
import { createDeviceKey } from '../../web/auth-device-keys.js'
import { tryHandleAdminB2b } from '../../web/routes/admin-b2b.js'
import { tryHandleMemories } from '../../web/routes/memories.js'
import { setTenantAgentAvailability, updateTenant } from '../../db.js'

vi.mock('../../web/keychain.js', () => ({
  isKeychainAvailable: () => false,
  keychainStore: () => { throw new Error('keychain stubbed in this test') },
  keychainRetrieve: () => null,
  keychainRetrieveStatus: () => ({ status: 'unavailable' }),
  keychainDelete: () => false,
  KeychainIsolatedError: class extends Error {},
}))

type Headers = Record<string, string>

let db: PgTestDb
let gate: GateServer
const q = (sql: string, p: unknown[] = []) => db.pool.query(sql, p)

beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx())
  gate = await startGateServer([tryHandleAdminB2b, tryHandleMemories])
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
  // a row of 'default' that no credential of tenant-a may ever see
  expect((await write({ authorization: `Bearer ${GATE_FILE_TOKEN}` }, 'agent-internal', 'default-only note')).status).toBe(200)
})

const serve = (tenantId: string, agentId: string) =>
  q('INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES ($1,$2,1)', [tenantId, agentId])

async function sessionFor(username: string, role: string, tenantId: string | null): Promise<Headers> {
  const r = await q(`INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, role, tenant_id)
    VALUES ($1,'x',1,1,$2,$3) RETURNING id`, [username, role, tenantId])
  const value = await runAs.system('boot-sequence', () => createSession({ userId: Number(r.rows[0].id), username }))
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

const read = (h: Headers) => gate.call('GET', '/api/v1/memories', h)
function write(h: Headers, agentId: string, content = 'probe note') {
  return gate.call('POST', '/api/v1/memories', h, { content, agent_id: agentId })
}
const stored = async (): Promise<string> =>
  (await q('SELECT tenant_id, count(*)::int AS n FROM memories GROUP BY tenant_id ORDER BY tenant_id')).rows
    .map((r: { tenant_id: string; n: number }) => `${r.tenant_id}:${r.n}`).join(',')

async function deleteTenantA(): Promise<void> {
  const admin = await sessionFor(`user-admin-${++tokenSeq}`, 'admin', null)
  expect((await gate.call('DELETE', '/api/v1/admin/tenants/tenant-a', admin)).status).toBe(200)
}

/** What the credential gets after the delete: the two answers, whether the default row leaked, what was written. */
async function probe(headers: Headers, agentId: string) {
  const r = await read(headers)
  const w = await write(headers, agentId)
  return { read: r.status, sawDefaultRow: r.body.includes('default-only note'), write: w.status, stored: await stored() }
}

const REFUSED = { read: 401, sawDefaultRow: false, write: 401, stored: 'default:1' }

describe("a deleted tenant's credentials do not fall back to 'default'", () => {
  it.each([
    ['fleet_agent token of an agent that served only this tenant', 'agent-a'],
    ['fleet_agent token of the tenant main agent', 'agent-main-a'],
  ])('%s', async (_label, agentId) => {
    const headers = await fleetToken(agentId)
    // control: before the delete it works in its own tenant and does not see 'default'
    expect((await read(headers)).body).not.toContain('default-only note')
    expect((await write(headers, agentId)).status).toBe(200)
    await deleteTenantA()
    expect(await probe(headers, agentId)).toEqual(REFUSED)
  })

  // refused while the switched-off row exists; the delete removes that row, which must not widen the access
  it('an agent that was switched off in the tenant before the delete stays refused', async () => {
    await q("INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES ('tenant-a','agent-off',0)")
    const headers = await fleetToken('agent-off')
    expect((await read(headers)).status).toBe(401)
    await deleteTenantA()
    expect(await probe(headers, 'agent-off')).toEqual(REFUSED)
  })

  it('an assignment to another tenant that is switched off does not keep the token', async () => {
    await q("INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES ('tenant-b','agent-a',0)")
    const headers = await fleetToken('agent-a')
    await deleteTenantA()
    expect(await probe(headers, 'agent-a')).toEqual(REFUSED)
  })

  it.each([
    ['tenant api token', () => token('agent', 'tenant-a')],
    ['browser session', () => sessionFor('user-a', 'agent', 'tenant-a')],
    ['device key', () => deviceKey('tenant-a')],
  ] as Array<[string, () => Promise<Headers>]>)('%s', async (_label, make) => {
    const headers = await make()
    expect((await read(headers)).status).toBe(200)
    await deleteTenantA()
    expect(await probe(headers, 'agent-a')).toEqual(REFUSED)
  })
})

describe('a revocation that fails takes the whole delete with it', () => {
  it('the tenant, its assignment and the agent token stay as they were', async () => {
    const headers = await fleetToken('agent-a')
    // the database refuses the one write that revokes a fleet_agent token
    await q(`CREATE FUNCTION test_refuse_revoke() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`)
    await q(`CREATE TRIGGER test_refuse_revoke BEFORE UPDATE OF revoked_at ON api_tokens FOR EACH ROW WHEN (OLD.role = 'fleet_agent') EXECUTE FUNCTION test_refuse_revoke()`)
    try {
      const admin = await sessionFor(`user-admin-${++tokenSeq}`, 'admin', null)
      expect((await gate.call('DELETE', '/api/v1/admin/tenants/tenant-a', admin)).status).toBe(500)
    } finally {
      await q('DROP TRIGGER test_refuse_revoke ON api_tokens')
      await q('DROP FUNCTION test_refuse_revoke()')
    }
    expect((await q("SELECT id FROM tenants WHERE id = 'tenant-a'")).rowCount).toBe(1)
    expect((await q("SELECT 1 FROM tenant_agent_availability WHERE tenant_id = 'tenant-a'")).rowCount).toBe(1)
    expect((await write(headers, 'agent-a', 'after the failed delete')).status).toBe(200)
    expect((await q("SELECT tenant_id FROM memories WHERE content = 'after the failed delete'")).rows).toEqual([{ tenant_id: 'tenant-a' }])
  })
})

describe('what the delete of a tenant does not take with it', () => {
  // label, the agent of the token, how it is tied beside tenant-a, where its write lands after the delete
  const keeps: Array<[string, string, () => Promise<unknown>, string]> = [
    ['an agent that also serves another tenant', 'agent-a', () => serve('tenant-b', 'agent-a'), 'tenant-b'],
    ["an agent that also serves 'default'", 'agent-a', () => serve('default', 'agent-a'), 'default'],
    ['a main agent that also serves another tenant', 'agent-main-a', () => serve('tenant-b', 'agent-main-a'), 'tenant-b'],
    ['a main agent that is the main agent of another tenant too', 'agent-main-a',
      () => q("UPDATE tenants SET main_agent_id = 'agent-main-a' WHERE id = 'tenant-b'"), 'tenant-b'],
    ['a fleet-internal agent with no tenant', 'agent-internal', async () => {}, 'default'],
    ["the fleet's main agent, set as the deleted tenant's main agent", MAIN_AGENT_ID,
      () => q("UPDATE tenants SET main_agent_id = $1 WHERE id = 'tenant-a'", [MAIN_AGENT_ID]), 'default'],
  ]

  it.each(keeps)('%s', async (_label, agentId, tie, landsIn) => {
    await tie()
    const headers = await fleetToken(agentId)
    await deleteTenantA()
    expect((await write(headers, agentId, 'after the delete')).status).toBe(200)
    expect((await q("SELECT tenant_id FROM memories WHERE content = 'after the delete'")).rows).toEqual([{ tenant_id: landsIn }])
  })

  // the other tenant is disabled, so its agent is refused now; the token must survive for the re-enable
  it.each([
    ['assigned to it', () => serve('tenant-b', 'agent-a')],
    ['its main agent', () => q("UPDATE tenants SET main_agent_id = 'agent-a' WHERE id = 'tenant-b'")],
  ] as Array<[string, () => Promise<unknown>]>)('an agent of a disabled tenant as well (%s) gets back in when that one is re-enabled', async (_label, tie) => {
    await tie()
    await q("UPDATE tenants SET disabled_at = 1 WHERE id = 'tenant-b'")
    const headers = await fleetToken('agent-a')
    await deleteTenantA()
    expect((await read(headers)).status).toBe(401)
    await q("UPDATE tenants SET disabled_at = NULL WHERE id = 'tenant-b'")
    expect((await write(headers, 'agent-a', 'after the re-enable')).status).toBe(200)
    expect((await q("SELECT tenant_id FROM memories WHERE content = 'after the re-enable'")).rows).toEqual([{ tenant_id: 'tenant-b' }])
  })

  it('an admin token that only carries the agent as a label (its scope is its own, not the agent\'s)', async () => {
    const headers = await token('admin', 'default', 'agent-a')
    await deleteTenantA()
    expect((await read(headers)).status).toBe(200)
  })

  it('the time of an earlier revocation', async () => {
    await fleetToken('agent-a')
    await q("UPDATE api_tokens SET revoked_at = 5 WHERE agent_id = 'agent-a'")
    await deleteTenantA()
    expect((await q("SELECT revoked_at::int AS at FROM api_tokens WHERE agent_id = 'agent-a'")).rows).toEqual([{ at: 5 }])
  })
})

const BARRIER = 7351

/** Resolves once `n` backends of this database are waiting on a lock. */
async function waiting(n: number): Promise<void> {
  for (let i = 0; i < 250; i++) {
    const r = await q("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")
    if (r.rows[0].n >= n) return
    await new Promise((done) => setTimeout(done, 20))
  }
  throw new Error(`fewer than ${n} backends are waiting on a lock`)
}

/**
 * Two writes that are open at the same time. A trigger makes every `event` statement on `table` wait for a lock this
 * function holds, so `first` is inside its transaction, uncommitted, when `second` starts. The lock is released only
 * once both are waiting: without it the two could run one after the other and the cell would prove nothing.
 */
async function overlap<A, B>(table: string, event: 'DELETE' | 'INSERT', first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  await q(`CREATE FUNCTION test_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${BARRIER}); RETURN NULL; END $$`)
  await q(`CREATE TRIGGER test_barrier AFTER ${event} ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION test_barrier()`)
  const holder = await db.pool.connect()
  try {
    await holder.query('SELECT pg_advisory_lock($1)', [BARRIER])
    const one = first()
    await waiting(1)
    const two = second()
    await waiting(2)
    await holder.query('SELECT pg_advisory_unlock($1)', [BARRIER])
    return await Promise.all([one, two])
  } finally {
    await holder.query('SELECT pg_advisory_unlock_all()')
    holder.release()
    await q(`DROP TRIGGER test_barrier ON ${table}`)
    await q('DROP FUNCTION test_barrier()')
  }
}

describe('a tenant delete that overlaps another write of the same bindings', () => {
  const del = async (tenantId: string): Promise<() => Promise<number>> => {
    const admin = await sessionFor(`user-admin-${++tokenSeq}`, 'admin', null)
    return async () => (await gate.call('DELETE', `/api/v1/admin/tenants/${tenantId}`, admin)).status
  }
  const bind = (tenantId: string, agentId: string, enabled: boolean) =>
    () => runAs.system('boot-sequence', () => setTenantAgentAvailability(tenantId, agentId, enabled))

  it('two deletes at once: the agent the two tenants shared is left refused', async () => {
    await serve('tenant-b', 'agent-a')
    const headers = await fleetToken('agent-a')
    const statuses = await overlap('tenant_agent_availability', 'DELETE', await del('tenant-a'), await del('tenant-b'))
    expect(statuses).toEqual([200, 200])
    expect(await probe(headers, 'agent-a')).toEqual(REFUSED)
  })

  it('a delete while the agent is being switched off in its other tenant', async () => {
    await serve('tenant-b', 'agent-a')
    const headers = await fleetToken('agent-a')
    const [, status] = await overlap('agent_tenant_context', 'DELETE', bind('tenant-b', 'agent-a', false), await del('tenant-a'))
    expect(status).toBe(200)
    expect(await probe(headers, 'agent-a')).toEqual(REFUSED)
  })

  it('a delete while another tenant is handing the agent\'s main agent role to someone else', async () => {
    await q("UPDATE tenants SET main_agent_id = 'agent-b' WHERE id = 'tenant-b'")
    await serve('tenant-a', 'agent-b')
    const headers = await fleetToken('agent-b')
    const hand = () => runAs.system('boot-sequence', () => updateTenant('tenant-b', { main_agent_id: 'agent-other' }))
    const [, status] = await overlap('agent_tenant_context', 'DELETE', hand, await del('tenant-a'))
    expect(status).toBe(200)
    expect(await probe(headers, 'agent-b')).toEqual(REFUSED)
  })

  it('a delete while a fleet-internal agent is being assigned to that tenant', async () => {
    const headers = await fleetToken('agent-new')
    const [, status] = await overlap('tenant_agent_availability', 'INSERT', bind('tenant-a', 'agent-new', true), await del('tenant-a'))
    expect(status).toBe(200)
    expect(await probe(headers, 'agent-new')).toEqual(REFUSED)
  })
})
