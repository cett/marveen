// The pane stream outlives the request that was authorized, so it ends once the caller would no longer be let in
// (`npm run test:pg`). Real PostgreSQL with forced row-level security (app role), the real gate and route over HTTP;
// tmux is a stand-in that prints its arguments, so no real pane is read.
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { runAs } from '../../db/context.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { GATE_FILE_TOKEN, startGateServer, type GateServer, type GateStream } from '../helpers/gate-http-server.js'
import { SESSION_COOKIE_NAME } from '../../web/auth-gate.js'
import { createSession, _clearSessionCacheForTest } from '../../web/auth-sessions.js'
import { createDeviceKey } from '../../web/auth-device-keys.js'
import { tryHandleAdminB2b } from '../../web/routes/admin-b2b.js'
import { tryHandleAgentTerminal } from '../../web/routes/agent-terminal.js'

vi.mock('../../platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../platform.js')>()
  return { ...actual, resolveFromPath: (name: string) => (name === 'tmux' ? '/bin/echo' : actual.resolveFromPath(name)) }
})

type Headers = Record<string, string>

let db: PgTestDb
let gate: GateServer
const q = (sql: string, p: unknown[] = []) => db.pool.query(sql, p)
const PANE = `/api/v1/agents/${MAIN_AGENT_ID}/pane/stream`
// longer than two frames of the stream (700 ms each)
const TWO_FRAMES_MS = 1_600

beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx())
  gate = await startGateServer([tryHandleAdminB2b, tryHandleAgentTerminal])
})
afterAll(async () => {
  await gate.close()
  setBackend(null)
  await db.close()
})
beforeEach(async () => {
  _clearSessionCacheForTest()
  await q('DELETE FROM auth_sessions')
  await q('DELETE FROM dashboard_users')
  await q('DELETE FROM api_tokens')
  await q('DELETE FROM device_keys')
  await q("DELETE FROM tenants WHERE id <> 'default'")
  await q("INSERT INTO tenants (id, display_name, created_at) VALUES ('default','Default',1) ON CONFLICT DO NOTHING")
  await q("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-a','Tenant A',1)")
})

async function user(name: string, role: string, tenantId: string | null): Promise<number> {
  const r = await q(`INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, role, tenant_id)
    VALUES ($1,'x',1,1,$2,$3) RETURNING id`, [name, role, tenantId])
  return Number(r.rows[0].id)
}
async function sessionFor(username: string, role: string, tenantId: string | null): Promise<Headers> {
  const id = await user(username, role, tenantId)
  const value = await runAs.system('boot-sequence', () => createSession({ userId: id, username }))
  return { cookie: `${SESSION_COOKIE_NAME}=${value}` }
}
async function apiToken(): Promise<Headers> {
  await q('INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES ($1,$2,$3,$4,1)',
    [createHash('sha256').update('test-token').digest('hex'), 'name-a', 'agent', 'tenant-a'])
  return { authorization: 'Bearer test-token' }
}
async function deviceKey(): Promise<Headers> {
  const minted = await runAs.system('boot-sequence', () => createDeviceKey('device-a'))
  await q("UPDATE device_keys SET tenant_id = 'tenant-a' WHERE id = $1", [minted.id])
  return { authorization: `Bearer ${minted.key}` }
}

async function disableTenant(): Promise<void> {
  const admin = await sessionFor('user-admin', 'admin', null)
  expect((await gate.call('PATCH', '/api/v1/admin/tenants/tenant-a', admin, { disabled: true })).status).toBe(200)
}

async function openStream(headers: Headers): Promise<GateStream> {
  const stream = await gate.open(PANE, headers)
  expect(stream.status).toBe(200)
  await vi.waitFor(() => expect(stream.received()).toContain('data: '), { timeout: 5000 })
  return stream
}
const hasEnded = (stream: GateStream) => vi.waitFor(() => expect(stream.ended()).toBe(true), { timeout: 5000 })
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('an open pane stream of a tenant', () => {
  it.each([['api token', apiToken], ['browser session', () => sessionFor('user-a', 'agent', 'tenant-a')], ['device key', deviceKey]] as const)(
    '%s: ends once the tenant is disabled, and does not reopen', async (_label, make) => {
      const headers = await make()
      const stream = await openStream(headers)
      await disableTenant()
      await hasEnded(stream)
      expect((await gate.open(PANE, headers)).status).toBe(401)
    })

  it.each([
    ['the user is disabled', 'UPDATE dashboard_users SET disabled = 1 WHERE username = \'user-a\''],
    ['the user is deleted', 'DELETE FROM dashboard_users WHERE username = \'user-a\''],
    ['the session is revoked', 'DELETE FROM auth_sessions'],
  ])('ends once %s', async (_label, sql) => {
    const stream = await openStream(await sessionFor('user-a', 'agent', 'tenant-a'))
    await q(sql)
    await hasEnded(stream)
  })

  it.each([
    ['the api token is revoked', apiToken, 'UPDATE api_tokens SET revoked_at = 2'],
    ['the api token expires', apiToken, 'UPDATE api_tokens SET expires_at = 2'],
    ['the api token row is gone', apiToken, 'DELETE FROM api_tokens'],
    ['the device key is revoked', deviceKey, 'DELETE FROM device_keys'],
    ['the device key expires', deviceKey, 'UPDATE device_keys SET expires_at = 2'],
  ] as const)('ends once %s', async (_label, make, sql) => {
    const stream = await openStream(await make())
    await q(sql)
    await hasEnded(stream)
  })

  // A rotated dashboard token is recorded as a revoked row of the token table.
  const revokeDashboardToken = () => q('INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, revoked_at) VALUES ($1,$2,$3,$4,1,2)',
    [createHash('sha256').update(GATE_FILE_TOKEN).digest('hex'), 'dashboard', 'admin', 'default'])

  it.each([['in the header', PANE, { authorization: `Bearer ${GATE_FILE_TOKEN}` }], ['as ?token=', `${PANE}?token=${GATE_FILE_TOKEN}`, {}]] as const)(
    'opened with the dashboard token %s: ends once that token is revoked', async (_label, path, headers) => {
      const stream = await gate.open(path, { ...headers })
      expect(stream.status).toBe(200)
      await vi.waitFor(() => expect(stream.received()).toContain('data: '), { timeout: 5000 })
      await revokeDashboardToken()
      await hasEnded(stream)
    })

  it('stays open for a global admin, the dashboard token and another token while a tenant is disabled', async () => {
    await q('INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES ($1,$2,$3,$4,1)',
      [createHash('sha256').update('admin-token').digest('hex'), 'name-g', 'admin', 'default'])
    const admin = await openStream(await sessionFor('user-g', 'admin', null))
    const file = await openStream({ authorization: `Bearer ${GATE_FILE_TOKEN}` })
    const registered = await openStream({ authorization: 'Bearer admin-token' })
    await disableTenant()
    await wait(TWO_FRAMES_MS)
    expect([admin.ended(), file.ended(), registered.ended()]).toEqual([false, false, false])
    admin.close()
    file.close()
    registered.close()
  })

  it('does not keep the session it was opened with alive', async () => {
    const stream = await openStream(await sessionFor('user-a', 'agent', 'tenant-a'))
    const idleSince = Math.floor(Date.now() / 1000) - 3600
    await q('UPDATE auth_sessions SET last_seen_at = $1', [idleSince])
    await wait(TWO_FRAMES_MS)
    expect(Number((await q('SELECT last_seen_at FROM auth_sessions')).rows[0].last_seen_at)).toBe(idleSince)
    stream.close()
  })
})
