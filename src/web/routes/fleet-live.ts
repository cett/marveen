// The fleet live view. GET /api/fleet-live: the snapshot. GET /api/fleet-live/stream: the same picture followed by its
// changes, as server-sent events (../fleet-live/hub.ts). ?tenant=<id> narrows both to one tenant.
//
// GLOBAL ADMIN ONLY, checked here and not only in the RBAC table: a tenant admin also has role 'admin', and the
// picture holds the whole fleet, the main agent included.
//
// DB CONTEXT. The view reads in a named system context for every caller it lets in, and narrows in code. A global admin
// of the 'default' tenant runs as that tenant, so row-level security would cut its picture down to one tenant. A token
// bound to an agent is NOT given other tenants: its picture is confined to its own tenant, after the membership was
// derived from the full rows (CONFINEMENT in ../fleet-live/snapshot.ts).

import { FLEET_LIVE_JOB, runAs } from '../../db/context.js'
import { json } from '../http-helpers.js'
import { FleetLiveHub } from '../fleet-live/hub.js'
import { fleetLiveSources } from '../fleet-live/sources.js'
import { buildFleetSnapshot, type FleetLiveSources, type FleetScope } from '../fleet-live/snapshot.js'
import { requireGlobalAdmin } from './global-admin.js'
import type { RouteContext } from './types.js'

/** The one hub of the dashboard process. web.ts stops it when the server closes. */
export const fleetLiveHub = new FleetLiveHub(fleetLiveSources)

/** What this caller may see: the ?tenant= filter, confined to the own tenant for a token bound to an agent. */
function scopeOf(ctx: RouteContext): FleetScope {
  return {
    tenantId: ctx.url.searchParams.get('tenant') || null,
    confine: ctx.tokenAgentId ? ctx.tenantId ?? 'default' : null,
  }
}

export async function tryHandleFleetLive(
  ctx: RouteContext, sources: FleetLiveSources = fleetLiveSources, hub: FleetLiveHub = fleetLiveHub,
): Promise<boolean> {
  const { res, path, method } = ctx
  if (method !== 'GET' || (path !== '/api/fleet-live' && path !== '/api/fleet-live/stream')) return false
  if (!requireGlobalAdmin(ctx)) return true
  const scope = scopeOf(ctx)
  if (path === '/api/fleet-live/stream') {
    if (!await hub.subscribe(scope, res)) {
      res.setHeader('Retry-After', '30')
      json(res, { error: 'limit_exceeded', hint: 'The live view has too many open streams' }, 429)
    }
    return true
  }
  json(res, await runAs.system(FLEET_LIVE_JOB, () => buildFleetSnapshot(scope, sources)))
  return true
}
