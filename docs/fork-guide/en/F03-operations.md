# F03 Operations

## Starting and stopping services

The system runs as two background services: `dashboard` (API + web UI) and `channels` (channel connection + agents).

### macOS (launchd)

```bash
# Start
launchctl start com.<agent-id>.dashboard
launchctl start com.<agent-id>.channels

# Stop
launchctl stop com.<agent-id>.dashboard
launchctl stop com.<agent-id>.channels

# Restart
launchctl kickstart -k gui/$(id -u)/com.<agent-id>.dashboard
launchctl kickstart -k gui/$(id -u)/com.<agent-id>.channels

# Status
launchctl list | grep <agent-id>
```

> `<agent-id>` is the `MAIN_AGENT_ID` value in `.env` (e.g. `marveen`).

#### Helper launchd jobs (macOS)

The helper installers (`install-channel-keepalive-probe.sh`, `install-channel-coordinator.sh`, `install-channel-watchdog.sh`) build the launchd label from the install's own id: `com.<service-id>.channel-keepalive-probe`, `com.<service-id>.channel-coordinator`, `com.<service-id>.channel-watchdog`. The id is the `SERVICE_ID` value in the install's `.env`, else `MAIN_AGENT_ID`, else `marveen`. Two installs under one user therefore no longer overwrite each other's helper job. On a default install the label is still `com.marveen.<name>`, so nothing moves.

- Read the label without installing anything: `scripts/install-channel-keepalive-probe.sh --print-label`.
- Rollout (a manual step, a few minutes without the keepalive): on an install that was already renamed (`SERVICE_ID` is not `marveen`), run the installer again with `--load`. The installer retires the install's own old `com.marveen.<name>` job (only when the plist's `WorkingDirectory` is this tree; another install's `com.marveen.*` job is left alone) and loads the new one.
- Way back: restore the previous version, run the installer again with `--load` (it writes the old `com.marveen.<name>` label again), then unload the new job: `launchctl bootout gui/$(id -u)/com.<service-id>.<name>` and delete `~/Library/LaunchAgents/com.<service-id>.<name>.plist`.
- `SERVICE_ID` must consist of letters, digits, `_` or `-`; any other value makes the installer warn and use `marveen`.

### Linux (systemd)

```bash
# Start
systemctl --user start marveen-dashboard
systemctl --user start marveen-channels

# Stop
systemctl --user stop marveen-dashboard
systemctl --user stop marveen-channels

# Restart
systemctl --user restart marveen-dashboard
systemctl --user restart marveen-channels

# Status
systemctl --user status marveen-dashboard
systemctl --user status marveen-channels

# Logs (the units write into store/; the journal only has the service manager's messages)
tail -f store/dashboard.log store/dashboard.error.log
tail -f store/channels.log store/channels.error.log
```

### Restart via the API

If the dashboard is running, a restart can also be triggered at the `/api/updates/apply` endpoint (call it through `bash scripts/agent-api.sh --token operator POST /api/updates/apply`; the wrapper reads the token, you never put it on a command line).

At startup the dashboard takes `WEB_PORT` over from its own previous instance: it terminates the node process holding the port. This only applies to a process of this install (its command line or working directory is under the install tree). If the dashboard of another install or another checkout holds the same port (for example an identical `WEB_PORT` in a copy prepared for a trial), the dashboard leaves it alone: the log carries the line `Port holder belongs to a different install, leaving alone`, and the start stops with `EADDRINUSE`. Give the other install its own `WEB_PORT` in that case.

## Updating

```bash
./update.sh
```

The updater runs: `git pull` (fast-forward only), `npm install`, TypeScript compilation, restarts the services, then verifies with a health check.

**Automatic rollback:** if the dashboard does not respond within 20 seconds after restart, the updater automatically reverts to the previous commit and restarts again.

### Update options

```bash
# Force-refresh fleet seed skills and scheduled tasks
# (does NOT touch your own customizations — only seed-* directory contents)
./update.sh --reseed-fleet

# Regenerate CLAUDE.md from the template (using the current .env identity)
# The existing CLAUDE.md is backed up first
./update.sh --regen-claudemd

# Force rebuild even when code is already up to date
# (useful when dist/ is stale after an interrupted build)
./update.sh --rebuild
```

Options can be combined: `./update.sh --reseed-fleet --rebuild`

### Automatic updates

Automatic updates are disabled by default. To enable:

```ini
# .env
AUTO_UPDATE_ENABLED=1
```

When enabled, the seeded `auto-update` scheduled task runs `update.sh` every Wednesday at 04:00 and sends a notification on the configured channel.

## Claude Code updates

This is separate from the system update above: it updates the `claude` binary itself.

Claude Code's built-in auto-updater is **switched off in every session** (`DISABLE_AUTOUPDATER=1` at every launch site and in the tmux global environment). With a fleet of sessions respawned together, each session used to start the updater in the same second against the one shared install (npm-global installs failed with `ENOTEMPTY` on the package-directory rename), and the binary changed under a running session at a moment nobody chose.

Instead, one command task updates the binary once:

- The `claude-update` schedule (seeded once per install, Monday 06:00 in the server's time zone) runs `scripts/claude-update.sh`. It takes a lock, compares the installed version with the latest published one, updates once (`claude update` for a native install, a single `npm install -g` for an npm-global install), checks that the binary still runs and records the result in `store/claude-update.json`. A failure alerts on Telegram after the first occurrence and restarts nothing.
- After a real version change the dashboard restarts the sessions that started before the change: **only idle sessions, one at a time, at least 45 seconds apart, the main agent last**. Sub-agents resume with `--continue`; the main agent comes back with a fresh conversation (memory persists). Remote agents run their own install and are not touched.
- The **Updates** view shows the installed and latest version, the last check, whether a restart is pending and a warning when the last check is older than 10 days (the weekly task is not running).

Controls:

```bash
# Check without changing anything (prints installed/latest)
bash scripts/claude-update.sh --check

# Hold the fleet on a version (the weekly task then only records "pinned")
echo 2.1.300 > store/claude-pin        # or: CLAUDE_UPDATE_PIN=2.1.300 in the environment
rm store/claude-pin                    # release the hold
```

- AVX-less x86 hosts are always held: the pinned Node-based build (`install-linux.sh`) must not be replaced by the latest Bun binary, which crashes without AVX.
- `CLAUDE_UPDATE_AUTO_RESTART=0` (Settings, system module) keeps the update but leaves running sessions on the old build until their next restart; the Updates view then shows the restart as pending.
- Run the update now from the Tasks page ("run now" on `claude-update`). To stop updating, disable that schedule; deleting it is remembered and the task is not re-created.
- Rollback: install the older version by hand, then pin it with `store/claude-pin`.

## Health check

```bash
bash scripts/doctor.sh
```

`doctor.sh` checks:
- launchd/systemd services are running
- the dashboard HTTP endpoint responds
- the tmux session is alive
- `.env` essential fields are set
- Node.js and npm are available
- every agent token file matches an active token (`agent-tokens check`; a missing or stale file is a warning)
- every background worker home (`~/.<id>-worker`, its `-fast` twin, and any `MARVEEN_WORKER_DIR` / `MARVEEN_WORKER_DIR_FAST` folder) carries the PreToolUse gate entries, each with `onFailure: block` (a worker home without them is a FAIL until the worker is respawned; a leftover home that is no longer used is listed too, remove it by hand)

Exit code: 0 = all OK, 1 = something failed.

Direct HTTP health check:

```bash
curl -f http://localhost:3420/
```

## Skill usage log

A hook logs agents' skill use; the dream-engine skill-health check and the Skills page badges are built on it. The hook is added to every sub-agent's settings when the dashboard starts (the main agent's lives in the repo's tracked settings); it also widens an older, already configured matcher, but a running session re-reads its settings only after a restart.

Each row also stores the kind of use (`source`): `skill_tool` (the Skill tool), `read_tool` (Read on any file in a skill directory), `bash_read` (a reading command on one concrete skill file), `bash_script` (an interpreter or `./` on a file under the skill's `scripts/`), `api_read` (a GET on the skills database API), `slash` (a slash call). `trigger_type` keeps its old two values; older rows have a NULL `source`, which is derived from `trigger_type` on read; there is no backfill. A repeat of the same agent, skill, session and `source` within 60 seconds is one row.

Limits (best effort): a path built at run time, a command inside `bash -c "..."` and a shell path with a space are not seen; a slash call counts only at the start of the input and `plugin:skill` names do not count; the dashboard UI's own requests are not logged.

---

## What a PreToolUse hook may do

A PreToolUse hook may only **deny** a call (`permissionDecision: "deny"` or exit code 2) or **add context**. It may not rewrite the call's input, and it may not allow, ask or defer. The reason is the outgoing mail: `scripts/hooks/email-approval-gate.py` claims an approval for the hash of the mail it reads from the call, and for the MCP route that hash is the only binding (the MCP server does not check it again). A second hook that rewrote the input of the same call could make the mail that leaves differ from the mail that was approved. The email gate is therefore the only PreToolUse hook that decides anything about a send; the others can only refuse. `updatedToolOutput` (it replaces a tool result, not the input) is allowed only in the files the ratchet lists (today the browser content notice).

`scripts/__tests__/hook-input-rewrite.test.py` (run by the CI Python step) fails on any hook script, gate or source file that uses the input-rewrite key, sets `permissionDecision` to anything but `deny`, or uses `updatedToolOutput` outside its allowlist. If a rewrite or an allow is really needed, the email hash must be re-checked at the point of effect (the sender claims for the hash it computed itself) and the allowlist gets a reviewed entry with the reason. Nothing in the repo's own hooks or the installed plugins does any of this today, so the rule costs nothing now.

## Interrupted-turn hint

A session that dies in the middle of a turn (crash, watchdog respawn, host restart) used to leave its successor blind: Claude Code does not re-run a cut-off turn, and an inter-agent message or channel prompt injected just before the death vanished without a trace. `scripts/hooks/inflight-turn.py` closes that gap with one row per agent in `agent_inflight_turns` (migration 0085, API `/api/agent-inflight-turn/:agent/{begin,end,replay,consume}`):

- `UserPromptSubmit` runs `inflight-turn.py begin`: notes the source (channel, agent message, scheduled task, direct prompt), the `msg_id:N` if the prompt names one, a 200-character preview and a hash. It prints nothing.
- `Stop` runs `inflight-turn.py end`: the turn finished, the note is dropped.
- `SessionStart` (`startup`, `resume`, `clear`; never `compact`, which fires inside a healthy turn) runs `inflight-turn.py replay`: a note that is still there, under 6 hours old and not offered before becomes an `additionalContext` hint, then it is marked offered. A second start offers nothing.

The hint is advice, never a re-run: it names the source, message id and start time, quotes the preview as data, and tells the agent to decide whether the work needs doing again and to check for side effects (mail, push, delete, delegation, card moves) before repeating anything. An agent served by two or more tenants gets the hint without the preview, and its prompt text is not kept (the check is made again at replay, so an agent enabled for a second tenant later is covered too).

Known false positive: a user interrupt (Esc) runs no `Stop` hook, so the note survives and one needless hint can follow the next restart; the TTL and the single offer bound it.

The hooks never block: every path ends in exit 0, a dashboard that is down is a silent no-op, and without the agent's own token file no call is made. Wiring (one hook command each; a matcher is needed only on `SessionStart`):

```json
"UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "python3 <install>/scripts/hooks/inflight-turn.py begin", "timeout": 10 }] }],
"Stop":             [{ "hooks": [{ "type": "command", "command": "python3 <install>/scripts/hooks/inflight-turn.py end", "timeout": 10 }] }],
"SessionStart":     [{ "matcher": "startup|resume|clear", "hooks": [{ "type": "command", "command": "python3 <install>/scripts/hooks/inflight-turn.py replay", "timeout": 15 }] }]
```

## Tenant skill gate

Agents that serve several tenants keep each tenant's skills inside that tenant's requests. Two hooks do it (both wired at dashboard start into every sub-agent's `settings.json`; the main agent is not gated; running sessions pick them up after a restart):

- `tenant-context.py` (UserPromptSubmit) records, per agent, which tenant the request it is about to serve belongs to (`agent_tenant_context`).
- `tenant-skill-gate.py` (PreToolUse: `Skill`, file tools, `Bash`) blocks a tenant skill, its directory and its companion scripts outside that tenant's requests. Fleet skills are never affected.

**Bind a source to a tenant** (chat, dashboard user or inter-agent sender, per agent) with the admin API:

```bash
bash scripts/agent-api.sh --token operator PUT /api/v1/admin/channel-bindings '{"agent_id":"<agent>","channel":"telegram","external_id":"<chat id>","tenant_id":"<tenant>"}'
# GET lists (?tenant_id= / ?agent_id=), DELETE unbinds (?agent_id=&channel=&external_id=)
```

- A source with no binding belongs to the `default` tenant: tenant skills are not usable for it.
- A message an agent sends while serving a tenant's request is stamped with that tenant, so a coordinator's delegation carries it to the receiving agent. That message is then visible to that tenant's dashboard users and to admins, and to no other tenant.
- The agent must be enabled for the tenant (or be its main agent) and the tenant must not be disabled; otherwise the source resolves to "unknown" and no tenant skill is usable.
- A scheduled task carries its tenant in its own row (`schedules.tenant_id`, `default` when missing), not in a chat binding: the hook reads it from the task prompt. The task's agent has to serve that tenant. The schedules API enforces this when a task is created or edited, and the runner re-checks it on every tick and does not fire a task whose pair broke (run history `skipped_tenant_mismatch`); see F07, "Tenant ownership of scheduled tasks".
- Changing or deleting a binding, disabling an agent for a tenant, disabling a tenant or changing its main agent drops the affected context at once; tenant skills stay denied until the agent's next prompt re-resolves the source.
- Fail closed: a missing table, a database error, a stale context (`TENANT_CONTEXT_MAX_AGE_SECONDS`) or a gate error denies the tenant skill. The prompt hook refuses the prompt when it cannot record the context. It never creates tables: migration 0065 owns `agent_tenant_context`, so the dashboard must have migrated first.

**PostgreSQL mode.** On an install configured for PostgreSQL (the same four layers as `scripts/pg-configured.sh`: the secret mount, `MARVEEN_PG_URL`, the `.env` line, the `MARVEEN_PG_CONFIGURED=1` marker; `scripts/hooks/hook_pg_mode.py`) the two hooks do not open the SQLite file, which is stale there. They ask the dashboard for the facts and decide with the same policy code (`tenant_context_lib.py`; the policy is unchanged, only where the rows come from):

- `tenant-context.py`: one `POST /api/v1/hooks/tenant-facts` for the channel, inter-agent and scheduled sources of the prompt, then `PUT /api/v1/hooks/tenant-context` to record the result. A prompt with NO source marker at all is the operator's plain prompt: it resolves to the default tenant without any lookup, so a dashboard outage does not block it (the record still goes through the dashboard; if that and the invalidation both fail the prompt is refused, as on SQLite).
- `tenant-skill-gate.py`: one `POST /api/v1/hooks/skill-gate` with the targets of the tool call; the answer names only the skills a target names, never their content, and no tenant but the caller's own. A call that cannot involve a skill directory asks nothing.
- `context-watchdog.py` (PostToolUse, a logging hook on every tool call): in PostgreSQL mode the hook NEVER opens a database file: every read and every write goes to the dashboard. ONE record call per tool call (`POST /api/v1/hooks/watchdog-record`) carries the token usage row, the `agent.turn` / `model.call` spans and the close of a finished turn's span, and answers the restart-gate threshold (always, even when a write failed: the writes are best-effort telemetry, an invalid item is dropped and counted, a failed write is logged at warn and counted, never a failed request). The tenant stamps are computed by the server, never taken from the hook (token usage: `default`, the one served tenant or `_multi_`; spans: the fresh context, else the one served tenant, else NULL for a shared agent), a span can be refreshed only by the agent that owns it, and the stale-turn close touches the caller's own spans only. Once the context is past the watchdog percentage (and the call is not a spawned sub-agent's): the dedup read (`POST /api/v1/hooks/watchdog-facts` with `{"want":"prior_handoff","session_id":...}`, the caller's own latest handoff row), the HANDOFF facts (`{"want":"handoff"}`: the agent's own blackboard row, the latest three rows, up to five open cards with the number the dashboard shows, the last outgoing message), the injection, and the audit row through `POST /api/v1/hook-audit`. The facts and the dedup read run in the caller's own tenant context, so the "latest rows" are that tenant's rows only. A shared agent with no fresh tenant context gets a 403 there (the routes are deliberately not exempt): the hook records and injects nothing. Unlike the tenant gates this hook runs on every tool call, so it has a short budget: 1.5 s in total, one attempt per call, no retry; any failure injects nothing and there is no fallback database (no injection beats a wrong one). A failed dedup read injects nothing as well (it never reads as "no prior row", which would emit on every tool call); an audit row that fails to write after the text was injected is one stderr line, and the next call may emit again. It imports no database driver and reads no credential. Nothing of the SQLite file is carried over: the usage, span and handoff rows of these tables continue in PostgreSQL from the deploy.
- **Not on PostgreSQL (PROTECTION TOUCHED).** These hooks have no local database branch at all: PostgreSQL through the dashboard is their only data path, and none of them opens the database file. On an install that is not configured for PostgreSQL (no `MARVEEN_PG_URL` layer, no `store/.pg-installed` marker; an install that cannot boot) the two that decide from tenant facts FAIL CLOSED and name the cause: `tenant-skill-gate.py` denies a call that names a skill (exit 2, "this install is not on PostgreSQL"; a call that names no skill is still allowed, it needs no fact), and `tenant-context.py` refuses the prompt (exit 2). The two that only record or inject, `context-watchdog.py` and the decision counters of `gate_audit_lib.py`, do nothing, silently: exit 0 for the first, the gate's own verdict for the gates, no stderr line, no write anywhere (no file, no spool), because telemetry must never block or noise a tool call. `hook_db_path.py` still names the store directory (the deny spool and the token fallback live there), but no hook opens the file it names. The `sqlite3` words in `auth-admin-gate.py` are the patterns of the gate that stops an agent from running the `sqlite3` CLI against the store: a protection, not an opening, and unchanged.
- The PreToolUse gates (`destructive-gate`, `secret-read-gate`, `email-approval-gate`, `outgoing-copy-gate`, `auth-admin-gate`, `tenant-skill-gate`, `shell-rescan-guard`) count every decision and file their deny rows through `scripts/hooks/gate_audit_lib.py`. In PostgreSQL mode the frozen SQLite file is no longer written: the gate sends ONE request, `POST /api/v1/hooks/gate-audit` (`hook-gate:write`, fleet agent and admin, exempt from the missing-tenant-context refusal, see above), under a 0.8 s deadline inside the existing 1 s write budget, one attempt, no retry. The route writes the counts and the deny rows in one transaction as a named system job, with the agent of the TOKEN and the tenant the server resolves for that agent (a gate process cannot resolve one; NULL for a shared agent with no fresh tenant context, as the generic writer does; and NULL, "unknown", for a deny of a shared agent whose decision time is older than its tenant context row, because a delayed row from the spool must not be filed under the tenant of a LATER request: the stamp holds from the context row's `updated_at` on, equality included, and an agent serving one tenant or none is stamped as before, with no time condition). The gate's verdict, exit status and stderr never depend on the write. A process whose launcher environment names no agent has no token to present, so it files nothing (it used to file a row with a NULL agent). Continuity starts at the deploy: nothing of the SQLite file is carried over.
  - A DENY that cannot be delivered (route down, 5xx, timeout, an unacknowledged answer) waits in the deny spool `store/.gate-audit-spool/<agent>.jsonl` (directory 0700, files 0600, at most 200 entries per agent: a full spool drops the NEW entry and writes one `spool_full` line to stderr, the only time the audit touches a gate's stderr). The next acknowledged call of that agent's gates drains one batch of at most 50 (claimed by rename, put back on any failure, a torn or forged line is dropped, a ts outside 0 to 2**53 included: the route refuses a whole batch for one such row, so one forged line must not head every drain; a claim older than 120 s belongs to a dead process and is taken back). There is no daemon: an idle agent's spool waits for its next gate call. Delivery is at least once (an answer lost after the write can send a deny twice).
  - THE SPOOL IS NOT EVIDENCE OF RECORD. It is delayed delivery with a stated weakness: every agent's process runs as the same OS user, so any of them can delete a line from ANY agent's spool or forge one. A forged line is filed under the id of the agent whose spool it was written into (the drain presents that agent's token), not under the forger's: a fixed-set deny (a gate and a reason code from the fixed sets, `ts` clamped by the route to the last 7 days, a session-id-shaped trace id) can be attributed to another agent. It cannot name a gate or reason outside the fixed sets and carries no free text. (The SQLite file had the same exposure: any process of the OS user could write it.) The record is the PostgreSQL row, once delivered. The author of a row that arrives from the spool is the OWNER of the file, not necessarily its writer: the spool is delayed delivery, not proof of authorship. Suppressing a real deny is slowed by the protected path in `auth-admin-gate` and `destructive-gate` (a speed bump, not a wall: the gates match command lines and every shell runs as the same OS user; a path built at run time passes a text match). The NAME is protected: `destructive-gate` refuses a Bash command that contains `.gate-audit-spool` together with a write word (a redirect, `rm`, `mv`, `cp`, `tee`, `truncate`, `shred`, `dd`, `ln`, `unlink`, `install`, `rsync`, `sed -i`), and `auth-admin-gate` refuses interpreter code (python, node, perl, ruby, a heredoc to them) that contains it together with a write word. Reading stays allowed (`cat`, `grep`, `wc`, `ls`, a read-mode `open`). Known cost: any such command or inter-agent message that merely contains the path is refused, a read with a redirect such as `2>/dev/null` included; read the spool without one. An HMAC per line was considered and rejected: the key must be readable by the hook, so by every agent shell of that user, and protects nothing.
  - An ALLOW or an error is a statistic, not evidence: it is added to `<agent>.counts` and sent as one aggregated request at most once per 60 s (and together with any deny call); a failed send puts the counts back, a full counts file (2000 lines) drops the new line. An allow costs a file append and no network.
  - Known limit, unchanged: `auth-admin-gate` ends its process with `os._exit` on its hard timeout, which never returns to the audit, so that deny is not counted.
- The caller is always the agent the bearer token names; the routes return facts about that agent only (another agent's message reads as "not found") and refuse a token that names no agent.
- Fail closed, with no fallback database: any error, timeout or non-2xx is the existing failure ladder (prompt hook: invalidate, then refuse with exit 2) or the gate's "the gate itself failed" block. One shared deadline of 7.5 s covers a whole hook run inside the 10 s hook timeout (3 s per attempt, at most 2 attempts; a refused connection and a 4xx are not retried).
- Runbook: while the dashboard is down or restarting, a prompt that carries a channel, inter-agent or scheduled marker is refused (exit 2) and a tenant skill call is blocked; the operator's plain prompt is served. The window is the restart time of the dashboard.
- Residual trust: an agent can still choose among the tenants it SERVES when it records its context (the route refuses a tenant it does not serve, and a `default` row with another tenant); that is the power the hook had when it wrote the SQLite row itself. A request that arrives after its hook gave up (a dashboard that stalls for seconds and then commits it) can land after a newer record; the next prompt records its own context again, and the age limit above applies.
- Shared agent, no context (PROTECTION TOUCHED): an agent enabled for two or more tenants whose context is missing, stale, unknown or conflicting has no tenant to act in, so the dashboard answers its token 403 on every route. On PostgreSQL the hook is what RECORDS that context, so exactly three routes are exempt from that refusal: `POST /api/v1/hooks/tenant-facts`, `PUT /api/v1/hooks/tenant-context` and, since the gate-audit write moved to the dashboard, `POST /api/v1/hooks/gate-audit` (one predicate on method and exact normalised path, used by both `web.ts` and `checkPermission`; the RBAC table still applies, so only `fleet_agent` and admin tokens get in). Without it the agent could never record its first context and every prompt of the hook was refused. `POST /api/v1/hooks/skill-gate` is NOT exempt: with no context its 403 is the correct fail-closed answer and the gate denies a call that names a skill (a call that cannot involve a skill is not asked at all). Without a context the exempt routes still return only the caller's own rows (the agent is the token's, a message only when it is addressed to it, a binding or a schedule only its own), no new field, and the PUT keeps refusing a tenant the agent does not serve. The third exempt route, `gate-audit`, is the audit write of the PreToolUse gates: it is needed precisely when a gate denies in this state (the tenant-skill-gate deny of a context-less shared agent is the common case), and a 403 would drop the evidence of the most security-relevant denial. It reads nothing of the tenant and can only write fixed-set audit rows (a gate and a reason code from fixed sets, the session id as trace id) for the caller's OWN agent id, so the security level is not lowered: the exempt route gains no read and no free-text field. Residual risk: an agent can set its context to any tenant it serves, or to the default tenant (a plain operator prompt resolves to it, so the route cannot refuse it; the SQLite hook had the same power), and an exempt request runs with the default request tenant, which these routes never read (system job). The refusal counter does not count an exempt call.

To check a rollout (before and after the dashboard restart that wires the hooks), run `python3 scripts/tenant-gate-rollout-check.py`: it is read-only and reports migrations, hook scripts, per-agent wiring, live hook evidence and multi-tenant agents without a channel binding. The migration, hook-evidence and channel-binding facts come from the running dashboard (`GET /api/admin/tenant-gate-status`); a dashboard that predates the endpoint gives a WARN instead, so the first run before the restart still reports the file-side checks.

The main agent is intentionally not under the gate: a fail-closed prompt hook could refuse its prompts on a database error and stall the whole fleet's coordination, and it needs no tenant skills.

Limits: this enforces the **use** of tenant skills, best-effort on the shell side (a command that builds a path from variables is not caught). It is not data isolation: an agent's shared session still holds the earlier tenant's messages in its context.

### Starter pack for an existing tenant

The starter pack (one daily-summary scheduled task, details: F07 "Tenant starter pack") is created by itself only for a tenant created after the release that introduced it (see F07 "Tenant starter pack", automatic creation); an existing tenant does not get it automatically. For those, and for a repair, an admin asks for it, per tenant, at any time; the request is idempotent, and repeating it never overwrites anything. On the dashboard the **Starter pack** button on the Tenants tab does it; through the API:

```bash
bash scripts/agent-api.sh --token operator POST /api/v1/admin/tenants/<tenant>/starter-pack '{"agent_id":"<agent>"}'
# the body may be omitted: the agent is the tenant's main agent, failing that the only enabled agent
# GET on the same path only reads: the state, and the agent a create would choose
```

The steps:

1. The agent has to be enabled for the tenant (or be its main agent) and must not serve another tenant as well. If that does not hold, the request answers `409`; if there is no single agent, `400 required` (pass `agent_id` then).
2. The request creates a `draft` and disabled task. A signed-in admin has to activate it (Tasks page), and then **Resume** enables it.
3. A channel message goes to the tenant's users only when they have a Telegram channel binding to the agent (the `channel-bindings` call above, a private chat) and the same chat is on the `allowFrom` list of the agent's `access.json`. At most 3 recipients get the message, group chats are left out. With no binding the task only writes the daily log.
4. If the tenant's agent changes later, changing the agent availability re-aims the task automatically (and puts it back to `draft` and disabled). After an agent is deleted or renamed, or when the tenant's main agent is replaced from SQL, there is no automation: repeating the request (or the button) fixes it.

## Schedule author check

Before a live task fires, the scheduler looks up the dashboard user who last wrote its content (`schedules.author_user_id`) and runs the task only while that user may still write schedules. The verdict (`src/web/schedule-author.ts`):

- no user-bound author (a built-in task, a token, an agent): `ok`, and no lookup at all;
- the lookup fails: `unverifiable`, the task does not run (fail closed);
- the user is gone, disabled, or its role lacks `schedules:write`: `inactive`;
- role `admin`: `ok` whatever its tenant (a global admin has no tenant and the fleet's tasks are in `default`; the admin branch is decided before the tenant branch);
- any other role: `ok` only on its own tenant, and never on `default`.

A blocked occurrence is recorded in `task_runs` as `skipped_author_inactive` or `skipped_author_unverifiable`, once per target agent, the schedule row is left alone, one Telegram alert is sent per task, retries of the task are dropped, and `POST /api/v1/schedules/<name>/run` answers 409 `author_inactive` / `author_unverifiable`. A blocked task does not need an admin to come back: when the author is valid again the next occurrence runs. The way out otherwise is `POST /api/v1/schedules/<name>/adopt` (the **Take over** button of the Schedules list), which makes the signed-in admin the author and changes nothing else.

**The mode.** `SCHEDULE_AUTHOR_GATE` in the dashboard's `.env`, read once at start (a change needs a restart; there is no API for it). `enforce` is the default; only the exact word `shadow` loosens it, anything else (unset, empty, a typo) is `enforce`. In `shadow` the verdict is still made and one `author_gate_shadow` audit row is written per task, but the task runs and no `skipped_author_*` row is written.

**Rollout on a fleet that already has schedules.** Migration 0096 gives every existing schedule the lowest-id enabled admin as its author, so the first restart on a build with this check puts every existing task under it, and `enforce` is the default. A single wrong verdict would stop the whole fleet, the morning chain included. Roll it out in `shadow`:

1. Before the first restart on this build, put `SCHEDULE_AUTHOR_GATE=shadow` in the dashboard's `.env`. Do this first: the migration and the check arrive with the same restart.
2. Deploy and restart.
3. Check: `GET /api/v1/schedules` shows `authorState: ok` on every task (the current fleet: 28 tasks, 27 enabled and 1 paused, all `ok`, `authorLabel` the name of the user with id 1), and the audit log has no `author_gate_shadow` row.
4. Watch one full morning-chain cycle (`dream-engine`, `peter-reggeli-report`, `reggeli-napindito`) and 24 hours: `author_gate_shadow` stays at 0.
5. Delete the line from `.env` and restart (this is `enforce`).
6. After the first morning chain in `enforce`, check `task_runs`: no `skipped_author_%` row.

Rollback at any time: write `SCHEDULE_AUTHOR_GATE=shadow` back and restart.

**Check on a copy first (before step 1).** The tests exercise the real user lookup only against synthetic users; the check against the real data is this one, done by someone other than the author of the change and never on the live database. Start a throwaway instance on a copy of the live database (`MARVEEN_STORE_DIR` and a different `WEB_PORT`, see the isolated verification instance recipe), let migration 0096 run on the copy, and check: `GET /api/v1/schedules` shows `authorState: ok` on all 28 rows with the `authorLabel` of the user with id 1; a forced tick in `shadow` writes 0 `author_gate_shadow` rows; a forced tick in `enforce` writes 0 `skipped_author_%` rows in `task_runs`. Keep the raw counts for the pull request.

## Watchdog

The channel connection is supervised by an independent watchdog (`scripts/channel-watchdog.sh`) that runs separately from the dashboard process (systemd timer, every 5 minutes). If the channel session gets stuck or exits, the watchdog recovers it with `tmux respawn-pane` — only the channel session, not any other agent sessions.

Two detection signals:

| Signal | Description |
|--------|-------------|
| STALE | `store/.channel-keepalive` file mtime: older than 3 minutes means the channel session is likely down |
| AUTHDEAD | Claude login error in the live session pane (e.g. "Please run /login", 401) — fallback path for when the dashboard is down; when the dashboard is running, its own reauth handler acts first |

The watchdog is patient: it only intervenes after `AUTH_DEAD_THRESHOLD_TICKS` consecutive negative signals (approximately 10–15 minutes), so a brief network blip does not trigger an unnecessary restart.

### Sleep and wake (macOS)

A sleeping Mac runs no timer: the keepalive probe and the watchdog both stop, and the overdue ticks fire right after the wake in no fixed order. Without a guard the watchdog came first, saw a keepalive file as old as the sleep and respawned a healthy main session (twice in two days, each time throwing away a live conversation). So the watchdog reads the last wake time (`sysctl -n kern.waketime`, which also moves on a DarkWake, a maintenance wake) and, for `WAKE_GRACE_SECONDS` (600) after it:

- does nothing in that tick and logs `recently woken (<n>s ago, grace 600s) -- skipping this tick`; the dead-token arm waits too, because the network is often not back yet;
- afterwards measures the keepalive age from the wake at the earliest, so a file that predates the sleep is never "stale" before the keepalive probe has had its ticks.

It only delays: a session that is still dead after the grace is respawned by a later tick. Where the wake time cannot be read (not macOS, `sysctl` missing) the watchdog behaves as before. On a machine that wakes every 15 minutes on battery (Maintenance Sleep) the watchdog is therefore mostly paused; that machine serves nothing then, and the first full wake gets the 10-minute grace. `pmset -c sleep 0` keeps a machine awake on AC only; on battery the wake gate is what protects the session. The context guard has the same problem with its handoff deadlines: a sweep that finds the previous one more than three intervals ago treats the excess as sleep and moves the running deadlines by it (`context-guard: the machine slept between sweeps, running deadlines moved`).

The Telegram progress sentry (`scripts/hooks/telegram_progress_watchdog.py`, the "working on it" placeholder watchdog) has the same gate: it ages a placeholder on the wall clock, so after a sleep it saw every live placeholder as old and rewrote the placeholder of a healthy turn into the error text. It reads the wake time through the same `portable_wake_epoch` helper, does nothing for 600 seconds after a wake (`recently woken (<n>s ago, grace 600s) -- skipping this run` in the progress directory's `debug.log`), and afterwards counts a placeholder's age, and the age of the dedup markers it sweeps, from the later of the file's modification time and the wake. An unknown wake time (not macOS, no `sysctl`, a stray copy of the script without `scripts/lib/portable.sh`, a wake time in the future) behaves as before. `scripts/__tests__/telegram-watchdog-wake.test.sh` covers it.

A command task's time limit has the same problem: Node's clock and its timers keep counting while the Mac sleeps (measured on macOS: `process.hrtime()` runs on the sleep-counting `CLOCK_MONOTONIC_RAW`), so a backup that straddled a sleep used to fail with `timeout` on wake-up, a false failure and a false alert although the command had run for seconds and the archive was intact. `runCommand` (`src/web/command-task.ts`) therefore keeps a watchdog that ticks about every second (a quarter of the limit when the limit is under 4 seconds). A tick that arrives more than 5 seconds after its due time is time the process did not run, and that gap is taken off the clock: the command keeps the awake time it still had left, and a run that straddled a sleep is not a failure, does not count toward `fails` and does not alert. The sleep is logged (`command task ran across a host sleep`, with `suspendedMs`). A command that really used up its awake time is a failure as before. An event-loop stall of more than 5 seconds is counted the same way, which errs on the side of not killing the command. `lastDetail` in `store/command-task-health.json` keeps the reason of the last run. `pmset -c sleep 0` and the AC power remain the better fix for a nightly job: a command that needs the machine awake for minutes still only runs in the short wake windows of a sleeping Mac.

## Model fallback on usage limit

When an agent hits the plan's usage limit, or its model becomes unavailable, the model-fallback runner can move it down a configurable chain (for example opus, then sonnet, then haiku) and later climb back. It is off by default. Admins configure it in Settings, "Model fallback", or with `GET` / `PUT /api/model-fallback` (`enabled`, `chain`, `revertAfterMinutes`; the default revert window is 330 minutes, overridable with `DEFAULT_REVERT_AFTER_MINUTES`). The configuration is stored in the database (`system_config`).

How it works:

- A sweep runs every 60 seconds over the main agent and every running sub-agent. It reads the pane, and acts only when the pane is idle.
- A usage-limit banner is one detection. A "model unavailable" message must be seen in two consecutive sweeps, so an error text quoted in a chat does not cause a switch. The "approaching usage limit" warning does not count as an exhausted quota.
- A downgrade is stored as a **persistent overlay** in `store/model-fallback-state.json` (per agent: `primary`, `current`, `downgradedAt`). The model resolvers, including `scripts/channels.sh` for the main agent, read the overlay first while it is active. Your own configuration (`MAIN_AGENT_MODEL` in `.env`, or the agent's `model` in `agent-config.json`) is never rewritten.
- A sub-agent is respawned with its conversation kept (`--continue`). The main agent is relaunched fresh, so its conversation is not preserved; the model swap is what matters there.
- The overlay survives a dashboard restart, so the revert still happens. After `revertAfterMinutes` without a limit, the agent returns to **its own configured model** (not the first model of the chain), and the overlay is removed.
- After any switch there is a 10 minute cooldown before a new downgrade, because a respawned pane can still show the old banner and would otherwise be walked down the whole chain within minutes.
- If the agent's configured model is changed to the very model the overlay pins, the overlay is dropped as stale at the next sweep.
- Changing an agent's model on purpose (dashboard, or `PUT /api/agents/<name>` with a `model` different from the configured one) clears its overlay, so your choice wins over an automatic downgrade. Saving a form that only repeats the unchanged model does not cancel an active downgrade.
- The agent summary (`GET /api/v1/agents`, `GET /api/v1/agents/<name>`) reports both models: `model` is the configured model, `fallback` is the active overlay (`{ primary, current, downgradedAt }`, or `null`), and `effectiveModel` is what the agent launches with (the fallback model while an overlay is active). The dashboard model selector holds `model` and shows a `fallback active: <model>` marker; saving it unchanged sends no request and does not restart the agent, so the overlay stays. A client that builds its own model picker must use `model` as the picker value. Sending `effectiveModel` or the live model back unchanged would be read as an operator change and drop the overlay.
- **Switching the feature off** only forbids new downgrades. The sweep still visits every agent that carries an overlay (and only those) and reverts it through the same path as with the feature on: once `revertAfterMinutes` has passed since `downgradedAt`, the overlay is cleared first, then the session is restarted (a sub-agent with `--continue`, the main agent relaunched fresh), and the overlay is put back if the restart fails. The pane must be readable and idle, otherwise the revert waits for a later sweep. With the feature off the usage-limit and model-unavailable detections are not evaluated, so a banner in the pane cannot delay the revert, and the 10 minute cooldown (which only guards new downgrades) does not apply. Because the sweep runs every 60 seconds (the first one 50 seconds after the dashboard starts), a due revert happens within about a minute. An agent that is not running when its overlay is due just loses the overlay without a restart, so its next start uses the configured model; this also happens with the feature on. To release an agent sooner, delete its entry from `store/model-fallback-state.json` and restart it.
- The main agent's launcher `scripts/channels.sh` reads the overlay with `jq`. It needs `jq` on the `PATH`, and it ignores an overlay value that is not a plain model id (letters, digits, `.`, `_`, `:`, `/`, `-`, brackets, at most 128 characters), because the value is placed into the launch command. In both cases the main agent launches on `MAIN_AGENT_MODEL` or the model in `.claude/settings.json`, as if there were no overlay.
- `scripts/channels.sh` does not check whether the overlay is due for a revert. A main agent that is respawned (for example by the watchdog) before the next model-fallback sweep therefore launches on the overlay model even if its revert time has passed, and stays there until the next sweep reverts it (the sweep runs every 60 seconds).

## Context restart gate

The context restart gate keeps long sessions healthy without cutting work in flight. When an agent's context grows past a token threshold it sends a soft `/clear`, so the SessionStart hooks can carry the agent into a fresh session, but only when nothing is in flight. It uses no model tokens: every check is a database query, a file read, or a pane/process snapshot.

It is opt-in per agent (disabled by default). The per-agent settings live in the `agent_settings` table (key `context_restart_gate`) and the run state in the `agent_state` table; there is no HTTP route for them. Defaults: threshold 400000 tokens, stale cutoff 2 hours, re-check every 5 minutes, persistent-block alert after 2 hours, forced `/clear` after 4 hours of block.

The gate is fail-closed: a signal it cannot measure blocks the restart. It blocks while any of these holds: the pane is not confirmed idle or shows a usage-limit banner, the hard context guard is managing the session, the claude process has live children (Task-tool subagents, background shell commands), the agent has dispatched messages still awaiting a result, the last inbound channel message has no later reply, or a structured task state is in progress. A gate that stays blocked for hours raises an alert, and past the forced-restart window, with nothing in flight and the pane idle, it sends the `/clear` anyway.

Signals that no longer describe live work are ignored, so a gate cannot stay shut on stale data:

- An unanswered inbound message older than the stale cutoff counts as abandoned, like a dispatched message of the same age.
- Completion reports (`[Eredmény]` messages) and a sub-agent's messages to the main agent (status reports, replies) are not counted as pending outbound, because no result ever comes back for them. The main agent's own outbound messages are real delegation and still count.
- A blocking streak that began before the current session started is discarded: a restarted agent does not inherit the old session's block clock, alert or forced-restart eligibility.
- The context size is measured from the **active** session's transcript only. A transcript last written before the session started belongs to the previous session; a new session with no transcript yet counts as 0 tokens, not as the old session's size.

## Backup and restore

### Running a backup

```bash
bash scripts/backup.sh
```

Archives go to `backups/` (`claudeclaw-YYYYMMDD-HHMMSS.tar.gz`) with a SHA-256 sidecar file (`.sha256`). When a vault exists, the vault master key is written to a separate `claudeclaw-YYYYMMDD-HHMMSS.vault-key` file (mode 0600) -- see below.

**Retention:** the most recent 30 archives are kept (default). Override:

```bash
BACKUP_KEEP=14 bash scripts/backup.sh
```

The installer seeds the `nightly-backup` task, which runs the script every day at 03:00. It is a `type: command` task (see F07, "Command tasks"): it runs without an agent session, and with `failThreshold: 1` the first failure sends a Telegram alert.

### Archive contents

The archive has two groups:

**`repo/` group** (relative to the project root):
- **not the database:** the data lives in PostgreSQL, its restore point is the PostgreSQL dump (see "Backup and restore on a PostgreSQL install"); the `api_tokens` rows are part of it
- `store/vault.json` — the *encrypted* secret vault (the key is not in the archive)
- `.env` — main configuration
- `agents/*/CLAUDE.md`, `SOUL.md`, `.mcp.json` — agent identities
- `agents/*/.claude/channels/*/` — per-agent channel configuration
- `agents/*/memory/` — per-agent memory directory

**`home/` group** (relative to `$HOME`):
- `.claude/skills/` — skill library
- `.claude/scheduled-tasks/` — file-based scheduled tasks
- `.claude/projects/*/memory/` — auto-memory of the main agent, workers and sub-agents (their `projects` dirs are symlinks to this one shared location, so it is stored once)
- `.claude/channels/*/` — channel tokens and pairing state
- `Library/LaunchAgents/com.<agent-id>.*.plist` — launchd jobs (macOS)

**Not in the archive, on purpose:** the per-agent token files (`agents/<agent>/.agent-token`), the main agent's `.agent-token` in the project root, `store/.operator-token` and the shared dashboard token file `store/.dashboard-token` (an archived shared token would bring a rotated-away token back to life). They are re-issued or rotated after a restore. The short-lived provider key files under `store/runtime-secrets` are never archived either.

### Vault master key

`store/vault.json` is encrypted; the master key lives in the macOS Keychain (item `com.marveen.vault` / `master-key`) or, as a fallback, in `store/.vault-key`. The key is deliberately **not** in the archive: anyone holding the archive and the key can decrypt the vault. `backup.sh` writes it to `backups/claudeclaw-YYYYMMDD-HHMMSS.vault-key` (0600). **Store that file somewhere other than the archive** (a different disk or a password manager). If no key can be found at backup time, the backup still completes and prints a warning -- the vault in that archive cannot be decrypted. To restore the key: copy the file to `store/.vault-key` (`chmod 600`), or import it into the Keychain without putting the key on a command line (arguments are visible to other processes via `ps`): run `security add-generic-password -U -s com.marveen.vault -a master-key -w` with `-w` as the last option and no value, and paste the key when it prompts.

`scripts/verify-restore.sh <archive>` checks the files of an archive: checksum, gzip and tar integrity, the `MANIFEST.txt` with its `database: not included` line, no vault key and no agent, operator or shared dashboard token file inside, and a warning when `vault.json` is archived but the `.vault-key` sidecar is not next to it. It ends with the token steps below. It takes no option (an option is a usage error) and it says nothing about the data: that is proven by `scripts/pg-restore-drill.sh` (below). An archive made by an older build that holds a SQLite database ends `NOT VERIFIED` with exit 3; check it with the `last-sqlite-build` tag.

### Restore

```bash
# 1. Inspect
tar -tzf backups/claudeclaw-20260101-120000.tar.gz | head -20

# 2. Extract to a temporary directory first
mkdir /tmp/restore
tar -xpzf backups/claudeclaw-20260101-120000.tar.gz -C /tmp/restore

# 3. Copy back to project root and home
cp -a /tmp/restore/repo/. ./
cp -a /tmp/restore/home/. ~/
```

> The `-p` (preserve modes) flag ensures `0600` token files remain owner-readable after restore.

### After a restore: API tokens

Every agent signs its dashboard calls with its own token file, and the operator scripts use `store/.operator-token`; neither is in the archive, so a restored install has agents that cannot call the API until the files are re-issued. There is no shared-token fallback: an agent whose own token is missing gets no answer from the wrapper (`agent-api.sh` exits 3, `agent_token.py` and `agent-api.mjs` report source `none`) and sends no request. The shared dashboard token (`store/.dashboard-token`) is kept out of the archive too, but the database rows are in it, so rotate it as well: the archive may predate an earlier rotation, and a restore must not bring a replaced shared token back. Run the token steps **before** the dashboard and the agents start (steps 2 to 5 work with the dashboard stopped: they talk to the database directly):

```bash
# 1. extract the archive and copy it back (see "Restore"), then restore the vault key
# 2. re-issue the token files; an already valid file is kept, a file the database does not know is replaced
npm run agent-tokens -- issue
npm run agent-tokens -- issue-operator
# 3. rotate the shared token, always: it mints a new one, writes it to store/.dashboard-token and revokes
#    the restored row, so the old value is refused (401, counted as shared_token_refused). It refuses to
#    run while DASHBOARD_TOKEN is set in .env or the environment (the variable overrides the file).
#    A browser that still holds the old token (?token= link) has to be enrolled again with
#    `npm run dashboard-url`.
npm run agent-tokens -- rotate-shared
# 4. check every file against the database
npm run agent-tokens -- check
bash scripts/doctor.sh
# 5. only now start the dashboard and the agents
```

`agent-tokens` connects with the install's PostgreSQL URL as the application role (no migrate URL, no owner credential, no schema change) and runs the whole command as one system job, because the token table is under row-level security and a run without that context would see no rows. Exit codes: 0 ok, 1 failed, 2 usage. Each run writes one info line to stderr (backend, command, number of active tokens seen; no token, no name, no hash): "seen 0" on an install that has tokens means the run was blind, and `issue` must not be trusted then. The write verbs (`issue`, `issue-operator`, `rotate-shared`, `revoke`) are the owner's: the auth-admin gate refuses them in an agent session, and only `check` passes (`list` prints every tenant's token ids and names: run it on the machine); run the write verbs yourself on the machine. Every write leaves one row in the config journal (actor `cli`, the agent id, `operator` or `shared`, never a token).
`agent-tokens issue-operator` is also what the operator scripts (`fleet-safe-start`, `pre-pr-review`, `settings-verify`, `doctor.sh` and the like) tell you to run when `store/.operator-token` is missing: they take no other token.

`agent-tokens check` is read-only and never prints a token. One line per file, `subject  status  role  path`, exit code 1 when anything is not `ok`:

| Status | Meaning | Fix |
|--------|---------|-----|
| `ok` | the file holds a token the database accepts for that subject | none |
| `missing` | no file, or an empty one | `agent-tokens -- issue` (`issue-operator` for the operator) |
| `unknown_hash` | the database has never seen this token (an older database under newer files, or the reverse) | `issue` replaces it |
| `revoked` | the token was revoked or has expired | `issue` replaces it |
| `wrong_role` | the file holds a valid token of another subject or role | `issue` replaces it |
| `multiple_active` | the file token is valid, but its name has more than one active row (a fifth column names the token name and the count); the other rows belong to nobody | `issue --rotate` (`issue-operator --rotate`): a plain `issue` keeps the valid file and leaves the extra rows |
| `shared_mismatch` | `store/.dashboard-token` does not hash to the active `dashboard` row | `rotate-shared` (step 3) |
| `shared_in_env` | `DASHBOARD_TOKEN` is set in `.env` or the environment; the archive carries `.env`, and the variable overrides the token file | remove it from `.env`, then `rotate-shared` |

`doctor.sh` runs the same check in its "Agent tokens" section. A missing or stale agent or operator token is a FAIL there (not a warning): nothing falls back to the shared token any more.

### After a restore: regenerate the skill files

The skills database is the source of truth; the `SKILL.md` files and their `scripts/`, `references/` companions under `~/.claude/skills/` and `agents/*/.claude/skills/` are a cache generated from it (the archive still contains `.claude/skills`, so a full restore brings them back too). When the database was restored without the files, or the files are older than the database:

```bash
# 1. List what the DB has but the disk lacks (skills, companion files, tenant copies); exit 1 if anything
npx tsx scripts/regen-skills.ts --check

# 2. Write everything from the DB (fleet + agent-local skills, companion files, tenant skills under the tenants' own agents)
npx tsx scripts/regen-skills.ts --force
```

The command (`regen-skills`) connects with the application role from `MARVEEN_PG_URL` (no migration, no owner credential), counts and reads the skills of every tenant, writes files only and no database row, names in its gap lists only the global skills and the default tenant's items (the items of other tenants are counted as `N item(s) of other tenants (not listed)`; the dashboard shows which skills, per tenant), and its first stderr line says the backend and how many skills it saw (a run that saw fewer than the database holds is the thing to look for). `scripts/install-seed-tenant.ts` and `scripts/materialize-skills.ts` are SQLite-install tools: on a PostgreSQL install they print one line and exit 1 (the default tenant's main agent follows `MAIN_AGENT_ID` of the `.env`; no installer step and no admin route sets `tenants.main_agent_id`). Without a PostgreSQL URL they refuse too, with exit 78, before they import anything. The dashboard does the same as step 2 at every start unless `SKILL_SQL_REGEN=0`; with the switch off it logs a `Skills exist in the DB but their files are missing` warning instead. A file that differs from its DB row is restored from the row (with a warning), so a hand-edited file that never reached the DB is overwritten: save it first if it matters.

Running agent sessions load their skills at start, so restart them afterwards (the loop covers the sub-agents; the main agent is restarted the same way with `POST /api/agents/<MAIN_AGENT_ID>/restart`, which goes through its channels service):

```bash
for a in $(bash scripts/agent-api.sh --token operator GET /api/agents | python3 -c 'import sys,json; print(" ".join(x["name"] for x in json.load(sys.stdin)))'); do
  bash scripts/agent-api.sh --token operator POST "/api/agents/$a/restart"; echo " $a"
done
```

### SHA-256 verification

```bash
# macOS
shasum -a 256 -c backups/claudeclaw-20260101-120000.sha256

# Linux
sha256sum -c backups/claudeclaw-20260101-120000.sha256
```

## Logs

The launchd agents (macOS) and the systemd user units (Linux) that the installers create write the same four files
under the install directory (older macOS installs may log the dashboard to
`~/Library/Logs/com.<agent-id>.dashboard.{out,err}.log` instead):

| file | content |
|---|---|
| `store/dashboard.log`, `store/dashboard.error.log` | the dashboard's stdout and stderr |
| `store/channels.log`, `store/channels.error.log` | the channels service's stdout and stderr |

Run these in the install directory:

```bash
tail -n 100 store/dashboard.log store/dashboard.error.log
tail -n 100 store/channels.log store/channels.error.log

# Follow live
tail -f store/dashboard.log
```

On Linux `journalctl --user -u marveen-dashboard` (or `marveen-channels`) shows only the service manager's own
messages (start, stop, restart), not what the process printed. Size limits and archives: `docs/log-rotation.md`.

### Secrets in the process log

The dashboard's own log (`src/logger.ts`) masks credentials before a line is written: field names such as `token`, `apiKey`, `authorization`, `password` and this install's own names (`agent_token`, `dashboard_token`, `session_token`, `device_key`, `bot_token`, ...) at any depth of a logged object, a child logger's bindings (also those added later with `setBindings()`) and an `Error` (message, stack, cause); and in free text `Bearer <token>`, `name=value` and `"name":"value"` for the same names, plus known token shapes (device key `mvdk_`, `sk-ant-`, OpenAI `sk-`, GitHub, Slack, Google API key, Telegram bot token, JWT, `vault:<id>`). A masked value reads `[REDACTED]`. The OTLP log export still receives every call.

A redactor is a safety net, not a guarantee; keep secrets out of log calls. Known limits:

- A fleet agent token is 64 hex characters, indistinguishable from a SHA-256, so it is masked next to its name or `Bearer`, never bare.
- Other token shapes (cloud access keys, Stripe, npm) and other `Authorization` schemes (Digest, Negotiate, AWS4-HMAC) are not recognised; `Basic` only in the `Authorization: Basic <base64>` shape.
- A `name=value` value stops at whitespace, `&`, `#`, quotes, brackets, comma and semicolon.
- Class instances inside a logged object (`URL`, `Map`, `Set`) are left to pino; a secret inside one is not found. An object nested deeper than 10 levels is logged as `[MaxDepth]`, and a `%j` argument that cannot be stringified as `[Circular]` (nothing leaks, the line is less detailed).
- A secret split across several log calls, or in an encoding other than plain text, is not recognised.
- Only this process log is covered, not hook logs, scripts or tmux output.

Cost, measured on one development machine (macOS, Node 22, null destination, median of 7 runs of 100,000 calls): a plain message goes from about 0.4 to 1.6 microseconds per call, an object with a message from about 1.0 to 8.6 (nested three levels: 1.5 to 12.2), a logged `Error` from about 31 to 49, and a call below the log level is unchanged (about 20 nanoseconds). Of the 10.8 microsecond increase on the nested object, the field-name redaction is about 4.0, the message hook 0.8 and the object walk 5.5. A thousand object lines per second is about one percent of a core.

### Secrets on a command line

An argument of a running process is readable by every local user (`ps -ww`). A script that calls an outside API therefore hands the secret to curl as a config on stdin, with the helpers in `scripts/lib/curl-tok.sh` (source it, no install step):

```bash
. "$INSTALL_DIR/scripts/lib/curl-tok.sh"
curl_tok "$TOKEN" -s "$URL"                                        # the token as a Bearer header, on stdin
curl_hdr 'x-goog-api-key' "$KEY" -s "$URL"                          # any one secret header
curl_tok_url "$BOT" 'https://api.telegram.org/bot@TOKEN@/getMe' -s  # the secret is part of the URL
```

A body must come from `-d "$text"` (not secret) or `--data-binary @file`, because stdin belongs to the config. A value with a double quote, a backslash or a line break is refused (return code 2, nothing sent). `scripts/set-bot-menu.sh`, `scripts/smoke-test-slack-channel.sh` and `scripts/pre-pr-review.sh` use them. `scripts/__tests__/curl-tok.test.sh` (Shell tests in CI) proves with a live `ps` probe that the secret is not in the process list, and holds a ratchet: no shell script may build a Bearer header, a `bot<token>` URL or a `?key=` query on the command line, except the legacy rows listed in the test, which can only be lowered. Not covered: scripts in other languages, and the legacy rows (the Telegram notifiers and the installers still send the bot token in the URL).

`scripts/pre-pr-review.sh` sends the diff to ChatGPT and Gemini, so the diff goes through the secret gate first (`scripts/secret-gate.ts --outbound <base>...<head>`, the detectors of the pre-commit hook and CI, run over the diff text of every changed file, removed lines included). A secret shape, a denied path (evidence or transcript directories) or channel material stops it: nothing is sent and the script exits 1. The gate prints where, never what.

### Update log

```bash
cat store/update.log
cat store/update.last-result  # JSON: status, phase, old/new version
```

## Disk space guard

`scripts/disk-space-guard.sh` can run as a timer: when free disk space drops below a threshold it sends a notification and optionally pauses database writes. The threshold is configurable in `.env` or on the dashboard Settings page.

## File permissions and encryption

Sensitive files and their permissions:

| File | Permission | Contents |
|------|-----------|---------|
| `.env` | `0600` | Bot tokens, auth key |
| `store/.dashboard-token` | `0600` | Shared dashboard Bearer token |
| `store/.operator-token` | `0600` | The operator's own admin token |
| `agents/<id>/.agent-token`, `.agent-token` (main agent) | `0600` | The agent's own API token |
| `store/.claude-oauth-token` | `0600` | Fleet OAuth token |
| `~/.claude/channels/*/.env` | `0600` | Channel bot tokens |
| `~/.claude/channels/*/access.json` | `0644` | Pairing state (not sensitive) |

Vault secrets are stored encrypted in the database — actual values are never written to plaintext files (see F02 Configuration, Vault section).

**Network exposure:** by default the dashboard binds to loopback only (`WEB_HOST=127.0.0.1`). If you expose it to the network (`WEB_HOST=0.0.0.0`), set a strong Bearer token and place it behind a reverse proxy with HTTPS.

## Multi-node

Each machine running the system is an independent installation — there is no distributed database. Separate fleet instances on different machines can be linked through **Federation** (see F06 Fleet), which provides reliable message exchange between two instances without sharing a database.

---

*Previous: [F02 Configuration](F02-configuration.md)*
*Next: F04 Channel configuration (coming soon)*

## Backup and restore on a PostgreSQL install

The files are in the archive, the data is in the nightly PostgreSQL dump. With a PostgreSQL URL configured (the mount, the
environment, the `.env` file, or the marker `MARVEEN_PG_CONFIGURED=1` that the app sets at start):

- `backup.sh` writes the archive and, in the same run, the database dump `marveen-<stamp>.dump` with its
  `marveen-<stamp>.dump.sha256` beside it (same stamp, same `BACKUP_KEEP` count). The restore drill
  (`scripts/pg-restore-drill.sh`) takes the newest dump from `~/pg-backups` or from the backups directory, whichever is
  newer; `PG_DRILL_DUMP_DIR` still overrides both. The dashboard backup list shows the dump beside each archive (name and size, or none).
  Deleting an archive there also deletes its dump and the dump's sidecar, and nothing else: only the exact
  `marveen-<stamp>.dump` and `marveen-<stamp>.dump.sha256` names are removed, never anything outside `backups/`. If a
  removal fails part-way, the answer is HTTP 500 `internal_error` with the files still present in `remaining`.
- Timeout: the `nightly-backup` task allows 20 minutes (`timeoutMs` 1200000). The dump's own limit is 900 s
  (`PG_DUMP_TIMEOUT_SECS`), so a slow dump fails with its own message before the task is killed. An install that already
  has the task keeps its old 120 s limit until it is updated: `PUT /api/schedules/nightly-backup` with
  `timeout_ms` 1200000 (a deploy step, the schedule is not changed by the code). The `MANIFEST.txt` still says
  `database: not included`, because the database is not in the archive; the dump is its own file. The dump is verified
  with `pg_restore -l` before it gets its final name (scripts/pg-restore-point.sh). If the dump cannot be made (no
  backup role passfile, a version mismatch, the server unreachable), the archive is still written, the run exits 4 with
  `NO DATABASE DUMP` and the reason, and nothing is pruned in that run.
- Copies made elsewhere are the owner's job and are outside this system. Keep the vault key file that `backup.sh` writes
  beside the archive in a separate place, not with the archive: without it the vault in the archive cannot be opened.
- Retiring the separate nightly dump: once `backup.sh` has produced a dump on this install and a run has passed, disable
  the old `nightly-pg-dump` schedule so there is one dump, not two. The files already in `~/pg-backups` are not deleted
  by this change.
- `verify-restore.sh` checks the archive for everything except the database and says so (`[SKIP] database not in this
  archive`). A pass means the files are intact, nothing about the data.
- Without a PostgreSQL configuration, an install that still holds `store/claudeclaw.db` is refused by `backup.sh` (exit 2)
  and `pre-modify-backup.sh` (exit 1) before anything is written or pruned: use the `last-sqlite-build` tag there.
- Restore order: the files of the archive, then the PostgreSQL dump, then the token steps below.
- **The PostgreSQL install marker** `store/.pg-installed` is written once by the first PostgreSQL boot and never rewritten. The
  shell tools and the hooks read it as a fact that the install is PostgreSQL, even when the URL is lost from the `.env`. Nothing
  deletes it automatically. A backup of a PostgreSQL install archives the marker, so a restore comes up marked.

The detection rules are in `scripts/pg-configured.sh`, which `backup.sh` and `pre-modify-backup.sh` source: one copy of the
function, so the scripts cannot drift apart. A `.env` that cannot be read while the marker is set counts as PostgreSQL. The shell tools and the hooks look for the marker in both places: `<install>/store`, and the store named by `MARVEEN_STORE_DIR` when that variable is set (either place counts). The app reads only its own store, so an isolated instance (its own `MARVEEN_STORE_DIR`) sees the live install's marker in the shell and the hooks, not in its own store.

After a PostgreSQL dump is restored and the files of the archive are back, the token files need four steps (see "After a restore: API tokens"), run by the operator on the machine, before the dashboard and the agents start: `npm run agent-tokens -- issue`, `issue-operator`, `rotate-shared`, then `check` and `scripts/doctor.sh`. They work on PostgreSQL. An old archive that holds a SQLite database ends `NOT VERIFIED` (exit 3) and its token row is not compared: `rotate-shared` is required there too.

### The weekly restore drill on PostgreSQL

`scripts/pg-restore-drill.sh` proves that the newest nightly dump (`~/pg-backups/marveen-<date>-<time>.dump`) restores. It
fails when there is no dump, when the newest is older than 36 hours or does not match its `.sha256` sidecar, or when
`pg_restore` cannot read it. Otherwise it creates the throwaway database `marveen_drill_<stamp>_<pid>` as the dedicated `marveen_drill` role (not the owner role),
restores the dump into it, compares the row counts of nine key tables (`memories`, `kanban_cards`, `workspace_docs`,
`schedules`, `dashboard_users`, `agent_messages`, `tenants`, `system_config`, `conversation_log`) with the live database
and drops the throwaway database again, whatever happened. The last line is one summary line, the exit code is 0 or 1.
Nothing is restored over the live database, which is only read.

Before it creates anything the script also checks that the backup role can reach the template database, which only works
when the database field of `~/.pgpass-marveen-backup` is `*` (the throwaway name changes every run); it says so when not.
A run that is killed (SIGKILL on a timeout) skips the clean-up, so each run first drops throwaway databases of the drill
role that are older than 24 hours (the summary line says how many); the details are in `docs/pg-provisioning.md`.

The comparison rule (both sides counted through the backup role, which bypasses row-level security; the restored copy is
restored with `--no-owner --no-acl` and the script grants the backup role SELECT on it, as the drill role, right after the
restore; the live database moves by the hours since the dump, in BOTH directions: it grows, and retention jobs such as the
workspace-docs TTL sweeper legitimately delete rows): a restored table with no rows while live has some FAIL, and so does a live table
with no rows while the restored copy has some (a wipe, or the backup role cannot see the rows), whatever the tolerance; the difference
between live and restored, in either direction, above `max(2 rows, 10 percent of the restored rows)` FAIL (`PG_DRILL_TOL_ABS`,
`PG_DRILL_TOL_PCT`; "live is ahead of restored by more than ..." or "live shrank: restored R > live L by more than ...").
A table that differs but stays inside the tolerance is OK and is named in the summary line, live minus restored:
`-- drift: workspace_docs -7, memories +2`.

Credentials are read from `PGPASSFILE` files, never from a command line: `~/.pgpass-marveen-backup` (the nightly dump's) and
`~/.pgpass-marveen-drill` (mode 0600, one line `127.0.0.1:5432:*:marveen_drill:<drill-password>`). The one-time database
setup is in `docs/pg-provisioning.md` ("The weekly restore drill"); the script checks every item before it creates anything and
names the missing one.

Schedule (a command task, Sunday 03:45, 15 minutes after the old SQLite drill's slot): create it through the dashboard
(`PUT /api/schedules/weekly-pg-restore-drill`, see the `dashboard-schedule-crud` recipe), not in the table:

```json
{
  "type": "command",
  "schedule": "45 3 * * 0",
  "agent": "<main-agent-id>",
  "enabled": true,
  "command": "bash '/path/to/marveen/scripts/pg-restore-drill.sh'",
  "timeoutMs": 900000,
  "failThreshold": 1,
  "description": "Weekly PostgreSQL restore drill, Sunday 03:45 (no LLM): restores the newest nightly dump into a throwaway database, compares nine key tables with the live database, drops it again. Non-zero exit alerts."
}
```

An upgraded install may still hold a task that runs the removed `restore-drill.sh` (the old seeded
`weekly-restore-drill`). Delete it only if its command still names `restore-drill.sh`; a task of that name that runs
`pg-restore-drill.sh` stays. This drill (`docs/pg-provisioning.md`, "The weekly restore drill") replaces the removed one.
Run it by hand first: `bash scripts/pg-restore-drill.sh`.
