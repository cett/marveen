// E2-b (migration 0012) through the REAL writers, against real PostgreSQL with forced row-level security (the backend booted as the
// APP role): the cells of control-plane-writers.pg.test.ts pin the policy and the trigger with raw statements, these pin that every
// legitimate writer of an approval still works under them and that the route refuses what the database now refuses.
//
// The decision (PATCH /api/approvals/:id) is a tenant admin bearer or a global admin session through the named job
// `approval-decide`; the timeout sweeper is a system job; the tenant delete runs in an admin context; the request and the
// consume are written by the requesting agent's own context. A fleet_agent token never decides. Neutral fixtures only.
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { answerRlsRefusal } from '../../web/rls-refusal-response.js'
import { tryHandleApprovals } from '../../web/routes/approvals.js'
import type { RouteContext } from '../../web/routes/types.js'
import { createApproval, expireTimedOutApprovals, recordApprovalEvent, useUpApproval } from '../../db/vault.js'
import { deleteTenant } from '../../db/observability.js'

let db: PgTestDb
beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})
afterAll(async () => { setBackend(null); await db.close() })

beforeEach(async () => {
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-t1', 'Tenant 1', 1), ('tenant-t2', 'Tenant 2', 1) ON CONFLICT DO NOTHING")
})

interface Who { role: string; tenantId: string | null; kind: 'token' | 'session'; agentId?: string }
const TENANT_1_ADMIN: Who = { role: 'admin', tenantId: 'tenant-t1', kind: 'token' }
const GLOBAL_ADMIN_SESSION: Who = { role: 'admin', tenantId: null, kind: 'session' }
const FLEET_AGENT: Who = { role: 'fleet_agent', tenantId: 'tenant-t1', kind: 'token', agentId: 'agent-a' }

/** The real PATCH handler, inside the request opener the web server uses. */
async function patch(id: string, who: Who, status: string): Promise<{ status: number; body: any }> {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ status }))]), { method: 'PATCH', headers: {} })
  const out = { status: 200, body: {} as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = { raw: String(b) } } },
    setHeader() {}, headersSent: false,
  } as never
  const url = new URL(`http://localhost:3420/api/approvals/${id}`)
  const ctx = {
    req, res, path: url.pathname, method: 'PATCH', url, role: who.role, tenantId: who.tenantId ?? undefined, tokenAgentId: who.agentId,
    auth: who.kind === 'token' ? { kind: 'token', tokenName: 'probe-token' } : { kind: 'session', user: 'user-admin' },
  } as unknown as RouteContext
  try {
    await runAsRequest({ authenticated: true, role: who.role, agentId: who.role === 'fleet_agent' ? who.agentId : undefined, tenantId: who.tenantId }, () => tryHandleApprovals(ctx))
  } catch (err) {
    if (!answerRlsRefusal(err, res, 'PATCH', url.pathname)) { out.status = 500; out.body = { error: 'internal_error', message: String(err) } }
  }
  return out
}

const nextId = () => `ap-${randomBytes(4).toString('hex')}`
async function seed(tenant: string, cols: Record<string, unknown> = {}, status = 'pending'): Promise<string> {
  const id = nextId()
  const names = ['id', 'agent_id', 'category', 'action_description', 'status', 'requested_at', 'tenant_id', ...Object.keys(cols)]
  const values = [id, 'agent-a', 'probe', 'probe', status, 1, tenant, ...Object.values(cols)]
  await db.pool.query(`INSERT INTO approvals (${names.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')})`, values)
  return id
}
const row = async (id: string) => (await db.pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0]

describe('PATCH /api/approvals/:id decides through the named job: the trigger lets the decision pass', () => {
  it.each(['approved', 'rejected', 'timeout'])('a tenant admin bearer decides an approval of its own tenant: %s', async (status) => {
    const id = await seed('tenant-t1')
    const r = await patch(id, TENANT_1_ADMIN, status)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await row(id)).toMatchObject({ status, resolved_by: 'probe-token', resolved_via: 'bearer' })
  })

  it.each(['approved', 'rejected', 'timeout'])('a global admin session decides an approval of any tenant: %s', async (status) => {
    const id = await seed('tenant-t2')
    const r = await patch(id, GLOBAL_ADMIN_SESSION, status)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await row(id)).toMatchObject({ status, resolved_by: 'user-admin', resolved_via: 'dashboard_session', tenant_id: 'tenant-t2' })
  })

  it('a decision sets resolved_at and keeps the steering columns of the row (the trigger sees the job as privileged, and only that)', async () => {
    const id = await seed('tenant-t1', { content_hash: 'h1', human_only: 0, timeout_at: 4102444800 })
    expect((await patch(id, TENANT_1_ADMIN, 'approved')).status).toBe(200)
    expect(await row(id)).toMatchObject({ status: 'approved', content_hash: 'h1', human_only: 0, timeout_at: 4102444800 })
    expect(Number((await row(id)).resolved_at)).toBeGreaterThan(0)
  })

  it('a fleet_agent token is refused at the route (403) and the approval stays pending', async () => {
    const id = await seed('tenant-t1')
    const r = await patch(id, FLEET_AGENT, 'approved')
    expect(r.status).toBe(403)
    expect(await row(id)).toMatchObject({ status: 'pending', resolved_via: null, resolved_by: null })
  })

  it('a tenant-t1 admin deciding a tenant-t2 approval: 404, the row is unchanged', async () => {
    const id = await seed('tenant-t2')
    const before = await row(id)
    const r = await patch(id, TENANT_1_ADMIN, 'approved')
    expect(r.status).toBe(404)
    expect(await row(id)).toEqual(before)
  })

  it('a second decision of the same approval: 409, the first decision stays', async () => {
    const id = await seed('tenant-t1')
    expect((await patch(id, TENANT_1_ADMIN, 'rejected')).status).toBe(200)
    expect((await patch(id, TENANT_1_ADMIN, 'approved')).status).toBe(409)
    expect(await row(id)).toMatchObject({ status: 'rejected' })
  })
})

describe('the other writers of an approval', () => {
  it('the request: an agent context and a tenant context create a pending approval through createApproval', async () => {
    for (const open of [<T,>(fn: () => T) => runAs.agent('agent-a', 'tenant-t1', fn), <T,>(fn: () => T) => runAs.tenant('tenant-t1', fn)]) {
      const id = nextId()
      await open(() => createApproval({ id, agent_id: 'agent-a', category: 'probe', action_description: 'probe', tenant_id: 'tenant-t1', content_hash: 'h1' }))
      expect(await row(id)).toMatchObject({ status: 'pending', tenant_id: 'tenant-t1', resolved_via: null })
    }
  })

  it('the consume: the requesting agent uses up an approved row through useUpApproval (consumed_* only), the decision stays', async () => {
    const now = Math.floor(Date.now() / 1000)
    const id = await seed('tenant-t1', { content_hash: 'h1', resolved_via: 'dashboard_session', resolved_by: 'person-a', resolved_at: now }, 'approved')
    const used = await runAs.agent('agent-a', 'tenant-t1', () => useUpApproval(id, { content_hash: 'h1', principal: 'agent-a', tenant_id: 'tenant-t1', window_s: 600 }, now, 'ref-a', true))
    expect(used).toBe(true)
    expect(await row(id)).toMatchObject({ status: 'approved', consumed_by: 'agent-a', consumed_ref: 'ref-a', used_ref: 'ref-a', resolved_by: 'person-a', resolved_via: 'dashboard_session' })
  })

  it('the journal: approval_events rows are written by an agent context and a tenant context (the table is not touched by this migration)', async () => {
    const id = await seed('tenant-t1')
    for (const open of [<T,>(fn: () => T) => runAs.agent('agent-a', 'tenant-t1', fn), <T,>(fn: () => T) => runAs.tenant('tenant-t1', fn)]) {
      await open(() => recordApprovalEvent({ approval_id: id, tenant_id: 'tenant-t1', event: 'consume_refused', reason: 'probe', actor: 'agent-a' }))
    }
    expect(Number((await db.pool.query('SELECT COUNT(*) AS n FROM approval_events WHERE approval_id = $1', [id])).rows[0].n)).toBe(2)
  })

  it('the timeout sweeper (a system job) flips a due row and leaves a row that is not due', async () => {
    const due = await seed('tenant-t1', { timeout_at: 2 })
    const later = await seed('tenant-t1', { timeout_at: 4102444800 })
    const n = await runAs.system('approval-timeout-sweeper', () => expireTimedOutApprovals())
    expect(n).toBeGreaterThanOrEqual(1)
    expect(await row(due)).toMatchObject({ status: 'timeout', resolved_by: 'system:timeout' })
    expect(await row(later)).toMatchObject({ status: 'pending' })
  })

  it('the sweep statement from a REQUEST context (an agent, a tenant) is refused (42501): only the job writes a timeout', async () => {
    const due = await seed('tenant-t1', { timeout_at: 2 })
    for (const open of [<T,>(fn: () => T) => runAs.agent('agent-a', 'tenant-t1', fn), <T,>(fn: () => T) => runAs.tenant('tenant-t1', fn)]) {
      await expect(open(() => expireTimedOutApprovals())).rejects.toMatchObject({ code: '42501' })
    }
    expect(await row(due)).toMatchObject({ status: 'pending', resolved_by: null })
  })

  it('the tenant delete (an admin context) rejects the pending approvals of the tenant and drops them', async () => {
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-t3', 'Tenant 3', 1) ON CONFLICT DO NOTHING")
    const id = await seed('tenant-t3')
    await runAs.admin('probe-delete', () => deleteTenant('tenant-t3'))
    expect(await row(id)).toBeUndefined()
  })
})
