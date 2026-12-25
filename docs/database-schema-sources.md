# Where the database schema comes from

The product runs on PostgreSQL only. Its schema is the numbered files in `src/migrations-pg/`, applied by the PostgreSQL
runner (`src/db-migrations-pg.ts`). There is no other source. The SQLite migration chain the baseline was cut from
(`src/migrations/`, its runner and its parity tests) was removed; the history of that cut is in the baseline's header.

Add DDL only as a numbered migration. If a schema object is created anywhere else, it is a defect to fix, not an entry to add.

## The PostgreSQL baseline

`src/migrations-pg/0001_baseline.sql` is the schema at the cut point (the SQLite `schema_version` 95), written as PostgreSQL.
Its header lists the type map and what the baseline leaves out, as it stood when it was cut.

- Types: `TEXT` is `text`, `INTEGER` is `bigint`, `REAL` is `double precision`, `BLOB` is `bytea`; the columns that hold
  0 or 1 are `smallint` with `CHECK (col IN (0, 1))` (not `boolean`, the code compares them with `= 1`);
  `unixepoch()` is `floor(extract(epoch from now()))::bigint`.
- `kanban_cards` has no rowid in PostgreSQL: its running number is the identity column `seq`.

Known stale history: the comments of `0001_baseline.sql` and of `0008_cost_budgets_amount.sql` still name the removed
generator (`scripts/generate-pg-baseline-seed.ts`) and the removed twins helper (`helpers/pg-twins.ts`). They are kept
byte for byte, because the migration files are pinned by sha256 and an applied file must not change. Read those
references as history.

## Tests that hold the schema

- `src/__tests__/pg/schema-snapshot.pg.test.ts` holds the catalog of the database (tables, columns, keys, `CHECK`s,
  indexes, triggers, row-level security, functions) against `src/__tests__/fixtures/pg-schema-snapshot.pg16.txt`. A
  deliberate change is regenerated with `PG_SCHEMA_SNAPSHOT_UPDATE=1` (refused under CI).
- `src/__tests__/fixtures/migrations-pg.sha256` pins the sha256 of every migration file. The check is in
  `src/__tests__/migrations-pg-pins.test.ts`, which runs in the default suite. A changed file fails it: write a new numbered
  file instead.
- `src/__tests__/pg/memories-blank-check.pg.test.ts` checks that the not-blank `CHECK` on `memories.content` blanks exactly
  the code points `src/blank-content.ts` blanks.
- `src/__tests__/pg/seed-parity.pg.test.ts` and `seed-pin.pg.test.ts` pin the seed rows of the six seeded tables (row
  counts and digests).
- `src/__tests__/pg/baseline-parity.pg.test.ts` holds the behaviour the `CHECK`s and triggers were ported for.

Run the PostgreSQL tests locally with a throwaway server: `MARVEEN_PG_TEST_URL=postgres://... npm run test:pg` (see
`docs/db-facade.md`).

## The PostgreSQL runner

`src/db-migrations-pg.ts` applies the numbered files of `src/migrations-pg/` (`NNNN_description.sql`; a `.sql` file with
another name is an error, it would never run). Migration numbers are not required to be contiguous: the runner orders
files by version and applies everything above the highest recorded one.

- Each file runs in one transaction together with its `schema_version` row (`version`, `applied_at`, `description`,
  `checksum`). A file that fails leaves nothing behind, the files before it stay.
- A session advisory lock covers the whole run, so two processes that start together apply every file once between them.
  The wait for the lock is bounded (`lockTimeoutMs`, default 60 s): a stuck migrator fails the later start with a message
  that names the lock instead of blocking it for ever.
- An applied file that changed (its checksum), an applied version whose file is gone, and an unapplied file below an
  applied one (merged out of order) are errors. There is no tolerance for "already exists": PostgreSQL has
  `ADD COLUMN IF NOT EXISTS` natively and a file that wants it says so.
- A file does not end the runner's transaction: no `COMMIT`, `ROLLBACK` or `BEGIN` in it (not even `COMMIT; BEGIN;`). The
  runner reads `txid_current()` before and after the file; a different id is the error `file ended the transaction` and
  no version row is written. What the file did before its own `COMMIT` may already be committed, and the message says so.
- The pool's `statement_timeout` does not apply to the file section (a backfill can run for minutes). The runner turns it
  off for that transaction only (a transaction-local setting), so it is back on the connection afterwards.
- The build copies `src/migrations-pg/` to `dist/migrations-pg/` (tsc does not emit `.sql`); the runner's default
  directory is `migrations-pg` next to the compiled module.
- `schema_version` is looked up on the `search_path`, not in `public`.
- Files are compared byte for byte, so `.gitattributes` keeps `*.sql` at LF on every checkout.
- A file runs inside a transaction, so `CREATE INDEX CONCURRENTLY`, `VACUUM`, `ALTER SYSTEM` and `CREATE DATABASE` cannot
  be in one; such a step is run by hand before the file that needs it, and the file says so in a comment.

The production boot calls the runner on a PostgreSQL install (`src/db/pg-boot.ts`).
