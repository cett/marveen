// The named jobs of the api_tokens writers (src/db/api-tokens.ts: mintApiToken, rotateApiTokenInScope, revokeApiTokenInScope,
// revokeApiTokensForAgent) and their scope rule, against real PostgreSQL with forced row-level security (the backend booted as the
// APP role). The job lifts the table policy for ONE transaction, so the wall between tenants has to live in the code and in the SQL:
//   - a tenant context writes only its own tenant (an insert for another tenant throws, an update carries the tenant, the row of
//     another tenant is "not found" and unchanged),
//   - an admin or system context acts on any tenant, with the tenant named in the SQL,
//   - an agent, viewer or public context, and a call without any context, throw: an agent request must never use the admin-token job.
// Every refusal cell checks the DATABASE through the admin pool (the oracle), not only the answer. The route cells call the real
// handler inside the request opener the web server uses. Neutral fixtures only.
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import {
  ApiTokenAlreadyRevokedError, ApiTokenNotFoundError, ApiTokenScopeError, ApiTokenTenantMismatchError, InvalidTokenTenantError,
  mintApiToken, revokeApiTokenInScope, revokeApiTokenRowInScope, revokeApiTokensForAgent, rotateApiTokenInScope,
} from '../../db/api-tokens.js'
import { dbx } from '../../db/facade.js'
import { deleteTenant, getTenant } from '../../db/observability.js'
import { hasPermission, resolveRequiredPermission, type Role } from '../../web/rbac.js'
import { tryHandleAdminTokens } from '../../web/routes/tokens.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import type { RouteContext } from '../../web/routes/types.js'

let db: PgTestDb
beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})
afterAll(async () => { setBackend(null); await db.close() })

beforeEach(async () => {
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-t1', 'Tenant 1', 1), ('tenant-t2', 'Tenant 2', 1) ON CONFLICT DO NOTHING")
})

const NOW = 1_800_000_000
const nameOf = (p: string): string => `${p}-${randomBytes(3).toString('hex')}`
const hashOf = (): string => randomBytes(32).toString('hex')

/** A token row seeded through the admin pool (the owner of the data, not the app role). */
async function seed(tenant: string, role: string, opts: { agentId?: string; expiresAt?: number | null; revokedAt?: number | null } = {}): Promise<{ id: number; name: string }> {
  const name = nameOf(`probe-${tenant}-${role}`)
  const r = await db.pool.query(
    'INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, expires_at, revoked_at, agent_id) VALUES ($1, $2, $3, $4, 1, $5, $6, $7) RETURNING id',
    [hashOf(), name, role, tenant, opts.expiresAt ?? null, opts.revokedAt ?? null, opts.agentId ?? null])
  return { id: r.rows[0].id as number, name }
}
const rowOf = async (id: number): Promise<{ tenant_id: string; role: string; revoked_at: number | null; expires_at: number | null } | undefined> =>
  (await db.pool.query('SELECT tenant_id, role, revoked_at, expires_at FROM api_tokens WHERE id = $1', [id])).rows[0]
const countByName = async (name: string): Promise<number> =>
  Number((await db.pool.query('SELECT COUNT(*) AS n FROM api_tokens WHERE name = $1', [name])).rows[0].n)
const replacementsOf = async (id: number): Promise<number> =>
  Number((await db.pool.query('SELECT COUNT(*) AS n FROM api_tokens WHERE rotated_from = $1', [id])).rows[0].n)
const failure = (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (e: unknown) => e)

const mintInput = (tenantId: string, role = 'admin'): Parameters<typeof mintApiToken>[0] =>
  ({ tokenHash: hashOf(), name: nameOf('probe-mint'), role, tenantId, createdAt: NOW, expiresAt: null })

// ---- the contexts that may NOT use the writers ---------------------------------------------------------------------------

type Opener = (fn: () => Promise<unknown>) => Promise<unknown>
const FORBIDDEN_CONTEXTS: Array<[string, Opener]> = [
  ['an agent context', (fn) => runAs.agent('agent-a', 'tenant-t1', fn)],
  ['a viewer context', (fn) => runAs.viewer('http-global-viewer', fn)],
  ['a public context', (fn) => runAs.public('http-public', fn)],
  ['no context at all', (fn) => fn()],
]

describe('the db functions THROW in an agent, viewer, public or missing context (an agent request can never use the admin-token job)', () => {
  it.each(FORBIDDEN_CONTEXTS)('%s: mint, rotate, revoke and the agent revoke throw ApiTokenScopeError and change nothing', async (_label, open) => {
    const target = await seed('tenant-t1', 'admin', { agentId: 'agent-a' })
    const input = mintInput('tenant-t1')
    for (const run of [
      () => mintApiToken(input),
      () => rotateApiTokenInScope(target.id, hashOf(), NOW, null),
      () => revokeApiTokenInScope(target.id, NOW),
      () => revokeApiTokensForAgent('agent-a', NOW),
    ]) {
      expect(await failure(open(run))).toBeInstanceOf(ApiTokenScopeError)
    }
    expect(await countByName(input.name)).toBe(0)
    expect((await rowOf(target.id))?.revoked_at).toBeNull()
    expect(await replacementsOf(target.id)).toBe(0)
  })

  it('the agent context carries a tenant and still throws: the tenant of an agent request never opens the job', async () => {
    const err = await failure(runAs.agent('agent-a', 'tenant-t1', () => mintApiToken(mintInput('tenant-t1', 'read_only'))))
    expect(err).toBeInstanceOf(ApiTokenScopeError)
    expect((err as ApiTokenScopeError).reason).toBe('agent_context')
  })
})

// ---- a tenant context: its own tenant only -------------------------------------------------------------------------------

describe('a tenant context writes its own tenant and nothing else', () => {
  it('mint for its own tenant: the token lands (the job carries it); an admin token takes the default tenant only', async () => {
    const input = mintInput('tenant-t1', 'read_only')
    const row = await runAs.tenant('tenant-t1', () => mintApiToken(input))
    expect(row).toMatchObject({ tenant_id: 'tenant-t1', role: 'read_only' })
    expect(await countByName(input.name)).toBe(1)
    const admin = mintInput('tenant-t1', 'admin')
    expect(await failure(runAs.tenant('tenant-t1', () => mintApiToken(admin)))).toMatchObject({ reason: 'admin_not_default' })
    expect(await countByName(admin.name)).toBe(0)
  })

  it.each(['admin', 'read_only'])('mint a %s token for ANOTHER tenant: throws ApiTokenTenantMismatchError, no row', async (role) => {
    const input = mintInput('tenant-t2', role)
    expect(await failure(runAs.tenant('tenant-t1', () => mintApiToken(input)))).toBeInstanceOf(ApiTokenTenantMismatchError)
    expect(await countByName(input.name)).toBe(0)
  })

  it('rotate and revoke of another tenant token: not found, the row is unchanged and has no replacement', async () => {
    const target = await seed('tenant-t2', 'admin')
    expect(await failure(runAs.tenant('tenant-t1', () => rotateApiTokenInScope(target.id, hashOf(), NOW, null)))).toBeInstanceOf(ApiTokenNotFoundError)
    expect(await failure(runAs.tenant('tenant-t1', () => revokeApiTokenInScope(target.id, NOW)))).toBeInstanceOf(ApiTokenNotFoundError)
    expect(await rowOf(target.id)).toMatchObject({ tenant_id: 'tenant-t2', revoked_at: null })
    expect(await replacementsOf(target.id)).toBe(0)
  })

  it('rotate and revoke of its OWN token work, and the replacement keeps tenant, name and role', async () => {
    const own = await seed('tenant-t1', 'read_only')
    const next = await runAs.tenant('tenant-t1', () => rotateApiTokenInScope(own.id, hashOf(), NOW, null))
    expect(next).toMatchObject({ tenant_id: 'tenant-t1', role: 'read_only', name: own.name, rotated_from: own.id })
    expect((await rowOf(own.id))?.revoked_at).toBe(NOW)
    const revoked = await runAs.tenant('tenant-t1', () => revokeApiTokenInScope(next.id, NOW + 5))
    expect(revoked.id).toBe(next.id)
    expect((await rowOf(next.id))?.revoked_at).toBe(NOW + 5)
  })

  // An admin row is writable by a privileged context only (migration 0011): these writes succeed through the job alone.
  it("an admin token of the default tenant, from that tenant's context: mint, rotate and revoke work (the job carries the admin row)", async () => {
    const input = mintInput('default', 'admin')
    const minted = await runAs.tenant('default', () => mintApiToken(input))
    expect(minted).toMatchObject({ tenant_id: 'default', role: 'admin' })
    const next = await runAs.tenant('default', () => rotateApiTokenInScope(minted.id, hashOf(), NOW, null))
    expect(next).toMatchObject({ tenant_id: 'default', role: 'admin', name: input.name, rotated_from: minted.id })
    expect((await rowOf(minted.id))?.revoked_at).toBe(NOW)
    await runAs.tenant('default', () => revokeApiTokenInScope(next.id, NOW + 5))
    expect((await rowOf(next.id))?.revoked_at).toBe(NOW + 5)
  })

  it('the UPDATE carries the tenant on its own, behind the filtered read: the statement hits no row of another tenant', async () => {
    const other = await seed('tenant-t2', 'admin')
    const row = (await db.pool.query('SELECT * FROM api_tokens WHERE id = $1', [other.id])).rows[0]
    const changes = await runAs.system('probe-job', () => dbx.tx((tx) => revokeApiTokenRowInScope(tx, row, { kind: 'tenant', tenantId: 'tenant-t1' }, NOW)))
    expect(changes).toBe(0)
    expect((await rowOf(other.id))?.revoked_at).toBeNull()
    // the control: the same statement for the tenant of the row hits it, and a privileged scope names the row's own tenant
    expect(await runAs.system('probe-job', () => dbx.tx((tx) => revokeApiTokenRowInScope(tx, row, { kind: 'privileged' }, NOW)))).toBe(1)
  })

  it('a tenant admin token of the default tenant never reaches another tenant either (the default tenant is a tenant like the others)', async () => {
    const target = await seed('tenant-t1', 'read_only')
    expect(await failure(runAs.tenant('default', () => revokeApiTokenInScope(target.id, NOW)))).toBeInstanceOf(ApiTokenNotFoundError)
    expect(await failure(runAs.tenant('default', () => mintApiToken(mintInput('tenant-t1', 'read_only'))))).toBeInstanceOf(ApiTokenTenantMismatchError)
    expect((await rowOf(target.id))?.revoked_at).toBeNull()
  })
})

// ---- admin and system contexts: any tenant, named in the SQL -------------------------------------------------------------

describe('an admin session (no tenant) and a system job act on any tenant, with the tenant named in the SQL', () => {
  const OPENERS: Array<[string, Opener]> = [
    ['a tenant-less admin session', (fn) => runAs.admin('http-admin', fn)],
    ['a system job', (fn) => runAs.system('probe-job', fn)],
  ]

  it.each(OPENERS)('%s: mints, rotates and revokes a tenant-t2 token', async (_label, open) => {
    const input = mintInput('tenant-t2', 'read_only')
    const minted = await open(() => mintApiToken(input)) as { id: number; tenant_id: string }
    expect(minted.tenant_id).toBe('tenant-t2')
    const rotated = await open(() => rotateApiTokenInScope(minted.id, hashOf(), NOW, null)) as { id: number; tenant_id: string }
    expect(rotated.tenant_id).toBe('tenant-t2')
    expect((await rowOf(minted.id))?.revoked_at).toBe(NOW)
    await open(() => revokeApiTokenInScope(rotated.id, NOW + 1))
    expect((await rowOf(rotated.id))?.revoked_at).toBe(NOW + 1)
  })

  it.each(OPENERS)('%s: mints, rotates and revokes a default-tenant admin token', async (_label, open) => {
    const minted = await open(() => mintApiToken(mintInput('default', 'admin'))) as { id: number }
    const rotated = await open(() => rotateApiTokenInScope(minted.id, hashOf(), NOW, null)) as { id: number; role: string }
    expect(rotated.role).toBe('admin')
    await open(() => revokeApiTokenInScope(rotated.id, NOW + 1))
    expect((await rowOf(rotated.id))?.revoked_at).toBe(NOW + 1)
  })

  it('the target tenant must exist: a mint for an unknown tenant throws InvalidTokenTenantError and writes nothing', async () => {
    const input = mintInput('tenant-gone', 'read_only')
    expect(await failure(runAs.admin('http-admin', () => mintApiToken(input)))).toBeInstanceOf(InvalidTokenTenantError)
    expect(await countByName(input.name)).toBe(0)
  })

  it('a row with a tenant that no longer exists is not carried forward by a rotation: the old token is left as it was', async () => {
    const stale = await seed('tenant-ghost', 'read_only')
    expect(await failure(runAs.admin('http-admin', () => rotateApiTokenInScope(stale.id, hashOf(), NOW, null)))).toBeInstanceOf(InvalidTokenTenantError)
    expect((await rowOf(stale.id))?.revoked_at).toBeNull()
    expect(await replacementsOf(stale.id)).toBe(0)
  })
})

// ---- rotation details -----------------------------------------------------------------------------------------------------

describe('rotation edge cases', () => {
  it('expires_in_days sets the replacement expiry from now; without it the old expiry is kept', async () => {
    const withExpiry = await seed('tenant-t1', 'read_only', { expiresAt: NOW + 1000 })
    const kept = await runAs.tenant('tenant-t1', () => rotateApiTokenInScope(withExpiry.id, hashOf(), NOW, null))
    expect(kept.expires_at).toBe(NOW + 1000)
    const reset = await runAs.tenant('tenant-t1', () => rotateApiTokenInScope(kept.id, hashOf(), NOW, 3))
    expect(reset.expires_at).toBe(NOW + 3 * 86400)
  })

  it('a revoked token is not rotated and not revoked again: ApiTokenAlreadyRevokedError, the first revoke time stays', async () => {
    const gone = await seed('tenant-t1', 'read_only', { revokedAt: 42 })
    expect(await failure(runAs.tenant('tenant-t1', () => rotateApiTokenInScope(gone.id, hashOf(), NOW, null)))).toBeInstanceOf(ApiTokenAlreadyRevokedError)
    expect(await failure(runAs.tenant('tenant-t1', () => revokeApiTokenInScope(gone.id, NOW)))).toBeInstanceOf(ApiTokenAlreadyRevokedError)
    expect((await rowOf(gone.id))?.revoked_at).toBe(42)
    expect(await replacementsOf(gone.id)).toBe(0)
  })

  it('two rotations of the same token at once: exactly one wins, the other is "already revoked", one replacement exists', async () => {
    const target = await seed('default', 'admin')
    // A warm pool: on a cold one the second transaction starts after the first has committed, and the cell is green without
    // the revoke guard. Four parallel sleeps open the app-role connections first, so the two rotations really overlap.
    await Promise.all(Array.from({ length: 4 }, () => db.appPool.query('SELECT pg_sleep(0.02)')))
    const results = await Promise.all([1, 2].map(() => failure(runAs.tenant('default', () => rotateApiTokenInScope(target.id, hashOf(), NOW, null)))))
    expect(results.filter((r) => r === undefined)).toHaveLength(1)
    expect(results.filter((r) => r instanceof ApiTokenAlreadyRevokedError)).toHaveLength(1)
    expect(await replacementsOf(target.id)).toBe(1)
  })
})

// ---- the revoke of an agent's tokens (agent delete) --------------------------------------------------------------------------

describe('revokeApiTokensForAgent: that agent in the ambient tenant, nothing else', () => {
  it('from a tenant-t1 context: only the agent-a tokens of tenant-t1 go; the same agent id in tenant-t2 and another agent in tenant-t1 are untouched', async () => {
    const mine = await seed('tenant-t1', 'fleet_agent', { agentId: 'agent-del' })
    const sameNameOtherTenant = await seed('tenant-t2', 'fleet_agent', { agentId: 'agent-del' })
    const otherAgent = await seed('tenant-t1', 'fleet_agent', { agentId: 'agent-keep' })
    expect(await runAs.tenant('tenant-t1', () => revokeApiTokensForAgent('agent-del', NOW))).toBe(1)
    expect((await rowOf(mine.id))?.revoked_at).toBe(NOW)
    expect((await rowOf(sameNameOtherTenant.id))?.revoked_at).toBeNull()
    expect((await rowOf(otherAgent.id))?.revoked_at).toBeNull()
  })

  it('from an admin session or a system job (the CLI): the agent tokens of every tenant go, other agents stay', async () => {
    const a = await seed('tenant-t1', 'fleet_agent', { agentId: 'agent-cli' })
    const b = await seed('tenant-t2', 'fleet_agent', { agentId: 'agent-cli' })
    const other = await seed('tenant-t2', 'fleet_agent', { agentId: 'agent-keep' })
    expect(await runAs.system('probe-cli', () => revokeApiTokensForAgent('agent-cli', NOW))).toBe(2)
    expect((await rowOf(a.id))?.revoked_at).toBe(NOW)
    expect((await rowOf(b.id))?.revoked_at).toBe(NOW)
    expect((await rowOf(other.id))?.revoked_at).toBeNull()
  })
})

// ---- deleteTenant, step 2 ------------------------------------------------------------------------------------------------------

describe('deleteTenant revokes the tokens of the deleted tenant and of no other (measured: it runs in the ambient context, no job of its own)', () => {
  it('from an admin session: the tombstone covers tenant-del only; the tokens of tenant-t1 stay active', async () => {
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-del', 'Tenant Del', 1) ON CONFLICT DO NOTHING")
    const gone = await seed('tenant-del', 'admin')
    const stays = await seed('tenant-t1', 'admin')
    await runAs.admin('http-admin', () => deleteTenant('tenant-del'))
    expect((await rowOf(gone.id))?.revoked_at).not.toBeNull()
    expect((await rowOf(stays.id))?.revoked_at).toBeNull()
  })

  it('measured: from a tenant context (a default-tenant bearer is one) the tenant row and its tokens are not even visible, so nothing is revoked; the route answers 404 first', async () => {
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-del2', 'Tenant Del 2', 1) ON CONFLICT DO NOTHING")
    const survivor = await seed('tenant-del2', 'admin')
    const seen = await runAs.tenant('default', () => getTenant('tenant-del2'))
    expect(seen).toBeUndefined()
    await runAs.tenant('default', () => deleteTenant('tenant-del2')).catch(() => undefined)
    expect((await rowOf(survivor.id))?.revoked_at).toBeNull()
  })
})

// ---- the route, end to end, as a tenant-t1 admin bearer ---------------------------------------------------------------------

interface Who { role: string; tenantId: string | null; kind: 'token' | 'session' }
const TENANT_1_ADMIN: Who = { role: 'admin', tenantId: 'tenant-t1', kind: 'token' }
const GLOBAL_ADMIN: Who = { role: 'admin', tenantId: null, kind: 'session' }

async function call(method: string, path: string, who: Who, body?: unknown): Promise<{ status: number; body: any }> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {} })
  const out = { status: 200, body: {} as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = { raw: String(b) } } },
    setHeader() {}, headersSent: false,
  } as never
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = {
    req, res, path: url.pathname, method, url, role: who.role, tenantId: who.tenantId ?? undefined,
    auth: who.kind === 'token' ? { kind: 'token', tokenName: 'probe' } : { kind: 'session', user: 'user-admin' },
  } as unknown as RouteContext
  await runAsRequest({ authenticated: true, role: who.role, tenantId: who.tenantId }, () => tryHandleAdminTokens(ctx))
  return out
}

describe('the token routes as a tenant-t1 admin bearer: its own tenant; an admin token takes the default tenant only', () => {
  it('mint, rotate and revoke a token of its own tenant: 201, 200, 200, with the rows as the oracle', async () => {
    const name = nameOf('probe-route-own')
    const minted = await call('POST', '/api/admin/tokens', TENANT_1_ADMIN, { name, role: 'read_only', tenant_id: 'tenant-t1' })
    expect(minted.status, JSON.stringify(minted.body)).toBe(201)
    expect(await rowOf(minted.body.id)).toMatchObject({ tenant_id: 'tenant-t1', role: 'read_only', revoked_at: null })
    const rotated = await call('POST', `/api/admin/tokens/${minted.body.id}/rotate`, TENANT_1_ADMIN, {})
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200)
    expect((await rowOf(minted.body.id))?.revoked_at).not.toBeNull()
    expect(await rowOf(rotated.body.id)).toMatchObject({ tenant_id: 'tenant-t1', role: 'read_only', revoked_at: null })
    const revoked = await call('DELETE', `/api/admin/tokens/${rotated.body.id}/revoke`, TENANT_1_ADMIN)
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200)
    expect((await rowOf(rotated.body.id))?.revoked_at).not.toBeNull()
  })

  it('an admin token of its own tenant: mint and rotate are 400 with nothing written, revoke works', async () => {
    const name = nameOf('probe-route-admin')
    const minted = await call('POST', '/api/admin/tokens', TENANT_1_ADMIN, { name, role: 'admin', tenant_id: 'tenant-t1' })
    expect(minted.status, JSON.stringify(minted.body)).toBe(400)
    expect(minted.body).toMatchObject({ error: 'invalid_value', field: 'tenant_id' })
    expect(await countByName(name)).toBe(0)
    const stored = await seed('tenant-t1', 'admin')
    const rotated = await call('POST', `/api/admin/tokens/${stored.id}/rotate`, TENANT_1_ADMIN, {})
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(400)
    expect(await rowOf(stored.id)).toMatchObject({ revoked_at: null })
    expect(await replacementsOf(stored.id)).toBe(0)
    expect((await call('DELETE', `/api/admin/tokens/${stored.id}/revoke`, TENANT_1_ADMIN)).status).toBe(200)
  })

  it('an omitted tenant_id means the NEUTRAL default, which is not the tenant of a tenant-t1 admin: 403, no row', async () => {
    const name = nameOf('probe-route-default')
    const r = await call('POST', '/api/admin/tokens', TENANT_1_ADMIN, { name, role: 'read_only' })
    expect(r.status, JSON.stringify(r.body)).toBe(403)
    expect(await countByName(name)).toBe(0)
  })

  it('a tenant-t2 admin token cannot be rotated or revoked from tenant-t1 (admin pool as the oracle): 404, unchanged', async () => {
    const t2 = await seed('tenant-t2', 'admin')
    expect((await call('POST', `/api/admin/tokens/${t2.id}/rotate`, TENANT_1_ADMIN, {})).status).toBe(404)
    expect((await call('DELETE', `/api/admin/tokens/${t2.id}/revoke`, TENANT_1_ADMIN)).status).toBe(404)
    expect(await rowOf(t2.id)).toMatchObject({ tenant_id: 'tenant-t2', revoked_at: null })
    expect(await replacementsOf(t2.id)).toBe(0)
  })

  it('a global admin session (no tenant) acts on any tenant through the same path', async () => {
    const t2 = await seed('tenant-t2', 'read_only')
    const rotated = await call('POST', `/api/admin/tokens/${t2.id}/rotate`, GLOBAL_ADMIN, {})
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200)
    expect(await rowOf(rotated.body.id)).toMatchObject({ tenant_id: 'tenant-t2', role: 'read_only' })
    expect((await call('DELETE', `/api/admin/tokens/${rotated.body.id}/revoke`, GLOBAL_ADMIN)).status).toBe(200)
  })

  it('an unknown token id and an already revoked one keep their answers (404, 409)', async () => {
    expect((await call('DELETE', '/api/admin/tokens/999999/revoke', TENANT_1_ADMIN)).status).toBe(404)
    const gone = await seed('tenant-t1', 'read_only', { revokedAt: 42 })
    expect((await call('DELETE', `/api/admin/tokens/${gone.id}/revoke`, TENANT_1_ADMIN)).status).toBe(409)
    expect((await call('POST', `/api/admin/tokens/${gone.id}/rotate`, TENANT_1_ADMIN, {})).status).toBe(409)
  })
})

// ---- a principal that is not an admin ---------------------------------------------------------------------------------------

describe('a principal that is not an admin is refused by the route itself (RBAC only logs in shadow mode)', () => {
  const NON_ADMINS: Who[] = [
    { role: 'read_only', tenantId: 'tenant-t1', kind: 'token' },
    { role: 'agent', tenantId: 'tenant-t1', kind: 'token' },
    { role: 'viewer', tenantId: 'tenant-t1', kind: 'session' },
  ]

  it.each(NON_ADMINS)('role $role calling the handler directly: mint admin, mint read_only, rotate and revoke are 403 and change nothing', async (who) => {
    const target = await seed('tenant-t1', 'admin')
    const asAdmin = nameOf('probe-np-admin')
    const asReadOnly = nameOf('probe-np-ro')
    expect((await call('POST', '/api/admin/tokens', who, { name: asAdmin, role: 'admin', tenant_id: 'tenant-t1' })).status).toBe(403)
    expect((await call('POST', '/api/admin/tokens', who, { name: asReadOnly, role: 'read_only', tenant_id: 'tenant-t1' })).status).toBe(403)
    expect((await call('POST', `/api/admin/tokens/${target.id}/rotate`, who, {})).status).toBe(403)
    expect((await call('DELETE', `/api/admin/tokens/${target.id}/revoke`, who)).status).toBe(403)
    expect(await countByName(asAdmin)).toBe(0)
    expect(await countByName(asReadOnly)).toBe(0)
    expect(await rowOf(target.id)).toMatchObject({ revoked_at: null })
    expect(await replacementsOf(target.id)).toBe(0)
  })

  it('the real gate says the same: the three routes need admin:all, which no role but admin holds', () => {
    for (const [method, path] of [['POST', '/api/admin/tokens'], ['POST', '/api/admin/tokens/1/rotate'], ['DELETE', '/api/admin/tokens/1/revoke']] as const) {
      const need = resolveRequiredPermission(method, path) ?? 'admin:all'
      expect(need).toBe('admin:all')
      expect(hasPermission('admin' as Role, need)).toBe(true)
      for (const role of ['agent', 'read_only', 'viewer', 'fleet_agent'] as Role[]) expect(hasPermission(role, need)).toBe(false)
    }
  })
})
