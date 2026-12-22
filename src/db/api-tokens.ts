// Persistence for scoped API tokens (api_tokens table). Token generation,
// hashing and the HTTP surface live in web/routes/tokens.ts; the lookup that
// feeds the auth gate lives in web/auth-gate.ts.

import Database from 'better-sqlite3'
import { readFileSync, statSync } from 'node:fs'
import { dbx, type SqlOps, type Dbx, type Tx } from './facade.js'
import { db } from './connection.js'
import { advisoryKeyOf, advisoryLockKeyed } from './dialect.js'
import { currentDbContext, D2_JOBS, runAs } from './context.js'

export interface ApiTokenRow {
  id: number
  token_hash: string
  name: string
  role: string
  tenant_id: string
  created_at: number
  expires_at: number | null
  revoked_at: number | null
  last_used_at: number | null
  rotated_from: number | null
  /** The agent the token belongs to; NULL for a token that names no agent (the dashboard token). */
  agent_id: string | null
}

export interface ValidApiTokenRow {
  role: string
  tenant_id: string
  name: string
  agent_id: string | null
}

/**
 * Enrolls the dashboard token as an admin token. Returns 1 when a row was inserted, 0 when it already existed.
 * Every other active `dashboard` row is revoked in the same transaction, on every call (not only when a row
 * was inserted): a rotated-away token stops working instead of lingering as a second valid admin credential,
 * and an install that already holds two active rows is cleaned up on its next boot. The row of the hash being
 * enrolled is never touched, so a row revoked on purpose stays revoked, and so does the old token of an
 * A -> B -> A restore of the token file (rotate by deleting the file, which draws a fresh token; recover a
 * locked-out file token with the rollback in web/token-bootstrap.ts).
 *
 * Two processes can enrol at once (the old dashboard is still alive while the new one boots). The insert and the sweep
 * are two statements, and on PostgreSQL they do not serialise on their own: the per-name lock of the rotation paths
 * (lockApiTokenName, key `dashboard`) is taken FIRST, so a second enrolment waits for the first one's sweep and then
 * revokes the row the first one inserted. Without it the two sweeps can each miss the other's row.
 */
export async function enrollDashboardApiToken(tokenHash: string, now: number): Promise<number> {
  return dbx.tx(async (tx) => {
    await lockApiTokenName(tx, 'dashboard')
    const inserted = (await tx.run(`INSERT INTO api_tokens
           (token_hash, name, role, created_at)
         VALUES (?, 'dashboard', 'admin', ?)
         ON CONFLICT DO NOTHING`, tokenHash, now)).changes
    await tx.run(`UPDATE api_tokens SET revoked_at = ?
       WHERE name = 'dashboard' AND token_hash != ? AND revoked_at IS NULL`, now, tokenHash)
    return inserted
  })
}

/** The token row when it is neither revoked nor expired at `now`. */
export async function getValidApiToken(tokenHash: string, now: number): Promise<ValidApiTokenRow | undefined> {
  return dbx.get<ValidApiTokenRow>(`SELECT role, tenant_id, name, agent_id FROM api_tokens
       WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`, tokenHash, now)
}

/** True when the hash is registered at all (valid, expired or revoked). */
export async function apiTokenHashExists(tokenHash: string): Promise<boolean> {
  return !!await dbx.get('SELECT id FROM api_tokens WHERE token_hash = ?', tokenHash)
}

/** When the active `dashboard` row (the shared token) was enrolled, epoch seconds; 0 when there is none. */
export async function latestActiveDashboardTokenAt(): Promise<number> {
  const row = (await dbx.get("SELECT MAX(created_at) AS t FROM api_tokens WHERE name = 'dashboard' AND revoked_at IS NULL")) as { t: number | null }
  return row.t ?? 0
}

/** The row registered under this hash in any state (active, expired or revoked), or undefined. */
export async function getApiTokenRowByHash(tokenHash: string): Promise<ApiTokenRow | undefined> {
  return dbx.get<ApiTokenRow>('SELECT * FROM api_tokens WHERE token_hash = ?', tokenHash)
}

export async function listApiTokenRows(): Promise<ApiTokenRow[]> {
  return dbx.all<ApiTokenRow>('SELECT * FROM api_tokens ORDER BY created_at DESC')
}

export async function getApiTokenRowById(id: number): Promise<ApiTokenRow | undefined> {
  return dbx.get<ApiTokenRow>('SELECT * FROM api_tokens WHERE id = ?', id)
}

/**
 * Why a token's tenant was refused: not a string, empty / whitespace only, the id of no tenant, or a tenant other than
 * 'default' on an admin token.
 */
export type InvalidTokenTenantReason = 'not_string' | 'blank' | 'unknown' | 'admin_not_default'

/** Thrown by assertValidTokenTenant (and so by every token writer) for a tenant a token must not carry. */
export class InvalidTokenTenantError extends Error {
  constructor(readonly reason: InvalidTokenTenantReason) {
    super(`invalid token tenant_id (${reason})`)
    this.name = 'InvalidTokenTenantError'
  }
}

/**
 * The one check every token writer runs before it stores a tenant_id: a string, not empty / whitespace (JS
 * `trim`, which also covers the Unicode spaces the SQL `trim` does not), and the id of a tenant the tenants table
 * knows. The column's `NOT NULL DEFAULT 'default'` does not catch '', and a stored '' makes every request of the
 * token fail in the request context's non-empty id check. It never substitutes anything: a refused tenant is
 * refused, never mapped to 'default' (that would hand the token the default tenant's data).
 */
export async function assertValidTokenTenant(tenantId: unknown, ops: SqlOps = dbx): Promise<string> {
  if (typeof tenantId !== 'string') throw new InvalidTokenTenantError('not_string')
  if (tenantId.trim() === '') throw new InvalidTokenTenantError('blank')
  if (!await ops.get('SELECT id FROM tenants WHERE id = ?', tenantId)) throw new InvalidTokenTenantError('unknown')
  return tenantId
}

/** An admin token takes the 'default' tenant only: the gate accepts the admin role for a global account alone. */
function assertAdminTokenTenant(role: string, tenantId: string): void {
  if (role === 'admin' && tenantId !== 'default') throw new InvalidTokenTenantError('admin_not_default')
}

export async function insertApiToken(row: {
  tokenHash: string
  name: string
  role: string
  tenantId: string
  createdAt: number
  expiresAt: number | null
  agentId?: string | null
}, ops: SqlOps = dbx): Promise<ApiTokenRow> {
  await assertValidTokenTenant(row.tenantId, ops)
  assertAdminTokenTenant(row.role, row.tenantId)
  return (await ops.get(`INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, expires_at, agent_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       RETURNING *`, row.tokenHash, row.name, row.role, row.tenantId, row.createdAt, row.expiresAt, row.agentId ?? null)) as ApiTokenRow
}

/** The not-revoked, not-expired tokens carrying this name, newest first. */
export async function listActiveApiTokensByName(name: string, now: number, ops: SqlOps = dbx): Promise<ApiTokenRow[]> {
  return ops.all<ApiTokenRow>(`SELECT * FROM api_tokens
       WHERE name = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY created_at DESC, id DESC`, name, now)
}

/**
 * Revokes every active token that belongs to the agent (an agent that is deleted keeps no credential), in the named job
 * `D2_JOBS.revokeApiTokensForAgent`. The scope is the AMBIENT context (`apiTokenScope`, read before the job opens): a tenant
 * context revokes the tokens of that agent id IN ITS OWN TENANT only (a same-named agent of another tenant is untouched); an
 * admin or system context (the CLI) revokes the agent's tokens in every tenant; an agent, viewer or public context, or none, throws.
 */
export async function revokeApiTokensForAgent(agentId: string, now: number): Promise<number> {
  const scope = apiTokenScope()
  return runAs.system(D2_JOBS.revokeApiTokensForAgent, async () => (scope.kind === 'tenant'
    ? await dbx.run('UPDATE api_tokens SET revoked_at = ? WHERE agent_id = ? AND tenant_id = ? AND revoked_at IS NULL', now, agentId, scope.tenantId)
    : await dbx.run('UPDATE api_tokens SET revoked_at = ? WHERE agent_id = ? AND revoked_at IS NULL', now, agentId)).changes)
}

/**
 * Revokes one token. Guarded on the token still being active: a token revoked earlier keeps its first revoke time (the
 * stale path of a replacement or a rotation, which can see a row another call has just revoked, must not move it).
 */
export async function revokeApiToken(id: number, now: number, ops: SqlOps = dbx): Promise<void> {
  await ops.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now, id)
}

/**
 * The per-name lock of the replacement paths, taken FIRST in their transaction, before the listing of the active rows.
 * SQLite keeps the one-active-row invariant with its write lock (BEGIN IMMEDIATE); PostgreSQL needs this key, or two calls
 * on a name with no active row both insert one. The key is the name, so two different names never wait for each other.
 */
export async function lockApiTokenName(tx: Tx, name: string): Promise<void> {
  const lock = advisoryLockKeyed('apitoken:', advisoryKeyOf(name))
  if (lock) await tx.run(lock.sql, ...lock.params)
}

/** Thrown by rotateApiToken when the token is no longer active: another caller revoked or rotated it first. */
export class ApiTokenAlreadyRevokedError extends Error {
  constructor(readonly tokenId: number) {
    super(`api token ${tokenId} is already revoked`)
    this.name = 'ApiTokenAlreadyRevokedError'
  }
}

/**
 * Revokes `old` and mints its replacement in one transaction, so there is never
 * a moment with zero or two valid tokens. Returns the new row. The revoke only
 * takes an ACTIVE row: when it finds none changed (a concurrent rotation or
 * revoke won), the transaction rolls back, no replacement is written, and the
 * call rejects with ApiTokenAlreadyRevokedError. Inside a larger transaction
 * this is a savepoint, and the error also rolls that larger transaction back.
 */
export async function rotateApiToken(
  old: Pick<ApiTokenRow, 'id' | 'name' | 'role' | 'tenant_id' | 'agent_id'>,
  newTokenHash: string,
  now: number,
  expiresAt: number | null,
  ops: Dbx | Tx = dbx,
): Promise<ApiTokenRow> {
  await ops.tx(async (tx) => {
    // The replacement copies the tenant of the old row: a row with a bad tenant is not carried forward. Checked
    // before the revoke, so a refusal leaves the old token as it was.
    await assertValidTokenTenant(old.tenant_id, tx)
    const revoked = await tx.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now, old.id)
    if (revoked.changes === 0) throw new ApiTokenAlreadyRevokedError(old.id)
    await tx.run(`INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, expires_at, rotated_from, agent_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, newTokenHash, old.name, old.role, old.tenant_id, now, expiresAt, old.id, old.agent_id)
  })
  return (await ops.get('SELECT * FROM api_tokens WHERE token_hash = ?', newTokenHash)) as ApiTokenRow
}

// ---- The scoped writers of the admin token routes -------------------------------------------------------------------
//
// The route writes (mint, rotate, revoke), the revoke of an agent's tokens and the browser enrolment do not run in the caller's
// own database role: they open a NAMED system job (D2_JOBS) INSIDE the db function. A job that is simply privileged would lift
// the wall between tenants, because the route reads the tenant_id from the request body and, until now, only the row-level
// security policy stopped a tenant admin from naming another tenant. So the wall lives in the code and in the SQL:
// `apiTokenScope()` reads the AMBIENT context at the moment the function is called, BEFORE the job opens (inside it the context
// is `system`), and every statement of the job names its tenant. The context decides, never the request body.
//
//   tenant   -> that tenant only. An INSERT for another tenant throws; an UPDATE carries `AND tenant_id = <ambient>`, so the row
//               of another tenant is "not found" and nothing changes.
//   admin    -> any tenant (a global admin session); system -> any tenant (a job of the dashboard itself). The SQL still names the
//               target tenant: an insert states it, an update uses the tenant of the row it has just read.
//   agent, viewer, public, no context -> throws. An agent request must never reach the admin-token job.

/** The tenant reach of the running db context for the api_tokens writers. */
export type ApiTokenScope = { kind: 'tenant'; tenantId: string } | { kind: 'privileged' }

/** Thrown by `apiTokenScope` when the running context may not use the admin-token writers at all. */
export class ApiTokenScopeError extends Error {
  constructor(readonly reason: string) {
    super(`api token writers are not available in this db context (${reason})`)
    this.name = 'ApiTokenScopeError'
  }
}

/** Thrown when a tenant context asks to write a token of ANOTHER tenant. */
export class ApiTokenTenantMismatchError extends Error {
  constructor() {
    super('the token tenant differs from the tenant of the calling context')
    this.name = 'ApiTokenTenantMismatchError'
  }
}

/** Thrown when the token id is not visible to the scope (no such row, or the row belongs to another tenant). */
export class ApiTokenNotFoundError extends Error {
  constructor(readonly tokenId: number) {
    super(`api token ${tokenId} not found`)
    this.name = 'ApiTokenNotFoundError'
  }
}

/** The scope of the AMBIENT db context. Call it in the db function BEFORE the job opens. */
export function apiTokenScope(): ApiTokenScope {
  const ctx = currentDbContext()
  if (!ctx) throw new ApiTokenScopeError('no_context')
  if (ctx.role === 'tenant') {
    if (!ctx.tenantId) throw new ApiTokenScopeError('tenant_without_id')
    return { kind: 'tenant', tenantId: ctx.tenantId }
  }
  if (ctx.role === 'admin' || ctx.role === 'system') return { kind: 'privileged' }
  throw new ApiTokenScopeError(`${ctx.role}_context`)
}

/** The row of `id` as the scope may see it: a tenant scope adds its tenant to the SELECT. */
async function readTokenInScope(tx: Tx, id: number, scope: ApiTokenScope): Promise<ApiTokenRow | undefined> {
  return scope.kind === 'tenant'
    ? tx.get<ApiTokenRow>('SELECT * FROM api_tokens WHERE id = ? AND tenant_id = ?', id, scope.tenantId)
    : tx.get<ApiTokenRow>('SELECT * FROM api_tokens WHERE id = ?', id)
}

/**
 * The revoke statement of the scoped paths. It names the tenant itself (the scope's tenant, or the tenant of the row just read
 * for a privileged scope) and only takes an ACTIVE row, so it never moves an earlier revoke time. Returns the rows changed.
 */
export async function revokeApiTokenRowInScope(tx: Tx, row: ApiTokenRow, scope: ApiTokenScope, now: number): Promise<number> {
  const tenantId = scope.kind === 'tenant' ? scope.tenantId : row.tenant_id
  return (await tx.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL', now, row.id, tenantId)).changes
}

/**
 * Mints a token for a route (POST /api/admin/tokens). The tenant of the row must be the tenant of the calling context when that
 * is a tenant one (the route answers 403 first, this throws again so the route is not the only check); a privileged context may
 * name any EXISTING tenant (checked inside the job, on the transaction handle).
 */
export async function mintApiToken(row: Parameters<typeof insertApiToken>[0]): Promise<ApiTokenRow> {
  const scope = apiTokenScope()
  if (scope.kind === 'tenant' && row.tenantId !== scope.tenantId) throw new ApiTokenTenantMismatchError()
  return runAs.system(D2_JOBS.insertApiToken, () => dbx.tx((tx) => insertApiToken(row, tx)))
}

/**
 * Rotates the token `id` for a route: reads the old row WITH the scope filter (another tenant's row is not found), revokes it and
 * inserts the replacement in one transaction. `expiresInDays` null keeps the old expiry. Throws ApiTokenNotFoundError,
 * ApiTokenAlreadyRevokedError (also when a concurrent call won the revoke) and InvalidTokenTenantError (the old row carries a
 * tenant no token may have: it is left as it was).
 */
export async function rotateApiTokenInScope(id: number, newTokenHash: string, now: number, expiresInDays: number | null): Promise<ApiTokenRow> {
  const scope = apiTokenScope()
  return runAs.system(D2_JOBS.rotateApiToken, () => dbx.tx(async (tx) => {
    const old = await readTokenInScope(tx, id, scope)
    if (!old) throw new ApiTokenNotFoundError(id)
    if (old.revoked_at !== null) throw new ApiTokenAlreadyRevokedError(id)
    // The replacement copies the tenant of the old row: a row with a bad tenant is not carried forward (checked before the revoke).
    await assertValidTokenTenant(old.tenant_id, tx)
    assertAdminTokenTenant(old.role, old.tenant_id)
    if (await revokeApiTokenRowInScope(tx, old, scope, now) === 0) throw new ApiTokenAlreadyRevokedError(id)
    const expiresAt = expiresInDays !== null ? now + expiresInDays * 86400 : old.expires_at
    return (await tx.get(`INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, expires_at, rotated_from, agent_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`, newTokenHash, old.name, old.role, old.tenant_id, now, expiresAt, old.id, old.agent_id)) as ApiTokenRow
  }))
}

/** Revokes the token `id` for a route, with the scope filter. Returns the row as it was (the route logs its name). Throws ApiTokenNotFoundError / ApiTokenAlreadyRevokedError. */
export async function revokeApiTokenInScope(id: number, now: number): Promise<ApiTokenRow> {
  const scope = apiTokenScope()
  return runAs.system(D2_JOBS.revokeApiToken, () => dbx.tx(async (tx) => {
    const row = await readTokenInScope(tx, id, scope)
    if (!row) throw new ApiTokenNotFoundError(id)
    if (row.revoked_at !== null) throw new ApiTokenAlreadyRevokedError(id)
    if (await revokeApiTokenRowInScope(tx, row, scope, now) === 0) throw new ApiTokenAlreadyRevokedError(id)
    return row
  }))
}

/**
 * The one insert of the browser enrolment (a public request that holds a valid single-use code). The scope is FIXED here, nothing
 * of it comes from the request: tenant `default`, role `admin`, no expiry, no agent. The caller must have consumed the code first.
 * The tenants check runs inside the job (the public context cannot see the tenants table).
 */
export async function enrollBrowserApiToken(input: { tokenHash: string; name: string; now: number }): Promise<ApiTokenRow> {
  return runAs.system(D2_JOBS.browserEnroll, () => dbx.tx((tx) => insertApiToken({
    tokenHash: input.tokenHash, name: input.name, role: 'admin', tenantId: 'default', createdAt: input.now, expiresAt: null,
  }, tx)))
}

/**
 * Mints the token for one name (agent-tokens issue()) in ONE `immediate` transaction, and reads what is
 * active INSIDE it. `fileHash` is the hash of the token file as it stood: the active row carrying it is
 * rotated (revoked with its hash kept, the new row points back at it), and EVERY other active row of the
 * name is revoked. Without a match the file was missing or held nothing active, so whatever was active
 * under the name is unreachable (nobody holds its secret) and goes before the replacement comes.
 *
 * Reading inside the transaction is what makes two overlapping calls (also from two processes: the write
 * lock is taken at BEGIN) end with exactly one active row: the second one sees the first one's row and
 * revokes it. `rotated` tells whether a row was rotated (true) or the name got a fresh row (false).
 *
 * `immediate` applies to the OUTERMOST transaction only: called inside a transaction that is already open
 * (no caller does today) this joins it as a savepoint, the rows are read under whatever lock that
 * transaction holds, and a failure of the outer transaction takes the replacement back with it.
 */
export async function replaceActiveApiToken(input: {
  fileHash: string | null
  tokenHash: string
  name: string
  role: string
  agentId: string | null
  now: number
}): Promise<{ row: ApiTokenRow; rotated: boolean }> {
  return dbx.tx(async (tx) => {
    await lockApiTokenName(tx, input.name)
    const active = await listActiveApiTokensByName(input.name, input.now, tx)
    const current = input.fileHash ? active.find(r => r.token_hash === input.fileHash) : undefined
    for (const stale of active) if (stale.id !== current?.id) await revokeApiToken(stale.id, input.now, tx)
    if (current) return { row: await rotateApiToken(current, input.tokenHash, input.now, null, tx), rotated: true }
    const row = await insertApiToken({
      tokenHash: input.tokenHash, name: input.name, role: input.role, tenantId: 'default',
      createdAt: input.now, expiresAt: null, agentId: input.agentId,
    }, tx)
    return { row, rotated: false }
  }, { mode: 'immediate' })
}

/**
 * Rotates the shared dashboard token (agent-tokens rotateSharedToken) in ONE `immediate` transaction, and
 * reads the active rows INSIDE it, as replaceActiveApiToken does: the newest active `dashboard` row is
 * rotated (revoked WITH its hash kept), any older active one is revoked, and without an active row a new
 * one is inserted. Reading under the write lock is what keeps a CLI rotation and the dashboard's own
 * bootstrap (two processes) from working on a list that is already out of date and ending with two active
 * `dashboard` rows. `rotated` tells whether a row was rotated (true) or the name got a fresh row (false).
 *
 * `immediate` applies to the OUTERMOST transaction only: called inside a transaction that is already open
 * (no caller does today) this joins it as a savepoint, the rows are read under whatever lock that
 * transaction holds, and a failure of the outer transaction takes the rotation back with it.
 */
export async function rotateSharedDashboardToken(tokenHash: string, now: number): Promise<{ row: ApiTokenRow; rotated: boolean }> {
  return dbx.tx(async (tx) => {
    await lockApiTokenName(tx, 'dashboard')
    const [first, ...others] = await listActiveApiTokensByName('dashboard', now, tx)
    for (const stale of others) await revokeApiToken(stale.id, now, tx)
    if (first) return { row: await rotateApiToken(first, tokenHash, now, null, tx), rotated: true }
    const row = await insertApiToken({ tokenHash, name: 'dashboard', role: 'admin', tenantId: 'default', createdAt: now, expiresAt: null, agentId: null }, tx)
    return { row, rotated: false }
  }, { mode: 'immediate' })
}

const ARCHIVE_DB_MAX_BYTES = 1024 * 1024 * 1024

/**
 * The creation time of the newest active `dashboard` token in a BACKUP database (read from an in-memory copy of the
 * file: the path is never opened for writing). null when the archive has no such row. Throws when the file cannot be opened or has no
 * api_tokens table; the caller decides what that means.
 */
export function archiveDashboardTokenCreatedAt(archiveDbPath: string): number | null {
  // The file is READ INTO MEMORY and the database opened from that buffer: nothing is ever written to the path and no -wal /
  // -shm / -journal sidecar can appear next to it, so even the live database file given by mistake stays byte for byte as it
  // was. Neither of the file-based ways works: a plain `readonly: true` cannot open a WAL-mode file whose sidecars are gone
  // (SQLITE_CANTOPEN), and better-sqlite3 does not take a `file:...?immutable=1` URI. The buffer is capped (an archive
  // database is far smaller); a file over the cap or one that is missing throws, and the caller reads that as `unknown`.
  // Only a REGULAR file is read: a character device (/dev/zero) or a FIFO reports size 0, so the cap below would never fire and the
  // read would run to Node's own limit or block for ever on a pipe nobody writes to. Anything else throws, the caller says `unknown`.
  const info = statSync(archiveDbPath)
  if (!info.isFile()) throw new Error('archive path is not a regular file')
  if (info.size > ARCHIVE_DB_MAX_BYTES) throw new Error(`archive database over ${ARCHIVE_DB_MAX_BYTES} bytes`)
  const bytes = readFileSync(archiveDbPath)
  // A WAL-mode file records the mode in its header (bytes 18 and 19 are 2): an in-memory database cannot run WAL and would
  // refuse the buffer. The copy is read as a rollback-journal database (1, 1); the committed pages are in the main file
  // after a checkpoint, and an archive taken from a quiescent store has none left in a -wal file. Only the COPY is patched.
  if (bytes.length > 19 && bytes[18] === 2 && bytes[19] === 2) {
    bytes[18] = 1
    bytes[19] = 1
  }
  const archive = new Database(bytes)
  try {
    const row = archive.prepare("SELECT MAX(created_at) AS t FROM api_tokens WHERE name = 'dashboard' AND revoked_at IS NULL").get() as { t: number | null }
    return row.t
  } finally {
    archive.close()
  }
}
