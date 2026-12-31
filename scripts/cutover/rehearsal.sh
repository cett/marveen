#!/usr/bin/env bash
# Rehearsal 1 of the cutover: convert, the way back by reverse rename (R-A) and by restore (R-B), and the guards, on a
# cluster this script creates itself, with invented data and invented passwords. It takes no connection URL, so it
# cannot reach the live cluster; roles are cluster wide, and a rename there would rename the live roles.
#
#   scripts/cutover/rehearsal.sh --old-ref REF --new-ref REF [--port P] [--keep]
#   scripts/cutover/rehearsal.sh --old-ref REF --new-ref REF [--port P] --from-dump FILE
#
# --old-ref is the pre-cutover commit (the old chain), --new-ref the cutover commit (the baseline and the rename map).
# The cutover scripts themselves are the ones of this working tree. --keep leaves the temp directory and the stopped
# cluster for reading.
#
# --from-dump is rehearsal 2 (rehearsal-dump.sh): the same order on a restored copy of a dump with its .sha256 beside it.
# The copy is real data, so it listens on a unix socket only, prints no row and no error text, and is always deleted.
# Run it under caffeinate: a sleeping machine distorts the measured times.
set -euo pipefail
umask 077
exec 4>&2 # the caller's stderr, also after --from-dump sends the script's own errors to a file

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
die() { echo "rehearsal: $*" >&2; exit 1; }

OLD_REF="" NEW_REF="" PORT=55471 KEEP=0 FROM_DUMP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --old-ref) OLD_REF="${2:?}"; shift 2 ;;
    --new-ref) NEW_REF="${2:?}"; shift 2 ;;
    --port) PORT="${2:?}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --from-dump) FROM_DUMP="${2:?}"; shift 2 ;;
    # the argument is not echoed: a refused URL may carry a secret
    *) die "usage: rehearsal.sh --old-ref REF --new-ref REF [--port P] [--keep | --from-dump FILE]" ;;
  esac
done
[ -n "$OLD_REF" ] && [ -n "$NEW_REF" ] || die "--old-ref and --new-ref are required"
PORT_RE='^[1-9][0-9]{3,4}$'
[[ "$PORT" =~ $PORT_RE ]] && [ "$PORT" != 5432 ] || die "--port must be a plain port other than 5432"

BIN="${CUTOVER_PG_BIN:-/opt/homebrew/opt/postgresql@16/bin}"
[ -x "$BIN/initdb" ] || die "no initdb in $BIN (set CUTOVER_PG_BIN to a PostgreSQL 16 bin directory)"
export PATH="$BIN:$PATH"
unset PGSERVICE PGSERVICEFILE PGSYSCONFDIR PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGOPTIONS PGPASSWORD

DUMP_SHA=""
if [ -n "$FROM_DUMP" ]; then
  [ "$KEEP" = 0 ] || die "--keep is refused with --from-dump: the copy is always deleted"
  [ -f "$FROM_DUMP" ] || die "--from-dump takes a dump file (no URL, no connection)"
  [ -f "$FROM_DUMP.sha256" ] || die "the dump has no .sha256 file beside it"
  DUMP_SHA="$(shasum -a 256 "$FROM_DUMP" | awk '{print $1}')"
  [ "$(awk '{print $1; exit}' "$FROM_DUMP.sha256")" = "$DUMP_SHA" ] || die "the dump does not match its .sha256 file"
  [ "$(df -Pk /tmp | awk 'NR==2 {print $4}')" -ge $((10 * 1024 * 1024)) ] || die "less than 10 GB free for the copy"
  # short on purpose: a unix socket path has a length limit
  TMP_BASE="$(cd /tmp && pwd -P)"
else
  TMP_BASE="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
fi

# The one directory this run may delete: the one it makes here. It carries a marker with this run's own token.
WORK_PREFIX="$TMP_BASE/cutover-rehearsal-"
WORK="$(mktemp -d "${WORK_PREFIX}XXXXXX")"
RUN_TOKEN="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
MARKER=".cutover-rehearsal-run"
printf '%s\n' "$RUN_TOKEN" > "$WORK/$MARKER"
DATA="$WORK/data"

# Stops the cluster, then deletes this run's directory. Every condition of the delete is checked at that moment; when one
# does not hold, nothing is deleted and the directory is named for the owner. No path from outside is ever deleted, and
# nothing an earlier run left.
cleanup() {
  if [ -d "$DATA" ] && "$BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then
    "$BIN/pg_ctl" -D "$DATA" -m immediate -w stop >/dev/null 2>&1 || true
    if "$BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then
      echo "rehearsal: the cluster did not stop, NOT deleted: $WORK" >&4
      return
    fi
  fi
  if [ "$KEEP" = 1 ]; then echo "rehearsal: kept $WORK"; return; fi
  if [ -n "$WORK" ] && [ -d "$WORK" ] && [ ! -L "$WORK" ] && [[ "$WORK" == "$WORK_PREFIX"?????? ]] &&
    [ -f "$WORK/$MARKER" ] && [ ! -L "$WORK/$MARKER" ] && [ "$(cat "$WORK/$MARKER")" = "$RUN_TOKEN" ]; then
    rm -rf -- "$WORK"
  else
    echo "rehearsal: the directory is not provably this run's own, NOT deleted: $WORK" >&4
  fi
}

# --from-dump reports a failure as step, exit code and SQLSTATE, nothing else. The code is read from the server log's
# line prefix; no line of the log or of a client's error text is ever printed.
STEP=setup DONE=0 LOG_MARK=0
first_sqlstate() {
  [ -f "$WORK/server.log" ] || return 0
  tail -n +"$((LOG_MARK + 1))" "$WORK/server.log" |
    awk '/^[0-9A-Z][0-9A-Z][0-9A-Z][0-9A-Z][0-9A-Z] (ERROR|FATAL|PANIC):  / && !found { print $1; found = 1 }'
}
on_exit() {
  local status=$? code=""
  if [ -n "$FROM_DUMP" ] && [ "$DONE" != 1 ]; then
    code="$(first_sqlstate)"
    echo "FAILED step=$STEP exit=$status sqlstate=${code:-none}"
  fi
  cleanup
  if [ "$DONE" != 1 ] && [ "$status" = 0 ]; then exit 1; fi
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
echo "rehearsal: work directory $WORK"

# ---- the two trees -------------------------------------------------------------------------------------------------
mkdir -p "$WORK/old" "$WORK/new/scripts/pg-catalog-compare" "$WORK/new/src/migrations-pg"
git -C "$ROOT" archive "$OLD_REF" src/migrations-pg | tar -x -C "$WORK/old"
git -C "$ROOT" show "$NEW_REF:scripts/pg-catalog-compare/rename-map.json" > "$WORK/new/scripts/pg-catalog-compare/rename-map.json"
git -C "$ROOT" archive "$NEW_REF" src/migrations-pg | tar -x -C "$WORK/new"
cp -R "$DIR" "$WORK/new/scripts/cutover"
CUTOVER="$WORK/new/scripts/cutover/cutover.sh"

# ---- the cluster: its own directory, scram for every connection ----------------------------------------------------
# rehearsal 1: TCP on 127.0.0.1 only. --from-dump: a unix socket in the run's directory only, so nothing else finds it.
if [ -n "$FROM_DUMP" ]; then
  PGSERVER="$WORK/sock"
  mkdir "$PGSERVER"
  LISTEN="-c listen_addresses='' -c unix_socket_directories='$PGSERVER' -c unix_socket_permissions=0700"
else
  PGSERVER=127.0.0.1
  LISTEN="-c listen_addresses=127.0.0.1 -c unix_socket_directories=''"
fi
secret() { od -An -N16 -tx1 /dev/urandom | tr -d ' \n'; }
ADMIN=rehearsal_admin
PW_ADMIN="$(secret)" PW_OWNER="$(secret)" PW_APP="$(secret)" PW_BACKUP="$(secret)" PW_DRILL="$(secret)"
export PGPASSFILE="$WORK/passfile"
(
  umask 077
  printf '%s\n' "$PW_ADMIN" > "$WORK/admin-password"
  for line in "$ADMIN:$PW_ADMIN" \
    "marveen_owner:$PW_OWNER" "marveen_app:$PW_APP" "marveen_backup:$PW_BACKUP" "marveen_drill:$PW_DRILL" \
    "fleet_owner:$PW_OWNER" "fleet_app:$PW_APP" "fleet_backup:$PW_BACKUP" "fleet_drill:$PW_DRILL"; do
    printf '*:%s:*:%s\n' "$PORT" "$line"
  done > "$PGPASSFILE"
)
"$BIN/initdb" -D "$DATA" -U "$ADMIN" --auth=scram-sha-256 --pwfile="$WORK/admin-password" --encoding=UTF8 \
  --locale="${CUTOVER_PG_LOCALE:-en_US.UTF-8}" >/dev/null
"$BIN/pg_ctl" -D "$DATA" -l "$WORK/server.log" -w -t 30 \
  -o "-p $PORT $LISTEN -c max_prepared_transactions=2 -c log_line_prefix='%e ' -c log_min_error_statement=panic" start >/dev/null ||
  { tail -5 "$WORK/server.log" >&4; die "the rehearsal cluster did not start (port in use? try --port)"; }

sq() { local database="$1"; shift; psql -X -q -A -t -w -v ON_ERROR_STOP=1 -h "$PGSERVER" -p "$PORT" -U "$ADMIN" -d "$database" "$@"; }

# before any write: the server on this port is the one this script has just created
[ "$(sq postgres -c 'SHOW data_directory')" = "$DATA" ] || die "the server on port $PORT is not this rehearsal's own cluster: stopped"
SYSTEM_ID="$(sq postgres -c 'SELECT system_identifier FROM pg_control_system()')"
echo "rehearsal: own cluster on $PGSERVER port $PORT"

# one password login as the role, with the invented password of the passfile
login() { psql -X -q -A -t -w -h "$PGSERVER" -p "$PORT" -U "$1" -d "$2" -c 'SELECT current_user'; }
TARGET=(--host "$PGSERVER" --port "$PORT" --superuser "$ADMIN")
STATE="$WORK/state" # a run that applies gets its own state directory, so none has to delete what another left
rename_databases_forward() {
  sq postgres -c 'ALTER DATABASE marveen RENAME TO fleet' -c 'ALTER DATABASE marveen_drill_tpl RENAME TO fleet_drill_tpl'
}
rename_databases_back() {
  sq postgres -c 'ALTER DATABASE fleet RENAME TO marveen' -c 'ALTER DATABASE fleet_drill_tpl RENAME TO marveen_drill_tpl'
}

# ---- the old installation, as docs/pg-provisioning.md makes it: the roles and the drill template -------------------
sq postgres <<SQL
CREATE ROLE marveen_owner LOGIN PASSWORD '$PW_OWNER' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE marveen_app LOGIN PASSWORD '$PW_APP' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE marveen_backup LOGIN PASSWORD '$PW_BACKUP' NOSUPERUSER BYPASSRLS;
CREATE ROLE marveen_drill LOGIN CREATEDB NOSUPERUSER NOBYPASSRLS PASSWORD '$PW_DRILL';
CREATE DATABASE marveen_drill_tpl;
\c marveen_drill_tpl
CREATE EXTENSION vector;
CREATE EXTENSION unaccent;
\c postgres
ALTER DATABASE marveen_drill_tpl IS_TEMPLATE true;
SQL

# ---- the catalog compare (plan 2.3) --------------------------------------------------------------------------------
db_url() { # DATABASE: for the compare, which takes its connection strings from the environment only
  if [ -n "$FROM_DUMP" ]; then
    echo "postgres://$ADMIN:$PW_ADMIN@localhost:$PORT/$1?host=$PGSERVER"
  else
    echo "postgres://$ADMIN:$PW_ADMIN@127.0.0.1:$PORT/$1"
  fi
}
# Catalogs only and an empty rename map: every difference counts. Exit 3 is the pass ("same, but rows not compared").
catalog_compare() { # DATABASE-A DATABASE-B [--ignore-sequence-positions]
  CATALOG_COMPARE_A_URL="$(db_url "$1")" CATALOG_COMPARE_B_URL="$(db_url "$2")" \
    CATALOG_COMPARE_RENAMES="$ROOT/scripts/__tests__/pg-catalog-compare.empty-map.json" \
    "$ROOT/node_modules/.bin/tsx" "$ROOT/scripts/pg-catalog-compare.ts" --catalog-only ${3:+"$3"}
}
# The one accepted outcome: exit 3 AND the report naming exactly what was left out (rows; with the switch, the sequence
# positions too). Every other exit code, and exit 3 with another text, is a failure.
compare_passed() { # EXIT-STATUS REPORT-FILE [--ignore-sequence-positions]
  [ "$1" = 3 ] || return 1
  if [ -n "${3:-}" ]; then
    grep -qxF 'RESULT: CATALOG OK, ROWS NOT COMPARED, SEQUENCE POSITIONS NOT COMPARED (not a full match)' "$2" &&
      grep -q '^SEQUENCE POSITIONS NOT COMPARED (--ignore-sequence-positions): ' "$2"
  else
    grep -qxF 'RESULT: CATALOG OK, ROWS NOT COMPARED (not a full match)' "$2" &&
      ! grep -q '^SEQUENCE POSITIONS NOT COMPARED' "$2"
  fi
}
# A fresh installation of the cutover build beside the converted database, as docs/pg-provisioning.md makes one
provision_reference() {
  sq postgres -c 'CREATE DATABASE fleet_ref OWNER fleet_owner'
  sq fleet_ref -c 'CREATE EXTENSION vector' -c 'CREATE EXTENSION unaccent'
  "$ROOT/node_modules/.bin/tsx" "$DIR/rehearsal-chain.ts" "$WORK/new/src/migrations-pg" "$PGSERVER" "$PORT" fleet_ref fleet_owner
  sq fleet_ref <<'SQL'
GRANT USAGE ON SCHEMA public, app TO fleet_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO fleet_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO fleet_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE fleet_owner IN SCHEMA public GRANT SELECT ON TABLES TO fleet_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE fleet_owner IN SCHEMA public GRANT SELECT ON SEQUENCES TO fleet_backup;
SQL
}
sequence_positions() { # DATABASE
  sq "$1" -c "SELECT schemaname || '.' || sequencename || '=' || coalesce(last_value::text, 'unused') FROM pg_sequences ORDER BY 1"
}

if [ -n "$FROM_DUMP" ]; then
  # shellcheck source=scripts/cutover/rehearsal-dump.sh
  . "$DIR/rehearsal-dump.sh"
  DONE=1
  exit 0
fi

# ---- rehearsal 1: the old database with invented rows --------------------------------------------------------------
sq postgres <<'SQL'
CREATE DATABASE marveen OWNER marveen_owner;
\c marveen
CREATE EXTENSION vector;
CREATE EXTENSION unaccent;
SQL
"$ROOT/node_modules/.bin/tsx" "$DIR/rehearsal-chain.ts" "$WORK/old/src/migrations-pg" "$PGSERVER" "$PORT" marveen marveen_owner
sq marveen <<'SQL'
GRANT USAGE ON SCHEMA public, app TO marveen_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO marveen_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO marveen_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE marveen_owner IN SCHEMA public GRANT SELECT ON TABLES TO marveen_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE marveen_owner IN SCHEMA public GRANT SELECT ON SEQUENCES TO marveen_backup;
INSERT INTO egress_allowlist (value, type) VALUES ('invented.invalid', 'domain');
INSERT INTO memories (chat_id, content, sector, created_at, accessed_at) VALUES ('rehearsal', 'invented row', 'semantic', 1, 1);
INSERT INTO idea_box (id, title, created_at, updated_at) VALUES ('invented', 'invented idea', 1, 1);
SQL

# ---- helpers of the cells ------------------------------------------------------------------------------------------
OUT=""
CELLS=0
# expect CODE LABEL COMMAND...: the command ends with that exit code; its output is kept in OUT
expect() {
  local want="$1" label="$2" got=0
  shift 2
  OUT="$("$@" 2>&1)" || got=$?
  [ "$got" = "$want" ] || { printf '%s\n' "$OUT" >&2; die "FAIL $label: exit $got, expected $want"; }
  CELLS=$((CELLS + 1))
  echo "ok: $label"
}
has() { case "$OUT" in *"$1"*) ;; *) printf '%s\n' "$OUT" >&2; die "FAIL: the output does not say '$1'" ;; esac; }

# the whole database (schema, owners, grants, rows, sequence positions), the roles and their verifiers, as one text
snapshot() {
  pg_dump -w -h 127.0.0.1 -p "$PORT" -U "$ADMIN" -d marveen | grep -v '^\\\(un\)\{0,1\}restrict '
  sq postgres -c "SELECT rolname, rolsuper, rolcreatedb, rolbypassrls, rolcanlogin, md5(coalesce(rolpassword, '')) FROM pg_authid ORDER BY rolname"
  sq postgres -c "SELECT datname, datistemplate, pg_get_userbyid(datdba) FROM pg_database ORDER BY datname"
}
unchanged_since() { # SNAPSHOT-FILE LABEL
  snapshot > "$WORK/now.snapshot"
  diff "$1" "$WORK/now.snapshot" > "$WORK/diff" || { head -40 "$WORK/diff" >&2; die "FAIL $2: the database differs from the snapshot"; }
  CELLS=$((CELLS + 1))
  echo "ok: $2"
}
logins() { # PREFIX DATABASE
  local role
  for role in owner app backup; do expect 0 "password login as ${1}_$role" login "${1}_$role" "$2"; done
  expect 0 "password login as ${1}_drill" login "${1}_drill" postgres
}

preflight() { bash "$CUTOVER" preflight "${TARGET[@]}" --database "$1"; }
convert() { bash "$CUTOVER" convert "${TARGET[@]}" --database marveen --system-id "$SYSTEM_ID" "$@"; }
revert() { bash "$CUTOVER" revert "${TARGET[@]}" --database marveen --system-id "$SYSTEM_ID" "$@"; }

# the copy the way backs are compared with (plan "against the A copy")
sq postgres -c 'CREATE DATABASE rehearsal_a TEMPLATE marveen OWNER marveen_owner'
sequence_positions marveen > "$WORK/positions.old"
snapshot > "$WORK/old.snapshot"

# ---- the old state, and everything that must stop the conversion --------------------------------------------------
expect 0 "preflight on the old database" preflight marveen
has "state: OLD"
logins marveen marveen

expect 1 "preflight on some other database" preflight postgres
has "BLOCKER: wrong database"
expect 1 "convert with another system id" bash "$CUTOVER" convert "${TARGET[@]}" --database marveen --system-id 1
has "wrong cluster"
expect 1 "convert on another database" bash "$CUTOVER" convert "${TARGET[@]}" --database postgres --system-id "$SYSTEM_ID"
has 'run on the database "marveen"'
expect 2 "convert with a connection string as the database" \
  bash "$CUTOVER" convert "${TARGET[@]}" --database "dbname=marveen" --system-id "$SYSTEM_ID"
expect 3 "direct psql without the variables stops" \
  psql -X -q -w -h 127.0.0.1 -p "$PORT" -U "$ADMIN" -d marveen -f "$WORK/new/scripts/cutover/convert.sql"
has 'syntax error at or near ":"'

# a renamed role that is a superuser must not run it
sq postgres -c 'ALTER ROLE marveen_owner SUPERUSER'
expect 1 "convert as a renamed role" bash "$CUTOVER" convert --host 127.0.0.1 --port "$PORT" --superuser marveen_owner \
  --database marveen --system-id "$SYSTEM_ID"
has "none of the renamed roles"
sq postgres -c 'ALTER ROLE marveen_owner NOSUPERUSER'
unchanged_since "$WORK/old.snapshot" "the refused runs changed nothing"

# C8: another session on the database
psql -X -q -w -h 127.0.0.1 -p "$PORT" -U marveen_app -d marveen -c 'SELECT pg_sleep(600)' >/dev/null 2>&1 &
BUSY=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ "$(sq postgres -c "SELECT count(*) FROM pg_stat_activity WHERE usename = 'marveen_app' AND datname = 'marveen'")" = 1 ] && break
  sleep 0.5
done
expect 1 "preflight with a running application" preflight marveen
has "BLOCKER: 1 other client session(s) on marveen"
expect 1 "convert with a running application" convert --apply --state-dir "$STATE-busy"
has "the database is in use"
[ -z "$(ls -A "$STATE-busy")" ] || die "FAIL: the refused apply left something in the state directory"
sq postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'marveen_app'" >/dev/null
wait "$BUSY" 2>/dev/null || true

sq marveen -c 'BEGIN' -c "CREATE TABLE rehearsal_prepared (x int)" -c "PREPARE TRANSACTION 'rehearsal'"
expect 1 "convert with a prepared transaction" convert
has "1 prepared transaction(s)"
sq marveen -c "ROLLBACK PREPARED 'rehearsal'"

# an md5 verifier: the rename would clear it
sq postgres -c "SET password_encryption = 'md5'" -c "ALTER ROLE marveen_backup PASSWORD '$PW_BACKUP'"
expect 1 "preflight with an md5 verifier" preflight marveen
has "BLOCKER: marveen_backup has an md5 verifier"
expect 1 "convert with an md5 verifier" convert
has "md5 password verifier on: marveen_backup"
sq postgres -c "SET password_encryption = 'scram-sha-256'" -c "ALTER ROLE marveen_backup PASSWORD '$PW_BACKUP'"
snapshot > "$WORK/old.snapshot" # the new verifier has a new salt

# a failing assertion leaves everything unchanged and the rerun succeeds: a function the map does not know
sq marveen -c 'CREATE FUNCTION public.marveen_unknown_to_the_map() RETURNS int LANGUAGE sql AS $f$ SELECT 1 $f$'
snapshot > "$WORK/extra.snapshot"
expect 1 "convert with a function the map does not rename" convert --apply --state-dir "$STATE-assert"
has "assertion: a function with the old prefix is left"
unchanged_since "$WORK/extra.snapshot" "the failed assertion rolled everything back"
sq marveen -c 'DROP FUNCTION public.marveen_unknown_to_the_map()'

# ---- dry run -------------------------------------------------------------------------------------------------------
expect 0 "convert dry run" convert --state-dir "$STATE"
has "DRY RUN passed"
[ ! -e "$STATE" ] || die "FAIL: the dry run wrote into the state directory"
unchanged_since "$WORK/old.snapshot" "the dry run changed nothing"

# the dump the restore way back uses, taken where the window takes it: before the conversion
pg_dump -w -h 127.0.0.1 -p "$PORT" -U marveen_backup -d marveen -Fc -f "$WORK/marveen.dump"
pg_restore -l "$WORK/marveen.dump" >/dev/null

# ---- convert, then the database renames ---------------------------------------------------------------------------
expect 0 "convert --apply" convert --apply --state-dir "$STATE"
has "COMMITTED"
CSV="$(printf '%s\n' "$OUT" | sed -n 's/^CSV: //p')"
[ "$(wc -l < "$CSV" | tr -d ' ')" = 15 ] || die "FAIL: the CSV does not hold 15 rows"
cp "$CSV" "$WORK/first.csv"
expect 1 "a second convert on the converted database" convert --apply --state-dir "$STATE"
has "schema_version is not the 15-file old chain"
cmp -s "$CSV" "$WORK/first.csv" || die "FAIL: the second run touched the saved rows"
[ "$(find "$STATE" -name '*.csv' | wc -l | tr -d ' ')" = 1 ] || die "FAIL: the refused run left a second CSV"
rename_databases_forward
expect 0 "preflight on the converted database" preflight fleet
has "state: CONVERTED"
logins fleet fleet

# ---- the proof: the converted database against a fresh baseline ---------------------------------------------------
sequence_positions fleet > "$WORK/positions.new"
cmp -s "$WORK/positions.old" "$WORK/positions.new" || die "FAIL: the conversion moved a sequence"
[ -s "$WORK/positions.new" ] || die "FAIL: no sequence position was read"
provision_reference
# the report is shown (and kept in OUT), the exit code of this function is the verdict of compare_passed
accepted_compare() { # DATABASE-A DATABASE-B [--ignore-sequence-positions]
  local status=0
  catalog_compare "$@" > "$WORK/compare.out" 2>&1 || status=$?
  cat "$WORK/compare.out"
  compare_passed "$status" "$WORK/compare.out" "${3:-}"
}
expect 0 "catalog: the converted database equals a fresh baseline" accepted_compare fleet fleet_ref --ignore-sequence-positions
# the pass needs both: the exit code and the texts
printf '%s\n' 'RESULT: CATALOG OK, ROWS NOT COMPARED (not a full match)' > "$WORK/half.out"
expect 1 "catalog: exit 3 without the sequence texts is no pass" compare_passed 3 "$WORK/half.out" --ignore-sequence-positions
expect 1 "catalog: another exit code is no pass" compare_passed 0 "$WORK/compare.out" --ignore-sequence-positions
expect 1 "catalog: without the switch the positions differ" catalog_compare fleet fleet_ref
# the compare can fail on what the assertions do not see: a wrong target name that passes them
sq fleet -c 'ALTER FUNCTION public.fleet_artifacts_updated_at() RENAME TO fleet_artifacts_updated_at_wrong'
expect 1 "catalog: a wrong target name is a difference" catalog_compare fleet fleet_ref --ignore-sequence-positions
has "fleet_artifacts_updated_at_wrong"
sq fleet -c 'ALTER FUNCTION public.fleet_artifacts_updated_at_wrong() RENAME TO fleet_artifacts_updated_at'
sq postgres -c 'DROP DATABASE fleet_ref'

# ---- R-A: the reverse rename --------------------------------------------------------------------------------------
rename_databases_back
expect 0 "preflight after the database is renamed back" preflight marveen
has "state: CONVERTED"
printf '1,1,baseline,x\n' > "$WORK/short.csv"
expect 1 "revert with a CSV that does not hold 15 rows" revert --csv "$WORK/short.csv" --apply
has "does not hold the 15 rows"
snapshot > "$WORK/converted.snapshot"
expect 0 "revert dry run" revert --csv "$CSV"
unchanged_since "$WORK/converted.snapshot" "the revert dry run changed nothing"
expect 0 "revert --apply" revert --csv "$CSV" --apply
has "COMMITTED"
unchanged_since "$WORK/old.snapshot" "R-A: the database equals the old one, rows and verifiers included"
expect 0 "R-A: the catalog equals the copy's" accepted_compare marveen rehearsal_a
expect 0 "preflight after the revert" preflight marveen
has "state: OLD"
logins marveen marveen

# ---- R-B: the restore ---------------------------------------------------------------------------------------------
expect 0 "convert --apply again" convert --apply --state-dir "$STATE"
rename_databases_forward
rename_databases_back
sq postgres -c 'ALTER ROLE fleet_owner RENAME TO marveen_owner' -c 'ALTER ROLE fleet_app RENAME TO marveen_app' \
  -c 'ALTER ROLE fleet_backup RENAME TO marveen_backup' -c 'ALTER ROLE fleet_drill RENAME TO marveen_drill' \
  -c 'ALTER DATABASE marveen RENAME TO marveen_failed'
expect 0 "R-B: restore of the dump" pg_restore -w -h 127.0.0.1 -p "$PORT" -U "$ADMIN" -C -d postgres --exit-on-error "$WORK/marveen.dump"
sq postgres -c 'DROP DATABASE marveen_failed'
expect 0 "preflight after the restore" preflight marveen
has "state: OLD"
logins marveen marveen
unchanged_since "$WORK/old.snapshot" "R-B: the restored database equals the old one"
expect 0 "R-B: the catalog equals the copy's" accepted_compare marveen rehearsal_a

# ---- --from-dump (rehearsal 2's mode), on dumps of this run's invented data ----------------------------------------
dump_run() { # FILE [MORE OPTIONS]
  local file="$1"
  shift
  bash "$DIR/rehearsal.sh" --old-ref "$OLD_REF" --new-ref "$NEW_REF" --port $((PORT + 1)) --from-dump "$file" "$@"
}
# the directory a nested run named is gone
directory_gone() {
  local dir
  dir="$(printf '%s\n' "$OUT" | sed -n 's/^rehearsal: work directory //p')"
  [ -n "$dir" ] && [ ! -e "$dir" ] || die "FAIL: the run left its directory: $dir"
}
sidecar() { shasum -a 256 "$1" > "$1.sha256"; }

sidecar "$WORK/marveen.dump"
expect 1 "from-dump refuses --keep" dump_run "$WORK/marveen.dump" --keep
has "--keep is refused"
expect 1 "from-dump refuses a URL, without echoing it" dump_run "postgres://admin:invented-secret@db.invalid/x"
case "$OUT" in *invented-secret*) die "FAIL: the refused URL is echoed" ;; esac
cp "$WORK/marveen.dump" "$WORK/other.dump"
expect 1 "from-dump refuses a dump without its .sha256" dump_run "$WORK/other.dump"
has "no .sha256"
printf '%064d  other.dump\n' 0 > "$WORK/other.dump.sha256"
expect 1 "from-dump refuses a dump that does not match its .sha256" dump_run "$WORK/other.dump"
has "does not match"

expect 0 "from-dump: the whole order on a dump" dump_run "$WORK/marveen.dump"
has "from-dump steps passed"
has "ok step=way-back-restore"
has "ok step=verify-way-back-restore"
has "other-copy-directories="
has "RESULT: CATALOG OK"
directory_gone

# a difference from the fresh baseline (NO-GO): the object is named, the setting's value is not
SETTING="INVENTED-SETTING-$(secret)"
sq marveen -c "ALTER DATABASE marveen SET rehearsal.marker = '$SETTING'"
pg_dump -w -h "$PGSERVER" -p "$PORT" -U "$ADMIN" -d marveen -Fc -f "$WORK/drift.dump"
sidecar "$WORK/drift.dump"
sq marveen -c 'ALTER DATABASE marveen RESET rehearsal.marker'
expect 1 "from-dump: a difference from the fresh baseline" dump_run "$WORK/drift.dump"
has "FAILED step=proof"
has "only in A (x1): role-setting role=* database=this"
case "$OUT" in *"$SETTING"*) die "FAIL: a setting's value reached the output" ;; esac
directory_gone

# a dump that preflight refuses: the output names the state and the blocker
sq marveen -c 'DELETE FROM public.schema_version WHERE version = 15'
pg_dump -w -h "$PGSERVER" -p "$PORT" -U "$ADMIN" -d marveen -Fc -f "$WORK/unknown.dump"
sidecar "$WORK/unknown.dump"
expect 1 "from-dump: a dump in an unknown state" dump_run "$WORK/unknown.dump"
has "FAILED step=preflight"
has "state: UNKNOWN"
has "BLOCKER: the state is UNKNOWN"
directory_gone

# a restore that fails on a row: the error and its context quote the value, the output must not
MARK="INVENTED-MARKER-$(secret)"
sq marveen <<SQL
CREATE FUNCTION public.rehearsal_check(v text) RETURNS boolean LANGUAGE plpgsql AS \$f\$ BEGIN RETURN true; END \$f\$;
CREATE TABLE public.rehearsal_poison (v text CHECK (public.rehearsal_check(v)));
INSERT INTO public.rehearsal_poison VALUES ('$MARK');
CREATE OR REPLACE FUNCTION public.rehearsal_check(v text) RETURNS boolean LANGUAGE plpgsql
  AS \$f\$ BEGIN RAISE EXCEPTION 'refused value %', v; END \$f\$;
SQL
pg_dump -w -h "$PGSERVER" -p "$PORT" -U "$ADMIN" -d marveen -Fc -f "$WORK/poisoned.dump"
sidecar "$WORK/poisoned.dump"
# control: without this the next cell could pass because the error never held the value
sq postgres -c 'CREATE DATABASE rehearsal_control OWNER marveen_owner'
expect 1 "control: a plain restore of the dump fails" \
  pg_restore -w -h "$PGSERVER" -p "$PORT" -U "$ADMIN" --exit-on-error -d rehearsal_control "$WORK/poisoned.dump"
has "$MARK"
has "COPY rehearsal_poison"
expect 1 "from-dump: a COPY error in the restore" dump_run "$WORK/poisoned.dump"
has "FAILED step=copy-a exit=1 sqlstate=P0001"
case "$OUT" in *"$MARK"*) die "FAIL: the row value reached the output" ;; esac
case "$OUT" in *CONTEXT* | *DETAIL* | *"ERROR:"*) die "FAIL: error text reached the output" ;; esac
directory_gone
CELLS=$((CELLS + 1))
echo "ok: the value and the error text stay out of the output, the copy is gone"

DONE=1
echo "rehearsal: $CELLS cells passed"
