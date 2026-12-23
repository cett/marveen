// Admin token management routes.
//
// Provides CRUD over the api_tokens table:
//   GET    /api/admin/tokens               -- list all tokens (hashes omitted)
//   POST   /api/admin/tokens               -- create a new token
//   POST   /api/admin/tokens/:id/rotate    -- rotate: new token, old one revoked
//   DELETE /api/admin/tokens/:id/revoke    -- revoke without rotation
//
// Callers address /api/v1/admin/tokens (canonical) or /api/admin/tokens (legacy).
// The versioning normaliser in web.ts strips the /v1 segment, so ctx.path always
// arrives here as /api/admin/tokens regardless of which form the caller used.
//
// All routes require admin:all permission (enforced by the RBAC layer via the
// /api/v1/admin/ prefix rule in rbac.ts). Token hashes are never returned in
// responses; raw token values are returned ONLY at creation/rotation time.

import { randomBytes, createHash } from 'node:crypto'
import {
  listApiTokenRows,
  mintApiToken,
  revokeApiTokenInScope,
  rotateApiTokenInScope,
  apiTokenScope,
  assertValidTokenTenant,
  ApiTokenAlreadyRevokedError,
  ApiTokenNotFoundError,
  ApiTokenScopeError,
  ApiTokenTenantMismatchError,
  InvalidTokenTenantError,
  type ApiTokenRow,
} from '../../db.js'
import { logger } from '../../logger.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { isReservedTokenName } from '../../reserved-token-names.js'
import { isKnownAgent } from '../agent-config.js'
import { readBody, json } from '../http-helpers.js'
import { denyAgentCredentialIssue } from '../session-only-guard.js'
import type { RouteContext } from './types.js'

// ── Schema types ─────────────────────────────────────────────────────────────

type TokenRow = ApiTokenRow

interface TokenPublic {
  id: number
  name: string
  role: string
  tenant_id: string
  created_at: number
  expires_at: number | null
  revoked_at: number | null
  last_used_at: number | null
  rotated_from: number | null
  agent_id: string | null
}

function toPublic(row: TokenRow): TokenPublic {
  const { token_hash: _hash, ...rest } = row
  return rest
}

export function sha256hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

export function generateToken(): string {
  return randomBytes(32).toString('hex')
}

const VALID_ROLES = new Set(['admin', 'agent', 'read_only', 'viewer', 'fleet_agent'])
const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/** An agent the fleet knows: the main agent or one with an agents/<name>/ directory. */
function isFleetAgentId(agentId: string): boolean {
  return agentId === MAIN_AGENT_ID || isKnownAgent(agentId)
}

function invalidTenantBody(e: InvalidTokenTenantError): { error: string; field: string; hint: string } {
  const hint = e.reason === 'unknown' ? 'tenant_id is not the id of an existing tenant'
    : e.reason === 'admin_not_default' ? 'an admin token takes the default tenant only'
    : 'tenant_id must be the id of an existing tenant (not empty or whitespace)'
  return { error: 'invalid_value', field: 'tenant_id', hint }
}

/**
 * The token writes mint, rotate and revoke open a privileged db job (the named jobs of db/api-tokens.ts), so the route does
 * not lean on the RBAC prefix gate alone (it only logs in shadow mode): a principal that is not an admin is refused here, for
 * every role the token carries. Returns true when it answered.
 */
function denyNonAdminPrincipal(ctx: RouteContext): boolean {
  if (ctx.role === 'admin') return false
  json(ctx.res, { error: 'forbidden', hint: 'admin role required to manage tokens' }, 403)
  return true
}

/** The 403 of a tenant context that names another tenant, or of a db context that may not use the token writers at all. */
function forbiddenTenantBody(): { error: string; field: string; hint: string } {
  return { error: 'forbidden', field: 'tenant_id', hint: 'tenant_id must be the tenant of the calling token' }
}

// ── Route handler ─────────────────────────────────────────────────────────────

export async function tryHandleAdminTokens(ctx: RouteContext): Promise<boolean> {
  const { path, method, res } = ctx

  // GET /api/admin/tokens
  if (method === 'GET' && path === '/api/admin/tokens') {
    json(res, (await listApiTokenRows()).map(toPublic))
    return true
  }

  // POST /api/admin/tokens -- create
  if (method === 'POST' && path === '/api/admin/tokens') {
    if (await denyAgentCredentialIssue(ctx, 'admin.token.create')) return true
    if (denyNonAdminPrincipal(ctx)) return true
    let parsed: { name?: unknown; role?: unknown; tenant_id?: unknown; expires_in_days?: unknown; agent_id?: unknown }
    try {
      const buf = await readBody(ctx.req)
      parsed = JSON.parse(buf.toString())
    } catch {
      json(res, { error: 'parse_error', hint: 'invalid body' }, 400)
      return true
    }

    const name = typeof parsed.name === 'string' ? parsed.name.trim() : ''
    const role = typeof parsed.role === 'string' ? parsed.role.trim() : ''
    let tenantId = 'default'
    // An omitted tenant_id means the neutral default. One that is PRESENT must be a real id: '' / whitespace
    // (the column's NOT NULL DEFAULT does not catch '') would store a token whose every request fails closed.
    if (parsed.tenant_id !== undefined && parsed.tenant_id !== null) {
      if (typeof parsed.tenant_id !== 'string' || parsed.tenant_id.trim() === '') {
        json(res, { error: 'invalid_value', field: 'tenant_id', hint: 'tenant_id must be the id of an existing tenant' }, 400)
        return true
      }
      tenantId = parsed.tenant_id.trim()
    }
    const agentId = typeof parsed.agent_id === 'string' ? parsed.agent_id.trim() : ''

    if (!name) { json(res, { error: 'required', field: 'name', hint: 'name is required' }, 400); return true }
    // The server's own token names (operator, dashboard, main-agent:*, fleet-agent:*) are not for callers to pick.
    if (isReservedTokenName(name)) {
      // `conflict` is the canonical token for a name that is taken; `reason` tells the caller why.
      json(res, { error: 'conflict', field: 'name', reason: 'reserved_name', hint: 'this name is reserved for the server\'s own tokens (operator, dashboard, main-agent:*, fleet-agent:*)' }, 409)
      return true
    }
    if (!VALID_ROLES.has(role)) {
      json(res, { error: 'invalid_value', field: 'role', hint: `role must be one of: ${[...VALID_ROLES].join(', ')}` }, 400)
      return true
    }
    if (parsed.agent_id !== undefined && parsed.agent_id !== null && (typeof parsed.agent_id !== 'string' || !AGENT_ID_RE.test(agentId))) {
      json(res, { error: 'invalid_value', field: 'agent_id', hint: 'agent_id must be a plain agent name' }, 400)
      return true
    }
    // The agent a token names: required for a fleet_agent token (the token IS that agent's identity),
    // allowed on an admin token as a label (the main agent's own named admin token), meaningless on
    // the tenant-user roles.
    if (role === 'fleet_agent' && !agentId) {
      json(res, { error: 'required', field: 'agent_id', hint: 'a fleet_agent token needs the agent_id it belongs to' }, 400)
      return true
    }
    if (agentId && role !== 'fleet_agent' && role !== 'admin') {
      json(res, { error: 'invalid_value', field: 'agent_id', hint: 'agent_id applies to fleet_agent and admin tokens only' }, 400)
      return true
    }
    if (agentId && !isFleetAgentId(agentId)) {
      json(res, { error: 'not_found', field: 'agent_id', hint: `unknown agent '${agentId}'` }, 404)
      return true
    }
    // A fleet_agent token carries no tenant of its own: the tenant of a request is derived from the
    // agent's serving context at request time, so the stored value is always the neutral default.
    if (role === 'fleet_agent') tenantId = 'default'
    // A tenant context writes only its own tenant: a body tenant_id that differs (the stored 'default' of a fleet_agent token
    // included) is refused HERE, before any db call, and mintApiToken throws on it again. The tenant comes from the db context,
    // never from the body. A context that may not use the writers at all (an agent request, none) is a 403 too.
    try {
      const scope = apiTokenScope()
      if (scope.kind === 'tenant' && scope.tenantId !== tenantId) { json(res, forbiddenTenantBody(), 403); return true }
    } catch (e) {
      if (e instanceof ApiTokenScopeError) { json(res, { error: 'forbidden', hint: 'this credential cannot manage tokens' }, 403); return true }
      throw e
    }
    if (role !== 'fleet_agent') {
      // The same check insertApiToken runs (the writer does not trust its callers); here it gives the caller the 400.
      try { await assertValidTokenTenant(tenantId) } catch (e) {
        if (e instanceof InvalidTokenTenantError) { json(res, invalidTenantBody(e), 400); return true }
        throw e
      }
    }

    const now = Math.floor(Date.now() / 1000)
    const expiresInDays = typeof parsed.expires_in_days === 'number' ? parsed.expires_in_days : null
    const expiresAt = expiresInDays !== null ? now + expiresInDays * 86400 : null

    const rawToken = generateToken()
    const hash = sha256hex(rawToken)

    try {
      const row = await mintApiToken({ tokenHash: hash, name, role, tenantId, createdAt: now, expiresAt, agentId: agentId || null })
      logger.info({ tokenId: row.id, name, role, tenantId, agentId: agentId || null }, 'api_token created')
      // Return the raw token value ONCE -- it cannot be recovered after this response.
      json(res, { token: rawToken, ...toPublic(row) }, 201)
    } catch (e) {
      if (e instanceof InvalidTokenTenantError) { json(res, invalidTenantBody(e), 400); return true }
      if (e instanceof ApiTokenTenantMismatchError) { json(res, forbiddenTenantBody(), 403); return true }
      if (e instanceof ApiTokenScopeError) { json(res, { error: 'forbidden', hint: 'this credential cannot manage tokens' }, 403); return true }
      logger.error({ err: e }, 'api_token create failed')
      json(res, { error: 'internal_error', hint: 'failed to create token' }, 500)
    }
    return true
  }

  // POST /api/admin/tokens/:id/rotate
  const rotateMatch = /^\/api\/admin\/tokens\/(\d+)\/rotate$/.exec(path)
  if (method === 'POST' && rotateMatch) {
    if (await denyAgentCredentialIssue(ctx, 'admin.token.rotate')) return true
    if (denyNonAdminPrincipal(ctx)) return true
    const id = Number(rotateMatch[1])

    let parsed: { expires_in_days?: unknown } = {}
    try {
      const buf = await readBody(ctx.req)
      const str = buf.toString().trim()
      if (str) parsed = JSON.parse(str)
    } catch {
      json(res, { error: 'parse_error', hint: 'invalid body' }, 400)
      return true
    }

    const now = Math.floor(Date.now() / 1000)
    const expiresInDays = typeof parsed.expires_in_days === 'number' ? parsed.expires_in_days : null

    const rawToken = generateToken()
    const hash = sha256hex(rawToken)

    try {
      // One transaction in the named job: the old row is read WITH the scope of the calling context (a token of another tenant
      // is "not found"), revoked and replaced atomically.
      const newRow = await rotateApiTokenInScope(id, hash, now, expiresInDays)
      logger.info({ oldId: id, newId: newRow.id, name: newRow.name }, 'api_token rotated')
      json(res, { token: rawToken, ...toPublic(newRow) })
    } catch (e) {
      if (e instanceof ApiTokenNotFoundError) { json(res, { error: 'not_found', hint: 'token not found' }, 404); return true }
      if (e instanceof ApiTokenScopeError) { json(res, { error: 'forbidden', hint: 'this credential cannot manage tokens' }, 403); return true }
      // deliberate: discriminating error response, admin-gated. Also the answer when a concurrent rotation or revoke won.
      if (e instanceof ApiTokenAlreadyRevokedError) { json(res, { error: 'conflict', hint: 'token already revoked' }, 409); return true }
      // The old row carries a tenant no token may have (a hand-written row): the replacement would copy it. The old
      // token is left as it was; re-issue it with POST /api/admin/tokens instead.
      if (e instanceof InvalidTokenTenantError) { json(res, invalidTenantBody(e), 400); return true }
      logger.error({ err: e }, 'api_token rotate failed')
      json(res, { error: 'internal_error', hint: 'failed to rotate token' }, 500)
    }
    return true
  }

  // DELETE /api/admin/tokens/:id/revoke
  const revokeMatch = /^\/api\/admin\/tokens\/(\d+)\/revoke$/.exec(path)
  if (method === 'DELETE' && revokeMatch) {
    if (denyNonAdminPrincipal(ctx)) return true
    const id = Number(revokeMatch[1])
    const now = Math.floor(Date.now() / 1000)
    try {
      const row = await revokeApiTokenInScope(id, now)
      logger.info({ tokenId: id, name: row.name }, 'api_token revoked')
      json(res, { revoked: true, id })
    } catch (e) {
      if (e instanceof ApiTokenNotFoundError) { json(res, { error: 'not_found', hint: 'token not found' }, 404); return true }
      if (e instanceof ApiTokenScopeError) { json(res, { error: 'forbidden', hint: 'this credential cannot manage tokens' }, 403); return true }
      // deliberate: discriminating error response, admin-gated
      if (e instanceof ApiTokenAlreadyRevokedError) { json(res, { error: 'conflict', hint: 'token already revoked' }, 409); return true }
      throw e
    }
    return true
  }

  return false
}
