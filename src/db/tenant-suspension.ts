// Disabling a tenant suspends everything that acts for it, and re-enabling brings it back: nothing is revoked,
// every use asks. Read at use time, never cached, so both directions hold on the next request.
//
// The reads run in a system context: a tenant or a public context does not see another tenant's row (RLS class F),
// so a plain lookup there would not find the disabled tenant at all. Every failure answers "suspended": a check that
// could not be made must not let the caller through. 'default' cannot be disabled and is never looked up.

import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import { apiTokenHashExists, getValidApiToken } from './api-tokens.js'
import { D2_JOBS, runAs } from './context.js'
import { dbx } from './facade.js'
import { getAuthSessionByHash, getDashboardUserAuthRow } from './sessions.js'

const DEFAULT_TENANT = 'default'

async function refuseOnFailure(check: string, read: () => Promise<boolean>): Promise<boolean> {
  try {
    return await runAs.system(D2_JOBS.tenantSuspensionRead, read)
  } catch (err) {
    logger.error({ err, check }, 'tenant suspension check failed: refusing')
    return true
  }
}

// A tenant without a row is not an enabled tenant: refused like a disabled one.
async function readSuspended(tenantId: string): Promise<boolean> {
  if (tenantId === DEFAULT_TENANT) return false
  const row = await dbx.get<{ disabled_at: number | null }>('SELECT disabled_at FROM tenants WHERE id = ?', tenantId)
  return !row || row.disabled_at !== null
}

export async function isTenantSuspended(tenantId: string): Promise<boolean> {
  if (tenantId === DEFAULT_TENANT) return false
  return refuseOnFailure('tenant', () => readSuspended(tenantId))
}

/** For the login, which knows the user before any session exists. A global account (no tenant) is never suspended. */
export async function isUserTenantSuspended(userId: number): Promise<boolean> {
  return refuseOnFailure('user', async () => {
    const row = await dbx.get<{ tenant_id: string | null }>('SELECT tenant_id FROM dashboard_users WHERE id = ?', userId)
    if (!row) return true
    return row.tenant_id !== null && await readSuspended(row.tenant_id)
  })
}

/**
 * Whether the browser session a long-lived connection was opened with is gone: the session row was removed (logout, a
 * new password), its user disabled or deleted, or moved to another tenant than the one the connection was opened for.
 * Reads only: a touch here would keep an idle session alive for as long as a connection is open.
 */
export async function isStreamSessionGone(idHash: string, username: string, tenantId: string | null | undefined): Promise<boolean> {
  return refuseOnFailure('stream-session', async () => {
    const session = await getAuthSessionByHash(idHash)
    if (!session) return true
    const user = await getDashboardUserAuthRow(username, session.user_id)
    return !user || user.tenant_id !== (tenantId ?? null)
  })
}

/**
 * Whether the bearer an open connection was opened with has been revoked or has expired. `registered` says it is a
 * token of the token table, which then has to be valid still (a row that is gone counts as revoked); the dashboard
 * token is not registered until it was rotated, so it only counts as gone once a row of it says so.
 */
export async function isStreamTokenGone(tokenHash: string, registered: boolean): Promise<boolean> {
  return refuseOnFailure('stream-token', async () => {
    if (await getValidApiToken(tokenHash, Math.floor(Date.now() / 1000))) return false
    return registered || await apiTokenHashExists(tokenHash)
  })
}

/** A device key that is gone (revoked), expired, or assigned to a disabled tenant. */
export async function isDeviceKeyRefused(deviceId: number): Promise<boolean> {
  return refuseOnFailure('device-key', async () => {
    const row = await dbx.get<{ tenant_id: string; expires_at: number | null }>('SELECT tenant_id, expires_at FROM device_keys WHERE id = ?', deviceId)
    if (!row || (row.expires_at !== null && Math.floor(Date.now() / 1000) > Number(row.expires_at))) return true
    return readSuspended(row.tenant_id)
  })
}

/**
 * An agent that was bound to a tenant and can act for none of them, asked when its token resolved to 'default'. That
 * happens to the main agent of a disabled tenant (the served set leaves the binding out, so it looks fleet-internal), to
 * an agent with a 'default' context row, and to an agent that was switched off for its tenants: taking access away must
 * not widen it. A binding is active when it is a main-agent binding or a switched-on availability row of a tenant that is
 * not disabled ('default' never is). Nothing is revoked: switching the row on again, or adding one for 'default', lets the
 * agent back in. An agent that never had a binding is not suspended, and the fleet's main agent never is (that would lock
 * the owner out).
 */
export async function isAgentOfSuspendedTenantsOnly(agentId: string): Promise<boolean> {
  if (agentId === MAIN_AGENT_ID) return false
  return refuseOnFailure('agent', async () => {
    const bindings = await dbx.all<{ id: string; active: number }>(
      'SELECT id, 1 AS active FROM tenants WHERE main_agent_id = ? UNION ALL SELECT tenant_id, enabled FROM tenant_agent_availability WHERE agent_id = ?',
      agentId, agentId)
    for (const { id, active } of bindings) if (Number(active) === 1 && !await readSuspended(id)) return false
    return bindings.length > 0
  })
}
