# Sourced by rehearsal.sh for --from-dump: rehearsal 2, the same order on a restored copy of a dump. Not run by itself.
#
# What may reach the output: step names, exit codes, an SQLSTATE, object names, counts, hashes and durations. A row or a
# value never does, on failure either: an ERROR, DETAIL or CONTEXT line can quote one. So every client's error output
# goes to a file in the run's own directory, the server log stays there too, nothing here prints either of them, and
# both are deleted with the cluster. No application process is started against the copy.

now() { perl -MTime::HiRes=time -e 'printf "%.1f", time'; }
since() { perl -MTime::HiRes=time -e 'printf "%.1f", time - $ARGV[0]' "$1"; }

# Everything from here on: stderr to the file; fd 4 stays the caller's stderr (rehearsal.sh).
: > "$WORK/errors.log"
exec 2>> "$WORK/errors.log"

# step NAME COMMAND...: runs the command; a failure leaves through the exit trap, which reports the step by name
step() {
  STEP="$1"
  shift
  LOG_MARK="$(wc -l < "$WORK/server.log" | tr -d ' ')"
  local started
  started="$(now)"
  "$@"
  echo "ok step=$STEP seconds=$(since "$started")"
}

# The only lines of the cutover script's output that are shown: names, states and counts
show() { grep -E '^(state|schema-version|verifier|BLOCKER|NOTE|convert|revert): ' "$WORK/step.out" || true; }

# shown on a refusal too: a BLOCKER line is what names the reason, and the run's directory does not outlive it
cut_over() {
  local status=0
  bash "$CUTOVER" "$@" > "$WORK/step.out" 2>> "$WORK/errors.log" || status=$?
  show
  return "$status"
}

# One line per table (row count and content hash, as the superuser, so row-level security hides nothing) and one for the
# sequence positions.
digest() { # DATABASE OUTFILE
  psql -X -q -A -t -w -v ON_ERROR_STOP=1 -h "$PGSERVER" -p "$PORT" -U "$ADMIN" -d "$1" > "$2" <<'SQL'
SET search_path = pg_catalog;
SELECT format('SELECT %L || count(*) || %L || md5(coalesce(string_agg(row_hash, %L ORDER BY row_hash), %L)) FROM (SELECT md5(rehearsal_row::text) AS row_hash FROM %I.%I rehearsal_row) s',
              n.nspname || '.' || c.relname || ' rows=', ' md5=', '', '', n.nspname, c.relname)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'm') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
 ORDER BY n.nspname, c.relname \gexec
SELECT 'sequences count=' || count(*) || ' md5='
       || md5(coalesce(string_agg(schemaname || '.' || sequencename || '=' || coalesce(last_value::text, 'unused'), ','
                                  ORDER BY schemaname, sequencename), ''))
  FROM pg_sequences;
SQL
}

# same FILE-A DATABASE [TABLE-TO-SKIP]: the database reads as FILE-A; on a difference only the names are shown
same() {
  digest "$2" "$WORK/digest.now"
  local skip="${3:-nothing.to.skip}"
  if ! diff <(grep -v "^$skip " "$1") <(grep -v "^$skip " "$WORK/digest.now") > "$WORK/diff"; then
    echo "DIFFERS:$(awk '/^[<>]/ {print " " $2}' "$WORK/diff" | sort -u | tr -d '\n')"
    return 1
  fi
}

role_logins() { # PREFIX DATABASE
  local role
  for role in owner app backup; do login "${1}_$role" "$2" > /dev/null; done
  login "${1}_drill" postgres > /dev/null
}

state_is() { # DATABASE STATE
  cut_over preflight "${TARGET[@]}" --database "$1"
  grep -qx "state: $2" "$WORK/step.out"
}

restore() { # DUMP
  pg_restore -w -h "$PGSERVER" -p "$PORT" -U "$ADMIN" --create --exit-on-error -d postgres "$1" >> "$WORK/errors.log"
}

snapshot_a() { digest marveen "$WORK/digest.a"; }

# The A copy the way backs are compared with is a second restore of the same dump under another name, not a template
# copy: a template copy loses the database's own grants and settings, and the compare would report that.
copy_a() {
  restore "$FROM_DUMP"
  sq postgres -c 'ALTER DATABASE marveen RENAME TO rehearsal_a'
}

# The compare's lines that carry names only: a definition or a setting's value follows the '|' of a difference line
compare_output() { # FILE
  sed -n -e 's/^\(    only in [AB] (x[0-9]*): [^|]*\) |.*$/\1/p' \
    -e '/^[a-z-]* *A= *[0-9]/p' -e '/^PROBLEM: /p' -e '/^RESULT: /p' -e '/^SEQUENCE POSITIONS NOT COMPARED /p' "$1"
}
compare() { # EXPECTED-EXIT DATABASE-A DATABASE-B [--ignore-sequence-positions]
  local want="$1" status=0
  shift
  catalog_compare "$@" > "$WORK/compare.out" 2>> "$WORK/errors.log" || status=$?
  compare_output "$WORK/compare.out"
  [ "$status" = "$want" ]
}

window_dump() {
  pg_dump -w -h "$PGSERVER" -p "$PORT" -U marveen_backup -d marveen -Fc -f "$WORK/window.dump"
  pg_restore -l "$WORK/window.dump" > /dev/null
  WINDOW_SHA="$(shasum -a 256 "$WORK/window.dump" | awk '{print $1}')"
}

# A timed step holds only what the window itself does; the rehearsal's own checks are steps of their own, so their
# seconds do not inflate the outage estimate.
dry_run() { cut_over convert "${TARGET[@]}" --database marveen --system-id "$SYSTEM_ID"; }
verify_dry_run() { same "$WORK/digest.a" marveen; }

apply_convert() { # STATE-DIR
  cut_over convert "${TARGET[@]}" --database marveen --system-id "$SYSTEM_ID" --apply --state-dir "$1"
  CSV="$(sed -n 's/^CSV: //p' "$WORK/step.out")"
}

proof_converted() {
  state_is fleet CONVERTED
  provision_reference >> "$WORK/errors.log"
  compare 3 fleet fleet_ref --ignore-sequence-positions
  sq postgres -c 'DROP DATABASE fleet_ref'
}
verify_converted() {
  same "$WORK/digest.a" fleet public.schema_version
  role_logins fleet fleet
}

way_back_reverse() {
  rename_databases_back
  cut_over revert "${TARGET[@]}" --database marveen --system-id "$SYSTEM_ID" --csv "$CSV" --apply
}

way_back_restore() {
  rename_databases_back
  local role
  for role in owner app backup drill; do sq postgres -c "ALTER ROLE fleet_$role RENAME TO marveen_$role"; done
  sq postgres -c 'ALTER DATABASE marveen RENAME TO marveen_failed'
  restore "$WORK/window.dump"
}

# after either way back: rows, catalog, state and logins are the old ones
verify_old() {
  same "$WORK/digest.a" marveen
  compare 3 marveen rehearsal_a
  state_is marveen OLD
  role_logins marveen marveen
}

source_unchanged() { [ "$(shasum -a 256 "$FROM_DUMP" | awk '{print $1}')" = "$DUMP_SHA" ]; }

# ---- the run -------------------------------------------------------------------------------------------------------
echo "sha old-ref=$(git -C "$ROOT" rev-parse "$OLD_REF") new-ref=$(git -C "$ROOT" rev-parse "$NEW_REF")"
echo "sha scripts=$(git -C "$ROOT" rev-parse HEAD) uncommitted=$(git -C "$ROOT" status --porcelain -- scripts/cutover | wc -l | tr -d ' ')"
echo "sha baseline=$(shasum -a 256 "$WORK/new/src/migrations-pg/0001_baseline.sql" | awk '{print $1}')"
echo "size dump-bytes=$(wc -c < "$FROM_DUMP" | tr -d ' ') dump-sha256=$DUMP_SHA"
echo "load$(uptime | sed 's/.*load average[s]*://')"
# a killed run leaves its copy behind: named here by count, for the report; nothing of another run is ever deleted
echo "other-copy-directories=$(find /private/tmp -maxdepth 1 -name 'cutover-rehearsal-*' ! -path "$WORK" 2>/dev/null | wc -l | tr -d ' ')"

step copy-a copy_a
step restore restore "$FROM_DUMP"
step snapshot snapshot_a
echo "size database-bytes=$(sq postgres -c "SELECT pg_database_size('marveen')")"
echo "size tables=$(grep -c ' rows=' "$WORK/digest.a") rows=$(sed -n 's/.* rows=\([0-9]*\) .*/\1/p' "$WORK/digest.a" | awk '{s += $1} END {print s + 0}')"
grep -E '^(public\.schema_version|public\.egress_allowlist|sequences) ' "$WORK/digest.a"
step window-dump window_dump
echo "size window-dump-bytes=$(wc -c < "$WORK/window.dump" | tr -d ' ') sha256=$WINDOW_SHA"
step preflight state_is marveen OLD
step convert-dry-run dry_run
step verify-dry-run verify_dry_run
step convert-apply apply_convert "$STATE"
step database-rename rename_databases_forward
step proof proof_converted
step verify-converted verify_converted
step way-back-reverse way_back_reverse
step verify-way-back-reverse verify_old
step convert-again apply_convert "$STATE-again"
rename_databases_forward
step way-back-restore way_back_restore
step verify-way-back-restore verify_old
step source-dump-unchanged source_unchanged
echo "rehearsal: from-dump steps passed"
