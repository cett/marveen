// DELETE /api/admin/tenants/:id against the PostgreSQL app role, in a throw-away database with a temp store (vault.json there).
// A tenant delete removes rows and vault secrets, so it is a person's decision: a bearer (DB token or the legacy file token)
// is refused before anything is read or written, and a deleteTenant that runs in a non-privileged database context throws
// before its first write or vault step. Cells: refusals leave rows and vault intact; a global admin session deletes fully;
// a session can finish a delete whose tenant row is gone and whose secrets remain. Neutral fixtures (tenant-x, tenant-y,
// tenant-gone, owner-a). The keychain is stubbed: no macOS Keychain in this test. Real route, real RLS, real vault file.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { getTenant, deleteTenant, TenantDeleteNotPrivilegedError } from '../../db.js'
import { tryHandleAdminB2b } from '../../web/routes/admin-b2b.js'
import { createSession } from '../../web/auth-sessions.js'
import { SESSION_COOKIE_NAME } from '../../web/auth-gate.js'
import { STORE_DIR } from '../../paths.js'
import { normalizePath } from '../../web/routes/versioning.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import type { RouteContext } from '../../web/routes/types.js'

// channel-monitor looks up tmux/claude at module load (a CI runner has neither): the cells never touch a channel.
vi.mock('../../web/channel-monitor.js', () => ({ hardRestartMarveenChannels: vi.fn().mockReturnValue({ ok: true }) }))
vi.mock('../../web/keychain.js', () => ({
  isKeychainAvailable: () => false,
  keychainStore: () => { throw new Error('keychain stubbed in this test') },
  keychainRetrieve: () => null,
  keychainRetrieveStatus: () => ({ status: 'unavailable' }),
  keychainDelete: () => false,
  KeychainIsolatedError: class extends Error {},
}))

let db: PgTestDb
const NOW = 1_700_000_000
const VAULT = join(STORE_DIR, 'vault.json')

interface Caller { kind: 'token' | 'session'; role: 'admin'; tenantId: string | null; tokenName?: string; user?: string; userId?: number; cookie?: string }

/** The request as web.ts builds it: the route runs inside runAsRequest, the database context is the one of the caller's tenant. */
async function callDelete(tenantId: string, who: Caller): Promise<{ status: number; body: Record<string, unknown> }> {
  const out = { status: 200, body: {} as Record<string, unknown> }
  const res = {
    writeHead(s: number) { out.status = s }, setHeader() {}, headersSent: false,
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = { raw: String(b) } } },
  } as never
  const req = { method: 'DELETE', headers: who.cookie ? { cookie: `${SESSION_COOKIE_NAME}=${who.cookie}` } : {} } as never
  const url = new URL(`http://localhost:3420/api/admin/tenants/${tenantId}`)
  const { path } = normalizePath(url.pathname)
  const ctx = {
    req, res, path, method: 'DELETE', url, role: who.role, tenantId: who.tenantId ?? undefined,
    auth: who.kind === 'token'
      ? (who.tokenName ? { kind: 'token', tokenName: who.tokenName, tenantId: who.tenantId } : { kind: 'token', tenantId: who.tenantId })
      : { kind: 'session', user: who.user, tenantId: who.tenantId },
    tokenAgentId: undefined, identityEnforced: false,
  } as unknown as RouteContext
  try {
    await runAsRequest({ authenticated: true, role: who.role, tenantId: who.tenantId, userId: who.kind === 'session' ? String(who.userId ?? '') : undefined }, () => tryHandleAdminB2b(ctx))
  } catch (err) {
    out.status = 500
    out.body = { error: 'internal_error', name: (err as Error).name }
  }
  return out
}

async function ownerId(): Promise<number> {
  return Number((await db.pool.query("SELECT id FROM dashboard_users WHERE username = 'owner-a'")).rows[0].id)
}

/** A real dashboard session of the global admin owner-a: the row, then the session the login would create. */
async function ownerSession(): Promise<string> {
  const row = await db.pool.query("SELECT id, username FROM dashboard_users WHERE username = 'owner-a'")
  return runAs.system('test-session', () => createSession({ userId: Number(row.rows[0].id), username: row.rows[0].username }))
}

async function state(tenantId: string) {
  const t = await db.pool.query('SELECT id FROM tenants WHERE id = $1', [tenantId])
  const u = await db.pool.query('SELECT username FROM dashboard_users WHERE tenant_id = $1', [tenantId])
  const tok = await db.pool.query('SELECT count(*)::int AS n FROM api_tokens WHERE tenant_id = $1 AND revoked_at IS NULL', [tenantId])
  const entries = (JSON.parse(readFileSync(VAULT, 'utf-8')) as { entries: Array<{ tenant_id: string }> }).entries
  return {
    tenant_row: t.rowCount ?? 0,
    dashboard_users: u.rowCount ?? 0,
    active_tokens: tok.rows[0].n as number,
    vault_entries: entries.filter((e) => e.tenant_id === tenantId).length,
  }
}

function seedVault(): void {
  const entry = (id: string, tenant: string) => ({ id, label: `${id} key`, encrypted: 'AAAAAAAAAAAAAAAAAAAAAA==', tenant_id: tenant, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' })
  writeFileSync(VAULT, JSON.stringify({ entries: [entry('s-x-1', 'tenant-x'), entry('s-x-2', 'tenant-x'), entry('s-y-1', 'tenant-y'), entry('s-g-1', 'tenant-gone')] }))
}

/** Fixtures as the owner's database holds them (the admin pool, the oracle): reset on every cell. */
async function seed(): Promise<void> {
  await db.pool.query("DELETE FROM api_tokens WHERE tenant_id IN ('tenant-x', 'tenant-y', 'tenant-gone')")
  await db.pool.query("DELETE FROM dashboard_users WHERE tenant_id IN ('tenant-x', 'tenant-y') OR username = 'owner-a' OR username = 'x-admin'")
  await db.pool.query("DELETE FROM tenants WHERE id IN ('tenant-x', 'tenant-y')")
  await db.pool.query(
    "INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-x', 'Tenant X', $1), ('tenant-y', 'Tenant Y', $1)",
    [NOW],
  )
  await db.pool.query(
    "INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, role, tenant_id) VALUES ('x-admin', '$hash$', $1, $1, 'admin', 'tenant-x'), ('y-admin', '$hash$', $1, $1, 'admin', 'tenant-y'), ('owner-a', '$hash$', $1, $1, 'admin', NULL)",
    [NOW],
  )
  for (const [hash, tenant] of [['hash-x', 'tenant-x'], ['hash-y', 'tenant-y']]) {
    await db.pool.query("INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES ($1, $1, 'admin', $2, $3)", [hash, tenant, NOW])
  }
  seedVault()
}

beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})

beforeEach(async () => {
  await seed()
})

afterAll(async () => {
  setBackend(null)
  if (db) await db.close()
})

describe('tenant delete: who may delete, and what a refusal leaves behind (PostgreSQL, app role)', () => {
  it('positive control: the default tenant context sees its own row and not another tenant row', async () => {
    const own = await runAs.tenant('default', () => getTenant('default'))
    const other = await runAs.tenant('default', () => getTenant('tenant-x'))
    expect(own).toBeTruthy()
    expect(other).toBeFalsy()
  })

  it('a DB token (bearer, tenant default) is refused before anything is read or written', async () => {
    const before = await state('tenant-x')
    const res = await callDelete('tenant-x', { kind: 'token', role: 'admin', tenantId: 'default', tokenName: 'admin-token-a' })
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ error: 'forbidden', code: 'human_session_required' })
    expect(await state('tenant-x')).toEqual(before)
    expect(before).toEqual({ tenant_row: 1, dashboard_users: 1, active_tokens: 1, vault_entries: 2 })
  })

  it('the legacy file token (no token row) is refused the same way', async () => {
    const before = await state('tenant-x')
    const res = await callDelete('tenant-x', { kind: 'token', role: 'admin', tenantId: 'default' })
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ code: 'human_session_required' })
    expect(await state('tenant-x')).toEqual(before)
  })

  it('a DB token and a global admin session cookie together: 403, rows and vault unchanged', async () => {
    const before = await state('tenant-x')
    const cookie = await ownerSession()
    const res = await callDelete('tenant-x', { kind: 'token', role: 'admin', tenantId: 'default', tokenName: 'admin-token-a', userId: await ownerId(), cookie })
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ error: 'forbidden', code: 'human_session_required' })
    expect(await state('tenant-x')).toEqual(before)
    expect(before).toEqual({ tenant_row: 1, dashboard_users: 1, active_tokens: 1, vault_entries: 2 })
  })

  it('a token in an unrestricted (tenant-less) admin context is still refused: the refusal is the human check, not the database', async () => {
    const before = await state('tenant-x')
    const res = await callDelete('tenant-x', { kind: 'token', role: 'admin', tenantId: null, tokenName: 'owner-token' })
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ code: 'human_session_required' })
    expect(await state('tenant-x')).toEqual(before)
  })

  it('a global admin session deletes the tenant fully (rows, tokens, vault)', async () => {
    const cookie = await ownerSession()
    const res = await callDelete('tenant-y', { kind: 'session', role: 'admin', tenantId: null, user: 'owner-a', userId: await ownerId(), cookie })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, tenant_id: 'tenant-y', secrets_deleted: 1 })
    expect(await state('tenant-y')).toEqual({ tenant_row: 0, dashboard_users: 0, active_tokens: 0, vault_entries: 0 })
  })

  it('a global admin session finishes a delete whose tenant row is gone and whose secrets remain', async () => {
    const cookie = await ownerSession()
    expect(await state('tenant-gone')).toEqual({ tenant_row: 0, dashboard_users: 0, active_tokens: 0, vault_entries: 1 })
    const res = await callDelete('tenant-gone', { kind: 'session', role: 'admin', tenantId: null, user: 'owner-a', userId: await ownerId(), cookie })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, secrets_deleted: 1 })
    expect(await state('tenant-gone')).toEqual({ tenant_row: 0, dashboard_users: 0, active_tokens: 0, vault_entries: 0 })
  })

  it('deleteTenant in a tenant context throws before any write or vault step', async () => {
    const before = await state('tenant-x')
    await expect(runAs.tenant('default', () => deleteTenant('tenant-x'))).rejects.toBeInstanceOf(TenantDeleteNotPrivilegedError)
    expect(await state('tenant-x')).toEqual(before)
  })
})
