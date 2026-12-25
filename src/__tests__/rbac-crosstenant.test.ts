// RBAC + cross-tenant isolation test suite.
//
// Blueprint coverage:
//   1. RBAC positive: admin role -> every endpoint allowed
//   2. RBAC negative: read_only role -> POST /api/memories -> 403
//   3. RBAC negative: viewer role -> POST /api/kanban -> 403
//   4. Cross-tenant leak: tenant-A token sees 0 rows of tenant-B memories (not 403)
//   5. Cross-tenant write: tenant-A token cannot insert into tenant-B kanban (enforced)
//   6. Expired token -> 401
//   7. Revoked token -> 401
//   8. No token -> 401
//   9. Admin default-token -> admin role -> allowed on every GET
//
// Every database cell calls the production function (tenant-scope, memory, messages, recall, token resolution,
// the kanban route) against a throwaway database, so a lost tenant filter in the product turns a cell red.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import type http from 'node:http'
import { checkPermission, resolveRole, resolveTenantId } from '../web/authz.js'
import { resolveAuth, resolveApiToken, type AuthResult } from '../web/auth-gate.js'
import {
  saveAgentMemory, getStaleMemories, getAgentMemories, clearMemoryCache, getAgentConversationThreads,
  recallSearch, insertApiToken, revokeApiToken, getKanbanCard, createTenant,
} from '../db.js'
import { scopeToTenant } from '../web/tenant-scope.js'
import { tryHandleKanban } from '../web/routes/kanban.js'
import type { RouteContext } from '../web/routes/types.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

// The listing cache is module state keyed by agent and tenant: a fresh database needs an empty cache.
beforeEach(() => { clearMemoryCache() })

// ── Fixtures ──────────────────────────────────────────────────────────────────

function sha256hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

const NOW = Math.floor(Date.now() / 1000)

async function insertMemory(agentId: string, category: string, content: string, tenantId: string, at = 0): Promise<void> {
  await dbx.run(
    "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, tenant_id) VALUES ('c', ?, 'semantic', ?, ?, ?, ?, ?)",
    content, at, at, agentId, category, tenantId,
  )
}

async function authFor(rawToken: string): Promise<AuthResult> {
  const req = { headers: { authorization: `Bearer ${rawToken}` } } as unknown as http.IncomingMessage
  return resolveAuth(req, new URL('http://x/api/memories'), '/api/memories', 'GET', 'the-file-token', true)
}

async function kanbanCall(method: 'GET' | 'POST', tenantId: string, body?: object): Promise<{ status: number; body: unknown }> {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as unknown as http.IncomingMessage
  req.method = method
  req.headers = {}
  const out = { status: 200, body: undefined as unknown }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) { if (b) out.body = JSON.parse(b.toString()) },
  } as unknown as http.ServerResponse
  const url = new URL('http://localhost:3420/api/kanban')
  const ctx = { req, res, path: url.pathname, method, url, role: 'agent', tenantId } as unknown as RouteContext
  expect(await tryHandleKanban(ctx)).toBe(true)
  return out
}

const TOKEN_AUTH: AuthResult = { kind: 'token' }
const NONE_AUTH: AuthResult = { kind: 'none' }

function deviceAuth(name = 'agent-a'): AuthResult {
  return { kind: 'device', device: name, deviceId: 1 }
}
function sessionAuth(user = 'agent-b'): AuthResult {
  return { kind: 'session', user }
}

// ── 1. RBAC positive: admin -> all endpoints allowed ─────────────────────────

describe('RBAC positive -- admin role', () => {
  const endpoints: [string, string][] = [
    ['GET', '/api/memories'],
    ['POST', '/api/memories'],
    ['DELETE', '/api/memories/1'],
    ['GET', '/api/kanban'],
    ['POST', '/api/kanban'],
    ['PATCH', '/api/kanban/x'],
    ['DELETE', '/api/kanban/x'],
    ['GET', '/api/agents'],
    ['POST', '/api/messages'],
    ['GET', '/api/approvals'],
    ['POST', '/api/approvals'],
    ['GET', '/api/blackboard'],
    ['POST', '/api/blackboard'],
    ['GET', '/api/admin/tokens'],
    ['POST', '/api/admin/tokens/1/rotate'],
    ['GET', '/api/federation/manifest'],
    ['POST', '/api/federation/inbox'],
  ]

  for (const [method, path] of endpoints) {
    it(`allows ${method} ${path}`, () => {
      expect(checkPermission(TOKEN_AUTH, method, path).allowed).toBe(true)
    })
  }
})

// ── 2. RBAC negative: read_only -> no writes ──────────────────────────────────

describe('RBAC negative -- read_only role (via session with viewer default)', () => {
  // The current resolveRole() maps session -> viewer; once the api_tokens table
  // grants explicit read_only role, the same checkPermission() logic applies.
  // We test checkPermission() directly with the permission that read_only lacks.

  it('POST /api/memories -> 403 for session (viewer)', () => {
    const result = checkPermission(sessionAuth(), 'POST', '/api/memories')
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.status).toBe(403)
  })

  it('DELETE /api/memories/1 -> 403 for session', () => {
    const result = checkPermission(sessionAuth(), 'DELETE', '/api/memories/1')
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.status).toBe(403)
  })
})

// ── 3. RBAC negative: viewer -> no kanban write ───────────────────────────────

describe('RBAC negative -- viewer role', () => {
  it('POST /api/kanban -> 403 for session (viewer)', () => {
    const result = checkPermission(sessionAuth(), 'POST', '/api/kanban')
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.status).toBe(403)
  })

  it('PATCH /api/kanban/x -> 403 for session', () => {
    const result = checkPermission(sessionAuth(), 'PATCH', '/api/kanban/x')
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.status).toBe(403)
  })
})

// ── 4. Cross-tenant leak: 0 rows, not 403 ────────────────────────────────────

describe('Cross-tenant isolation -- no data leakage', () => {
  beforeEach(async () => {
    // Insert memories for two different tenants under the same agent_id.
    await insertMemory('agent-a', 'warm', 'secret-b', 'tenant-b')
    await insertMemory('agent-a', 'warm', 'public-a', 'tenant-a')
  })

  it('tenant-A scope returns 0 rows of tenant-B memories (not 403)', async () => {
    const rows = await scopeToTenant('tenant-a').memories.list('agent-a')
    // tenant-A only sees its own row, not tenant-B's
    expect(rows).toHaveLength(1)
    expect(rows[0]!.tenant_id).toBe('tenant-a')
  })

  it('tenant-B scope cannot see tenant-A memories', async () => {
    const rows = await scopeToTenant('tenant-b').memories.list('agent-a')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.tenant_id).toBe('tenant-b')
  })

  it('cross-tenant: no tenant-B row appears in tenant-A listing (0 leaks)', async () => {
    const rows = await scopeToTenant('tenant-a').memories.list('agent-a')
    const leaked = rows.filter((r) => r.tenant_id !== 'tenant-a')
    expect(leaked).toHaveLength(0)
  })
})

// ── 5. Cross-tenant write isolation ──────────────────────────────────────────

describe('Cross-tenant isolation -- write cannot cross tenant boundary', () => {
  it('scopeToTenant always writes the scoped tenant_id, not a caller-supplied one', async () => {
    await scopeToTenant('tenant-a').kanban.insert('card-1', 'Task for A')

    // Verify the row is stamped with tenant-a, not anything else.
    expect((await getKanbanCard('card-1'))?.tenant_id).toBe('tenant-a')
    // tenant-b scope does not see it.
    expect(await scopeToTenant('tenant-b').kanban.list()).toHaveLength(0)

    // And through the route: a tenant_id named in the body of a tenant-bound caller is not the one stored.
    const created = await kanbanCall('POST', 'tenant-a', { title: 'Task naming another tenant', tenant_id: 'tenant-b' })
    expect(created.status).toBe(200)
    const id = (created.body as { id: string }).id
    expect((await getKanbanCard(id))?.tenant_id).toBe('tenant-a')
    expect((await kanbanCall('GET', 'tenant-b')).body).toEqual([])
  })

  it('RBAC: agent role cannot reach /api/admin/* (write blocked at permission layer)', () => {
    const result = checkPermission(deviceAuth(), 'POST', '/api/admin/tokens')
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.status).toBe(403)
  })
})

// ── 6. Expired token -> 401 ───────────────────────────────────────────────────

describe('Token lifecycle -- expired token', () => {
  beforeEach(async () => {
    await insertApiToken({ tokenHash: sha256hex('expired-raw-token'), name: 'expired-agent', role: 'agent', tenantId: 'default', createdAt: NOW - 7200, expiresAt: NOW - 3600 })
  })

  it('resolveApiToken finds no valid token for an expired one', async () => {
    expect(await resolveApiToken('expired-raw-token')).toEqual({ found: false, registeredButInvalid: true })
  })

  it('an expired token authenticates as nobody -> 401', async () => {
    const auth = await authFor('expired-raw-token')
    expect(auth.kind).toBe('none')
    const result = checkPermission(auth, 'GET', '/api/memories')
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.status).toBe(401)
  })
})

// ── 7. Revoked token -> 401 ───────────────────────────────────────────────────

describe('Token lifecycle -- revoked token', () => {
  it('a revoked token authenticates as nobody -> 401', async () => {
    const row = await insertApiToken({ tokenHash: sha256hex('revoked-raw-token'), name: 'revoked-agent', role: 'agent', tenantId: 'default', createdAt: NOW - 3600, expiresAt: null })
    await revokeApiToken(row.id, NOW - 1800)

    expect(await resolveApiToken('revoked-raw-token')).toEqual({ found: false, registeredButInvalid: true })
    const result = checkPermission(await authFor('revoked-raw-token'), 'GET', '/api/memories')
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.status).toBe(401)
  })
})

// ── 8. No token -> 401 ───────────────────────────────────────────────────────

describe('No credentials -> 401', () => {
  it('kind=none -> 401 regardless of path', () => {
    const result = checkPermission(NONE_AUTH, 'GET', '/api/memories')
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.status).toBe(401)
  })

  it('kind=none -> 401 even for read-only endpoint', () => {
    const result = checkPermission(NONE_AUTH, 'GET', '/api/agents')
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.status).toBe(401)
  })
})

// ── 9. Admin default-token backward-compat ────────────────────────────────────

describe('Default admin token backward-compat', () => {
  // The dashboard bearer (kind='token') must remain fully operational.
  // This block proves the guarantee does not silently break.

  const getEndpoints: [string, string][] = [
    ['GET', '/api/memories'],
    ['GET', '/api/kanban'],
    ['GET', '/api/agents'],
    ['GET', '/api/approvals'],
    ['GET', '/api/blackboard'],
    ['GET', '/api/admin/tokens'],
  ]

  for (const [method, path] of getEndpoints) {
    it(`allows ${method} ${path}`, () => {
      expect(checkPermission(TOKEN_AUTH, method, path).allowed).toBe(true)
    })
  }

  it('resolveRole returns admin for kind=token', () => {
    expect(resolveRole(TOKEN_AUTH)).toBe('admin')
  })
})

// ── Valid active token resolves correctly ─────────────────────────────────────

describe('Token lifecycle -- valid active token', () => {
  beforeEach(async () => {
    await createTenant('tenant-a', 'Tenant A')
    await insertApiToken({ tokenHash: sha256hex('valid-raw-token'), name: 'active-agent', role: 'agent', tenantId: 'tenant-a', createdAt: NOW - 60, expiresAt: NOW + 86400 })
  })

  it('resolveApiToken returns the role and tenant of a valid active token', async () => {
    expect(await resolveApiToken('valid-raw-token')).toMatchObject({ found: true, role: 'agent', tenantId: 'tenant-a' })
  })

  it('resolveApiToken finds nothing for an unknown token', async () => {
    expect(await resolveApiToken('unknown-token-xyz')).toEqual({ found: false, registeredButInvalid: false })
  })
})

// ── Admin bypass: admin session sees all tenants ──────────────────────────────
//
// Verifies that role===admin is the correct bypass signal (not tenantId===null)
// and that the scopeToTenant wrapper still isolates non-admin callers.

describe('Admin bypass -- admin role bypasses tenant filter', () => {
  beforeEach(async () => {
    await insertMemory('agent-a', 'warm', 'data-a', 'tenant-a')
    await insertMemory('agent-a', 'warm', 'data-b', 'tenant-b')
  })

  it('resolveRole returns admin for a session with role=admin', () => {
    const auth: AuthResult = { kind: 'session', user: 'admin-user', role: 'admin', tenantId: null }
    expect(resolveRole(auth)).toBe('admin')
  })

  it('resolveTenantId returns null for admin session (global scope)', () => {
    const auth: AuthResult = { kind: 'session', user: 'admin-user', role: 'admin', tenantId: null }
    expect(resolveTenantId(auth)).toBeNull()
  })

  it('admin role grants access to all endpoints (checkPermission)', () => {
    const auth: AuthResult = { kind: 'session', user: 'admin-user', role: 'admin', tenantId: null }
    expect(checkPermission(auth, 'GET', '/api/memories').allowed).toBe(true)
    expect(checkPermission(auth, 'DELETE', '/api/memories/1').allowed).toBe(true)
    expect(checkPermission(auth, 'GET', '/api/kanban').allowed).toBe(true)
    expect(checkPermission(auth, 'POST', '/api/kanban').allowed).toBe(true)
  })

  it('an unscoped (admin) listing sees rows from all tenants', async () => {
    const rows = await getAgentMemories('agent-a')
    expect(rows).toHaveLength(2)
  })

  it('scoped tenant-a caller only sees tenant-a rows (not admin bypass)', async () => {
    const rows = await scopeToTenant('tenant-a').memories.list('agent-a')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.tenant_id).toBe('tenant-a')
  })

  it('scoped tenant-b caller only sees tenant-b rows (not admin bypass)', async () => {
    const rows = await scopeToTenant('tenant-b').memories.list('agent-a')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.tenant_id).toBe('tenant-b')
  })
})

// ── 12. Shared-tier isolation -- real getAgentMemories ────────────────────────
//
// Acceptance criterion:
//   tenant_A category=shared memory MUST NOT appear in a tenant_B recall
//   of the same agent.

describe('shared-tier isolation -- real getAgentMemories', () => {
  const recallForTenant = (agentId: string, tenantId: string) => getAgentMemories(agentId, 50, undefined, tenantId)

  beforeEach(async () => {
    // tenant-a owns a shared-tier memory for agent-a
    await insertMemory('agent-a', 'shared', 'tenant-a shared secret', 'tenant-a', 100)
    // tenant-b owns a warm-tier memory for agent-a
    await insertMemory('agent-a', 'warm', 'tenant-b warm data', 'tenant-b', 100)
    // tenant-b also owns its own shared-tier memory for agent-a
    await insertMemory('agent-a', 'shared', 'tenant-b shared data', 'tenant-b', 90)
  })

  it('tenant-B recall does NOT include tenant-A shared memory', async () => {
    const rows = await recallForTenant('agent-a', 'tenant-b')
    const leaked = rows.filter(r => r.tenant_id === 'tenant-a')
    expect(leaked).toHaveLength(0)
  })

  it('tenant-B recall includes its OWN shared-tier memory', async () => {
    const rows = await recallForTenant('agent-a', 'tenant-b')
    const ownShared = rows.filter(r => r.category === 'shared' && r.tenant_id === 'tenant-b')
    expect(ownShared).toHaveLength(1)
  })

  it('tenant-A recall returns tenant-A shared memory but not tenant-B data', async () => {
    const rows = await recallForTenant('agent-a', 'tenant-a')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.tenant_id).toBe('tenant-a')
    expect(rows[0]!.category).toBe('shared')
  })

  it('zero rows leaked across tenants (exhaustive check)', async () => {
    const rowsA = await recallForTenant('agent-a', 'tenant-a')
    const rowsB = await recallForTenant('agent-a', 'tenant-b')
    for (const r of rowsA) expect(r.tenant_id).toBe('tenant-a')
    for (const r of rowsB) expect(r.tenant_id).toBe('tenant-b')
  })
})

// ── 13. Threads cross-tenant isolation -- real getAgentConversationThreads ─────
//
// Acceptance criterion:
//   Non-admin tenant_B caller must NOT see tenant_A message threads.

describe('threads isolation -- real getAgentConversationThreads', () => {
  const insertMessage = (from: string, to: string, content: string, tenant: string, at: number) =>
    dbx.run('INSERT INTO agent_messages (from_agent, to_agent, content, tenant_id, created_at) VALUES (?, ?, ?, ?, ?)', from, to, content, tenant, at)

  beforeEach(async () => {
    await insertMessage('agent-a', 'agent-b', 'tenant-a msg', 'tenant-a', 1000)
    await insertMessage('agent-c', 'agent-a', 'tenant-b msg', 'tenant-b', 2000)
  })

  it('tenant-B threads do NOT include tenant-A agents', async () => {
    const threads = await getAgentConversationThreads('tenant-b')
    const agentNames = threads.map(t => t.agent)
    expect(agentNames).not.toContain('agent-b')
    expect(agentNames.sort()).toEqual(['agent-a', 'agent-c'])
  })

  it('tenant-A threads do NOT include tenant-B agents', async () => {
    const threads = await getAgentConversationThreads('tenant-a')
    const agentNames = threads.map(t => t.agent)
    expect(agentNames).not.toContain('agent-c')
    expect(agentNames.sort()).toEqual(['agent-a', 'agent-b'])
  })

  it('zero cross-tenant agent leakage -- agents exclusive to tenant-A never appear in tenant-B listing', async () => {
    const bThreads = await getAgentConversationThreads('tenant-b')
    // agent-b only appears in tenant-a messages; must not leak into tenant-b threads
    expect(bThreads.map(t => t.agent)).not.toContain('agent-b')
    // agent-c only appears in tenant-b messages; must not leak into tenant-a threads
    const aThreads = await getAgentConversationThreads('tenant-a')
    expect(aThreads.map(t => t.agent)).not.toContain('agent-c')
    // the count and the last message of a party both sides know stay inside the tenant
    expect(bThreads.find(t => t.agent === 'agent-a')).toMatchObject({ count: 1, lastMessage: { content: 'tenant-b msg' } })
    expect(aThreads.find(t => t.agent === 'agent-a')).toMatchObject({ count: 1, lastMessage: { content: 'tenant-a msg' } })
  })
})

// ── 14. /api/recall memories cross-tenant isolation -- real recallSearch ──────
//
// Acceptance criterion:
//   Non-admin tenant_B recall MUST NOT return tenant_A memories.
//   daily_logs have no tenant_id (Jonas Q3 decision) -- logs are not filtered.

describe('/api/recall memories isolation -- real recallSearch', () => {
  const recallMemsForTenant = async (agentId: string, tenantId: string, query: string) =>
    (await recallSearch(query, agentId, 50, tenantId)).memories

  beforeEach(async () => {
    await insertMemory('agent-a', 'shared', 'tenant-a project context', 'tenant-a', 100)
    await insertMemory('agent-a', 'warm', 'tenant-b agent-a memory', 'tenant-b', 90)
  })

  it('tenant-B recall does NOT return tenant-A shared memories', async () => {
    const rows = await recallMemsForTenant('agent-a', 'tenant-b', 'context')
    // 'tenant-a project context' matches the query but belongs to tenant-a
    expect(rows.filter(r => r.tenant_id === 'tenant-a')).toHaveLength(0)
  })

  it('tenant-A recall does NOT return tenant-B memories', async () => {
    const rows = await recallMemsForTenant('agent-a', 'tenant-a', 'memory')
    expect(rows.filter(r => r.tenant_id === 'tenant-b')).toHaveLength(0)
  })

  it('tenant-B recall returns its OWN memories', async () => {
    const rows = await recallMemsForTenant('agent-a', 'tenant-b', 'agent-a')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.tenant_id).toBe('tenant-b')
  })
})

// ── 15. /api/memories/stale cross-tenant isolation -- real getStaleMemories ────
//
// Acceptance criterion:
//   Non-admin tenant_B GET /api/memories/stale MUST NOT return tenant_A memories.

describe('/api/memories/stale isolation -- real getStaleMemories', () => {
  const now = Math.floor(Date.now() / 1000)

  beforeEach(async () => {
    // tenant-a shared memory -- would leak to tenant-b without the tenant filter
    const r1 = await saveAgentMemory('agent-a', 'tenant-a stale shared', 'shared', undefined, false, 'tenant-a')
    await dbx.run('UPDATE memories SET updated_at = ? WHERE id = ?', now, r1.id)
    // tenant-b own warm memory
    const r2 = await saveAgentMemory('agent-a', 'tenant-b warm memory', 'warm', undefined, false, 'tenant-b')
    await dbx.run('UPDATE memories SET updated_at = ? WHERE id = ?', now, r2.id)
  })

  it('tenant-B stale does NOT return tenant-A shared memories', async () => {
    const rows = await getStaleMemories('agent-a', 'tenant-b')
    expect(rows.filter(r => r.tenant_id === 'tenant-a')).toHaveLength(0)
  })

  it('tenant-A stale does NOT return tenant-B memories', async () => {
    const rows = await getStaleMemories('agent-a', 'tenant-a')
    expect(rows.filter(r => r.tenant_id === 'tenant-b')).toHaveLength(0)
  })

  it('tenant-B stale returns its OWN memories', async () => {
    const rows = await getStaleMemories('agent-a', 'tenant-b')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.tenant_id).toBe('tenant-b')
  })
})
