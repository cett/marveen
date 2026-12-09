// A test that calls a db writer with a scope check (the approval decision, E2-a) has no request around it, and the writer
// refuses a call made in no context at all. This runs the call the way a global admin session reaches it: in the admin context.
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'

export const asAdmin = <T>(fn: () => T): T => runAs.admin('test-as-admin', fn)

/**
 * Runs a route handler in the db context the dashboard opens around a request (web.ts): the principal of the route context decides
 * it, and only a fleet_agent token runs as an agent. For a test that calls a route handler directly, without the server around it.
 */
export function inRequestContext<T>(ctx: { auth?: { kind?: string } | undefined; role?: string; tokenAgentId?: string; tenantId?: string | null }, fn: () => T): T {
  return runAsRequest({
    authenticated: ctx.auth !== undefined && ctx.auth.kind !== 'none',
    role: ctx.role,
    agentId: ctx.role === 'fleet_agent' ? ctx.tokenAgentId : undefined,
    tenantId: ctx.tenantId ?? null,
  }, fn)
}
