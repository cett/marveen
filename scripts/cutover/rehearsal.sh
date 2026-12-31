#!/usr/bin/env bash
# Rehearsal 1 of the cutover: convert, the way back by reverse rename (R-A) and by restore (R-B), and the guards, on a
# cluster this script creates itself, with invented data and invented passwords. It takes no connection URL, so it
# cannot reach the live cluster; roles are cluster wide, and a rename there would rename the live roles.
#
#   scripts/cutover/rehearsal.sh --old-ref REF --new-ref REF [--port P] [--keep]
#
# --old-ref is the pre-cutover commit (the old chain), --new-ref the cutover commit (the baseline and the rename map).
# The cutover scripts themselves are the ones of this working tree. --keep leaves the temp directory and the stopped
# cluster for reading.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
die() { echo "rehearsal: $*" >&2; exit 1; }

OLD_REF="" NEW_REF="" PORT=55471 KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --old-ref) OLD_REF="${2:?}"; shift 2 ;;
    --new-ref) NEW_REF="${2:?}"; shift 2 ;;
    --port) PORT="${2:?}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    *) die "usage: rehearsal.sh --old-ref REF --new-ref REF [--port P] [--keep]" ;;
  esac
done
[ -n "$OLD_REF" ] && [ -n "$NEW_REF" ] || die "--old-ref and --new-ref are required"
PORT_RE='^[1-9][0-9]{3,4}$'
[[ "$PORT" =~ $PORT_RE ]] && [ "$PORT" != 5432 ] || die "--port must be a plain port other than 5432"

BIN="${CUTOVER_PG_BIN:-/opt/homebrew/opt/postgresql@16/bin}"
[ -x "$BIN/initdb" ] || die "no initdb in $BIN (set CUTOVER_PG_BIN to a PostgreSQL 16 bin directory)"
export PATH="$BIN:$PATH"
unset PGSERVICE PGSERVICEFILE PGSYSCONFDIR PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGOPTIONS PGPASSWORD

# The one directory this run may delete: the one it makes here. It carries a marker with this run's own token.
TMP_BASE="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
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
      echo "rehearsal: the cluster did not stop, NOT deleted: $WORK" >&2
      return
    fi
  fi
  if [ "$KEEP" = 1 ]; then echo "rehearsal: kept $WORK"; return; fi
  if [ -n "$WORK" ] && [ -d "$WORK" ] && [ ! -L "$WORK" ] && [[ "$WORK" == "$WORK_PREFIX"?????? ]] &&
    [ -f "$WORK/$MARKER" ] && [ ! -L "$WORK/$MARKER" ] && [ "$(cat "$WORK/$MARKER")" = "$RUN_TOKEN" ]; then
    rm -rf -- "$WORK"
  else
    echo "rehearsal: the directory is not provably this run's own, NOT deleted: $WORK" >&2
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# ---- the two trees -------------------------------------------------------------------------------------------------
mkdir -p "$WORK/old" "$WORK/new/scripts/pg-catalog-compare" "$WORK/new/src/migrations-pg"
git -C "$ROOT" archive "$OLD_REF" src/migrations-pg | tar -x -C "$WORK/old"
git -C "$ROOT" show "$NEW_REF:scripts/pg-catalog-compare/rename-map.json" > "$WORK/new/scripts/pg-catalog-compare/rename-map.json"
git -C "$ROOT" show "$NEW_REF:src/migrations-pg/0001_baseline.sql" > "$WORK/new/src/migrations-pg/0001_baseline.sql"
cp -R "$DIR" "$WORK/new/scripts/cutover"
CUTOVER="$WORK/new/scripts/cutover/cutover.sh"

# ---- the cluster: its own directory, TCP only, scram for every connection ------------------------------------------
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
    printf '127.0.0.1:%s:*:%s\n' "$PORT" "$line"
  done > "$PGPASSFILE"
)
"$BIN/initdb" -D "$DATA" -U "$ADMIN" --auth=scram-sha-256 --pwfile="$WORK/admin-password" --encoding=UTF8 \
  --locale="${CUTOVER_PG_LOCALE:-en_US.UTF-8}" >/dev/null
"$BIN/pg_ctl" -D "$DATA" -l "$WORK/server.log" -w -t 30 \
  -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c max_prepared_transactions=2" start >/dev/null ||
  { tail -5 "$WORK/server.log" >&2; die "the rehearsal cluster did not start (port in use? try --port)"; }

sq() { local database="$1"; shift; psql -X -q -A -t -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PORT" -U "$ADMIN" -d "$database" "$@"; }

# before any write: the server on this port is the one this script has just created
[ "$(sq postgres -c 'SHOW data_directory')" = "$DATA" ] || die "the server on port $PORT is not this rehearsal's own cluster: stopped"
SYSTEM_ID="$(sq postgres -c 'SELECT system_identifier FROM pg_control_system()')"
echo "rehearsal: own cluster on 127.0.0.1:$PORT"

# ---- the old installation, as docs/pg-provisioning.md makes it ----------------------------------------------------
sq postgres <<SQL
CREATE ROLE marveen_owner LOGIN PASSWORD '$PW_OWNER' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE marveen_app LOGIN PASSWORD '$PW_APP' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE marveen_backup LOGIN PASSWORD '$PW_BACKUP' NOSUPERUSER BYPASSRLS;
CREATE ROLE marveen_drill LOGIN CREATEDB NOSUPERUSER NOBYPASSRLS PASSWORD '$PW_DRILL';
CREATE DATABASE marveen OWNER marveen_owner;
CREATE DATABASE marveen_drill_tpl;
\c marveen_drill_tpl
CREATE EXTENSION vector;
CREATE EXTENSION unaccent;
\c postgres
ALTER DATABASE marveen_drill_tpl IS_TEMPLATE true;
\c marveen
CREATE EXTENSION vector;
CREATE EXTENSION unaccent;
SQL
"$ROOT/node_modules/.bin/tsx" "$DIR/rehearsal-chain.ts" "$WORK/old/src/migrations-pg" "$PORT"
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
TARGET=(--host 127.0.0.1 --port "$PORT" --superuser "$ADMIN")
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
# one password login as the role, with the invented password of the passfile
login() { psql -X -q -A -t -w -h 127.0.0.1 -p "$PORT" -U "$1" -d "$2" -c 'SELECT current_user'; }
logins() { # PREFIX DATABASE
  local role
  for role in owner app backup; do expect 0 "password login as ${1}_$role" login "${1}_$role" "$2"; done
  expect 0 "password login as ${1}_drill" login "${1}_drill" postgres
}

preflight() { bash "$CUTOVER" preflight "${TARGET[@]}" --database "$1"; }
convert() { bash "$CUTOVER" convert "${TARGET[@]}" --database marveen --system-id "$SYSTEM_ID" "$@"; }
revert() { bash "$CUTOVER" revert "${TARGET[@]}" --database marveen --system-id "$SYSTEM_ID" "$@"; }
rename_databases_forward() {
  sq postgres -c 'ALTER DATABASE marveen RENAME TO fleet' -c 'ALTER DATABASE marveen_drill_tpl RENAME TO fleet_drill_tpl'
}
rename_databases_back() {
  sq postgres -c 'ALTER DATABASE fleet RENAME TO marveen' -c 'ALTER DATABASE fleet_drill_tpl RENAME TO marveen_drill_tpl'
}

snapshot > "$WORK/old.snapshot"
STATE="$WORK/state" # a cell that applies gets its own state directory, so no cell has to delete what another left

# ---- the old state, and everything that must stop the conversion --------------------------------------------------
expect 0 "preflight on the old database" preflight marveen
has "state: OLD"
logins marveen marveen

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

echo "rehearsal: $CELLS cells passed"
echo "rehearsal: NOT covered yet: the catalog compare of the converted database against a fresh baseline (plan 2.3)"
