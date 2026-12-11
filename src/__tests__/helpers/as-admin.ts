// A test that calls a db writer with a scope check (the approval decision, E2-a) has no request around it, and the writer
// refuses a call made in no context at all. This runs the call the way a global admin session reaches it: in the admin context.
import { runAs } from '../../db/context.js'
import { requestAgentId, runAsRequest } from '../../db/background-jobs.js'
import { dbx } from '../../db/facade.js'

export const asAdmin = <T>(fn: () => T): T => runAs.admin('test-as-admin', fn)

/**
 * A fixture write to an approvals row that the decision guard (migration 0012) refuses to every non-privileged context: it sets
 * up a state (a decided row, a row with an aged decision, a used-up row) that no request makes, so it runs in the system
 * context, as the oracle pool would. The statement under test still runs in the context the test gives it.
 */
export const seedRun = (sql: string, ...params: unknown[]) => runAs.system('test-seed', () => dbx.run(sql, ...params))

/** A writer that production only runs as a named system job (the approval timeout sweeper): the same context here. */
export const asSystem = <T>(fn: () => T): T => runAs.system('test-as-system', fn)

/**
 * Runs a route handler in the db context the dashboard opens around a request (web.ts): the principal of the route context decides
 * it, and only a fleet_agent token runs as an agent. For a test that calls a route handler directly, without the server around it.
 */
export function inRequestContext<T>(ctx: { auth?: { kind?: string } | undefined; role?: string; tokenAgentId?: string; tenantId?: string | null }, fn: () => T): T {
  return runAsRequest({
    authenticated: ctx.auth !== undefined && ctx.auth.kind !== 'none',
    role: ctx.role,
    agentId: requestAgentId(ctx.role, ctx.tokenAgentId),
    tenantId: ctx.tenantId ?? null,
  }, fn)
}
