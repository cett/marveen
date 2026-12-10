// E3 (migration 0013) through the REAL route handlers, against real PostgreSQL with forced row-level security (the backend booted
// as the APP role). control-plane-writers.pg.test.ts pins the policy with raw statements; these cells pin that every legitimate
// writer of the eight authority tables still works for an admin token, and that an agent credential gets nothing from it.
//
// Three principals per writer, each inside the request opener the web server uses (runAsRequest):
//   1. an admin token (tenant-less admin, the privileged request context): the write is done, the answer is 200/201;
//   2. a fleet_agent token as it arrives: the route's own gate answers 403 and the database is untouched;
//   3. a fleet_agent token WITH THE ROUTE GATE BYPASSED (the route context says "admin", the database context stays the agent's
//      own): this is the cell that proves the database, not the route, refuses. The agent is in the SAME tenant as the row it
//      writes, so the tenant half of the policy passes and only the role half can refuse. The answer is a refusal (403 where
//      the route lets the error through, 500 where its own try/catch swallows it, both measured) and the row state is unchanged.
//
// Writers covered (report/pg-e0-writers): egress_allowlist POST and DELETE, cost_budgets POST, PUT and DELETE, vault_secret_acl
// PUT, vault_bindings POST and DELETE, device_keys mint, revoke and tenant re-assignment, tenant_channel_bindings PUT and DELETE,
// channel_allowed_chats adopt, partner_senders create and disable. The filesystem side effects of the routes (the vault, the MCP
// files, the channel directories) are replaced by in-memory fakes; the database writers are the real ones. Neutral fixtures only.
import { Readable } from 'node:stream'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const TMP = vi.hoisted(() => ({ dir: '' }))
const vaultMem = vi.hoisted(() => new Map<string, string>())

// The vault itself (keychain, key files) is not under test: a map answers who owns a secret and what a channel token is.
vi.mock('../../web/vault.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../web/vault.js')>()
  return {
    ...actual,
    findSecretTenant: (id: string) => (id === 'probe-secret' ? 'default' : null),
    listSecrets: () => [],
    getSecret: (id: string) => vaultMem.get(id) ?? null,
    setSecret: (id: string, _label: string, value: string) => { vaultMem.set(id, value) },
    deleteSecret: (id: string) => vaultMem.delete(id),
  }
})
// The MCP file sync after a binding write touches files outside the database: replaced, the row is what is measured.
vi.mock('../../web/vault-bindings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../web/vault-bindings.js')>()
  return {
    ...actual,
    syncSecret: () => Promise.resolve({ updated: 0, errors: [] as string[] }),
    syncAllBindings: () => Promise.resolve({ updated: 0, errors: [] as string[] }),
    unsyncBinding: () => Promise.resolve(),
  }
})
// web/mcp-list.ts resolves the `claude` binary from PATH when it is loaded (resolveFromPath), and throws when it is missing:
// a CI runner has no claude. The routes import it for the `claude mcp list` cache, which no cell here exercises, so the cache
// is replaced by an empty one (the shape connectors-routes.test.ts uses); the database writers stay the real ones.
vi.mock('../../web/mcp-list.js', () => ({
  getMcpListCache: vi.fn().mockReturnValue({ entries: [], lastRefreshed: 0, refreshing: false }),
  refreshMcpListCache: vi.fn().mockResolvedValue({ entries: [], lastRefreshed: 0, refreshing: false }),
  purgeFromMcpListCache: vi.fn().mockReturnValue(false),
}))
vi.mock('../../channel-provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../channel-provider.js')>()
  return {
    ...actual,
    channelStateDir: (_provider: string, agentDir?: string) => (agentDir ? join(agentDir, '.claude', 'channels', 'telegram') : join(TMP.dir, 'main-channel', 'telegram')),
  }
})
vi.mock('../../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../web/agent-config.js')>()
  return { ...actual, agentDir: (name: string) => join(TMP.dir, name), listAgentNames: () => ['agent-a'] }
})

import { useDbxBackend as setBackend } from '../../db/facade.js'
import { requestAgentId, runAsRequest } from '../../db/background-jobs.js'
import { currentDbContext, getDbContextStats } from '../../db/context.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { answerRlsRefusal, RLS_REFUSAL_HINT } from '../../web/rls-refusal-response.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { hasPermission, resolveRequiredPermission } from '../../web/rbac.js'
import { tryHandleEgressAllowlist } from '../../web/routes/egress-allowlist.js'
import { tryHandleCostopsBudgets } from '../../web/routes/costops-budgets.js'
import { tryHandleConnectors } from '../../web/routes/connectors.js'
import { tryHandleAuth } from '../../web/routes/auth.js'
import { tryHandleAdminB2b } from '../../web/routes/admin-b2b.js'
import { tryHandleChannelCredentials } from '../../web/routes/channel-credentials.js'
import { tryHandleApprovals } from '../../web/routes/approvals.js'
import { tryHandleAdminTokens } from '../../web/routes/tokens.js'
import type { RouteContext } from '../../web/routes/types.js'

let db: PgTestDb
beforeAll(async () => {
  TMP.dir = mkdtempSync(join(tmpdir(), 'authority-routes-'))
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})
afterAll(async () => {
  setBackend(null)
  await db.close()
  rmSync(TMP.dir, { recursive: true, force: true })
})
beforeEach(async () => {
  vaultMem.clear()
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default', 'Default', 1), ('tenant-t1', 'Tenant 1', 1) ON CONFLICT DO NOTHING")
})

// ── principals ─────────────────────────────────────────────────────────────────

type Handler = (ctx: RouteContext) => Promise<boolean>
/** `routeRole` is what the ROUTE context says; `role`/`agentId`/`tenantId` is what the DATABASE context is opened with. */
interface Who { role: string; tenantId: string | null; kind: 'token' | 'session'; agentId?: string; routeRole?: string }

/** A tenant-less admin token: the admin (privileged) request context. */
const ADMIN_TOKEN: Who = { role: 'admin', tenantId: null, kind: 'token' }
/** A fleet_agent token of the tenant that owns the row, as it arrives at the route. */
const agentIn = (tenantId: string): Who => ({ role: 'fleet_agent', tenantId, kind: 'token', agentId: 'agent-a' })
/**
 * The live main-agent token: an ADMIN token bound to the main agent, in the tenant `default`. Its agent id must not turn the request
 * into an agent context (only role fleet_agent does, requestAgentId), so it is a tenant caller and writes the rows of its tenant.
 */
const mainAgentIn = (tenantId: string): Who => ({ role: 'admin', tenantId, kind: 'token', agentId: MAIN_AGENT_ID })
/** The same token with the route's role gate lifted: only the database context is the agent's. */
const agentGateBypassed = (tenantId: string): Who => ({ ...agentIn(tenantId), routeRole: 'admin' })

interface Answer { status: number; body: any }

async function call(handler: Handler, who: Who, method: string, path: string, body?: unknown): Promise<Answer> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {} })
  const out: Answer = { status: 200, body: {} }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = { raw: String(b) } } },
    setHeader() {}, headersSent: false,
  } as never
  const url = new URL(`http://localhost:3420${path}`)
  const gateRole = who.routeRole ?? who.role
  const ctx = {
    req, res, path: url.pathname, method, url, role: gateRole, tenantId: who.tenantId ?? undefined,
    tokenAgentId: who.routeRole ? undefined : who.agentId,
    auth: who.kind === 'token' ? { kind: 'token', tokenName: 'probe-token' } : { kind: 'session', user: 'user-admin' },
  } as unknown as RouteContext
  try {
    await runAsRequest({ authenticated: true, role: who.role, agentId: requestAgentId(who.role, who.agentId), tenantId: who.tenantId }, () => handler(ctx))
  } catch (err) {
    // The catch of the request handler: a database refusal is 403, anything else the generic 500.
    if (!answerRlsRefusal(err, res, method, url.pathname)) { out.status = 500; out.body = { error: 'internal_error' } }
  }
  return out
}

const uniq = (p: string) => `${p}-${randomBytes(3).toString('hex')}`
const countOf = async (sql: string, params: unknown[]): Promise<string> => String((await db.pool.query(sql, params)).rows[0].n)

// ── the writers ────────────────────────────────────────────────────────────────

interface Prepared { method: string; path: string; body?: unknown; state: () => Promise<string>; changedByAdmin: (before: string, after: string) => boolean }

interface Writer {
  name: string
  /** the tenant of the row the writer touches: the agent principals are built in it, so only the role half of the policy can refuse */
  tenant: string
  handler: Handler
  okStatus: number
  /** false when the HANDLER has no role gate of its own (the web server's RBAC table refuses a fleet_agent before dispatch); default true */
  routeGate?: false
  /**
   * What the route answers when the DATABASE refuses the write, as measured. An INSERT the policy refuses raises 42501: 403 (a route
   * with its own try/catch answers it through answerRlsRefusal, the same as the request handler's catch). An UPDATE or DELETE the policy refuses does
   * not raise (row-level security filters the rows out of the statement): the route sees "0 rows" and answers its not-found, or,
   * where it never reads the count, its success body. Default 403.
   */
  dbAnswer?: number
  /** prepares the rows and returns the request, with fresh names on every call */
  prepare: () => Prepared | Promise<Prepared>
}

const changed = (before: string, after: string) => before !== after

const WRITERS: Writer[] = [
  {
    name: 'egress_allowlist POST /api/egress-allowlist',
    tenant: 'default', handler: tryHandleEgressAllowlist, okStatus: 201,
    prepare: () => {
      const value = `${uniq('probe')}.example.com`
      return {
        method: 'POST', path: '/api/egress-allowlist', body: { value, type: 'domain' },
        state: () => countOf('SELECT COUNT(*) AS n FROM egress_allowlist WHERE value = $1', [value]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'egress_allowlist DELETE /api/egress-allowlist/:id',
    tenant: 'default', handler: tryHandleEgressAllowlist, okStatus: 200, dbAnswer: 404,
    prepare: async () => {
      const value = `${uniq('probe')}.example.com`
      const id = (await db.pool.query("INSERT INTO egress_allowlist (value, type, tenant_id) VALUES ($1, 'domain', 'default') RETURNING id", [value])).rows[0].id
      return {
        method: 'DELETE', path: `/api/egress-allowlist/${id}`,
        state: () => countOf('SELECT COUNT(*) AS n FROM egress_allowlist WHERE id = $1', [id]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'cost_budgets POST /api/costops/budgets',
    tenant: 'default', handler: tryHandleCostopsBudgets, okStatus: 201,
    prepare: () => {
      const id = uniq('probe-budget')
      return {
        method: 'POST', path: '/api/costops/budgets', body: { id, amount: 1000, scope: 'global' },
        state: () => countOf("SELECT COUNT(*) AS n FROM cost_budgets WHERE id = $1 AND tenant_id = 'default'", [id]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'cost_budgets PUT /api/costops/budgets/:id',
    tenant: 'default', handler: tryHandleCostopsBudgets, okStatus: 200,
    prepare: async () => {
      const id = uniq('probe-budget')
      await db.pool.query("INSERT INTO cost_budgets (id, name, scope, amount, tenant_id) VALUES ($1, 'probe', 'global', 1000, 'default')", [id])
      return {
        method: 'PUT', path: `/api/costops/budgets/${id}`, body: { amount: 2000 },
        state: () => countOf("SELECT COALESCE(SUM(amount), 0) AS n FROM cost_budgets WHERE id = $1 AND tenant_id = 'default'", [id]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'cost_budgets DELETE /api/costops/budgets/:id',
    tenant: 'default', handler: tryHandleCostopsBudgets, okStatus: 200,
    prepare: async () => {
      const id = uniq('probe-budget')
      await db.pool.query("INSERT INTO cost_budgets (id, name, scope, amount, tenant_id) VALUES ($1, 'probe', 'global', 1000, 'default'), ($2, 'probe-keeper', 'global', 1000, 'default')", [id, uniq('probe-keeper')])
      // The route saves the whole list again without the deleted budget (DELETE then INSERT of the rest): the keeper row makes
      // the refused write an INSERT (42501, 403) on every run, not a silent "0 rows deleted" that depends on what else is in the table.
      return {
        method: 'DELETE', path: `/api/costops/budgets/${id}`,
        state: () => countOf("SELECT COUNT(*) AS n FROM cost_budgets WHERE id = $1 AND tenant_id = 'default'", [id]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'vault_secret_acl PUT /api/vault/:id/acl',
    tenant: 'default', handler: tryHandleConnectors, okStatus: 200,
    prepare: async () => {
      await db.pool.query("DELETE FROM vault_secret_acl WHERE vault_secret_id = 'probe-secret'")
      return {
        method: 'PUT', path: '/api/vault/probe-secret/acl', body: { allow: ['agent:agent-a', 'scope:project'] },
        state: () => countOf("SELECT COUNT(*) AS n FROM vault_secret_acl WHERE vault_secret_id = 'probe-secret'", []), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'vault_bindings POST /api/vault/bindings',
    tenant: 'default', handler: tryHandleConnectors, okStatus: 200, routeGate: false,
    prepare: async () => {
      const envVar = uniq('PROBE_ENV').toUpperCase().replace(/-/g, '_')
      // No grantee list on the secret: a list left by the ACL writer cell must not decide what this cell measures.
      await db.pool.query("DELETE FROM vault_secret_acl WHERE vault_secret_id = 'probe-secret'")
      return {
        method: 'POST', path: '/api/vault/bindings',
        body: { vaultSecretId: 'probe-secret', envVar, targets: [{ mcpFilePath: join(TMP.dir, 'probe.mcp.json'), serverName: 'probe-server' }] },
        state: () => countOf("SELECT COUNT(*) AS n FROM vault_bindings WHERE vault_secret_id = 'probe-secret' AND env_var = $1", [envVar]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'vault_bindings DELETE /api/vault/bindings/:secret/:env',
    tenant: 'default', handler: tryHandleConnectors, okStatus: 200, routeGate: false, dbAnswer: 404,
    prepare: async () => {
      const envVar = uniq('PROBE_ENV').toUpperCase().replace(/-/g, '_')
      await db.pool.query("INSERT INTO vault_bindings (vault_secret_id, env_var, targets, tenant_id) VALUES ('probe-secret', $1, '[]', 'default')", [envVar])
      return {
        method: 'DELETE', path: `/api/vault/bindings/probe-secret/${envVar}`,
        state: () => countOf("SELECT COUNT(*) AS n FROM vault_bindings WHERE vault_secret_id = 'probe-secret' AND env_var = $1", [envVar]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'device_keys mint POST /api/auth/device-keys',
    tenant: 'default', handler: tryHandleAuth, okStatus: 201, routeGate: false,
    prepare: () => {
      const name = uniq('probe-key')
      return {
        method: 'POST', path: '/api/auth/device-keys', body: { name },
        state: () => countOf('SELECT COUNT(*) AS n FROM device_keys WHERE name = $1', [name]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'device_keys revoke DELETE /api/auth/device-keys/:id',
    tenant: 'default', handler: tryHandleAuth, okStatus: 200, routeGate: false, dbAnswer: 404,
    prepare: async () => {
      const id = (await db.pool.query("INSERT INTO device_keys (key_hash, name, created_at, tenant_id) VALUES ($1, $2, 1, 'default') RETURNING id", [randomBytes(16).toString('hex'), uniq('probe-key')])).rows[0].id
      return {
        method: 'DELETE', path: `/api/auth/device-keys/${id}`,
        state: () => countOf('SELECT COUNT(*) AS n FROM device_keys WHERE id = $1', [id]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'device_keys tenant re-assignment PATCH /api/admin/device-keys/:id',
    // The key and the target tenant are the agent's own tenant (a tenant ctx cannot even read another tenant row, so a move to a second
    // tenant would be answered 404 before any write). The row value does not change, so the state is the row version: an UPDATE that
    // was written changes xmin, a refused one leaves it.
    tenant: 'tenant-t1', handler: tryHandleAdminB2b, okStatus: 200, routeGate: false, dbAnswer: 404,
    prepare: async () => {
      const id = (await db.pool.query("INSERT INTO device_keys (key_hash, name, created_at, tenant_id) VALUES ($1, $2, 1, 'tenant-t1') RETURNING id", [randomBytes(16).toString('hex'), uniq('probe-key')])).rows[0].id
      return {
        method: 'PATCH', path: `/api/admin/device-keys/${id}`, body: { tenant_id: 'tenant-t1' },
        state: () => countOf('SELECT xmin::text AS n FROM device_keys WHERE id = $1', [id]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'tenant_channel_bindings PUT /api/admin/channel-bindings',
    tenant: 'default', handler: tryHandleAdminB2b, okStatus: 200, routeGate: false,
    prepare: () => {
      const externalId = uniq('chat')
      return {
        method: 'PUT', path: '/api/admin/channel-bindings', body: { agent_id: MAIN_AGENT_ID, channel: 'telegram', external_id: externalId, tenant_id: 'default' },
        state: () => countOf('SELECT COUNT(*) AS n FROM tenant_channel_bindings WHERE external_id = $1', [externalId]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'tenant_channel_bindings DELETE /api/admin/channel-bindings',
    tenant: 'default', handler: tryHandleAdminB2b, okStatus: 200, routeGate: false, dbAnswer: 404,
    prepare: async () => {
      const externalId = uniq('chat')
      await db.pool.query("INSERT INTO tenant_channel_bindings (agent_id, channel, external_id, tenant_id, created_by) VALUES ($1, 'telegram', $2, 'default', 'probe')", [MAIN_AGENT_ID, externalId])
      return {
        method: 'DELETE', path: `/api/admin/channel-bindings?agent_id=${MAIN_AGENT_ID}&channel=telegram&external_id=${externalId}`,
        state: () => countOf('SELECT COUNT(*) AS n FROM tenant_channel_bindings WHERE external_id = $1', [externalId]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'channel_allowed_chats adopt POST /api/channel-credentials/adopt',
    tenant: 'default', handler: tryHandleChannelCredentials, okStatus: 200,
    prepare: () => {
      const agent = uniq('agent-adopt')
      const dir = join(TMP.dir, agent, '.claude', 'channels', 'telegram')
      mkdirSync(dir, { recursive: true })
      const token = `${100000 + Math.floor(Math.random() * 800000)}:${randomBytes(15).toString('hex')}`
      writeFileSync(join(dir, '.env'), `TELEGRAM_BOT_TOKEN=${token}\n`)
      writeFileSync(join(dir, 'access.json'), JSON.stringify({ allowFrom: ['4242'] }))
      return {
        method: 'POST', path: '/api/channel-credentials/adopt', body: { agent_id: agent },
        state: () => countOf('SELECT COUNT(*) AS n FROM channel_allowed_chats WHERE agent_id = $1', [agent]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'partner_senders create POST /api/admin/partner-senders',
    tenant: 'tenant-t1', handler: tryHandleAdminB2b, okStatus: 201, routeGate: false,
    prepare: () => {
      const senderId = uniq('partner')
      return {
        method: 'POST', path: '/api/admin/partner-senders', body: { sender_id: senderId, tenant_id: 'tenant-t1', display_name: 'Probe Partner' },
        state: () => countOf('SELECT COUNT(*) AS n FROM partner_senders WHERE sender_id = $1', [senderId]), changedByAdmin: changed,
      }
    },
  },
  {
    name: 'partner_senders disable DELETE /api/admin/partner-senders/:id',
    tenant: 'tenant-t1', handler: tryHandleAdminB2b, okStatus: 200, routeGate: false, dbAnswer: 404,
    prepare: async () => {
      const senderId = uniq('partner')
      await db.pool.query("INSERT INTO partner_senders (sender_id, tenant_id, display_name, created_by) VALUES ($1, 'tenant-t1', 'Probe Partner', 'probe')", [senderId])
      return {
        method: 'DELETE', path: `/api/admin/partner-senders/${senderId}?tenant_id=tenant-t1`,
        state: () => countOf("SELECT COUNT(*) AS n FROM partner_senders WHERE sender_id = $1 AND disabled_at IS NULL", [senderId]), changedByAdmin: changed,
      }
    },
  },
]

describe.each(WRITERS)('$name', (w) => {
  it(`an admin token writes it: ${w.okStatus}, the database state changes`, async () => {
    const p = await w.prepare()
    const before = await p.state()
    const r = await call(w.handler, ADMIN_TOKEN, p.method, p.path, p.body)
    expect(r.status, JSON.stringify(r.body)).toBe(w.okStatus)
    expect(p.changedByAdmin(before, await p.state())).toBe(true)
  })

  it('the main-agent token (admin role, agent id, tenant of the row) writes it like any tenant admin: the agent id does not make it an agent context', async () => {
    const p = await w.prepare()
    const before = await p.state()
    const r = await call(w.handler, mainAgentIn(w.tenant), p.method, p.path, p.body)
    expect(r.status, JSON.stringify(r.body)).toBe(w.okStatus)
    expect(p.changedByAdmin(before, await p.state())).toBe(true)
  })

  it('the web server RBAC table requires a permission the fleet_agent role does not hold and the admin role does', async () => {
    const p = await w.prepare()
    const required = resolveRequiredPermission(p.method, new URL(`http://localhost:3420${p.path}`).pathname) ?? 'admin:all'
    expect(hasPermission('fleet_agent', required), required).toBe(false)
    expect(hasPermission('admin', required), required).toBe(true)
  })

  it.runIf(w.routeGate !== false)('a fleet_agent token is refused at the route (403) and the database state is untouched', async () => {
    const p = await w.prepare()
    const before = await p.state()
    const r = await call(w.handler, agentIn(w.tenant), p.method, p.path, p.body)
    expect(r.status, JSON.stringify(r.body)).toBe(403)
    expect(await p.state()).toBe(before)
  })

  it('a fleet_agent database context with the route gate bypassed is refused by the DATABASE: no 2xx, state untouched', async () => {
    const p = await w.prepare()
    const before = await p.state()
    const r = await call(w.handler, agentGateBypassed(w.tenant), p.method, p.path, p.body)
    expect(r.status, JSON.stringify(r.body)).toBe(w.dbAnswer ?? 403)
    expect(await p.state()).toBe(before)
  })
})

describe('the request context of a token that carries an agent id', () => {
  // The two sides of the condition web.ts hands to runAsRequest (through requestAgentId): only role fleet_agent runs as an agent.
  const kindOf = (who: Who): string | undefined => runAsRequest(
    { authenticated: true, role: who.role, agentId: requestAgentId(who.role, who.agentId), tenantId: who.tenantId },
    () => currentDbContext()?.role,
  )

  it('an admin token with an agent id runs as a TENANT context, with no agent id in it', () => {
    const who = mainAgentIn('default')
    expect(kindOf(who)).toBe('tenant')
    expect(runAsRequest({ authenticated: true, role: who.role, agentId: requestAgentId(who.role, who.agentId), tenantId: who.tenantId }, () => currentDbContext()?.agentId)).toBeUndefined()
  })

  it('a fleet_agent token with an agent id runs as an AGENT context carrying that id', () => {
    const who = agentIn('default')
    expect(kindOf(who)).toBe('agent')
    expect(runAsRequest({ authenticated: true, role: who.role, agentId: requestAgentId(who.role, who.agentId), tenantId: who.tenantId }, () => currentDbContext()?.agentId)).toBe('agent-a')
  })

  it.each(['admin', 'read_only', 'viewer', 'agent', undefined])('role %s never yields an agent id, whatever the token carries', (role) => {
    expect(requestAgentId(role, 'agent-a')).toBeUndefined()
  })

  it('a token without an agent id gives none for any role', () => {
    expect(requestAgentId('fleet_agent', undefined)).toBeUndefined()
  })

  it('web.ts opens the request context through requestAgentId and carries no inline role condition of its own', () => {
    // The condition lives in one function with cells above; a second inline copy (or a bare tokenAgentId) would escape them.
    const src = readFileSync(join(process.cwd(), 'src', 'web.ts'), 'utf-8')
    const open = src.slice(src.indexOf('await runAsRequest({'), src.indexOf('await runAsRequest({') + 400)
    expect(open).toContain('agentId: requestAgentId(role, tokenAgentId)')
    expect(open).not.toMatch(/agentId:\s*tokenAgentId/)
  })
})

describe('the main-agent token (admin role, agent id, tenant default) on the writers that are not in the table above', () => {
  const nextId = () => `ap-${randomBytes(4).toString('hex')}`

  it('PATCH /api/approvals/:id decides an approval of its tenant: 200 and the row is decided', async () => {
    const id = nextId()
    await db.pool.query("INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id) VALUES ($1, 'agent-a', 'probe', 'probe', 'pending', 1, 'default')", [id])
    const r = await call(tryHandleApprovals, mainAgentIn('default'), 'PATCH', `/api/approvals/${id}`, { status: 'approved' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect((await db.pool.query('SELECT status, resolved_via FROM approvals WHERE id = $1', [id])).rows[0]).toMatchObject({ status: 'approved', resolved_via: 'bearer' })
  })

  it('POST /api/admin/tokens mints, rotates and revokes a read_only token of its tenant', async () => {
    const name = uniq('probe-main-token')
    const minted = await call(tryHandleAdminTokens, mainAgentIn('default'), 'POST', '/api/admin/tokens', { name, role: 'read_only', tenant_id: 'default' })
    expect(minted.status, JSON.stringify(minted.body)).toBe(201)
    const id = minted.body.id as number
    const rotated = await call(tryHandleAdminTokens, mainAgentIn('default'), 'POST', `/api/admin/tokens/${id}/rotate`, {})
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200)
    const revoked = await call(tryHandleAdminTokens, mainAgentIn('default'), 'DELETE', `/api/admin/tokens/${rotated.body.id}/revoke`)
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200)
    expect(await countOf('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND revoked_at IS NOT NULL', [rotated.body.id])).toBe('1')
  })
})

// A database refusal (42501) that a route's own try/catch used to turn into 500 internal_error is a 403 with the fixed hint, and the
// refusal is counted for the route. The DELETE of an egress row that went 0 rows is a 404, not a 200 "deleted".
describe('a refused write is answered truthfully by the routes that have their own try/catch', () => {
  const refusals = () => getDbContextStats().rlsRefusals
  const leaks = ['egress_allowlist', 'cost_budgets', 'policy', '42501', 'row-level', 'violates']

  const cases: { name: string; handler: Handler; route: string; prepare: () => Promise<{ method: string; path: string; body?: unknown }> }[] = [
    {
      name: 'egress_allowlist POST',
      handler: tryHandleEgressAllowlist, route: 'POST /api/egress-allowlist',
      prepare: () => Promise.resolve({ method: 'POST', path: '/api/egress-allowlist', body: { value: `${uniq('probe')}.example.com`, type: 'domain' } }),
    },
    {
      // The statement that raises the 42501 is the INSERT of replaceCostBudgets (src/db/cost-budgets.ts): its DELETE finds no row in an agent
      // context (USING hides it) and raises nothing, the INSERT of the budget list then fails the WITH CHECK of cost_budgets_insert.
      name: 'cost_budgets POST',
      handler: tryHandleCostopsBudgets, route: 'POST /api/costops/budgets',
      prepare: () => Promise.resolve({ method: 'POST', path: '/api/costops/budgets', body: { id: uniq('probe-budget'), amount: 1000, scope: 'global' } }),
    },
    {
      name: 'cost_budgets PUT',
      handler: tryHandleCostopsBudgets, route: 'PUT /api/costops/budgets',
      prepare: async () => {
        const id = uniq('probe-budget')
        await db.pool.query("INSERT INTO cost_budgets (id, name, scope, amount, tenant_id) VALUES ($1, 'probe', 'global', 1000, 'default')", [id])
        return { method: 'PUT', path: `/api/costops/budgets/${id}`, body: { amount: 2000 } }
      },
    },
  ]

  it.each(cases)('$name: the database refusal is 403 with the fixed hint, no table or policy name, and the route counter moves', async (c) => {
    const p = await c.prepare()
    const before = refusals()[c.route] ?? 0
    const r = await call(c.handler, agentGateBypassed('default'), p.method, p.path, p.body)
    expect(r.status, JSON.stringify(r.body)).toBe(403)
    expect(r.body).toEqual({ error: 'forbidden', hint: RLS_REFUSAL_HINT })
    for (const word of leaks) expect(JSON.stringify(r.body)).not.toContain(word)
    expect(refusals()[c.route] ?? 0).toBe(before + 1)
  })

  it('egress_allowlist DELETE: a row the context cannot delete (0 rows) is 404 not_found, the row stays, and nothing is counted as a refusal', async () => {
    const value = `${uniq('probe')}.example.com`
    const id = (await db.pool.query("INSERT INTO egress_allowlist (value, type, tenant_id) VALUES ($1, 'domain', 'default') RETURNING id", [value])).rows[0].id
    const before = refusals()['DELETE /api/egress-allowlist/' + id] ?? 0
    const r = await call(tryHandleEgressAllowlist, agentGateBypassed('default'), 'DELETE', `/api/egress-allowlist/${id}`)
    expect(r.status, JSON.stringify(r.body)).toBe(404)
    expect(r.body.error).toBe('not_found')
    expect(await countOf('SELECT COUNT(*) AS n FROM egress_allowlist WHERE id = $1', [id])).toBe('1')
    expect(refusals()['DELETE /api/egress-allowlist/' + id] ?? 0).toBe(before)
  })
})

describe('the principals are what the cells say they are', () => {
  it('the bypassed agent reaches the writer: the same request as an admin token succeeds, so the refusal above is the database, not a bad request', async () => {
    // Control for the whole file: one writer, same body, the only difference is the database context.
    const value = `${uniq('probe')}.example.com`
    const agent = await call(tryHandleEgressAllowlist, agentGateBypassed('default'), 'POST', '/api/egress-allowlist', { value, type: 'domain' })
    expect(agent.status).not.toBe(201)
    expect(await countOf('SELECT COUNT(*) AS n FROM egress_allowlist WHERE value = $1', [value])).toBe('0')
    const admin = await call(tryHandleEgressAllowlist, ADMIN_TOKEN, 'POST', '/api/egress-allowlist', { value, type: 'domain' })
    expect(admin.status).toBe(201)
    expect(await countOf('SELECT COUNT(*) AS n FROM egress_allowlist WHERE value = $1', [value])).toBe('1')
  })
})
