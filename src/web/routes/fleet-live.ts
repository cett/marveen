// GET /api/fleet-live: the snapshot of the fleet live view. ?tenant=<id> narrows every list to one tenant.
//
// GLOBAL ADMIN ONLY, checked here and not only in the RBAC table: a tenant admin also has role 'admin', and the
// snapshot holds the whole fleet, the main agent included.
//
// DB CONTEXT. The view reads in a named system context for every caller it lets in, and narrows in code. A global admin
// of the 'default' tenant runs as that tenant, so row-level security would cut its picture down to one tenant. A token
// bound to an agent is NOT given other tenants: its picture is confined to its own tenant, after the membership was
// derived from the full rows (CONFINEMENT in ../fleet-live/snapshot.ts).

import { FLEET_LIVE_JOB, runAs } from '../../db/context.js'
import { json } from '../http-helpers.js'
import { fleetLiveSources } from '../fleet-live/sources.js'
import { buildFleetSnapshot, type FleetLiveSources, type FleetScope } from '../fleet-live/snapshot.js'
import { requireGlobalAdmin } from './global-admin.js'
import type { RouteContext } from './types.js'

/** What this caller may see: the ?tenant= filter, confined to the own tenant for a token bound to an agent. */
function scopeOf(ctx: RouteContext): FleetScope {
  return {
    tenantId: ctx.url.searchParams.get('tenant') || null,
    confine: ctx.tokenAgentId ? ctx.tenantId ?? 'default' : null,
  }
}

export async function tryHandleFleetLive(ctx: RouteContext, sources: FleetLiveSources = fleetLiveSources): Promise<boolean> {
  const { res, path, method } = ctx
  if (path !== '/api/fleet-live' || method !== 'GET') return false
  if (!requireGlobalAdmin(ctx)) return true
  const scope = scopeOf(ctx)
  json(res, await runAs.system(FLEET_LIVE_JOB, () => buildFleetSnapshot(scope, sources)))
  return true
}
