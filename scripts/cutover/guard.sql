-- Shared by convert.sql and revert.sql, inside their transaction: the target guard, the quiet-database check and the
-- rename of one object. Everything lives in pg_temp, so a rolled back or ended session leaves nothing behind.

-- The server is the one preflight showed, and the connecting role is a superuser that no rename touches.
CREATE FUNCTION pg_temp.cutover_assert_target() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  map jsonb := current_setting('cutover.map')::jsonb;
  names jsonb := current_setting('cutover.names')::jsonb;
BEGIN
  IF (SELECT system_identifier::text FROM pg_control_system()) IS DISTINCT FROM current_setting('cutover.system_id') THEN
    RAISE EXCEPTION 'wrong cluster: its system identifier differs from --system-id';
  END IF;
  IF current_setting('port') IS DISTINCT FROM current_setting('cutover.port') THEN
    RAISE EXCEPTION 'wrong server: it listens on port %, not on --port', current_setting('port');
  END IF;
  IF current_database() IS DISTINCT FROM current_setting('cutover.database')
     OR current_database() IS DISTINCT FROM names -> 'database' ->> 'from' THEN
    RAISE EXCEPTION 'convert and revert run on the database "%" (before the database rename, or after it is renamed back)',
      names -> 'database' ->> 'from';
  END IF;
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'the connecting role must be a superuser';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements((map -> 'renames') || (names -> 'optional_roles')) r
     WHERE current_user IN (r ->> 'from', r ->> 'to') OR session_user IN (r ->> 'from', r ->> 'to')
  ) THEN
    RAISE EXCEPTION 'connect as a superuser that is none of the renamed roles';
  END IF;
END $$;

-- Renaming a role refuses only the session's own user: a running application does not stop it by itself. So nobody else
-- may be on the database, and no prepared transaction may be open on it.
CREATE FUNCTION pg_temp.cutover_assert_quiet() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  sessions bigint;
  prepared bigint;
BEGIN
  -- pg_stat_activity is a snapshot inside a transaction: drop it, or the second check reads the first one's answer
  PERFORM pg_stat_clear_snapshot();
  SELECT count(*) INTO sessions FROM pg_stat_activity
   WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend';
  SELECT count(*) INTO prepared FROM pg_prepared_xacts WHERE database = current_database();
  IF sessions > 0 OR prepared > 0 THEN
    RAISE EXCEPTION 'the database is in use: % other client session(s), % prepared transaction(s). Stop everything first',
      sessions, prepared;
  END IF;
END $$;

-- One name of the rename map: it is a role, a text search configuration or a function of public, and exactly one of
-- them. A name that matches nothing, or more than one thing, raises; an optional name may be absent.
CREATE FUNCTION pg_temp.cutover_rename(source text, target text, optional boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  roles bigint;
  configurations bigint;
  functions bigint;
BEGIN
  SELECT count(*) INTO roles FROM pg_roles WHERE rolname = source;
  SELECT count(*) INTO configurations FROM pg_ts_config WHERE cfgname = source AND cfgnamespace = 'public'::regnamespace;
  SELECT count(*) INTO functions FROM pg_proc WHERE proname = source AND pronamespace = 'public'::regnamespace;
  IF optional AND roles + configurations + functions = 0 THEN
    RAISE NOTICE 'skipped, not on this cluster: %', source;
    RETURN;
  END IF;
  IF roles + configurations + functions <> 1 THEN
    RAISE EXCEPTION 'rename %: expected exactly one object with that name, found %', source, roles + configurations + functions;
  END IF;
  IF roles = 1 THEN
    EXECUTE format('ALTER ROLE %I RENAME TO %I', source, target);
  ELSIF configurations = 1 THEN
    EXECUTE format('ALTER TEXT SEARCH CONFIGURATION public.%I RENAME TO %I', source, target);
  ELSE
    EXECUTE format('ALTER FUNCTION %s RENAME TO %I',
      (SELECT oid::regprocedure FROM pg_proc WHERE proname = source AND pronamespace = 'public'::regnamespace), target);
  END IF;
END $$;

-- The column defaults the map declares as removed: one row per column, with the default the old chain had.
CREATE FUNCTION pg_temp.cutover_defaults() RETURNS TABLE (table_name text, column_name text, old_default text)
LANGUAGE plpgsql AS $$
DECLARE
  r jsonb;
  parts text[];
BEGIN
  FOR r IN SELECT value FROM jsonb_array_elements(current_setting('cutover.map')::jsonb -> 'replacements') LOOP
    CONTINUE WHEN r ->> 'section' = 'seed-rows' AND r ->> 'key' = 'seed public.schema_version';
    parts := regexp_match(r ->> 'key', '^column public\.([a-z_]+)\.([a-z_]+)$');
    IF r ->> 'section' <> 'columns' OR parts IS NULL THEN
      RAISE EXCEPTION 'the rename map holds a replacement these scripts do not know: %', r ->> 'key';
    END IF;
    table_name := parts[1];
    column_name := parts[2];
    -- only a plain text literal is put back by revert: nothing else from the map is ever run as SQL
    old_default := substring(r ->> 'from' FROM ' default=(''[A-Za-z0-9_-]+''::text) collation=');
    IF old_default IS NULL OR position(' default=- collation=' IN r ->> 'to') = 0 THEN
      RAISE EXCEPTION 'the rename map changes % in a way these scripts do not know', r ->> 'key';
    END IF;
    RETURN NEXT;
  END LOOP;
END $$;

-- The expression of a column's default, NULL when it has none.
CREATE FUNCTION pg_temp.cutover_column_default(table_name text, column_name text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT pg_get_expr(d.adbin, d.adrelid)
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = format('public.%I', $1)::regclass AND a.attname = $2 AND NOT a.attisdropped
$$;

-- No role of the cluster names may be left with an md5 verifier: a role rename clears it (the name is its salt).
CREATE FUNCTION pg_temp.cutover_assert_no_md5() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  found text;
BEGIN
  SELECT string_agg(a.rolname, ', ' ORDER BY a.rolname) INTO found
    FROM pg_authid a
    JOIN jsonb_array_elements((current_setting('cutover.map')::jsonb -> 'renames')
                              || (current_setting('cutover.names')::jsonb -> 'optional_roles')) r
      ON a.rolname IN (r ->> 'from', r ->> 'to')
   WHERE a.rolpassword LIKE 'md5%';
  IF found IS NOT NULL THEN
    RAISE EXCEPTION 'md5 password verifier on: %. A role rename would clear it: set the password again as scram first', found;
  END IF;
END $$;
