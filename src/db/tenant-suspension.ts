// Disabling a tenant suspends everything that acts for it, and re-enabling brings it back: nothing is revoked,
// every use asks. Read at use time, never cached, so both directions hold on the next request.
//
// The reads run in a system context: a tenant or a public context does not see another tenant's row (RLS class F),
// so a plain lookup there would not find the disabled tenant at all. Every failure answers "suspended": a check that
// could not be made must not let the caller through. 'default' cannot be disabled and is never looked up.

import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import { getServedTenantIds } from './agents.js'
import { D2_JOBS, runAs } from './context.js'
import { dbx } from './facade.js'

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

/** The tenant a device key is assigned to. A key without a row was revoked. */
export async function isDeviceKeyTenantSuspended(deviceId: number): Promise<boolean> {
  return refuseOnFailure('device-key', async () => {
    const row = await dbx.get<{ tenant_id: string }>('SELECT tenant_id FROM device_keys WHERE id = ?', deviceId)
    return !row || await readSuspended(row.tenant_id)
  })
}

/**
 * The main agent of a disabled tenant that serves nothing else. The served set leaves a disabled tenant's main-agent
 * binding out, so such an agent looks like a fleet-internal one and would act in 'default': disabling its tenant would
 * widen what it may do. An agent that also serves 'default' on its own right keeps it, and the fleet's main agent is
 * never suspended (that would lock the owner out).
 */
export async function isMainAgentOfSuspendedTenantOnly(agentId: string): Promise<boolean> {
  if (agentId === MAIN_AGENT_ID) return false
  return refuseOnFailure('main-agent', async () => {
    const held = await dbx.get('SELECT 1 AS held FROM tenants WHERE main_agent_id = ? AND disabled_at IS NOT NULL', agentId)
    return !!held && !(await getServedTenantIds(agentId)).includes(DEFAULT_TENANT)
  })
}
