// RBAC model: roles, permissions, and endpoint-to-permission mapping.
//
// This module is the single source of truth for access-control decisions.
// The authorization middleware resolves a role from the auth result
// and then calls hasPermission() to check if the request is allowed.
//
// Design constraints:
// - Fail-closed: unknown permission or role -> deny.
// - Admin role is the only cross-tenant role; all others are tenant-scoped.
// - The current store/.dashboard-token bearer maps to the 'admin' role via
//   the backward-compat fallback in auth-gate.ts (no code change needed there
//   until the api_tokens table is populated (token-management step).

// ── Roles ──────────────────────────────────────────────────────────────────

// The roles a dashboard user (a person) can hold. 'agent' here is the B2B tenant user, not a fleet agent.
export type UserRole = 'admin' | 'agent' | 'read_only' | 'viewer'

// 'fleet_agent' is the role of a fleet agent's own API token (api_tokens.agent_id names the agent). It
// is a machine principal, never a dashboard user's role: dashboard_users.role and the Users tab keep
// the four UserRoles, and the dashboard's permission matrix mirrors only those.
export const FLEET_AGENT_ROLE = 'fleet_agent' as const

export type Role = UserRole | typeof FLEET_AGENT_ROLE

// The dashboard-user roles (what the Users tab and its mirror files list). Not the fleet_agent role.
export const ALL_ROLES: readonly UserRole[] = ['admin', 'agent', 'read_only', 'viewer']

// ── Permissions ────────────────────────────────────────────────────────────

// Each permission maps to one or more HTTP operations on a resource group.
// Naming: <resource>:<action>  -- kebab-case resource, colon separator.
// The tuple is the single list of permissions; the type is derived from it, so a test (and the
// dashboard mirror's drift guard) can walk every permission at runtime instead of keeping a
// second hand-written list that falls behind.
export const ALL_PERMISSIONS = [
  'memories:read',
  'memories:write',
  'kanban:read',
  'kanban:write',
  'agents:read',
  'agents:write',
  'messages:write',
  'approvals:read',
  'approvals:write',
  'blackboard:read',
  'blackboard:write',
  'schedules:read',
  'schedules:write',
  'admin:all',
  'federation:read',
  'federation:write',
] as const

// Permissions that exist for the fleet's own plumbing: the endpoints agents and their hooks call on
// themselves. Only the admin role and the fleet_agent role hold them; no tenant user (agent,
// read_only, viewer) ever did, because every one of these endpoints was admin:all before. They are a
// separate tuple so the dashboard's Users-tab matrix (a view of the roles a person can hold) does not
// have to list machine permissions; fleet-agent-rbac.test.ts is the drift guard for this tuple.
export const FLEET_AGENT_PERMISSIONS = [
  'ledger:read',
  'ledger:write',
  'agent-state:read',
  'agent-state:write',
  'daily-log:read',
  'daily-log:write',
  'telemetry:write',
  'artifacts:read',
  'artifacts:write',
  'skills:read',
  'skills:write',
  'fleet-config:read',
  'approvals:consume',
  // /api/hooks/*: the facts and the one own-row write of the tenant gates of the hooks in PG mode (hooks-tenant.ts). The route takes the
  // agent from the token only; a tenant user never holds these.
  'hook-gate:read',
  'hook-gate:write',
  // POST /api/voice/tts. Narrower than the others: the route holds a fleet_agent to its own channel
  // and to the chats the owner adopted for it (channel-credentials.ts), so this permission alone is not "speak as anyone".
  'voice:speak',
] as const

export type Permission = typeof ALL_PERMISSIONS[number] | typeof FLEET_AGENT_PERMISSIONS[number]

// ── Permission sets per role ────────────────────────────────────────────────

// Only the admin role carries admin:all; all others are strictly scoped.
// read_only and viewer are intentionally narrow -- no write permissions. They see approvals
// (approvals:read) and never decide one: approvals:write is admin (and fleet_agent, for a request) only.
// viewer includes blackboard:read so B2B users can see the fleet health bar.
const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  admin: new Set<Permission>([
    'memories:read',
    'memories:write',
    'kanban:read',
    'kanban:write',
    'agents:read',
    'agents:write',
    'messages:write',
    'approvals:read',
    'approvals:write',
    'blackboard:read',
    'blackboard:write',
    'schedules:read',
    'schedules:write',
    'admin:all',
    'federation:read',
    'federation:write',
    ...FLEET_AGENT_PERMISSIONS,
  ]),
  // A fleet agent's own token. The grant follows the T0 matrix: what an agent needs to run itself.
  // "Own" scoping (the agent id comes from the token, a foreign one is a 403) is enforced per
  // endpoint in the routes (fleet-agent-identity.ts); this set only decides which endpoints are
  // reachable at all. Deliberately absent: admin:all (agent lifecycle, vault, tokens, rbac),
  // agents:write, federation:*. approvals:write reaches POST /api/approvals (a request); the route
  // itself refuses a fleet_agent the resolving PATCH.
  fleet_agent: new Set<Permission>([
    'memories:read',
    'memories:write',
    'kanban:read',
    'kanban:write',
    'agents:read',
    'messages:write',
    'approvals:read',
    'approvals:write',
    'blackboard:read',
    'blackboard:write',
    'schedules:read',
    'schedules:write',
    ...FLEET_AGENT_PERMISSIONS,
  ]),
  agent: new Set<Permission>([
    'memories:read',
    'memories:write',
    'kanban:read',
    'kanban:write',
    'agents:read',
    // agents:write is intentionally narrower than the other *:write
    // permissions here look -- it only unlocks the two ENDPOINT_PERMISSION_REGEX_TABLE
    // rows below (per-agent context-guard/auto-restart settings, #985 group 3),
    // and the route itself still enforces own-tenant-vs-cross-tenant (403) for
    // a non-admin caller. It does NOT cover /start, /stop, /restart, /remote --
    // those have no table entry at all and stay admin:all-only via the
    // resolveRequiredPermission fallback.
    'agents:write',
    'messages:write',
    'approvals:read',
    'blackboard:read',
    'blackboard:write',
    // schedules:write is granted to every tenant user (the 'agent' role), automatically: there is
    // no per-tenant switch. What makes that safe is the review gate (an edit of a live task by a
    // non-admin sends it back to pending_review, only a signed-in admin activates) and the route
    // guards in routes/schedules.ts (own non-default tenant only, no device key, draft cap).
    'schedules:read',
    'schedules:write',
    'federation:read',
    'federation:write',
  ]),
  read_only: new Set<Permission>([
    'memories:read',
    'kanban:read',
    'agents:read',
    'blackboard:read',
    'schedules:read',
    'approvals:read',
  ]),
  viewer: new Set<Permission>([
    'memories:read',
    'kanban:read',
    'agents:read',
    'blackboard:read',
    'schedules:read',
    'approvals:read',
  ]),
}

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false
}

// ── Endpoint-to-permission lookup ──────────────────────────────────────────
//
// Each entry maps a (method pattern, path pattern) pair to the Permission
// required to execute it. The middleware iterates entries in order and uses
// the first match. Patterns use simple prefix matching or exact matching.
//
// Conventions:
// - method: HTTP verb or '*' for any verb.
// - pathPattern: string prefix (must start with '/'); trailing '*' means prefix match.
// - If no entry matches, the middleware falls back to 'admin:all' (deny non-admin).

export interface EndpointPermissionEntry {
  method: '*' | 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  pathPattern: string
  /** Whether pathPattern is a prefix (true) or exact match (false). */
  prefix: boolean
  permission: Permission
}

export const ENDPOINT_PERMISSION_TABLE: readonly EndpointPermissionEntry[] = [
  // Admin namespace -- must be checked before generic /api/* entries.
  { method: '*', pathPattern: '/api/admin/', prefix: true, permission: 'admin:all' },
  { method: '*', pathPattern: '/api/v1/admin/', prefix: true, permission: 'admin:all' },
  // Boot-time reads of every dashboard session: brand/agent name and the UI language. Every role may
  // read; the route returns the full response to the admin and an allowlist to anyone else
  // (src/web/non-admin-views.ts). memories:read is the permission every role has and the overview
  // already uses for fleet-filtered data. Writes (PUT /api/main-agent, POST /api/settings) stay unmapped,
  // so admin:all.
  { method: 'GET', pathPattern: '/api/main-agent', prefix: false, permission: 'memories:read' },
  { method: 'GET', pathPattern: '/api/settings', prefix: false, permission: 'memories:read' },
  // RBAC observability (shadow-log). Listed explicitly even though the unmapped-path
  // fallback is also admin:all, so a later broad /api/* entry cannot widen it by accident.
  { method: '*', pathPattern: '/api/rbac/', prefix: true, permission: 'admin:all' },
  // The fleet live view: the whole fleet for a global admin, the own tenant for a tenant user's session. The table only
  // says that a role which reads agents may ask; the route itself is the gate (routes/fleet-live.ts), also against the
  // tokens and device keys that hold agents:read. A prefix, for the sub-paths of the view.
  { method: 'GET', pathPattern: '/api/fleet-live', prefix: true, permission: 'agents:read' },

  // Federation: every POST is admin-only EXCEPT the wire endpoint. The default for a POST under the
  // federation prefix is admin:all (fail closed), so a config route added later is admin-only until
  // someone names it here on purpose. The tenant 'agent' role holds federation:write, which is what
  // the prefix row used to grant to every POST: the master switch, the routing mode, adding a peer
  // (which mints an inbound token), apply (restarts the main agent's channels session), remove and the
  // manual poll round were all open to it. The one exception is the inbox, which a peer (role agent)
  // posts a message to; it is matched exactly and listed BEFORE the prefix rows (first match wins).
  // The per-peer routes with a variable segment (reveal and rotate an inbound token) sit in the regex
  // table. PUT /api/federation/peers, PATCH and DELETE /api/federation/peers/:id have no row: the
  // unmapped fallback is admin:all, and a cell pins it (federation-config-rbac.test.ts, which also
  // measures every POST route of routes/federation.ts against this table).
  { method: 'POST', pathPattern: '/api/federation/inbox', prefix: false, permission: 'federation:write' },
  { method: 'POST', pathPattern: '/api/v1/federation/inbox', prefix: false, permission: 'federation:write' },
  { method: 'GET', pathPattern: '/api/federation/', prefix: true, permission: 'federation:read' },
  { method: 'POST', pathPattern: '/api/federation/', prefix: true, permission: 'admin:all' },
  { method: 'GET', pathPattern: '/api/v1/federation/', prefix: true, permission: 'federation:read' },
  { method: 'POST', pathPattern: '/api/v1/federation/', prefix: true, permission: 'admin:all' },

  // Approvals -- tenant users can read and resolve their own tenant's requests (IDOR-guarded in route).
  { method: 'GET', pathPattern: '/api/approvals', prefix: true, permission: 'approvals:read' },
  { method: 'POST', pathPattern: '/api/approvals', prefix: true, permission: 'approvals:write' },
  { method: 'PATCH', pathPattern: '/api/approvals', prefix: true, permission: 'approvals:write' },
  { method: 'PUT', pathPattern: '/api/approvals', prefix: true, permission: 'approvals:write' },
  { method: 'GET', pathPattern: '/api/v1/approvals', prefix: true, permission: 'approvals:read' },
  { method: 'POST', pathPattern: '/api/v1/approvals', prefix: true, permission: 'approvals:write' },
  { method: 'PATCH', pathPattern: '/api/v1/approvals', prefix: true, permission: 'approvals:write' },
  { method: 'PUT', pathPattern: '/api/v1/approvals', prefix: true, permission: 'approvals:write' },

  // Blackboard.
  { method: 'GET', pathPattern: '/api/blackboard', prefix: true, permission: 'blackboard:read' },
  { method: 'POST', pathPattern: '/api/blackboard', prefix: true, permission: 'blackboard:write' },
  { method: 'GET', pathPattern: '/api/v1/blackboard', prefix: true, permission: 'blackboard:read' },
  { method: 'POST', pathPattern: '/api/v1/blackboard', prefix: true, permission: 'blackboard:write' },

  // Schedules. Paths reach this table already normalised (/api/v1 -> /api, see versioning.ts), so
  // there are no /api/v1 rows. Order matters inside the group: tick-status is admin-only and must
  // be matched before the GET prefix below, and activate (regex table, first match) before the POST
  // prefix, which would otherwise cover it. Create, toggle, run, expand-* are POSTs, a delete of a
  // task or of a pending retry is a DELETE: all schedules:write.
  { method: 'GET', pathPattern: '/api/schedules/tick-status', prefix: false, permission: 'admin:all' },
  // The plan-rotation monitor's state and live view (applied mode, measurements, rotation log): fleet
  // infrastructure, not tenant data. Listed explicitly even though the unmapped-path fallback is also
  // admin:all, so a later broad /api/* entry cannot widen it by accident. Every non-admin role is refused.
  { method: 'GET', pathPattern: '/api/claude-plans/state', prefix: false, permission: 'admin:all' },
  { method: 'GET', pathPattern: '/api/v1/claude-plans/state', prefix: false, permission: 'admin:all' },
  // The db context counter (src/web/routes/db-context.ts): named here although the /api/admin/ prefix already covers it.
  { method: 'GET', pathPattern: '/api/admin/db-context', prefix: false, permission: 'admin:all' },
  { method: 'GET', pathPattern: '/api/v1/admin/db-context', prefix: false, permission: 'admin:all' },
  // The rerank fallback counter (src/web/routes/rerank-stats.ts), named for the same reason.
  { method: 'GET', pathPattern: '/api/admin/rerank-stats', prefix: false, permission: 'admin:all' },
  { method: 'GET', pathPattern: '/api/v1/admin/rerank-stats', prefix: false, permission: 'admin:all' },
  // The OTLP exporter status (src/web/routes/otel-export-status.ts), named for the same reason.
  { method: 'GET', pathPattern: '/api/admin/otel-export-status', prefix: false, permission: 'admin:all' },
  { method: 'GET', pathPattern: '/api/v1/admin/otel-export-status', prefix: false, permission: 'admin:all' },
  // The database backend and the schema state (src/web/routes/pg-runtime-status.ts), named for the same reason.
  { method: 'GET', pathPattern: '/api/admin/pg-runtime-status', prefix: false, permission: 'admin:all' },
  { method: 'GET', pathPattern: '/api/v1/admin/pg-runtime-status', prefix: false, permission: 'admin:all' },
  // The sender routing audit counter (src/web/routes/sender-route-audit.ts), named for the same reason.
  { method: 'GET', pathPattern: '/api/admin/sender-route-audit', prefix: false, permission: 'admin:all' },
  { method: 'GET', pathPattern: '/api/v1/admin/sender-route-audit', prefix: false, permission: 'admin:all' },
  { method: 'GET', pathPattern: '/api/schedules', prefix: true, permission: 'schedules:read' },
  { method: 'POST', pathPattern: '/api/schedules', prefix: true, permission: 'schedules:write' },
  { method: 'PUT', pathPattern: '/api/schedules', prefix: true, permission: 'schedules:write' },
  { method: 'DELETE', pathPattern: '/api/schedules', prefix: true, permission: 'schedules:write' },

  // Fleet-agent plumbing: the endpoints an agent and its hooks call on themselves. Every one was
  // admin:all (unmapped) before, and the permissions are held by admin and fleet_agent only, so no
  // tenant user gains anything. Paths arrive normalised (/api/v1 -> /api). Read-side listings that
  // reveal other agents' work (GET /api/hook-audit, /api/traces, /api/tool-log, /api/skill-usage*)
  // stay unmapped on purpose: admin only. The ledger, state and taskstate routes check that the agent
  // id in the path or body is the caller's own (fleet-agent-identity.ts).
  { method: 'GET', pathPattern: '/api/conversation-ledger', prefix: true, permission: 'ledger:read' },
  { method: 'POST', pathPattern: '/api/conversation-ledger', prefix: true, permission: 'ledger:write' },
  { method: 'GET', pathPattern: '/api/agent-state', prefix: true, permission: 'agent-state:read' },
  { method: 'PUT', pathPattern: '/api/agent-state', prefix: true, permission: 'agent-state:write' },
  { method: 'GET', pathPattern: '/api/agent-taskstate', prefix: true, permission: 'agent-state:read' },
  { method: 'POST', pathPattern: '/api/agent-taskstate', prefix: true, permission: 'agent-state:write' },
  { method: 'DELETE', pathPattern: '/api/agent-taskstate', prefix: true, permission: 'agent-state:write' },
  { method: 'GET', pathPattern: '/api/agent-inflight-turn', prefix: true, permission: 'agent-state:read' },
  { method: 'POST', pathPattern: '/api/agent-inflight-turn', prefix: true, permission: 'agent-state:write' },
  { method: 'GET', pathPattern: '/api/daily-log', prefix: true, permission: 'daily-log:read' },
  { method: 'POST', pathPattern: '/api/daily-log', prefix: false, permission: 'daily-log:write' },
  { method: 'POST', pathPattern: '/api/hook-audit', prefix: false, permission: 'telemetry:write' },
  { method: 'POST', pathPattern: '/api/hooks/tenant-facts', prefix: false, permission: 'hook-gate:read' },
  { method: 'POST', pathPattern: '/api/hooks/skill-gate', prefix: false, permission: 'hook-gate:read' },
  { method: 'POST', pathPattern: '/api/hooks/watchdog-facts', prefix: false, permission: 'hook-gate:read' },
  { method: 'POST', pathPattern: '/api/hooks/watchdog-record', prefix: false, permission: 'hook-gate:write' },
  { method: 'PUT', pathPattern: '/api/hooks/tenant-context', prefix: false, permission: 'hook-gate:write' },
  { method: 'POST', pathPattern: '/api/hooks/gate-audit', prefix: false, permission: 'hook-gate:write' },
  { method: 'POST', pathPattern: '/api/spans', prefix: false, permission: 'telemetry:write' },
  { method: 'POST', pathPattern: '/api/skill-usage', prefix: false, permission: 'telemetry:write' },
  { method: 'POST', pathPattern: '/api/tool-log', prefix: false, permission: 'telemetry:write' },
  { method: 'POST', pathPattern: '/api/tool-log/start', prefix: false, permission: 'telemetry:write' },
  { method: 'GET', pathPattern: '/api/artifacts', prefix: true, permission: 'artifacts:read' },
  { method: 'POST', pathPattern: '/api/artifacts', prefix: false, permission: 'artifacts:write' },
  { method: 'GET', pathPattern: '/api/skills/sql', prefix: true, permission: 'skills:read' },
  { method: 'POST', pathPattern: '/api/skills/sql', prefix: true, permission: 'skills:write' },
  { method: 'PUT', pathPattern: '/api/skills/sql', prefix: true, permission: 'skills:write' },
  { method: 'DELETE', pathPattern: '/api/skills/sql', prefix: true, permission: 'skills:write' },
  // The hook write-back of an edited skill file: the route holds a fleet_agent token to its own agent's skills.
  { method: 'POST', pathPattern: '/api/skill-sync', prefix: false, permission: 'skills:write' },
  { method: 'GET', pathPattern: '/api/egress-allowlist', prefix: false, permission: 'fleet-config:read' },
  { method: 'GET', pathPattern: '/api/autonomy', prefix: false, permission: 'fleet-config:read' },
  { method: 'GET', pathPattern: '/api/voice/directive', prefix: false, permission: 'fleet-config:read' },
  { method: 'POST', pathPattern: '/api/voice/tts', prefix: false, permission: 'voice:speak' },

  // Messages.
  { method: 'POST', pathPattern: '/api/messages', prefix: true, permission: 'messages:write' },
  { method: 'POST', pathPattern: '/api/v1/messages', prefix: true, permission: 'messages:write' },
  // PUT /api/messages/:id is the executor writing a delegated message's outcome (done / failed /
  // refused). Without a row it fell through to admin:all, so an agent's own token could not close
  // the messages addressed to it. The route holds the tenant check and, for a fleet_agent token,
  // the recipient check (only the agent a message is addressed to closes it).
  { method: 'PUT', pathPattern: '/api/messages', prefix: true, permission: 'messages:write' },
  { method: 'PUT', pathPattern: '/api/v1/messages', prefix: true, permission: 'messages:write' },

  // Agents -- read-only for broad roles.
  { method: 'GET', pathPattern: '/api/agents', prefix: true, permission: 'agents:read' },
  { method: 'GET', pathPattern: '/api/v1/agents', prefix: true, permission: 'agents:read' },
  // The org chart behind the Agents page's tree view. The route filters to the
  // caller's tenant (agent-tenant-scope.ts) exactly as GET /api/agents does, so it
  // is readable by every role that can read the agent list. prefix:false: the PUT
  // that rewires reporting lines lives under /api/agents/:name/team, not here.
  { method: 'GET', pathPattern: '/api/team/graph', prefix: false, permission: 'agents:read' },
  { method: 'GET', pathPattern: '/api/v1/team/graph', prefix: false, permission: 'agents:read' },

  // Kanban.
  { method: 'GET', pathPattern: '/api/kanban', prefix: true, permission: 'kanban:read' },
  { method: 'POST', pathPattern: '/api/kanban', prefix: true, permission: 'kanban:write' },
  // PUT updates a card (PUT /api/kanban/:id) or a label (PUT /api/kanban/labels/:id). It had no row,
  // so it resolved to admin:all and every non-admin caller got a 403 on a plain card edit: a
  // fleet_agent token, and a tenant user (role agent) of the dashboard. The routes scope both to the
  // caller's tenant (a foreign card or label answers 404).
  { method: 'PUT', pathPattern: '/api/kanban', prefix: true, permission: 'kanban:write' },
  { method: 'PATCH', pathPattern: '/api/kanban', prefix: true, permission: 'kanban:write' },
  { method: 'DELETE', pathPattern: '/api/kanban', prefix: true, permission: 'kanban:write' },
  { method: 'GET', pathPattern: '/api/v1/kanban', prefix: true, permission: 'kanban:read' },
  { method: 'POST', pathPattern: '/api/v1/kanban', prefix: true, permission: 'kanban:write' },
  { method: 'PUT', pathPattern: '/api/v1/kanban', prefix: true, permission: 'kanban:write' },
  { method: 'PATCH', pathPattern: '/api/v1/kanban', prefix: true, permission: 'kanban:write' },
  { method: 'DELETE', pathPattern: '/api/v1/kanban', prefix: true, permission: 'kanban:write' },

  // Memories.
  { method: 'GET', pathPattern: '/api/memories', prefix: true, permission: 'memories:read' },
  { method: 'POST', pathPattern: '/api/memories', prefix: true, permission: 'memories:write' },
  // PUT /api/memories/:id edits a memory; the route scopes it to the caller's tenant (404 otherwise).
  { method: 'PUT', pathPattern: '/api/memories', prefix: true, permission: 'memories:write' },
  { method: 'DELETE', pathPattern: '/api/memories', prefix: true, permission: 'memories:write' },
  { method: 'GET', pathPattern: '/api/v1/memories', prefix: true, permission: 'memories:read' },
  { method: 'POST', pathPattern: '/api/v1/memories', prefix: true, permission: 'memories:write' },
  { method: 'PUT', pathPattern: '/api/v1/memories', prefix: true, permission: 'memories:write' },
  { method: 'DELETE', pathPattern: '/api/v1/memories', prefix: true, permission: 'memories:write' },

  // Recall, overview and me -- non-admin readable (memories:read is the narrowest fitting permission).
  // /api/overview response is further filtered in the route handler: fleet-level fields are omitted
  // for non-admin callers -- a tenant user must not learn the fleet's internal structure.
  { method: 'GET', pathPattern: '/api/recall',      prefix: true,  permission: 'memories:read' },
  { method: 'GET', pathPattern: '/api/v1/recall',   prefix: true,  permission: 'memories:read' },
  { method: 'GET', pathPattern: '/api/overview',    prefix: false, permission: 'memories:read' },
  { method: 'GET', pathPattern: '/api/v1/overview', prefix: false, permission: 'memories:read' },
  // prefix:false because /api/me has no sub-paths yet; avoids matching /api/messages.
  // Add explicit rows when 625 introduces sub-paths.
  { method: 'GET', pathPattern: '/api/me',          prefix: false, permission: 'memories:read' },
  { method: 'GET', pathPattern: '/api/v1/me',       prefix: false, permission: 'memories:read' },
  // Profile self-edit (PATCH) -- handler (me.ts) requires session auth itself;
  // memories:read is the narrowest non-admin permission, matching the GET rows above.
  { method: 'PATCH', pathPattern: '/api/me',              prefix: false, permission: 'memories:read' },
  { method: 'PATCH', pathPattern: '/api/v1/me',           prefix: false, permission: 'memories:read' },
  // Auth self-service (session-callers only; auth.ts handlers enforce session kind themselves,
  // this table only gates the shadow/enforce RBAC layer).
  { method: 'POST',  pathPattern: '/api/auth/password',   prefix: false, permission: 'memories:read' },
  { method: 'POST',  pathPattern: '/api/auth/logout-all', prefix: false, permission: 'memories:read' },
  { method: 'GET',   pathPattern: '/api/auth/sessions',   prefix: false, permission: 'memories:read' },

  // User-guide docs viewer (read-only markdown) -- B2B tenant users read the
  // guide from the dashboard without repo access; memories:read is the
  // narrowest non-admin permission, same tier as the reads above.
  { method: 'GET',   pathPattern: '/api/docs',            prefix: true,  permission: 'memories:read' },
  { method: 'GET',   pathPattern: '/api/v1/docs',         prefix: true,  permission: 'memories:read' },

  // Workspace docs -- fleet-agent produced working documents.
  { method: 'GET',    pathPattern: '/api/workspace',    prefix: true,  permission: 'memories:read' },
  { method: 'POST',   pathPattern: '/api/workspace',    prefix: false, permission: 'memories:write' },
  { method: 'PATCH',  pathPattern: '/api/workspace',    prefix: true,  permission: 'memories:write' },
  { method: 'DELETE', pathPattern: '/api/workspace',    prefix: true,  permission: 'memories:write' },
  { method: 'GET',    pathPattern: '/api/v1/workspace', prefix: true,  permission: 'memories:read' },
  { method: 'POST',   pathPattern: '/api/v1/workspace', prefix: false, permission: 'memories:write' },
  { method: 'PATCH',  pathPattern: '/api/v1/workspace', prefix: true,  permission: 'memories:write' },
  { method: 'DELETE', pathPattern: '/api/v1/workspace', prefix: true,  permission: 'memories:write' },
]

// ── Regex-matched entries (variable path segment) ───────────────────────────
//
// ENDPOINT_PERMISSION_TABLE above only supports prefix/exact matching, which
// can't isolate a path with a variable segment in the MIDDLE (e.g. an agent
// name) from its siblings -- a prefix of '/api/agents/' would also loosen
// /start, /stop, /restart, /remote, which must stay admin:all-only. This
// table is checked first, before the prefix table, for the few endpoints
// that need it.
interface RegexPermissionEntry {
  method: '*' | 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  regex: RegExp
  permission: Permission
}

const ENDPOINT_PERMISSION_REGEX_TABLE: readonly RegexPermissionEntry[] = [
  // A peer's inbound token: GET reveals the secret that admits that remote system into this
  // server's inbox, POST rotates it. Both sit under the federation prefix rows (GET federation:read,
  // POST federation:write), which the tenant 'agent' role holds, so this row, checked first, makes
  // them admin-only for any method. The table's exact rows cannot name a variable peer id.
  { method: '*', regex: /^\/api\/(v1\/)?federation\/peers\/[^/]+\/(inbound-token|rotate-inbound-token)$/, permission: 'admin:all' },
  // Agent bundles (a whole agent's CLAUDE.md/SOUL.md/MCP config and, with
  // ?secrets=1, its vault secrets). They sit under the GET /api/agents prefix row
  // below, which would make them agents:read for every role; this row, checked
  // first, keeps them admin-only (the routes also refuse a non-admin themselves).
  { method: 'GET', regex: /^\/api\/(v1\/)?agents\/(export-all|[^/]+\/export)$/, permission: 'admin:all' },
  // Per-agent context-guard / auto-restart settings (agent_settings,
  // migration 0058, #985 group 3/8). Unlike egress_allowlist (group 1,
  // admin-only writes -- a hook OUTSIDE this process unions every tenant's
  // rows into one fleet-wide policy), these settings are read and enforced
  // entirely inside this backend process, per agent_id, with no external
  // unioning consumer -- so a tenant-scoped write here does not expand any
  // OTHER tenant's effective policy. This entry only lets a non-admin
  // 'agent' role reach the route; agents-process.ts itself still enforces
  // own-tenant-vs-cross-tenant (403) for both GET and PUT.
  { method: 'PUT', regex: /^\/api\/agents\/[^/]+\/(context-guard|auto-restart)$/, permission: 'agents:write' },
  // Using up an approved email_send request (by id, or by the hash of the mail): the agent that asked,
  // from its own token. Listed ahead of the POST /api/approvals prefix rows, which are approvals:write
  // and which read_only and viewer hold; approvals:consume is held by admin and fleet_agent only. The
  // route needs an identified agent token on top (a shared token or a session is a 403).
  { method: 'POST', regex: /^\/api\/(v1\/)?approvals\/(claim|[^/]+\/consume)$/, permission: 'approvals:consume' },
  // Activating a draft / held schedule is the approval step itself: admin only, even though the
  // POST prefix row for /api/schedules is schedules:write. (The route additionally requires a
  // signed-in admin, not just the admin role, because the shared token also carries it.)
  { method: 'POST', regex: /^\/api\/schedules\/[^/]+\/activate$/, permission: 'admin:all' },
  // Taking over a task whose author may no longer run it (adopt) is an admin decision as well: it moves the
  // run-time authorisation of the task to the caller. The route also requires a signed-in admin.
  { method: 'POST', regex: /^\/api\/schedules\/[^/]+\/adopt$/, permission: 'admin:all' },
  // The file-based skill routes (/api/skills/<name>...) are the admin's. The skills/sql rows further down are PREFIX
  // rows, so a skill name that starts with 'sql', or 'sql%2F..%2F<name>', fell under them and an agent token reached
  // those routes, which write another agent's skill. Only the segment 'sql' itself goes on to those rows.
  { method: '*', regex: /^\/api\/skills\/(?!sql(\/|$))/, permission: 'admin:all' },
  // The same for a skill named exactly 'sql': these two paths are file-based routes, not SQL skill routes.
  { method: 'PUT', regex: /^\/api\/skills\/sql$/, permission: 'admin:all' },
  { method: 'POST', regex: /^\/api\/skills\/sql\/assign$/, permission: 'admin:all' },
  // Which tenants may see a skill is the admin's decision: the access sub-resource stays admin-only
  // even though the skill itself (the skills:read/write rows above) is reachable by a fleet agent.
  { method: '*', regex: /^\/api\/skills\/sql\/[^/]+\/access(\/|$)/, permission: 'admin:all' },
  // The write trail of a skill (who changed it and when) is admin-only too, under the same skills/sql prefix row. The
  // route checks the role itself as well, before it looks the id up, so a refusal says nothing about the id.
  { method: '*', regex: /^\/api\/skills\/sql\/[^/]+\/revisions(\/|$)/, permission: 'admin:all' },
  // The pending-decision queue (GET revisions/pending, GET revisions/:id, POST revisions/:id/decide) is a sibling
  // path shape under the same skills/sql prefix, admin-only for the same reason: without this row it would fall
  // under the skills:read/write prefix rows below, which a fleet agent and a tenant role hold. Double protection,
  // same as every other admin-only skills/sql sub-resource here -- the route checks isAdmin + session itself too.
  { method: '*', regex: /^\/api\/skills\/sql\/revisions(\/|$)/, permission: 'admin:all' },
  // Withdrawing a live skill (live -> disabled) is admin-only, listed here on purpose: without its own row the route would
  // fall under the skills/sql prefix row (skills:write), which a fleet agent and a tenant role hold. The route checks the
  // admin role itself as well.
  { method: '*', regex: /^\/api\/skills\/sql\/[^/]+\/revoke(\/|$)/, permission: 'admin:all' },
]

/**
 * Resolve the required Permission for a given HTTP method + path.
 * Returns null if no entry matches (caller should treat as admin:all required).
 */
export function resolveRequiredPermission(
  method: string,
  path: string,
): Permission | null {
  for (const entry of ENDPOINT_PERMISSION_REGEX_TABLE) {
    if (entry.method !== '*' && entry.method !== method) continue
    if (entry.regex.test(path)) return entry.permission
  }
  for (const entry of ENDPOINT_PERMISSION_TABLE) {
    if (entry.method !== '*' && entry.method !== method) continue
    const matches = entry.prefix
      ? path.startsWith(entry.pathPattern)
      : path === entry.pathPattern
    if (matches) return entry.permission
  }
  return null
}
