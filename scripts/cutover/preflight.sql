-- Preflight, read only: which state the database is in (OLD, CONVERTED, UNKNOWN) and what would stop the next step.
-- One "key: value" line per fact; a line that starts with "BLOCKER: " makes cutover.sh exit 1. Settings and functions
-- are named, their values and bodies never; a password verifier is shown by its kind only.
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path = pg_catalog;
SELECT set_config('cutover.map', :'map', true), set_config('cutover.names', :'names', true),
       set_config('cutover.baseline', :'baseline_sha256', true) \g /dev/null

SELECT 'system-id: ' || system_identifier FROM pg_control_system();
SELECT 'data-directory: ' || current_setting('data_directory');
SELECT 'port: ' || current_setting('port');
SELECT 'database: ' || current_database() || ' (' || pg_size_pretty(pg_database_size(current_database())) || ')';
SELECT 'databases: ' || string_agg(datname, ', ' ORDER BY datname) FROM pg_database;

SELECT coalesce((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS is_superuser \gset
\if :is_superuser
\else
SELECT 'BLOCKER: the connecting role must be a superuser';
ROLLBACK;
\q
\endif

SELECT to_regclass('public.schema_version') IS NOT NULL AS has_schema_version \gset
\if :has_schema_version
SELECT count(*) AS sv_rows, coalesce(max(version), 0) AS sv_max,
       coalesce(to_char(to_timestamp(max(applied_at)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'none') AS sv_newest,
       CASE max(checksum) FILTER (WHERE version = 1)
         WHEN current_setting('cutover.names')::jsonb ->> 'old_chain_v1_checksum' THEN 'old-chain'
         WHEN current_setting('cutover.baseline') THEN 'new-baseline'
         ELSE 'other'
       END AS sv_v1
  FROM public.schema_version \gset
\else
\set sv_rows 0
\set sv_max 0
\set sv_newest none
\set sv_v1 none
\endif
SELECT 'schema-version: rows=' || :'sv_rows' || ' max=' || :'sv_max' || ' newest-applied-at=' || :'sv_newest'
       || ' version-1=' || :'sv_v1';

-- The state: every object of the rename map carries the old name or every one the new name, and schema_version agrees
WITH objects (name) AS (
  SELECT rolname::text FROM pg_roles
  UNION ALL SELECT cfgname::text FROM pg_ts_config WHERE cfgnamespace = 'public'::regnamespace
  UNION ALL SELECT proname::text FROM pg_proc WHERE pronamespace = 'public'::regnamespace
), present AS (
  SELECT bool_and(r ->> 'from' IN (SELECT name FROM objects)) AS all_old,
         bool_and(r ->> 'to' IN (SELECT name FROM objects)) AS all_new,
         bool_or(r ->> 'from' IN (SELECT name FROM objects)) AS any_old,
         bool_or(r ->> 'to' IN (SELECT name FROM objects)) AS any_new
    FROM jsonb_array_elements(current_setting('cutover.map')::jsonb -> 'renames') r
)
SELECT CASE
         WHEN all_old AND NOT any_new AND :'sv_rows' = '15' AND :'sv_max' = '15' AND :'sv_v1' = 'old-chain' THEN 'OLD'
         WHEN all_new AND NOT any_old AND :'sv_rows' = '1' AND :'sv_max' = '1' AND :'sv_v1' = 'new-baseline' THEN 'CONVERTED'
         ELSE 'UNKNOWN'
       END AS state
  FROM present \gset
SELECT 'state: ' || :'state';
SELECT 'BLOCKER: the state is UNKNOWN: neither the old chain nor a finished conversion' WHERE :'state' = 'UNKNOWN';
-- UNKNOWN on some other database says nothing about the installation: name that before anybody acts on it
SELECT 'BLOCKER: wrong database: run preflight on ' || (current_setting('cutover.names')::jsonb -> 'database' ->> 'from')
       || ' or ' || (current_setting('cutover.names')::jsonb -> 'database' ->> 'to')
 WHERE current_database() NOT IN (current_setting('cutover.names')::jsonb -> 'database' ->> 'from',
                                  current_setting('cutover.names')::jsonb -> 'database' ->> 'to');

-- password verifiers, by kind only
WITH roles AS (
  SELECT r ->> 'from' AS name FROM jsonb_array_elements((current_setting('cutover.map')::jsonb -> 'renames')
                                  || (current_setting('cutover.names')::jsonb -> 'optional_roles')) r
  UNION SELECT r ->> 'to' FROM jsonb_array_elements((current_setting('cutover.map')::jsonb -> 'renames')
                                  || (current_setting('cutover.names')::jsonb -> 'optional_roles')) r
), kinds AS (
  SELECT a.rolname::text AS name,
         CASE WHEN a.rolpassword IS NULL THEN 'none'
              WHEN starts_with(a.rolpassword, 'SCRAM-SHA-256$') THEN 'scram'
              WHEN starts_with(a.rolpassword, 'md5') THEN 'md5'
              ELSE 'other' END AS kind
    FROM pg_authid a WHERE a.rolname IN (SELECT name FROM roles)
)
SELECT line FROM (
  SELECT 1 AS n, name, 'verifier: ' || name || ' ' || kind AS line FROM kinds
  UNION ALL
  SELECT 2, name, 'BLOCKER: ' || name || ' has an md5 verifier, a role rename would clear it' FROM kinds WHERE kind = 'md5'
) x ORDER BY n, name;

-- who else is on the cluster's databases
SELECT CASE WHEN datname = current_database() THEN 'BLOCKER: ' ELSE 'NOTE: ' END
       || count(*) || ' other client session(s) on ' || datname || ' (role ' || coalesce(usename, '-') || ')'
  FROM pg_stat_activity
 WHERE pid <> pg_backend_pid() AND backend_type = 'client backend' AND datname IS NOT NULL
 GROUP BY datname, usename ORDER BY datname, usename;
SELECT CASE WHEN database = current_database() THEN 'BLOCKER: ' ELSE 'NOTE: ' END
       || count(*) || ' prepared transaction(s) on ' || database
  FROM pg_prepared_xacts GROUP BY database ORDER BY database;

-- before the conversion the new names must be free
SELECT 'BLOCKER: the new name is already taken: database ' || d.datname
  FROM pg_database d
 WHERE :'state' = 'OLD'
   AND d.datname IN (current_setting('cutover.names')::jsonb -> 'database' ->> 'to',
                     current_setting('cutover.names')::jsonb -> 'drill_template' ->> 'to');
SELECT 'BLOCKER: the new name is already taken: role ' || a.rolname
  FROM jsonb_array_elements(current_setting('cutover.names')::jsonb -> 'optional_roles') r
  JOIN pg_roles a ON a.rolname = r ->> 'to'
 WHERE :'state' = 'OLD';

SELECT 'NOTE: leftover drill database, drop it before the renames: ' || datname
  FROM pg_database WHERE datname ~ '^marveen_drill_[0-9]{14}_[0-9]+$' ORDER BY datname;

SELECT DISTINCT 'NOTE: a setting mentions the old name: role=' || coalesce(r.rolname, '*') || ' database='
       || coalesce(d.datname, '*') || ' setting=' || split_part(entry, '=', 1)
  FROM pg_db_role_setting s
 CROSS JOIN LATERAL unnest(s.setconfig) AS entry
  LEFT JOIN pg_roles r ON r.oid = s.setrole
  LEFT JOIN pg_database d ON d.oid = s.setdatabase
 WHERE entry ~* 'marveen';

SELECT DISTINCT 'NOTE: a function body mentions the old name: ' || n.nspname || '.' || p.proname
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prosrc ~* 'marveen';

-- pg_hba: line number, type, database and user only, never the options
SELECT 'NOTE: pg_hba line ' || line_number || ' names the old name: type=' || type || ' database='
       || array_to_string(database, ',') || ' user=' || array_to_string(user_name, ',')
  FROM pg_hba_file_rules
 WHERE array_to_string(database, ',') ~ 'marveen' OR array_to_string(user_name, ',') ~ 'marveen'
 ORDER BY line_number;
SELECT 'NOTE: pg_hba line ' || line_number || ' does not load' FROM pg_hba_file_rules WHERE error IS NOT NULL ORDER BY line_number;

ROLLBACK;
