#!/bin/bash
# Stops and starts the fleet's launchd units for the cutover window (plan/fleetward-window-scripts, section 1).
#
#   window-units.sh stop  --home DIR --host H --port P --superuser U [--apply]
#   window-units.sh start --home DIR --live DIR [--apply]
#
# Default is a dry run: the steps are printed, nothing is changed. Units are com.<prefix>.<u> in gui/<uid>; the plists
# live in <home>/Library/LaunchAgents. start reads the one MAIN_AGENT_ID line of <live>/.env to find the tmux session
# <id>-channels; no value of the file is printed. The superuser psql call has no -w: it may ask for the password.
# Exit 0 done, 1 refused or a step failed, 2 usage.
# Only the owner runs this on the live machine; the tests run it on made-up folders with stubs on PATH.

WIN_NAME="window-units.sh"
. "$(dirname "$0")/window-lib.sh"

UNITS_STOP="channel-watchdog telegram-progress-watchdog channel-keepalive-probe dashboard channels"
UNITS_START_WATCHDOGS="channel-watchdog channel-keepalive-probe telegram-progress-watchdog"

[ $# -ge 1 ] || { echo "usage: window-units.sh stop|start ..." >&2; exit 2; }
SUB="$1"; shift

WIN_HOME=""; WIN_LIVE=""; WIN_HOST=""; WIN_PORT=""; WIN_SUPERUSER=""
case "$SUB" in
  stop)  WIN_ALLOWED="home host port superuser" ;;
  start) WIN_ALLOWED="home live" ;;
  *) echo "usage: window-units.sh stop|start ..." >&2; exit 2 ;;
esac
win_parse "$@"
win_require "$WIN_HOME" home
if [ "$SUB" = start ]; then win_require "$WIN_LIVE" live; fi

UID_NUM="$(id -u)"
DOMAIN="gui/$UID_NUM"
VERIFY_STEP=""
VERIFY_ROWS=""

unit_loaded() { launchctl print "$DOMAIN/${WIN_LABEL_PREFIX}.$1" >/dev/null 2>&1; }
unit_plist() { echo "$WIN_HOME/Library/LaunchAgents/${WIN_LABEL_PREFIX}.$1.plist"; }
tmux_up() { tmux ls >/dev/null 2>&1; }
tmux_has_session() { tmux has-session -t "=$1" >/dev/null 2>&1; }

stop_units() {
  win_require "$WIN_HOST" host
  win_require "$WIN_PORT" port
  win_require "$WIN_SUPERUSER" superuser
  win_need_tools launchctl tmux psql crontab
  if [ -n "${TMUX:-}" ]; then
    win_fail refuse-inside-tmux
  fi

  local u
  for u in $UNITS_STOP; do
    if unit_loaded "$u"; then
      win_plan "launchctl bootout $DOMAIN/${WIN_LABEL_PREFIX}.$u"
      if [ "$WIN_APPLY" = 1 ]; then
        launchctl bootout "$DOMAIN/${WIN_LABEL_PREFIX}.$u" || win_fail "bootout-$u"
      fi
    else
      echo "skip $u: not loaded"
    fi
  done

  if tmux_up; then
    win_plan "tmux kill-server"
    if [ "$WIN_APPLY" = 1 ]; then
      tmux kill-server >/dev/null 2>&1 || win_fail tmux-kill-server
    fi
  else
    echo "skip tmux: no server"
  fi

  win_dry_run_notice
  if [ "$WIN_APPLY" = 0 ]; then
    echo "verify (after --apply, up to 10 s): no unit loaded, no tmux server, no session in pg_stat_activity, no active watchdog.sh crontab line"
    win_ok "window-units stop"
    return 0
  fi

  verify_stopped
  win_ok "window-units stop"
}

# One pass of the stop checks. Sets VERIFY_STEP on the first failing check and returns 1; bootout and the close of a
# database connection are asynchronous, so verify_stopped asks again for a while.
stopped_now() {
  local u
  for u in $UNITS_STOP; do
    if unit_loaded "$u"; then VERIFY_STEP="verify-unit-$u"; return 1; fi
  done
  if tmux_up; then VERIFY_STEP=verify-tmux; return 1; fi

  # Sessions of the database: role and count only. The connection is to the postgres database, so the check works
  # whichever of the two names the database has now. No -w: the superuser password may be asked for.
  VERIFY_ROWS="$(psql -X -A -t -v ON_ERROR_STOP=1 -h "$WIN_HOST" -p "$WIN_PORT" -U "$WIN_SUPERUSER" -d postgres -c \
    "SELECT datname, usename, count(*) FROM pg_stat_activity WHERE datname ~ '^(marveen|fleet)' GROUP BY 1, 2 ORDER BY 1, 2")" \
    || { VERIFY_STEP=verify-db-connect; return 1; }
  if [ -n "$VERIFY_ROWS" ]; then VERIFY_STEP=verify-db-sessions; return 1; fi

  # The script never edits the crontab: an active watchdog.sh line is reported, the operator removes it.
  if crontab -l 2>/dev/null | grep -v '^[[:space:]]*#' | grep -q 'watchdog\.sh'; then
    VERIFY_STEP=verify-crontab-watchdog
    return 1
  fi
  return 0
}

verify_stopped() {
  local i=0
  until stopped_now; do
    i=$((i + 1))
    if [ "$i" -ge 10 ]; then
      echo "verify after 10 s: $VERIFY_STEP"
      if [ "$VERIFY_STEP" = verify-db-sessions ]; then printf '%s\n' "$VERIFY_ROWS"; fi
      win_fail "$VERIFY_STEP"
    fi
    sleep 1
  done
}

start_units() {
  win_need_tools launchctl tmux
  local u plist id session i
  id="$(win_env_main_id "$WIN_LIVE")" || win_fail main-agent-env-line
  session="${id}-channels"

  for u in dashboard channels; do
    plist="$(unit_plist "$u")"
    if [ ! -f "$plist" ]; then win_fail "plist-missing-$u"; fi
    if unit_loaded "$u"; then echo "skip $u: already loaded"; continue; fi
    win_plan "launchctl bootstrap $DOMAIN ${WIN_LABEL_PREFIX}.$u.plist"
    if [ "$WIN_APPLY" = 1 ]; then
      launchctl bootstrap "$DOMAIN" "$plist" || win_fail "bootstrap-$u"
    fi
  done

  if [ "$WIN_APPLY" = 0 ]; then
    echo "wait (after --apply): up to 60 s for tmux session $session; none means the watchdogs are not started"
  else
    i=0
    until tmux_has_session "$session"; do
      i=$((i + 1))
      if [ "$i" -ge 60 ]; then win_fail tmux-wait; fi
      sleep 1
    done
  fi

  for u in $UNITS_START_WATCHDOGS; do
    plist="$(unit_plist "$u")"
    if [ ! -f "$plist" ]; then win_note "plist missing, $u not started"; continue; fi
    if unit_loaded "$u"; then echo "skip $u: already loaded"; continue; fi
    win_plan "launchctl bootstrap $DOMAIN ${WIN_LABEL_PREFIX}.$u.plist"
    if [ "$WIN_APPLY" = 1 ]; then
      launchctl bootstrap "$DOMAIN" "$plist" || win_fail "bootstrap-$u"
    fi
  done

  win_dry_run_notice
  win_ok "window-units start"
}

case "$SUB" in
  stop) stop_units ;;
  start) start_units ;;
esac
