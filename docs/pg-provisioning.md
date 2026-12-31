# PostgreSQL provisioning: roles, URLs, and what the scrub does

This page covers the database side of a PostgreSQL install: the three roles, where the connection URLs live, the one-off migration run, and what the process does with the URLs at start. The placeholders below (`<...>`, `example`, `.invalid` hosts) are not real values. Replace them on your install, never in the repository.

## The three roles

Each role has one job. Create them as a superuser, in the order of the provisioning steps below.

| Role | Purpose | Attributes |
|------|---------|------------|
| `marveen_owner` | Owns the objects and runs the migrations. Used only for a migration run. | `LOGIN`, `NOSUPERUSER`, `NOBYPASSRLS`, owns the database |
| `marveen_app` | The serving role of the dashboard and the agents. Its data rights come from the migrations. | `LOGIN`, `NOSUPERUSER`, `NOBYPASSRLS`, owns nothing |
| `marveen_backup` | Read-only, for the dump. | `LOGIN`, `NOSUPERUSER`, `BYPASSRLS`, `SELECT` only |

The serving role must be one that row-level security binds. The boot refuses a serving role that is a superuser, has `BYPASSRLS`, or owns a table in the database, and it refuses this unconditionally. See the `role` step below.

## Provisioning, in order

Replace the placeholder names and passwords before running anything. Steps 1 to 3 run as a superuser. Step 4 is the migration run, with the owner's URL. The backup grants (step 5) come after the migrations.

### 1. Roles

```sql
CREATE ROLE marveen_owner LOGIN PASSWORD '<owner-password>' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE marveen_app LOGIN PASSWORD '<app-password>' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE marveen_backup LOGIN PASSWORD '<backup-password>' NOSUPERUSER BYPASSRLS;
```

The row-level-security migration refuses to run while `marveen_app` does not exist, so the roles come first.

### 2. Database

```sql
CREATE DATABASE <database-name> OWNER marveen_owner;
```

The owner holds the database, so the owner creates every schema object, including the `app` schema. On PostgreSQL 15 and later the `public` schema belongs to the database owner too. The serving role owns nothing.

### 3. Extensions

Connected to the new database, as a superuser:

```sql
CREATE EXTENSION vector;
CREATE EXTENSION unaccent;
```

The `vector` extension needs its files installed on the server first; `docs/local-pgvector.md` has the build steps. Create it as a superuser: pgvector is not a trusted extension (checked in the 0.8.0 control file, which has no `trusted` flag; check the version you install), so the owner cannot be relied on to create it. `unaccent` is trusted from PostgreSQL 13, so the owner could create it too; creating it here keeps both in one place. The baseline migration does NOT create either extension: a fresh database without them is refused at the preflight, before any schema is created, and the message names the missing one.

## Where the URLs live

Two keys matter:

- `MARVEEN_PG_URL`: the serving connection (`marveen_app`). It is required: this build runs on PostgreSQL only, and a process that finds no URL refuses to start (see "Upgrading an install").
- `MARVEEN_PG_MIGRATE_URL`: the owner connection, used only for the schema step. Absent means the boot checks the schema and never changes it.

Each key is resolved through three layers, the first non-empty value wins:

1. The secret mount, `/run/secrets/<KEY>` (the directory is `SECRET_MOUNT_DIR` when set). The password then stays out of `.env`.
2. The process environment.
3. The `.env` file of the install.

Each layer answers one of three ways. A value found wins. A layer that has no value (no file, an empty file, no key) is absent, and the lookup goes on. A layer that exists but cannot be read stops the lookup: the process exits 75 and is started again, and the lower layers are not read, because their URL may name another database. An install that mounts its secrets must set `SECRET_MOUNT_DIR` to the mount: with the variable set, a mount directory that is not ready is unreadable (75). Without it, a missing `/run/secrets` is simply absent, so an install that does not mount secrets and has no URL in `.env` exits 78.

On the macOS install there is no `/run/secrets`, so use `.env` or the environment. Keep `.env` at mode `0600`. `scripts/doctor.sh` fails when the `.env` file that holds either URL has a mode wider than `0600`, and warns when that file also holds the owner URL (`MARVEEN_PG_MIGRATE_URL`).

Put the URL in the secret mount or in the `0600` `.env` file, not only in the environment the process was launched with. A child process that the system starts (for example a scheduled command task, or the CLI through `scripts/with-config.ts`) no longer receives the URL from its parent's environment, so the only layers it can still read are the mount and `.env`. An install that keeps the URL only in the launch environment works for the main process and fails for those children.

## What the process does with the URLs

At start, before anything spawns a child, the process moves both keys out of its own environment (`capturePgCredentials()`, first step of `ensureConfigSnapshot()`). It also sets `MARVEEN_PG_CONFIGURED=1`, a marker with no value: a child that cannot read the URL then refuses the SQLite-only entry points instead of opening the stale SQLite file. The values are kept in the process for its resolvers, with the same precedence. What this buys and what it does not:

- It keeps the URLs out of the environment of the child processes: the agent sessions, tmux, and the helpers the process starts do not receive them.
- It does not hide the URLs from a hostile process of the same OS user. The `.env` file is still readable by that user, and the process memory is not protected by a delete. On Linux the initial environment block of a process (`/proc/<pid>/environ`) is also not changed by the delete. This is a child-process and log hygiene measure, not an access boundary.
- No log line contains a URL value. Errors name the key and the boot step, never the value.

## Passwords: the wall in front of the server

Until this step every line of `pg_hba.conf` says `trust`: any local program can connect as any role, the superuser included, with no password. The steps below replace that with password authentication. They are run by hand, in one window agreed in advance. Nothing here runs unattended.

Three passwords, each with one home:

| Password | Role or roles | Where it lives |
|----------|---------------|----------------|
| superuser | the cluster's superuser | the password manager only |
| owner | `marveen_owner` (schema changes only) | the password manager only |
| shared | `marveen_app`, `marveen_backup`, `marveen_drill` | `MARVEEN_PG_URL` in `.env` (the serving password is in the URL); `~/.pgpass-marveen-backup` and `~/.pgpass-marveen-drill` (both mode `0600`) |

The three roles keep their own rights; only the password is shared. A rotation of the shared password touches three roles and three files, and a partial change makes the nightly dump or the restore drill fail without a visible error, so the change is done in one step (see Rotation). The serving role has no line in `~/.pgpass`: a fourth place to change would be one more chance to miss one.

These files are not for agents: the read guard refuses their tool calls that read or write a `.pgpass*` file or `pg_hba.conf`, a command with a `PGPASSFILE=~/.pgpass...` prefix included. The commands below that name them are for the operator's own terminal. The scripts (nightly dump, restore drill, `pre-modify-backup.sh`, `doctor.sh`) work unchanged, and a client finds `~/.pgpass` on its own without being told. The read guard reads the text of a command: it does not recognise a hidden path or one put together while the command runs, nor a call that reads a whole folder without naming the file, so it does not replace file permissions.

Set a password with the `\password` command of `psql`, which prompts twice and keeps the value out of the command line. Never use `ALTER ROLE ... PASSWORD '...'` typed into a shell or a script: the shell history keeps it, and with `log_statement` on, the server log does too. Do not export `PGPASSWORD` in any environment.

### The six lines

The stock `pg_hba.conf` has six rules that matter here: the local socket, IPv4 and IPv6 loopback for ordinary databases, and the same three for replication. Change the method on all six, not on some:

```
local   all          all                  scram-sha-256
host    all          all   127.0.0.1/32   scram-sha-256
host    all          all   ::1/128        scram-sha-256
local   replication  all                  scram-sha-256
host    replication  all   127.0.0.1/32   scram-sha-256
host    replication  all   ::1/128        scram-sha-256
```

`SHOW hba_file;` gives the path. `SELECT type, database, user_name, address, auth_method FROM pg_hba_file_rules;` gives the rules as the server reads them. A rule left at `trust` or `peer` is a gap: check the list after the change, with the view above.

### Order of steps

1. Note the data directory (`SHOW data_directory;`) and copy `pg_hba.conf` to `pg_hba.conf.pre-wall`. The copy is the rollback. The superuser session of step 2 stays open until the reload of step 4 is done.
2. Connect as the superuser over the local socket while the file still says `trust`. Set the superuser's own password, then `marveen_owner`, then `marveen_app`, `marveen_backup` and `marveen_drill` with the same shared password. Each `\password` prompts; nothing is typed on the command line.
3. Update the consumers: the `MARVEEN_PG_URL` line in `.env` (the serving role's password in the URL), the backup and drill password files. The owner URL is not written to `.env`; `MARVEEN_PG_MIGRATE_URL` exists only for a migration run and is removed after it.
4. Change all six rules in `pg_hba.conf` to `scram-sha-256`, then reload at OS level: `pg_ctl -D <data directory> reload`, run as the install's OS user. Do not use `SELECT pg_reload_conf();` here: a new SQL connection asks for the superuser password once the wall is up. A reload changes only new connections.
5. Restart the dashboard and the coordinator. Their pools hold connections made under `trust`, and a restart is the only way to see a wrong password now, not at the next reconnect.
6. Run the cutover checklist below.

### Rotation

Rotation happens on suspicion or after an incident; there is no calendar. For the shared password, in one window:

1. `\password` for `marveen_app`, `marveen_backup` and `marveen_drill`, with the new password.
2. Change the three places: `MARVEEN_PG_URL` in `.env`, `~/.pgpass-marveen-backup`, `~/.pgpass-marveen-drill`.
3. Restart the dashboard and the coordinator.
4. Before closing the window, run one manual dump and one restore drill.

The superuser and owner passwords change with `\password` only, and the password manager is updated in the same window. Neither is read by the dashboard, so a change to them needs no restart.

### Rollback to trust

Use it when the wall locks out a process and the cause is not quick to fix. It needs no password, because the reload is at OS level and the copied file restores `trust`:

1. Copy `pg_hba.conf.pre-wall` back over `pg_hba.conf`.
2. Reload at OS level, with the data directory noted in step 1: `pg_ctl -D <data directory> reload`.
3. Restart the dashboard and the coordinator.

The passwords stay set on the roles; under `trust` they are not checked. No data changes.

### Cutover checklist

Run in the agreed window, in this order, and stop at the first failure:

1. Boot: the dashboard and the coordinator start, and the schema check passes with the serving URL.
2. One agent write: an agent saves a memory or a kanban card, and reads it back.
3. A manual dump with the backup role, from its password file.
4. The restore drill: `scripts/pg-restore-drill.sh` against that dump.
5. Passwordless access refused: `psql -h 127.0.0.1 -U marveen_app -d marveen -w` exits with an error, because `-w` never prompts and the role now needs a password.

## The migration run

The schema step is the only one that changes the database. It runs with the owner connection, once, deliberately (step 4):

1. Set `MARVEEN_PG_MIGRATE_URL` for one start (in `.env` or the environment of that start only).
2. Start the process and check the boot.
3. Remove `MARVEEN_PG_MIGRATE_URL` again and restart, so the serving process runs without the owner credentials.

The migrations grant the serving role its data rights; this page does not repeat them. The row-level-security migration (0009) creates the `app` schema and its helper functions, grants `marveen_app` DML on every table and sequence (with default privileges for the tables and sequences a later migration adds), and revokes the write rights on `schema_version`, which the serving role only reads. Do not grant table or sequence rights to `marveen_app` by hand: a hand grant on `schema_version` undoes that revoke.

Migration 0011 (a policy change on `api_tokens`, no data change) makes an admin token row writable by a privileged context only. The one FOR ALL policy becomes one PERMISSIVE policy per command (`api_tokens_select`, `api_tokens_insert`, `api_tokens_update`, `api_tokens_delete`): SELECT is as before (the auth lookup and the listing still see admin rows of the own tenant), INSERT and the UPDATE `WITH CHECK` refuse (42501) a write that leaves an admin row, and the UPDATE and DELETE `USING` is `(tenant AND role <> 'admin') OR privileged`. A request context (tenant or agent) therefore can no longer mint or promote an admin token (42501), and an existing admin row is invisible to its UPDATE and DELETE: a revoke, a demotion to `viewer` or a delete of an admin token from a request affects 0 rows and raises nothing, the row stays as it was. The routes that need to write an admin row enter a named privileged job after their own authorization check. To revert it (the policy text of 0009 comes back; nothing else depends on the file), run as the owner role: `DROP POLICY api_tokens_select ON api_tokens;`, `DROP POLICY api_tokens_insert ON api_tokens;`, `DROP POLICY api_tokens_update ON api_tokens;`, `DROP POLICY api_tokens_delete ON api_tokens;`, then `CREATE POLICY tenant_isolation ON api_tokens FOR ALL USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged())) WITH CHECK (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));`. The same text is in the header of the migration file. After a deploy of 0011, watch the `rlsRefusals` counter and the dashboard error log for a day: a refused write of an admin token that the named job does not cover shows up there first (a revoke or delete of an admin row that a route made from a request context no longer errors, it finds no row: the route's own not-found answer is the sign).

Migration 0012 (the policy of `approvals` split per command, plus a trigger, no data change) makes the database refuse a decision written from a request context: an INSERT of an approval that is not a plain pending request (a decision or consume column set) and an UPDATE that changes any column except the five consume columns (`consumed_at`, `consumed_by`, `consumed_ref`, `used_at`, `used_ref`) are refused with SQLSTATE 42501 unless the context is privileged (system, admin); a consume column is set once (NULL to a value, on an approved row) and a value that is set is never changed or cleared from a request context; DELETE of an approval is privileged-only (the tenant delete runs in an admin context). The decision is written by the named job `approval-decide`, the timeout sweeper and the tenant delete, all of which are privileged. The trigger fires for every database role, the table owner and a superuser included (row-level security is bypassed by them, a trigger is not), so an operator's own `UPDATE approvals SET status = ...` from `psql`, with no context, is refused too (`approvals: only a privileged context changes more than the consume columns`, SQLSTATE 42501). Do it deliberately, in that one session, and say why in the ticket: `SELECT set_config('app.role', 'system', false);` first (session-wide, it ends with the connection), then the `UPDATE`. A test or a script that sets up a decided approval does the same, in the system context. To revert it (the state of 0009 comes back; nothing else depends on the file), run as the owner role: `DROP TRIGGER approvals_decision_guard ON approvals;` then `DROP FUNCTION public.approvals_decision_guard();` then `DROP POLICY approvals_select ON approvals;`, `DROP POLICY approvals_insert ON approvals;`, `DROP POLICY approvals_update ON approvals;` and `DROP POLICY approvals_delete ON approvals;`, then `CREATE POLICY tenant_isolation ON approvals FOR ALL USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged())) WITH CHECK (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));`. The same text is in the header of the migration file. After a deploy of 0012, watch the `rlsRefusals` counter and the dashboard error log for a day: a refused approval write that a named job does not cover shows up there first.

Migration 0013 (policy only, no data change) makes the database refuse every write of an agent request on eight authority tables: `egress_allowlist`, `cost_budgets`, `vault_secret_acl`, `vault_bindings`, `device_keys`, `tenant_channel_bindings`, `channel_allowed_chats` and `partner_senders`. An agent request (a `fleet_agent` token, which carries an agent id: `app.role() = 'agent'`; an admin token bound to an agent, the main agent's own, is a tenant caller and writes as before) still reads its tenant's rows; its INSERT is refused (42501) and its UPDATE or DELETE finds no target row. A tenant context writes exactly what it wrote before, and the privileged contexts (system, admin) are untouched. **Deploy check before 0013:** count `api_tokens` by role and `agent_id IS NOT NULL` (active tokens only): exactly one `admin` token may carry an agent id, the main agent's own, and it is a tenant caller (only role `fleet_agent` runs as an agent, `requestAgentId`), so it keeps writing. Any other `admin` token with an agent id: stop and look before deploying. To revert it (the policy text of 0009 comes back; nothing else depends on the file), for each of the eight tables T, as the owner role: `DROP POLICY T_select`, `T_insert`, `T_update` and `T_delete` (each `ON T`), then `CREATE POLICY tenant_isolation ON T FOR ALL USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged())) WITH CHECK (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));`. The same text is in the header of the migration file. After a deploy of 0013, watch the `rlsRefusals` counter and the dashboard error log for a day: a refused write of one of these tables that a route should make shows up there first.

**What these policies protect against, and what they do not.** `app.role()`, `app.tenant()` and the other `app.*` functions read values that the application sets with `set_config` on its own connection, as the application role. The policies (0009, 0011, 0012, 0013) therefore protect against logic errors in the application and against SQL the application builds and bounds (the route and job code), not against arbitrary SQL run as the application role: a session that can run any statement as that role can set the values itself. The database credential of the application role is the boundary for that case, and it stays on the server.
Which migrations are in the build decides what the serving role can do. Until the row-level-security migration is in the build you run, `marveen_app` has no table rights, and its first query fails with a permission error.

The boot runs in these steps, in this order. A failure names the step:

- `url`: the URL is set and parses. Only the key name is reported.
- `pool`: the serving pool connects.
- `role`: the serving role is one that row-level security binds (not a superuser, no `BYPASSRLS`, owns no table). Checked before and after the schema step.
- `schema`: with `MARVEEN_PG_MIGRATE_URL` set, the shipped migrations apply through the owner connection (a pool of one, ended before anything is served). Without it, the boot only reads `schema_version` and refuses when a shipped file is not applied.
- `preflight`: the server encoding and the extensions the full-text search relies on. Fails closed; a locale warning is reported, not fatal.
- `caches`: the PostgreSQL backend is switched on and the three synchronous caches are loaded for it.

A refused step ends the process. It never continues on SQLite, because a silent fallback would open the old file instead of the database the install is configured for.

## Moving the data from SQLite

This build carries no copy tool. An old SQLite install is moved with the tool of the build tagged `last-sqlite-build`, and is updated to this build afterwards:

1. Provision PostgreSQL (the steps on this page).
2. Bring the SQLite install to `last-sqlite-build` (`git checkout last-sqlite-build`, install, build) and start it once, so that its SQLite schema is the one the tool knows. Stop it again.
3. In that checkout, run the copy (`check`, `copy`, then the `embeddings` stage) as its `docs/pg-copy.md` says, before `MARVEEN_PG_URL` is set on the install. The target database is empty and gets its schema from that checkout, not from this build.
4. Update to this build and start it once with `MARVEEN_PG_MIGRATE_URL` ("The migration run"), which applies the migrations that came after the tag.

## Filling missing search vectors

A memory, a workspace document or an artifact can be left without its search vector: the embedder was down when an artifact was saved, or the write of the vector failed. The command below fills what is missing and leaves the rest alone, so it can be run again:

```sh
npx tsx scripts/with-config.ts pg-embeddings-backfill
```

It runs as the application role (`MARVEEN_PG_URL`), never changes the schema, and may run while the dashboard is serving. Memories and workspace documents are filled from the stored blob; artifacts are embedded again by the local Ollama (`OLLAMA_URL`). The report on stdout holds counts only: `pending` is an artifact the embedder did not answer for (the next run tries it again), `skipped` a row with a bad blob or an artifact with no text. It refuses when a side table carries a user trigger. Exit codes: `0` done (also with rows left pending), `2` usage or connection error; it takes no argument.

## Upgrading an install that is still on SQLite

This build does not create or open a SQLite install. With no `MARVEEN_PG_URL` (secret mount, process environment, `.env`) the dashboard and the channel coordinator refuse to start, and that is the same for an install that holds `store/claudeclaw.db` and for a fresh machine. The check runs before any database is touched and uses `stat`, never an open: the SQLite file is byte-identical afterwards and no `-wal` or `-shm` file appears. The message says what the store holds (path, size, date, never the content), that nothing was changed, and what to run:

1. Provision PostgreSQL: the steps on this page.
2. Move the data: "Moving the data from SQLite" above (the copy tool is in the build tagged `last-sqlite-build`).
3. Set `MARVEEN_PG_URL` (secret mount, environment, or the `0600` `.env`), then start again.

To stay on SQLite for now, stay on the build tagged `last-sqlite-build`; this build will not run on it.

**The exit code.** A refusal on purpose exits with 78 (`EX_CONFIG`), so a unit can tell it from a crash. The Linux dashboard unit has `RestartPreventExitStatus=78` (new installs from the installer; `update.sh` adds it to existing units), so it stays stopped until you set the URL and start it. launchd has no such key: the macOS dashboard and coordinator plists restart after the 30-second `ThrottleInterval`, and the log line says the loop is expected until the URL is set. An existing plist keeps its old throttle until the installer rewrites it.

**`update.sh`.** After the pull and before the dependency install, build and restart, `scripts/pg-preflight.sh` checks the same facts (URL resolvable, or the store marker present) without opening anything. On a SQLite install it stops, puts the source back on the old commit, prints the message and exits 7; the running service never moves to a build that cannot boot, and the SQLite file is untouched. An `update.sh` that is older than this gate runs its own old code through the pull and never reaches the preflight; for that run the boot refusal above is the net (the service stops with exit 78 and the old data is still on disk).

**A fresh install.** The macOS and Linux installers ask for the serving URL and the owner URL (hidden input, or the environment variables `MARVEEN_PG_URL` and `MARVEEN_PG_MIGRATE_URL`), probe the server (reachable, `vector` and `unaccent` installed, and whether the schema exists yet) and stop with the steps above when it is not ready; the run is resumable. A database without a schema can only be started with the owner URL, so the installers require it then (it is optional, Enter skips, when the schema already exists). The installers do not seed a tenant: on a fresh install the default tenant's `main_agent_id` is NULL (no installer step and no admin tenant route sets it today), and the app uses `MAIN_AGENT_ID` of the `.env` until an operator sets the column. They write the URLs to the `.env` at mode `0600`. They do not install PostgreSQL or pgvector (`docs/local-pgvector.md`) and do not create the roles or the database. Remove the `MARVEEN_PG_MIGRATE_URL` line after the first successful start. The Windows installer fails closed: run the Linux installer inside WSL.

## After the migration run

Run this as the owner (or a superuser) once the tables exist. The migrations grant the backup role nothing. `pg_dump` reads the sequence values as well as the tables, so both get `SELECT`:

```sql
GRANT USAGE ON SCHEMA public, app TO marveen_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO marveen_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO marveen_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE marveen_owner IN SCHEMA public GRANT SELECT ON TABLES TO marveen_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE marveen_owner IN SCHEMA public GRANT SELECT ON SEQUENCES TO marveen_backup;
```

## The weekly restore drill

`scripts/pg-restore-drill.sh` (see chapter 22 of the user guide, "The weekly restore drill on PostgreSQL") restores the newest nightly dump into a
throwaway database next to the live one. It needs a role and a template the provisioning above does not create. The script checks each
one before it creates anything and says which is missing. Run as a superuser:

```sql
-- 1. the drill's own role: it creates and drops the throwaway database and nothing else. It is NOT marveen_owner, owns
--    nothing of the live database and holds no grant and no membership that reaches it
CREATE ROLE marveen_drill LOGIN CREATEDB NOSUPERUSER NOBYPASSRLS PASSWORD '<drill-password>';

-- 2. a template that only holds the two extensions: pgvector is not a trusted extension, so the drill role cannot create it
--    in the throwaway database; the restore skips the dump's EXTENSION entries and the clone already has them
CREATE DATABASE marveen_drill_tpl;
\c marveen_drill_tpl
CREATE EXTENSION vector;
CREATE EXTENSION unaccent;
\c postgres
ALTER DATABASE marveen_drill_tpl IS_TEMPLATE true;
```

3. The drill role's password file, outside the repository, owner-only: `~/.pgpass-marveen-drill`, mode `0600`, one line
   `127.0.0.1:5432:*:marveen_drill:<drill-password>` (the database field is `*` because the throwaway name changes every run).
   The backup role's file (`~/.pgpass-marveen-backup`) is the one the nightly dump already uses, with ONE requirement: its
   database field (3rd field) must be `*`, not `marveen`. The script connects as the backup role to the throwaway database,
   whose name changes every run, and libpq knows only a complete `*` there (no `marveen_drill_*`); the nightly dump works
   with `*` as well. The script tries the template database with the backup role before it creates anything and names this
   fix when it fails. Check the field without reading the password: `awk -F: '{print $3}' ~/.pgpass-marveen-backup`.
The dump is restored with `--no-owner --no-acl` (no owner, grant or default privilege is replayed, so no other role has to
exist, and the drill role needs no membership in `marveen_owner`: the dump's `ALTER DEFAULT PRIVILEGES FOR ROLE
marveen_owner` entries are not replayed). Row-level security and policies are restored with the schema. Both sides are counted
through the read-only backup role (BYPASSRLS): the drill role owns the restored tables, which are under forced row-level
security, and would count 0. Because `--no-acl` leaves the backup role without a grant on the copy, the script runs one
`GRANT USAGE ON SCHEMA public` / `GRANT SELECT ON ALL TABLES IN SCHEMA public` to the backup role, as the drill role, right
after the restore. The script refuses to run when the drill role is a superuser, has BYPASSRLS, or can read any table of the
live database.

Client version: the `pg_restore` the script uses must be the SAME major as the server (a 17 client sets
`transaction_timeout`, which a 16 server rejects, so every restore fails), and the dump's header ("Dumped by pg_dump version")
must not name a newer major than the server. The script checks both before it creates anything and names the fix; it looks in
`PG_DRILL_BIN_DIR` (default `/opt/homebrew/opt/postgresql@16/bin`) first, then on `PATH`.

For about 15 seconds per run the throwaway database holds a COPY of the production data, and the drill role owns it; it is
dropped at the end of the run (and by the orphan sweep after a killed one). The backup role must bypass row-level security
(BYPASSRLS): the script refuses to run otherwise, because both sides would count 0 rows.

Orphans: the EXIT trap drops the throwaway database on every ending but SIGKILL (the command task's `timeoutMs` may send
it). So each run starts by dropping databases named `marveen_drill_<14 digit UTC stamp>_<pid>` that the drill role OWNS and
whose stamp is older than 24 hours; the summary line says how many. A younger one, and one of another owner, is never
touched. By hand, as a superuser: `SELECT datname FROM pg_database WHERE datname LIKE 'marveen\_drill\_2%'`.
The drop is a plain `DROP DATABASE` first (PostgreSQL cancels an autovacuum worker the restore woke up), `WITH (FORCE)`
only as the second try: the drill role is not a superuser and may not terminate an autovacuum worker.

Security note: no existing role is widened. `marveen_owner` keeps its attributes; the new role has one extra attribute
(CREATEDB) and, on the live database, only what PUBLIC gives every role (CONNECT), which reads nothing.

## The channel coordinator

The channel coordinator (`dist/channel-coordinator.js`, its own launchd unit) is a backfill poller for inbound Telegram updates: it polls only while the native channel is down. It runs on the same backend as the dashboard.

- **The URL** is resolved exactly as the dashboard resolves it (the three layers above). The installer does not copy it anywhere: the state directory `.env` of the coordinator holds the bot token and nothing else, and the launchd plist never holds a URL. Put the URL in the secret mount or the `0600` `.env` of the install and the unit finds it. A layer that is present but cannot be read (a mount that is not ready, a file the process may not read) is not skipped: the coordinator waits about 30 seconds and exits 75, and the unit starts it again; the lower layers are never read in its place, because their URL may name another database. Exit 78 is only for a missing URL.
- **The role** is the application role (`MARVEEN_PG_URL`), the same as the dashboard, so row-level security applies. The coordinator has no tenant context: every database call it makes runs as one named system job (`channel-coordinator-ingest`).
- **It never migrates.** On PostgreSQL the coordinator boots with the migration URL switched off, even when `MARVEEN_PG_MIGRATE_URL` (the owner role) is in the `.env`: it only checks that the schema is current. A coordinator that starts before the dashboard on a database that is behind refuses to boot with the step named in the log, and creates no table. The unit's `KeepAlive` starts it again, so it comes up once the dashboard has migrated.
- **Without a URL** it refuses to start (exit 78), like the dashboard; it never opens the SQLite file. The code that opened it (`initProcessDatabase()`) stays in `db/connection.ts` for the tests and is not an install entry point.
- **Who is let in.** The coordinator drops every update whose sender is not in the access list of the native Telegram plugin (`access.json` in `TELEGRAM_STATE_DIR`, default `~/.claude/channels/telegram`: `allowFrom` for a DM, `groups` for a group, `dmPolicy: "disabled"` lets nothing in). The list is read on every batch, so a change applies without a restart, and it is the one list: there is no second one in the database. A dropped update writes nothing, is handed off to nobody, and is not answered: there is NO pairing reply, and the coordinator never writes the file. A missing, unreadable or malformed list lets nothing through (one log line per failure), and it is no verdict on the sender: the update is not settled, so the poll offset does not move, the batch waits with the loop's backoff like at a failed insert (no poison limit applies), and the message is asked for again and passes once the list is readable (a plugin that rewrites the file, or a half-written JSON, delays the owner's message and does not lose it). When the list has been closed for ten minutes without a good read in between, the owner gets ONE alert (the text names the minutes, not the file); a good read resets it, and the next outage alerts again. Telegram drops an update it has not seen confirmed after about a day, so the alert is the time to fix the list. A sender that is simply not on a readable list is different: the update is settled (not asked for again). The stored events of a sender that is not listed are closed as failed; with an unreadable list they stay pending. EVERY message of a configured group passes, from every member the group's list allows, WITHOUT the mention check the plugin applies (the coordinator cannot judge a mention from a stored row): configure only groups whose every message the main agent may see, the body stays untrusted. If the plugin runs with another `TELEGRAM_STATE_DIR`, give the coordinator unit the same variable.
- **Tenants.** Every row the coordinator writes belongs to the default tenant: all coordinator rows belong to the default tenant; another tenant's user on the same bot is not handled by this process. `incoming_events` and `poll_offset` have no tenant column; the handoff row in `agent_messages` carries the default tenant as an explicit value.
- **Cutover and rollback.** The unit can stay loaded across the cutover. Check on the rehearsal copy: the unit starts on PostgreSQL and stays up; an injected update is written to `incoming_events` and handed off; the poll offset advances and survives a restart; the otel gauge counts the event. The access filter: a chat of a stranger writes no row and hands off nothing, and the owner's chat writes one. Rolling back to SQLite is the same binary on the SQLite file, there is no schema difference.

## Deploy note

The tmux server that runs the agent sessions keeps the environment of whichever process started it. After the first deploy with the URL scrub, restart the tmux server once (restart the agent sessions), or the old server keeps passing the keys to new sessions.

The override `MARVEEN_PG_ALLOW_NEWER_DATABASE=1` lets the process start on a database that is newer than the build (after a rollback). It is read from the process environment only, never from the `.env` file or the secret mount. With it on, nothing is migrated and every boot logs a warning; the state is shown at the admin endpoint `GET /api/admin/pg-runtime-status`. Turn it off again once the build matches the database. The marker `MARVEEN_PG_CONFIGURED` is inherited the same way: if you later switch the install back to SQLite (the URL removed), a long-lived tmux server still passes the marker, so new sessions refuse to open SQLite until the tmux server is restarted.

## A fresh restore point before a risky change

`scripts/pre-modify-backup.sh --pg-dump <label>` takes a fresh PostgreSQL dump into the snapshot directory
`store/backups/<timestamp>-<label>/` before a change. The flag is opt-in: without it the script does what it did before, and
the nightly dump and the weekly drill are unchanged.

It needs nothing new. It uses the backup role's passfile (`~/.pgpass-marveen-backup`, mode 0600, the one the nightly dump and
the drill already use) and the drill's connection settings (`PG_DRILL_HOST`, `PG_DRILL_PORT`, `PG_DRILL_DB`,
`PG_DRILL_BIN_DIR`). A passfile that is not mode 0600 is refused. The passfile is never read or printed.

The dump is verified with `pg_restore -l` and carries a sha256 sidecar. If the dump cannot be made and verified, the script
exits non-zero with `backup FAILED: no restore point (<reason>)` and removes the partial dump. A run that is killed by a signal
(a timeout of the caller, Ctrl-C) leaves at most a hidden temporary file (`.marveen-pg.dump.partial`, `.pg-dump.err`): a
`marveen-pg.dump` never exists without its sidecar, because the dump takes its final name only after it is verified and its
sidecar is in place. Remove such a hidden file by hand; the next run uses a new snapshot directory. A successful run ends with
`DATABASE INCLUDED (pg_dump, <size>, sha256 <prefix>)`.

On a SQLite install the flag is refused with exit 1, and nothing is created.

A failed run does not rotate the snapshots: the older restore points stay, and the failed run's own directory is the only new one.

Each retained snapshot that carries a dump costs the size of that dump on disk: with the default of ten snapshots, ten dumps.

## Open items

- The owner URL stays in the module memory for the life of the process after the schema step. It is the same exposure as before the scrub. A later change can drop it after the step.
