#!/bin/bash
# Contract tests for the PostgreSQL .env check of the doctor (the ".env keys" section).
#
# A .env that holds FLEET_PG_URL or FLEET_PG_MIGRATE_URL must be readable by its owner only (mode 0600):
# a wider mode is a failure. The owner key in .env is a warning: the owner credentials belong to one migration
# run, not to the serving process. No PostgreSQL key: the check prints nothing. The check prints key names and the
# file mode, never a value.
#
# The doctor is run as a copy in a temp root with a fake .env; the other checks fail there on purpose (no
# dashboard, no tokens), so the cells look only at the PostgreSQL lines.
# Run: bash scripts/__tests__/doctor-pg-env.test.sh

set -u

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1 -- expected: $2, got: $3"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="${DOCTOR_BIN:-$INSTALL_DIR/scripts/doctor.sh}"

ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
mkdir -p "$ROOT/scripts/lib"
cp "$SRC" "$ROOT/scripts/doctor.sh"
cp "$INSTALL_DIR/scripts/lib/portable.sh" "$ROOT/scripts/lib/portable.sh" 2>/dev/null || true
# The wall check cross-checks the URL with the app's parser (pg-connection-string) through node, from the install's node_modules.
[ -d "$INSTALL_DIR/node_modules" ] && ln -s "$INSTALL_DIR/node_modules" "$ROOT/node_modules"

# A stub psql on PATH: the doctor's pg_hba check calls psql, and these cells must never reach a server (a developer's
# libpq defaults are a live cluster). The stub answers by query text, logs its arguments (the target only, never a
# password) and exits. STUB_VIEW (clean|trust|empty|unreadable), STUB_PROBE (refused|open|unreachable) and STUB_NEWER
# (f|t|error) choose the answers.
STUBBIN="$ROOT/stubbin"
mkdir -p "$STUBBIN"
cat > "$STUBBIN/psql" <<'STUB'
#!/bin/bash
echo "LC_ALL=${LC_ALL:-unset} PGPASSFILE=${PGPASSFILE:-unset} $*" >> "${STUB_LOG:-/dev/null}"
# libpq warns about a /dev/null password file before the real error: a check that uses it reads that warning as a refusal
if [ "${PGPASSFILE:-}" = /dev/null ]; then echo 'WARNING: password file "/dev/null" is not a plain file' >&2; fi
# STUB_WARN=1: a libpq warning about a password file on every call (it contains the word "password", it is not a refusal)
if [ -n "${STUB_WARN:-}" ]; then echo 'WARNING: password file "/nonexistent/x" is not a plain file' >&2; fi
role=""; prev=""
for a in "$@"; do if [ "$prev" = -U ]; then role="$a"; fi; prev="$a"; done
case "$*" in
  *pg_hba_file_rules*)
    case "${STUB_VIEW:-clean}" in
      trust) printf 'host|all|127.0.0.1/32|trust|\nlocal|all|-|scram-sha-256|\n' ;;
      clean) printf 'host|all|127.0.0.1/32|scram-sha-256|\n' ;;
      empty) ;;
      *) echo 'permission denied for view pg_hba_file_rules' >&2; exit 1 ;;
    esac
    exit 0 ;;
  *pg_stat_file*)
    case "${STUB_NEWER:-f}" in
      error) echo 'permission denied for function pg_stat_file' >&2; exit 1 ;;
      *) echo "${STUB_NEWER:-f}"; exit 0 ;;
    esac ;;
  *"SELECT 1"*|*IDENTIFY_SYSTEM*)
    # A probe with -h goes to STUB_PROBE, the default socket (no -h) to STUB_SOCKET. A refusal is English under LC_ALL=C
    # and German otherwise: a check that forgets LC_ALL=C reads the refusal as "not tested".
    case " $* " in *" -h "*) p="${STUB_PROBE:-refused}" ;; *) p="${STUB_SOCKET:-refused}" ;; esac
    # STUB_TRUST_ROLE: that role gets in without a password on every path; STUB_MISSING_ROLE: that role is refused by the server
    # after authentication (a trust rule for it): "does not exist" is a passwordless pass.
    if [ "$p" = refused ] && [ -n "${STUB_TRUST_ROLE:-}" ] && [ "$role" = "$STUB_TRUST_ROLE" ]; then p=open; fi
    if [ "$p" = refused ] && [ -n "${STUB_MISSING_ROLE:-}" ] && [ "$role" = "$STUB_MISSING_ROLE" ]; then p=missing; fi
    case "$p" in
      missing) echo "FATAL:  role \"$role\" does not exist" >&2; exit 2 ;;
      odd) echo 'unexpected server answer' >&2; exit 2 ;;
      open) echo 1; exit 0 ;;
      unreachable) echo 'could not connect to server: Connection refused' >&2; exit 2 ;;
      *) if [ "${LC_ALL:-}" = C ]; then echo 'fe_sendauth: no password supplied' >&2; else echo 'fe_sendauth: Kein Passwort angegeben' >&2; fi; exit 2 ;;
    esac ;;
esac
exit 1
STUB
chmod +x "$STUBBIN/psql"
# node: the real one, or none when STUB_NODE=missing (the wall check must say it could not be cross-checked)
printf '#!/bin/bash\nif [ "${STUB_NODE:-}" = missing ]; then exit 127; fi\nexec "%s" "$@"\n' "$(command -v node)" > "$STUBBIN/node"
chmod +x "$STUBBIN/node"
export PATH="$STUBBIN:$PATH"
export STUB_LOG="$ROOT/psql-calls.log"

# Placeholder secret: the cells assert it never reaches the output.
SECRET='postgresql://app-user:placeholder-secret@db.invalid:5432/marveen'

# run_doctor <env-file-content> <mode> -> PG_LINES (the PostgreSQL lines of the output), OUT_ALL (the whole output)
run_doctor() {
  # the owner bit is restored before the write: a previous cell may have left the file at 0400
  chmod u+rw "$ROOT/.env" 2>/dev/null || true
  printf '%s\n' "$1" > "$ROOT/.env"
  chmod "$2" "$ROOT/.env"
  OUT_ALL="$(cd "$ROOT" && WEB_PORT=9 timeout 120 bash scripts/doctor.sh 2>&1 || true)"
  PG_LINES="$(printf '%s\n' "$OUT_ALL" | grep -E 'holds FLEET_PG|FLEET_PG_MIGRATE_URL is in' || true)"
}

# 1. 0600 with the serving URL: an owner-only line, no failure
run_doctor "FLEET_PG_URL=$SECRET" 600
if printf '%s' "$PG_LINES" | grep -q 'owner-only' && ! printf '%s' "$PG_LINES" | grep -q 'must be 0600'; then
  pass "mode 0600 with the serving URL passes"
else
  fail "mode 0600 with the serving URL passes" "an owner-only line, no 0600 failure" "$PG_LINES"
fi

# 2. 0644 with the serving URL: a failure that names the mode
run_doctor "FLEET_PG_URL=$SECRET" 644
if printf '%s' "$PG_LINES" | grep -q 'must be 0600' && printf '%s' "$PG_LINES" | grep -q 'mode 644'; then
  pass "mode 0644 with the serving URL fails and names the mode"
else
  fail "mode 0644 with the serving URL fails" "a 'must be 0600' line naming mode 644" "$PG_LINES"
fi

# 2b. 0640: a group read bit is wider than 0600: a failure (the mask must catch group bits, not only other bits)
run_doctor "FLEET_PG_URL=$SECRET" 640
if printf '%s' "$PG_LINES" | grep -q 'must be 0600' && printf '%s' "$PG_LINES" | grep -q 'mode 640'; then
  pass "mode 0640 with the serving URL fails (group bits count)"
else
  fail "mode 0640 with the serving URL fails" "a 'must be 0600' line naming mode 640" "$PG_LINES"
fi

# 2c. 0400: owner read-only is narrower than 0600: owner-only passes
run_doctor "FLEET_PG_URL=$SECRET" 400
if printf '%s' "$PG_LINES" | grep -q 'owner-only' && ! printf '%s' "$PG_LINES" | grep -q 'must be 0600'; then
  pass "mode 0400 with the serving URL passes"
else
  fail "mode 0400 with the serving URL passes" "an owner-only line, no 0600 failure" "$PG_LINES"
fi

# 3. the owner key in .env, mode 0600: a warning that names the key
run_doctor "$(printf 'FLEET_PG_URL=%s\nFLEET_PG_MIGRATE_URL=%s' "$SECRET" "$SECRET")" 600
if printf '%s' "$PG_LINES" | grep -q 'FLEET_PG_MIGRATE_URL is in .env'; then
  pass "the owner key in .env warns"
else
  fail "the owner key in .env warns" "a FLEET_PG_MIGRATE_URL warning" "$PG_LINES"
fi

# 4. no PostgreSQL key: silent (a SQLite install prints nothing new)
run_doctor "TELEGRAM_BOT_TOKEN=placeholder-token" 600
if [ -z "$PG_LINES" ]; then
  pass "no PostgreSQL key: the check is silent"
else
  fail "no PostgreSQL key: silent" "no PostgreSQL line" "$PG_LINES"
fi

# 5. across the cells, the secret value never reaches the output (the wide-mode, both-keys case here)
run_doctor "$(printf 'FLEET_PG_URL=%s\nFLEET_PG_MIGRATE_URL=%s' "$SECRET" "$SECRET")" 644
if ! printf '%s' "$OUT_ALL" | grep -q 'placeholder-secret'; then
  pass "the URL value is never printed"
else
  fail "the URL value is never printed" "no placeholder-secret in the output" "value found in output"
fi

# run_hba <view> <probe> <newer>: the pg_hba lines of the output (every line of the check names the target host:port)
HBA_RE='db\.invalid|127\.0\.0\.1|local socket|\[::1\]|could not be parsed|read differently|psql not found|pg_hba|passwordless|connection without|wall|trust|no password'
run_hba() {
  export STUB_VIEW="$1" STUB_PROBE="$2" STUB_NEWER="$3" STUB_SOCKET="${4:-refused}"
  printf '%s\n' "FLEET_PG_URL=$SECRET" > "$ROOT/.env"
  chmod 600 "$ROOT/.env"
  OUT_ALL="$(cd "$ROOT" && WEB_PORT=9 timeout 120 bash scripts/doctor.sh 2>&1 || true)"
  HBA_LINES="$(printf '%s\n' "$OUT_ALL" | grep -E "$HBA_RE" || true)"
}

# 5b. the pg_hba check: a trust rule is a WARN that names the rule and the target
run_hba trust refused f
if printf '%s' "$HBA_LINES" | grep -q 'still at trust or peer' && printf '%s' "$HBA_LINES" | grep -q 'db.invalid:5432'; then
  pass "a trust rule in pg_hba_file_rules warns and names the target"
else
  fail "a trust rule warns" "a 'still at trust or peer' line naming db.invalid:5432" "$HBA_LINES"
fi

# 5c. a clean view, a refused passwordless attempt, an unchanged file: the OK line, no warning
run_hba clean refused f
if printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule' && ! printf '%s' "$HBA_LINES" | grep -q 'WARN\|still at'; then
  pass "a clean view with a refused passwordless attempt is OK"
else
  fail "a clean view is OK" "the 'no trust or peer rule' line, no warning" "$HBA_LINES"
fi

# 5d. the good state behind the wall: the passwordless refusal holds, and the rule view is refused too (it needs superuser).
# That is an OK that claims only the refusal and says the rules were not inspected; it is never a clean rule check.
run_hba unreadable refused f
if printf '%s' "$HBA_LINES" | grep -q 'passwordless connection refused on .*pg_hba rules not inspected' && ! printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule\|WARN\|still at'; then
  pass "a refused rule view behind the wall is an OK that says the rules were not inspected"
else
  fail "a refused rule view is OK, not inspected" "a 'pg_hba rules not inspected' line, no trust claim, no warning" "$HBA_LINES"
fi

# 5e. an empty view is not clean either
run_hba empty refused f
if printf '%s' "$HBA_LINES" | grep -q 'returned no rule' && ! printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule'; then
  pass "an empty view warns and is never clean"
else
  fail "an empty view warns" "a 'returned no rule' line, no OK line" "$HBA_LINES"
fi

# 5f. a passwordless connection that succeeds: the wall is not in force, whatever the view says
run_hba clean open f
if printf '%s' "$HBA_LINES" | grep -q 'connection without a password succeeds'; then
  pass "a passwordless connection that succeeds warns"
else
  fail "a passwordless connection that succeeds warns" "a 'succeeds' line" "$HBA_LINES"
fi

# 5g. no server answers: the wall was not tested, said so
run_hba clean unreachable f
if printf '%s' "$HBA_LINES" | grep -q 'the wall was not tested'; then
  pass "an unreachable server says the wall was not tested"
else
  fail "an unreachable server says it was not tested" "a 'wall was not tested' line" "$HBA_LINES"
fi

# 5h. the file is newer than the last reload: a warning
run_hba clean refused t
if printf '%s' "$HBA_LINES" | grep -q 'changed after the last reload'; then
  pass "a pg_hba.conf newer than the last reload warns"
else
  fail "a newer pg_hba.conf warns" "a 'changed after the last reload' line" "$HBA_LINES"
fi

# 5i. the target is the host and port of FLEET_PG_URL, and the URL's credentials never reach the psql arguments or the output
run_hba clean refused f
if grep -q -- '-h db.invalid -p 5432' "$STUB_LOG" && ! grep -q 'placeholder-secret' "$STUB_LOG" && ! printf '%s' "$OUT_ALL" | grep -q 'placeholder-secret'; then
  pass "psql goes to the URL's host and port, with no credential in the arguments or the output"
else
  fail "psql goes to the URL's host and port" "-h db.invalid -p 5432 in the stub log, no placeholder-secret" "see $STUB_LOG"
fi

# run_url <url> [socket]: the doctor with that FLEET_PG_URL (clean view, refused URL probe, the socket probe as given).
# Sets HBA_LINES, OUT_ALL and empties the stub log.
run_url() {
  export STUB_VIEW=clean STUB_PROBE=refused STUB_NEWER=f STUB_SOCKET="${2:-refused}"
  printf '%s\n' "FLEET_PG_URL=$1" > "$ROOT/.env"
  chmod 600 "$ROOT/.env"
  : > "$STUB_LOG"
  OUT_ALL="$(cd "$ROOT" && WEB_PORT=9 timeout 120 bash scripts/doctor.sh 2>&1 || true)"
  HBA_LINES="$(printf '%s\n' "$OUT_ALL" | grep -E "$HBA_RE" || true)"
}

# Each cell puts a distinctive fragment of the URL in the test; the fragment must never appear in the output or the stub log.
# expect: the warning that must show. A value the doctor cannot read (5j) fails closed with "could not be parsed"; a value
# the doctor reads differently from the app (5k: '#' or '?' in the password, which the app reads as another host) warns
# "read differently". Both print nothing of the value and call no psql.
check_no_leak() {  # <name> <url> <fragment> <expect-regex> <what>
  run_url "$2"
  if printf '%s' "$HBA_LINES" | grep -q -E "$4" \
     && ! printf '%s' "$OUT_ALL" | grep -qF -- "$3" \
     && ! grep -qF -- "$3" "$STUB_LOG" \
     && [ ! -s "$STUB_LOG" ]; then
    pass "$5: $1 prints no part of the value and calls no psql"
  else
    fail "$5: $1" "a '$4' line, no fragment, no psql call" "$HBA_LINES | log: $(cat "$STUB_LOG" 2>/dev/null)"
  fi
}

# 5j. a shape the doctor cannot read fails closed
check_no_leak slash      'postgresql://app-user:placeholder/pw@db.invalid:5432/marveen' 'placeholder/pw' 'could not be parsed' '5j'
check_no_leak noscheme   'app-user:placeholder-secret@db.invalid:5432/marveen' 'placeholder-secret' 'could not be parsed' '5j'
check_no_leak second-at  'postgresql://app-user:placeholder@evil@db.invalid:5432/marveen' 'placeholder' 'could not be parsed' '5j'
check_no_leak badport    'postgresql://app-user:placeholder-secret@db.invalid:notaport/marveen' 'placeholder-secret' 'could not be parsed' '5j'
check_no_leak digit-slash 'postgresql://app-user:1234/pw@db.invalid:5432/marveen' '1234/pw' 'could not be parsed' '5j'
# a password that starts with digits and holds a '/': the host and port the parser would read from it must not appear
check_no_leak digit-host 'postgresql://app:12/fakepw@127.0.0.1:5432/marveen' 'app:12' 'could not be parsed' '5j'
check_no_leak empty-user 'postgresql://:12345@127.0.0.1:5432/marveen' '12345' 'could not be parsed' '5j'

# 5k. a raw '#' or '?' in the password: the doctor and the app read different hosts, so no check runs
check_no_leak hash       'postgresql://app-user:secret12345#x@db.invalid:5432/marveen' 'secret12345' 'in its password|could not be parsed' '5k'
check_no_leak question   'postgresql://app-user:secret12345?x@db.invalid:5432/marveen' 'secret12345' 'in its password|could not be parsed' '5k'
check_no_leak digit-hash 'postgresql://app-user:1234#pw@db.invalid:5432/marveen' '1234#pw' 'in its password|could not be parsed' '5k'
check_no_leak digit-question 'postgresql://app-user:1234?pw@db.invalid:5432/marveen' '1234?pw' 'in its password|could not be parsed' '5k'

# 5l. a percent-encoded password reads the same way in both: the check runs and the OK says what was tested
run_url 'postgresql://app-user:placeholder%23pw@db.invalid:5432/marveen'
if printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule' && grep -q -- '-h db.invalid -p 5432' "$STUB_LOG" && ! grep -qF -- 'placeholder' "$STUB_LOG"; then
  pass "a percent-encoded password is read the same by the doctor and the app: the check runs, OK"
else
  fail "a percent-encoded password runs the check" "an OK line, psql to db.invalid:5432" "$HBA_LINES"
fi

# 5m. a quoted value (the app drops the quotes) is checked like the unquoted one
run_url "\"$SECRET\""
if printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule' && ! printf '%s' "$OUT_ALL" | grep -qF -- 'placeholder-secret'; then
  pass "a quoted FLEET_PG_URL is checked like the unquoted one"
else
  fail "a quoted FLEET_PG_URL is checked" "an OK line, no value in the output" "$HBA_LINES"
fi

# 5n. the default socket accepts without a password while the URL is refused: a WARN that names the socket
run_url "postgresql://app-user:placeholder-secret@127.0.0.1:5432/marveen" open
if printf '%s' "$HBA_LINES" | grep -q 'local socket:5432: a connection without a password succeeds'; then
  pass "a passwordless default socket warns, even when the URL refuses"
else
  fail "a passwordless default socket warns" "a 'local socket:5432 ... succeeds' line" "$HBA_LINES"
fi

# 5o. the good state on loopback: the URL, the socket and ::1 are all refused, so the OK names all three
run_url "postgresql://app-user:placeholder-secret@127.0.0.1:5432/marveen"
if printf '%s' "$HBA_LINES" | grep -q 'local socket:5432' && printf '%s' "$HBA_LINES" | grep -q '\[::1\]:5432' && printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule'; then
  pass "a loopback URL in the good state is OK and names the socket and ::1 it tried"
else
  fail "a loopback good state names every target tried" "an OK line naming 127.0.0.1, local socket and [::1]" "$HBA_LINES"
fi

# 5p. the probe runs under the C locale: a translated refusal would read as "not tested"
run_url "postgresql://app-user:placeholder-secret@db.invalid:5432/marveen"
if grep -q -- 'LC_ALL=C PGPASSFILE=/nonexistent/fleetward-doctor-no-pgpass -X -w -h db.invalid -p 5432' "$STUB_LOG" && ! grep -q 'dev/null' "$STUB_LOG"; then
  pass "the probe runs with LC_ALL=C and a PGPASSFILE that does not exist"
else
  fail "the probe runs with LC_ALL=C and a missing PGPASSFILE" "an 'LC_ALL=C PGPASSFILE=/nonexistent/... -X -w -h db.invalid -p 5432' stub line, no /dev/null" "$(cat "$STUB_LOG" 2>/dev/null)"
fi

# 5q. one role trusted (fleet_backup), the others refused: a WARN that names the role and the database
export STUB_TRUST_ROLE=fleet_backup
run_url "postgresql://app-user:placeholder-secret@db.invalid:5432/marveen"
unset STUB_TRUST_ROLE
if printf '%s' "$HBA_LINES" | grep -q 'db.invalid:5432: a connection without a password succeeds (role fleet_backup to database marveen)'; then
  pass "a trust rule for one role only warns and names the role and the database"
else
  fail "a trust rule for one role warns" "a 'fleet_backup to database marveen' warning" "$HBA_LINES"
fi

# 5r. the server answers "role does not exist" with no password: that is a passwordless pass, so a WARN
export STUB_MISSING_ROLE=fleet_drill
run_url "postgresql://app-user:placeholder-secret@db.invalid:5432/marveen"
unset STUB_MISSING_ROLE
if printf '%s' "$HBA_LINES" | grep -q 'a connection without a password succeeds (role fleet_drill to database marveen)'; then
  pass "a role that does not exist after the passwordless pass warns, it is not a refusal"
else
  fail "a missing-role answer after a passwordless pass warns" "a 'fleet_drill to database postgres' warning" "$HBA_LINES"
fi

# 5s. the default socket is dead, the TCP paths are refused: OK, and the socket is named as not reachable
run_url "postgresql://app-user:placeholder-secret@127.0.0.1:5432/marveen" unreachable
if printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule' && printf '%s' "$HBA_LINES" | grep -q 'not reachable: local socket:5432'; then
  pass "a dead default socket on a working TCP wall is OK and named as not reachable"
else
  fail "a dead socket is named, not a WARN" "an OK line with 'not reachable: local socket:5432'" "$HBA_LINES"
fi

# 5u. every role and database is probed with -U and -d, and the replication connection is probed too
run_url "postgresql://app-user:placeholder-secret@127.0.0.1:5432/marveen"
if grep -q -- '-U app-user -d marveen' "$STUB_LOG" && grep -q -- '-U fleet_owner -d marveen' "$STUB_LOG" \
   && grep -q -- '-U fleet_backup -d marveen' "$STUB_LOG" && grep -q -- '-U fleet_drill -d marveen' "$STUB_LOG" \
   && grep -q -- 'replication=true' "$STUB_LOG"; then
  pass "every role and database is probed with -U and -d, and so is the replication connection"
else
  fail "every role and database is probed" "-U lines for app-user, fleet_owner, fleet_backup, fleet_drill and a replication=true line" "$(cat "$STUB_LOG" 2>/dev/null)"
fi

# 5v. the default socket answers "role does not exist" after a passwordless pass while the URL refuses: a WARN, not an OK
run_url "postgresql://app-user:placeholder-secret@127.0.0.1:5432/marveen" missing
if printf '%s' "$HBA_LINES" | grep -q 'local socket:5432: a connection without a password succeeds' && ! printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule'; then
  pass "a socket that answers role does not exist warns, it is not a refusal"
else
  fail "a socket that answers role does not exist warns" "a 'local socket:5432 ... succeeds' warning, no OK" "$HBA_LINES"
fi

# 5w. a dead server with a libpq warning on stderr: the warning is not a refusal, so the wall was not tested
export STUB_WARN=1
run_hba clean unreachable f
unset STUB_WARN
if printf '%s' "$HBA_LINES" | grep -q 'the wall was not tested' && ! printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule'; then
  pass "a dead server behind a password-file warning is not tested, not refused"
else
  fail "a dead server behind a password-file warning is not tested" "a 'wall was not tested' line, no OK" "$HBA_LINES"
fi

# 5x. the same warning with a real refusal: the refusal still counts, and the OK stands
export STUB_WARN=1
run_hba clean refused f
unset STUB_WARN
if printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule'; then
  pass "a password-file warning does not hide a real refusal"
else
  fail "a real refusal behind a password-file warning is OK" "an OK line" "$HBA_LINES"
fi

# 5y. node does not run: the check says it could not be cross-checked, and it runs no probe
export STUB_NODE=missing
run_url "postgresql://app-user:placeholder-secret@db.invalid:5432/marveen"
unset STUB_NODE
if printf '%s' "$HBA_LINES" | grep -q 'could not be cross-checked' && [ ! -s "$STUB_LOG" ]; then
  pass "a node that does not run is reported as not cross-checked, with no probe"
else
  fail "a node that does not run is not cross-checked" "a 'could not be cross-checked' line and no psql call" "$HBA_LINES | log: $(cat "$STUB_LOG" 2>/dev/null)"
fi

# 5z. a clean host in the URL but a query parameter that moves the app to another host or port: the cross-check warns,
# and neither the other host nor the other port is printed or probed
check_no_leak query-host 'postgresql://app-user:placeholder-secret@db.invalid:5432/marveen?host=evil.invalid' 'evil.invalid' 'query string' '5z'
check_no_leak query-port 'postgresql://app-user:placeholder-secret@db.invalid:5432/marveen?port=9999' '9999' 'query string' '5z'

# 5aa. an answer the check does not know, on the default socket while the URL refuses: a WARN that the wall was not tested,
# never an OK, and the socket is not listed as not reachable
run_url "postgresql://app-user:placeholder-secret@127.0.0.1:5432/marveen" odd
if printf '%s' "$HBA_LINES" | grep -q 'no passwordless refusal could be observed' && ! printf '%s' "$HBA_LINES" | grep -q 'no trust or peer rule\|not reachable'; then
  pass "an unknown answer on a path is a WARN, never an OK and never not reachable"
else
  fail "an unknown answer is a WARN" "a 'no passwordless refusal could be observed' line, no OK, no not reachable" "$HBA_LINES"
fi

# 5ab. query parameters that move the app to another role, database or address than the check reads: the cross-check warns,
# and the other value is neither printed nor probed
check_no_leak query-user 'postgresql://app-user:placeholder-secret@db.invalid:5432/marveen?user=evil-user' 'evil-user' 'query string' '5ab'
check_no_leak query-dbname 'postgresql://app-user:placeholder-secret@db.invalid:5432/marveen?dbname=evil_db' 'evil_db' 'query string' '5ab'
check_no_leak query-hostaddr 'postgresql://app-user:placeholder-secret@db.invalid:5432/marveen?hostaddr=198.51.100.7' '198.51.100.7' 'query string' '5ab'
check_no_leak query-upper 'postgresql://app-user:placeholder-secret@db.invalid:5432/marveen?HOST=evil.invalid' 'evil.invalid' 'query string' '5ab'
check_no_leak query-host-after-other 'postgresql://app-user:placeholder-secret@db.invalid:5432/marveen?sslmode=disable&host=evil.invalid' 'evil.invalid' 'query string' '5ab'

# 6. a symlinked .env is judged by the mode of its target (stat -L): the 0600 target passes. Last cell: it replaces .env.
REAL="$ROOT/real-env"
printf '%s\n' "FLEET_PG_URL=$SECRET" > "$REAL"
chmod 600 "$REAL"
ln -sfn "$REAL" "$ROOT/.env"
OUT_ALL="$(cd "$ROOT" && WEB_PORT=9 timeout 120 bash scripts/doctor.sh 2>&1 || true)"
PG_LINES="$(printf '%s\n' "$OUT_ALL" | grep -E 'holds FLEET_PG|FLEET_PG_MIGRATE_URL is in' || true)"
if printf '%s' "$PG_LINES" | grep -q 'owner-only' && ! printf '%s' "$PG_LINES" | grep -q 'must be 0600'; then
  pass "a symlinked .env is judged by its target's mode (0600 passes)"
else
  fail "a symlinked .env is judged by its target's mode" "an owner-only line, no 0600 failure" "$PG_LINES"
fi

# 7. a symlinked .env whose target is 0644 fails: the link is judged by its target, not the link itself
REAL2="$ROOT/real-env-wide"
printf '%s\n' "FLEET_PG_URL=$SECRET" > "$REAL2"
chmod 644 "$REAL2"
ln -sfn "$REAL2" "$ROOT/.env"
OUT_ALL="$(cd "$ROOT" && WEB_PORT=9 timeout 120 bash scripts/doctor.sh 2>&1 || true)"
PG_LINES="$(printf '%s\n' "$OUT_ALL" | grep -E 'holds FLEET_PG|FLEET_PG_MIGRATE_URL is in' || true)"
if printf '%s' "$PG_LINES" | grep -q 'must be 0600' && printf '%s' "$PG_LINES" | grep -q 'mode 644'; then
  pass "a symlinked .env whose target is 0644 fails"
else
  fail "a symlinked .env whose target is 0644 fails" "a 'must be 0600' line naming mode 644" "$PG_LINES"
fi

# 8. the pre-rename names are dead (the FLEET_ cells above show the new ones are read)
rm -f "$ROOT/.env"
# 8a. old URL keys in .env: the PostgreSQL env check does not see them
run_doctor "$(printf 'MARVEEN_PG_URL=%s\nMARVEEN_PG_MIGRATE_URL=%s' "$SECRET" "$SECRET")" 644
if [ -z "$PG_LINES" ]; then
  pass "the old URL keys in .env are not read"
else
  fail "the old URL keys in .env are not read" "no PostgreSQL line" "$PG_LINES"
fi

# 8b. old URL name in the environment: the pg_hba check reads .env as before; 8c. the old role names are not probed
: > "$STUB_LOG"
export MARVEEN_PG_URL="$SECRET"
run_hba clean refused f
unset MARVEEN_PG_URL
if ! printf '%s' "$HBA_LINES" | grep -q 'is set in the environment' && grep -q 'fleet_owner' "$STUB_LOG"; then
  pass "the old URL name in the environment does not stop the pg_hba check"
else
  fail "the old URL name in the environment does not stop the pg_hba check" "the probes ran from .env" "$HBA_LINES"
fi
if grep -q 'fleet_backup' "$STUB_LOG" && ! grep -qE 'marveen_(owner|backup|drill)' "$STUB_LOG"; then
  pass "only the fleet_ roles are probed"
else
  fail "only the fleet_ roles are probed" "fleet_ roles, no old role" "$(grep -oE '(fleet|marveen)_(owner|backup|drill)' "$STUB_LOG" | sort -u | tr '\n' ' ')"
fi

echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
