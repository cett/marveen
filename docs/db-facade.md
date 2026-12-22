# The async db facade (`dbx`)

The PostgreSQL preparation turned the db layer asynchronous one module at a time; every module under `src/db/` is on
the facade now, except the exceptions listed under "What the facade does not cover" (the boot twins, the synchronous
configuration caches, the `vec0` helpers, the OTel gauge reads). This page says how to write a database operation on it. The facade lives in `src/db/facade.ts`, its lock in
`src/db/tx-lock.ts`, the caller context in `src/db/context.ts`, the config cache in `src/db/config-cache.ts`.

## The rules

1. **A db operation is a function in `src/db/`.** Code outside `src/db/` does not write SQL and does not call
   `getDb()` / `db.prepare()`; the ratchets (`scripts/db-outside-sql-ratchet.py`, `scripts/sqlite-dialect-ratchet.py`)
   fail the build when those counts grow.
2. **A module that is on the facade uses `dbx`, not the raw `db` handle.** `dbx` has `get`, `all`, `run`, `exec`
   and `tx`; every one returns a Promise. A function that moves onto it returns a Promise, and every caller
   `await`s it. The lint (`no-floating-promises`, `no-misused-promises`, `await-thenable`, `require-await`)
   fails the build for production `src/` when a caller forgets.
3. **Parameters** are positional `?` values (any number of arguments) or one object for `@name` placeholders.
4. **Do not count on atomicity between two calls.** Two `await`ed calls can have another caller's statement
   between them. What must be atomic is either ONE statement or one `dbx.tx(...)`. A read-modify-write over two
   calls is only safe when something else guarantees a single caller (write down which, as the agent-state
   pilot does). That guarantee covers the context restart gate's own sweep only: `PUT /api/agent-state` can
   write the same key (`gate_run_state`) between the gate's read and its write.
5. **A transaction body holds the connection lock.** Inside `dbx.tx(async (tx) => { ... })` use `tx.get/all/run/exec`
   and nothing else that waits: no LLM call, HTTP request, file I/O or `sleep`. Every other statement on the
   connection queues behind the open transaction. A transaction open longer than `DB_TX_WARN_MS` (default 2000,
   0 turns it off) is logged with the line that opened it. A transaction inside a transaction is a `SAVEPOINT`;
   `dbx.tx(fn, { mode: 'immediate' })` is `BEGIN IMMEDIATE`; the `mode` of a nested transaction is ignored,
   because a savepoint joins the transaction that is already open.
6. **Run inside a context.** `runAs.system('job-name', fn)`, `runAs.tenant(tenantId, fn)`,
   `runAs.agent(agentId, tenantId, fn)` or, for the request kinds without a tenant, `runAs.admin(name, fn)`,
   `runAs.viewer(name, fn)` and `runAs.public(name, fn)` (six roles in all: `system`, `tenant`, `agent`, `admin`, `viewer`,
   `public`) around the work that touches the database. For now a call without one
   is counted and warned about (`getDbContextStats()`), not refused. A timer created before `runAs` does not
   inherit it: a tick that touches the database opens its own `runAs` (see "Background jobs and the request context").
7. **No database write per request for a counter.** The facade has no write buffer yet; a per-request counter
   waits for one (batched flushes) instead of adding a write to the request path.

## Background jobs and the request context

Every piece of code that touches the database runs in a context (`src/db/context.ts`). Nothing is refused yet:
the context only records, and the counter shows what still runs without one.

- **A job** (timer, file watcher, boot task) opens its own context, because a callback created outside a `runAs`
  does not inherit one. `src/db/background-jobs.ts` is the classification: `BACKGROUND_JOBS` names each job, its file and its
  role (`system`, `agent`, plus `hybrid` and `tenant-loop`, which are one system context until the PostgreSQL step splits
  them per item; a job whose tenant writes and global write share one transaction, the token usage collector, stays `system`). `NOT_DB_TIMER_FILES` lists the files that own an interval or a watcher and never reach a facade call.
  `src/__tests__/db-background-jobs.test.ts` fails when a file with an interval or a watcher is in neither list, when a
  job is not bound under its name in its file, or when a source uses a system job name the registry does not know.
- **Helpers.** `systemJob(name, fn)` wraps a timer callback; `runAsAgentJob(job, agentId, fn)` runs one agent's turn of an
  agent job as that agent in its tenant (the tenant comes from the resolver set at boot, kept five minutes; the default
  tenant when the lookup fails); `runAsRequest(who, fn)` binds the route dispatch after the auth gate (an agent token as the
  agent, a tenant caller as the tenant, a global session as the `admin` role (`http-admin`) only when its role is admin, any other authenticated session without a tenant as the `viewer` role (`http-global-viewer`), an agent token without a tenant as the agent in the `default` tenant, a caller without a credential as the `public` role (`http-public`).
  The gate itself (auth lookups, RBAC, shadow counters) runs as `http-gate`.
- **Event callbacks do not carry the context.** A request `end` or a response `close` handler runs outside the context of
  the code that registered it. `readBody` takes the context of its caller and hands it to the body observer
  (`withDbContext`); a close handler that writes opens its own (`http-metrics`).
- **The counter** (`getDbContextStats()`, `GET /api/admin/db-context`, hourly log line) splits the calls into expected (a
  context), unexpected (none, after the boot phase ended), anonymous (`http-public`) and boot (none, before the dashboard
  listened: module-load reads and the boot sequence). It also counts calls by role and job, tenant mismatches (a route
  resolved another tenant than its request context carries, `noteTenantResolved`) and keeps the top call sites. The numbers
  are monotonic since the process started; a measurement window is the difference of two answers. The Phase 1 condition is
  `unexpected` at 0 over a clean window.
- **Finding a missing place.** The registry test only knows files. To list the timer, watcher and event callbacks that reach
  a facade call through the call graph, walk the program with the TypeScript compiler API (the root install is the native
  TypeScript 7 without it; `tools/eslint/node_modules/typescript` is a 6.x), resolve each callee, mark every function in
  `src/db/facade.ts` as a database call and print the callbacks that reach one. The pass behind this section found 40 sites; all are bound.

## Configuration reads stay synchronous

`getSystemConfig` / `listSystemConfig` (and so `getEffectiveSettingValue`), `model_profile_map` and
`agent_settings` (`getAgentSetting`, `listAgentSettingsByKey`) read a write-through cache that `initDatabase()`
fills, because their callers (runners, route guards, startup reconciliation) sit on a synchronous path and must
not become asynchronous. The pattern, for any table that moves onto the facade this way:

- **Reads are synchronous and come from memory.** No statement is prepared on a cache hit.
- **Writes are asynchronous and go to the database FIRST, then the cache.** The cache is refreshed from the row
  the database now holds (not from the value the caller passed), so a clamped or defaulted column is cached as stored.
- **A writer that bypasses the facade reloads the cache.** Code that writes the table on the raw connection (a
  transaction that touches several tables, `deleteTenant` for `agent_settings`) calls the module's reload
  function after the commit (`reloadSystemConfigCache()`, `reloadAgentSettingsCache()`). The test that proves it
  reads through the cache, after priming it with a facade write: a read of the table cannot see a stale cache.
- **The cache lives in the dashboard process.** A value changed by hand in the database (manual SQL, another
  process) is not seen until the dashboard restarts or the reload function runs.

## Boot code stays synchronous

`initDatabase()` is synchronous for now and cannot await. The one-time importers and the migrators it runs
use the synchronous twins of a migrated module, kept on the raw connection. The twins are:

| Twin | Module |
|---|---|
| `getAgentStateSync`, `setAgentStateSync`, `importAgentStateFromFile` | `db/agent-state.ts` |
| `migrateCostBudgetsFromFile` | `db/cost-budgets.ts` |
| `migrateVaultBindingsFromFile` | `db/vault-bindings.ts` |
| `importAgentSettingsFromFile` (takes the synchronous `resolveAgentOwningTenantIdSync` callback) | `db/agent-settings.ts` |
| `resolveAgentOwningTenantIdSync` (the same two lookups as `resolveAgentOwningTenantId` on the raw handle, in the same order: keep the two in step) | `db/agents.ts`, called from `db/index.ts` |
| `migrateScheduleLastRunFromFile` (the one-time import of the last-run file; it stays on the raw handle when the module goes async) | `db/tasks.ts` |
| `migrateFederationConfigFromFile` (the one-time import of the federation file; it writes its row through `setSystemConfigSync`) | `db/federation.ts` |
| `setSystemConfigSync` (the synchronous write of a `system_config` key for the boot importers) | `db/system-config.ts`, also used by `db/federation.ts` |
| `replaceClaudePlanRowsSync`, `activatePlanForAgentSync` (the one-time import of the plan files) | `db/claude-plans.ts` |
| `backfillImportShadowRows` (boot-only, on the raw handle; it has no asynchronous counterpart) | `db/vector.ts` |

The table is the same list as `BOOT_SYNC_TWINS` in `src/__tests__/db-boot-sync-twins.test.ts` (14 names), which also
requires every `// @boot-sync-twin` tag in `src/db/` to be in it. It lists the twins only, not every boot-time
migrator. The federation module is not entirely synchronous: its other functions (`setFederationConfigRaw`,
`deleteFederationConfigRaw`) are asynchronous; only the boot import is a twin.

The rule: **a twin is called from the boot chain (`src/db/index.ts`, or the bootstrap helper that `startWebServer` calls) and from nowhere else.** A caller anywhere else would run on
the raw connection beside the facade's transaction lock, which is what the facade exists to prevent, and which
has no equivalent on PostgreSQL. `src/__tests__/db-boot-sync-twins.test.ts` enforces it for every twin at once:
`BOOT_SYNC_TWINS` maps a twin to the only files that may mention it (its own module and its boot caller), and the
test fails when any other production file does, or when a listed file no longer does (a stale row would
permit a future caller). A twin carries a `// @boot-sync-twin` line above its declaration and the test checks the table against those tags, so a deleted row fails too. A new twin is a tag and one more row in that table, not a new guard test. A later step makes
`initDatabase()` asynchronous and the twins go away.

## Read-then-write is one transaction

A select followed by a write on the same rows (select-then-delete, read the state then update it, delete-then-insert
that must replace a list) is `dbx.tx` with every statement on the `tx` handle. Two `await`ed facade calls leave a
window for another caller's statement. `src/__tests__/db-read-then-write-transactions.test.ts` is the table of the
functions that must have this shape: it counts the transactions opened and the statements run on `dbx` itself
during the call (`helpers/single-transaction.ts`), and expects exactly one transaction and no outside statement. It sees the `dbx` facade only: a raw
`getDb().prepare(...)` in such a function is covered by the `db-outside-sql` ratchet, not by this test.
A new read-then-write function is one more case in that table.

## The fleet import is two-phase

`importFleet` (`web/fleet-transfer.ts`) writes files and database rows, and a failing import must leave nothing half
applied. The rule: **files are staged before the transaction and renamed after it; every database write is in one
transaction; the vault step and the `.env` mirror come last.**

1. Everything pure is decided first (the cost budgets and the federation document are validated, the `.env` identity
   is picked, the skill rows are listed).
2. Each file is written as `<path>.import-new`; a file it would replace is copied to `<path>.import-bak`. No final
   path changes (only directories that did not exist are created, and removed again on a failure).
3. ONE `dbx.tx` holds all the database writes: the settings (autonomy, model profiles, auto-restart, desired agents,
   model fallback, terminal input, federation, cost budgets, egress allowlist), the skill rows (an error there fails
   the import) and the per-table rows. The body holds no file I/O, network or timer. `seedSkillIfAbsent()` is on
   the facade too (`db/tasks.ts`, a `dbx.run`), so it joins the open transaction and the skill rows roll back with
   the rest; `fleet-transfer-two-phase.test.ts` pins both the rollback and that a skills SQL failure is not
   swallowed.
4. After the commit: the staged files are renamed into place, the model-profile, agent-settings and system-config
   caches are re-read (and the federation cache dropped), then the vault step (its two files and the bindings), then
   the `.env` mirror.

A failure before the commit removes the staged files and the backups and re-reads the caches (a write-through cache
shows a new value inside the transaction and keeps it after the rollback); every final path is as it was. A failure
after the commit cannot roll the database back: each renamed file is restored from its `.import-bak` copy, and that
backup is removed once the restored file was read again and equals it; the error says that the database changes
remain. A file whose restore fails (or reads back different) keeps its backup, is named in the message, and its
backup is what makes the next import refuse to stage that file (`StaleBackupError`); the backups of the other files
are gone, so a cleanly restored failure blocks nothing. A successful import removes every backup. The remaining risk
is that second case: a process killed between the commit and the last rename leaves the database applied and some
files not.

The staged files have fixed names, so one apply runs at a time in the process: a second apply (a double click on the
import button) is refused at once with `ImportInProgressError`, answered as 409 `conflict`; it does not wait and
touches nothing. The flag is released when the first apply ends, whether it succeeded or failed. A dry run writes
nothing and is not limited. Two dashboard processes on one store are not covered.

An import also refuses to start staging a file whose `.import-bak` already exists (`StaleBackupError`, 409
`conflict`): that backup was left by an import that could not restore the file, it may be the only copy of the
previous content, and the backup of the new import would overwrite it. Restore it onto its file or remove it, then
import again. A `.import-new` left behind by a crashed process is harmless (the next import overwrites it) but is not
cleaned up on its own; a cleanup at start-up is a separate card.

## The authentication path fails closed

A function that decides who a caller is (`resolveAuth`, the device-key and API-token lookups) answers *deny* when
it cannot read the database: the rejection reaches the request handler (a 500), and it is never turned into a
"no such token, carry on" that would reach the legacy file-token fallback and grant admin. Nothing on this path
catches a database error and continues. When such a function becomes asynchronous, every call site `await`s it:
a Promise that is not awaited is truthy, so a forgotten `await` would let every request through. The lint
(`no-floating-promises`, `no-misused-promises`) and the tests in `auth-gate.test.ts` (token lane, revoke on the very next request) and
`auth-path-failure-modes.test.ts` (device-key lane, the SSE `?token=` lane, a single failed statement, the attempt cap, the `await` in
`web.ts`) are the guard.

Revocation of an API token is immediate because its lookup has no cache: each request reads `api_tokens`. A device
key keeps an in-process cache (`auth-device-keys.ts`). A revoke made through the dashboard process clears the row
and the cache entry together, and a lookup that read the row across that revoke does not put it back in the cache
(`removalEpoch`; `auth-device-keys.test.ts` pins it). A revoke made by ANOTHER process (`dashboard-user
security:reset`) cannot reach the cache and is noticed by the next debounced `last_used` write: within
`LAST_USED_DEBOUNCE_SEC` (60 s).

The browser session lane follows the same rules (`web/auth-sessions.ts`, `db/sessions.ts`). A table error in the
session lookup, the user lookup or the `last_seen` write rejects (no fall-through to another lane). A revoke deletes
the table row FIRST and the cache entry after it, and a revoke counter (`revokeEpoch`) keeps a lookup that was
reading the same row from putting a revoked session back in the cache; `auth-session-lane.test.ts` pins both
orders of the overlap for all three revoke paths. A session revoked by ANOTHER process is noticed at the next
debounced `last_seen` write (`touchAuthSessionLastSeen` returns the changed-row count, so it must be awaited). Until then, in a multi-instance deployment, a session revoked by one process can stay usable from another process's cache for up to the debounce interval (about 60 s): a cutover precondition, listed in the parking list.

## Transactions with a rule of their own

**One transaction across two modules (ambient, today; explicit `tx` handle, phase 2).** When a unit of work needs
functions of two modules to commit or roll back together (the idea promotion, `promoteIdeaToKanban` in `db/kanban.ts`:
the card rows go through the `tx` handle, `updateIdeaWithStatusLog` of `db/misc.ts` is called inside the same body), ONE
`dbx.tx(async (tx) => { ... })` is opened and the other module's function is called inside it. On SQLite this works because the transaction scope travels with the call chain (an `AsyncLocalStorage`): a
`dbx.get/all/run/exec` issued by those functions while the body runs goes straight through on the open connection (it
does not queue behind the lock it is already inside), and a `dbx.tx` inside them is a SAVEPOINT of the open transaction,
so an error in the inner part undoes only the inner part. The rule for the functions that take part: they use `dbx` as
usual and neither know nor check whether they run inside a transaction, and they do no file, HTTP or model work (the
transaction lock is held for as long as the body runs). The limit: this is ambient, not explicit. On PostgreSQL a
transaction is a pooled client, and a function that does not receive that client would run on another connection,
outside the transaction. So the participating functions will have to take an explicit `tx` parameter in phase 2;
every such place carries a `TODO(phase2): tx handle` comment (today the idea write in `promoteIdeaToKanban`), and a
new cross-module transaction adds one. Until then a function that must take part in a cross-module transaction is
written with `dbx` calls only: a raw `db.prepare(...)` in it would sit beside the lock, not inside the transaction's
rules (see "What the facade does not cover").

**The parent handle while a savepoint body runs is refused.** Inside `tx.tx(async (inner) => { ... })` the outer handle `tx`
must not be used: a call on it (`get`, `all`, `run`, `exec` or a nested `tx`) rejects with `dbx: use the savepoint handle
inside a savepoint body, not the handle of the enclosing transaction` (`PARENT_HANDLE_MESSAGE` in `src/db/tx-lock.ts`) and
sends nothing to the connection. Why: there is one connection and the server has no notion of which handle sent a
statement, so such a statement landed IN the open savepoint and was undone by its `ROLLBACK`, and a nested `tx` on the
parent handle waits for ever for the lock the running savepoint holds. It was allowed and pinned before; it is the same on
SQLite and on PostgreSQL, and it fails closed on both (`pg-dbx-flow.test.ts`, `pg/dbx.pg.test.ts`).
The check is exact, by the scope the call runs in: a handle of a deeper savepoint, the savepoint's OWN handle, a sibling
savepoint that queues on the parent handle from the parent's own body, the parent handle AFTER the savepoint ended and a
late call that still carries a finished savepoint are not refused. Not covered, by design: a statement started on the
parent handle from the parent's own body while a savepoint is running (a `Promise.all` that mixes them) shares the connection
and still lands in the savepoint; the scope it runs in is the parent's, so it cannot be told from the sibling that queues.
A body that wants a write to survive its own savepoint failing makes it after the savepoint, on the parent handle.

**The system-config document (read-modify-write).** A change to one stored document (the federation config is the
example, `mutateFederationConfig`) reads the stored document from the database inside ONE `dbx.tx` (never from the cache),
changes it and writes it back in the same transaction:
two overlapping requests that each read the old document and each wrote a changed copy would lose one change. The
write goes to the database first and the cache is refreshed from the row afterwards (see "Configuration reads stay
synchronous").

**The vault approvals.** The body of `consumeApproval`, `claimApproval` and `createApprovalOnce` holds database
calls on the `tx` handle and pure policy, nothing else (no `fetch`, no file, no `setTimeout`, no model call): the
transaction lock is held for as long as the body runs. The guarded `UPDATE ... WHERE` is the line that decides; the
lock only keeps other FACADE callers out of the body, so the WHERE is the only protection against another
connection or process (`approval-vault-statements.test.ts` breaks one condition per row, and runs a second writer
between the deciding read and the write). The transaction modes are those of the synchronous transactions that
were replaced: `consumeApproval` and `claimApproval` run in the default (deferred) mode, `createApprovalOnce` in
`immediate` mode (an earlier plan said "all immediate"; that was a mistake, and the modes are pinned). The refusal
journal and the `created_deduplicated` event are best-effort and run AFTER the transaction, with the write awaited
INSIDE the `try`: a started-but-not-awaited write rejects outside the `catch` as an unhandled rejection.

**Schedules and the skill files (sequences that span `await`s).** A schedule is read, merged, written to the database
and mirrored into `SKILL.md` and `task-config.json` as one step, and the old synchronous db made that step
uninterruptible. With the async facade every `await` lets a second caller start, so two edits of one schedule would
both read the old row (the later write drops the earlier change) and the mirror files could hold the older content.
`src/web/keyed-serializer.ts` restores the guarantee inside the process: a per-key FIFO on the `AsyncLock` of the
transaction layer, re-entrant through an `AsyncLocalStorage` (code that already holds a key takes it again without
waiting for itself), and a failing caller rejects for itself only. It is used in five places:
`writeScheduledTask` (key = schedule name, through `src/web/schedule-lock.ts`); the activate, edit (PUT), toggle and
delete routes of `src/web/routes/schedules.ts`, which hold the same key for their whole decision (read, hash and
review check, write, mirror), so an edit that arrives between the hash check of an activation and the activation
itself waits; the create and reconcile of the tenant starter task (key = starter task name, so a double click ends in
one create and one reconcile); and the five writers and the two removers of `src/web/skill-regen.ts`, which share one queue
(`serialized`), so a bulk regen that read its rows before a dashboard edit cannot write them after the single regen of
that edit, and a single regen that read a row cannot write the file back after the delete removed it; and the
blackboard sequences (read the row, judge it, upsert) of `schedule-runner.ts`, `routes/messages.ts` and
`routes/blackboard.ts` (key = agent id, through `src/web/blackboard-lock.ts`), so two callers of one agent cannot both
judge the old row. `activateSchedule` and `patchSchedule` write only the columns they own and take "the row exists" from the
match count of their own `UPDATE`: two overlapping patches of different columns both survive, a delete in between gives
`null` (the routes answer 404) and nothing is re-created. The edit and toggle routes re-read the row under the lock and
never create one: before, a schedule deleted between the check and the write came back as a fresh row.

## What holds an `await`

Three kinds of guard exist, and a statement about an `await` must say which one holds it:

- **A test that fails without it.** Behavioural, for example a garbage session cookie getting 401 over HTTP, or a
  revoke refused on the very next request.
- **The lint** (`no-floating-promises`, `no-misused-promises`, `await-thenable`). It fails the build for
  production code, but only where the Promise is visibly dropped or used as a value.
- **A source pin** (a test that reads the file and expects `await` on every call line). It is the last resort where
  the synchronous SQLite facade cannot show the difference: the logout `revokeSession` and the password-change
  `revokeAllForUser` route calls are held this way and by the lint, and a behavioural test belongs to the step that
  moves the facade onto a pooled backend.

Held by the lint alone, or by a pin alone, and worth knowing: the `try/catch` of a timer body (the hourly session
sweep, the approval timeout sweeper, the other sweepers): the lint allows `void sweep()`, and without the
`catch` a failed sweep is only logged by the process-level unhandled rejection handler. A journal call turned into
`void journalConsumeRefusal(...)` is held by the source pin only; it is harmless (the helper never rejects, only the
order of the journal row against the answer would change).

**A measurement, not a rule.** `@typescript-eslint/no-unnecessary-condition` would flag `await x() !== null`
written without the `await` (a Promise is never `null`). Run over the production `src/` with
`tools/eslint/eslint.measure.mjs`, it gives 298 findings in 85 files (plus 4 messages about disable comments with no effect): 130 `??` on a non-nullish left side, 106
optional chains on a non-nullish value, and 60 about a value that is always truthy, always falsy or a comparison
without overlap (and 2 of other shapes). None of the 60 is on a line with an `await`, an `async` function or a Promise, so it would not
have found a missing `await` the four async rules miss, and the defensive `??` and `?.` of the codebase would
drown it. It is NOT enabled; the four async rules stay the lint guard.

## Accepted divergences between the two engines

A behavior that differs on purpose, decided, with a cell on each engine that pins today's behavior (a change of either side
turns a cell red, so it is a decision and not a surprise). SQLite goes away: the fork is PostgreSQL-only (a decision, not an
intent; no install entry point creates or opens a SQLite install any more, see `docs/pg-provisioning.md`, "Upgrading an install
that is still on SQLite"), and the synchronous SQLite code stays only for the copy tool and the tests until it is removed.
PostgreSQL is the target and the better behavior wins where they differ.

- **The username unique rule folds non-ASCII letters on PostgreSQL only.** SQLite: `dashboard_users.username` is
  `UNIQUE COLLATE NOCASE`, which folds ASCII letters only, so `Émile` and `émile` are two users. PostgreSQL: the
  baseline has `UNIQUE (lower(username))` (`0001_baseline.sql`), and `lower()` of a UTF-8 server folds the non-ASCII letter too,
  so the second spelling is refused with `23505`. Nothing is changed in the code: a user created on SQLite with two such
  spellings is a collision at the import into PostgreSQL (check `SELECT lower(username), count(*) ... GROUP BY 1 HAVING count(*) > 1`
  before the cutover). The ASCII rule (`Agent-A` and `agent-a` collide) is the same on both. The case-insensitive lookup in
  `write-tenant.ts` already uses `lower(username) = lower(?)`. Cells: `src/__tests__/db-username-case-divergence.test.ts`
  (SQLite: both accepted) and `src/__tests__/pg/baseline-parity.pg.test.ts` ("a non-ASCII username folds ...": the second is
  refused; it asserts the precondition that the test server has a UTF-8 ctype).

## Known limits

These are behaviours of the code today, listed so that nobody mistakes them for a promise:

- **The tenant of a request context is a fallback, not the final rule.** A token without a tenant runs as its agent in the `default` tenant (`resolveTenantId`), and a global viewer is the separate `viewer` role (`http-global-viewer`). Which tenants either may read under row-level security is decided in Phase 2 (E6/E7); until then the context only records.
- **The fleet import cannot undo a failure after its commit.** Every database write is in the one transaction and a
  failure before it leaves nothing applied (see "The fleet import is two-phase"). What remains: a process killed
  between the commit and the last rename leaves the database applied and some files not; a file that could not be
  restored after a failed finish stays as it is and is named in the error (its `.import-bak` copy is kept); and a
  `.import-new` left by a crash is overwritten by the next import, not cleaned up on its own. A `.import-bak` left
  behind is never overwritten: the next import that would stage the same file is refused (409 `conflict`) until the
  backup is restored onto its file or removed by hand. The one-apply-at-a-time flag lives in the process memory and
  assumes a single dashboard process: PostgreSQL phase 2 with several processes (or a background worker running an
  import) needs a database-level lock instead (an advisory lock or a lock row), because the flag does not see another
  process. What an interrupted import leaves behind (a `.import-new` staged copy, a
  `.import-bak` backup) is reported by the boot log and by `GET /api/fleet/import-leftovers` (admin only, read-only).
- **A failed fleet import can leave empty parent directories.** The staging step tracks only the deepest directory it
  created (`trackedMkdir`), so after a failed import the missing parent directories above it may remain, empty. In
  practice this is harmless: `~/.claude` always exists, and an empty directory changes no behaviour.
- **The unique-violation helper covers both backends.** Creating a dashboard user twice in parallel answers 409 for the
  second request (`isUniqueViolationOn(err, 'dashboard_users.username')` in `admin-b2b.ts` and `auth.ts`), and only
  the first user becomes the global admin (one statement). The helper (`src/web/unique-violation.ts`) recognises
  `SQLITE_CONSTRAINT_UNIQUE` on SQLite and SQLSTATE 23505 on PostgreSQL, checking the column in both cases.
  Phase 2 item B8.
- **`PUT /api/import/sources/:id`** (`import-memories.ts`; not the fleet import) answers 500 when a concurrent request
  deletes the row between the read after `denySourceAccess` (`(await getImportSource(id))!`) and the write (an old
  window that was kept, not widened by the facade; on PostgreSQL it is wider).
- **The audit entries of a single kanban card create and update are written after the commit.** `createKanbanCard`
  and `updateKanbanCard` commit the card rows first and write the `agent_audit_log` entry afterwards, delayed at most
  by the facade lock wait. The entry is best effort: a crash between the commit and the write, or a failing audit
  insert, loses the entry and never undoes the card change. The multi-row writes do not have this window: a card
  delete, the auto-breakdown subtasks and an idea promotion write their entries inside the transaction, each in its
  own savepoint, so a failing audit is logged and rolls back only itself and the card change stays. A delete writes an
  entry only when a row was deleted, and two overlapping deletes of one card produce one entry (the second finds no
  card).
- **The scheduler's "waiting" mark applies to any non-archived kanban card, not only to `in_progress`.**
  `markScheduledTaskKanbanWaiting` moves the first non-archived card whose title matches a timed-out task to `waiting`,
  as it did before the facade, whatever its status (a `done` card included). The move is a compare-and-set on the
  status it read, so a card that left that status meanwhile is left alone. Restricting the mark to `in_progress` is a
  behaviour change, kept out of the facade wave on purpose (candidate for PostgreSQL phase 2).
- **The token shadow counter's daily row count is decided on a fresh read of `dayState.known` after each key lookup.**
  `recordTokenShadow` awaits the key lookup, so k overlapping first records of the same new shape all arrive with
  `known` empty; counting after the `await` without a second look made every one of them count a row while the table got
  one, and the daily row cap (`MAX_ROWS_PER_DAY`) moved earlier by k - 1 (measured: 40 overlaps, 3961 real rows instead
  of 4000). The second look removes that, and `token-shadow.test.ts` pins it with 40 same-tick records. What remains: two
  overlapping first records of a new UTC day each rebuild the state from the table, and the later one discards what the
  first added, so the count can lag by the rows in flight until the next rebuild (the cap then moves later, by the
  number of such rows). Under SQLite the `await`s are microtasks and separate HTTP handlers run in separate macrotasks,
  so this is not reachable through HTTP today; on PostgreSQL it is.
- **`startAgentProcess` checks `isAgentRunning` before an `await`.** The check in `agent-process-spawn.ts` comes before
  `await recoverActivePlanFromHandoff` and the `kill-session` plus spawn after it, so two overlapping starts of one agent
  both pass the check and the second `kill-session` kills the first one's new session. Under SQLite the `await` is only a
  microtask (not measured, read from the source); on PostgreSQL it is a real window. Not covered by a test.
- **One facade `await` is held by the type checker alone.** `resolveTenantDeliveryChats`
  (`src/web/schedule-runner.ts`) awaits `listChannelBindings`; dropping that `await` fails `tsc` (a Promise has no
  `length`) but no test. The `await`s of the channel-bindings routes (`src/web/routes/admin-b2b.ts`) are pinned by
  `admin-channel-bindings.test.ts`, which asserts the response bodies.
- **A `sweepExpiredSessions` or other timer body without its `catch`** is not noticed by a test (see above).
- **The schedule lock and the skill-file queue are per process.** They keep the callers of ONE dashboard process
  apart; another process writing the same schedule (a second dashboard, a PostgreSQL pool with several workers) is
  covered by the database statements only (the single `UPDATE` of `activateSchedule` and `patchSchedule`), not by
  the mirror files, whose last writer wins. PostgreSQL phase 2 with several processes needs a database-level lock
  (an advisory lock keyed by the schedule name) in `withScheduleLock`.
- **The tick timers of the schedule runner are callback boundaries, held by the lint alone.** The tick
  (`const tick = systemJob('schedule-runner', () => { void runCheck() })`, run by a `setInterval`), the retry timers (`void resubmit(...)`) and the command-task starts
  (`void runCommandTask(...)`) are fire-and-forget by design: the lint allows `void`, and no test notices a different
  shape. `runCheck` resets its re-entrancy flag in a `finally`; an error that nothing inside a tick catches ends as an
  unhandled rejection, as a synchronous throw in the (already asynchronous) tick did before. The skip ledger row
  (`appendTaskRun(...).catch(log)`) and every statement whose result is not used are held by `no-floating-promises`,
  not by a test.
- **The skill-usage dedup is one `INSERT ... WHERE NOT EXISTS`, which holds on SQLite only.** `logSkillUsage`
  (`src/db/audit.ts`) skips a repeat of the same (agent, skill, session, source) inside 60 s. As a SELECT followed by
  an INSERT two concurrent calls both wrote a row; as one statement the SQLite connection runs it as a unit, so
  exactly one wins (`audit-async-writers.test.ts`, five concurrent calls). The dedup is a time window, not a unique
  key: on PostgreSQL under READ COMMITTED two such statements can still both insert, so phase 2 needs an advisory lock
  keyed by (agent, skill, session) or a bucketed unique key.
- **The RBAC decision row is written before a refusal goes out, and the write is best effort.** `runRbacGate`
  (`src/web/rbac-shadow-log.ts`) takes the decision (`checkPermission`), awaits the `rbac_shadow_log` row and only
  then lets `applyRbacGate` write the 401/403, so a refusal is recorded before the client sees it (the old hook order;
  `applyRbacGate`'s hooks are synchronous and cannot await a write). A failed insert or prune is logged and never
  changes the decision. The cost is that every refused or observed request waits for one insert.
- **The blackboard lock is in-process.** The read-judge-write sequences on one agent's blackboard row (the message
  assignment `assign: true`, the `complete: true` hook, the scheduled run's active post and its done write, the
  `POST /api/blackboard` route) run under `withBlackboardLock(agentId, ...)` (`src/web/blackboard-lock.ts`), one after
  the other per agent. `upsertBlackboard` itself is one immediate transaction (read, upsert by `agent_id`, history
  entry), so two overlapped posts of one agent end in one row, the later call wins, and both are in the history; the
  sweep `markBlackboardStale` updates only the row it read (`status` and `updated_at` unchanged), so a post made
  between its read and its write is kept, with a one-second resolution of `updated_at` backed by the status
  condition. PostgreSQL phase 2 with several processes needs the judgement inside the statement or a row lock: the
  lock does not see another process. `PATCH` of a row by id (`routes/blackboard.ts`, `updateBlackboardRowById`) is
  still read, merge, write without either guard (last write wins); it was not on the W3-6 list.
- **`getAgentConversationThreads` reads the last message of each peer separately.** The peer list and the counts
  come from one statement (a CTE with a correlated COUNT in `db/agents.ts`); only the last message of each peer is a
  read of its own, so a message created while it runs can show in the count of one peer and not in the last-message
  field of that peer. The synchronous version could not be interleaved. It is a dashboard sidebar; a snapshot read
  (one transaction, or a single statement with a window function) waits for phase 2 (item C12).
- **`BEGIN IMMEDIATE` in `upsertBlackboard` is not observable on one connection.** The mode takes the write lock
  at the start so that a second connection (another process) cannot make the read stale; with the single dashboard
  connection the transaction lock already orders the callers, so no test can tell the modes apart.
- **`logToolCall` is held by the types, the lint and a driver-level test.** It writes through `upsertOtelSpan`
  (`src/db/observability.ts`, on `dbx` since the observability steps of the third wave), so a slow or failing
  `dbx.run` reaches it: `observability-memory-otel-facade.test.ts` pins that the call resolves only after the span is
  written and that a failing driver is a rejection with nothing stored.
- **The store file audit has no actor.** `store-watcher.ts` records a new file under `store/` with `agent` NULL (the dashboard audit
  table reads a missing actor as "ismeretlen", but it requests only the `agent` and `hook` sources, so a store row
  is visible only through `GET /api/audit-log?source=store`). `fs.watch` calls back from the file system's own async origin, so the writer's
  `AsyncLocalStorage` value is not on that path, and a process-wide slot ("the next event is mine") let any unrelated
  event take another request's actor, so the slot was removed. Nothing is lost today: the three routes that used it
  (`POST /api/settings`, and the auto-restart and context-guard config PUTs) write through the db facade and reach no
  file-system writer, which `store-watcher.test.ts` pins. Who changed a setting stays in `config_change_log`. A future
  code path that writes a store file for a request is attributed only through a path-keyed, TTL-bound helper, for
  example `writeStoreFileAs(relPath, content, { actor, tenant })`: it registers `{ actor, tenant, expiresAt }` under the
  path relative to `STORE_DIR` (about 5 s, a bounded map, consumed once by the watch callback that sees the same path)
  and writes the file in the same place, so the registration cannot drift from the path. Build it when such a writer
  exists, not before.
- **Parallel writes (c=8) have 12-20% lower throughput on the facade than on the synchronous head.** Measured on
  an isolated copy of the live database (2026-10-29, develop head against facade head, 2000 requests per route, 3
  interleaved rounds): the single-statement writes (`POST /api/blackboard`, the kanban create/update/move/delete
  cycle, the approvals create/resolve cycle) reach 12-20% fewer requests per second with 8 parallel callers, which is
  +0.2 to +0.5 ms per operation. With one caller the latencies are within about 1 ms (p50 -0.05 to +0.3 ms; the
  heavy write `POST /api/memories` +0.83 ms at p50 and +1.2% throughput); with 8 callers `POST /api/memories` is at
  -2.7% throughput and +4.2% at p95. The list reads are 25-30% faster and the recall route is faster; the hybrid
  memory search (`GET /api/memories?q=`) was +14.6% at p50 with one caller (p95 unchanged, a CPU-bound request of
  about 3 s with a large spread, read as noise). Accepted for the deploy. The suspected cause (not profiled) is the
  microtask cost of the async facade together with the `AsyncLocalStorage.run` wrapper and the call counter of the
  request context; a profile with and without the wrapper belongs before Phase 2, to clean the baseline for the
  PostgreSQL measurement.
- **Phase 2 pointers.** The limits above are carried by the Phase 2 collection as items A13, A14, B8 (the unique
  violation helper), C12 and section 1b.

## Tests

```ts
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

it('writes a row', async () => {
  await dbx.run('INSERT INTO ...', ...)
})
```

`useTestDb()` resets the lock, the context carrier and the config cache and opens a fresh `:memory:` database
before each test. The PostgreSQL step runs the same call against a template database, so the tests do not change.
The tests that open the database by hand are moved over module by module.

## What the facade does not cover

The migration runner (`db-migrations.ts`) and `config.ts` use their own connections and do not go through the
lock. The channel coordinator is a separate process. Neither is serialized by `dbx.tx`.

A write on the RAW connection (`db.prepare(...).run()`, `db.transaction(...)()`) is not serialized by the lock
either. On the one SQLite connection it does not wait: while a `dbx.tx` is open (between its awaits) such a write
runs INSIDE that transaction, a raw transaction becomes a savepoint of it, and both are rolled back with it.
`src/__tests__/approval-vault-statements.test.ts` pins this. The tenant delete (`deleteTenant` in
`db/observability.ts`) was the last writer of `approvals` on the raw connection and is one `dbx.tx` now. What is left
on the raw connection is the boot twins (`BOOT_SYNC_TWINS` in `src/__tests__/db-boot-sync-twins.test.ts`, each limited
to its own module and its boot caller), the config and model-profile caches, the vector helpers that need `vec0`, the
synchronous gauge reads of `db/otel-gauges.ts` (counts and ages for the metric export, through `getDb()`), and
the files of the db-outside-sql baseline (`scripts/db-outside-sql-baseline.json`, each with the reason it stays).
`db-boot-sync-twins.test.ts` also pins that the modules which moved completely (`RAW_FREE_MODULES`) hold no
`db.prepare/exec/transaction/pragma`, and that `agents`, `tasks`, `cost-budgets` and `vault-bindings` hold raw
statements only inside their twin; a module joins the list in the commit that moves it.

The approval transactions keep the modes of the synchronous transactions they replaced: `consumeApproval` and
`claimApproval` the default (deferred) one, `createApprovalOnce` `immediate`. Their guarded `UPDATE ... WHERE` is
the line that decides when another connection or process writes between the read and the write; the lock only
keeps other facade callers out of the body.

## Row-level security on PostgreSQL: the registry rule

Migration `0009_row_level_security.sql` turns row-level security on, with FORCE, for every table of the schema, and gives
each table one class in `src/db/pg/rls-registry.ts`: a tenant row (A, or B when the tenant column is nullable), a child
that follows its parent (C), a shared table that every context reads (D1), a privileged-only table (D2), an append-only
table (D3), the auth tables (E), and the tenant and skill tables (F). The context a call runs in (`runAs`) decides which
rows a policy shows; the serving role only ever holds DML rights and is bound by every policy.

**A PostgreSQL migration that creates a table adds, in the same file, its `ENABLE` and `FORCE ROW LEVEL SECURITY` and its
policy, and, in the same change, its entry in `src/db/pg/rls-registry.ts`.** The completeness cell (`rls-catalog.pg.test.ts`) compares the catalog with the registry in
both directions and fails on a table with no entry, on a table with no policy, and on a policy that is not permissive. A
table is never left to a default class: the class is a decision about who may read it. The policy shapes of one table per
class are pinned through the app role in `rls-policy-shape.pg.test.ts`.

Code that must read across tenants (the skill regen, the write-back qualification of the skill sync) opens a named system
context for that one read and hands back only what the caller is allowed to know; a policy is never widened for it. A
name that may be opened from a tenant or agent request without being counted as an escalation is listed in
`SANCTIONED_ESCALATIONS` (`src/db/context.ts`) with the reason next to it, for the `system` kind only.

**An agent's own skills belong to the agent's home tenant** (rows `agent/<agent>/<dir>`). The home tenant is `default` for
an agent that serves no tenant, the tenant for one that serves one, and none for a shared agent, which gets no new skill
of its own (`src/db/skill-home.ts`). A canonical file is generated only from a `fleet` row or a row of the home tenant of
the agent in the id, so a tenant cannot plant a file into the directory of an agent of another tenant. The `skill-home`
system context only reads (one tenant id, or whether a row exists); every write runs in the caller's context. Not
covered: `rm` or a shell write on a skill file does not reach the database, the next regeneration restores the file from
the row; a skill is deleted through the API.

Migration 0014 moves the existing `fleet` agent skills to the home tenant. It needs the owner database URL, as every
schema step does. A code rollback alone is not enough, run the whole reverse block in the header of the migration file. It also removes the `schema_version` row of 14, so
that the next deploy moves the rows again, and is valid only while 14 is the highest applied version.

## PostgreSQL test harness

The tests that need a PostgreSQL server are the `src/**/*.pg.test.ts` files. The default `vitest run` excludes them
with that one glob, so the default suite has no test that skips when there is no server; `npm run test:pg`
(`vitest.pg.config.ts`) runs them and fails before any test when `MARVEEN_PG_TEST_URL` is missing or the server does not
answer. The variable is the admin URL of a throwaway server (the `pg-parity` CI job uses a `postgres:16` service container).

Run the suite on a server of its own with `npm run test:pg:local`. Create the cluster once with
`scripts/pg-test-cluster.sh init` (en_US.UTF-8, as CI has it: the collation and accent cells fail under C); the run starts
it when it is stopped. `scripts/pg-test-cluster.sh` starts a PostgreSQL 16 with
its own data directory and port (55432 by default; 5432 is refused), password-protected over TCP. The admin URL reaches
the run through the environment and is never printed. `scripts/pg-test-cluster.sh destroy` deletes the directory, and
only a directory that carries the script's marker. The module suites run on the same cluster:
`bash scripts/pg-test-cluster.sh run -- npm run test:pg-modules`.

The harness refuses a server that holds the live database, the one named `marveen`. `assertNotLiveCluster` reads
`pg_database` once and throws `PgTestLiveClusterError` before any `CREATE ROLE`, `ALTER ROLE`, `CREATE DATABASE` or
`DROP`. `ensurePgTestRoles`, `createPgTestDb` and `dropPgTemplate` call it before they take the advisory lock, and the
global setup calls it before the sweep, which drops databases. Cells pin the decision against a fake client, and each
entry point and the global setup against a spied client: a refused call must issue only the guard SELECT. The end-to-end
check on a server that holds a database with the live name is done by hand, as follows.

Checking the guard by hand, on the throwaway cluster only: create a database named `marveen` there, then call the three
entry points with that server's URL. Each must throw `PgTestLiveClusterError`, and the `marveen*` roles and databases
must not change. Drop the imitation database afterwards. With the check disabled in `assertNotLiveCluster`, the same run
creates the three roles and the template, which is the failure the check exists to catch.

`src/__tests__/helpers/pg-test-db.ts` gives every test file its own database, cloned from a template that holds the
baseline (`src/migrations-pg/*.sql`, applied in file-name order). The template name carries a hash of that SQL, so a
changed baseline builds a new template. Building and cloning run under one advisory lock (PostgreSQL refuses to clone
a template another session is using), and a template is built under a temporary name and renamed when complete. A
`bigint` is read as a JS number and a value beyond `Number.MAX_SAFE_INTEGER` throws instead of rounding.

`src/__tests__/pg/baseline-parity.pg.test.ts` compares the baseline with the SQLite chain (tables, columns, keys,
`CHECK`s, indexes, triggers) and runs its own mutants: DDL changes inside a rolled-back transaction that the comparison
must report. Nothing in `src/` uses PostgreSQL yet; the facade has one working backend, SQLite.

## The PostgreSQL adapter

`createPgDbx(pool)` in `src/db/pg/` implements the same `Dbx` on a `pg` Pool. The production boot reaches it on a PostgreSQL
install: `bootProcessDatabase` (`src/process-db-boot.ts`, via `initDatabaseAsync` to `bootPgBackend` in `src/db/pg-boot.ts`) switches `dbx` to the adapter when `MARVEEN_PG_URL` is set, and leaves
it on the SQLite facade otherwise. What is different, and why:

| | SQLite facade | PostgreSQL adapter |
|---|---|---|
| Concurrency | one connection, one FIFO lock: a transaction holds it from `BEGIN` to `COMMIT` | the pool: two transactions run side by side on two connections (`READ COMMITTED`), a conflicting `UPDATE` waits for the row |
| `mode: 'immediate'` | `BEGIN IMMEDIATE` | ignored, a plain `BEGIN` |
| A statement outside `dbx.tx` | one statement on the connection | `BEGIN`, the tenant context, the statement, `COMMIT`: four round trips on one connection |
| Nested `tx` | `SAVEPOINT` | `SAVEPOINT`; without it a failed statement leaves the transaction aborted and the next one fails with `25P02` |
| `dbx.*` inside a transaction body | joins the transaction through the async context | throws `dbx: use the tx handle inside a transaction body`; `dbx.tx(fn, { ambient: true })` allows it and the call runs on another connection, outside the transaction (a pool of one connection then waits for itself) |
| `run().changes` | rows changed | the driver's row count (`INSERT ... ON CONFLICT DO NOTHING` that skipped the row is 0) |
| `run().lastInsertRowid` | the rowid | always 0: use `RETURNING id` and `get` |
| `bigint` | number | number, checked: a value beyond `Number.MAX_SAFE_INTEGER` throws |
| `SUM()` of a bigint column, `AVG()` of an integer or numeric column | a number | `numeric`, which arrives as a STRING (exact decimals are not floats; `AVG()` of a double precision column is a float and arrives as a number): the ported statement casts where a number is wanted, `SUM(x)::bigint`, `AVG(x)::float8`. `SUM()` of smallint or integer columns and `count(*)` are int8 and arrive as numbers |
| A column alias in camelCase | kept as written | an unquoted alias is folded to lower case (`AS inputTokens` comes back as `inputtokens`): quote it (`AS "inputTokens"`) or use snake_case and map in the caller |
| A fraction into an `INTEGER` column | stored as a REAL, silently | `22P02` (invalid input syntax for type bigint): the caller rounds before binding (`Math.trunc`, `Math.floor`). PostgreSQL failing loudly is the safe direction |
| An older build on a newer database | the SQLite runner applies what is above the highest recorded version and does not look back | the PG runner is strict: an applied version whose file is gone is an error, so a build older than the database refuses to start (the rollback of a bad release is a database restore). Tolerating newer versions is a decision of the backend switch, with expand-only migrations across a release |

**The tenant context.** Every transaction starts with one statement that sets five transaction-local settings from
`currentDbContext()`: `app.tenant_id`, `app.role` (the role as it is: `system`, `tenant`, `agent`, `admin`, `viewer` or `public`), `app.agent_id`, `app.job` (the name of every named role: `system`, `admin`, `viewer`, `public`; empty for `tenant` and `agent`) and `app.user_id` (the id of the dashboard user of a session-authenticated request, put there by `runAsRequest`; empty for a token, a job and a request without a session, and not carried into a nested `runAs`). A
policy reads them with `current_setting('app.tenant_id', true)`. Without a context all five are the empty string, never a
default tenant, so a policy that compares with them finds nothing. The values are taken once, when the transaction
opens; a `runAs` inside the body does not change them. They are transaction-local on purpose: they end with the
transaction, so a connection that goes back to the pool carries nothing. The adapter gives a connection back only after
`COMMIT` or `ROLLBACK` (a connection whose `ROLLBACK` failed, or that raised an error while it was checked out, is
destroyed instead). The context is never set in the same statement as the work (no CTE around a statement): PostgreSQL does
not promise the order in which a row-level policy and such a CTE are evaluated.

**The price.** A lone statement is four round trips on a connection where SQLite has none; one plain round trip took about
0.26 ms on a CI runner, so the context and the transaction wrapper cost roughly four times the bare round trip. The context
is a statement of its own, not folded into the work, on purpose (see above). A transaction pays the `BEGIN`, the context and the `COMMIT` once.
A hot path that runs several statements opens `dbx.tx` once and uses the handle; the hot paths (kanban, audit, tasks,
agents, observability) move into an explicit `dbx.tx` when their modules are ported.

**A body that swallows an error.** After a failed statement the transaction is aborted. If the body catches the error and
returns normally, `COMMIT` does not fail, the server answers with the command tag `ROLLBACK` and the writes are gone. The
adapter checks the tag and rejects the transaction instead of reporting a success that did not happen. A failure that is
meant to be survived goes in a nested `tx`.

**Statement text.** The same text the SQLite facade takes: positional `?`, or one object for `@name` (the same name twice
binds once). The translator to `$n` is a scanner: quoted text, quoted identifiers, `--` and nested `/* */` comments, `E''`
strings and dollar-quoted bodies are data. It refuses `?` and `@name` in one statement, a native `$n`, a parameter count
that does not match and a missing name. It does not translate the jsonb operators `?`, `?|`, `?&` (write
`jsonb_exists`, `jsonb_exists_any`, `jsonb_exists_all`), it refuses the jsonb operator `@?` with an error (write
`jsonb_path_exists`; the `@` would read as an operator and bind the next value to the wrong place), and the PostgreSQL
absolute-value prefix `@x` must be written `abs(x)`. SQLite's `?NNN`, `:name` and `$name` are not part of the facade.

**Limits.** The pool settings come from `pgPoolConfig(connectionString)`: `statement_timeout` (30 s), `lock_timeout` (10 s),
`idle_in_transaction_session_timeout` (60 s), the wait for a free connection (10 s) and the pool size (10), each with an
environment variable (`DB_PG_STATEMENT_TIMEOUT_MS`, `DB_PG_LOCK_TIMEOUT_MS`, `DB_PG_IDLE_IN_TX_TIMEOUT_MS`,
`DB_PG_CONNECT_TIMEOUT_MS`, `DB_PG_POOL_MAX`; 0 switches a timeout off, an invalid value is ignored with a warning). A
transaction open longer than `DB_TX_WARN_MS` is logged with where it was opened, as on SQLite. `pgErrorCode(err)` returns
the SQLSTATE (`23505` unique, `40001` serialization, `40P01` deadlock, `25P02` aborted transaction); the unique-violation
check of the routes (`isUniqueViolationOn`) recognises both drivers, and for PostgreSQL needs the English server message
(an expression index or a localized message is not matched and the error propagates).

**Not covered.** A statement PostgreSQL refuses inside a transaction (`VACUUM`, `CREATE INDEX CONCURRENTLY`, `CREATE
DATABASE`) cannot go through this facade. The wiring (`DB_BACKEND`), the row-level-security roles and policies, the
pgvector are later steps (the `useTestDb` PostgreSQL mode is described below).

## The PostgreSQL test mode

`useTestDb()` (`src/__tests__/helpers/with-test-db.ts`) is the one entry point of a test that needs the database. With
`MARVEEN_TEST_DB=pg` (and `MARVEEN_PG_TEST_URL`, the admin URL of a throwaway server) the same call runs the test on
PostgreSQL and the test body does not change. Any other value than `pg` or `sqlite` is an error, so a typo cannot run
SQLite quietly.

**One database per test.** Before each test a database is cloned from the baseline template (`pg-test-db.ts`), `dbx` is
pointed at the PG adapter on a pool of that clone (`useDbxBackend`), and after the test the pool is closed and the clone
dropped. A per-file database with a `TRUNCATE` between the tests was measured against it (85 tables on a local server):
a clone took p50 169 ms and p95 200 ms, a `TRUNCATE ... RESTART IDENTITY CASCADE` of the 84 tables without seed rows
took p50 183 ms and p95 212 ms even on empty tables, plus the seed would have to be written back. The cost is the same
and a clone cannot leak a row or a sequence value. The whole `useTestDb` set runs in about 90 s on four workers of an
idle development machine.

**No SQLite handle.** In this mode `db` stays unset: a test or a module that still reads the raw handle fails with a
`TypeError` instead of quietly running against a second database. A run with the SQLite database opened beside the PG
one was tried and dropped: the rows a test writes through the raw handle are invisible to the reads that go to PG, and
it hides exactly the leaks this mode exists to find.

**The seed.** The baseline carries the rows the SQLite migration chain seeds (the default tenant, `system_config`, the
autonomy categories, `model_profile_map`, the egress allowlist, the telemetry export state) and the `unixepoch()`
function, so a clone looks like a migrated SQLite database. The block is generated from the migrated SQLite chain by
`scripts/generate-pg-baseline-seed.ts` (never typed by hand), and `seed-parity.pg.test.ts` holds the two to each other,
table by table, with mutants.

### The synchronous caches on PostgreSQL

`system_config`, `model_profile_map` and `agent_settings` are read synchronously from an in-memory cache. On SQLite the
cache is loaded from the handle and belongs to that handle. On PostgreSQL there is no handle, so:

- the cache is loaded through the facade (`loadSystemConfigCacheAsync`, `loadModelProfileMapCacheAsync`,
  `loadAgentSettingsCacheAsync`); `useTestDb` does it right after the switch, outside any transaction;
- the owner of a fill is the BACKEND: `dbxBackendEpoch()` counts every `useDbxBackend` call, and a cache filled under
  one epoch is not served under another (`src/db/cache-owner.ts`). A cache that belongs to the previous test's database is
  never read by the next test. On SQLite the owner stays the handle, byte for byte as before;
- a reader with nothing loaded throws `cache not loaded in PG mode: call load...CacheAsync()` instead of a `TypeError`
  on the missing handle;
- a write reads its row back through `dbx.get` and awaits it (`cacheAfter...WriteAsync`). A read-back that finishes after
  the backend was switched lands in the old map and is dropped, so a slow write cannot put a stale row into the next
  cache.

Known limit: a load that races a write on the same epoch can leave the cache one write behind. It only happens at boot,
the same class as overlapping writers; cross-process invalidation belongs to the boot-chain step. A few synchronous
reload call sites outside the cache modules still use the SQLite handle; they move with the PostgreSQL port of those
modules.

### Which test files run in PG mode

Every test file that imports the helper and calls `useTestDb` is in exactly ONE of two lists in
`src/__tests__/helpers/pg-modules.ts`: `PORTED` (it also runs in PG mode, next to its SQLite run in the default suite:
the double CI) or `EXCLUDED`, with a reason code. `pg-modules-partition.test.ts` fails for a file in neither list, a stale
entry, an unknown code and an excluded count above `EXCLUDED_BASELINE`; the baseline only goes down and is lowered by hand
in the commit that ports a file. `npm run test:pg-modules` runs the ported list in PG mode (a CI step of the `pg-parity`
job); `MARVEEN_PG_MODULES_ALL=1` runs every file instead, to re-measure what is still red.

| Code | Files | Meaning |
|---|---|---|
| `p2-4-concurrency` | 0 | the test is about SQLite's one-connection concurrency semantics: replaced in P2-4 |
| `raw-db` | 0 | the test or the module under test still reads the raw SQLite handle |
| `vec` | 1 | needs sqlite-vec: Phase 3 |
| `sqlite-only` | 2 | the subject is the SQLite side of the facade or of the test harness itself |
| `unported-sql` | 0 | SQL that has no common text for both dialects yet |
| `sync-cache` | 0 | the synchronous cache and its loader (they move with the async cache load) |
| `boot-twin` | 0 | the synchronous boot chain |
| `fts` | 0 | needs FTS5: Phase 3 |

116 files are ported, 3 are excluded. The numbers are a snapshot of the lists, the lists are the authority.

### Moving a test onto the facade

`node tools/codemod/codemod.mjs --tests <file>...` rewrites `db.prepare(sql).get|all|run(...)` and `db.exec(sql)` in the
test bodies to `await dbx.*` (the handle is `db` imported from `db.js`, `getDb()`, or a local alias of it). What it only
reports is the manual list: `db.transaction`, `vi.spyOn` on the handle, a handle passed to a helper, a handle the test
opened itself, and a thrown-error assertion on a converted call (`expect(() => f()).toThrow()` can never fail once `f` is
async; write `await expect(f()).rejects.toThrow()`). A rewritten test also runs on SQLite, so the conversion must not
loosen an assertion.

### What PG mode does not cover yet

The dialect tokens (`rowid`, `INSERT OR`, `GLOB`, `COLLATE NOCASE`, `AUTOINCREMENT`, `PRAGMA`, and a raw `LIKE`: SQLite folds
ASCII case there, PostgreSQL does not, so a query uses `likeNoCase()` from `db/dialect.ts` instead; `GROUP_CONCAT(DISTINCT x)`, which `groupConcatDistinct()` spells for both engines) and `dbx.*` calls that
sit inside a transaction body without the `tx` handle (the adapter refuses them, see above) are source changes of the
modules themselves, done with the next step. A file that needs one of them stays `EXCLUDED` until its module is ported.
