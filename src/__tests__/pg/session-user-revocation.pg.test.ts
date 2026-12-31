// An existing browser session of a disabled, deleted or re-created dashboard user must not get in (`npm run test:pg`).
// Real PostgreSQL with forced row-level security (app role), the real gate over HTTP (helpers/gate-http-server.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { runAs } from '../../db/context.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { GATE_FILE_TOKEN, startGateServer, type GateServer } from '../helpers/gate-http-server.js'
import { SESSION_COOKIE_NAME } from '../../web/auth-gate.js'
import { createSession, _clearSessionCacheForTest } from '../../web/auth-sessions.js'
import { tryHandleAdminB2b } from '../../web/routes/admin-b2b.js'
import { tryHandleMemories } from '../../web/routes/memories.js'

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
  await q("INSERT INTO tenants (id, display_name, created_at) VALUES ('default','Default',1), ('tenant-a','Tenant A',1) ON CONFLICT DO NOTHING")
})

async function user(name: string, role: string, tenantId: string | null): Promise<number> {
  const r = await q(`INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, role, tenant_id)
    VALUES ($1,'x',1,1,$2,$3) RETURNING id`, [name, role, tenantId])
  return Number(r.rows[0].id)
}

async function sessionFor(id: number, username: string): Promise<Record<string, string>> {
  const value = await runAs.system('boot-sequence', () => createSession({ userId: id, username }))
  return { cookie: `${SESSION_COOKIE_NAME}=${value}` }
}

const read = (h: Record<string, string>) => gate.call('GET', '/api/v1/memories', h)
const write = (h: Record<string, string>) => gate.call('POST', '/api/v1/memories', h, { content: 'probe note', agent_id: 'agent-a' })
const sessionRows = async (id: number) => Number((await q('SELECT count(*) AS n FROM auth_sessions WHERE user_id = $1', [id])).rows[0].n)

describe('the gate refuses a session without a live user row', () => {
  const gone: Array<[string, (id: number) => Promise<unknown>]> = [
    ['disabled', (id) => q('UPDATE dashboard_users SET disabled = 1 WHERE id = $1', [id])],
    // the rows stay behind on purpose: the gate has to hold without the revoke
    ['deleted', (id) => q('DELETE FROM dashboard_users WHERE id = $1', [id])],
    ['deleted and re-created as a global admin', async (id) => {
      await q('DELETE FROM dashboard_users WHERE id = $1', [id])
      await user('user-a', 'admin', null)
    }],
    ['renamed', (id) => q("UPDATE dashboard_users SET username = 'user-z' WHERE id = $1", [id])],
  ]
  const cells = gone.flatMap(([label, remove]) => (['enforce', 'shadow'] as const).map((mode) => [label, mode, remove] as const))

  it.each(cells)('%s user, RBAC %s: read and write answer 401', async (_label, mode, remove) => {
    const id = await user('user-a', 'agent', 'tenant-a')
    const cookie = await sessionFor(id, 'user-a')
    gate.setMode(mode)
    expect((await read(cookie)).status).toBe(200)
    await remove(id)
    expect((await read(cookie)).status).toBe(401)
    expect((await write(cookie)).status).toBe(401)
  })

  it('a dead cookie does not fall back to the dashboard token sent with it', async () => {
    const id = await user('user-a', 'agent', 'tenant-a')
    const cookie = await sessionFor(id, 'user-a')
    await q('UPDATE dashboard_users SET disabled = 1 WHERE id = $1', [id])
    expect((await read({ ...cookie, authorization: `Bearer ${GATE_FILE_TOKEN}` })).status).toBe(401)
    // control: the token on its own is untouched
    expect((await read({ authorization: `Bearer ${GATE_FILE_TOKEN}` })).status).toBe(200)
  })
})

describe('disabling or deleting a user drops its sessions', () => {
  it('PATCH disabled, then enabled again: the old cookie stays dead', async () => {
    const admin = await sessionFor(await user('user-admin', 'admin', null), 'user-admin')
    const id = await user('user-a', 'agent', 'tenant-a')
    const cookie = await sessionFor(id, 'user-a')
    expect((await gate.call('PATCH', `/api/v1/admin/users/${id}`, admin, { disabled: true })).status).toBe(200)
    expect(await sessionRows(id)).toBe(0)
    expect((await gate.call('PATCH', `/api/v1/admin/users/${id}`, admin, { disabled: false })).status).toBe(200)
    expect((await read(cookie)).status).toBe(401)
  })

  it('PATCH password by an admin: the sessions of that user are dead, the admin and other users stay', async () => {
    const admin = await sessionFor(await user('user-admin', 'admin', null), 'user-admin')
    const other = await sessionFor(await user('user-b', 'agent', 'tenant-a'), 'user-b')
    const id = await user('user-a', 'agent', 'tenant-a')
    const first = await sessionFor(id, 'user-a')
    const second = await sessionFor(id, 'user-a')
    expect((await read(first)).status).toBe(200)
    expect((await gate.call('PATCH', `/api/v1/admin/users/${id}`, admin, { password: 'new-password-1234' })).status).toBe(200)
    expect((await read(first)).status).toBe(401)
    expect((await read(second)).status).toBe(401)
    expect(await sessionRows(id)).toBe(0)
    expect((await read(other)).status).toBe(200)
    expect((await read(admin)).status).toBe(200)
  })

  it('PATCH of an admin\'s own password keeps the session that made it, and drops the others', async () => {
    const id = await user('user-admin', 'admin', null)
    const current = await sessionFor(id, 'user-admin')
    const forgotten = await sessionFor(id, 'user-admin')
    expect((await read(forgotten)).status).toBe(200)
    expect((await gate.call('PATCH', `/api/v1/admin/users/${id}`, current, { password: 'new-password-1234' })).status).toBe(200)
    expect((await read(forgotten)).status).toBe(401)
    expect((await read(current)).status).toBe(200)
  })

  it('a PATCH that changes neither the password nor the state signs nobody out', async () => {
    const admin = await sessionFor(await user('user-admin', 'admin', null), 'user-admin')
    const id = await user('user-a', 'agent', 'tenant-a')
    const cookie = await sessionFor(id, 'user-a')
    expect((await gate.call('PATCH', `/api/v1/admin/users/${id}`, admin, { display_name: 'User A' })).status).toBe(200)
    expect((await read(cookie)).status).toBe(200)
  })

  it('DELETE: no session row is left behind', async () => {
    const admin = await sessionFor(await user('user-admin', 'admin', null), 'user-admin')
    const id = await user('user-a', 'agent', 'tenant-a')
    await sessionFor(id, 'user-a')
    expect((await gate.call('DELETE', `/api/v1/admin/users/${id}`, admin)).status).toBe(200)
    expect(await sessionRows(id)).toBe(0)
  })
})
