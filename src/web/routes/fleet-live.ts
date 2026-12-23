// GET /api/fleet-live: the snapshot of the fleet live view. ?tenant=<id> narrows every list to one tenant.
//
// GLOBAL ADMIN ONLY, checked here and not only in the RBAC table: a tenant admin also has role 'admin', and the
// snapshot holds the whole fleet, the main agent included.
//
// DB CONTEXT. A global admin of the 'default' tenant runs as that tenant, so row-level security would cut its picture
// down to one tenant. For a person (session) or an operator or shared token the route reads in a named system context
// instead, and the tenant filters of the builder do the narrowing. A token bound to an agent is NOT lifted: policy
// keeps an agent's credential at its tenant, on this route too.

import { FLEET_LIVE_JOB, runAs } from '../../db/context.js'
import { json } from '../http-helpers.js'
import { fleetLiveSources } from '../fleet-live/sources.js'
import { buildFleetSnapshot, type FleetLiveSources } from '../fleet-live/snapshot.js'
import { requireGlobalAdmin } from './global-admin.js'
import type { RouteContext } from './types.js'

export async function tryHandleFleetLive(ctx: RouteContext, sources: FleetLiveSources = fleetLiveSources): Promise<boolean> {
  const { res, path, method, url } = ctx
  if (path !== '/api/fleet-live' || method !== 'GET') return false
  if (!requireGlobalAdmin(ctx)) return true
  const build = () => buildFleetSnapshot({ tenantId: url.searchParams.get('tenant') || null }, sources)
  json(res, await (ctx.tokenAgentId ? build() : runAs.system(FLEET_LIVE_JOB, build)))
  return true
}
