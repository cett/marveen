#!/bin/bash
# Contract tests for scripts/pg-test-cluster.sh: which ports it accepts, and which URL `run` hands to the child.
#
# No PostgreSQL runs here. A stub bin directory stands in for initdb and pg_ctl: the stub pg_ctl logs every call and
# writes or removes postmaster.pid the way the server does (the port is on line 4), so a refused call can be shown to
# have started nothing. The live cluster's port (5432) appears only as a string in these cells; nothing connects to it.
#
# Run: bash scripts/__tests__/pg-test-cluster.test.sh
#   PG_TEST_CLUSTER_SCRIPT=<path>  test another copy of the script instead of the one in this checkout

set -u

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${PG_TEST_CLUSTER_SCRIPT:-$INSTALL_DIR/scripts/pg-test-cluster.sh}"

ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
STUB="$ROOT/bin"
BASE="$ROOT/base"
DATA="$BASE/data"
STUB_LOG="$ROOT/stub.log"
MARK="$ROOT/ran"
mkdir -p "$STUB" "$ROOT/home"

cat > "$STUB/initdb" <<'EOF'
#!/bin/bash
echo "initdb (PostgreSQL) 16.4"
EOF
cat > "$STUB/pg_ctl" <<'EOF'
#!/bin/bash
# Stub pg_ctl: logs the call; start writes postmaster.pid with the -p port on line 4; status succeeds while the file exists.
echo "$*" >> "$PG_STUB_LOG"
data=""; port=""; prev=""
for a in "$@"; do
  if [ "$prev" = "-D" ]; then data="$a"; fi
  if [ "$prev" = "-o" ]; then port="$(printf '%s\n' "$a" | sed -n 's/.*-p \([0-9][0-9]*\).*/\1/p')"; fi
  prev="$a"
done
case "${!#}" in
  start) printf '%s\n%s\n%s\n%s\n' 4242 "$data" 1700000000 "$port" > "$data/postmaster.pid" ;;
  status) [ -f "$data/postmaster.pid" ] ;;
  stop) rm -f "$data/postmaster.pid" ;;
esac
EOF
chmod +x "$STUB/initdb" "$STUB/pg_ctl"

# reset: an empty base directory with a superuser password file, no server, empty stub log
reset() {
  rm -rf "$BASE" "$MARK"
  mkdir -p "$DATA"
  printf 'fixture-password\n' > "$BASE/superuser-password"
  : > "$STUB_LOG"
}

# serve PORT: a pid file as a running server on PORT leaves it
serve() {
  printf '%s\n%s\n%s\n%s\n' 4242 "$DATA" 1700000000 "$1" > "$DATA/postmaster.pid"
}

# pgc PORT ARGS...: run the script with MARVEEN_PG_TEST_PORT=PORT (unset when PORT is "-"); output in OUT, exit code in RC
pgc() {
  local port="$1"; shift
  local envs=(HOME="$ROOT/home" PATH="$PATH" MARVEEN_PG_TEST_BIN="$STUB" MARVEEN_PG_TEST_DIR="$BASE" PG_STUB_LOG="$STUB_LOG")
  if [ "$port" != "-" ]; then envs+=(MARVEEN_PG_TEST_PORT="$port"); fi
  OUT="$(env -i "${envs[@]}" bash "$SCRIPT" "$@" 2>&1)"
  RC=$?
}

# started: the stub was asked to start a server
started() { grep -q 'start$' "$STUB_LOG"; }

# refused NAME PORT: `run` with this port exits non-zero, starts nothing and runs no command
refused() {
  reset
  pgc "$2" run -- touch "$MARK"
  if [ "$RC" -ne 0 ] && [ ! -e "$MARK" ] && ! started && [[ "$OUT" == *pg-test-cluster:* ]]; then
    pass "$1"
  else
    fail "$1 -- expected refusal with nothing started, got rc=$RC: $OUT"
  fi
}

echo "== port: refused before anything starts"
refused "05432 (leading zero: the server reads it in octal, 05432 is port 2842)" 05432
refused "005432 (two leading zeros)" 005432
refused "5432 (the live cluster's port)" 5432
refused "0x1538 (hex spelling of 5432)" 0x1538
refused "empty (set but empty)" ""
refused "55a32 (letters)" 55a32
refused "space inside (55 432)" "55 432"
refused "trailing space (55432 )" "55432 "
refused "leading space ( 55432)" " 55432"
refused "5432 with a trailing space (\"5432 \")" "5432 "
refused "plus sign on the live port (+5432)" +5432
refused "octal spelling of 55000 (055000)" 055000
refused "plus sign (+55432)" +55432
refused "zero (0)" 0
refused "below range (1023)" 1023
refused "above range (65536)" 65536
refused "six digits (123456)" 123456

echo "== a running server: its port decides, not the environment"
reset; serve 55999
pgc 55998 run -- touch "$MARK"
if [ "$RC" -ne 0 ] && [ ! -e "$MARK" ] && [[ "$OUT" == *55999* ]]; then
  pass "running on 55999, env asks 55998: refused, the message names 55999"
else
  fail "running on 55999, env asks 55998 -- expected refusal naming 55999, got rc=$RC: $OUT"
fi

reset; serve 55999
pgc 55998 start
if [ "$RC" -ne 0 ] && ! started; then
  pass "start with a different running port: refused, no second start"
else
  fail "start with a different running port -- expected refusal, got rc=$RC: $OUT"
fi

reset; serve 5432
pgc 55432 run -- touch "$MARK"
if [ "$RC" -ne 0 ] && [ ! -e "$MARK" ]; then
  pass "running pid file names 5432, env asks 55432: refused"
else
  fail "running pid file names 5432 -- expected refusal, got rc=$RC: $OUT"
fi

reset; serve abc
pgc 55432 run -- touch "$MARK"
if [ "$RC" -ne 0 ] && [ ! -e "$MARK" ]; then
  pass "running pid file with no port (abc): refused"
else
  fail "running pid file with no port -- expected refusal, got rc=$RC: $OUT"
fi

echo "== accepted: the URL is built from the port the server listens on"
reset; serve 55432
pgc 55432 run -- sh -c 'echo "$MARVEEN_PG_TEST_URL"'
if [ "$RC" -eq 0 ] && [[ "$OUT" == *"postgres://postgres:fixture-password@127.0.0.1:55432/postgres"* ]] && [[ "$OUT" != *":5432/"* ]]; then
  pass "running on 55432, run hands the child a 55432 URL"
else
  fail "running on 55432 -- expected 55432 URL, got rc=$RC: $OUT"
fi

reset
pgc 55432 run -- sh -c 'echo "$MARVEEN_PG_TEST_URL"'
if [ "$RC" -eq 0 ] && started && grep -q -- '-p 55432 ' "$STUB_LOG" && [[ "$OUT" == *"127.0.0.1:55432/postgres"* ]]; then
  pass "stopped, port 55432: run starts the server on 55432 and builds the 55432 URL"
else
  fail "stopped, port 55432 -- got rc=$RC: $OUT / log: $(cat "$STUB_LOG")"
fi

reset
pgc - run -- sh -c 'echo "$MARVEEN_PG_TEST_URL"'
if [ "$RC" -eq 0 ] && grep -q -- '-p 55432 ' "$STUB_LOG" && [[ "$OUT" == *"127.0.0.1:55432/postgres"* ]]; then
  pass "port unset: the default 55432 is used"
else
  fail "port unset -- expected the default 55432, got rc=$RC: $OUT"
fi

reset; serve 55999
pgc 55999 status
if [ "$RC" -eq 0 ] && [[ "$OUT" == *"running on 127.0.0.1:55999"* ]]; then
  pass "status reports the running port"
else
  fail "status reports the running port -- got rc=$RC: $OUT"
fi

echo
echo "PASS: $PASS  FAIL: $FAIL"
[ "$FAIL" -eq 0 ]
