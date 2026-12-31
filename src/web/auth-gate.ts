// Unified auth resolution for the dashboard HTTP gate.
//
// Extracted from the inline gate that used to live in src/web.ts so the
// precedence is unit-testable (auth-gate.test.ts is the fleet-regression
// contract). Fleet API callers (curl, notify.sh, channel probes, federation
// wire endpoints) never carry a session cookie, so bearer-only flows are
// unaffected by the session-priority ordering below.
//
// Precedence (first match wins):
//   1. Authorization: Bearer <api_tokens DB entry, valid>  -> { kind: 'token', role, tenantId, tokenName }
//   1b. Authorization: Bearer <api_tokens DB entry, expired/revoked> -> { kind: 'none' } (no fallback)
//   2. mv_session cookie (valid session)                   -> { kind: 'session', user, role?, tenantId? }
//   3. Authorization: Bearer <file-based dashboard token>  -> { kind: 'token' } (admin+default, legacy)
//   4. Authorization: Bearer <device key>                  -> { kind: 'device', device, deviceId }
//   5. SSE pane-stream ?token=<dashboard token>            -> { kind: 'token' }  (path-scoped)
//   6. SSE pane-stream ?token=<device key>                 -> { kind: 'device' } (path-scoped)
//   7. Federation inbound token, endpoint-scoped           -> { kind: 'federation', peer }
//   8. none of the above                                   -> { kind: 'none' }
//
// requiresAuth() is the separate "is this path gated at all" predicate: public
// probes (auth status, login, avatars) return false; everything under /api/ and
// the fleet manifest return true.

import type http from 'node:http'
import { createHash } from 'node:crypto'
import { checkBearerToken } from './dashboard-auth.js'
import { identifyFederationCaller } from './federation/config.js'
import { resolveSession } from './auth-sessions.js'
import { resolveDeviceKey } from './auth-device-keys.js'
import { getValidApiToken, apiTokenHashExists, getDashboardUserAuthRow } from '../db.js'
import { resolveWriteTenant } from '../db/write-tenant.js'
import { isAgentOfSuspendedTenantsOnly, isDeviceKeyRefused, isStreamSessionGone, isStreamTokenGone, isTenantSuspended } from '../db/tenant-suspension.js'
import { logger } from '../logger.js'
import { MAIN_AGENT_ID } from '../config.js'
import { resolveRole, resolveTenantId, isGlobalTenant } from './authz.js'
import type { Role } from './rbac.js'

export type AuthResult =
  // agentId: the agent a registered token belongs to (api_tokens.agent_id), the server-side identity
  // that replaces the self-reported X-Agent-Id header. tenantContextMissing: a fleet_agent token of a
  // shared agent with no fresh tenant context. It authenticates, but the gate refuses it (403) and
  // checkPermission denies it too: no tenant can be named, so none is guessed (fail closed).
  | { kind: 'token'; role?: Role; tenantId?: string; tokenName?: string; agentId?: string; tenantContextMissing?: boolean; tenantInvalid?: boolean }
  | { kind: 'device'; device: string; deviceId: number }
  | { kind: 'federation'; peer: string }
  // userId: the dashboard_users id the session belongs to (auth_sessions.user_id); the db context carries it as app.user_id
  | { kind: 'session'; user: string; userId?: number; role?: Role; tenantId?: string | null }
  | { kind: 'none' }

// ── api_tokens DB lookup ─────────────────────────────────────────────────────
//
// Returns the token row if valid (not expired, not revoked), or a sentinel
// indicating the token is registered-but-invalid. The sentinel is critical:
// a revoked token must NOT fall through to the file-token fallback (which
// would re-grant admin and bypass revocation).

type ApiTokenResult =
  | { found: true; role: Role; tenantId: string; name: string; agentId: string | null }
  | { found: false; registeredButInvalid: boolean }

export async function resolveApiToken(bearer: string): Promise<ApiTokenResult> {
  const hash = createHash('sha256').update(bearer).digest('hex')
  const now = Math.floor(Date.now() / 1000)

  const validRow = await getValidApiToken(hash, now)

  if (validRow) {
    return { found: true, role: validRow.role as Role, tenantId: validRow.tenant_id, name: validRow.name, agentId: validRow.agent_id }
  }

  return { found: false, registeredButInvalid: await apiTokenHashExists(hash) }
}

// A fleet_agent token names the agent, and the tenant is NOT on the token: it is the tenant of the
// work the agent is doing right now (a fresh agent_tenant_context for a shared agent, the one tenant
// of an agent that serves only one, 'default' for a fleet-internal one). A shared agent without a
// fresh context has no tenant to name: the result carries tenantContextMissing and the gate refuses.
async function resolveFleetAgentToken(found: Extract<ApiTokenResult, { found: true }>): Promise<AuthResult> {
  const agentId = found.agentId
  // The table CHECK keeps this from happening; a row without an agent would be a token of nobody.
  if (!agentId) return { kind: 'none' }
  const tenantId = await resolveWriteTenant(agentId)
  if (tenantId === null) {
    return { kind: 'token', role: 'fleet_agent', tokenName: found.name, agentId, tenantContextMissing: true }
  }
  return { kind: 'token', role: 'fleet_agent', tenantId, tokenName: found.name, agentId }
}

/**
 * A token whose stored tenant is empty / whitespace (resolveAuth marks it `tenantInvalid` and names no tenant) is
 * refused here with a 403: the credential is real, its tenant scope is not, so not a 401. Runs before the RBAC gate
 * (so it holds in shadow mode too) and before any tenant is resolved: resolveTenantId would map a token without a
 * tenant to 'default', which is a privilege escalation. Nothing is caught and let through, and the non-empty id
 * check in the request context stays a throw behind this. Returns true when it answered.
 */
export function answerInvalidTenantToken(auth: AuthResult, path: string, method: string, res: http.ServerResponse): boolean {
  if (!requiresAuth(path, method) || auth.kind !== 'token' || !auth.tenantInvalid) return false
  logger.warn({ path, method, token: auth.tokenName }, 'token refused: its stored tenant_id is empty')
  res.writeHead(403, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: 'forbidden', hint: 'This token has no valid tenant' }))
  return true
}

/**
 * The admin role is accepted only for a global account (no tenant, or 'default'). A token or session that resolves to
 * 'admin' with any other tenant, a blank one included, gets a 403 on every gated route, reads included. Like
 * answerInvalidTenantToken it runs before the RBAC gate (so it holds in shadow mode too) and before any route or
 * request context. Returns true when it answered.
 */
export function answerScopedAdminRefusal(auth: AuthResult, path: string, method: string, res: http.ServerResponse): boolean {
  if (!requiresAuth(path, method) || (auth.kind !== 'token' && auth.kind !== 'session')) return false
  if (resolveRole(auth) !== 'admin' || isGlobalTenant(resolveTenantId(auth))) return false
  const who = auth.kind === 'token' ? { token: auth.tokenName } : { user: auth.user }
  logger.warn({ path, method, ...who }, 'admin role refused: the account is not global')
  res.writeHead(403, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: 'forbidden', hint: 'The admin role is accepted only for a global account' }))
  return true
}

export const SESSION_COOKIE_NAME = 'mv_session'

// Minimal, allocation-light cookie parser. Only the values we look up matter;
// malformed pairs are skipped rather than throwing.
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const name = part.slice(0, eq).trim()
    if (!name) continue
    const value = part.slice(eq + 1).trim()
    if (out[name] === undefined) out[name] = value
  }
  return out
}

// Optional caller-identity signal, adapted from upstream's agent-caller-ID
// work: a fleet agent MAY send its own id in this header so a route can warn
// (never block) when it doesn't match the identity a write claims to act as
// (see memories.ts's ownerMismatch()). Never itself a source of truth for
// auth/role/tenant -- those still come entirely from resolveAuth() above.
export const AGENT_ID_HEADER = 'x-agent-id'

export function resolveAgentIdHeader(req: http.IncomingMessage): string | undefined {
  const raw = req.headers[AGENT_ID_HEADER]
  const value = Array.isArray(raw) ? raw[0] : raw
  const trimmed = value?.trim()
  return trimmed ? trimmed.toLowerCase() : undefined
}

function isSsePaneStream(path: string, method: string): boolean {
  return method === 'GET' && /^\/api\/agents\/[^/]+\/pane\/stream$/.test(path)
}

export function isFederationWireEndpoint(path: string, method: string): boolean {
  return (
    (path === '/api/federation/manifest' && method === 'GET') ||
    (path === '/api/federation/inbox' && method === 'POST')
  )
}

// Public (ungated) surfaces. These mirror the old inline exceptions exactly,
// plus the new POST /api/auth/login (public + throttled) so the login form can
// reach the server before a session exists, and POST /api/auth/enroll-browser (public +
// throttled) so a fresh browser can trade its one-time code for a token.
export function requiresAuth(path: string, method: string): boolean {
  if (path === '/api/auth/status' && method === 'GET') return false
  if (path === '/api/auth/login' && method === 'POST') return false
  // Spends a one-time enrollment code; the code is the credential, throttled in the handler.
  if (path === '/api/auth/enroll-browser' && method === 'POST') return false
  if (method === 'GET' && (path === '/api/main-agent/avatar' || /^\/api\/agents\/[^/]+\/avatar$/.test(path))) return false
  // Artifact view endpoint is HMAC-token gated, not Bearer; exclude from the
  // standard auth gate so the browser can open it without an Authorization header.
  if (method === 'GET' && /^\/api\/artifacts\/[^/]+\/view$/.test(path)) return false
  if (path === '/.well-known/fleetq' && method === 'GET') return true
  return path.startsWith('/api/')
}

// Whether the resolved principal acts for a disabled tenant. It judges the RESULT, so it covers every lane of
// resolveCredential, early returns included. Results that name no tenant (the dashboard token, a global admin session,
// a federation peer, a token the gate refuses anyway) have nothing to suspend.
async function actsForSuspendedTenant(auth: AuthResult): Promise<boolean> {
  switch (auth.kind) {
    case 'token':
      // The fleet's main agent is never locked out, also when its token resolves to a tenant it was enabled for.
      if (auth.role === 'fleet_agent' && auth.agentId === MAIN_AGENT_ID) return false
      if (auth.role === 'fleet_agent' && auth.agentId && auth.tenantId === 'default') return isAgentOfSuspendedTenantsOnly(auth.agentId)
      return auth.tenantId !== undefined && isTenantSuspended(auth.tenantId)
    case 'session':
      // A blank tenant is not a tenant to look up: as for a token (tenantInvalid), the refusals behind the gate answer it.
      return typeof auth.tenantId === 'string' && auth.tenantId.trim() !== '' && isTenantSuspended(auth.tenantId)
    case 'device':
      return isDeviceKeyRefused(auth.deviceId)
    default:
      return false
  }
}

export async function resolveAuth(
  req: http.IncomingMessage,
  url: URL,
  path: string,
  method: string,
  dashboardToken: string,
  // true = consult api_tokens and dashboard_users (production). false = the
  // DB-less mode: bearer/device/federation lanes only, sessions carry no role.
  dbLookups: boolean,
): Promise<AuthResult> {
  const auth = await resolveCredential(req, url, path, method, dashboardToken, dbLookups)
  // Refused as 'none', before the RBAC gate, so shadow mode does not open it. Nothing is revoked: the same
  // credential works again once the tenant is re-enabled.
  if (dbLookups && await actsForSuspendedTenant(auth)) return { kind: 'none' }
  return auth
}

const sha256hex = (value: string): string => createHash('sha256').update(value).digest('hex')

/**
 * Asked again and again by a connection that outlives its request (the pane stream, the fleet live view): false ends
 * it. It covers a disabled tenant and the loss of the credential the connection was opened with: a removed session or
 * account, a revoked or expired API token or device key (the latter is part of actsForSuspendedTenant).
 */
export async function streamStillAllowed(req: http.IncomingMessage, auth: AuthResult): Promise<boolean> {
  if (await actsForSuspendedTenant(auth)) return false
  if (auth.kind === 'session') {
    const cookieValue = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME] ?? ''
    return !await isStreamSessionGone(sha256hex(cookieValue), auth.user, auth.tenantId)
  }
  if (auth.kind !== 'token') return true
  // A token of the token table came in the Authorization header. The dashboard token may also have come as ?token=.
  const bearer = /^Bearer\s+(.+)$/.exec(req.headers.authorization ?? '')?.[1]?.trim()
  const registered = auth.tokenName !== undefined
  const query = registered ? undefined : new URL(req.url ?? '/', 'http://localhost').searchParams.get('token')?.trim()
  for (const raw of [bearer, query]) if (raw && await isStreamTokenGone(sha256hex(raw), registered)) return false
  return true
}

async function resolveCredential(
  req: http.IncomingMessage,
  url: URL,
  path: string,
  method: string,
  dashboardToken: string,
  dbLookups: boolean,
): Promise<AuthResult> {
  const bearerHeader = req.headers.authorization
  const bearerMatch = /^Bearer\s+(.+)$/.exec(bearerHeader ?? '')
  const bearerValue = bearerMatch?.[1]?.trim()

  // 1. api_tokens DB lookup -- explicit tokens with their own role and tenant.
  //    CRITICAL: if a token is found in DB but expired/revoked, return 'none'
  //    immediately -- do NOT fall through to the file-token fallback, which would
  //    re-grant admin and bypass revocation. Only tokens absent from DB entirely
  //    may reach the legacy fallback in step 2.
  if (bearerValue && dbLookups) {
    const result = await resolveApiToken(bearerValue)
    if (result.found) {
      if (result.role === 'fleet_agent') return resolveFleetAgentToken(result)
      // A stored row whose tenant is empty/whitespace is a bad credential, not a request to act as any tenant: the
      // result names NO tenant (never the 'default' fallback) and the gate refuses it with a 403.
      if (result.tenantId.trim() === '') return { kind: 'token', role: result.role, tokenName: result.name, tenantInvalid: true }
      return {
        kind: 'token',
        role: result.role,
        tenantId: result.tenantId,
        tokenName: result.name,
        ...(result.agentId ? { agentId: result.agentId } : {}),
      }
    }
    if (result.registeredButInvalid) {
      return { kind: 'none' }
    }
  }

  // 2. Browser-login session cookie -- checked before the legacy file-token so that
  //    a logged-in session wins when both a dashboard bearer (e.g., in localStorage)
  //    and a valid session cookie are present in the same browser request.
  //    Fleet API callers (curl, notify.sh, channels auth probe) never carry a
  //    session cookie, so the file-token fallback (step 3) is unaffected for them.
  //    When DB lookups are on, look up role and tenant scope for RBAC.
  const cookieValue = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]
  if (cookieValue) {
    const session = await resolveSession(cookieValue)
    if (session) {
      if (dbLookups) {
        const userRow = await getDashboardUserAuthRow(session.username, session.userId)
        // No row: the account is disabled, deleted, or another account now holds the name. Refused outright, with
        // no fallback to the file token. A result without role and tenant would act as a 'viewer' of 'default'.
        if (!userRow) return { kind: 'none' }
        return { kind: 'session', user: session.username, userId: session.userId, role: userRow.role as Role, tenantId: userRow.tenant_id }
      }
      return { kind: 'session', user: session.username, userId: session.userId }
    }
  }

  // 3. Legacy file-token fallback: the prod dashboard bearer (store/.dashboard-token).
  //    Only reached if no valid session cookie was found above.
  //    This token is intentionally NOT enrolled in api_tokens to avoid prod disruption
  //    during rollout. It retains its original admin+default-tenant semantics.
  if (checkBearerToken(bearerHeader, dashboardToken)) return { kind: 'token' }

  // 4. Bearer device key. Runs only after the dashboard token failed to match,
  //    so the token lane stays byte-identical; resolveDeviceKey's prefix check
  //    makes this a no-op for every non-key bearer (and with zero device_keys
  //    rows the whole step never resolves -- fresh installs unaffected).
  if (bearerMatch) {
    const dk = await resolveDeviceKey(bearerValue!)
    if (dk) return { kind: 'device', device: dk.name, deviceId: dk.id }
  }

  // 5. SSE pane stream ?token= (EventSource cannot set an Authorization header):
  //    dashboard token first, then device key -- a device must be able to open
  //    the pane stream too, or the dashboard would look half-broken on it.
  //    A browser EventSource on an authenticated session reaches step 2 above
  //    and returns the session identity; this step handles token-only clients.
  if (isSsePaneStream(path, method)) {
    const qtoken = (url.searchParams.get('token') ?? '').trim()
    // The in-memory dashboardToken may still hold the OLD shared value after rotate-shared (until the
    // next restart). Decide on the in-memory value itself, not on the presented string's formatting:
    // when its own hash is a registered-but-invalid api_tokens row (revoked), it is not accepted here,
    // as step 1 would not accept it. Checking the presented string instead would let a padded variant
    // of the revoked value (hash differs, the Bearer comparison trims) slip past.
    const held = dbLookups && dashboardToken !== '' ? await resolveApiToken(dashboardToken) : null
    const inMemoryRevoked = held !== null && !held.found && held.registeredButInvalid
    if (!inMemoryRevoked && checkBearerToken(`Bearer ${qtoken}`, dashboardToken)) return { kind: 'token' }
    const dk = await resolveDeviceKey(qtoken)
    if (dk) return { kind: 'device', device: dk.name, deviceId: dk.id }
  }

  // 6. Scoped per-peer federation tokens: valid ONLY on the two wire endpoints,
  //    and only while federation is enabled (identifyFederationCaller fail-closes).
  if (isFederationWireEndpoint(path, method)) {
    const peer = identifyFederationCaller(req.headers.authorization, checkBearerToken)
    if (peer !== null) return { kind: 'federation', peer }
  }

  return { kind: 'none' }
}
