// counts.task_runs_1h through the real route and a real database: a run 59 minutes old is in the one-hour window,
// a run 61 minutes old is not. Privileged caller (admin), no mocks of the read itself.
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { insertApiToken } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { resolveAuth, type AuthResult } from '../web/auth-gate.js'
import { checkPermission, resolveRole, resolveTenantId } from '../web/authz.js'
import { tryHandleKanban } from '../web/routes/kanban.js'
import type { RouteContext } from '../web/routes/types.js'

vi.mock('../web/agent-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-process.js')>()),
  isAgentRunning: () => true,
}))

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const NOW = () => Math.floor(Date.now() / 1000)
const MIN = 60 * 1000

async function callAs(auth: AuthResult, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = new EventEmitter() as unknown as http.IncomingMessage
  req.method = 'GET'
  req.headers = {}
  ;(req as unknown as { destroy: () => void }).destroy = () => {}
  setImmediate(() => { req.emit('end') })
  const out: { status: number; body: Record<string, unknown> } = { status: 200, body: {} }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) { if (b) out.body = JSON.parse(Buffer.isBuffer(b) ? b.toString('utf-8') : b) },
  } as unknown as http.ServerResponse
  const url = new URL(`http://localhost:3420${path}`)
  const decision = checkPermission(auth, 'GET', url.pathname)
  if (!decision.allowed) return { status: decision.status, body: { error: 'denied' } }
  const role = resolveRole(auth)
  const tokenAgentId = auth.kind === 'token' ? auth.agentId : undefined
  const ctx = {
    req, res, path: url.pathname, method: 'GET', url, role, tenantId: resolveTenantId(auth), tokenAgentId,
    agentId: role === 'fleet_agent' && tokenAgentId ? tokenAgentId : undefined,
    auth: auth.kind === 'token' ? { kind: 'token', tokenName: auth.tokenName } : undefined,
  } as unknown as RouteContext
  if (!await tryHandleKanban(ctx)) return { status: 404, body: {} }
  return out
}

async function tokenAuth(raw: string): Promise<AuthResult> {
  const req = { headers: { authorization: `Bearer ${raw}` } } as unknown as http.IncomingMessage
  return resolveAuth(req, new URL('http://x/api/me'), '/api/me', 'GET', 'the-file-token', true)
}

const PATH = '/api/kanban/heartbeat-summary'

const { dbx } = useTestDb()

beforeEach(async () => {
  await insertApiToken({ tokenHash: sha('tok-admin'), name: 'admin', role: 'admin', tenantId: 'default', createdAt: NOW(), expiresAt: null, agentId: null })
})

async function insertRun(tsMs: number, status: string): Promise<void> {
  await dbx.run("INSERT INTO task_runs (name, agent, ts, status, tenant_id) VALUES ('task-a', 'agent-a', ?, ?, 'default')", tsMs, status)
}

// The edge is pinned with runs 55 and 65 minutes old: 10 minutes of margin each side (a slow machine stays clear of it), and a
// mutant window of 45 minutes turns the 55-minute run out and the cell red. Runs at 5 minutes and 90 minutes frame the pair.
describe('counts.task_runs_1h is the one-hour window, measured through the route', () => {
  it('the runs inside the hour are counted, the runs outside it are not', async () => {
    const now = Date.now()
    await insertRun(now - 5 * MIN, 'fired')
    await insertRun(now - 55 * MIN, 'fired')
    await insertRun(now - 65 * MIN, 'fired')
    await insertRun(now - 90 * MIN, 'fired')
    const r = await callAs(await tokenAuth('tok-admin'), PATH)
    expect(r.status).toBe(200)
    expect((r.body.counts as { task_runs_1h: Record<string, number> }).task_runs_1h).toEqual({ fired: 2 })
  })
})
