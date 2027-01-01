# Cutover: what the scripts do, and what the owner does by hand

The window itself (what is stopped, backed up, built and started) is in the cutover plan. This file is the database
part: the order, the commands, and the way back from each state.

Rules for every command here:

- No password goes on a command line or into `PGPASSWORD`. `psql` asks for it, or reads the passfile. The two Node
  commands of step 7 cannot ask: they read the passfile.
- Passfiles and `.env` are changed by hand in an editor, or by the owner's window scripts: `window-files.sh` (passfiles, env, plists, restore), `window-backup.sh` (record and backup, which copy the env files, passfiles and plists into the backup folder) and `window-units.sh start` (which reads the one `MAIN_AGENT_ID` line to find the session). These are the only scripts that open them. The owner runs them; they print no value, and every file is mode `0600`.
- Rehearsals never run against the live cluster: roles are cluster wide, a rename there renames the live roles.

`<target>` below stands for `--host <host> --port <port> --superuser <superuser>`, and `<psql target>` for
`-h <host> -p <port> -U <superuser>`. The superuser is none of the four renamed roles.

## Where am I

```bash
bash scripts/cutover/cutover.sh preflight <target> --database marveen
```

(`--database fleet` once the database is renamed.) It changes nothing and prints the state, the blockers, the system
identifier, the data directory, the database names and the newest `applied_at`. Compare the last four with what you
know of the live cluster before you copy the system identifier into a later command.

**First check the `database:` line: it must name `marveen` or `fleet`.** A state read on any other database says
nothing about the installation (`preflight` also prints a "wrong database" blocker there).

| State | Database name | Next |
|---|---|---|
| `OLD` | `marveen` | `convert`, or nothing: the old installation is whole |
| `CONVERTED` | `marveen` | the database renames below (forward), or `revert` (way back) |
| `CONVERTED` | `fleet` | the remaining outside steps (forward), or rename back, then `revert` |
| `UNKNOWN` | any | **stop and check the target.** Run no `convert`, no `revert` and no restore. Check host, port, data directory and the `database:` line, then run `preflight` again on the right target |

Restore only when the target is confirmed (the live cluster, database `marveen` or `fleet`), `preflight` there still
says `UNKNOWN`, and you have established that the database itself is damaged.

A connection lost during `convert` or `revert` is resolved the same way: run `preflight`, then follow the table.

## Forward

1. First record the sequence positions: step 7 compares against this list, and after the conversion it is too late.

   ```bash
   psql -X -A -t -v ON_ERROR_STOP=1 <psql target> -d marveen -f scripts/cutover/sequences.sql > <backup folder>/sequences-before.txt
   ```

   Then the dry run and the real run. The dry run runs everything and rolls back, but takes real locks: window only.

   ```bash
   bash scripts/cutover/cutover.sh convert <target> --database marveen --system-id <id>
   bash scripts/cutover/cutover.sh convert <target> --database marveen --system-id <id> --apply --state-dir <dir>
   ```

   The second command prints `CSV: <file>`. **Copy that file into the window's backup folder.** Without it only the
   restore remains.

2. Database names, connected to `postgres`, with no other session. Drop leftover drill databases first (`preflight`
   names them). Skip the second line when there is no drill template.

   ```sql
   ALTER DATABASE marveen RENAME TO fleet;
   ALTER DATABASE marveen_drill_tpl RENAME TO fleet_drill_tpl;
   ```

3. `pg_hba.conf`, only if `preflight` named a line: keep a copy, edit, `SELECT pg_reload_conf();`, then
   `SELECT line_number, error FROM pg_hba_file_rules WHERE error IS NOT NULL;` must return nothing.
4. New passfiles with the new role and database names. Keep the old files. The passwords do not change. The two passfile names are `~/.pgpass-fleet-backup` (the backup role, read by `backup.sh`, `pre-modify-backup.sh` and the restore point) and `~/.pgpass-fleet-drill` (the drill role, read by `pg-restore-drill.sh`); the default database is `fleet`. The database field of the backup role's passfile (`~/.pgpass-fleet-backup`) is `*`: the restore drill reads it too, and its throwaway database name changes every run. The owner creates them with `bash scripts/cutover/window-files.sh passfiles --home <home> --apply` (a dry run first), or by hand, mode `0600`.
5. `.env`: keep a copy, then change the database URLs and keys. The `MAIN_AGENT_ID` key must stay in the `.env`, with its name and its value unchanged. The stock default is now `fleetward`, so a missing key would silently make the main agent `fleetward`, and the rows stored under the current id would have no owner. A missing key is a NO-GO. Record `GET /api/v1/main-agent` (its `agentId`) before the window starts; after the services start it must return the same id. Any other id is a NO-GO.
6. One login per role with a passfile; all of them must succeed (skip the last one when there is no drill role).

   The superuser, `fleet_owner` and `fleet_app` have no permanent passfile line (`docs/pg-provisioning.md`,
   "Passwords"). Make a window passfile for them in an editor, mode `0600`, outside the repository and the backup
   folder, one line each (`<host>:<port>:*:<role>:<password>`), and point the shell at it. It is deleted at the end
   of step 7, or first thing on a way back.

   ```bash
   export PGPASSFILE=<window passfile>
   psql -w -h <host> -p <port> -U fleet_owner  -d fleet    -c 'SELECT current_user'
   psql -w -h <host> -p <port> -U fleet_app    -d fleet    -c 'SELECT current_user'
   psql -w -h <host> -p <port> -U fleet_backup -d fleet    -c 'SELECT current_user'
   psql -w -h <host> -p <port> -U fleet_drill  -d postgres -c 'SELECT current_user'
   ```

   `fleet_backup` and `fleet_drill` read their own passfiles (`PGPASSFILE=<file>` in front of their lines).
7. Proof (GO needs it). Run from the cutover checkout, in the shell of step 6. Both rehearsals run the same three
   files and the same two Node commands.

   First the sequence positions, which the compare below leaves out. `SAME` must be printed:

   ```bash
   psql -X -A -t -v ON_ERROR_STOP=1 <psql target> -d fleet -f scripts/cutover/sequences.sql > <backup folder>/sequences-after.txt
   test -s <backup folder>/sequences-before.txt && diff <backup folder>/sequences-before.txt <backup folder>/sequences-after.txt && echo SAME
   ```

   Then a fresh installation beside the converted database: the database and its extensions, the baseline as
   `fleet_owner`, the backup grants. Each command must succeed before the next one.

   ```bash
   psql -X -v ON_ERROR_STOP=1 <psql target> -d postgres -f scripts/cutover/reference-create.sql
   CUTOVER_REFERENCE_URL=postgres://fleet_owner@<host>:<port>/fleet_ref npx tsx scripts/cutover/reference-baseline.ts src/migrations-pg
   psql -X -v ON_ERROR_STOP=1 <psql target> -d fleet_ref -f scripts/cutover/reference-grants.sql
   ```

   Then the compare. Both URLs use the superuser, without a password. A Node deprecation warning about `pgpass`, here
   or above, is not a failure:

   ```bash
   CATALOG_COMPARE_A_URL=postgres://<superuser>@<host>:<port>/fleet \
   CATALOG_COMPARE_B_URL=postgres://<superuser>@<host>:<port>/fleet_ref \
   CATALOG_COMPARE_RENAMES=scripts/__tests__/pg-catalog-compare.empty-map.json \
     npx tsx scripts/pg-catalog-compare.ts --catalog-only --ignore-sequence-positions; echo "exit $?"
   ```

   Pass is `exit 3` **and** both of these in the report: the line
   `RESULT: CATALOG OK, ROWS NOT COMPARED, SEQUENCE POSITIONS NOT COMPARED (not a full match)` and the list that
   starts `SEQUENCE POSITIONS NOT COMPARED (--ignore-sequence-positions):`. Anything else is a NO-GO.

   Then drop the reference database, delete the window passfile and clear the variable. This is the last step, and
   `GONE` must be printed:

   ```bash
   psql -X -v ON_ERROR_STOP=1 <psql target> -d postgres -c 'DROP DATABASE fleet_ref'
   rm <window passfile> && unset PGPASSFILE && test ! -e <window passfile> && echo GONE
   ```

8. Leftover env keys (GO needs it). The application and the gates read the `FLEET_` names only, so a key that still
   carries the old prefix is silently ignored. Run from the cutover checkout, in a new shell, as the user the services
   run as. `--root` is the live installation, not the cutover checkout; the password comes from the backup role's
   passfile:

   ```bash
   PGPASSFILE=<backup passfile> bash scripts/cutover/env-leftover-check.sh --root <live install dir> --host <host> --port <port>
   ```

   It prints places and key names only, never a value. It looks in `.env`, the secret mount, launchd plists, systemd
   units, the env blocks and hook commands of the settings and MCP files, the shell start files, the command schedules,
   the shell's own environment and `launchctl`. Only `GO: no old key found` is a pass. A finding (exit 1) or a place
   that could not be checked (exit 2) is a NO-GO. In particular an old `..._STORE_DIR` key stays a NO-GO until the owner
   has renamed it, or has moved or protected the directory it names. Reinstall the watchdog service after renaming.

## Way back: reverse rename (keeps the data)

Stop everything first. Then clean up what steps 6 and 7 left behind, also after a NO-GO: the reference database (a
second attempt cannot create it while it exists), the window passfile with the superuser password, and the variable
that still points at it. All lines are safe when the step was never reached, and `GONE` must be printed:

```bash
psql -X -v ON_ERROR_STOP=1 <psql target> -d postgres -c 'DROP DATABASE IF EXISTS fleet_ref'
rm -f <window passfile>
unset PGPASSFILE
test ! -e <window passfile> && echo GONE
```

Then, in this order:

1. Database names, connected to `postgres`. Skip the first line when the database was not renamed yet (`preflight`
   answers on `marveen`), and the second when there is no drill template or it was not renamed:

   ```sql
   ALTER DATABASE fleet RENAME TO marveen;
   ALTER DATABASE fleet_drill_tpl RENAME TO marveen_drill_tpl;
   ```

2. From the cutover checkout (before the old commit is checked out: `revert` needs the rename map):

   ```bash
   bash scripts/cutover/cutover.sh revert <target> --database marveen --system-id <id> --csv <file>
   bash scripts/cutover/cutover.sh revert <target> --database marveen --system-id <id> --csv <file> --apply
   ```

3. `pg_hba.conf`, passfiles and `.env` back from the copies; `pg_hba` reload.
4. Check out the recorded old commit.

## Way back: restore (only if the database is damaged)

Loses everything written after the dump. `<dump>` is the window's own dump in the backup folder, taken right after the
stop. Check it before anything is renamed: `shasum -a 256 <dump>` equals the recorded hash, and `pg_restore -l <dump>`
lists it.

Clean up what steps 6 and 7 left behind, in the shell that ran them (`GONE` must be printed):

```bash
psql -X -v ON_ERROR_STOP=1 <psql target> -d postgres -c 'DROP DATABASE IF EXISTS fleet_ref'
rm -f <window passfile>
unset PGPASSFILE
test ! -e <window passfile> && echo GONE
```

The roles are renamed back first, because the dump names them. Connected to `postgres` as the superuser:

```sql
ALTER ROLE fleet_owner RENAME TO marveen_owner;
ALTER ROLE fleet_app RENAME TO marveen_app;
ALTER ROLE fleet_backup RENAME TO marveen_backup;
ALTER ROLE fleet_drill RENAME TO marveen_drill;                 -- when it exists
ALTER DATABASE fleet_drill_tpl RENAME TO marveen_drill_tpl;     -- when it exists
ALTER DATABASE fleet RENAME TO marveen_failed;                  -- or: ALTER DATABASE marveen RENAME TO marveen_failed
```

A role that was not renamed (the state is `OLD` or the conversion never committed) needs no `ALTER ROLE`. Then:

```bash
pg_restore --host <host> --port <port> --username <superuser> --create --exit-on-error --dbname postgres <dump>
```

Keep `marveen_failed`; do not drop it in the window. Then steps 3 and 4 of the reverse rename.

## Rehearsal

```bash
bash scripts/cutover/rehearsal.sh --old-ref <pre-cutover commit> --new-ref <cutover commit>
```

It makes its own cluster on port 55471 (`--port` changes it), with invented data, and deletes it at the end.
