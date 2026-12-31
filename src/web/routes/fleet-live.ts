// The fleet live view. GET /api/fleet-live: the snapshot. GET /api/fleet-live/stream: the same picture followed by its
// changes, as server-sent events (../fleet-live/hub.ts). ?tenant=<id> narrows both to one tenant.
//
// TWO KINDS OF CALLER, decided here and not only in the RBAC table (which blocks nothing in shadow mode):
//   - a global admin: the whole fleet;
//   - a tenant user (a signed-in session with the role agent, read_only or viewer, and a tenant): the agents of its own
//     tenant, by the rules under TENANT USERS in ../fleet-live/snapshot.ts.
// Everyone else gets 403: a tenant admin (refused before this route, and again here), a device key, an agent's token and
// a session without a tenant.
//
// DB CONTEXT. An admin's view reads in a named system context and narrows in code: a global admin of the 'default' tenant
// runs as that tenant, so row-level security would cut its picture down to one tenant. A token bound to an agent is NOT
// given other tenants: its picture is confined to its own tenant, after the membership was derived from the full rows
// (CONFINEMENT in ../fleet-live/snapshot.ts). A tenant user's view reads in the request's own tenant context, with one
// named system read (which agents serve this tenant alone), and is filtered by tenant in code as well.

import { FLEET_LIVE_JOB, runAs } from '../../db/context.js'
import { json } from '../http-helpers.js'
import { FleetLiveHubs } from '../fleet-live/hub.js'
import { fleetLiveSources } from '../fleet-live/sources.js'
import { buildFleetSnapshot, memberScope, memberSources, type FleetLiveSources, type FleetScope } from '../fleet-live/snapshot.js'
import { requireGlobalAdmin } from './global-admin.js'
import type { RouteContext } from './types.js'

/** The hubs of the dashboard process. web.ts stops them when the server closes. */
export const fleetLiveHubs = new FleetLiveHubs(fleetLiveSources)

const TENANT_USER_ROLES: ReadonlySet<string> = new Set(['agent', 'read_only', 'viewer'])

/** The tenant of a caller that gets the tenant user's view, null for everyone else. A signed-in person only, never a token. */
function tenantUserOf(ctx: RouteContext): string | null {
  return ctx.auth?.kind === 'session' && ctx.role !== undefined && TENANT_USER_ROLES.has(ctx.role) && ctx.tenantId
    ? ctx.tenantId
    : null
}

/** What an admin may see: the ?tenant= filter, confined to the own tenant for a token bound to an agent. */
function adminScope(ctx: RouteContext): FleetScope {
  return {
    tenantId: ctx.url.searchParams.get('tenant') || null,
    confine: ctx.tokenAgentId ? ctx.tenantId ?? 'default' : null,
  }
}

export async function tryHandleFleetLive(
  ctx: RouteContext, sources: FleetLiveSources = fleetLiveSources, hubs: FleetLiveHubs = fleetLiveHubs,
): Promise<boolean> {
  const { res, path, method } = ctx
  if (method !== 'GET' || (path !== '/api/fleet-live' && path !== '/api/fleet-live/stream')) return false
  const member = tenantUserOf(ctx)
  if (member === null) {
    if (!requireGlobalAdmin(ctx)) return true
  } else if (ctx.url.searchParams.getAll('tenant').some((t) => t !== '' && t !== member)) {
    // The filter never widens: the own tenant or nothing.
    json(res, { error: 'forbidden', hint: 'Only your own tenant' }, 403)
    return true
  }
  const scope = member === null ? adminScope(ctx) : memberScope(member)
  if (path === '/api/fleet-live/stream') {
    if (!await hubs.subscribe(scope, res, ctx.stillAuthorized)) {
      res.setHeader('Retry-After', '30')
      json(res, { error: 'limit_exceeded', hint: 'The live view has too many open streams' }, 429)
    }
    return true
  }
  json(res, member === null
    ? await runAs.system(FLEET_LIVE_JOB, () => buildFleetSnapshot(scope, sources))
    : await buildFleetSnapshot(scope, memberSources(sources, member)))
  return true
}
