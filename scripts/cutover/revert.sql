-- The reverse of convert.sql, one transaction: the old names, the two column defaults and the saved schema_version
-- rows. The data stays. The database is renamed back BEFORE this runs.
--
-- Run through cutover.sh from the cutover checkout (it needs the rename map). Variables: apply (only the value 1
-- commits), system_id, port, database, map, names, baseline_sha256; the saved CSV arrives on standard input.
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
       set_config('cutover.names', :'names', true) \g /dev/null

\ir guard.sql

SELECT pg_temp.cutover_assert_target() \g /dev/null
SELECT pg_temp.cutover_assert_quiet() \g /dev/null

CREATE TEMP TABLE cutover_saved (version bigint, applied_at bigint, description text, checksum text) ON COMMIT DROP;
\copy pg_temp.cutover_saved from pstdin with (format csv)

-- the expected start: a converted database, and a file that holds the whole old chain
DO $$
DECLARE
  old_chain text := current_setting('cutover.names')::jsonb ->> 'old_chain_v1_checksum';
BEGIN
  IF (SELECT count(*) <> 1 OR max(version) IS DISTINCT FROM 1 FROM public.schema_version)
     OR (SELECT checksum FROM public.schema_version) IS NOT DISTINCT FROM old_chain THEN
    RAISE EXCEPTION 'this is not a converted database: run preflight to see the state';
  END IF;
  IF (SELECT count(*) <> 15 OR count(DISTINCT version) <> 15 OR min(version) <> 1 OR max(version) <> 15
        FROM pg_temp.cutover_saved)
     OR (SELECT checksum FROM pg_temp.cutover_saved WHERE version = 1) IS DISTINCT FROM old_chain THEN
    RAISE EXCEPTION 'the CSV does not hold the 15 rows of the old chain';
  END IF;
  PERFORM set_config('cutover.egress', (SELECT count(*)::text FROM public.egress_allowlist), true);
END $$;
SELECT pg_temp.cutover_assert_no_md5() \g /dev/null

DO $$
DECLARE
  r jsonb;
  d record;
BEGIN
  FOR r IN SELECT value FROM jsonb_array_elements(current_setting('cutover.map')::jsonb -> 'renames') LOOP
    PERFORM pg_temp.cutover_rename(r ->> 'to', r ->> 'from', false);
  END LOOP;
  FOR r IN SELECT value FROM jsonb_array_elements(current_setting('cutover.names')::jsonb -> 'optional_roles') LOOP
    PERFORM pg_temp.cutover_rename(r ->> 'to', r ->> 'from', true);
  END LOOP;
  FOR d IN SELECT * FROM pg_temp.cutover_defaults() LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I SET DEFAULT %s', d.table_name, d.column_name, d.old_default);
  END LOOP;
END $$;

DELETE FROM public.schema_version;
INSERT INTO public.schema_version (version, applied_at, description, checksum)
SELECT version, applied_at, description, checksum FROM pg_temp.cutover_saved;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('fleet_owner', 'fleet_app', 'fleet_backup', 'fleet_drill')) THEN
    RAISE EXCEPTION 'assertion: a new role name is left';
  END IF;
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('marveen_owner', 'marveen_app', 'marveen_backup')) <> 3 THEN
    RAISE EXCEPTION 'assertion: an old role is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND starts_with(proname, 'fleet_')) THEN
    RAISE EXCEPTION 'assertion: a function with the new prefix is left';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_ts_config WHERE starts_with(cfgname, 'fleet')) THEN
    RAISE EXCEPTION 'assertion: a text search configuration with the new name is left';
  END IF;
  IF pg_temp.cutover_column_default('memories', 'agent_id') IS DISTINCT FROM '''marveen''::text'
     OR pg_temp.cutover_column_default('idea_box', 'source') IS DISTINCT FROM '''marveen''::text' THEN
    RAISE EXCEPTION 'assertion: a column default is not back';
  END IF;
  IF (SELECT count(*) <> 15 OR max(version) IS DISTINCT FROM 15 FROM public.schema_version) THEN
    RAISE EXCEPTION 'assertion: schema_version is not the old chain';
  END IF;
  IF (SELECT count(*)::text FROM public.egress_allowlist) IS DISTINCT FROM current_setting('cutover.egress') THEN
    RAISE EXCEPTION 'assertion: the egress rows changed';
  END IF;
END $$;

SELECT pg_temp.cutover_assert_quiet() \g /dev/null

\if :do_commit
COMMIT;
\echo 'revert: COMMITTED'
\else
ROLLBACK;
\echo 'revert: DRY RUN passed, rolled back, nothing changed'
\endif
