#!/usr/bin/env bash
# Throwaway PostgreSQL server for the PG test harness (src/__tests__/helpers/pg-test-db.ts).
#
# The server is its own: its own data directory, its own port (default 55432, never 5432), listening on 127.0.0.1 only.
# Over TCP it asks for scram-sha-256, the way production does. The superuser password is generated at init, written
# to a 0600 file in the base directory and never printed: `run` builds the URL with the current port and hands it to
# the child process in the environment only.
# The local socket is trust; the URL the harness uses is TCP.
#
# This script never touches the live cluster: a port of 5432 and a base directory inside a Homebrew var directory
# are refused, and every pg_ctl call names this server's own data directory.
#
# Usage:
#   scripts/pg-test-cluster.sh init           create the cluster (once; an existing base directory is refused)
#   scripts/pg-test-cluster.sh start          start it
#   scripts/pg-test-cluster.sh stop           fast stop; the data stays
#   scripts/pg-test-cluster.sh status         running or stopped
#   scripts/pg-test-cluster.sh run -- CMD...  start if needed, set MARVEEN_PG_TEST_URL for CMD, run CMD
#   scripts/pg-test-cluster.sh destroy        stop and delete the base directory (only one that holds this script's marker)
#
# Environment:
#   MARVEEN_PG_TEST_DIR   base directory (default: $HOME/.cache/marveen-pg-test)
#   MARVEEN_PG_TEST_PORT  port (default: 55432): plain decimal, 1024..65535, not 5432; a running server must be on it
#   MARVEEN_PG_TEST_BIN   directory with initdb and pg_ctl (default: Homebrew postgresql@16, else pg_config --bindir)
#   MARVEEN_PG_TEST_LOCALE  cluster locale (default: en_US.UTF-8, as in CI; C fails the collation cells)
set -euo pipefail

LIVE_PORT=5432
PORT_RE='^[1-9][0-9]{0,4}$'
# An unset variable takes the default; a set-but-empty one stays empty and is refused below.
PORT="${MARVEEN_PG_TEST_PORT-55432}"
BASE="${MARVEEN_PG_TEST_DIR:-$HOME/.cache/marveen-pg-test}"
DATA="$BASE/data"
PW_FILE="$BASE/superuser-password" # 0600; the URL is built from it at run time, with the port in use then
LOG="$BASE/server.log"
MARKER="$BASE/.marveen-pg-test-cluster"
REQUIRED_MAJOR=16 # CI runs PostgreSQL 16; the harness is tested against that major only
# A UTF-8 ctype: the collation, accent-folding and ctype cells of the harness need it (CI runs en_US.UTF-8). C is not enough.
LOCALE="${MARVEEN_PG_TEST_LOCALE:-en_US.UTF-8}"

die() { echo "pg-test-cluster: $*" >&2; exit 1; }

# A port is plain decimal: no sign, no leading zero, no hex, no spaces, 1024..65535. The text is matched, not the number,
# so 05432 and 0x1538 are refused here instead of meaning 5432 to the server.
valid_port() {
  [[ "$1" =~ $PORT_RE ]] && [ "$1" -ge 1024 ] && [ "$1" -le 65535 ]
}
valid_port "$PORT" || die "port '$PORT' is not a plain decimal port (1024..65535, no leading zero, sign, hex or spaces): refused"
if [ "$PORT" = "$LIVE_PORT" ]; then
  die "port $LIVE_PORT is the live cluster's port: refused (set MARVEEN_PG_TEST_PORT to another port)"
fi
case "$BASE" in
  /opt/homebrew/var/*|/usr/local/var/*) die "base directory $BASE is inside a Homebrew var directory (the live cluster's home): refused" ;;
esac

find_bin() {
  if [ -n "${MARVEEN_PG_TEST_BIN:-}" ]; then echo "$MARVEEN_PG_TEST_BIN"; return; fi
  for d in /opt/homebrew/opt/postgresql@16/bin /usr/local/opt/postgresql@16/bin; do
    if [ -x "$d/initdb" ]; then echo "$d"; return; fi
  done
  if command -v pg_config >/dev/null 2>&1; then pg_config --bindir; return; fi
  die "no initdb found: set MARVEEN_PG_TEST_BIN to the PostgreSQL $REQUIRED_MAJOR bin directory"
}

BIN="$(find_bin)"
check_major() {
  local major
  major="$("$BIN/initdb" --version | sed -E 's/^[^0-9]*([0-9]+).*/\1/')"
  [ "$major" = "$REQUIRED_MAJOR" ] || die "PostgreSQL $major found in $BIN, the harness needs $REQUIRED_MAJOR (set MARVEEN_PG_TEST_BIN)"
}

is_running() { [ -f "$DATA/postmaster.pid" ] && "$BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; }

# The port the running server listens on: line 4 of its postmaster.pid. Empty when nothing runs.
running_port() {
  is_running || return 0
  sed -n 4p "$DATA/postmaster.pid"
}

# The port of the running server, checked before anything is built from it: canonical, not the live port, and the
# port this call asked for. `run` takes its URL from this value, so the URL names the server that was started.
served_port() {
  local actual
  actual="$(running_port)"
  valid_port "$actual" || die "cannot read a valid port from $DATA/postmaster.pid (got '$actual'): refused"
  [ "$actual" != "$LIVE_PORT" ] || die "the server runs on $LIVE_PORT, the live cluster's port: refused"
  [ "$actual" = "$PORT" ] || die "a server already runs on port $actual, not $PORT: refused (stop it, or set MARVEEN_PG_TEST_PORT=$actual)"
  echo "$actual"
}

cmd_init() {
  check_major
  [ ! -e "$BASE" ] || die "base directory $BASE already exists: refused (use destroy first, or another MARVEEN_PG_TEST_DIR)"
  mkdir -p "$BASE"
  chmod 700 "$BASE"
  touch "$MARKER"
  local pw
  pw="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  (umask 077 && printf '%s\n' "$pw" > "$PW_FILE")
  "$BIN/initdb" -D "$DATA" -U postgres --auth-local=trust --auth-host=scram-sha-256 --pwfile="$PW_FILE" \
    --encoding=UTF8 --locale="$LOCALE" >/dev/null
  echo "pg-test-cluster: initialised $DATA (port $PORT, scram-sha-256 over TCP)"
}

cmd_start() {
  local actual
  [ -d "$DATA" ] || die "no cluster at $DATA: run init first"
  if is_running; then
    actual="$(served_port)" || exit 1
    echo "pg-test-cluster: already running on port $actual"
    return
  fi
  "$BIN/pg_ctl" -D "$DATA" -l "$LOG" -w -t 30 \
    -o "-p $PORT -k $BASE -c listen_addresses=127.0.0.1" start >/dev/null
  echo "pg-test-cluster: started on 127.0.0.1:$PORT"
}

cmd_stop() {
  if is_running; then
    "$BIN/pg_ctl" -D "$DATA" -m fast -w stop >/dev/null
    echo "pg-test-cluster: stopped"
  else
    echo "pg-test-cluster: not running"
  fi
}

cmd_status() {
  if is_running; then echo "running on 127.0.0.1:$(running_port) ($DATA)"; else echo "stopped ($DATA)"; fi
}

cmd_run() {
  [ "${1:-}" = "--" ] || die "usage: run -- CMD [ARGS...]"
  shift
  [ $# -gt 0 ] || die "run: no command given"
  [ -f "$PW_FILE" ] || die "no password file at $PW_FILE: run init first"
  cmd_start
  local actual pw
  actual="$(served_port)" || exit 1
  pw="$(cat "$PW_FILE")"
  MARVEEN_PG_TEST_URL="postgres://postgres:${pw}@127.0.0.1:${actual}/postgres" "$@"
}

cmd_destroy() {
  [ -f "$MARKER" ] || die "$BASE has no marker: not a pg-test-cluster base directory, refused"
  cmd_stop
  rm -rf "$BASE"
  echo "pg-test-cluster: deleted $BASE"
}

case "${1:-}" in
  init) cmd_init ;;
  start) check_major; cmd_start ;;
  stop) check_major; cmd_stop ;;
  status) cmd_status ;;
  run) shift; check_major; cmd_run "$@" ;;
  destroy) check_major; cmd_destroy ;;
  *) die "usage: $0 {init|start|stop|status|run -- CMD...|destroy}" ;;
esac
