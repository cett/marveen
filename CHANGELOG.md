# Changelog

All notable changes to this project are documented in this file.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), SemVer.

API changes are labelled **[API]** so they can be found at a glance.
Generate/update [Unreleased]: `npm run changelog`
Extract a version for release: `npm run release-notes -- <version>`

## [Unreleased]

<!-- changelog-auto-sha: 599467eb6847b0ed33b4e27dc58b2a514efe1575 -->

### Fresh installs

- The installers issue the access tokens of the main agent and the operator, so a new install has a login link, and they warn when the backup password file is missing.
- A first install without a bot token runs the main agent without a channel instead of restarting the service over and over; it connects once a token is added. Existing installs are not affected.
- The main session gets past the folder-trust question of newer Claude Code versions, which starts on "No, exit": the trust of the install folder is recorded before the start, and the startup guard answers the question if it still appears. Nothing is typed into a session while a question is open.
- The restart back-off counts quick exits, not lines of `channels-failures.log`.
- Linux: the morning timer is started, not only enabled, and `zstd` is installed with the other prerequisites.
- Linux: an installer run from outside the repository clones into `~/fleetward`, and does not take over a checkout under another name.

### Changed

- **[API]** Backup archives are named `fleet-archive-<stamp>`. The backups endpoints list, verify and delete both the new and the older `claudeclaw-<stamp>` archives.
- A new install seeds three egress hosts instead of a long list; the operator adds the rest. Existing databases are not changed.
- **[API]** A pending skill proposal that the live skill has moved past (its text, description or companion files changed, or the skill was revoked or deleted) is closed automatically, in the same write that outran it: it is marked expired with the reason, its text is kept, and its submitting agent gets a notice asking for a resubmission when the change is still wanted (no notice when the skill was revoked or deleted). The pending list marks such a proposal as outdated, and it can only be rejected, not activated.
- **[API]** The recipient of the automatic done-card notice is the vault entry `done-notice-recipient`, no longer a constant in the code. `POST` / `DELETE /api/vault` accept this id only from a global admin logged in to the dashboard while `APPROVAL_HUMAN_ONLY_ENFORCE` is on; `GET`, bindings, allowlist and scan import refuse it for everyone, and the fleet export and import leave it out. After the upgrade the notifier is off (`DONE_NOTICE_OFF_NO_RECIPIENT`) until the owner saves the entry on the Vault page.

### The changelog starts here

Earlier entries are in the git history of this file.

### Environment variables: `FLEET_` names only

- **Breaking.** The application, the scripts and the installers read the `FLEET_` names only. The former `MARVEEN_` names are ignored, without a warning or a refusal at start. Rename every such key before updating: in `.env`, secret mount file names, launchd plists, systemd units, the env blocks of settings and MCP files, shell start files and command schedules.
- The gates and hooks read the same `FLEET_` names. Their decisions do not change, and a former name no longer grants or exempts anything.
- **Breaking.** The default database (`fleet`), the database roles (`fleet_owner`, `fleet_app`, `fleet_backup`, `fleet_drill`), the passfile names and the dump prefix (`fleet-`) are new, and the migration chain is one baseline. Dumps with the former prefix are neither listed nor deleted.
- **Breaking.** The main agent's default id is `fleetward`. An install that has `MAIN_AGENT_ID` in `.env` keeps its id; one that does not must add its current id before updating.

### Upgrade-only code removed

- The helper installers (keepalive probe, channel coordinator, channel watchdog) no longer remove a job under the old fixed label `com.marveen.<helper>`. If your install has another `SERVICE_ID` and still runs such a job, remove it by hand **before** updating, or the helper can run twice: `launchctl bootout gui/$(id -u)/<old-label>`, then delete `~/Library/LaunchAgents/<old-label>.plist`.
- The same holds for `npm run setup` and a service under the former `claudeclaw` name (`com.claudeclaw.app`, or the `claudeclaw` systemd user unit): it is no longer retired, and `status` no longer counts it.

### Telemetry signal names

- **[API]** The OpenTelemetry signal names move from the `marveen.` prefix to `fleet.`, in one switch, with no old names emitted alongside. The metric names, span attributes and log event names change; the resource identity from the earlier change is unchanged. Old -> new:
  - metrics: `marveen.otel.export.failures` -> `fleet.otel.export.failures`, `marveen.otel.export.rejected` -> `fleet.otel.export.rejected`, `marveen.gate.decisions` -> `fleet.gate.decisions`, `marveen.schedule.runs` -> `fleet.schedule.runs`, `marveen.schedule.run.duration` -> `fleet.schedule.run.duration`, `marveen.log.dropped` -> `fleet.log.dropped`, `marveen.gen_ai.client.token.usage.other` -> `fleet.gen_ai.client.token.usage.other`, `marveen.agent_messages.*` -> `fleet.agent_messages.*`, `marveen.channel.*` -> `fleet.channel.*`, `marveen.kanban.card.moved` -> `fleet.kanban.card.moved`
  - span and log attributes: `marveen.agent.id` -> `fleet.agent.id`, `marveen.tenant.id` -> `fleet.tenant.id`, `marveen.actor.hash` -> `fleet.actor.hash`, `marveen.gate`, `marveen.gate.decision`, `marveen.gate.reason` -> `fleet.gate*`, `marveen.mcp.server` -> `fleet.mcp.server`, `marveen.mcp.tool` -> `fleet.mcp.tool`, `marveen.token.type` -> `fleet.token.type`, `marveen.duration.source` -> `fleet.duration.source`
  - log events and scopes: `marveen.audit` -> `fleet.audit`, `marveen.app` -> `fleet.app`, `marveen.app.log` -> `fleet.app.log`, `marveen.approval.<event>` -> `fleet.approval.<event>`, `marveen.rbac.<decision>` -> `fleet.rbac.<decision>`, `marveen.hook.<verdict>` -> `fleet.hook.<verdict>`, `marveen.blackboard.<status>` -> `fleet.blackboard.<status>`, `marveen.config.changed` -> `fleet.config.changed`, `marveen.audit.<entity>.<action>` -> `fleet.audit.<entity>.<action>`
- Dashboards, alerts or a collector filter that match the old names must be moved to the new ones. A rename rule in the collector is the bridge if the change cannot be made at once.
- Rows already stored with the former duration attribute (`marveen.duration.source`, written by the context watchdog hook) stay readable for the 30-day retention and are exported as `fleet.duration.source`. The hook writes the new name; the read alias covers the stored rows.

### Guides

- The installation and operations guide is merged into the user guide: its eight chapters are now `docs/user-guide/{en,hu}/19-26-*.md`, numbered on from chapter 18, and the dashboard help lists them in their own group. The old `#help/fork-guide/...` and `/api/docs/fork-guide/...` addresses are gone and the API answers them with `400` (invalid doc path).

### Repo cleanup

- Removed unused scripts, configs and assets (manual helpers, the gitnexus autorebuild helper, `knip.json`, a gallery page, the memory heartbeat meta-template), the one-off migration and backfill tools, and the Windows installer (`install-windows.ps1`, WSL2 path, not supported). The dashboard no longer copies the `reggeli-napindito` task at its start; an existing install keeps its live task.
- Personal references in kept files replaced with neutral examples (hook-policy text, OpenAPI example, dream-engine skill, memory-link task config, operator guide). The ignore list uses `private-*` examples for private document names: local files with the old names now show up as untracked.
- The OpenAPI example for the messages endpoint uses a neutral text; no API behaviour changed.

### Optional mail and document connectors

- Removed `scripts/support-mail/` (IMAP/SMTP tooling for one install's support mailbox). An install that used it must copy the folder out of the checkout **before** updating: the update deletes the tracked files. The send gates match on the program name, so a copy kept elsewhere stays gated.
- Microsoft 365 mail and Google Docs are optional connectors: each is off until its credential file exists, says so in one line, and has a setup guide (`docs/m365-mail.md`, `docs/google-docs.md`).
- `gdocs.py auth-exchange` no longer prints the token response when the exchange fails, and it creates the token file owner-only.

### Running API deprecations

- **[API]** The legacy alias `/api/<resource>` is deprecated; use `/api/v1/<resource>`. Sunset: 2027-12-31. Responses carry the RFC 8594 `Deprecation` and `Sunset` headers. The alias is still served (see `docs/api-deprecation-policy.md`).
- **[API]** The former main agent routes `/api/marveen` and `/api/v1/marveen` (with everything under them) are deprecated; use `/api/v1/main-agent`. Sunset: 2027-12-31.
- **[API]** On `GET /api/v1/memories` the `agent_id` query parameter is deprecated; use `agent`.
- **[API]** On `POST /api/v1/memories` the `tier` body field is deprecated; use `category`.

### Disabled tenants and users lose access

- **[Security]** **[API]** Disabling a tenant now suspends its access: its API tokens, fleet agent tokens (the tenant's main agent included), browser sessions, logins and device keys assigned to it are refused (401), in RBAC shadow mode too. Nothing is revoked: the same credentials work again once the tenant is re-enabled. A credential that names a tenant without a row is refused as well.
- **[Security]** **[API]** The scheduler runs nothing for a disabled tenant: no cron run, no queued retry and no manual run (409 `tenant_disabled`), command tasks included.
- **[Security]** The browser session of a disabled, deleted or re-created dashboard user is refused. Disabling or deleting a user signs it out. Before this, such a session kept reading the `default` tenant, and after a user was re-created under the same name it acted as the new account.
- **[Security]** A password set by an admin (`PATCH /api/v1/admin/users/:id`) signs the user out of every browser session. An admin who changes their own password keeps the session they act from.
- **[Security]** The open pane stream and fleet live stream end as soon as the caller would no longer be let in: a disabled tenant, a revoked browser session or a disabled or deleted user, a revoked or expired API token or device key. An open stream does not keep its session alive.
- **[Security]** **[API]** The fleet's main agent is no longer refused when the only tenant it was enabled for is disabled.
- **[Security]** **[API]** A fleet agent that is switched off for its tenants is refused (401) instead of working in `default`. Nothing is revoked: it gets back in when it is switched on again, or when it is enabled for `default`. New requests are refused; a live pane view it already has open stays open until it is closed. A fleet agent you lent to a tenant and then removed needs that `default` row. Before updating, check for agents whose only assignments are switched off.
- **[Security]** **[API]** Deleting a tenant now revokes the fleet agent tokens of the agents it leaves without any tenant (its own agents and its main agent). Before this, such a token fell back to the `default` tenant and could read and write its data. An agent that also serves another tenant, a fleet agent that never had one and the fleet's main agent keep their tokens. `npm run agent-tokens -- issue` still creates a new token for such an agent, which then works in `default` (or in the tenant it was assigned to since): run it only if that is what you want. Without an agent name the command issues for every agent, the revoked ones included.

### Alert on the weekly Claude quota

- The budget check now also watches the weekly Claude subscription quota and sends one message at 80% and one at 100% per period, with the local time of the reset. With more than one registered subscription the active one counts and the message names it. No alert goes out on data that is missing, older than six hours or about a period that has ended.
- The alerts of the token budgets say that they are about the monthly token budget.
- The seeded `budget-plafon-monitor` task is now a `command` task: it runs without a model, so a busy session does not skip it. An existing install keeps its old task until it is changed: `PUT /api/schedules/budget-plafon-monitor` with `type`, `command`, `timeoutMs`, `failThreshold` and `description` as in `seed-scheduled-tasks/budget-plafon-monitor/task-config.json`. That file has `{{INSTALL_DIR}}` in `command`, and the API does not fill it in: write the folder of your install there, for example `cd '/opt/fleetward' && node_modules/.bin/tsx scripts/with-config.ts budget-alert-check`. Then approve the change on the dashboard if it asks.

### The product is now called Fleetward

- The display name in `product.json` is `Fleetward`. `BOT_NAME` and `BRAND_NAME` in `.env` still go before it, so a configured name stays; an install without them shows the new name after the update.
- The installers take the product name and the repository URL from `product.json`, and the one-line install clones that repository's default branch. Running an installer again offers the configured `BOT_NAME` as the default, merges `.env` key by key and keeps a `BRAND_NAME` and `SERVICE_ID` that are already there. The macOS installer no longer stops at the configuration step.
- Running an installer again keeps the install's `MAIN_AGENT_ID`, so a changed name does not create a second set of data. The installer stops with a message on a bot name with a quote, apostrophe, angle bracket, ampersand, dollar sign, backtick, backslash or line break, and on a `MAIN_AGENT_ID` in `.env` that it does not accept (letters, digits, dash and underscore, starting with a letter or digit).
- Installing on Windows (WSL 2) does not work at the moment and is not supported.
- Internal rename, no behaviour change: the main agent's channel recovery functions and state in `src/web` now carry the `MainAgent` prefix (for example `resumeMainAgentSession`, `hardRestartMainAgentChannels`). The field names of the federation API are unchanged.
- The README, the banner and the documentation are renewed.

### Service names and installer leftovers

- Existing installs keep their service names. A fresh install whose bot name has no ASCII character now gets `fleetward` as its id instead of `marveen`; while `marveen` units are still installed, a lost `.env` keeps that id.
- The reference units in `scripts/systemd/` are renamed: `marveen-channels.service`, `marveen-host-watchdog.service` and `marveen-notify@.service` are now `fleetward-*`. Installed units are not touched. If you linked or copied one of these files by its old name, use the new one.
- **[Fix]** `start.sh`, `stop.sh` and `auth.sh` address the units that are installed (`SERVICE_ID`, else `MAIN_AGENT_ID`) instead of always `MAIN_AGENT_ID`, and fail with a message when there is none. `auth.sh` no longer reports a restart that did not happen: it saves the login, says so, and exits with 1. The backup also collects the `SERVICE_ID` launchd jobs.
- **[Fix]** On Linux `start.sh` exits with 1 when `systemctl --user start` fails, so `auth.sh` no longer reports that restart as done.
- **[Security]** The installers' auth probe no longer puts the Claude token or API key on a command line. A traced run (`bash -x`, `DEBUG=1`) no longer prints the typed token on macOS or the PostgreSQL URLs.
- **[Security]** A token typed into `install-linux.sh`, `install-macos.sh` or `scripts/auth.sh` (Claude token or API key, Telegram, Discord and Slack bot tokens) is no longer echoed while it is typed or pasted.
- **[Fix]** Running an installer again keeps a `CLAUDE.md` that has content. `./update.sh --regen-claudemd` fills in the chat id from `ALLOWED_CHAT_ID`.
- **[Fix]** Built-in skills are installed with their subfolders, so `fleet-helper/scripts/` is there. `./update.sh` adds a missing subfolder to a skill installed earlier; a subfolder that exists is left as it is.
- **[Security]** A traced run of an installer (`DEBUG=1`, `bash -x`) no longer prints the Telegram, Discord or Slack bot token.
- The installers and `update.sh` no longer look for the retired `seed-config/` folder. Broken links in the guides are fixed.
- The update checker's `User-Agent` is `fleetward-update-check`.

Test the service scripts after the update: `bash scripts/stop.sh && bash scripts/start.sh`.

### Plain renames: temporary folder prefixes and OpenTelemetry identity

- Temporary files and folders now start with `fleet-` instead of the former product prefix: the SSH key staging folders, the agent export, import and bundle folders, the MCP list working folder, and the SSH control-socket folder (`$XDG_RUNTIME_DIR/fleet-ssh`, or `/tmp/fleet-ssh-<uid>`). A control master started before the upgrade keeps its old socket until it expires; it is not reused.
- **[Ops]** The OpenTelemetry resource identity changed: `service.name` is `fleet-dashboard` for the dashboard process and `fleet-agent-<agent id>` for each agent, the instrumentation scope name is `fleet`, and `service.namespace` defaults to `fleet` when `OTEL_SERVICE_NAME` is empty. A dashboard or alert that filters on the old values needs the new ones. The signal names change too, see "Telemetry signal names".

### The installer re-run keeps the .env it already has

- **[Fix]** Both installers wrote `.env` from scratch on every run, so a re-run dropped the keys it did not set and could overwrite the bot token or the chat id with an empty value. The `.env` step now merges key by key: an existing value stays unless the run has a new one, a skipped pairing keeps the real chat id, and the file stays `0600`.
- **[Fix]** On macOS the Telegram and Discord steps called helpers that were not defined, so the installer stopped there. The helpers now live in `install-lang.sh`.
- **[Fix]** A re-run keeps `BRAND_NAME`, `SERVICE_ID` and `WEB_PORT` that the `.env` already has. `WEB_PORT` precedence: `--port` or the env var, then the `.env` value, then 3420. A value that is not a port number is refused with a message.
- **[Fix]** Under `DEBUG=1` the Linux installer no longer traces the Claude auth values.

### The main agent routes and browser storage drop the former product name

- **[API]** The main agent routes are now `/api/v1/main-agent` (and `/api/main-agent`). `/api/marveen` and everything under it stays as a deprecated alias with the `Deprecation` and `Sunset` headers, in both its versioned and unversioned form. The alias is rewritten before every gate, so both names share one authentication and permission verdict. Nothing is removed. Security level: unchanged.
- The dashboard stores its settings under `fleet.*` and the access token under `fleet-dashboard-token`. A value saved under the former key is still read; the first write moves it and removes the old key, and signing out removes both, so an old token cannot come back.
- An uploaded main agent avatar is written under the new file name; a file saved under the former name is still found.

### The legacy `/api/*` alias stays until the end of 2027

- **[API]** The Sunset date of the legacy `/api/<resource>` alias moves from 31 December 2026 to `Fri, 31 Dec 2027 23:59:59 GMT`: fleet scripts and skills still call it. Nothing is removed, and `/api/v1/<resource>` stays the canonical form.

### Remote-access and mail identifiers: new names written, old names still read

- Each device key added through Bridge pairing is written to `authorized_keys` with the comment `fleet-remote:<uuid>`. Keys enrolled earlier with `marveen-remote:<uuid>` still work: they can be revoked, and re-pairing the same device replaces them instead of adding a second line.
- Pairing bundles are still issued with the `marveen-remote/1` format tag, because the external Bridge app has not been confirmed to accept the new tag. The reader accepts both `marveen-remote/1` and `fleet-remote/1` and refuses any other tag.
- The federation block in `CLAUDE.md` is written between `FLEET-FEDERATION:` markers. An existing `MARVEEN-FEDERATION:` block is replaced in place, and an existing owner-policy anchor is not seeded a second time.
- The mail credentials file is read from `fleet-mail-ugyfelkod` when that file exists, otherwise from `marveen-mail-ugyfelkod`. `FLEET_MAIL_CREDS` overrides both. Only the existence of the file is checked to pick the path; its content is not read for that. The new file name is in `.gitignore` next to the old one.
- Revoking a key reads `authorized_keys` back after the write. If the line is still there, the revoke fails with an error and does not report success.

### Provider API keys stay out of the process list

- **[Security]** The API key of an agent with its own key, and the DeepSeek and OpenRouter keys, were part of the command line that starts the session, so every local user could read them in the process list. The key now goes through a 0600 file under `store/runtime-secrets`, which the starting shell reads and deletes. When the file is missing or empty the session does not start, with a message, instead of running without a key. Sessions already running keep their old command line until they are restarted. `backup.sh` never archives these files.

### A scheduled prompt stuck in the input box is no longer lost

- **[Fix]** When a scheduled prompt stayed unsent in the input box and had to be cleared, the run was lost without a trace. It is now queued again for up to 60 minutes from its first start, and after that it is recorded as lost and shown on the dashboard. A run is queued again, or sent again with Enter, only when the text in the box shows that it has not started. When only the end of the prompt is left and that cannot be told, the run is recorded as lost and shown on the dashboard, so it never starts twice.
- **[Fix]** A stuck prompt is also recognised when it wraps over several lines or the input box has scrolled.

### Migration refusal and memory capture
- A database made by the old migration chain is refused with a message that names the situation, when the build ships a new first migration. This build still ships the old chain, so nothing changes for a running install.
- A memory saved by the conversation capture or the daily digest carries the configured main agent id instead of the column default.

### The application takes its visible name from `product.json`

`product.json` at the repository root now holds the display name and the repository URL (the new name is described above). The dashboard title, the iOS title, the top bar, the sidebar name and letter mark, the manifest and the language strings follow it, and `BRAND_NAME` and `BOT_NAME` in the environment still go before it. An empty `BRAND_NAME=` or `BOT_NAME=` line now counts as unset instead of blanking the name. Server messages that do not need the name no longer carry it.

- **[API]** The suggested download file names are now `fleet-agent-<name>.tar.gz` (one agent) and `fleet-export.tar.gz` (the fleet). Bundles exported earlier import as before: the file name plays no part in the import.
- **[API]** The OpenAPI title is `Fleet Dashboard API`. No path, schema or token name changes.

### Every PostgreSQL backup includes the database dump

On a PostgreSQL install `backup.sh` writes `fleet-<stamp>.dump` with `fleet-<stamp>.dump.sha256` beside the archive, in the same run and under the same retention count. A failed dump keeps the archive, exits 4 with `NO DATABASE DUMP` and a remedy line, and prunes nothing. The restore drill takes the newer of the nightly dumps and the backup directory's dumps. The `nightly-backup` limit is raised to 20 minutes; an existing install must update its schedule (`PUT /api/schedules/nightly-backup`, `timeout_ms` 1200000). The dashboard backup list shows the dump beside each archive, and deleting an archive there deletes its dump and sidecar too.
