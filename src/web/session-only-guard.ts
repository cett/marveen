// Routes an agent must not be able to use to obtain a person's session or a credential of its own.
//
// A dashboard login is what makes a human-only approval decision a person's: it is only granted to
// someone who knows a user's password. If a bearer token (the main agent's included) could create a
// user, reset a password or mint a credential, the agent could log in and decide for itself, so these
// routes are reachable only with a human session once the APPROVAL_HUMAN_ONLY_ENFORCE switch is on. The
// guard lives in each route because the RBAC table cannot say "a session, and not a token".
//
// Every guard writes the refusal itself and returns true when it did, so a route reads:
//   if (await denyUnlessHumanSession(ctx, 'auth.user.create')) return true
//
// A session cookie next to a bearer. resolveAuth takes a database (api_tokens) token BEFORE the cookie, so such a
// request runs in the token's tenant context, where PostgreSQL row-level security hides the global admin from
// humanSessionOf: the cookie does not count there and the request is refused. The dashboard's file token
// is enrolled in api_tokens at startup, so it is refused the same way; only a file token that is not enrolled comes
// AFTER the cookie, and that request resolves as the session.

import { APPROVAL_HUMAN_ONLY_ENFORCE } from '../config.js'
import { countDashboardUsers, writeAdminAuditLog } from '../db.js'
import { logger } from '../logger.js'
import { json } from './http-helpers.js'
import { humanSessionOf } from './approval-human-only.js'
import type { RouteContext } from './routes/types.js'

/** Journal a refused attempt. Never throws: an audit fault must not change the answer. */
async function auditRefusal(ctx: RouteContext, action: string, event: string): Promise<void> {
  try {
    const actor = ctx.auth?.tokenName ?? ctx.auth?.user ?? ctx.tokenAgentId ?? ctx.auth?.kind ?? 'unknown'
    await writeAdminAuditLog(actor, event, action, {
      path: ctx.path,
      method: ctx.method,
      kind: ctx.auth?.kind ?? null,
      role: ctx.role ?? null,
      token_agent: ctx.tokenAgentId ?? null,
    }, { actorIsSessionUser: ctx.auth?.kind === 'session' })
  } catch (err) {
    logger.warn({ err, action }, 'Could not journal a refused session-only request')
  }
}

async function refuse(ctx: RouteContext, action: string, hint: string, code = 'human_session_required'): Promise<true> {
  await auditRefusal(ctx, action, `security.${code}`)
  json(ctx.res, { error: 'forbidden', code, hint }, 403)
  return true
}

/**
 * For a change that is only as strong as the human-session rule: refuse it while APPROVAL_HUMAN_ONLY_ENFORCE
 * is off. With the switch off user management is not fully closed to tokens, so "a human session" proves less
 * than it has to. Fail closed: a switch that cannot be read counts as off. Returns true when it refused.
 */
export async function denyUnlessHumanOnlyEnforced(ctx: RouteContext, action: string, hint: string): Promise<boolean> {
  let on = false
  try {
    on = APPROVAL_HUMAN_ONLY_ENFORCE === true
  } catch {
    on = false
  }
  if (on) return false
  return refuse(ctx, action, hint, 'human_only_enforce_required')
}

/**
 * Session-only guard for user management and the bearer password reset. With the switch on and at least
 * one enabled dashboard user, only a person logged in as a global admin passes. With no enabled user or
 * with the switch off this guard refuses nothing; the two guards for agent tokens and for the first user
 * below do not depend on the switch. Returns true when it refused (the response is written).
 */
export async function denyUnlessHumanSession(ctx: RouteContext, action: string): Promise<boolean> {
  if (!APPROVAL_HUMAN_ONLY_ENFORCE) return false
  if (await countDashboardUsers(false) === 0) return false
  if (await humanSessionOf(ctx.req)) return false
  return refuse(ctx, action, 'Managing dashboard users needs a person logged in to the dashboard as a global admin')
}

/**
 * Unconditional variant for a change that switches a protection off (RBAC_MODE -> shadow): only a person
 * logged in to the dashboard as a global admin passes, whatever APPROVAL_HUMAN_ONLY_ENFORCE says and
 * whether or not a dashboard user exists. Every token (the main agent's and the operator's included), a
 * device key and a federation peer is refused, and the attempt is journalled. Returns true when it refused.
 */
export async function denyUnlessHumanSessionAlways(ctx: RouteContext, action: string, hint: string): Promise<boolean> {
  if (await humanSessionOf(ctx.req)) return false
  return refuse(ctx, action, hint)
}

/**
 * User management (create, change, delete, the bearer password reset) is never open to an agent's own credential
 * (the main agent's included), whatever APPROVAL_HUMAN_ONLY_ENFORCE says (owner decision 2026-12-25: the main
 * token manages no user). The operator's token keeps what it had, the break-glass reset included. A global
 * admin's session cookie beside the agent token counts only where humanSessionOf can see it (see the top of this
 * file). Called before the route reads or writes anything, so no user row, password, change journal row or
 * notification follows a refusal; the refusal itself is journalled.
 */
export async function denyAgentUserManagement(ctx: RouteContext, action: string): Promise<boolean> {
  if (!ctx.tokenAgentId && ctx.role !== 'fleet_agent') return false
  if (await humanSessionOf(ctx.req)) return false
  return refuse(ctx, action, 'An agent token cannot manage dashboard users; a person does it from a session or the command line', 'agent_token_forbidden')
}

/**
 * With no enabled dashboard user (first run) no route creates one: the first user comes from the command line
 * (owner decision 2026-12-25, the web form included). Nobody can hold a session then, so no caller is exempt.
 */
export async function denyFirstUserOverHttp(ctx: RouteContext, action: string): Promise<boolean> {
  if (await countDashboardUsers(false) > 0) return false
  return refuse(ctx, action, 'The first dashboard user is created from the command line: npm run dashboard-user -- add <username>', 'first_user_cli_only')
}

/**
 * Guard for the routes that hand out a credential (API token, browser enrollment code, device key).
 * With the switch on, a fleet agent token, any token that carries an agent identity (the main agent's
 * included) and any caller that is neither a token nor a session (a device key, a federation peer) is
 * refused; the operator's token, other admin tokens and any session pass. A global admin's session cookie beside a
 * refused bearer counts only where humanSessionOf can see it (see the top of this file). Returns true when it
 * refused.
 */
export async function denyAgentCredentialIssue(ctx: RouteContext, action: string): Promise<boolean> {
  if (!APPROVAL_HUMAN_ONLY_ENFORCE) return false
  const kind = ctx.auth?.kind
  const agentLike = ctx.role === 'fleet_agent' || !!ctx.tokenAgentId || (kind !== 'token' && kind !== 'session')
  if (!agentLike) return false
  if (await humanSessionOf(ctx.req)) return false
  return refuse(ctx, action, 'An agent cannot issue credentials; ask the owner to do it from the dashboard')
}
