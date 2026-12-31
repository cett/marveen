# 21 - Configuration

## Overview

The system's configuration has three layers. The first matching value wins:

1. **`system_config` database** — editable on the dashboard Settings page; loaded at every startup
2. **`/run/secrets/<KEY>`** — Docker/Kubernetes secret-mount (if present)
3. **`.env` file** — in the install directory, editable by hand

This means a value set on the dashboard cannot be overridden by `.env`: the database always takes priority, for the keys the code reads through the settings layer. Some keys are read from `.env` or from the process environment only, and a dashboard value has no effect on them; they are listed in [Keys that ignore the dashboard](#keys-that-ignore-the-dashboard).

## The .env file

The `.env` file lives in the install directory with `0600` permissions (owner-readable only). It is generated from `.env.example` during installation.

### Required fields

```ini
# Channel type: telegram | slack | discord
CHANNEL_PROVIDER=telegram

# Bot credentials (channel-specific — see 24 Channels)
TELEGRAM_BOT_TOKEN=...
# SLACK_BOT_TOKEN=...
# SLACK_APP_TOKEN=...
# DISCORD_BOT_TOKEN=...

# Owner name (the agent uses this to refer to you)
OWNER_NAME=Your Name

# Paired Telegram chat ID (filled automatically during first pairing)
ALLOWED_CHAT_ID=0
```

### Agent identity

```ini
# Agent display name
BOT_NAME=Fleetward

# Product/system name shown in the dashboard (default: BOT_NAME)
# BRAND_NAME=AcmeAI

# Internal agent identifier: tmux session name, database agent_id, API routing
# A fresh install derives it from BOT_NAME (ASCII slug); a later installer run
# keeps it, also when BOT_NAME changes
# MAIN_AGENT_ID=marveen

# OS service name (launchd com.<id>.* / systemd <id>-*)
# Default: MAIN_AGENT_ID
# SERVICE_ID=marveen
```

### Claude authentication

The system looks for credentials in five places, in this order (first match wins):

1. `CLAUDE_CODE_OAUTH_TOKEN` in `.env`
2. `ANTHROPIC_API_KEY` in `.env`
3. `~/.claude/.credentials.json` (interactive login, Linux)
4. `store/.claude-oauth-token` (onboarding wizard)
5. macOS Keychain (interactive login, macOS)

```ini
# OAuth token — Pro/Max subscription: run claude setup-token
# CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...

# Alternative: API key (Anthropic Console, pay-as-you-go)
# ANTHROPIC_API_KEY=sk-ant-...
```

> If authentication is missing, the background services will not start. To add it later: `bash scripts/auth.sh`

### Network and dashboard

```ini
# Dashboard port (default: 3420)
# WEB_PORT=3420

# Dashboard network interface
# 127.0.0.1 = local machine only (default; an empty value means the same)
# 0.0.0.0  = accessible from the network (DASHBOARD_TOKEN is REQUIRED!)
# WEB_HOST=127.0.0.1

# Platform override (if auto-detection is wrong)
# Valid values: macos | linux-server | linux-gui
# Set it in the service environment (launchd plist / systemd unit), not in .env: the process does not load .env.
# MARVEEN_ENV=linux-server
```

### Model and AI

```ini
# Model for the main agent's channel session
# If unset, falls back to .model in .claude/settings.json
# MAIN_AGENT_MODEL=claude-opus-5

# Ollama URL (for semantic memory search)
# OLLAMA_URL=http://localhost:11434

# Timezone (IANA tz, e.g. Europe/Budapest)
# If unset, the OS timezone is used
# SCHEDULER_TZ=Europe/Budapest
```

### Other optional fields

```ini
# Owner email address (agents use this in <OWNER_EMAIL> placeholders)
# OWNER_EMAIL=your.email@example.com

# Not read by the system's code
# GOOGLE_API_KEY=...

# Artifact HMAC key (optional, rotatable independently of the dashboard Bearer token).
# Read from the service environment only (launchd plist / systemd unit), not from .env.
# ARTIFACT_HMAC_SECRET=

# Automatic updates (default: 0 = disabled)
# AUTO_UPDATE_ENABLED=0

# External systems (non-fleet agents) allowed to send via POST /api/messages
# SYSTEM_SENDER_IDS=cortex

# SQL skill system file regeneration (default: on; set 0/false/off/no to disable)
# SKILL_SQL_REGEN=0

# Generated copies of tenant skills in the agents' own skills directories (default: single)
#   single = only agents enabled for exactly ONE tenant; off = tenant skills stay DB-only.
#   An agent shared by several tenants never gets a copy. The former value `all` is gone: it is read as
#   single and a warning is printed at startup.
# TENANT_SKILL_FILES=single

# Use-time tenant context (default: 43200 = 12 h, 0 = no age limit). Read from the service environment only, not from .env.
#   How long an agent's per-prompt tenant context stays valid for the skill gate; after that tenant
#   skills are denied until the next prompt re-resolves the source. Not a binding cache: changing or
#   deleting a binding, disabling the agent or the tenant, or changing the tenant's main agent drops
#   the affected context at once.
# TENANT_CONTEXT_MAX_AGE_SECONDS=43200
```

## Shared agents and tenant skills

An agent enabled for more than one tenant (a **shared** agent) serves requests of all of them from one
skills directory. A file copy of tenant A's skill (its `SKILL.md` and companion scripts) in that directory
would be readable and runnable while the agent answers tenant B, so the rule is:

- **A shared agent never gets a file copy of a tenant skill. Its tenant skills are DB-only.** This holds
  for every writer: the live skill edit, the startup regen and the agent-start generation. Fleet skills
  (`tenant_id='fleet'`) are not affected.
- `TENANT_SKILL_FILES=single` (default) copies a tenant skill only to agents enabled for exactly one
  tenant; `off` copies to none. The `all` value that used to write copies to shared agents too was removed;
  it is read as `single` and a warning is printed at startup.
- An availability change (`PUT /api/admin/agent-availability`) reconciles the files of **every tenant the
  agent serves**, not only the changed one: enabling a second tenant on a single-tenant agent turns it into a
  shared agent and removes the first tenant's generated copy from it; disabling one can turn it back into a
  single-tenant agent and its remaining tenant's copies are written. A hand-edited `SKILL.md` is kept (only
  the generated companion files go).

### Accepted risk

DB-only is a file-level guarantee, not full isolation. The owner accepted the following, 2026-10-03:

- A shared agent holds the fleet bearer token, which resolves to the `admin` role, so it can still read any
  tenant's skill rows through `/api/skills/sql/*`. Keeping tenant B's skills out of tenant A's answers is up
  to the use-time tenant context and `tenant-skill-gate.py`, which covers the `Skill` tool and file access
  into a tenant skill directory; it does not cover a `curl` to the dashboard API issued from a shell.
- The shell side of the gate is best effort (a command can build a path indirectly).
- A skill an operator creates by hand in a shared agent's own skills directory is visible to every tenant that
  agent serves; the generated-copy rule does not apply to hand-made files.

Revisit this when agents get per-tenant credentials, which would make the skill API tenant-aware for them.

## Autonomy configuration

Autonomy categories control how much agents can act without human approval. The data lives in the `autonomy_categories` DB table (not an editable JSON file) -- you set a category's level on the **dashboard Settings > Autonomy** page, or via `POST /api/autonomy`. Raising a level (more freedom for the agents) needs a person logged in to the dashboard: an admin token gets `403` with `code: human_session_required`. Lowering a level and setting the same level work with a token. Every level change writes an audit entry (who, the old and the new level). The same rule holds for a fleet import (`POST /api/fleet/import?apply=true`): an import that raises a level or a maximum, unlocks a category or adds a category above level 1 needs a dashboard session, and every autonomy row of an import is validated first.

### Levels

| Level | Behavior |
|-------|---------|
| 1 | Notify only — performs the action but sends a notification first |
| 2 | Approval required — waits for human decision before acting |
| 3 | Autonomous — acts immediately, reports afterwards |

### Categories

A category's fields (as returned in the `categories` array of `GET /api/autonomy`):

```json
{
  "key": "email_send",
  "label": "Send / reply to email",
  "level": 1,
  "locked": false,
  "maxLevel": 2
}
```

- `locked: true` — level cannot be raised (safety constraint)
- `maxLevel` — highest level that can be configured
- `timeout_minutes` -- approval request lifetime in minutes; reported as `timeoutMinutes` in the `GET /api/autonomy` response. Migration 0067 sets it to 60 on every category that can raise an approval (`maxLevel` at least 2) and has no value yet; a value that was already set is kept, and the locked (level 1) categories stay NULL because they never raise a request. NULL does not mean unlimited, it means the 24 hour ceiling (1440 minutes)

**Approval expiry.**
- Every new request gets a `timeout_at`: the category's value, or the 24 hour ceiling when the category is unknown (for example `github_pr`) or its value is NULL.
- The `timeout_seconds` field of the `POST /api/approvals` body (which the agent template and the fleet's prompts have always sent) can only shorten that value, never extend it. A missing, zero, negative or non-numeric value is ignored by the server.
- `PATCH /api/approvals/<id>` answers 409 (`Approval has expired`) for an expired request, even when the sweeper (it runs every 60 seconds) has not marked it `timeout` yet; recording the `timeout` status itself is allowed. The sweeper writes `resolved_by = system:timeout`, so an expiry can be told apart from a human rejection. No Telegram message is sent on expiry, only the aggregated audit entry that was already written.
- The migration also gives a still-pending request that has no `timeout_at` a deadline: `requested_at` + 60 minutes.
- `POST /api/autonomy` accepts `timeout_minutes` next to (or instead of) `level`: a whole number from 1 to 10080, or `null` (the 24 hour ceiling). Admin only (anyone else gets 403), validated before anything is written, and each change writes an audit entry with the old and new value. There is no dashboard field for it yet.

Agents (per the CLAUDE.md instruction) query a category's current level via `GET /api/autonomy` rather than reading a file — if the dashboard is unreachable, the safe default is level 1 (notify only).

## Human-only approvals

Some approval requests must never be decided by an agent or by a token, only by a person. These are the categories `email_send` and `email_standing_recipient` (built into the code: no API call lowers them), plus any category an admin marks with `POST /api/autonomy` and `"human_only": true` (`GET /api/autonomy` shows it as `humanOnly`; only an admin session can turn it off again, and never for a built-in one).

**The switch.** `APPROVAL_HUMAN_ONLY_ENFORCE=1` in the dashboard's `.env`, read once at start (restart to change it; the API cannot set it). Off, the default, keeps the old behaviour: the main agent relays the request to the owner and resolves it with its own token, nothing below happens, and the approval journal only records what would have been refused.

**With the switch on:**
- `POST /api/approvals` for a human-only category sends the owner one channel message: the requester, the category, the expiry in Europe/Budapest time, the first 300 characters of the action, and the address of the Approvals page, `http://<WEB_HOST, else 127.0.0.1>:<WEB_PORT>/#approvals`. The link opens only on the machine the dashboard runs on (not from a phone) and carries no token or code. The message cannot decide anything: there is no word to type back and no button.
- The main agent receives `[APPROVAL_REQUEST][HUMAN_ONLY]` (do not relay it, do not PATCH it) and, when the channel message did not go out, `[OWNER_UNREACHED]` (it tells the owner on its own channel; the request is created either way and an `owner_unreached` row is written to `approval_events`). The requester receives `[APPROVAL_RESOLVED] id=<id> status=<status> via=<via>` once the request is decided; an expired request is not announced to it (it reads `GET /api/approvals/<id>`).
- The decision is made only by a person signed in to the dashboard with username and password, as a global admin (role `admin`, no tenant). Every token (the main agent's, the operator's, the shared token, a browser token, a fleet agent's), a device key and every other session gets `403` with `code` `human_only_category`, whatever `status` it asks for. After signing in, `GET /api/auth/status` shows `"method":"session"`, `"role":"admin"` and `"tenant_id":null` for the login that can decide.
- With an enabled dashboard user, managing users (`POST /api/auth/users`, `/api/admin/users`, the bearer break-glass password reset) is for a signed-in global admin as well (`403` `human_session_required` to anyone else), so an agent cannot mint the session it would need. Whatever the switch says: no token creates the first user (`403` `first_user_cli_only`, `npm run dashboard-user -- add` only), and a token that carries an agent identity (the main agent's included) manages no user (`403` `agent_token_forbidden`). The full block applies with `APPROVAL_HUMAN_ONLY_ENFORCE` on. Issuing a credential (create and rotate on `/api/admin/tokens`, `POST /api/admin/browser-enroll-codes`, `/api/auth/device-keys` and the Bridge pairing) is narrower: it is refused (the same `403`) only to an agent caller, that is a fleet agent token, any token that carries an agent identity (the main agent's included), a device key or a federation peer. The operator's token, other admin tokens and any signed-in session pass. See the CHANGELOG for the exact list.

**Emergency brake.** Remove the switch or set it to `0` and restart the dashboard: the old behaviour is back. Advisory mode is not the same safety: the relay is open again.

**If you are signed out** (forgotten password, expired session, cleared cookies): human-only requests expire unanswered until you sign in. Run `npm run dashboard-user -- reset-password <user>` on the machine (interactive; the agent never sees the password). A link from `npm run dashboard-url` hands the browser a token, which can do everything except decide a human-only approval.

The main agent's `approval-request-handling` skill and the generated autonomy block in every agent's CLAUDE.md carry the same rules for the agents.

### Email approvals: one mail, one approval

An `email_send` approval request can only be opened by the main agent; a sub-agent gets 403. The request carries the exact mail as a JSON envelope (`action_payload`); the server hashes it (sha256 of a canonical form), writes the description the owner reads and ignores the one the agent wrote. A person's approval then covers that mail only, can be used up once, and only within a window after the decision. The agent uses it up with `POST /api/approvals/claim` (by the hash of the mail) or `POST /api/approvals/<id>/consume`, with its own token; `scripts/approval-consume.py` is the command-line form (exit 0 only when the server said 200, 3 for a refusal, 4 for an unknown id, 2 for anything else).

- `APPROVAL_CONSUME_WINDOW_S` in the dashboard's `.env`: how long after the decision the approval can still be used up, in seconds. Default `1800` (30 minutes). A value below 60 is pulled to 60, above 86400 to 86400; empty or not a whole number is the default. Read once at start (restart to change it). The claim and consume answers and the approvals list carry the value as `window_s`; the dashboard marks an approved, unused request older than that as expired (window).
- The approval is usable only when a person decided it in a dashboard session, whatever `APPROVAL_HUMAN_ONLY_ENFORCE` says: a token's decision is `not_human_decided` and cannot be used up. `GET /api/autonomy` shows `approvalHumanOnlyEnforce`, so a caller can tell whether the human-only rule binds on this server.
- `email_send` stays at autonomy level 2 (approval required). With the planned send gate, level 1 will be a hard refusal rather than a notice.

**What exists and what does not.** The API above (request, hash binding, claim and consume, the journal at `GET /api/approvals/<id>/events`) is in place. So are the scripts that use it: the send gate `scripts/hooks/email-approval-gate.py` (a PreToolUse hook that stops the main agent's mail-sending tools and recognised Bash mail commands until an approval for exactly that mail is used up), the official sender `scripts/gmail-send.py` (plain-text mails; the gate reserves the approval when it lets the call through, the sender adopts that reservation and seals the use just before it calls Gmail, so one approval is one mail and a send that fails after the seal needs a new approval; with no gate in front, e.g. a scheduled run, the sender reserves and seals in one step; it re-checks attachments against the hash) and the read guard `scripts/hooks/secret-read-gate.py` for the signing key. The `200` answers of claim and consume are signed (HMAC-SHA256, key in `store/.claim-signing-key`, created by the dashboard with mode 0600); the gate and the sender refuse an unsigned or wrongly signed answer, so a listener that only mirrors the request cannot pass for the dashboard. The official sender takes `GMAIL_CRED_DIR` and `GMAIL_SEND_API_BASE` from the install's `.env` only. The send gate and the read guard are registered for the main agent in the repository's `.claude/settings.json`; a session that is already running picks them up only after a restart. Once registered, an approval is enforced on the recognised sending paths. The limits (a best-effort command classifier, a key readable by the same operating-system user, a script the agent writes itself) are listed in `SECURITY.md`.

**Emergency brake.** The API on its own blocks no mail, so there is nothing to release today. Once the send gate is wired in (planned), it fails closed: if the dashboard, the token or the API is unreachable, the main agent cannot send mail, by design. To release it, remove its entry from the install's `.claude/settings.json` PreToolUse block and restart the main agent's session (running sessions do not re-read that file), or revert the commit that wired it in; this section will then carry the exact steps.

## Model profile map

The `model_profile_map` DB table lets agents use named profiles (`premium_reasoning`, `build_strong`, `analysis_efficient`, `routine_lowcost`) instead of concrete model names. The startup migration (0054) seeds all four profiles with the models the fleet already runs — Phase 1 intent is abstraction, not re-tiering.

Edit it from the dashboard's Settings > Model profiles tab (admin-only), or directly:

```http
GET /api/v1/model-profiles
PATCH /api/v1/model-profiles
{ "profileId": "build_strong", "modelId": "claude-sonnet-5" }
```

- All four profiles are always present — a profile whose entry is missing falls that agent back to the install default model, with an error surfaced
- An agent's explicit `model` field overrides its profile
- Reads are cached for 90 seconds; a PATCH invalidates the cache immediately
- There is no more `store/model-profile-map.json` file or `config-examples/model-profile-map.example.json` template — the old manual-copy install step has been retired

## Vault — secret management

The Vault stores API keys, bot tokens, and other sensitive values encrypted in the database. Secrets never leave the `store/` directory in plaintext.

### Referencing a vault value

Use a `vault:<id>` reference in `.env` or MCP server configuration:

```ini
# In .env
SOME_API_KEY=vault:my-api-key-id
```

The system resolves the reference to the actual value at startup before passing it to the process.

### Vault wrapper scripts

**`scripts/vault-env-wrapper.sh`** — for env-injected secrets. Use as the MCP server `command` when the server expects the secret as an environment variable:

```json
{
  "mcpServers": {
    "my-server": {
      "command": "scripts/vault-env-wrapper.sh",
      "args": ["node", "my-mcp-server.js"],
      "env": {
        "MY_SECRET": "vault:my-secret-id"
      }
    }
  }
}
```

**`scripts/vault-file-materializer.sh`** — for file-based secrets. For MCP servers that expect a credential as a file path. Writes the secret to a private (`0700`) temporary directory at startup, deletes it on shutdown.

**`scripts/vault-inject-http-mcp.sh`** — for HTTP-mode MCP servers. Resolves `vault:<id>` references in `~/.claude.json` `mcpServers.*.headers` fields immediately before Claude Code starts.

### Managing vault entries

Use the dashboard Settings > Vault page to create entries, rotate (replace the value), or revoke. Actual values are not readable back through the dashboard after saving.

## Keys that ignore the dashboard

A value saved on the dashboard Settings page has no effect on the keys in the first four bullets. Each one is read at startup from a fixed source, not from the dashboard:

- **`.env`, read at startup:** `BOT_NAME`, `OWNER_NAME`, `MAIN_AGENT_ID`, `CHANNEL_PROVIDER`, `TELEGRAM_BOT_TOKEN`, `ALLOWED_CHAT_ID`.
- **Environment variable, else `.env`, read at startup:** `WEB_PORT` (the `WEB_PORT` process environment variable wins over the `.env` line), `ARTIFACT_HMAC_SECRET` (a value shorter than 32 characters is refused, and the dashboard token is used instead).
- **`.env`, read by a script:** `HEARTBEAT_CALENDAR_ID` (the morning briefing script).
- **Process environment only** (the service unit or plist; the Node process does not load `.env` into its environment): `DEFAULT_REVERT_AFTER_MINUTES` (the Model fallback tab keeps its own value), `MARVEEN_ENV`, `TENANT_CONTEXT_MAX_AGE_SECONDS`.
- **Dashboard keys with a fallback:** `KANBAN_LABEL_COLORS` (the saved value, else `.env`, else the registry default palette; an empty value gives one neutral colour); `ALERT_THRESHOLD_MS` (the saved value, else `.env`, else the process environment, else one hour; a value below 60 seconds is raised to 60); `BACKUP_KEEP` (the backup script's own shell environment wins, then the saved value, then `.env`, then 30).
- **Removed, no code reads them:** `HEARTBEAT_START_HOUR`, `HEARTBEAT_END_HOUR`, `HEARTBEAT_INTERVAL_MS`. A stored dashboard value is deleted at the next start.

## Changing configuration at runtime

Changes to `.env` require restarting the background services:

```bash
# macOS
launchctl stop com.<agent-id>.dashboard
launchctl start com.<agent-id>.dashboard

# Linux
systemctl --user restart marveen-dashboard
```

Changes made on the dashboard Settings page go into the `system_config` database and take effect immediately, unless the Settings page marks the key with the restart badge. The keys in [Keys that ignore the dashboard](#keys-that-ignore-the-dashboard) do not read that value at all.

---

*Previous: [20 - Installation](20-installation.md)*  
*Next: [22 - Operations](22-operations.md)*
