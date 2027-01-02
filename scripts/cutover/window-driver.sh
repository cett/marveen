#!/bin/bash
# The owner's driver for the window of the fleetward cutover: check, steps 0-9, start and the way back.
# It calls the window scripts of the cutover tree and copies none of their logic. Owner-run only, in a plain Terminal
# (not tmux): nothing here runs on the live machine unless the owner types it.
#
#   window-driver.sh check     read-only for the live system; writes the MEHET record, or NEM MEHET with the reasons
#   window-driver.sh cutover   steps 0-9; refuses without a fresh MEHET and while an earlier run is not closed
#   window-driver.sh start     step 11; needs steps 0-9 passed and a typed "dashboard ok"
#   window-driver.sh back      the way back (R-A): reads the observed state and undoes only what is still there
#
# There is no resume: after a failure or a kill the next command is back. No manual pause: a leftover the scripts do not
# handle is NEM MEHET. The passwords are typed at the start, written to a temporary passfile (0600) that is removed on
# every exit; PGPASSFILE is set only on the commands that read it, never exported.
# Exit 0 done, 1 refused or a step failed (FAILED step=<id> is printed first), 2 usage.
#
# Test mode: WINDRV_TEST=1 takes the paths, ports, label prefix, superuser and the new SHA from WINDRV_* variables. Any
# path under the owner's real home is refused in test mode. Without WINDRV_TEST the owner values below are used.
set -euo pipefail
umask 077
# psql of postgresql@16 is keg-only: outside test mode its folder goes first on PATH.
if [ "${WINDRV_TEST:-}" != 1 ] && [ -d /opt/homebrew/opt/postgresql@16/bin ]; then
  PATH="/opt/homebrew/opt/postgresql@16/bin:$PATH"; export PATH
fi

REAL_HOME="$(eval echo "~$(id -un)")"
if [ "${WINDRV_TEST:-}" = 1 ]; then
  LIVE="${WINDRV_LIVE:?}"; TREE="${WINDRV_TREE:?}"; BK="${WINDRV_BK:?}"; HOMEDIR="${WINDRV_HOME:?}"
  PORT="${WINDRV_PORT:?}"; APP_PORT="${WINDRV_APP_PORT:?}"; PFX="${WINDRV_PFX:?}"; SU="${WINDRV_SU:?}"
  DBHOST="${WINDRV_HOST:-127.0.0.1}"; NEW_SHA="${WINDRV_NEW_SHA:?}"
  for p in "$LIVE" "$TREE" "$BK" "$HOMEDIR"; do
    rp="$(cd "$p" 2>/dev/null && pwd -P || echo "$p")"
    case "$rp" in "$REAL_HOME"/*) echo "FAILED step=refuse: test mode refuses the owner's real home" >&2; exit 1 ;; esac
  done
else
  LIVE="$HOME/marveen"; TREE="$HOME/fleet-cutover-tree"; BK="$HOME/fleet-cutover"; HOMEDIR="$HOME"
  PORT=5432; APP_PORT=3420; PFX=com.jarvis; SU="$(id -un)"; DBHOST=127.0.0.1
  NEW_SHA=458b6168542b172a043568e4d5f1458670adf9d9
fi
UNITS="dashboard channels channel-watchdog channel-keepalive-probe telegram-progress-watchdog"
BKF="$BK/window"; W="$TREE/scripts/cutover"; DRV_ROOT="$BKF/driver"; PF="$BK/window.pgpass"
HERE="$(cd "$(dirname "$0")" && pwd)"
UIDN="$(id -u)"
LOCKED=0; AWAKE=""
DRV=""; RUN=""; OBS_STATE=""; OBS_SYSID=""; OBS_BLOCKERS=""; OBS_NOTES=""
SUPW=""; OWNPW=""; APPPW=""

# ---------- journal, output, failure ----------

jrn() { # id state
  printf '%s %s %s\n' "$1" "$2" "$(date '+%Y-%m-%dT%H:%M:%S')" >> "$DRV/steps"
}
state_of() { # id -> last recorded state
  [ -f "$DRV/steps" ] || return 0
  awk -v id="$1" '$1 == id { s = $2 } END { print s }' "$DRV/steps"
}
begin() { jrn "$1" started; echo "== step $1: $2"; }
pass() { jrn "$1" passed; echo "OK step=$1"; }
SAID=0 # 1 once the owner was told what to do next
fail_step() { # id reason: the terminal first, then the run folder, where a full disk may refuse the write
  echo "FAILED step=$1: $2" >&2
  echo "next: bash $0 back" >&2
  SAID=1
  jrn "$1" failed || true
  if [ -n "$DRV" ] && [ -d "$DRV" ]; then echo "$1: $2" >> "$DRV/failed.txt" || true; fi
  exit 1
}
refuse() { # reason
  echo "FAILED step=refuse: $1" >&2
  SAID=1
  exit 1
}

# Captured run: output goes to the terminal and to out/<id>.txt (0600), with the typed passwords removed.
run() { # id cmd...
  local id="$1"; shift
  local rc
  mkdir -p "$DRV/out"
  set +e
  "$@" 2>&1 | tee "$DRV/out/$id.txt"
  rc=${PIPESTATUS[0]}
  set -e
  scrub "$DRV/out/$id.txt"
  return "$rc"
}
scrub() { # file: replace the typed passwords with ***
  if [ -z "$SUPW$OWNPW$APPPW" ]; then return 0; fi
  printf '%s\n%s\n%s\n' "$SUPW" "$OWNPW" "$APPPW" | python3 -c '
import sys
path = sys.argv[1]
pws = [p for p in sys.stdin.read().split("\n") if p]
data = open(path, encoding="utf-8", errors="replace").read()
for p in pws:
    data = data.replace(p, "***")
open(path, "w", encoding="utf-8").write(data)
' "$1"
}
expect() { # id regex
  grep -Eq -- "$2" "$DRV/out/$1.txt" || fail_step "$1" "expected output not found: $2"
}

# ---------- locking, passfile ----------

lock() {
  mkdir -p "$DRV_ROOT"
  if mkdir "$DRV_ROOT/lock" 2>/dev/null; then
    echo $$ > "$DRV_ROOT/lock/pid"; LOCKED=1; return 0
  fi
  local p=""
  p="$(cat "$DRV_ROOT/lock/pid" 2>/dev/null || true)"
  if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
    refuse "another driver run is active (pid $p). See what it is: ps -p $p -o command= ; only if that is not window-driver.sh (after a reboot), remove $DRV_ROOT/lock and give the same command again"
  fi
  rm -rf "$DRV_ROOT/lock"
  mkdir "$DRV_ROOT/lock" && echo $$ > "$DRV_ROOT/lock/pid" && LOCKED=1
}
unlock() {
  if [ "$LOCKED" = 1 ]; then rm -rf "$DRV_ROOT/lock"; LOCKED=0; fi
}
keep_awake() { # the machine stays awake while the driver runs; cleanup ends this process
  command -v caffeinate >/dev/null 2>&1 || return 0
  caffeinate -i -w $$ >/dev/null 2>&1 &
  AWAKE=$!
}
cleanup() { # EXIT, INT, TERM, HUP all come here. Signals are ignored meanwhile. Only the lock holder touches the passfile
  local rc=$?
  trap '' INT TERM HUP
  # an exit nobody explained (a signal, a full disk) in an open window run: the next command is back
  if [ "$rc" != 0 ] && [ "$SAID" = 0 ] && [ -n "$DRV" ] && [ -f "$DRV/run.txt" ]; then
    { echo "STOPPED (exit $rc). If the lines above name no reason, check the free disk space first."; echo "next: bash $0 back"; } >&2 || true
  fi
  if [ "$LOCKED" = 1 ]; then
    rm -f "$PF" "$PF.new"
    if [ -n "$DRV" ] && [ -f "$DRV/trial.pid" ]; then stop_trial; fi
    if [ -n "$AWAKE" ]; then kill "$AWAKE" 2>/dev/null || true; fi
  fi
  unlock
}
trap cleanup EXIT
on_signal() { # names the signal, on the terminal and in the run folder: after a hangup the terminal is gone
  echo "stopped by SIG$1" >&2 || true
  if [ -n "$DRV" ] && [ -d "$DRV" ]; then echo "stopped by SIG$1 $(date '+%F %T')" >> "$DRV/signal.txt" || true; fi
  exit 130
}
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM
trap 'on_signal HUP' HUP

esc() { # password -> passfile field (\ and : escaped), built in bash only
  local v="$1"
  v="${v//\\/\\\\}"
  v="${v//:/\\:}"
  printf '%s' "$v"
}
write_pf() { # superuser-pw [owner-pw app-pw]: one line per role, any database
  local se oe ae
  se="$(esc "$1")"
  : > "$PF.new"
  printf '%s:%s:*:%s:%s\n' "$DBHOST" "$PORT" "$SU" "$se" >> "$PF.new"
  if [ -n "${2:-}" ]; then
    oe="$(esc "$2")"; ae="$(esc "$3")"
    for r in marveen_owner fleet_owner; do printf '%s:%s:*:%s:%s\n' "$DBHOST" "$PORT" "$r" "$oe" >> "$PF.new"; done
    for r in marveen_app fleet_app; do printf '%s:%s:*:%s:%s\n' "$DBHOST" "$PORT" "$r" "$ae" >> "$PF.new"; done
  fi
  chmod 600 "$PF.new"
  mv "$PF.new" "$PF"
}
prompt_superuser() { # the login is tried at once: a typing error must not look like an unknown database state later
  local i err
  for i in 1 2 3; do
    printf 'superuser password: ' >&2; IFS= read -rs SUPW || true; echo >&2
    if [ -z "$SUPW" ]; then refuse "an empty password was typed"; fi
    write_pf "$SUPW"
    if err="$(su_sql 'select current_user' 2>&1 >/dev/null)"; then return 0; fi
    echo "superuser login failed (try $i of 3): a wrong password, or PostgreSQL does not run on port $PORT" >&2
    printf '%s\n' "$err" | head -3 | sed 's/^/  psql: /' >&2
  done
  refuse "no superuser login after 3 tries: nothing was changed. Check that PostgreSQL runs, then give the same command again"
}
prompt_passwords() { # cutover and start need all three; back needs only the superuser
  prompt_superuser
  printf 'owner password (marveen_owner and fleet_owner): ' >&2; IFS= read -rs OWNPW || true; echo >&2
  printf 'app password (marveen_app and fleet_app): ' >&2; IFS= read -rs APPPW || true; echo >&2
  if [ -z "$SUPW" ] || [ -z "$OWNPW" ] || [ -z "$APPPW" ]; then refuse "an empty password was typed"; fi
  write_pf "$SUPW" "$OWNPW" "$APPPW"
}

# ---------- database and state observation ----------

su_sql() { # sql: superuser, database postgres, through the passfile
  PGPASSFILE="$PF" psql -X -A -t -w -v ON_ERROR_STOP=1 -h "$DBHOST" -p "$PORT" -U "$SU" -d postgres -c "$1"
}
db_list() {
  su_sql "select string_agg(datname, ',' order by datname) from pg_database where datname in ('marveen','fleet','marveen_drill_tpl','fleet_drill_tpl','fleet_ref')"
}
db_has() {
  case ",$(db_list)," in
    *",$1,"*) return 0 ;;
    *) return 1 ;;
  esac
}
observe_state() { # database tag: preflight read only; sets OBS_*
  local f="$DRV/out/observe-$2.txt"
  mkdir -p "$DRV/out"
  env PGPASSFILE="$PF" bash "$W/cutover.sh" preflight --host "$DBHOST" --port "$PORT" --database "$1" --superuser "$SU" > "$f" 2>&1 || true
  scrub "$f"
  OBS_STATE="$(sed -n 's/^state: //p' "$f" | head -1)"
  OBS_SYSID="$(sed -n 's/^system-id: //p' "$f" | head -1)"
  OBS_BLOCKERS="$(grep '^BLOCKER: ' "$f" || true)"
  OBS_NOTES="$(grep '^NOTE: ' "$f" || true)"
}
port_listener() { # pid of the process listening on the app port, or nothing
  lsof -nP -iTCP:"$APP_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1 || true
}
port_free() { [ -z "$(port_listener)" ]; }
unit_loaded() { launchctl print "gui/$UIDN/$PFX.$1" >/dev/null 2>&1; }
any_unit_loaded() {
  local u
  for u in $UNITS; do if unit_loaded "$u"; then return 0; fi; done
  return 1
}

need_tools() {
  local t
  for t in psql pg_dump pg_restore node npm npx tmux launchctl git python3 shasum lsof crontab; do
    command -v "$t" >/dev/null 2>&1 || refuse "missing tool: $t"
  done
}

# ---------- the trial server (node directly, recorded PID, no process group kill) ----------

is_trial_pid() { # pid: the process is the trial server (node dist/index.js), so a reused PID is never signalled
  local c=""
  c="$(ps -o command= -p "$1" 2>/dev/null || true)"
  case "$c" in *"node dist/index.js"*) return 0 ;; esac
  return 1
}
stop_trial() {
  local pid=""
  pid="$(cat "$DRV/trial.pid" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    if is_trial_pid "$pid"; then
      kill -TERM "$pid" 2>/dev/null || true
      local i=0
      while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 10 ]; do sleep 1; i=$((i + 1)); done
      if kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
      wait "$pid" 2>/dev/null || true
    else
      echo "recorded pid $pid is not the trial server: not signalled" >&2
    fi
  fi
  rm -f "$DRV/trial.pid"
}
# back, after the trial stop and the units stop: the app port must be free (the launchd dashboard is already stopped)
trial_listener_check() {
  local l=""
  l="$(port_listener)"
  if [ -n "$l" ]; then refuse "port $APP_PORT is still held by pid $l after the stop: stop it by hand, then back again"; fi
}

# ---------- snapshots (for back) ----------

snapshot_hooks() { # before the installers of step 11: copied under a temporary name, renamed only when complete
  local gd=""
  gd="$(cd "$LIVE" && cd "$(git rev-parse --git-common-dir)" && pwd)"
  rm -rf "$DRV/snap/hooks.tmp" "$DRV/snap/hooks"
  cp -Rp "$gd/hooks" "$DRV/snap/hooks.tmp"
  mv "$DRV/snap/hooks.tmp" "$DRV/snap/hooks"
}
snapshot_launchagents() { # dir name: copied under a temporary name, renamed only when complete
  local d="$HOMEDIR/Library/LaunchAgents" f
  rm -rf "$DRV/snap/$1.tmp" "$DRV/snap/$1"
  mkdir -p "$DRV/snap/$1.tmp"
  for f in "$d/$PFX."*.plist "$d/com."*".telegram-progress-watchdog.plist"; do
    if [ -f "$f" ]; then cp -p "$f" "$DRV/snap/$1.tmp/"; fi
  done
  mv "$DRV/snap/$1.tmp" "$DRV/snap/$1"
}
# back: the pre-cutover plists are copied back, each through a .partial file and a rename. Nothing is deleted here: a plist
# that is not in the snapshot is listed and kept.
restore_launchagents() {
  local d="$HOMEDIR/Library/LaunchAgents" f base
  [ -d "$DRV/snap/pre-cutover" ] || return 0
  for f in "$DRV/snap/pre-cutover/"*.plist; do
    [ -f "$f" ] || continue
    base="$(basename "$f")"
    cp -p "$f" "$d/$base.partial" && mv "$d/$base.partial" "$d/$base"
  done
  for f in "$d/$PFX."*.plist; do
    [ -f "$f" ] || continue
    base="$(basename "$f")"
    if [ ! -f "$DRV/snap/pre-cutover/$base" ]; then echo "kept, not in the pre-cutover snapshot: $base"; fi
  done
}
# the files the prod-tree-guard installer writes in .git/hooks (its own list, v5 step 11). Restored by name only: from the
# start snapshot when the file was there, removed when it was not. The rest of the hooks folder is never touched.
HOOK_FILES="pre-commit pre-commit.d/00-existing-precommit pre-commit.d/05-prod-tree-guard post-checkout post-checkout.pre-prod-guard.bak"
restore_hooks() {
  local gd="" h
  [ -d "$DRV/snap/hooks" ] || return 0
  gd="$(cd "$LIVE" && cd "$(git rev-parse --git-common-dir)" && pwd)"
  for h in $HOOK_FILES; do
    if [ -f "$DRV/snap/hooks/$h" ]; then
      mkdir -p "$(dirname "$gd/hooks/$h")"
      cp -p "$DRV/snap/hooks/$h" "$gd/hooks/$h.partial" && mv "$gd/hooks/$h.partial" "$gd/hooks/$h"
    else
      rm -f "$gd/hooks/$h"
    fi
  done
}
# the telegram installer copies these four into ~/.claude/hooks (its copy loop). Snapshotted before start, restored by name.
CLAUDE_HOOK_FILES="telegram_progress.py telegram_progress_clear.py telegram_progress_reply_clear.py telegram_progress_watchdog.py"
snapshot_claude_hooks() { # the content before start, and the names that existed
  local f
  rm -rf "$DRV/snap/claude-hooks.tmp" "$DRV/snap/claude-hooks"
  mkdir -p "$DRV/snap/claude-hooks.tmp"
  : > "$DRV/snap/claude-hooks.tmp/present.txt"
  for f in $CLAUDE_HOOK_FILES; do
    if [ -f "$HOMEDIR/.claude/hooks/$f" ] && [ ! -L "$HOMEDIR/.claude/hooks/$f" ]; then
      cp -p "$HOMEDIR/.claude/hooks/$f" "$DRV/snap/claude-hooks.tmp/$f"
      echo "$f" >> "$DRV/snap/claude-hooks.tmp/present.txt"
    fi
  done
  mv "$DRV/snap/claude-hooks.tmp" "$DRV/snap/claude-hooks"
}
restore_claude_hooks() { # by name: a file present before start gets its copy back, one absent before is removed
  # a failed copy or rename is recorded and the others still run; back reports the names and does not close the run
  local f dst="$HOMEDIR/.claude/hooks"
  CLAUDE_HOOK_FAILED=""
  [ -d "$DRV/snap/claude-hooks" ] || return 0
  for f in $CLAUDE_HOOK_FILES; do
    # only a plain file that existed before start is restored; the installer creates none, and a symlink stays as it is
    if ! grep -qx "$f" "$DRV/snap/claude-hooks/present.txt"; then continue; fi
    if [ -L "$dst/$f" ]; then continue; fi
    if ! cp -p "$DRV/snap/claude-hooks/$f" "$dst/$f.partial"; then CLAUDE_HOOK_FAILED="$CLAUDE_HOOK_FAILED $f"; continue; fi
    if ! mv "$dst/$f.partial" "$dst/$f"; then CLAUDE_HOOK_FAILED="$CLAUDE_HOOK_FAILED $f"; rm -f "$dst/$f.partial"; fi
  done
  return 0
}
# store/ and agents/ are NOT restored by back: the trial may write files the cutover
# does not name, and a folder restore would take them with it. The (sha256, path) list is taken before the trial and
# compared after it; the differences are written to trial-diff.txt and printed, never restored.
trial_listing() { # output file
  # a folder that does not exist yet is an empty listing, not an error (pipefail is on)
  ( cd "$LIVE" && { for d in store agents; do if [ -d "$d" ]; then find "$d" -type f; fi; done; } | sort | while IFS= read -r f; do
      printf '%s %s\n' "$(shasum -a 256 "$f" | cut -d' ' -f1)" "$f"
    done ) > "$1"
}
snapshot_trial() { # before the trial server runs
  trial_listing "$DRV/snap/trial-before.txt"
}
trial_diff_after() { # after the trial server stopped
  trial_listing "$DRV/snap/trial-after.txt"
  diff "$DRV/snap/trial-before.txt" "$DRV/snap/trial-after.txt" > "$DRV/trial-diff.txt" || true
  if [ -s "$DRV/trial-diff.txt" ]; then
    echo "NOT restored by back: changed by the trial in store/ or agents/ (listed in $DRV/trial-diff.txt):"
    grep -E '^[<>]' "$DRV/trial-diff.txt" | cut -c1-200
  fi
}

disable_labels() {
  local u
  : > "$DRV/disabled"
  for u in $UNITS; do
    launchctl disable "gui/$UIDN/$PFX.$u" || refuse "launchctl disable failed for $PFX.$u"
    echo "$PFX.$u" >> "$DRV/disabled"
  done
}
enable_labels() {
  local u
  for u in $UNITS; do
    launchctl enable "gui/$UIDN/$PFX.$u" || refuse "launchctl enable failed for $PFX.$u"
  done
}
verify_labels() { # all five loaded and none disabled
  local u
  for u in $UNITS; do
    unit_loaded "$u" || fail_step "$1" "unit $PFX.$u is not loaded"
  done
  for u in $UNITS; do
    if launchctl print-disabled "gui/$UIDN" | grep -F "\"$PFX.$u\" => disabled" >/dev/null; then
      fail_step "$1" "unit $PFX.$u is still disabled"
    fi
  done
}

# ---------- the run folder and the pointer ----------

open_run() {
  if [ -f "$DRV_ROOT/current" ]; then
    local old="$DRV_ROOT/$(cat "$DRV_ROOT/current")"
    if [ ! -f "$old/closed" ]; then refuse "the last driver run is not closed ($(basename "$old")): run back first, there is no resume"; fi
  fi
  DRV="$DRV_ROOT/drv-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$DRV/out" "$DRV/snap"
  printf '%s\n' "$(basename "$DRV")" > "$DRV_ROOT/current"
}
cur_drv() {
  [ -f "$DRV_ROOT/current" ] || refuse "no driver run: nothing to continue"
  DRV="$DRV_ROOT/$(cat "$DRV_ROOT/current")"
  if [ -f "$DRV/run.txt" ]; then RUN="$BKF/$(cat "$DRV/run.txt")"; fi
}
check_run() { # the window scripts read current-run themselves: it must be the run this driver started
  if [ "$(cat "$BKF/current-run" 2>/dev/null || true)" != "$(cat "$DRV/run.txt" 2>/dev/null || true)" ]; then
    fail_step "$1" "run-mismatch: current-run is not the run this driver started"
  fi
}

# ---------- the MEHET record ----------

bindings() { # dump path -> the values a MEHET is bound to
  printf 'driver=%s\n' "$(git -C "$HERE" rev-parse HEAD 2>/dev/null || echo none)"
  printf 'tree=%s\n' "$(git -C "$TREE" rev-parse HEAD 2>/dev/null || echo none)"
  printf 'live=%s\n' "$(git -C "$LIVE" rev-parse HEAD 2>/dev/null || echo none)"
  printf 'env=%s\n' "$(shasum -a 256 "$LIVE/.env" 2>/dev/null | cut -d' ' -f1)"
  printf 'settings=%s\n' "$(shasum -a 256 "$LIVE/.claude/settings.json" 2>/dev/null | cut -d' ' -f1)"
  printf 'dump=%s\n' "$1"
  printf 'dumpsha=%s\n' "$(shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1)"
}
require_mehet() {
  local f="$DRV_ROOT/mehet" now ts cur
  if [ ! -f "$f" ]; then refuse "no MEHET record: run check first"; fi
  now="$(date +%s)"
  ts="$(sed -n 's/^epoch=//p' "$f")"
  if [ $(( now - ts )) -gt 21600 ]; then refuse "MEHET is older than 6 hours: run check again"; fi
  cur="$(bindings "$(sed -n 's/^dump=//p' "$f")" | grep -v '^$')"
  if [ "$cur" != "$(grep -v '^epoch=' "$f")" ]; then refuse "MEHET no longer matches the live state: run check again"; fi
}

# ---------- check ----------

cmd_check() {
  need_tools
  mkdir -p "$DRV_ROOT"
  lock
  keep_awake
  rm -f "$PF"
  rm -f "$DRV_ROOT/mehet"   # a new check replaces the old record, also when it refuses
  DRV="$DRV_ROOT/check-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$DRV/out"
  prompt_superuser
  local why="" dump="" done_marker="" ans="" p
  add() { why="$why$1
"; }

  [ "$(git -C "$TREE" rev-parse HEAD 2>/dev/null || true)" = "$NEW_SHA" ] || add "cutover tree is not at $NEW_SHA"
  [ -z "$(git -C "$TREE" status --porcelain 2>/dev/null || true)" ] || add "cutover tree is not clean"
  [ "$(git -C "$LIVE" branch --show-current 2>/dev/null || true)" = develop ] || add "live tree is not on develop"
  [ -z "$(git -C "$LIVE" log --oneline "$NEW_SHA..HEAD" 2>/dev/null || true)" ] || add "live develop has commits after $NEW_SHA"
  # untracked files do not count (the live tree may have a log file that is not part of the cutover)
  if git -C "$LIVE" status --porcelain --untracked-files=no 2>/dev/null | grep -v '^ M \.claude/settings\.json$' | grep -q .; then
    add "live tree has changes other than .claude/settings.json"
  fi
  if crontab -l 2>/dev/null | grep -v '^#' | grep -q 'watchdog\.sh'; then add "an active watchdog.sh crontab line is present"; fi
  [ -f "$HOMEDIR/.pgpass-fleet-backup" ] || add "missing passfile ~/.pgpass-fleet-backup"
  [ -f "$HOMEDIR/.pgpass-fleet-drill" ] || add "missing passfile ~/.pgpass-fleet-drill"

  # preflight before the stop: state OLD, and only the running dashboard's session as a blocker
  observe_state marveen check
  [ "$OBS_STATE" = OLD ] || add "preflight state is '${OBS_STATE:-missing}', not OLD"
  if printf '%s\n' "$OBS_BLOCKERS" | grep -v 'other client session' | grep -q .; then
    add "preflight BLOCKER other than the running dashboard: $OBS_BLOCKERS"
  fi
  # only pg_hba and a leftover drill database block here; the other NOTE kinds are for the owner to read
  local keep_notes=""
  keep_notes="$(printf '%s\n' "$OBS_NOTES" | grep -E 'pg_hba|leftover drill database' || true)"
  if [ -n "$keep_notes" ]; then add "preflight NOTE (pg_hba or leftover drill database): $keep_notes"; fi

  # the owner's shell (the environment this driver runs in): a MARVEEN_ variable here would reach the dashboard after
  # the cutover. Names only are printed, never the values.
  local oenv=""
  oenv="$(env | cut -d= -f1 | grep '^MARVEEN_' | tr '\n' ' ' || true)"
  if [ -n "$oenv" ]; then add "MARVEEN_ variables in the owner's shell (names only): $oenv"; fi

  # scheduled tasks in the database: an enabled row that names an old identifier would run after the rename with a
  # name that no longer exists. The query failing is a NO-GO too, not an empty list.
  local sched="" srs=0 schq
  schq="select id from schedules where enabled = 1 and (coalesce(command, '') || ' ' || coalesce(pre_check, '') || ' ' || coalesce(prompt, '')) ~ 'marveen_|pgpass-marveen|MARVEEN_|(-d |dbname=)marveen([^_a-z]|\$)' order by id"
  sched="$(PGPASSFILE="$PF" psql -X -A -t -w -v ON_ERROR_STOP=1 -h "$DBHOST" -p "$PORT" -U "$SU" -d marveen -c "$schq" 2> "$DRV/out/schedules.err")" || srs=$?
  if [ "$srs" != 0 ]; then add "cannot read the schedules table (see $DRV/out/schedules.err)"; fi
  if [ -n "$sched" ]; then add "enabled scheduled task(s) name an old identifier (id): $(printf '%s' "$sched" | tr '\n' ' ')"; fi

  # leftovers: every finding must be in a file the window scripts handle (an env file or a launchd plist)
  local lo="$DRV/out/leftover.txt" lrc=0
  env PGPASSFILE="$HOMEDIR/.pgpass-marveen-backup" bash "$W/env-leftover-check.sh" --root "$LIVE" --host "$DBHOST" --port "$PORT" --database marveen --user marveen_backup > "$lo" 2>&1 || lrc=$?
  scrub "$lo"
  if [ "$lrc" != 0 ] && [ "$lrc" != 1 ]; then add "env-leftover-check failed (exit $lrc)"; fi
  if [ "$lrc" = 1 ]; then
    # exit 1 is accepted only with exactly one summary line "NO-GO: N old key(s) found", N equal to the
    # FOUND lines that are all in files the window scripts handle. Every other line refuses: ERROR, any other
    # NO-GO, and an unhandled FOUND.
    handled=0; unhandled=0; summary=0; summary_n=""
    while IFS= read -r line; do
      case "$line" in
        "FOUND "*" in "*)
          src="${line##* in }"
          case "$src" in
            "$LIVE/.env"|"$LIVE/agents/"*"/.env"|*/LaunchAgents/"$PFX".*.plist) handled=$((handled + 1)) ;;
            *) unhandled=$((unhandled + 1)); add "leftover the window scripts do not handle: $line" ;;
          esac ;;
        "NO-GO: "*" old key(s) found")
          summary=$((summary + 1)); summary_n="${line#NO-GO: }"; summary_n="${summary_n%% old key*}" ;;
        *) add "leftover check: $line" ;;
      esac
    done < "$lo"
    if [ "$summary" != 1 ] || [ "$unhandled" != 0 ] || [ "$summary_n" != "$handled" ]; then
      add "leftover check does not match its FOUND lines (summary $summary, count ${summary_n:-none}, handled $handled, unhandled $unhandled)"
    fi
  fi

  # the telegram watchdog: its own plist must exist (the start snapshot covers it); no other-named watchdog plist may exist
  if [ ! -f "$HOMEDIR/Library/LaunchAgents/$PFX.telegram-progress-watchdog.plist" ]; then add "own telegram watchdog plist missing: $PFX.telegram-progress-watchdog.plist"; fi
  for wp in "$HOMEDIR/Library/LaunchAgents/"com.*".telegram-progress-watchdog.plist"; do
    [ -f "$wp" ] || continue
    if [ "$(basename "$wp")" != "$PFX.telegram-progress-watchdog.plist" ]; then add "another telegram watchdog plist: $(basename "$wp")"; fi
  done

  # the dump: newest, newer than the newest finished run, younger than 26 hours
  dump="$(ls -t "$LIVE"/backups/marveen-*.dump 2>/dev/null | head -1 || true)"
  if [ -z "$dump" ]; then add "no marveen-*.dump in the backups folder"; else
    done_marker="$(ls -t "$BKF"/run-*/DONE 2>/dev/null | head -1 || true)"
    if [ -n "$done_marker" ] && [ ! "$dump" -nt "$done_marker" ]; then add "the newest dump is not newer than the last finished run"; fi
    if [ -z "$(find "$dump" -mmin -1560 2>/dev/null)" ]; then add "the newest dump is older than 26 hours"; fi
  fi
  echo "dump: ${dump:-none}"

  if [ -n "$why" ]; then
    printf 'NEM MEHET:\n%s' "$why" | tee "$DRV/verdict.txt"
    exit 1
  fi

  printf 'Rehearsal copies live data to a throwaway cluster. Type igen to go on: ' >&2
  IFS= read -r ans || ans=""
  if [ "$ans" != igen ]; then
    echo "NEM MEHET: the owner did not agree to the rehearsal" | tee "$DRV/verdict.txt"
    exit 1
  fi
  if ! ( cd "$TREE" && run rehearsal bash "$W/rehearsal.sh" --old-ref "$(git -C "$LIVE" rev-parse HEAD)" --new-ref "$NEW_SHA" --from-dump "$dump" ); then
    echo "NEM MEHET: the rehearsal failed, see $DRV/out/rehearsal.txt" | tee "$DRV/verdict.txt"
    exit 1
  fi
  {
    bindings "$dump"
    printf 'epoch=%s\n' "$(date +%s)"
  } > "$DRV_ROOT/mehet.new"
  mv "$DRV_ROOT/mehet.new" "$DRV_ROOT/mehet"
  echo "MEHET: $(basename "$DRV"), valid for 6 hours on the bound values" | tee "$DRV/verdict.txt"
}

# ---------- cutover: steps 0-9 ----------

s0() {
  begin s0 "preflight before the stop"
  observe_state marveen pre
  [ "$OBS_STATE" = OLD ] || fail_step s0 "state is '${OBS_STATE:-missing}', not OLD"
  [ -n "$OBS_SYSID" ] || fail_step s0 "no system-id in the preflight"
  if printf '%s\n' "$OBS_BLOCKERS" | grep -v 'other client session' | grep -q .; then
    fail_step s0 "a BLOCKER other than the running dashboard: $OBS_BLOCKERS"
  fi
  # the logins the steps after the stop need, checked now, before anything is stopped
  login_check marveen_owner "$PF" marveen s0
  login_check marveen_app "$PF" marveen s0
  printf '%s\n' "$OBS_SYSID" > "$DRV/sysid"
  pass s0
}
s1() {
  begin s1 "record the run"
  run s1 env PGPASSFILE="$PF" bash "$W/window-backup.sh" record --live "$LIVE" --home "$HOMEDIR" --backup "$BKF" --host "$DBHOST" --port "$PORT" --superuser "$SU" --apply \
    || fail_step s1 "record refused or failed"
  expect s1 '^OK window-backup\.sh window-backup record'
  cp "$BKF/current-run" "$DRV/run.txt"
  cur_drv
  pass s1
}
s2() {
  begin s2 "stop the services"
  check_run s2
  run s2 env WIN_LABEL_PREFIX="$PFX" PGPASSFILE="$PF" bash "$W/window-units.sh" stop --home "$HOMEDIR" --host "$DBHOST" --port "$PORT" --superuser "$SU" --apply \
    || fail_step s2 "units stop refused or failed"
  expect s2 '^OK window-units\.sh window-units stop'
  disable_labels
  pass s2
  echo "Note: after a reboot the services stay down on purpose. Next: start (when GO), or back."
}
s3() {
  begin s3 "backup"
  check_run s3
  run s3 env PGPASSFILE="$PF" bash "$W/window-backup.sh" backup --live "$LIVE" --home "$HOMEDIR" --backup "$BKF" --host "$DBHOST" --port "$PORT" --superuser "$SU" --apply \
    || fail_step s3 "backup refused or failed"
  expect s3 '^OK window-backup\.sh window-backup backup'
  pass s3
}
s4() {
  begin s4 "new code and build"
  run s4 env MARVEEN_PROD_CHECKOUT_OK=1 FLEET_PROD_CHECKOUT_OK=1 git -C "$LIVE" checkout --detach "$NEW_SHA" \
    || fail_step s4 "checkout refused"
  [ "$(git -C "$LIVE" rev-parse HEAD)" = "$NEW_SHA" ] || fail_step s4 "HEAD is not $NEW_SHA"
  echo "HEAD-OK"
  ( cd "$LIVE" && run s4-build npm run build ) || fail_step s4 "build failed"
  pass s4
}
s5() {
  begin s5 "convert (rename map)"
  local sysid
  sysid="$(cat "$DRV/sysid")"
  run s5-dry env PGPASSFILE="$PF" bash "$W/cutover.sh" convert --host "$DBHOST" --port "$PORT" --database marveen --superuser "$SU" --system-id "$sysid" \
    || fail_step s5 "convert dry run failed"
  run s5 env PGPASSFILE="$PF" bash "$W/cutover.sh" convert --host "$DBHOST" --port "$PORT" --database marveen --superuser "$SU" --system-id "$sysid" --apply --state-dir "$RUN/state" \
    || fail_step s5 "convert failed"
  expect s5 '^convert: COMMITTED$'
  local csv
  csv="$(sed -n 's/^CSV: //p' "$DRV/out/s5.txt" | tail -1)"
  [ -n "$csv" ] && [ -s "$csv" ] || fail_step s5 "convert named no CSV"
  cp "$csv" "$RUN/revert.csv"
  cmp -s "$csv" "$RUN/revert.csv" || fail_step s5 "CSV copy differs"
  [ "$(wc -l < "$RUN/revert.csv" | tr -d ' ')" = 15 ] || fail_step s5 "CSV does not hold 15 lines"
  pass s5
}
s6() {
  begin s6 "renames, env, plists, logins"
  check_run s6
  snapshot_launchagents pre-cutover
  if db_has marveen && ! db_has fleet; then su_sql 'ALTER DATABASE marveen RENAME TO fleet' >/dev/null || fail_step s6 "rename marveen failed"; fi
  if db_has marveen_drill_tpl && ! db_has fleet_drill_tpl; then su_sql 'ALTER DATABASE marveen_drill_tpl RENAME TO fleet_drill_tpl' >/dev/null || fail_step s6 "rename drill template failed"; fi
  db_has fleet || fail_step s6 "database fleet is missing after the rename"
  run s6-env bash "$W/window-files.sh" env --live "$LIVE" --home "$HOMEDIR" --backup "$BKF" --apply || fail_step s6 "env step failed"
  expect s6-env '^OK window-files\.sh window-files env'
  run s6-plists bash "$W/window-files.sh" plists --home "$HOMEDIR" --backup "$BKF" --apply || fail_step s6 "plists step failed"
  expect s6-plists '^OK window-files\.sh window-files plists'
  login_check fleet_owner "$PF" fleet s6
  login_check fleet_app "$PF" fleet s6
  login_check fleet_backup "$HOMEDIR/.pgpass-fleet-backup" fleet s6
  login_check fleet_drill "$HOMEDIR/.pgpass-fleet-drill" postgres s6
  pass s6
}
login_check() { # role passfile database step: a login that fails is a failure of that step, before anything is changed
  local got=""
  got="$(env PGPASSFILE="$2" psql -X -A -t -w -h "$DBHOST" -p "$PORT" -U "$1" -d "$3" -c 'select current_user' 2>/dev/null || true)"
  [ "$got" = "$1" ] || fail_step "$4" "login as $1 failed"
}
s7() {
  begin s7 "proof"
  check_run s7
  ( cd "$TREE" && run s7-seq env PGPASSFILE="$PF" psql -X -A -t -v ON_ERROR_STOP=1 -h "$DBHOST" -p "$PORT" -U "$SU" -d fleet -f "$W/sequences.sql" ) \
    || fail_step s7 "sequences failed"
  cp "$DRV/out/s7-seq.txt" "$RUN/sequences-after.txt"
  cmp -s "$RUN/sequences-before.txt" "$RUN/sequences-after.txt" || fail_step s7 "sequence positions changed"
  run s7-create env PGPASSFILE="$PF" psql -X -v ON_ERROR_STOP=1 -h "$DBHOST" -p "$PORT" -U "$SU" -d postgres -f "$W/reference-create.sql" \
    || fail_step s7 "reference database create failed"
  expect s7-create 'CREATE DATABASE'
  ( cd "$TREE" && run s7-base env PGPASSFILE="$PF" CUTOVER_REFERENCE_URL="postgres://fleet_owner@$DBHOST:$PORT/fleet_ref" npx tsx scripts/cutover/reference-baseline.ts src/migrations-pg ) \
    || fail_step s7 "reference baseline failed"
  expect s7-base 'reference-baseline: .* migration'
  run s7-ns env PGPASSFILE="$PF" psql -X -A -t -v ON_ERROR_STOP=1 -h "$DBHOST" -p "$PORT" -U "$SU" -d fleet_ref -c "select to_regnamespace('app')" \
    || fail_step s7 "schema check failed"
  expect s7-ns '^app$'
  run s7-grants env PGPASSFILE="$PF" psql -X -v ON_ERROR_STOP=1 -h "$DBHOST" -p "$PORT" -U "$SU" -d fleet_ref -f "$W/reference-grants.sql" \
    || fail_step s7 "grants failed"
  local rc=0
  ( cd "$TREE" && run s7-cmp env PGPASSFILE="$PF" CATALOG_COMPARE_A_URL="postgres://$SU@$DBHOST:$PORT/fleet" CATALOG_COMPARE_B_URL="postgres://$SU@$DBHOST:$PORT/fleet_ref" CATALOG_COMPARE_RENAMES=scripts/__tests__/pg-catalog-compare.empty-map.json npx tsx scripts/pg-catalog-compare.ts --catalog-only --ignore-sequence-positions ) || rc=$?
  [ "$rc" = 3 ] || fail_step s7 "catalog compare exit $rc, expected 3"
  expect s7-cmp 'RESULT: CATALOG OK, ROWS NOT COMPARED, SEQUENCE POSITIONS NOT COMPARED'
  su_sql 'DROP DATABASE fleet_ref' >/dev/null || fail_step s7 "drop of fleet_ref failed"
  pass s7
}
s8() {
  begin s8 "leftovers after the rename"
  run s8 env PGPASSFILE="$HOMEDIR/.pgpass-fleet-backup" bash "$W/env-leftover-check.sh" --root "$LIVE" --host "$DBHOST" --port "$PORT" \
    || fail_step s8 "leftover check found an old key or failed"
  expect s8 '^GO: no old key found'
  pass s8
}
s9() {
  begin s9 "trial start"
  [ -f "$LIVE/dist/index.js" ] && [ -f "$LIVE/.env" ] || fail_step s9 "LIVE-OK: dist/index.js or .env is missing"
  port_free || fail_step s9 "port $APP_PORT is busy"
  snapshot_trial
  ( cd "$LIVE" && WEB_ONLY=true exec node dist/index.js ) > "$DRV/out/s9-server.txt" 2>&1 &
  echo $! > "$DRV/trial.pid"
  local i=0 up=0
  while [ "$i" -lt 60 ]; do
    if ! kill -0 "$(cat "$DRV/trial.pid")" 2>/dev/null; then break; fi
    if [ -n "$(port_listener)" ]; then up=1; break; fi
    sleep 1; i=$((i + 1))
  done
  if [ "$up" != 1 ]; then stop_trial; fail_step s9 "the trial server did not come up on $APP_PORT"; fi
  echo "Open the dashboard on port $APP_PORT and check: login; one card and one comment; one vault secret opens; the main agent is jarvis."
  printf 'Type rendben when all four are fine: ' >&2
  local ans=""
  IFS= read -r ans || ans=""
  stop_trial
  trial_diff_after
  if [ "$ans" != rendben ]; then fail_step s9 "the owner did not confirm (typed: not rendben)"; fi
  port_free || fail_step s9 "port $APP_PORT is still busy after the stop"
  pass s9
  echo "GO: the steps 0-9 passed. Next: the owner looks at the dashboard, then start."
}

cmd_cutover() {
  need_tools
  lock
  keep_awake
  rm -f "$PF"
  require_mehet
  prompt_passwords
  # one typed confirmation before the stop (brief); refused before a run is opened, so nothing is left open
  printf 'Type cutover to stop the services and start step 0-9: ' >&2
  local ans=""
  IFS= read -r ans || ans=""
  [ "$ans" = cutover ] || refuse "no confirmation before the stop (typed: not cutover)"
  open_run
  rm -f "$DRV_ROOT/mehet"   # the MEHET is used up by the run that it opened
  s0; s1; s2; s3; s4; s5; s6; s7; s8; s9
}

# ---------- start: step 11 ----------

cmd_start() {
  need_tools
  lock
  keep_awake
  rm -f "$PF"
  cur_drv
  [ ! -f "$DRV/closed" ] || refuse "this run is closed: nothing to start"
  local s
  for s in s0 s1 s2 s3 s4 s5 s6 s7 s8 s9; do
    [ "$(state_of "$s")" = passed ] || refuse "step $s is not passed: run back"
  done
  printf "Type 'dashboard ok' once the dashboard has been checked: " >&2
  local ans=""
  IFS= read -r ans || ans=""
  [ "$ans" = "dashboard ok" ] || refuse "no dashboard confirmation"
  # a rerun of start keeps the snapshots of the first attempt: they are the state before any install
  if [ ! -d "$DRV/snap/hooks" ]; then snapshot_hooks; fi
  if [ ! -d "$DRV/snap/start" ]; then snapshot_launchagents start; fi
  if [ ! -d "$DRV/snap/claude-hooks" ]; then snapshot_claude_hooks; fi
  enable_labels
  touch "$DRV/started"
  begin st11 "start the services"
  run st11 env WIN_LABEL_PREFIX="$PFX" bash "$W/window-units.sh" start --home "$HOMEDIR" --live "$LIVE" --apply \
    || fail_step st11 "units start failed"
  expect st11 '^OK window-units\.sh window-units start'
  run st11-hook bash "$LIVE/scripts/install-telegram-progress-hook.sh" || fail_step st11 "telegram hook installer failed"
  run st11-guard bash "$LIVE/scripts/install-prod-tree-guard-hook.sh" || fail_step st11 "tree guard installer failed"
  # doctor.sh is shown, not a gate in v5 (the five labels are)
  local drc=0
  run st11-doctor bash "$LIVE/scripts/doctor.sh" || drc=$?
  echo "doctor.sh exit $drc (shown, not a gate)"
  verify_labels st11
  touch "$DRV/started"
  jrn st11 passed
  echo "OK step=st11"
  echo "Note: after a reboot the services stay down on purpose until the next start or back."
  touch "$DRV/closed"
}

# ---------- back: the way back, from the observed state ----------

cmd_back() {
  need_tools
  lock
  keep_awake
  echo "NOTE: rows the trial wrote to the database are kept by back, by decision: they are not restored"
  rm -f "$PF"
  cur_drv
  if [ -f "$DRV/backed" ]; then echo "this run is already backed out: nothing to undo"; exit 0; fi
  prompt_superuser
  if [ -f "$DRV/started" ]; then
    if git -C "$LIVE" merge-base --is-ancestor "$NEW_SHA" develop 2>/dev/null; then
      fail_step back-after-start "$NEW_SHA is in develop: the way back after start is the manual R-A"
    fi
    printf 'Type back after start to go on: ' >&2
    local ans=""
    IFS= read -r ans || ans=""
    [ "$ans" = "back after start" ] || fail_step back-after-start "no confirmation"
  fi
  if [ ! -f "$DRV/run.txt" ]; then
    echo "no window run was started: nothing was changed"
    touch "$DRV/backed" "$DRV/closed"; exit 0
  fi
  # a completed run without its env.old cannot restore the env files: stop here, before anything is restored
  if [ -f "$RUN/DONE" ] && [ ! -f "$RUN/env.old" ]; then refuse "DONE is there but env.old is missing: the env files cannot be restored; nothing was changed"; fi
  # order: the trial by its verified PID, then the units (after a start, launchd holds the app port),
  # and only then the port check
  stop_trial
  # a run interrupted at step 9 has the trial's before-listing but no diff: make it now, so the owner can see what the trial changed
  if [ -f "$DRV/snap/trial-before.txt" ] && [ ! -f "$DRV/trial-diff.txt" ]; then trial_diff_after; fi
  # the state is read first, under the name the database has now. UNKNOWN changes nothing, back included.
  local obs_db=marveen
  if db_has fleet && ! db_has marveen; then obs_db=fleet; fi
  observe_state "$obs_db" back
  case "$OBS_STATE" in
    OLD|CONVERTED) ;;
    "") fail_step back "the database state could not be read (out/observe-back.txt): no database or file was restored. Run back again; if it stops here again, send that file" ;;
    *) fail_step back "state '$OBS_STATE' is neither OLD nor CONVERTED: nothing changed, R-B by hand (v5)" ;;
  esac
  if any_unit_loaded; then
    run bk-stop env WIN_LABEL_PREFIX="$PFX" PGPASSFILE="$PF" bash "$W/window-units.sh" stop --home "$HOMEDIR" --host "$DBHOST" --port "$PORT" --superuser "$SU" --apply \
      || fail_step back "units stop failed"
  fi
  trial_listener_check
  if db_has fleet_ref; then su_sql 'DROP DATABASE IF EXISTS fleet_ref' >/dev/null || fail_step back "drop of fleet_ref failed"; fi

  # the names decide what is still to undo: the database under whichever name it has now
  if db_has fleet && ! db_has marveen; then su_sql 'ALTER DATABASE fleet RENAME TO marveen' >/dev/null || fail_step back "rename back failed"; fi
  if db_has fleet_drill_tpl && ! db_has marveen_drill_tpl; then su_sql 'ALTER DATABASE fleet_drill_tpl RENAME TO marveen_drill_tpl' >/dev/null || fail_step back "rename drill template back failed"; fi
  rm -f "$PF.new"

  case "$OBS_STATE" in
    OLD) echo "state OLD: no conversion to revert" ;;
    CONVERTED)
      local csv="$RUN/revert.csv" n
      if [ ! -s "$csv" ]; then
        n="$(ls "$RUN"/state/convert-*/schema_version.csv 2>/dev/null | wc -l | tr -d ' ')"
        [ "$n" = 1 ] || fail_step back "no revert CSV ($n candidates): the way back stops here, R-B by hand"
        csv="$(ls "$RUN"/state/convert-*/schema_version.csv)"
      fi
      [ "$(wc -l < "$csv" | tr -d ' ')" = 15 ] || fail_step back "revert CSV does not hold 15 lines"
      [ -f "$DRV/sysid" ] || fail_step back "no system-id in the journal"
      run bk-rev-dry env PGPASSFILE="$PF" bash "$W/cutover.sh" revert --host "$DBHOST" --port "$PORT" --database marveen --superuser "$SU" --system-id "$(cat "$DRV/sysid")" --csv "$csv" \
        || fail_step back "revert dry run failed"
      run bk-rev env PGPASSFILE="$PF" bash "$W/cutover.sh" revert --host "$DBHOST" --port "$PORT" --database marveen --superuser "$SU" --system-id "$(cat "$DRV/sysid")" --csv "$csv" --apply \
        || fail_step back "revert failed"
      ;;
    *) fail_step back "state '${OBS_STATE:-missing}' is neither OLD nor CONVERTED: services stay down, R-B by hand (v5)" ;;
  esac

  restore_launchagents
  if [ -s "$DRV/trial-diff.txt" ]; then
    echo "NOT restored: the trial's changes in store/ and agents/ stay (see $DRV/trial-diff.txt)"
  fi
  restore_hooks
  restore_claude_hooks
  if [ -f "$RUN/DONE" ] && [ -f "$RUN/env.old" ]; then
    check_run back
    run bk-files bash "$W/window-files.sh" restore --live "$LIVE" --home "$HOMEDIR" --backup "$BKF" --apply || fail_step back "restore of the files failed"
    expect bk-files '^OK window-files\.sh window-files restore'
  fi

  local head_before
  head_before="$(git -C "$LIVE" rev-parse HEAD)"
  run bk-develop env MARVEEN_PROD_CHECKOUT_OK=1 FLEET_PROD_CHECKOUT_OK=1 git -C "$LIVE" checkout develop \
    || fail_step back "checkout of develop failed"
  if [ "$(git -C "$LIVE" rev-parse HEAD)" != "$(cat "$RUN/old-sha.txt")" ]; then
    run bk-code env MARVEEN_PROD_CHECKOUT_OK=1 FLEET_PROD_CHECKOUT_OK=1 git -C "$LIVE" checkout --detach "$(cat "$RUN/old-sha.txt")" \
      || fail_step back "detach to the old SHA failed"
  fi
  # rebuild when the code moved, or when step 4 ever ran and no build of the old code finished (a kill during the build)
  if [ "$(git -C "$LIVE" rev-parse HEAD)" != "$head_before" ] || { [ -n "$(state_of s4)" ] && [ ! -f "$DRV/bk-built" ]; }; then
    ( cd "$LIVE" && run bk-build npm run build ) || fail_step back "build of the old code failed"
    touch "$DRV/bk-built"
  fi

  enable_labels
  run bk-start env WIN_LABEL_PREFIX="$PFX" bash "$W/window-units.sh" start --home "$HOMEDIR" --live "$LIVE" --apply \
    || fail_step back "units start failed"
  expect bk-start '^OK window-units\.sh window-units start'
  verify_labels back
  if [ -n "${CLAUDE_HOOK_FAILED:-}" ]; then
    SAID=1
    echo "NOT FULLY RESTORED:these ~/.claude/hooks files were not put back:$CLAUDE_HOOK_FAILED. The other restores ran. The run stays open: fix the cause, then run back again." >&2
    exit 1
  fi
  touch "$DRV/backed" "$DRV/closed"
  echo "OK back: the run is closed"
}

# brief: refuses inside tmux (the owner runs it in a plain Terminal)
case "${1:-}" in
  check|cutover|start|back) [ -z "${TMUX:-}" ] || refuse "run it in a plain Terminal, not inside tmux" ;;
esac
case "${1:-}" in
  check) cmd_check ;;
  cutover) cmd_cutover ;;
  start) cmd_start ;;
  back) cmd_back ;;
  *) echo "usage: window-driver.sh check|cutover|start|back" >&2; exit 2 ;;
esac
