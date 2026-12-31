-- The in-place conversion, one transaction: the roles, the text search configuration and the functions take their new
-- names, the two column defaults go, and schema_version records the new baseline. No data is moved, no policy and no
-- function body is rewritten: they follow the object ids. A failure before COMMIT leaves nothing changed.
--
-- Run through cutover.sh. Variables: apply (only the value 1 commits), system_id, port, database, map, names,
-- baseline_sha256, csv. An unset one stops the script before anything changes.
\set ON_ERROR_STOP on
\if :{?apply}
\else
\set apply 0
\endif
SELECT (:'apply' = '1') AS do_commit \gset

BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path = pg_catalog;
SELECT set_config('cutover.system_id', :'system_id', true), set_config('cutover.port', :'port', true),
       set_config('cutover.database', :'database', true), set_config('cutover.map', :'map', true),
       set_config('cutover.names', :'names', true), set_config('cutover.baseline', :'baseline_sha256', true) \g /dev/null

\ir guard.sql

SELECT pg_temp.cutover_assert_target() \g /dev/null
SELECT pg_temp.cutover_assert_quiet() \g /dev/null

-- the expected start: the old chain, all 15 files of it, and no verifier that the rename would clear
DO $$
DECLARE
  old_chain text := current_setting('cutover.names')::jsonb ->> 'old_chain_v1_checksum';
BEGIN
  IF current_setting('cutover.baseline') !~ '^[0-9a-f]{64}$' OR current_setting('cutover.baseline') = old_chain THEN
    RAISE EXCEPTION 'baseline_sha256 is not the checksum of a new baseline';
  END IF;
  IF (SELECT count(*) <> 15 OR max(version) IS DISTINCT FROM 15 FROM public.schema_version)
     OR (SELECT checksum FROM public.schema_version WHERE version = 1) IS DISTINCT FROM old_chain THEN
    RAISE EXCEPTION 'schema_version is not the 15-file old chain: run preflight to see the state';
  END IF;
  IF (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.schema_version'::regclass AND attnum > 0 AND NOT attisdropped) <> 4 THEN
    RAISE EXCEPTION 'schema_version does not have its four columns: the saved rows would not be the whole table';
  END IF;
  PERFORM set_config('cutover.egress', (SELECT count(*)::text FROM public.egress_allowlist), true);
END $$;
SELECT pg_temp.cutover_assert_no_md5() \g /dev/null

-- After the guard, and on a real run only: the rows that schema_version loses, for revert
\if :do_commit
\o :csv
COPY (SELECT version, applied_at, description, checksum FROM public.schema_version ORDER BY version) TO STDOUT WITH (FORMAT csv);
\o
\endif

DO $$
DECLARE
  r jsonb;
  d record;
BEGIN
  FOR r IN SELECT value FROM jsonb_array_elements(current_setting('cutover.map')::jsonb -> 'renames') LOOP
    PERFORM pg_temp.cutover_rename(r ->> 'from', r ->> 'to', false);
  END LOOP;
  FOR r IN SELECT value FROM jsonb_array_elements(current_setting('cutover.names')::jsonb -> 'optional_roles') LOOP
    PERFORM pg_temp.cutover_rename(r ->> 'from', r ->> 'to', true);
  END LOOP;
  FOR d IN SELECT * FROM pg_temp.cutover_defaults() LOOP
    IF pg_temp.cutover_column_default(d.table_name, d.column_name) IS DISTINCT FROM d.old_default THEN
      RAISE EXCEPTION '%.% does not have the expected default', d.table_name, d.column_name;
    END IF;
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I DROP DEFAULT', d.table_name, d.column_name);
  END LOOP;
END $$;

DELETE FROM public.schema_version;
INSERT INTO public.schema_version (version, applied_at, description, checksum)
VALUES (1, extract(epoch FROM now())::bigint, 'baseline', :'baseline_sha256');

-- Assertions. Literal names, never read from the map: a rename that is missing from the map must fail here.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('marveen_owner', 'marveen_app', 'marveen_backup', 'marveen_drill')) THEN
    RAISE EXCEPTION 'assertion: an old role name is left';
  END IF;
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('fleet_owner', 'fleet_app', 'fleet_backup')) <> 3 THEN
    RAISE EXCEPTION 'assertion: a new role is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND starts_with(proname, 'marveen_')) THEN
    RAISE EXCEPTION 'assertion: a function with the old prefix is left';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_ts_config WHERE starts_with(cfgname, 'marveen')) THEN
    RAISE EXCEPTION 'assertion: a text search configuration with the old name is left';
  END IF;
  IF pg_temp.cutover_column_default('memories', 'agent_id') IS NOT NULL
     OR pg_temp.cutover_column_default('idea_box', 'source') IS NOT NULL THEN
    RAISE EXCEPTION 'assertion: a column default is left';
  END IF;
  IF (SELECT count(*) <> 1 OR max(version) IS DISTINCT FROM 1 FROM public.schema_version) THEN
    RAISE EXCEPTION 'assertion: schema_version is not the one baseline row';
  END IF;
  IF (SELECT count(*)::text FROM public.egress_allowlist) IS DISTINCT FROM current_setting('cutover.egress') THEN
    RAISE EXCEPTION 'assertion: the egress rows changed';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_authid
              WHERE rolname IN ('fleet_owner', 'fleet_app', 'fleet_backup', 'fleet_drill')
                AND rolpassword IS NOT NULL AND NOT starts_with(rolpassword, 'SCRAM-SHA-256$')) THEN
    RAISE EXCEPTION 'assertion: a password verifier is not scram';
  END IF;
END $$;

-- again, as late as it can be asked: something may have connected while the statements above ran
SELECT pg_temp.cutover_assert_quiet() \g /dev/null

\if :do_commit
COMMIT;
\echo 'convert: COMMITTED'
\else
ROLLBACK;
\echo 'convert: DRY RUN passed, rolled back, nothing changed'
\endif
