# 15 - Users `[ADMIN]`

> This section is visible to administrators only.

The Users view is the access management hub: manage tenants, dashboard accounts, device keys, API tokens, partner senders, and skill access. The full view is only available to global admins (admin role with no tenant scope).

---

## Tabs

The page is divided into six tabs:

- **Tenants** -- manage B2B data islands
- **Users** -- dashboard login accounts, roles, permission matrices
- **Device keys** -- paired mobile devices and Bridge connections
- **Tokens** -- create, rotate, and revoke API tokens
- **Partner senders** -- allowlist management for federated agents
- **Skill access** -- which skills are available to which agents

---

## Roles and permissions

The system defines four access levels. A fleet agent's own token has a fifth role, described last.

**Admin** -- full access to all tenant data and the admin interface, for a global account only (no tenant, or the `default` tenant). With any other tenant every gated route answers `403`, reads included. Running agents use a bearer token with admin privileges. An `admin` token takes the `default` tenant only: creating or rotating one for another tenant answers `400 invalid_value` (`field: tenant_id`); revoking still works.

**Agent** -- full read and write access to one tenant's data (memories, kanban, messages, blackboard, scheduled tasks). No access to other tenants' data or the admin interface. Default role for B2B partners.

**Read-only** -- read only: list memories, kanban, agents, blackboard, scheduled tasks, and approvals. No create or delete.

**Viewer** -- dashboard view: read memories, kanban, agents, blackboard, scheduled tasks, and approvals. Default role for new users.

**Fleet agent** -- the role of a fleet agent's own API token: one per agent, with `agent_id` naming the agent. It is issued with `npm run agent-tokens` (see [Agent API tokens and the API wrapper](26-fleet.md#agent-api-tokens-and-the-api-wrapper)). Memories, kanban and blackboard: read and write. Scheduled tasks: effectively read only, because the token always sits on the `default` tenant, where a write answers `403`; schedule changes go through the main agent. Agents: read only. Approvals: it can file a request, never decide one. Messages: send only (`POST` and `PUT /api/messages`); `GET /api/messages` answers `403`. The machine endpoints an agent needs to run itself (ledger, agent state, daily log, artifacts, skills, voice replies in its own channel) are open to it, scoped to the agent itself. It reads the non-admin view of `GET /api/settings` and `GET /api/v1/main-agent` (`200`). No admin endpoint (agent lifecycle, vault, tokens, RBAC). It is not a tenant-user role: the token carries no tenant of its own.

### Permission summary

| Feature | admin | agent | read_only | viewer |
|---------|:-----:|:-----:|:---------:|:------:|
| Read memories | X | X | X | X |
| Write/delete memories | X | X | | |
| Read kanban | X | X | X | X |
| Write/delete kanban | X | X | | |
| List agents | X | X | X | X |
| Send messages to agents | X | X | | |
| Read approvals | X | X | X | X |
| Write approvals | X | | | |
| Read blackboard | X | X | X | X |
| Write blackboard | X | X | | |
| Read scheduled tasks | X | X | X | X |
| Create/edit/pause/run/delete scheduled tasks | X | X | | |
| Activate scheduled tasks (approval) | X | | | |
| Agent settings (context guard, auto-restart) | X | X | | |
| Read federation | X | X | | |
| Write federation | X | X | | |
| Admin interface | X | | | |

The "Role-permission matrix" view on the Users tab mirrors live source data -- this table follows the code, not the other way around.

---

## Token management

### The base bearer token

The `store/.dashboard-token` file generated at install time holds an admin-role, globally-scoped token. Until the per-agent tokens are enforced it keeps working for every agent; each agent now calls the API with its own token (`agents/<id>/.agent-token`) and falls back to this one only when its own file is missing (see [26 - Fleet, tenant management, and scheduling](26-fleet.md)).

### Opening the dashboard in a new browser

The dashboard link no longer contains the shared token. It contains a one-time enrollment code: `http://localhost:3420/?enroll=<code>`. The server prints one when it starts, and `npm run dashboard-url` prints a fresh one at any time (`--base https://your-host` for a tunnel or LAN address). Open it once: the browser exchanges the code for a token of its own, saves it, and removes the code from the address bar.

- A code works **once** and expires after **10 minutes**; a restart of the server invalidates the unused ones. Ask for a new one if the link says it expired.
- Every browser gets its own admin token, named `browser <date> <tag>`. You see it in the **Tokens** tab and can revoke it there without logging out any other browser.
- The mobile-login QR (sidebar) works the same way: it carries a fresh one-time code, so the phone gets its own token.
- A browser that already holds a token keeps working, and an old `?token=` link still opens. If you rotate the shared token (delete the token file and restart), the old one stops working.

### API tokens (Tokens tab)

The **Tokens** tab lets you create additional tokens. Each token has:

- **name** -- human-readable identifier
- **role** -- admin / agent / read_only / viewer / fleet_agent
- **tenant scope** -- which tenant's data it can access (empty for global admin)
- **expiry** -- optional; if not set, the token does not expire
- **revocation state** -- a revoked token is immediately invalid; data is not deleted

**Create a token:** click **+ Token**, fill in the fields. The raw token value is shown only once -- save it somewhere secure.

**Rotate a token:** use the button at the end of the row to generate a new token. The old one is immediately invalidated.

**Revoke a token:** revocation is immediate. Requests with a revoked token receive a 401 error.

### Token routes and rules

API tokens are managed at `/api/v1/admin/tokens` (the legacy `/api/admin/tokens` is the same route). All four routes need `admin:all`. The raw token value is returned once, by the create and the rotate call; the list never carries it.

| Route | What it does |
|-------|--------------|
| `GET /api/v1/admin/tokens` | List the tokens (`id`, `name`, `role`, `tenant_id`, `agent_id`, `created_at`, `expires_at`, `revoked_at`, `last_used_at`, `rotated_from`; no hash, no token) |
| `POST /api/v1/admin/tokens` | Create a token. Body: `name` (required), `role` (required: `admin`, `agent`, `read_only`, `viewer` or `fleet_agent`), `tenant_id` (default `default`), `expires_in_days` (a number of days from now; left out, the token does not expire), `agent_id` (required for `fleet_agent`, an optional label on an `admin` token, refused for the other roles; must name a known agent). A `fleet_agent` token is always stored in the `default` tenant, whatever `tenant_id` says. Answers 201 with `token` and the row |
| `POST /api/v1/admin/tokens/<id>/rotate` | New token value, the old one is revoked in the same step. Body (optional): `expires_in_days`; left out, the new token keeps the old expiry. `409 conflict` when the token is already revoked |
| `DELETE /api/v1/admin/tokens/<id>/revoke` | Revoke without a replacement. `409 conflict` when it is already revoked. There is no `PATCH` on a token |

`<id>` is the numeric `id` from the list. The examples are in [26 - Fleet, tenant management, and scheduling](26-fleet.md#token-management).

A fleet agent's own token is normally issued with `npm run agent-tokens -- issue` (see [26 - Fleet, tenant management, and scheduling](26-fleet.md#agent-api-tokens-and-the-api-wrapper)), not by hand. While `APPROVAL_HUMAN_ONLY_ENFORCE` is on, create and rotate refuse a caller that is an agent (a `fleet_agent` token, any token that carries an `agent_id`, a device key or a federation peer) with `403 human_session_required`, unless a person is signed in to the dashboard; revoke is not limited that way. The same guard sits on the other credential-issuing routes: `POST /api/admin/browser-enroll-codes`, `POST /api/auth/device-keys` and the Bridge pairing. The operator token (role `admin`, no agent) is not an agent.

---

## Tenant management

A tenant is an isolated data island. All data (memories, kanban, messages, imported content) belongs to a specific tenant. That data is not visible or modifiable with another tenant's token. The system supports multi-user operation. Agents follow the same rule for a non-admin: it sees only the agents enabled for its own tenant (see below).

**Add a tenant:** use the **+ Tenant** button on the Tenants tab. The identifier (slug) cannot be changed after saving.

**Disable a tenant:** `PATCH /api/v1/admin/tenants/<id>` with `{"disabled": true}` (global admin only; the `default` tenant cannot be disabled). The tenant's API tokens, fleet agent tokens, browser sessions, logins and device keys are refused (401) from the next request, and its open live views close. Nothing is revoked, so the same credentials work again once the tenant is re-enabled; to end a token for good, revoke it (see [Token routes and rules](#token-routes-and-rules)). An agent or bot that is already running is not stopped, and a process that uses the shared dashboard token keeps its access. The tenant's scheduled tasks stop running and its agents drop the tenant context; the data is retained. `{"disabled": false}` enables it again.

### Tenant isolation and the RBAC mode

The RBAC gate **runs in enforce mode** (`RBAC_MODE=enforce`, which is also the default when the setting is absent): what the caller's role does not allow is refused (403), and queries are filtered by the caller's tenant scope. The earlier shadow mode only logged and let every request through; it is now just a fallback state that you have to choose by name (see below).

**What a non-admin caller sees:**
- The agent list and the org chart are narrowed to the agents enabled for the caller's own tenant. There is no main-agent node, no other tenant's id or name, and no link that points at a hidden agent.
- The blackboard narrows to the caller's own tenant; the whole-fleet picture is the admin's.
- The brand and the language are readable by every signed-in role (`GET /api/v1/main-agent`, `GET /api/settings`), but a non-admin receives only an allowlist: the name, the brand name, the agent id, the role, the channel provider and the kanban display settings, and from the settings only the value of `DASHBOARD_LANG`. Instruction files, MCP configuration, the owner's name, the model and the session are not shown. Writing (`PUT /api/v1/main-agent`, `POST /api/settings`) stays admin-only.
- The agent export (`/api/agents/export-all`, `/api/agents/<name>/export`) is admin-only.
- The dashboard hides the pages a role cannot use: Messages, Skills, Ideas, Artifacts, Token monitor, Updates, Settings, Backups, MCP connectors and Import (all `admin:all`) are not shown to a non-admin, and Federation (`federation:read`) is not shown to `read_only` and `viewer`. A typed hash or a bookmark to such a page lands on the overview. This is a UI layer only: the server's 403 stays the last word.

**Observation: the shadow log.** The gate writes every decision to the `rbac_shadow_log` table, in both modes:

| Decision | Meaning |
|----------|---------|
| `would-deny` | shadow mode let it through, enforce mode would refuse it |
| `denied` | enforce mode refused it |
| `permitted` | a non-admin request that passed (admin traffic is not recorded, it carries no signal) |

Rows older than 30 days are pruned, and a tenant delete purges the tenant's rows. To read it: `GET /api/v1/rbac/shadow-log` (admin only) with the filters `decision`, `tenant`, `principal`, `role`, `permission`, `route`, `from`, `to`, `since_hours`, `limit` and `offset`, or with `summary=1` for the counts per decision and the most frequent refusal shapes.

The `rbac-shadow-monitor` scheduled command task (daily at 07:30, no LLM) summarises the last 24 hours and alerts when there is any `would-deny` or `denied` row, or when the summary cannot be read. In enforce mode a `denied` row can also be the gate working as intended (for example a `viewer` trying to write), so the alert is a call to review: was it a legitimate refusal or a false positive. An empty window means no non-admin traffic arrived, not that everything is fine.

**Rollback.** The default is enforce, and shadow mode is only used when you ask for it by name; any other value, a typo or an empty one included, is enforce. The mode is a setting (`RBAC_MODE`) on the Settings page and takes effect within a few seconds, without a restart. Switching to shadow needs a person logged in to the dashboard as a global admin (a token, the main agent's included, is refused), only works while the human-only approvals switch (`APPROVAL_HUMAN_ONLY_ENFORCE`) is on, and asks for a confirmation; switching back to enforce is open to any admin. If enforce causes a wrong refusal, switch the setting to shadow, and back as soon as you are done. `RBAC_MODE=enforce` in the server environment (`.env`) always wins over a shadow set on the page (an emergency brake, restart needed). The route rules that do not depend on the mode (schedules, starter pack, the agent export's admin check) stay in force in shadow mode as well.

**Accepted risks:**
- The fleet bearer token (`store/.dashboard-token`) has the admin role, so an agent that falls back to it is not tenant-limited. The tenant boundary applies to tenant users' own tokens and logins.
- The main agent is deliberately outside the tenant skill gate: a fail-closed hook could stop the fleet's coordination.
- The system does not run an MCP server of its own, so there is no tenant filter at the MCP layer. The catalog servers are external and do not know the tenant id.

### Deleting a tenant

Deleting a tenant (`DELETE /api/v1/admin/tenants/<tenant_id>`, admin only; the `default` tenant cannot be deleted) is permanent and cannot be undone. The delete removes the tenant's data in one transaction: memories, kanban, messages, working documents, skills, scheduled tasks, secrets (vault), imported knowledge, and the following, which earlier versions used to leave behind: cost budgets, egress allowlist entries, ideas, vault bindings, import sources with their audit log, the raw token usage rows (content previews and task titles included) and the blackboard history.

- **Agent-level settings follow the agent, not the tenant.** An agent's settings, state and blackboard row are tagged with the tenant that wrote them, but they are not owned by it. If the agent was enabled for the deleted tenant and no other, those rows are deleted. If it also serves another tenant (a shared agent), its settings stay, re-tagged to `default`.
- **An agent taken off a tenant does not move to `default`.** A fleet agent that is switched off for all of its tenants cannot sign in with its token (401) until it is switched on again or enabled for `default`; a fleet agent that was lent to a tenant and then removed needs that `default` row, given by hand.
- **The tokens of the agents left without a tenant are revoked.** An agent (the tenant's main agent included) that no other tenant holds can no longer sign in with its own token (401) after the delete: without this it would go on working in the `default` tenant. A shared agent, an agent that never had a tenant and the fleet's main agent keep their tokens. `agent-tokens check` and `doctor.sh` report such a token as revoked. `npm run agent-tokens -- issue <agent>` creates a new one, with which the agent works in the `default` tenant (or in the one you assigned it to since), so run it only if that is what you want; without an agent name the command issues for every agent, the revoked ones included.
- **What stays.** API tokens, as revoked tombstones kept for the audit trail; the daily and monthly token rollups (numbers only, no tenant identifier).
- **The response** lists the rows removed per table in `purged` (`<table>_retagged` for re-tagged rows) and, in `exclusive_agents`, the agents left without a tenant. The delete does not touch an agent's process, bot or directory: stopping or removing them is a separate step. The `admin.tenant.delete` audit entry carries the same fields.

### Scheduled tasks and tenants

Scheduled tasks are owned by a tenant (details in [06 - Tasks](06-tasks.md)):

- Every task belongs to exactly one tenant (`schedules.tenant_id`, never empty). The system's own tasks (backup, maintenance, monitors) and a task a signed-in admin creates without naming a tenant belong to `default`. An agent that cannot be tied to a tenant is refused (`400 tenant_required`).
- A tenant user only gets the tasks, the agents to choose from and the pending retries of its own tenant. The agents come from `GET /api/v1/schedules/agents`, which lists only the agents that serve the tenant. Another tenant's task answers `404 not_found`, the same as a missing name.
- Access is governed by two permissions: `schedules:read` (list the tasks, their runs and the pending retries) and `schedules:write` (create, edit, pause or resume, run and delete). The `admin`, `agent` and `fleet_agent` roles hold both (a fleet agent's token sits on the `default` tenant, where its writes are refused by the route rules below), so every tenant user can manage the tasks of their own tenant in the dashboard: the **New task** button, the edit dialog and the Run now, Pause and Delete actions are theirs. `read_only` and `viewer` only have `schedules:read`: they see the tasks, the **New task** button is hidden and the row actions are disabled. There is no per-tenant switch; the role grants the permission.
- Activation and the scheduler heartbeat indicator stay admin-only (`admin:all`), and activation additionally needs a signed-in admin. Moving a task to another tenant is also an admin action. A task a tenant user (or an agent on their behalf, through the chat) creates is a draft in that user's tenant, and an admin activates it after seeing which tenant it belongs to. A tenant can have at most 20 tasks waiting for review at a time.
- When a tenant user changes what an approved task executes (prompt, command, schedule and so on), the task goes back to review: it stops running until an admin activates it again. Details, with the exact fields: [06 - Tasks](06-tasks.md).
- The default tenant holds the system's own tasks. Nothing on it can be changed by a non-admin, and a non-admin account that has no tenant is refused on every schedules endpoint.
- A task only runs on an agent that serves its tenant. If the agent is switched off for the tenant, or the tenant is disabled, the task stops firing and each missed occurrence is recorded as `skipped_tenant_mismatch` in its run history.
- Deleting a tenant also deletes its tasks, their pending retries and their mirrored files.
- **Audit and notification.** Every schedule write adds one row to the audit log (entity `schedule`, entity id the task name; actions `create`, `update`, `delete`, `toggle`, `activate`, `adopt`, `review_requested` or `retarget`). The row records the tenant, the `actor_kind` (`session`, `token`, `device` or `other`) and the self-declared `X-Agent-Id` as `claimed_agent`, which is not authentication. The `agent_id` is the signed-in user, `token:<name>` for a scoped token, `claimed:<id>` for the shared token with an `X-Agent-Id` header, and `token:shared` for the shared token without one. An edit lists the changed fields, each with a SHA-256 of its value before and after and a preview of at most 200 characters of the new value, never the whole value, since a prompt may hold tenant data. A refused write leaves no row. The message to the main agent (see [06 - Tasks](06-tasks.md#editing-a-live-task-re-review)) is limited to one per task and reason per hour; that limit is kept in memory, so a restart can send one more. The reason `retargeted` is only used when a tenant's starter pack is re-aimed to another agent, and only when the caller is not a signed-in admin (see [Tenant starter pack](#tenant-starter-pack)). A failed audit entry or notification never fails the write.

The permission rows for the schedules endpoints, with the canonical `/api/v1` paths. The RBAC gate checks them only in `enforce` mode; in a rolled-back shadow mode it logs a would-deny instead (the log tag `rbac:shadow`, and a row in `rbac_shadow_log`).

| Request | Needs |
|---------|-------|
| `GET /api/v1/schedules/tick-status` | `admin:all` |
| `GET /api/v1/schedules` (the list, `agents`, `pending`, `<name>/runs`) | `schedules:read` |
| `POST /api/v1/schedules/<name>/activate` | `admin:all` |
| `POST /api/v1/schedules` (create, toggle, run, `expand-questions`, `expand-prompt`) | `schedules:write` |
| `PUT /api/v1/schedules/<name>` | `schedules:write` |
| `DELETE /api/v1/schedules` (a task, or `pending/<id>`) | `schedules:write` |

`schedules:read` is held by the admin, fleet agent, agent, `read_only` and `viewer` roles; `schedules:write` by the admin, fleet agent and agent roles. The role-permission matrix and the screen-access matrix on the Users tab list the two permissions, and the Tasks row follows them.

> **Scheduled-task rules and the RBAC mode.** Two layers decide who may do what with the schedules endpoints, and only one of them depends on the mode.
>
> - **Route rules, in both modes** (shadow mode too). The shared dashboard token and a signed-in admin are exempt from these rules; what they may write is decided by the review gate. A non-admin caller (a dashboard login or an API token that is not admin) whose account has no tenant is refused with 403, for reads as well. A non-admin cannot change tasks on the `default` tenant (the system's own tasks stay with the admins), and a device key or a federation principal cannot change any task (403). Another tenant's task answers 404, as if it did not exist. Activation needs a signed-in admin (403 for everyone else, the shared agent token included). An edit cannot change a task's status, tenant or runner script options (those keys are dropped; asking for a different tenant answers 403), the agent of a task is changed by admins only (a non-admin's `agent` key is ignored), and a task a non-admin creates is always a draft in their own tenant, within the limit of 20 tasks waiting for review per tenant. A non-admin edit of what a live task executes sends it back to review (see [06 - Tasks](06-tasks.md)).
> - **The permission table, in enforce mode.** `schedules:read`, `schedules:write` and, for activation and the scheduler heartbeat, `admin:all` are checked by the RBAC gate only when `RBAC_MODE=enforce`. In enforce mode the differences between the roles (for example that `read_only` and `viewer` do not write) show up as refusals. If you roll the mode back to shadow, the gate only logs what it would refuse and those differences no longer apply.
>
> If you roll the mode back to shadow, do not give tenant users a login or token that can reach the API until enforce is switched back on.

**Maintainer notes.**

- The non-admin route rules are `nonAdminRefusal` in `src/web/routes/schedules.ts`. They run before any other check and do not depend on the mode. `isHumanAdmin` (`src/web/schedule-review-effects.ts`) is what separates a signed-in person from the shared token, which has the `admin` role.
- The permission rows are in `ENDPOINT_PERMISSION_TABLE` (`src/web/rbac.ts`). Paths reach it already normalised from `/api/v1` to `/api`, so it has no `/api/v1/schedules` rows. Keep the `tick-status` row before the GET prefix row, and the activate row in the regex table (matched first). A new admin-only schedules route must be matched before the prefix row of its method.
- Adding a permission: `ALL_PERMISSIONS` in `src/web/rbac.ts` is the source. The dashboard keeps hand-written mirrors that cannot import it: `web/modules/rbac-client.js` (the `can()` role map, `ROLE_PERMISSIONS`), `web/modules/rbac-permission-matrix-data.js` and `web/modules/rbac-screen-access-data.js`, plus the labels `admin.b2b.perm.<resource>.<action>.label` and `.desc` and the category label in `web/lang/hu.js` and `web/lang/en.js`. `rbac-permission-matrix-data.test.ts` fails on a permission without a matrix row, `rbac-screen-access-data.test.ts` checks the Tasks row, and `rbac-client-mirror.test.ts` checks the role map against `rbac.ts` role by role. Still change the role map together with `rbac.ts`.
- Review comparison (`reviewTriggerFields` in `src/web/schedule-review.ts`): strings are trimmed; an empty string, null and a missing value are the same; `false` equals unset for `skipIfBusy` and `forceSend`; numbers and strings differ by type. The rule lives in the route and in that helper, not in `writeScheduledTask`, because the seed, the fleet import and the toggle mirror call the writer directly.
- Activation fingerprint: `scheduleContentHash` over `REVIEWED_FIELDS` in a fixed order (`src/web/schedule-review.ts`). The `stale_revision` token is in `src/api-error-catalog.ts` (409), the OpenAPI enum and both dashboard languages.
- Draft cap: `MAX_OPEN_REVIEW_PER_TENANT` (20) in `src/web/routes/schedules.ts`.

### Tenant starter pack

The starter pack is a ready-made scheduled task (a daily summary) for a tenant. What the task does, how to activate it and who gets the channel message: [06 - Tasks](06-tasks.md#tenant-starter-pack). The backend rules (creation, re-aim, the API) are in [26 - Fleet](26-fleet.md#tenant-starter-pack). This section describes where the button is and who can reach what.

**Where the button is.** On the **Tenants** tab, in each tenant's row next to the agent-management button, there is a **Starter pack** button (not on the `default` tenant). Clicking it opens the Starter pack panel below the tenant list. The panel shows:

- the state of the task: not created yet, up to date, waiting to be re-aimed (the agent changed), or parked (the task's agent no longer serves the tenant);
- the task's name, agent, status (draft or live) and whether it is enabled;
- which agent the system would choose by itself (the tenant's main agent, failing that the only enabled agent).

The agent picker appears only when the system cannot choose on its own (none or several candidates). An agent that also serves another tenant cannot be chosen. The button reads **Create starter pack** when the task does not exist yet, and **Check / re-aim** otherwise. The panel refreshes after every change in the tenant's agent availability.

**Pressing it again.** The button is idempotent: it never overwrites an existing task, and when nothing changed it does nothing ("Nothing changed"). When the agent changed, it re-aims the task and puts it back to draft and paused. When the task was deleted in the meantime, it creates it again.

**Who sees and may do what.**

| | admin (global) | agent | read_only | viewer |
|---|:---:|:---:|:---:|:---:|
| Starter pack button and panel on the Tenants tab | X | | | |
| Create the starter pack and read its state (API) | X | | | |
| The starter-pack task in the Tasks list (own tenant) | X | X | X | X |
| Edit | X | X | | |
| Activate (draft to live) | X | | | |
| Resume, pause, delete | X | X | | |

Alongside the table:

- A tenant user does not see the button or the panel: it is not merely hidden, it is not in the page at all. The starter-pack API is also reachable only with the admin role; any other role, a device key and a federation principal get 403. That holds whatever the mode (in a rolled-back shadow mode too), because the admin check also lives in the route, not only in the permission table. The button and the panel are rendered only for a global admin (the same condition as the rest of the Tenants tab's controls); that is a display rule only, the protection is the route check.
- A tenant user sees the starter-pack task of their own tenant in the Tasks list, with a draft badge until it is activated. They cannot activate it (activation needs a signed-in admin). Resuming after activation is open to the `agent` role, as pausing and resuming any other task is.
- When a tenant user edits the starter-pack task, the usual rule applies to them too: for a live task the change asks for re-review (see [06 - Tasks](06-tasks.md)).
- A non-admin account without a tenant is refused by every schedules endpoint, so it does not see the starter-pack task either.
- The recipients of the channel message are not set by the user: Telegram channel bindings can only be created by an admin (see [22 - Operations](22-operations.md#tenant-skill-gate)). Someone who is not among the tenant's bindings does not receive the summary on a channel, even if they can see the task.
- The starter-pack task reads only the tenant's own memory, with the tenant scope. Its summary goes into the agent's daily log, which has no tenant column of its own (it is keyed by agent): the daily-log route checks access through the agent's tenant (see [26 - Fleet](26-fleet.md#tenant-starter-pack)).

### External MCP servers and tenant isolation

External MCP servers (e.g. GitHub, Hetzner, filesystem) have no tenant concept. If an agent carrying such a server is assigned to a B2B tenant, that tenant sees the credential's full scope -- this cannot be restricted by data-layer filtering, only by policy.

For high-risk MCP servers (`hetzner`, `github`, `gitlab`, `filesystem`, `ga4` family), the system shows a confirmation dialog when assigning a tenant.

---

## B2B partner onboarding steps `[planned]`

> The steps below become actionable once tenant enforcement is enabled.

The partner gets an `agent`-role token scoped to its own `tenant_id`, and it can only see data in that scope (see [Roles and permissions](#roles-and-permissions)).

1. **Define a tenant identifier** -- a unique, URL-safe slug (e.g. `acme-corp`).
2. **Create the tenant** on the Tenants tab.
3. **Generate an agent token** for the partner (Tokens tab) with a 90-day expiry. Through the API this is `expires_in_days` (e.g. `90`); the route rules are in [Token routes and rules](#token-routes-and-rules).
4. **Deliver the token over a secure channel**, not in plaintext email.
5. **Isolation test** -- query `default` tenant memories with the new token: expect an empty list.
6. **Agree on a rotation process** with the partner: the partner should request a new token at least 2 weeks before expiry. Rotating (`POST /api/v1/admin/tokens/<id>/rotate`) revokes the old value at once, so deliver the new one right after the call.

---

## Related sections

- [12 - Vault](12-vault.md) -- encrypted credentials
- [13 - Audit Log](13-audit.md) -- token usage logging
- [17 - Updates](17-updates.md) -- break-glass password reset
