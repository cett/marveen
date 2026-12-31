#!/usr/bin/env bash
# Cutover: preflight, convert and revert of the in-place database rename. Old repository only: the folder is deleted
# before the new repository is cut. OUTSIDE-STEPS.md has the order of the window and the steps no script does.
#
#   cutover.sh preflight --host H --port P --database DB --superuser U
#   cutover.sh convert   --host H --port P --database DB --superuser U --system-id ID [--apply --state-dir DIR]
#   cutover.sh revert    --host H --port P --database DB --superuser U --system-id ID --csv FILE [--apply]
#
# There is no default target. Without --apply the whole transaction runs, assertions included, and is rolled back.
# No password is taken on the command line or from PGPASSWORD: psql prompts, or reads the passfile by itself. These
# scripts never open a passfile or an .env file.
#
# Exit: 0 done, 1 refused (a guard, an assertion, a blocker), 2 usage or connection.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
MAP_FILE="$ROOT/scripts/pg-catalog-compare/rename-map.json"
NAMES_FILE="$DIR/cluster-names.json"
BASELINE_FILE="$ROOT/src/migrations-pg/0001_baseline.sql"

refuse() { echo "cutover: $*" >&2; exit 1; }
usage_error() {
  echo "cutover: $*" >&2
  echo "usage: cutover.sh preflight|convert|revert --host H --port P --database DB --superuser U [--system-id ID] [--apply] [--state-dir DIR] [--csv FILE]" >&2
  exit 2
}

[ $# -gt 0 ] || usage_error "no command"
COMMAND="$1"
shift
case "$COMMAND" in
  preflight|convert|revert) ;;
  *) usage_error "unknown command '$COMMAND'" ;;
esac

HOST="" PORT="" DATABASE="" SUPERUSER="" SYSTEM_ID="" STATE_DIR="" CSV="" APPLY=0

# set_once VARIABLE VALUE OPTION: an option given twice is a typo in one of the two, not a choice for the script
set_once() {
  [ -z "${!1}" ] || usage_error "$3 is given twice"
  [ -n "$2" ] || usage_error "$3 needs a value"
  printf -v "$1" '%s' "$2"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1; shift; continue ;;
    --host|--port|--database|--superuser|--system-id|--state-dir|--csv)
      [ $# -ge 2 ] || usage_error "$1 needs a value" ;;
    # the argument itself is not echoed: a refused URL or password option may carry a secret
    *) usage_error "unknown argument (only the options below are taken: no URL, no password)" ;;
  esac
  case "$1" in
    --host) set_once HOST "$2" "$1" ;;
    --port) set_once PORT "$2" "$1" ;;
    --database) set_once DATABASE "$2" "$1" ;;
    --superuser) set_once SUPERUSER "$2" "$1" ;;
    --system-id) set_once SYSTEM_ID "$2" "$1" ;;
    --state-dir) set_once STATE_DIR "$2" "$1" ;;
    --csv) set_once CSV "$2" "$1" ;;
  esac
  shift 2
done

[ -n "$HOST" ] || usage_error "--host is required"
[ -n "$PORT" ] || usage_error "--port is required"
[ -n "$DATABASE" ] || usage_error "--database is required"
[ -n "$SUPERUSER" ] || usage_error "--superuser is required"

# Plain names only. psql reads a database name that holds '=' or a URI prefix as a whole connection string, which would
# override --host and --port.
NAME_RE='^[A-Za-z_][A-Za-z0-9_-]{0,62}$'
[[ "$DATABASE" =~ $NAME_RE ]] || usage_error "--database must be a plain database name (no connection string, no URL)"
[[ "$SUPERUSER" =~ $NAME_RE ]] || usage_error "--superuser must be a plain role name"
HOST_RE='^([A-Za-z0-9.:-]+|/[A-Za-z0-9._/-]+)$'
[[ "$HOST" =~ $HOST_RE ]] || usage_error "--host must be a host name, an address or a socket directory"
PORT_RE='^[1-9][0-9]{0,4}$'
[[ "$PORT" =~ $PORT_RE ]] || usage_error "--port must be a plain port number"

case "$COMMAND" in
  preflight)
    [ -z "$SYSTEM_ID$STATE_DIR$CSV" ] && [ "$APPLY" = 0 ] || usage_error "preflight takes the four target options only" ;;
  convert)
    [ -n "$SYSTEM_ID" ] || usage_error "--system-id is required (preflight prints it)"
    [ -z "$CSV" ] || usage_error "--csv belongs to revert"
    [ "$APPLY" = 0 ] || [ -n "$STATE_DIR" ] || usage_error "--apply needs --state-dir (the way back needs the saved rows)" ;;
  revert)
    [ -n "$SYSTEM_ID" ] || usage_error "--system-id is required (preflight prints it)"
    [ -z "$STATE_DIR" ] || usage_error "--state-dir belongs to convert"
    [ -n "$CSV" ] || usage_error "--csv is required (the file convert --apply printed)"
    [ -f "$CSV" ] && [ -s "$CSV" ] || refuse "--csv does not name a non-empty file" ;;
esac
SYSTEM_ID_RE='^[0-9]{1,20}$'
[ -z "$SYSTEM_ID" ] || [[ "$SYSTEM_ID" =~ $SYSTEM_ID_RE ]] || usage_error "--system-id must be a number"

# libpq reads these beside the arguments: none of them may move the target or bring a password with it
unset PGSERVICE PGSERVICEFILE PGSYSCONFDIR PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGOPTIONS PGPASSWORD

PSQL="$(command -v psql || true)"
[ -n "$PSQL" ] || PSQL=/opt/homebrew/opt/postgresql@16/bin/psql
[ -x "$PSQL" ] || usage_error "psql is not found (put the PostgreSQL bin directory on PATH)"

for f in "$MAP_FILE" "$NAMES_FILE" "$BASELINE_FILE"; do
  [ -f "$f" ] || refuse "missing file of the checkout: ${f#"$ROOT"/}"
done
BASELINE_SHA256="$(shasum -a 256 "$BASELINE_FILE" | awk '{print $1}')"

run_psql() {
  "$PSQL" -X -q -A -t -v ON_ERROR_STOP=1 -h "$HOST" -p "$PORT" -U "$SUPERUSER" -d "$DATABASE" \
    -v "map=$(cat "$MAP_FILE")" -v "names=$(cat "$NAMES_FILE")" -v "baseline_sha256=$BASELINE_SHA256" "$@"
}

# psql: 3 is a failed statement of the script (a guard or an assertion), 1 and 2 are its own and the connection's errors
exit_code_of() { if [ "$1" = 3 ]; then echo 1; else echo 2; fi; }

if [ "$COMMAND" = preflight ]; then
  status=0
  out="$(run_psql -f "$DIR/preflight.sql")" || status=$?
  printf '%s\n' "$out"
  [ "$status" = 0 ] || exit "$(exit_code_of "$status")"
  # free space of the volume that holds the cluster, when that is this machine
  data_directory="$(printf '%s\n' "$out" | sed -n 's/^data-directory: //p')"
  if [ -n "$data_directory" ] && [ -d "$data_directory" ]; then
    echo "free-disk-kb: $(df -Pk "$data_directory" | awk 'NR==2 {print $4}')"
  fi
  if printf '%s\n' "$out" | grep -q '^BLOCKER: '; then exit 1; fi
  exit 0
fi

# The old chain's checksum in this checkout means the checkout has no new baseline: converting from it would write a
# schema_version row that the cutover build refuses.
if grep -q "\"$BASELINE_SHA256\"" "$NAMES_FILE"; then
  refuse "wrong checkout: src/migrations-pg/0001_baseline.sql is the old chain's first file, not the new baseline"
fi

if [ "$COMMAND" = convert ]; then
  csv=/dev/null
  run_dir=""
  if [ "$APPLY" = 1 ]; then
    # one new directory per applied run: a second run can never write over the rows the first one saved
    umask 077
    mkdir -p "$STATE_DIR"
    run_dir="$(mktemp -d "$STATE_DIR/convert-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
    csv="$run_dir/schema_version.csv"
  fi
  status=0
  run_psql -v "apply=$APPLY" -v "system_id=$SYSTEM_ID" -v "port=$PORT" -v "database=$DATABASE" -v "csv=$csv" \
    -f "$DIR/convert.sql" || status=$?
  if [ -n "$run_dir" ]; then
    if [ -s "$csv" ]; then
      echo "CSV: $csv"
    else
      rmdir "$run_dir" 2>/dev/null || true
    fi
  fi
  if [ "$status" != 0 ]; then
    echo "cutover: convert did not finish; run preflight to see the state (OLD, CONVERTED or UNKNOWN)" >&2
    exit "$(exit_code_of "$status")"
  fi
  # revert needs all 15 saved rows: a short file is found now, not on the way back
  if [ "$APPLY" = 1 ] && [ "$(wc -l < "$csv" | tr -d ' ')" != 15 ]; then
    refuse "COMMITTED, but the CSV does not hold 15 lines: without it only the restore leads back"
  fi
  exit 0
fi

# revert: the saved rows go in through psql's own standard input (\copy ... from pstdin)
status=0
run_psql -v "apply=$APPLY" -v "system_id=$SYSTEM_ID" -v "port=$PORT" -v "database=$DATABASE" \
  -f "$DIR/revert.sql" < "$CSV" || status=$?
if [ "$status" != 0 ]; then
  echo "cutover: revert did not finish; run preflight to see the state (OLD, CONVERTED or UNKNOWN)" >&2
  exit "$(exit_code_of "$status")"
fi
