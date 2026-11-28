// GET /api/kanban/heartbeat-summary by caller role: the runs of the hour and the database (backend, size) are served to an
// admin and to the heartbeat agent's own fleet token only. Every other caller gets the same response as before those fields
// existed: the keys are absent (not 0, not null). Through the real route handler and the real auth resolution, SQLite.
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initDatabase, insertApiToken } from '../db.js'
import { resolveAuth, type AuthResult } from '../web/auth-gate.js'
import { checkPermission, resolveRole, resolveTenantId } from '../web/authz.js'
import { tryHandleKanban } from '../web/routes/kanban.js'
import type { RouteContext } from '../web/routes/types.js'

// The two privileged reads are spied: a caller without the privilege must not run either of them.
const spies = vi.hoisted(() => ({
  countTaskRunsSince: vi.fn(() => Promise.resolve({ fired: 3 })),
  getDatabaseSizeBytes: vi.fn(() => Promise.resolve(12 * 1024 * 1024)),
}))
vi.mock('../db/tasks.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/tasks.js')>()),
  countTaskRunsSince: spies.countTaskRunsSince,
}))
vi.mock('../db/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/agents.js')>()),
  getDatabaseSizeBytes: spies.getDatabaseSizeBytes,
}))
vi.mock('../web/agent-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-process.js')>()),
  isAgentRunning: () => true,
}))

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const NOW = () => Math.floor(Date.now() / 1000)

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
const OLD_COUNT_KEYS = ['urgent', 'in_progress', 'waiting', 'planned', 'new_hot_memories_1h']
const OLD_TOP_KEYS = ['counts', 'urgent', 'waiting', 'waiting_shown']

beforeEach(async () => {
  vi.clearAllMocks()
  initDatabase(':memory:')
  await insertApiToken({ tokenHash: sha('tok-admin'), name: 'admin', role: 'admin', tenantId: 'default', createdAt: NOW(), expiresAt: null, agentId: null })
  await insertApiToken({ tokenHash: sha('tok-heartbeat'), name: 'fleet:heartbeat', role: 'fleet_agent', tenantId: 'default', createdAt: NOW(), expiresAt: null, agentId: 'heartbeat' })
  await insertApiToken({ tokenHash: sha('tok-alpha'), name: 'fleet:alpha', role: 'fleet_agent', tenantId: 'default', createdAt: NOW(), expiresAt: null, agentId: 'alpha' })
})

describe('heartbeat-summary: who gets the privileged fields', () => {
  it('an admin gets counts.task_runs_1h and the system block, counts first', async () => {
    const r = await callAs(await tokenAuth('tok-admin'), PATH)
    expect(r.status).toBe(200)
    expect(Object.keys(r.body)[0]).toBe('counts')
    expect(Object.keys(r.body)).toContain('system')
    expect(r.body.counts).toHaveProperty('task_runs_1h')
    expect(r.body.system).toMatchObject({ backend: 'sqlite' })
  })

  it('the heartbeat agent\'s own fleet token gets both fields', async () => {
    const r = await callAs(await tokenAuth('tok-heartbeat'), PATH)
    expect(r.status).toBe(200)
    expect(r.body.counts).toHaveProperty('task_runs_1h')
    expect(r.body.system).toHaveProperty('db_size_mb')
  })

  it('another fleet agent gets the old shape: no task_runs_1h, no system key, nothing in their place', async () => {
    const r = await callAs(await tokenAuth('tok-alpha'), PATH)
    expect(r.status).toBe(200)
    expect(Object.keys(r.body)).toEqual(OLD_TOP_KEYS)
    expect(Object.keys(r.body.counts as object)).toEqual(OLD_COUNT_KEYS)
    expect(JSON.stringify(r.body)).not.toMatch(/task_runs_1h|"system"|db_size_mb/)
  })

  it('a non-privileged caller runs neither the task-run count nor the size read; the admin runs each once', async () => {
    await callAs(await tokenAuth('tok-alpha'), PATH)
    await callAs({ kind: 'session', user: 'u-agent', role: 'agent', tenantId: 'acme' }, PATH)
    expect(spies.countTaskRunsSince).not.toHaveBeenCalled()
    expect(spies.getDatabaseSizeBytes).not.toHaveBeenCalled()
    const admin = await callAs(await tokenAuth('tok-admin'), PATH)
    expect(spies.countTaskRunsSince).toHaveBeenCalledTimes(1)
    expect(spies.getDatabaseSizeBytes).toHaveBeenCalledTimes(1)
    expect(admin.body.counts).toMatchObject({ task_runs_1h: { fired: 3 } })
  })

  it('a tenant user with kanban:read gets the old shape too', async () => {
    const session: AuthResult = { kind: 'session', user: 'u-agent', role: 'agent', tenantId: 'acme' }
    const r = await callAs(session, PATH)
    expect(r.status).toBe(200)
    expect(Object.keys(r.body)).toEqual(OLD_TOP_KEYS)
    expect(JSON.stringify(r.body)).not.toMatch(/task_runs_1h|"system"|db_size_mb/)
  })
})
