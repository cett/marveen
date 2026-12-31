// B2B Admin API: tenant and user management.
//
// All endpoints under /api/admin/tenants and /api/admin/users require
// the admin:all permission, which is enforced by the RBAC prefix rule for
// /api/v1/admin/ in rbac.ts -- no manual permission check needed here.
//
// Tenant id format: ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$  (3-63 chars)
// Reserved ids (always rejected): default, admin, system, root
//
// PATCH cross-field validation uses FINAL STATE (DB row + submitted fields
// merged) per standard PATCH semantics -- confirmed 2026-08-24.

import { removeScheduledTaskFiles } from '../scheduled-tasks-io.js'
import {
  getDashboardUser,
  writeAdminAuditLog,
  createTenant,
  getTenant,
  listTenants,
  updateTenant,
  deleteTenant,
  TenantDeleteNotPrivilegedError,
  provisionDashboardUser,
  getDashboardUserById,
  deleteDashboardUserKeepingLastAdmin,
  listDashboardUsersFiltered,
  adminPatchDashboardUser,
  countActiveAdmins,
  listPartnerSenders,
  createPartnerSender,
  disablePartnerSender,
  listTenantAgentAvailability,
  setTenantAgentAvailability,
  agentBelongsToTenant,
  listChannelBindings,
  setChannelBinding,
  deleteChannelBinding,
  type Tenant,
  type DashboardUserPublic,
  type PartnerSender,
} from '../../db.js'
import { listDeviceKeys, assignDeviceKeyTenant } from '../auth-device-keys.js'
import { revokeAllForUser } from '../auth-sessions.js'
import { parseCookies, SESSION_COOKIE_NAME } from '../auth-gate.js'
import { readBody, json } from '../http-helpers.js'
import { hashPassword } from '../password-hash.js'
import { secretsExistForTenant } from '../vault.js'
import { sanitizeAgentIdent } from '../../prompt-safety.js'
import { requireGlobalAdmin } from './global-admin.js'
import { isKnownAgent, listAgentNames } from '../agent-config.js'
import { getHighRiskMcpServersForAgent } from '../mcp-risk-policy.js'
import { regenTenantSkillFilesForAgentChange } from '../skill-regen.js'
import { autoCreateStarterPack, createStarterPack, describeStarterPack, markStarterPackPending, reconcileStarterPack } from '../tenant-starter-pack.js'
import { logger } from '../../logger.js'
import {
  denyUnlessHumanSession, denyUnlessHumanSessionAlways, denyAgentUserManagement, denyFirstUserOverHttp,
} from '../session-only-guard.js'
import { isUniqueViolationOn } from '../unique-violation.js'
import { answerRlsRefusal } from '../rls-refusal-response.js'
import { TenantlessRoleError } from '../../db/user-tenant-rule.js'
import type { RouteContext } from './types.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const TENANT_ID_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
const RESERVED_TENANT_IDS = new Set(['default', 'admin', 'system', 'root'])
const VALID_ROLES = new Set(['admin', 'agent', 'read_only', 'viewer'])
const USERNAME_RE = /^[A-Za-z0-9._-]+$/
// sender_id must be a valid sanitized agent ident (sanitizeAgentIdent strips everything else)
const SENDER_ID_RE = /^[a-zA-Z0-9_-]+$/
// channel binding: lowercase channel token; external id is whatever the channel reports (chat/user id), printable, no whitespace
const CHANNEL_RE = /^[a-z][a-z0-9_-]{0,31}$/
const EXTERNAL_ID_RE = /^[^\s\x00-\x1f\x7f]{1,128}$/

// ── Helpers ───────────────────────────────────────────────────────────────────

function userToPublic(u: { id: number; username: string; role: string; tenant_id: string | null; email?: string | null; display_name?: string | null; created_at: number; disabled: number }): {
  id: number; username: string; role: string; tenant_id: string | null; email: string | null; display_name: string | null; created_at: number; disabled: boolean
} {
  return { id: u.id, username: u.username, role: u.role, tenant_id: u.tenant_id, email: u.email ?? null, display_name: u.display_name ?? null, created_at: u.created_at, disabled: u.disabled !== 0 }
}

async function auditAdmin(ctx: RouteContext, action: string, targetId: string | number, detail: Record<string, unknown>): Promise<void> {
  const actor = ctx.auth?.user ?? 'system'
  try {
    await writeAdminAuditLog(actor, action, targetId, detail, { actorIsSessionUser: ctx.auth?.kind === 'session' })
  } catch (err) {
    logger.warn({ err, action, targetId }, 'admin audit log write failed')
  }
}

// ── Main handler ──────────────────────────────────────────────────────────────

export async function tryHandleAdminB2b(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  // ── Tenants ────────────────────────────────────────────────────────────────

  if (path === '/api/admin/tenants' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString()) as Record<string, unknown>
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    const displayName = typeof body.display_name === 'string' ? body.display_name.trim() : ''

    if (!TENANT_ID_RE.test(id) || RESERVED_TENANT_IDS.has(id)) {
      json(res, { error: 'invalid_value', field: 'id', hint: 'Tenant ID must match [a-z0-9_-] and not be a reserved identifier' }, 400); return true
    }
    if (!displayName || displayName.length > 120) {
      json(res, { error: 'required', field: 'display_name', hint: 'Display name is required and must be ≤120 chars' }, 400); return true
    }
    const existing = await getTenant(id)
    if (existing) { json(res, { error: 'conflict', hint: 'Tenant ID already exists' }, 409); return true }
    // A delete whose vault write failed after its commit leaves the entries of that id in vault.json: a new tenant
    // with the id would inherit them. The delete has to be repeated first (DELETE on the id purges them).
    if (secretsExistForTenant(id)) { json(res, { error: 'conflict', field: 'id', hint: 'The vault still holds secrets of a deleted tenant with this ID: repeat the delete first' }, 409); return true }

    const tenant = await createTenant(id, displayName)
    await auditAdmin(ctx, 'admin.tenant.create', id, { display_name: displayName })
    // The new tenant is owed a starter task (a draft, disabled); it is made now if an agent can be chosen, else when one is enabled.
    try { markStarterPackPending(id); await autoCreateStarterPack(ctx, id) } catch (err) { logger.warn({ err, tenantId: id }, 'tenant starter task could not be created for the new tenant') }
    json(res, tenant, 201)
    return true
  }

  if (path === '/api/admin/tenants' && method === 'GET') {
    const includeDisabled = ctx.url.searchParams.get('include_disabled') === 'true'
    const items = await listTenants(includeDisabled)
    json(res, { items, total: items.length })
    return true
  }

  const tenantByIdMatch = path.match(/^\/api\/admin\/tenants\/([^/]+)$/)

  // ── Starter pack ───────────────────────────────────────────────────────────
  // POST /api/admin/tenants/:id/starter-pack  {agent_id?}   create (or repair) the tenant's starter task
  // GET  /api/admin/tenants/:id/starter-pack                read-only state for the UI
  //
  // Admin-only on two layers: the /api/admin/ RBAC prefix, and the role check here, because the
  // default RBAC mode is shadow (logs, never blocks) and a tenant user must not get through on it.
  const starterMatch = path.match(/^\/api\/admin\/tenants\/([^/]+)\/starter-pack$/)
  if (starterMatch && (method === 'POST' || method === 'GET')) {
    if (ctx.role !== 'admin') { json(res, { error: 'forbidden', hint: 'The starter pack is admin-only' }, 403); return true }
    const tenantId = starterMatch[1]
    if (tenantId === 'default') { json(res, { error: 'invalid_value', field: 'id', hint: 'The default tenant has no starter pack' }, 400); return true }
    const tenant = await getTenant(tenantId)
    if (!tenant || tenant.disabled_at !== null) { json(res, { error: 'not_found', field: 'id', hint: 'Tenant not found or disabled' }, 404); return true }

    if (method === 'GET') { json(res, await describeStarterPack(tenantId)); return true }

    const raw = (await readBody(req)).toString().trim()
    const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>
    const agentId = typeof body.agent_id === 'string' && body.agent_id.trim() ? sanitizeAgentIdent(body.agent_id.trim()) : undefined
    const out = await createStarterPack(ctx, tenantId, { agentId })
    if (!out.ok) {
      if (out.error === 'tenant_unavailable') json(res, { error: 'not_found', field: 'id', hint: 'Tenant not found or disabled' }, 404)
      else if (out.error === 'ambiguous') json(res, { error: 'required', field: 'agent_id', hint: 'The tenant has no single agent to run the task: pass agent_id' }, 400)
      else if (out.error === 'not_serving') json(res, { error: 'invalid_value', field: 'agent_id', hint: 'The agent does not serve this tenant' }, 400)
      else if (out.error === 'shared') json(res, { error: 'conflict', field: 'agent_id', hint: 'The agent also serves another tenant: the starter task needs an agent of this tenant only' }, 409)
      else json(res, { error: 'conflict', field: 'id', hint: `A schedule named ${out.name} already belongs to another tenant` }, 409)
      return true
    }
    const r = out.result
    await auditAdmin(ctx, 'admin.tenant.starter_pack', tenantId, { state: r.state, agent: r.agent, created: r.created, retargeted: r.retargeted })
    json(res, { ok: true, tenant_id: r.tenant_id, agent: r.agent, state: r.state, created: r.created, skipped: r.skipped, retargeted: r.retargeted, ...(r.reason ? { reason: r.reason } : {}) }, r.created.length > 0 ? 201 : 200)
    return true
  }

  // DELETE, PATCH and the availability PUT below change a tenant, or which tenant an agent serves (the agent write
  // checks decide on that): a tenant's own admin (admin:all too) is refused before anything is read or written.
  if (tenantByIdMatch && method === 'DELETE') {
    if (!requireGlobalAdmin(ctx)) return true
    // A tenant delete (its rows and its vault secrets) is a person's decision: a bearer token, a device key or a federation
    // peer is refused here, before anything is read or written, and the refusal is journalled. The database check in
    // deleteTenant is the second layer (a request whose context is not privileged cannot delete, whatever the route says).
    if (await denyUnlessHumanSessionAlways(ctx, 'admin.tenant.delete', 'Deleting a tenant needs a person logged in to the dashboard as a global admin')) return true
    const tenantId = tenantByIdMatch[1]
    if (tenantId === 'default') {
      json(res, { error: 'forbidden', hint: 'Default tenant cannot be deleted' }, 403)
      return true
    }
    const existing = await getTenant(tenantId)
    // No tenant row but vault entries of that id: the earlier delete committed and its vault write failed. The
    // delete is idempotent, so repeating it purges the entries (deleteTenant matches no row and does the file step).
    if (!existing && !secretsExistForTenant(tenantId)) { json(res, { error: 'not_found', field: 'id', hint: 'Tenant not found' }, 404); return true }
    let result: Awaited<ReturnType<typeof deleteTenant>>
    try {
      result = await deleteTenant(tenantId)
    } catch (err) {
      // Refused before the transaction wrote anything: nothing to finish, answer the refusal.
      if (err instanceof TenantDeleteNotPrivilegedError) {
        json(res, { error: 'forbidden', code: 'human_session_required', hint: 'Deleting a tenant needs a person logged in to the dashboard as a global admin' }, 403)
        return true
      }
      // The vault write failed AFTER the commit: the rows are gone, so a repeated delete cannot find the schedule
      // names again. The file mirror and the audit row do not depend on the vault outcome: do them here, then fail.
      const committed = (err as { tenantDeleteSqlResult?: { memoriesDeleted: number; scheduleNames?: string[]; purged?: Record<string, number>; exclusiveAgents?: string[] } } | null)?.tenantDeleteSqlResult
      if (committed) {
        try {
          const removed = removeScheduledTaskFiles(committed.scheduleNames ?? [])
          await auditAdmin(ctx, 'admin.tenant.delete', tenantId, { memories_deleted: committed.memoriesDeleted, secrets_deleted: 0, vault_purge_failed: true, schedules_deleted: committed.scheduleNames?.length ?? 0, schedule_mirrors_removed: removed, purged: committed.purged, exclusive_agents: committed.exclusiveAgents })
        } catch (followUp) {
          logger.error({ err: followUp, tenantId }, 'tenant delete: file mirror cleanup or audit failed after a vault purge failure')
        }
      }
      throw err
    }
    // The tenant's schedules are gone from the table; their file mirror must go too, or an
    // empty-table re-seed would bring them back.
    const mirrorsRemoved = removeScheduledTaskFiles(result.scheduleNames ?? [])
    await auditAdmin(ctx, 'admin.tenant.delete', tenantId, { memories_deleted: result.memoriesDeleted, secrets_deleted: result.secretsDeleted, schedules_deleted: result.scheduleNames?.length ?? 0, schedule_mirrors_removed: mirrorsRemoved, purged: result.purged, exclusive_agents: result.exclusiveAgents })
    json(res, { ok: true, tenant_id: tenantId, memories_deleted: result.memoriesDeleted, secrets_deleted: result.secretsDeleted, purged: result.purged ?? {}, exclusive_agents: result.exclusiveAgents ?? [] })
    return true
  }

  if (tenantByIdMatch && method === 'PATCH') {
    if (!requireGlobalAdmin(ctx)) return true
    const tenantId = tenantByIdMatch[1]
    const existing = await getTenant(tenantId)
    if (!existing) { json(res, { error: 'not_found', field: 'id', hint: 'Tenant not found' }, 404); return true }

    const body = JSON.parse((await readBody(req)).toString()) as Record<string, unknown>
    const patch: { display_name?: string; disabled?: boolean } = {}
    let hasField = false

    if ('display_name' in body) {
      const dn = typeof body.display_name === 'string' ? body.display_name.trim() : ''
      if (!dn || dn.length > 120) { json(res, { error: 'required', field: 'display_name', hint: 'Display name is required and must be ≤120 chars' }, 400); return true }
      patch.display_name = dn
      hasField = true
    }
    if ('disabled' in body) {
      if (body.disabled === true && tenantId === 'default') {
        json(res, { error: 'forbidden', hint: 'Default tenant cannot be disabled' }, 403); return true
      }
      patch.disabled = Boolean(body.disabled)
      hasField = true
    }
    if (!hasField) { json(res, { error: 'required', hint: 'At least one field must be provided' }, 400); return true }

    const updated = await updateTenant(tenantId, patch)
    await auditAdmin(ctx, 'admin.tenant.update', tenantId, patch as Record<string, unknown>)
    json(res, updated)
    return true
  }

  // ── Users ──────────────────────────────────────────────────────────────────

  if (path === '/api/admin/users' && method === 'POST') {
    if (await denyUnlessHumanSession(ctx, 'admin.user.create')) return true
    if (await denyFirstUserOverHttp(ctx, 'admin.user.create')) return true
    if (await denyAgentUserManagement(ctx, 'admin.user.create')) return true
    const body = JSON.parse((await readBody(req)).toString()) as Record<string, unknown>
    const username = typeof body.username === 'string' ? body.username.trim() : ''
    const password = typeof body.password === 'string' ? body.password : ''
    const role = typeof body.role === 'string' ? body.role : ''
    const tenantId = 'tenant_id' in body ? (body.tenant_id === null ? null : String(body.tenant_id ?? '').trim() || null) : undefined
    const email = typeof body.email === 'string' ? body.email.trim() || null : null
    const displayName = typeof body.display_name === 'string' ? body.display_name.trim() || null : null

    if (!username || username.length < 3 || username.length > 64 || !USERNAME_RE.test(username)) {
      json(res, { error: 'invalid_value', field: 'username', hint: 'Username must be 3-64 chars, letters/digits/underscores/hyphens only' }, 400); return true
    }
    if (password.length < 12) {
      json(res, { error: 'invalid_value', field: 'password', hint: 'Password must be at least 12 characters' }, 400); return true
    }
    if (!VALID_ROLES.has(role)) {
      json(res, { error: 'invalid_value', field: 'role', hint: `Role must be one of: ${Array.from(VALID_ROLES).join(', ')}` }, 400); return true
    }

    // Final state cross-field validation.
    const finalTenantId = tenantId === undefined ? null : tenantId
    if (role !== 'admin' && finalTenantId === null) {
      json(res, { error: 'forbidden', field: 'tenant_id', hint: 'Non-admin requests must specify a tenant' }, 403); return true
    }
    if (role === 'admin' && finalTenantId !== null) {
      json(res, { error: 'forbidden', field: 'tenant_id', hint: 'Action requires a global admin account' }, 403); return true
    }
    if (finalTenantId !== null) {
      const tenant = await getTenant(finalTenantId)
      if (!tenant || tenant.disabled_at !== null) {
        json(res, { error: 'not_found', field: 'tenant_id', hint: 'Tenant not found or disabled' }, 404); return true
      }
    }

    if (email && !email.includes('@')) {
      json(res, { error: 'invalid_value', field: 'email', hint: 'Email must contain @' }, 400); return true
    }

    // Duplicate check (UNIQUE on username, case-insensitive).
    const dup = await getDashboardUser(username)
    if (dup) { json(res, { error: 'conflict', field: 'username', hint: 'Username already exists' }, 409); return true }

    const hash = await hashPassword(password)
    let user: Awaited<ReturnType<typeof provisionDashboardUser>>
    try {
      user = await provisionDashboardUser(username, hash, role, finalTenantId, email, displayName)
    } catch (err) {
      // A second request with the same name passed the check above while this one hashed the password.
      if (isUniqueViolationOn(err, 'dashboard_users.username')) {
        json(res, { error: 'conflict', field: 'username', hint: 'Username already exists' }, 409); return true
      }
      // The data layer's own rule (user-tenant-rule.ts); the fast-path check above answers first, so this is the net below it.
      if (err instanceof TenantlessRoleError) {
        json(res, { error: 'forbidden', field: 'tenant_id', hint: 'Non-admin requests must specify a tenant' }, 403); return true
      }
      // A token's database context may not write every user row (a global account, for one): 403, logged at warn.
      if (answerRlsRefusal(err, res, method, path)) return true
      throw err
    }
    await auditAdmin(ctx, 'admin.user.create', user.id, { username, role, tenant_id: finalTenantId })
    json(res, userToPublic(user), 201)
    return true
  }

  if (path === '/api/admin/users' && method === 'GET') {
    const tenantParam = ctx.url.searchParams.get('tenant_id') ?? undefined
    const includeDisabled = ctx.url.searchParams.get('include_disabled') === 'true'
    const items = await listDashboardUsersFiltered({ tenantId: tenantParam, includeDisabled })
    json(res, { items: items.map(userToPublic), total: items.length })
    return true
  }

  const userPatchMatch = path.match(/^\/api\/admin\/users\/(\d+)$/)
  if (userPatchMatch && method === 'PATCH') {
    if (await denyUnlessHumanSession(ctx, 'admin.user.update')) return true
    // Enabling a disabled account and giving it a password would make the first usable user just like a create.
    if (await denyFirstUserOverHttp(ctx, 'admin.user.update')) return true
    if (await denyAgentUserManagement(ctx, 'admin.user.update')) return true
    const userId = parseInt(userPatchMatch[1], 10)
    const existing = await getDashboardUserById(userId)
    if (!existing) { json(res, { error: 'not_found', field: 'userId', hint: 'User not found' }, 404); return true }

    const body = JSON.parse((await readBody(req)).toString()) as Record<string, unknown>
    let hasField = false

    // Build the patch, validating each field.
    const patch: { role?: string; tenant_id?: string | null; password_hash?: string; disabled?: boolean; email?: string | null; display_name?: string | null } = {}

    if ('role' in body) {
      const newRole = typeof body.role === 'string' ? body.role : ''
      if (!VALID_ROLES.has(newRole)) { json(res, { error: 'invalid_value', field: 'role', hint: `Role must be one of: ${Array.from(VALID_ROLES).join(', ')}` }, 400); return true }
      patch.role = newRole
      hasField = true
    }
    if ('tenant_id' in body) {
      patch.tenant_id = body.tenant_id === null ? null : String(body.tenant_id ?? '').trim() || null
      hasField = true
    }
    if ('password' in body) {
      const pw = typeof body.password === 'string' ? body.password : ''
      if (pw.length < 12) { json(res, { error: 'invalid_value', field: 'password', hint: 'Password must be at least 12 characters' }, 400); return true }
      patch.password_hash = await hashPassword(pw)
      hasField = true
    }
    if ('disabled' in body) {
      patch.disabled = Boolean(body.disabled)
      hasField = true
    }
    if ('email' in body) {
      patch.email = typeof body.email === 'string' ? body.email.trim() || null : null
      if (patch.email && !patch.email.includes('@')) {
        json(res, { error: 'invalid_value', field: 'email', hint: 'Email must contain @' }, 400); return true
      }
      hasField = true
    }
    if ('display_name' in body) {
      patch.display_name = typeof body.display_name === 'string' ? body.display_name.trim() || null : null
      hasField = true
    }
    if (!hasField) { json(res, { error: 'required', hint: 'At least one field must be provided' }, 400); return true }

    // Final state: merge submitted fields onto existing row, then validate.
    const finalRole = patch.role ?? existing.role
    const finalTenantId = 'tenant_id' in patch ? patch.tenant_id : existing.tenant_id

    if (finalRole !== 'admin' && finalTenantId === null) {
      json(res, { error: 'forbidden', field: 'tenant_id', hint: 'Non-admin requests must specify a tenant' }, 403); return true
    }
    if (finalRole === 'admin' && finalTenantId !== null) {
      json(res, { error: 'forbidden', field: 'tenant_id', hint: 'Action requires a global admin account' }, 403); return true
    }
    if (finalTenantId != null) {
      const tenant = await getTenant(finalTenantId)
      if (!tenant || tenant.disabled_at !== null) {
        json(res, { error: 'not_found', field: 'tenant_id', hint: 'Tenant not found or disabled' }, 404); return true
      }
    }

    // Self protection: the requesting admin cannot disable themselves or take their own account out of the admin
    // role. (A role change that keeps the role is no demotion and passes.)
    const actor = ctx.auth?.user
    const isSelf = Boolean(actor) && existing.username.toLowerCase() === (actor as string).toLowerCase()
    const demotes = existing.role === 'admin' && patch.role !== undefined && patch.role !== 'admin'
    if (patch.disabled === true && isSelf) {
      json(res, { error: 'forbidden', hint: 'Cannot disable your own account' }, 403); return true
    }
    if (demotes && isSelf) {
      json(res, { error: 'forbidden', hint: 'Cannot change the role of your own account' }, 403); return true
    }
    // Last-admin protection: cannot disable or demote the last active admin. A disabled admin is not in the active
    // count, so changing its role or disabling it again takes nobody out of it (the UPDATE's condition says the same).
    if ((patch.disabled === true || demotes) && existing.role === 'admin' && !existing.disabled && await countActiveAdmins() <= 1) {
      json(res, { error: 'forbidden', hint: 'Cannot remove the last administrator' }, 403); return true
    }

    // The checks above are fast paths; the UPDATE itself refuses to take the last active admin out of the admin set
    // (compare-and-set), for the role change as well as the disabled flag.
    const outcome = await adminPatchDashboardUser(userId, patch)
    if (outcome.status === 'last_admin') { json(res, { error: 'forbidden', hint: 'Cannot remove the last administrator' }, 403); return true }
    // Only reachable when the stored row changed between the fast-path check above and the UPDATE (the answer is the one of that check).
    if (outcome.status === 'tenantless_role') { json(res, { error: 'forbidden', field: 'tenant_id', hint: 'Non-admin requests must specify a tenant' }, 403); return true }
    if (outcome.status === 'not_found') { json(res, { error: 'not_found', field: 'userId', hint: 'User not found' }, 404); return true }
    const updated = outcome.user
    // The gate already refuses a disabled account; dropping the rows keeps the old cookies dead after a re-enable.
    // A new password signs out whoever held the old one; an admin changing their own keeps the session they act from.
    if (patch.disabled === true) await revokeAllForUser(userId)
    else if (patch.password_hash !== undefined) {
      await revokeAllForUser(userId, isSelf ? parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME] : undefined)
    }
    await auditAdmin(ctx, 'admin.user.update', userId,{ username: existing.username, ...patch, password_hash: patch.password_hash ? '[redacted]' : undefined })
    json(res, userToPublic(updated))
    return true
  }

  if (userPatchMatch && method === 'DELETE') {
    if (await denyUnlessHumanSession(ctx, 'admin.user.delete')) return true
    if (await denyAgentUserManagement(ctx, 'admin.user.delete')) return true
    const userId = parseInt(userPatchMatch[1], 10)
    const existing = await getDashboardUserById(userId)
    if (!existing) { json(res, { error: 'not_found', field: 'userId', hint: 'User not found' }, 404); return true }

    const actor = ctx.auth?.user
    if (actor && existing.username.toLowerCase() === actor.toLowerCase()) {
      json(res, { error: 'forbidden', hint: 'Cannot delete your own account' }, 403); return true
    }
    if (existing.role === 'admin' && await countActiveAdmins() <= 1) {
      json(res, { error: 'forbidden', hint: 'Cannot remove the last administrator' }, 403); return true
    }

    // The check above is a fast path; the DELETE itself refuses to remove the last admin (compare-and-set).
    const outcome = await deleteDashboardUserKeepingLastAdmin(existing.username)
    if (outcome === 'last_admin') { json(res, { error: 'forbidden', hint: 'Cannot remove the last administrator' }, 403); return true }
    if (outcome === 'not_found') { json(res, { error: 'not_found', hint: 'User not found' }, 404); return true }
    await revokeAllForUser(userId)
    await auditAdmin(ctx, 'admin.user.delete', userId,{ username: existing.username, role: existing.role })
    json(res, { ok: true })
    return true
  }

  // ── Partner Senders ────────────────────────────────────────────────────────

  if (path === '/api/admin/partner-senders' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString()) as Record<string, unknown>
    const senderId = typeof body.sender_id === 'string' ? body.sender_id.trim() : ''
    const tenantId = typeof body.tenant_id === 'string' ? body.tenant_id.trim() : ''
    const displayName = typeof body.display_name === 'string' ? body.display_name.trim() : ''

    if (!SENDER_ID_RE.test(senderId) || senderId.length > 63) {
      json(res, { error: 'invalid_value', field: 'sender_id',
        hint: 'sender_id must match [a-zA-Z0-9_-] and be 1-63 chars' }, 400)
      return true
    }
    if (!tenantId || RESERVED_TENANT_IDS.has(tenantId)) {
      json(res, { error: 'invalid_value', field: 'tenant_id', hint: 'Tenant ID is invalid or reserved' }, 400); return true
    }
    const tenant = await getTenant(tenantId)
    if (!tenant || tenant.disabled_at !== null) {
      json(res, { error: 'not_found', field: 'tenant_id', hint: 'Tenant not found or disabled' }, 404); return true
    }
    // Block fleet agent names: a partner sender with the same id as a fleet
    // agent would be confusing and could mask routing bugs.
    if (isKnownAgent(sanitizeAgentIdent(senderId))) {
      json(res, { error: 'forbidden',
        hint: 'Sender ID matches a fleet agent identifier' }, 403)
      return true
    }
    // Check for existing (active or soft-disabled) entry
    const existing = (await listPartnerSenders(tenantId)).find((s) => s.sender_id === sanitizeAgentIdent(senderId))
    if (existing) {
      json(res, { error: 'conflict', hint: 'Sender already registered' }, 409); return true
    }

    const createdBy = ctx.auth?.user ?? 'system'
    const record = await createPartnerSender(sanitizeAgentIdent(senderId), tenantId, displayName, createdBy)
    await auditAdmin(ctx, 'admin.partner_sender.create', `${tenantId}/${sanitizeAgentIdent(senderId)}`,
      { sender_id: record.sender_id, tenant_id: tenantId, display_name: displayName })
    json(res, record, 201)
    return true
  }

  if (path === '/api/admin/partner-senders' && method === 'GET') {
    const tenantId = ctx.url.searchParams.get('tenant_id') ?? undefined
    const items = await listPartnerSenders(tenantId)
    json(res, { items, total: items.length })
    return true
  }

  // DELETE /api/admin/partner-senders/:sender_id?tenant_id=<id>
  const partnerSenderDeleteMatch = path.match(/^\/api\/admin\/partner-senders\/([^/]+)$/)
  if (partnerSenderDeleteMatch && method === 'DELETE') {
    const senderId = decodeURIComponent(partnerSenderDeleteMatch[1])
    const tenantId = ctx.url.searchParams.get('tenant_id') ?? ''
    if (!tenantId) {
      json(res, { error: 'required', field: 'tenantId', hint: 'pass ?tenant_id=<id>' }, 400); return true
    }
    const disabled = await disablePartnerSender(sanitizeAgentIdent(senderId), tenantId)
    if (!disabled) {
      json(res, { error: 'not_found', field: 'senderId', hint: 'Partner sender not found or already disabled' }, 404); return true
    }
    await auditAdmin(ctx, 'admin.partner_sender.disable', `${tenantId}/${sanitizeAgentIdent(senderId)}`,
      { sender_id: sanitizeAgentIdent(senderId), tenant_id: tenantId })
    json(res, { ok: true })
    return true
  }

  // ── Channel -> tenant bindings ─────────────────────────────────────────────
  // GET    /api/admin/channel-bindings?tenant_id=<id>&agent_id=<id>
  // PUT    /api/admin/channel-bindings   {agent_id, channel, external_id, tenant_id}
  // DELETE /api/admin/channel-bindings?agent_id=<id>&channel=<c>&external_id=<x>
  //
  // Which tenant an incoming source (Telegram chat, dashboard chat, inter-agent
  // sender) belongs to, per agent. A source without a binding is the default tenant.
  // Binding to a non-default tenant needs the agent to belong to that tenant.

  if (path === '/api/admin/channel-bindings' && method === 'GET') {
    const items = await listChannelBindings({
      tenantId: ctx.url.searchParams.get('tenant_id') || undefined,
      agentId: ctx.url.searchParams.get('agent_id') || undefined,
    })
    json(res, { items, total: items.length })
    return true
  }

  if (path === '/api/admin/channel-bindings' && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString()) as Record<string, unknown>
    const agentId = typeof body.agent_id === 'string' ? body.agent_id.trim() : ''
    const channel = typeof body.channel === 'string' ? body.channel.trim().toLowerCase() : ''
    const externalId = typeof body.external_id === 'string' ? body.external_id.trim() : ''
    const tenantId = typeof body.tenant_id === 'string' ? body.tenant_id.trim() : ''

    if (!agentId || !isKnownAgent(agentId)) {
      json(res, { error: 'not_found', field: 'agent_id', hint: 'Unknown agent' }, 404); return true
    }
    if (!CHANNEL_RE.test(channel)) {
      json(res, { error: 'invalid_value', field: 'channel', hint: 'channel must be a lowercase token, e.g. telegram, slack, dashboard' }, 400); return true
    }
    if (!EXTERNAL_ID_RE.test(externalId)) {
      json(res, { error: 'invalid_value', field: 'external_id', hint: 'external_id must be 1-128 printable characters without whitespace' }, 400); return true
    }
    const tenant = tenantId ? await getTenant(tenantId) : undefined
    if (!tenant || tenant.disabled_at !== null) {
      json(res, { error: 'not_found', field: 'tenant_id', hint: 'Tenant not found or disabled' }, 404); return true
    }
    if (tenantId !== 'default' && !await agentBelongsToTenant(agentId, tenantId)) {
      json(res, { error: 'conflict', field: 'tenant_id', hint: 'Agent is not enabled for this tenant' }, 409); return true
    }
    const record = await setChannelBinding(agentId, channel, externalId, tenantId, ctx.auth?.user ?? 'system')
    await auditAdmin(ctx, 'admin.channel_binding.set', `${agentId}/${channel}/${externalId}`,
      { agent_id: agentId, channel, external_id: externalId, tenant_id: tenantId })
    json(res, record)
    return true
  }

  if (path === '/api/admin/channel-bindings' && method === 'DELETE') {
    const agentId = ctx.url.searchParams.get('agent_id') ?? ''
    const channel = (ctx.url.searchParams.get('channel') ?? '').toLowerCase()
    const externalId = ctx.url.searchParams.get('external_id') ?? ''
    if (!agentId || !channel || !externalId) {
      json(res, { error: 'required', hint: 'pass ?agent_id=<id>&channel=<c>&external_id=<x>' }, 400); return true
    }
    if (!await deleteChannelBinding(agentId, channel, externalId)) {
      json(res, { error: 'not_found', hint: 'Binding not found' }, 404); return true
    }
    await auditAdmin(ctx, 'admin.channel_binding.delete', `${agentId}/${channel}/${externalId}`,
      { agent_id: agentId, channel, external_id: externalId })
    json(res, { ok: true })
    return true
  }

  // ── Agent availability matrix ─────────────────────────────────────────────
  // GET  /api/admin/agent-availability?tenant_id=<id>
  // PUT  /api/admin/agent-availability   {tenant_id, agent_id, enabled}
  //
  // Deny-by-default: a (tenant, agent) pair is disabled unless an enabled=1
  // row exists in tenant_agent_availability. The GET response always includes
  // ALL known agents, not just those with rows, so the frontend can render the
  // full matrix without a separate fleet-agents call.

  if (path === '/api/admin/agent-availability' && method === 'GET') {
    const tenantId = ctx.url.searchParams.get('tenant_id') ?? ''
    if (!tenantId) {
      json(res, { error: 'required', field: 'tenant_id', hint: 'pass ?tenant_id=<id>' }, 400); return true
    }
    const tenant = await getTenant(tenantId)
    if (!tenant) { json(res, { error: 'not_found', field: 'tenant_id', hint: 'Tenant not found' }, 404); return true }

    const rows = await listTenantAgentAvailability(tenantId)
    const rowMap = new Map(rows.map(r => [r.agent_id, r]))
    const allAgents = listAgentNames()
    const items = allAgents.map(agentId => {
      const row = rowMap.get(agentId)
      return { agent_id: agentId, enabled: row ? row.enabled === 1 : false, updated_at: row?.updated_at ?? null }
    })
    json(res, { tenant_id: tenantId, items })
    return true
  }

  if (path === '/api/admin/agent-availability' && method === 'PUT') {
    if (!requireGlobalAdmin(ctx)) return true
    const body = JSON.parse((await readBody(req)).toString()) as Record<string, unknown>
    const tenantId = typeof body.tenant_id === 'string' ? body.tenant_id.trim() : ''
    const agentId = typeof body.agent_id === 'string' ? body.agent_id.trim() : ''
    const enabled = Boolean(body.enabled)

    if (!tenantId) { json(res, { error: 'required', field: 'tenant_id' }, 400); return true }
    if (!agentId) { json(res, { error: 'required', field: 'agent_id' }, 400); return true }

    const tenant = await getTenant(tenantId)
    if (!tenant || tenant.disabled_at !== null) {
      json(res, { error: 'not_found', field: 'tenant_id', hint: 'Tenant not found or disabled' }, 404); return true
    }
    const sanitizedAgentId = sanitizeAgentIdent(agentId)
    if (!isKnownAgent(sanitizedAgentId)) {
      json(res, { error: 'not_found', field: 'agent_id', hint: 'Unknown agent' }, 404); return true
    }

    // "Fleet-only agents" structural gate (see src/web/mcp-risk-policy.ts):
    // some MCP servers (GitHub/GitLab, Hetzner, filesystem, GA4...) have no
    // tenant_id concept at all, so no data-layer WHERE clause can scope them
    // -- enabling an agent that carries one for a B2B tenant is a genuine
    // cross-tenant exposure, not just a UI nicety to warn about. The 'default'
    // tenant is the fleet owner's own, not a B2B customer, so it is exempt;
    // disabling an agent is always safe and skips the check entirely. The
    // gate is enforced HERE (not only in the frontend confirm dialog) so a
    // direct API call can't bypass it -- the caller must resubmit with
    // confirm:true once they've seen the risky server list. Uses the
    // catalog's existing 'conflict' token (see api-error-catalog.ts) --
    // the presence of `risky_mcp_servers` in the body, not a bespoke token,
    // is what a caller should key off of to tell this apart from an
    // unrelated 409.
    const confirmed = body.confirm === true
    if (enabled && tenantId !== 'default') {
      const riskyServers = getHighRiskMcpServersForAgent(sanitizedAgentId)
      if (riskyServers.length && !confirmed) {
        json(res, {
          error: 'conflict',
          hint: `${sanitizedAgentId} nem-tenant-aware MCP szervereket tartalmaz (${riskyServers.join(', ')}) -- a tenant keresztlátást kapna rájuk ezeken keresztül. Küldd újra confirm:true-val, ha ez szándékos.`,
          agent_id: sanitizedAgentId,
          tenant_id: tenantId,
          risky_mcp_servers: riskyServers,
        }, 409)
        return true
      }
      if (riskyServers.length) {
        await auditAdmin(ctx, 'admin.agent_availability.risky_confirmed', `${tenantId}/${sanitizedAgentId}`, { risky_mcp_servers: riskyServers })
      }
    }

    const row = await setTenantAgentAvailability(tenantId, sanitizedAgentId, enabled)
    await auditAdmin(ctx, 'admin.agent_availability.set', `${tenantId}/${agentId}`, { enabled })
    // Tenant skills are generated under the single-tenant agents only: follow the matrix, for every tenant the agent serves.
    try { await regenTenantSkillFilesForAgentChange(sanitizedAgentId, tenantId) } catch (err) { logger.warn({ err, tenantId }, 'tenant skill files could not be reconciled after an availability change') }
    // The tenant's starter task follows the agent behind it; a failure here never fails the PUT.
    try { await reconcileStarterPack(ctx, tenantId) } catch (err) { logger.warn({ err, tenantId }, 'tenant starter task could not be reconciled after an availability change') }
    // A tenant created without an agent is owed its starter task: this is the moment an agent may have become available.
    try { await autoCreateStarterPack(ctx, tenantId) } catch (err) { logger.warn({ err, tenantId }, 'tenant starter task could not be created after an availability change') }
    json(res, { tenant_id: row.tenant_id, agent_id: row.agent_id, enabled: row.enabled === 1, updated_at: row.updated_at })
    return true
  }

  // ── Device keys ───────────────────────────────────────────────────────────
  // GET   /api/admin/device-keys                      list all keys (with tenant_id)
  // PATCH /api/admin/device-keys/:id  {tenant_id}    assign/clear tenant

  if (path === '/api/admin/device-keys' && method === 'GET') {
    const keys = await listDeviceKeys()
    json(res, { items: keys, total: keys.length })
    return true
  }

  const deviceKeyPatchMatch = path.match(/^\/api\/admin\/device-keys\/(\d+)$/)
  if (deviceKeyPatchMatch && method === 'PATCH') {
    const keyId = parseInt(deviceKeyPatchMatch[1], 10)
    const body = JSON.parse((await readBody(req)).toString()) as Record<string, unknown>

    if (!('tenant_id' in body)) {
      json(res, { error: 'required', field: 'tenant_id', hint: 'Pass tenant_id (string or null)' }, 400); return true
    }
    const newTenantId = body.tenant_id === null ? null : typeof body.tenant_id === 'string' ? body.tenant_id.trim() || null : null

    if (newTenantId !== null) {
      const tenant = await getTenant(newTenantId)
      if (!tenant || tenant.disabled_at !== null) {
        json(res, { error: 'not_found', field: 'tenant_id', hint: 'Tenant not found or disabled' }, 404); return true
      }
    }

    const ok = await assignDeviceKeyTenant(keyId, newTenantId)
    if (!ok) { json(res, { error: 'not_found', field: 'id', hint: 'Device key not found' }, 404); return true }
    await auditAdmin(ctx, 'admin.device_key.assign_tenant', keyId, { tenant_id: newTenantId })
    json(res, { ok: true, id: keyId, tenant_id: newTenantId })
    return true
  }

  return false
}
