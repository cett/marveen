# Cutover: what the scripts do, and what the owner does by hand

The window itself (what is stopped, backed up, built and started) is in the cutover plan. This file is the database
part: the order, the commands, and the way back from each state.

Rules for every command here:

- No password goes on a command line or into `PGPASSWORD`. `psql` asks for it, or reads the passfile.
- Passfiles and `.env` are edited in an editor, mode `0600`. No script opens them.
- Rehearsals never run against the live cluster: roles are cluster wide, a rename there renames the live roles.

`<target>` below stands for `--host <host> --port <port> --superuser <superuser>`. The superuser is none of the four
renamed roles.

## Where am I

```bash
bash scripts/cutover/cutover.sh preflight <target> --database marveen
```

(`--database fleet` once the database is renamed.) It changes nothing and prints the state, the blockers, the system
identifier, the data directory, the database names and the newest `applied_at`. Compare the last four with what you
know of the live cluster before you copy the system identifier into a later command.

| State | Database name | Next |
|---|---|---|
| `OLD` | `marveen` | `convert`, or nothing: the old installation is whole |
| `CONVERTED` | `marveen` | the database renames below (forward), or `revert` (way back) |
| `CONVERTED` | `fleet` | the remaining outside steps (forward), or rename back, then `revert` |
| `UNKNOWN` | any | stop. Do not run `convert` or `revert`; restore from the dump (below) if the database is damaged |

A connection lost during `convert` or `revert` is resolved the same way: run `preflight`, then follow the table.

## Forward

1. Dry run, then the real run. The dry run runs everything and rolls back, but takes real locks: window only.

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
4. New passfiles with the new role and database names. Keep the old files. The passwords do not change.
5. `.env`: keep a copy, then change the database URLs and keys.
6. One login per role, `psql -w` with the passfile: all of them must succeed.
7. Proof (GO needs it). Make `fleet_ref` on the same cluster as `docs/pg-provisioning.md` says (database, extensions,
   the baseline as `fleet_owner`, the backup grants), then compare. The two connection strings come from the
   environment, without a password (the passfile holds it):

   ```bash
   CATALOG_COMPARE_A_URL=<fleet> CATALOG_COMPARE_B_URL=<fleet_ref> \
   CATALOG_COMPARE_RENAMES=scripts/__tests__/pg-catalog-compare.empty-map.json \
     npx tsx scripts/pg-catalog-compare.ts --catalog-only --ignore-sequence-positions
   ```

   Pass is exit 3. Any difference is a NO-GO. The positions that the switch leaves out are checked on their own: this
   list is the same before and after the conversion. Then drop `fleet_ref`.

   ```sql
   SELECT schemaname, sequencename, last_value FROM pg_sequences ORDER BY 1, 2;
   ```

## Way back: reverse rename (keeps the data)

Stop everything first. Then, in this order:

1. Database names, connected to `postgres`:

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

Loses everything written after the dump. The roles are renamed back first, because the dump names them. Connected to
`postgres` as the superuser:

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
