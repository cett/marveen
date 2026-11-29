// POST /api/blackboard of a fleet agent about its OWN row, on PostgreSQL as the APP role (marveen_app: DML rights only, row-level
// security FORCEd), through the real request opener (runAsRequest). The SQLite cells cannot show it: a shared agent (enabled in
// two tenants) has a `_multi_` row that its own tenant context cannot see, and the availability read of resolveAgentTenant is
// narrowed to the context tenant too, so before the named system job `blackboard-own-row` the post was an HTTP 500 ("the row was
// removed twice while it was being written"). The ORACLE cell proves that the context alone cannot do it (the privilege is what
// makes the write work, not a vacuous pass), and the authorization cells prove that the privilege is bounded to the token's agent.
// Rows are inspected through the admin pool. Neutral fixtures only.
import { EventEmitter } from 'node:events'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { upsertBlackboard } from '../../db.js'
import { tryHandleBlackboard } from '../../web/routes/blackboard.js'
import type { RouteContext } from '../../web/routes/types.js'

const made: PgTestDb[] = []
afterEach(async () => { await closePgBackend() })
afterAll(async () => { for (const d of made) await d.close() })

/**
 * A backend booted as the app role over two tenants. agent-a is enabled for both (shared), agent-c for tenant-t1 only, agent-d for
 * none (a fleet agent with no availability row: the `default` tenant). agent-b is shared too (the "other agent" of the guard cells).
 */
async function bootedDb(): Promise<PgTestDb> {
  const db = await createPgTestDb()
  made.push(db)
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-t1', 'Tenant 1', 1), ('tenant-t2', 'Tenant 2', 1) ON CONFLICT DO NOTHING")
  await db.pool.query(`INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES
    ('tenant-t1', 'agent-a', 1), ('tenant-t2', 'agent-a', 1),
    ('tenant-t1', 'agent-b', 1), ('tenant-t2', 'agent-b', 1),
    ('tenant-t1', 'agent-c', 1), ('tenant-t1', 'agent-e', 1)`)
  await bootPgBackend({ url: db.appUrl })
  return db
}

interface Answer { status: number; body: { ok?: boolean; error?: string; row?: { agent_id: string; tenant_id: string; status: string; summary: string } } | undefined }

function routeCtx(body: unknown, role: string, tokenAgentId: string | undefined, tenantId: string | undefined, identityEnforced = false): { ctx: RouteContext; out: Answer } {
  const req = new EventEmitter() as unknown as RouteContext['req']
  Object.assign(req, { method: 'POST', headers: {}, destroy: () => {} })
  setImmediate(() => { (req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body))); (req as unknown as EventEmitter).emit('end') })
  const out: Answer = { status: 200, body: undefined }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) {
      if (!b) return
      try { out.body = JSON.parse(Buffer.isBuffer(b) ? b.toString('utf-8') : b) } catch { /* not json */ }
    },
  } as unknown as RouteContext['res']
  const url = new URL('http://localhost:3420/api/blackboard')
  return { ctx: { req, res, path: url.pathname, method: 'POST', url, role, tokenAgentId, tenantId, identityEnforced } as unknown as RouteContext, out }
}

/**
 * The route as the web server runs it: the request opener gives the agent context of the token's tenant. `enforced` is the
 * route context's TOKEN_IDENTITY_MODE flag (shadow = false, enforce = true); `trace` is the request's trace.
 */
async function post(body: unknown, agent: string, tenantId: string, opts: { enforced?: boolean; trace?: { traceId: string; spanId: string } } = {}): Promise<Answer> {
  const { ctx, out } = routeCtx(body, 'fleet_agent', agent, tenantId, opts.enforced ?? false)
  await runAsRequest({ authenticated: true, role: 'fleet_agent', agentId: agent, tenantId, trace: opts.trace }, () => tryHandleBlackboard(ctx))
  return out
}

/** An admin (global) token: no tenant, the request opener gives the unrestricted admin role. */
async function postAsAdmin(body: unknown): Promise<Answer> {
  const { ctx, out } = routeCtx(body, 'admin', undefined, undefined)
  await runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, () => tryHandleBlackboard(ctx))
  return out
}

const rows = async (db: PgTestDb) => (await db.pool.query('SELECT agent_id, tenant_id, status, summary FROM fleet_blackboard ORDER BY agent_id')).rows
const history = async (db: PgTestDb) => (await db.pool.query('SELECT agent_id, tenant_id, status, summary FROM fleet_blackboard_history ORDER BY id')).rows
const audit = async (db: PgTestDb) => (await db.pool.query("SELECT agent_id, action, tenant_id FROM agent_audit_log WHERE entity = 'blackboard' ORDER BY id")).rows

describe('a shared agent (two tenants) posts its own row with its own token', () => {
  it('the first post creates the `_multi_` row, the second updates it, a changed summary adds one history entry; the audit rows carry the CONTEXT tenant, not `_multi_`', async () => {
    const db = await bootedDb()
    const first = await post({ agent_id: 'agent-a', status: 'active', summary: 'step one' }, 'agent-a', 'tenant-t1')
    expect(first.status).toBe(200)
    expect(first.body?.row?.tenant_id).toBe('_multi_')
    expect((await post({ agent_id: 'agent-a', status: 'active', summary: 'step one' }, 'agent-a', 'tenant-t1')).status).toBe(200)
    expect((await post({ agent_id: 'agent-a', status: 'done', summary: 'step two' }, 'agent-a', 'tenant-t1')).status).toBe(200)
    expect(await rows(db)).toEqual([{ agent_id: 'agent-a', tenant_id: '_multi_', status: 'done', summary: 'step two' }])
    // history: the first post (new row) and the changed one; the identical second post adds nothing
    expect((await history(db)).map((h) => h.summary)).toEqual(['step one', 'step two'])
    expect(await audit(db)).toEqual([
      { agent_id: 'agent-a', action: 'create', tenant_id: 'tenant-t1' },
      { agent_id: 'agent-a', action: 'update', tenant_id: 'tenant-t1' },
      { agent_id: 'agent-a', action: 'update', tenant_id: 'tenant-t1' },
    ])
  })

  it('the production state: the `_multi_` row EXISTS already (written before, by the runner), the agent posts from tenant-t2 and the row is updated, not re-created', async () => {
    const db = await bootedDb()
    await runAs.system('test-seed', () => upsertBlackboard('agent-a', { status: 'done', summary: 'by the runner' }))
    expect(await rows(db)).toEqual([{ agent_id: 'agent-a', tenant_id: '_multi_', status: 'done', summary: 'by the runner' }])
    const answer = await post({ agent_id: 'agent-a', status: 'active', summary: 'by the agent' }, 'agent-a', 'tenant-t2')
    expect(answer.status).toBe(200)
    expect(await rows(db)).toEqual([{ agent_id: 'agent-a', tenant_id: '_multi_', status: 'active', summary: 'by the agent' }])
    expect((await audit(db)).map((a) => [a.action, a.tenant_id])).toEqual([['update', 'tenant-t2']])
  })

  it('the ORACLE: the same upsert in the agent context of its tenant (no job) fails with the old symptom, so the system job is what makes the write work', async () => {
    const db = await bootedDb()
    await runAs.system('test-seed', () => upsertBlackboard('agent-a', { status: 'done', summary: 'by the runner' }))
    await expect(runAs.agent('agent-a', 'tenant-t1', () => upsertBlackboard('agent-a', { status: 'active', summary: 'x' })))
      .rejects.toThrow(/removed twice/)
    expect(await rows(db)).toEqual([{ agent_id: 'agent-a', tenant_id: '_multi_', status: 'done', summary: 'by the runner' }])
  })
})

describe('the authorization decides before the privilege', () => {
  // The route's own guard (denyForeignAgent) answers 403 for a fleet_agent token naming another agent, whatever the TOKEN_IDENTITY_MODE
  // flag of the route context says: the cells run both modes. Without the guard the tenant check below it lets a foreign post
  // through under row-level security (a shared agent's row is invisible to the caller's tenant context, so the check could not
  // see it), and a forged row could be inserted for an agent that has none.
  for (const enforced of [false, true]) {
    const mode = enforced ? 'enforce' : 'shadow'

    it(`${mode}: a token of agent-a posting for the shared agent-b (which HAS a row) is 403 and nothing is written (row, history, audit unchanged)`, async () => {
      const db = await bootedDb()
      await runAs.system('test-seed', () => upsertBlackboard('agent-b', { status: 'done', summary: 'b state' }))
      const before = { rows: await rows(db), history: await history(db), audit: await audit(db) }
      expect((await post({ agent_id: 'agent-b', status: 'active', summary: 'forged' }, 'agent-a', 'tenant-t1', { enforced })).status).toBe(403)
      expect({ rows: await rows(db), history: await history(db), audit: await audit(db) }).toEqual(before)
    })

    it(`${mode}: a token of agent-a posting for an agent that has NO row (shared agent-b, a one-tenant agent of the same tenant, an unknown id) is 403 and no row appears`, async () => {
      const db = await bootedDb()
      for (const foreign of ['agent-b', 'agent-e', 'agent-new']) {
        const answer = await post({ agent_id: foreign, status: 'active', summary: 'forged' }, 'agent-a', 'tenant-t1', { enforced })
        expect(answer.status, foreign).toBe(403)
      }
      expect(await rows(db)).toEqual([])
      expect(await history(db)).toEqual([])
      expect(await audit(db)).toEqual([])
    })

    it(`${mode}: a one-tenant agent posting for another agent of ITS tenant is 403 too (the old tenant guard let this through)`, async () => {
      const db = await bootedDb()
      await runAs.system('test-seed', () => upsertBlackboard('agent-e', { status: 'done', summary: 'e state' }))
      const answer = await post({ agent_id: 'agent-e', status: 'active', summary: 'forged' }, 'agent-c', 'tenant-t1', { enforced })
      expect(answer.status).toBe(403)
      expect(await rows(db)).toEqual([{ agent_id: 'agent-e', tenant_id: 'tenant-t1', status: 'done', summary: 'e state' }])
    })
  }
})

describe('the trace of the request', () => {
  it('the audit row of an own-row post carries the trace id and span id of the request that posted (the job inherits the trace)', async () => {
    const db = await bootedDb()
    const trace = { traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', spanId: 'bbbbbbbbbbbbbbbb' }
    expect((await post({ agent_id: 'agent-a', status: 'active', summary: 'traced' }, 'agent-a', 'tenant-t1', { trace })).status).toBe(200)
    const audited = (await db.pool.query("SELECT trace_id, span_id FROM agent_audit_log WHERE entity = 'blackboard'")).rows
    expect(audited).toEqual([{ trace_id: trace.traceId, span_id: trace.spanId }])
  })
})

describe('other agents and other callers are unchanged', () => {
  it('an agent that serves ONE tenant: the row carries that tenant; an agent with no availability row: `default`', async () => {
    const db = await bootedDb()
    expect((await post({ agent_id: 'agent-c', status: 'active', summary: 'c' }, 'agent-c', 'tenant-t1')).body?.row?.tenant_id).toBe('tenant-t1')
    expect((await post({ agent_id: 'agent-d', status: 'active', summary: 'd' }, 'agent-d', 'default')).body?.row?.tenant_id).toBe('default')
    expect(await rows(db)).toEqual([
      { agent_id: 'agent-c', tenant_id: 'tenant-t1', status: 'active', summary: 'c' },
      { agent_id: 'agent-d', tenant_id: 'default', status: 'active', summary: 'd' },
    ])
    expect(await audit(db)).toEqual([
      { agent_id: 'agent-c', action: 'create', tenant_id: 'tenant-t1' },
      { agent_id: 'agent-d', action: 'create', tenant_id: 'default' },
    ])
  })

  it('the admin path is the old one: an admin token posts for a shared agent, the row is `_multi_`, and the audit row is stamped by the old write-tenant rule (NULL: a shared agent with no fresh tenant context), not by the own-row rule', async () => {
    const db = await bootedDb()
    const answer = await postAsAdmin({ agent_id: 'agent-a', status: 'active', summary: 'by admin' })
    expect(answer.status).toBe(200)
    expect(await rows(db)).toEqual([{ agent_id: 'agent-a', tenant_id: '_multi_', status: 'active', summary: 'by admin' }])
    expect(await audit(db)).toEqual([{ agent_id: 'agent-a', action: 'create', tenant_id: null }])
  })
})
