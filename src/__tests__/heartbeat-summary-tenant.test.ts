// GET /api/kanban/heartbeat-summary is tenant-scoped like the other kanban routes: a tenant-scoped caller sees only its own
// cards (in the counts and in the lists), an admin sees every tenant, and an admin with ?tenant= sees that tenant only. The
// heartbeat agent's own token sees its tenant (default). Through the real route and auth resolution, SQLite.
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb, initDatabase, insertApiToken } from '../db.js'
import { resolveAuth, type AuthResult } from '../web/auth-gate.js'
import { checkPermission, resolveRole, resolveTenantId } from '../web/authz.js'
import { tryHandleKanban } from '../web/routes/kanban.js'
import type { RouteContext } from '../web/routes/types.js'
import { MAIN_AGENT_ID } from '../config.js'

vi.mock('../web/agent-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-process.js')>()),
  isAgentRunning: () => true,
}))

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const NOW = () => Math.floor(Date.now() / 1000)

async function callAs(auth: AuthResult, path: string): Promise<{ status: number; body: Record<string, any>; raw: string }> {
  const req = new EventEmitter() as unknown as http.IncomingMessage
  req.method = 'GET'
  req.headers = {}
  ;(req as unknown as { destroy: () => void }).destroy = () => {}
  setImmediate(() => { req.emit('end') })
  const out: { status: number; body: Record<string, any>; raw: string } = { status: 200, body: {}, raw: '' }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) {
      if (!b) return
      out.raw = Buffer.isBuffer(b) ? b.toString('utf-8') : b
      out.body = JSON.parse(out.raw)
    },
  } as unknown as http.ServerResponse
  const url = new URL(`http://localhost:3420${path}`)
  const decision = checkPermission(auth, 'GET', url.pathname)
  if (!decision.allowed) return { status: decision.status, body: { error: 'denied' }, raw: '' }
  const role = resolveRole(auth)
  const tokenAgentId = auth.kind === 'token' ? auth.agentId : undefined
  const ctx = {
    req, res, path: url.pathname, method: 'GET', url, role, tenantId: resolveTenantId(auth), tokenAgentId,
    agentId: role === 'fleet_agent' && tokenAgentId ? tokenAgentId : undefined,
    auth: auth.kind === 'token' ? { kind: 'token', tokenName: auth.tokenName } : undefined,
  } as unknown as RouteContext
  if (!await tryHandleKanban(ctx)) return { status: 404, body: {}, raw: '' }
  return out
}

async function tokenAuth(raw: string): Promise<AuthResult> {
  const req = { headers: { authorization: `Bearer ${raw}` } } as unknown as http.IncomingMessage
  return resolveAuth(req, new URL('http://x/api/me'), '/api/me', 'GET', 'the-file-token', true)
}

const PATH = '/api/kanban/heartbeat-summary'
const ACME_TITLE = 'ACME-URGENT-CARD-TITLE'
const DEFAULT_TITLE = 'DEFAULT-URGENT-CARD-TITLE'

function insertCard(id: string, title: string, tenant: string, status: string, priority: string): void {
  const now = NOW()
  getDb().prepare(
    'INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, title, status, priority, now, now, tenant)
}

beforeEach(async () => {
  initDatabase(':memory:')
  await insertApiToken({ tokenHash: sha('tok-admin'), name: 'admin', role: 'admin', tenantId: 'default', createdAt: NOW(), expiresAt: null, agentId: null })
  await insertApiToken({ tokenHash: sha('tok-heartbeat'), name: 'fleet:heartbeat', role: 'fleet_agent', tenantId: 'default', createdAt: NOW(), expiresAt: null, agentId: 'heartbeat' })
  insertCard('card-acme', ACME_TITLE, 'acme', 'waiting', 'urgent')
  insertCard('card-acme-progress', 'acme in progress', 'acme', 'in_progress', 'normal')
  insertCard('card-default-progress', 'default in progress', 'default', 'in_progress', 'normal')
  // a fresh hot memory of the main agent in the default tenant only: a tenant-scoped caller must count 0 of it
  getDb().prepare(
    "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, tenant_id) VALUES ('c', 'default hot fresh', 'semantic', ?, ?, ?, 'hot', 'default')",
  ).run(NOW(), NOW(), MAIN_AGENT_ID)
  insertCard('card-default', DEFAULT_TITLE, 'default', 'waiting', 'urgent')
  insertCard('card-default-planned', 'planned default card', 'default', 'planned', 'normal')
})

const acmeUser: AuthResult = { kind: 'session', user: 'u-acme-agent', role: 'agent', tenantId: 'acme' }

describe('heartbeat-summary is tenant-scoped', () => {
  it('a tenant-scoped caller sees only its own cards, and the other tenant\'s title appears nowhere in the response', async () => {
    const r = await callAs(acmeUser, PATH)
    expect(r.status).toBe(200)
    expect(r.body.counts.urgent).toBe(1)
    expect(r.body.counts.waiting).toBe(1)
    expect(r.body.counts.in_progress).toBe(1)
    // the default tenant's fresh hot memory is not counted for the acme caller: 0, not 1
    expect(r.body.counts.new_hot_memories_1h).toBe(0)
    expect(r.body.urgent.map((c: { id: string }) => c.id)).toEqual(['card-acme'])
    expect(r.raw).toContain(ACME_TITLE)
    expect(r.raw).not.toContain(DEFAULT_TITLE)
    expect(r.raw).not.toContain('card-default')
  })

  it('a tenant-scoped caller\'s planned count is its own too', async () => {
    const r = await callAs(acmeUser, PATH)
    expect(r.body.counts.planned).toBe(0)
  })

  it('a planned card of the tenant itself is counted for that tenant (the positive case of the planned count)', async () => {
    insertCard('card-acme-planned-pos', 'acme planned positive', 'acme', 'planned', 'normal')
    try {
      const r = await callAs(acmeUser, PATH)
      expect(r.body.counts.planned).toBe(1)
    } finally {
      getDb().prepare("DELETE FROM kanban_cards WHERE id = 'card-acme-planned-pos'").run()
    }
  })

  it('an admin with no ?tenant= sees every tenant, as before', async () => {
    const r = await callAs(await tokenAuth('tok-admin'), PATH)
    expect(r.body.counts.urgent).toBe(2)
    expect(r.body.counts.planned).toBe(1)
    expect(r.body.counts.new_hot_memories_1h).toBe(1)
  })

  it('an admin with ?tenant=acme sees that tenant only', async () => {
    const r = await callAs(await tokenAuth('tok-admin'), `${PATH}?tenant=acme`)
    expect(r.body.counts.urgent).toBe(1)
    expect(r.raw).not.toContain(DEFAULT_TITLE)
  })

  it('the heartbeat agent\'s own token sees its tenant (default) and still gets the privileged fields', async () => {
    const r = await callAs(await tokenAuth('tok-heartbeat'), PATH)
    expect(r.body.counts.urgent).toBe(1)
    expect(r.body.counts.new_hot_memories_1h).toBe(1)
    expect(r.raw).toContain(DEFAULT_TITLE)
    expect(r.raw).not.toContain(ACME_TITLE)
    expect(r.body.counts).toHaveProperty('task_runs_1h')
    expect(r.body).toHaveProperty('system')
  })

  // A non-admin caller cannot name another tenant with ?tenant=, in either direction.
  it('a non-admin caller cannot widen to another tenant with ?tenant=, in either direction', async () => {
    const defaultUser: AuthResult = { kind: 'session', user: 'u-default-agent', role: 'agent', tenantId: 'default' }
    const asDefault = await callAs(defaultUser, `${PATH}?tenant=acme`)
    expect(asDefault.raw).toContain(DEFAULT_TITLE)
    expect(asDefault.raw).not.toContain(ACME_TITLE)
    expect(asDefault.body.counts.urgent).toBe(1)

    const asAcme = await callAs(acmeUser, `${PATH}?tenant=default`)
    expect(asAcme.raw).toContain(ACME_TITLE)
    expect(asAcme.raw).not.toContain(DEFAULT_TITLE)
    expect(asAcme.body.counts.urgent).toBe(1)
  })

  // A non-admin session with no tenant id is scoped to the default tenant, never to every tenant.
  it('a non-admin caller with a null tenant id is scoped to the default tenant: no acme title or card id in the body', async () => {
    const noTenant = { kind: 'session', user: 'u-no-tenant', role: 'agent', tenantId: null } as unknown as AuthResult
    const r = await callAs(noTenant, PATH)
    expect(r.status).toBe(200)
    expect(r.body.counts.urgent).toBe(1)
    expect(r.raw).toContain(DEFAULT_TITLE)
    expect(r.raw).not.toContain(ACME_TITLE)
    expect(r.raw).not.toContain('card-acme')
  })
})
