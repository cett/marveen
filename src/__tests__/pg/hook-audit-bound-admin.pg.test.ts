// POST /api/hook-audit on PostgreSQL, as the APP role (row-level security FORCEd), through the real request opener (runAsRequest).
// What the SQLite cells (src/__tests__/hook-audit-route.test.ts) cannot show: a row with a NULL agent has a NULL tenant, and
// the app role's row-level security refuses it. An agent-bound admin token (the main agent's token) that names no agent in
// its body must therefore file the row under its own agent, so the row gets that agent's tenant and the dedup read
// (getPriorHandoff, the watchdog's prior_handoff) finds it.
// Rows are inspected through the admin pool (the oracle that a row exists whatever the policies say). Neutral fixtures only.
import { EventEmitter } from 'node:events'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { getPriorHandoff } from '../../db/hook-watchdog-record.js'
import { tryHandleHookAudit } from '../../web/routes/hook-audit.js'
import type { RouteContext } from '../../web/routes/types.js'

const made: PgTestDb[] = []
afterEach(async () => { await closePgBackend() })
afterAll(async () => { for (const d of made) await d.close() })

async function bootedDb(): Promise<PgTestDb> {
  const db = await createPgTestDb()
  made.push(db)
  await bootPgBackend({ url: db.appUrl })
  return db
}

/**
 * The route as the web server runs it for an agent-bound admin token (role admin, kind token, a token that names an agent).
 * The token's tenant is `default`: the request runs as the tenant (runAs.tenant), not as the admin context, which bypasses
 * row-level security (runAsRequest with tenantId null and role admin is runAs.admin).
 */
async function askAsBoundAdmin(body: unknown, tokenAgentId: string): Promise<{ status: number; body: unknown }> {
  const req = new EventEmitter() as unknown as RouteContext['req']
  Object.assign(req, { method: 'POST', headers: {}, destroy: () => {} })
  setImmediate(() => { (req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body))); (req as unknown as EventEmitter).emit('end') })
  const out: { status: number; body: unknown } = { status: 200, body: undefined }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) {
      if (!b) return
      try { out.body = JSON.parse(Buffer.isBuffer(b) ? b.toString('utf-8') : b) } catch { /* not json */ }
    },
  } as unknown as RouteContext['res']
  const url = new URL('http://localhost:3420/api/hook-audit')
  const ctx = {
    req, res, path: url.pathname, method: 'POST', url,
    role: 'admin', auth: { kind: 'token', tokenName: 'main-agent' }, tokenAgentId, tenantId: 'default',
  } as unknown as RouteContext
  await runAsRequest({ authenticated: true, role: 'admin', tenantId: 'default' }, () => tryHandleHookAudit(ctx))
  return out
}

const auditRows = async (db: PgTestDb) => (await db.pool.query('SELECT agent_id, verdict, trigger_source, session_id, tenant_id FROM hook_audit_log ORDER BY id')).rows

describe('POST /api/hook-audit as an agent-bound admin token, under row-level security', () => {
  it('a handoff row without agent_id is filed under the token agent, in its tenant, and the dedup read finds it', async () => {
    const db = await bootedDb()
    const out = await askAsBoundAdmin({ hook_type: 'PostToolUse', verdict: 'handoff', trigger_source: 'watchdog', session_id: 'sess-1' }, 'agent-main')
    expect(out.status).toBe(200)
    expect(await auditRows(db)).toEqual([{ agent_id: 'agent-main', verdict: 'handoff', trigger_source: 'watchdog', session_id: 'sess-1', tenant_id: 'default' }])
    const prior = await runAsRequest({ authenticated: true, role: 'fleet_agent', agentId: 'agent-main', tenantId: 'default' }, () => getPriorHandoff('agent-main', 'sess-1'))
    expect(prior).not.toBeNull()
  })

  it('an explicit agent_id in the body is filed as sent', async () => {
    const db = await bootedDb()
    const out = await askAsBoundAdmin({ hook_type: 'PostToolUse', verdict: 'deny', agent_id: 'agent-b', session_id: 'sess-2' }, 'agent-main')
    expect(out.status).toBe(200)
    expect((await auditRows(db)).map((r) => [r.agent_id, r.tenant_id])).toEqual([['agent-b', 'default']])
  })
})
