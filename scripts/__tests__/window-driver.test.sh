#!/bin/bash
# Window driver tests: the driver against fixtures. Two git repos (a cutover tree and a live tree), fake window scripts
# and stubs on PATH for psql, launchctl, lsof, crontab, npm, npx, node and tmux. Nothing here touches the real launchd,
# crontab, tmux, port 3420 or a database; the fixtures use made-up secrets and the label prefix com.fixture.
# Exit 0 when every cell passes; the failing cell names are printed.
set -u

DIR="$(cd "$(dirname "$0")/.." && pwd)"
DRIVER="$DIR/cutover/window-driver.sh"
ROOT="$(mktemp -d)"
echo "fixtures: $ROOT"
trap '[ -n "${WD_KEEP:-}" ] || { chmod -R u+w "$ROOT" 2>/dev/null; rm -rf "$ROOT"; }' EXIT

TREE="$ROOT/tree"; LIVE="$ROOT/live"; HT="$ROOT/home"; BK="$ROOT/bk"; ST="$ROOT/st"; STUBS="$ROOT/stubs"
PASS=0; FAIL=0
GIT="git -c user.email=test@example.invalid -c user.name=test"

# ---------- fakes: one dispatcher, chosen by the name it was called by (symlinks) ----------

mkdir -p "$ST" "$STUBS" "$LIVE/dist" "$LIVE/scripts" "$LIVE/backups" "$LIVE/.claude" "$HT/Library/LaunchAgents"
cat > "$ST/dispatch" <<'EOF'
#!/bin/bash
# fake for every stub and window script; the name it was called by chooses the behaviour
ME="$(basename "$0")"
say() { echo "$*" >> "$ST/calls.log"; }
fails_at() { [ "$(cat "$ST/fail" 2>/dev/null)" = "$1" ]; }
arg_after() { # flag args...: value after the flag
  local want="$1"; shift
  while [ $# -gt 0 ]; do if [ "$1" = "$want" ]; then echo "$2"; return; fi; shift; done
}
has_arg() { local w="$1"; shift; for a in "$@"; do [ "$a" = "$w" ] && return 0; done; return 1; }

case "$ME" in
  cutover.sh)
    sub="$1"; shift
    case "$sub" in
      preflight)
        say "cutover preflight $*"
        echo "system-id: 4242"
        echo "state: $(cat "$ST/state")"
        [ -f "$ST/blocker" ] && echo "BLOCKER: the new name is already taken: role fleet_app"
        [ -f "$ST/note" ] && echo "NOTE: pg_hba line 12 names marveen_app"
        [ -f "$ST/note2" ] && echo "NOTE: a function body mentions the old name: public.f"
        exit 0 ;;
      convert)
        say "cutover convert $*"
        if has_arg --apply "$@"; then
          if fails_at convert; then echo "fake convert failure" >&2; exit 1; fi
          sd="$(arg_after --state-dir "$@")"
          mkdir -p "$sd/convert-20270102T100000Z-x"
          csv="$sd/convert-20270102T100000Z-x/schema_version.csv"
          for i in $(seq 1 15); do echo "$i|1"; done > "$csv"
          echo "convert: COMMITTED"; echo "CSV: $csv"
          echo CONVERTED > "$ST/state"
        else
          echo "convert: DRY RUN passed, rolled back, nothing changed"
        fi
        exit 0 ;;
      revert)
        say "cutover revert $*"
        if has_arg --apply "$@"; then echo OLD > "$ST/state"; echo "revert: COMMITTED"; else echo "revert: DRY RUN passed, rolled back, nothing changed"; fi
        exit 0 ;;
    esac ;;
  window-backup.sh)
    sub="$1"; shift
    say "window-backup $sub $*"
    live="$(arg_after --live "$@")"; bkf="$(arg_after --backup "$@")"
    if [ "$sub" = record ]; then
      run="run-20270102-100000"
      mkdir -p "$bkf/$run"
      echo "$run" > "$bkf/current-run"
      git -C "$live" rev-parse HEAD > "$bkf/$run/old-sha.txt"
      cp "$live/.env" "$bkf/$run/env.old"; echo '{}' > "$bkf/$run/settings.json"
      echo "OK window-backup.sh window-backup record"; exit 0
    fi
    run="$(cat "$bkf/current-run")"
    if fails_at dump; then echo "fake dump failure" >&2; exit 1; fi
    echo "seq 1" > "$bkf/$run/sequences-before.txt"
    : > "$bkf/$run/DONE"
    echo "OK window-backup.sh window-backup backup"; exit 0 ;;
  window-units.sh)
    sub="$1"; shift
    say "window-units $sub $*"
    if [ "$sub" = stop ]; then
      if [ -f "$ST/killdriver" ]; then
        kill -9 "$(cat "$WINDRV_BK/window/driver/lock/pid")"; sleep 2; exit 1
      fi
      if [ -f "$ST/dash-listener" ]; then kill "$(cat "$ST/dash-listener")" 2>/dev/null || true; rm -f "$ST/dash-listener"; fi
      : > "$ST/loaded"
      echo "OK window-units.sh window-units stop"; exit 0
    fi
    printf '%s\n' com.fixture.dashboard com.fixture.channels com.fixture.channel-watchdog \
      com.fixture.channel-keepalive-probe com.fixture.telegram-progress-watchdog > "$ST/loaded"
    # launchd holds the app port after a start : a long-lived process owns the listener
    sleep 600 >/dev/null 2>&1 & echo $! > "$ST/dash-listener"
    echo "OK window-units.sh window-units start"; exit 0 ;;
  window-files.sh)
    sub="$1"; shift
    say "window-files $sub $*"
    if fails_at "files-$sub"; then echo "fake files failure" >&2; exit 1; fi
    case "$sub" in
      env) echo "FLEET_CHANGED=1" > "$WINDRV_LIVE/.env" ;;
      restore) bkf="$(arg_after --backup "$@")"; live="$(arg_after --live "$@")"; run="$(cat "$bkf/current-run")"; cp "$bkf/$run/env.old" "$live/.env" ;;
    esac
    echo "OK window-files.sh window-files $sub"; exit 0 ;;
  rehearsal.sh)
    say "rehearsal $*"; echo "rehearsal: 1 cells passed"; exit 0 ;;
  env-leftover-check.sh)
    say "env-leftover-check $*"
    if [ -f "$ST/leftover" ]; then cat "$ST/leftover"; exit "$(cat "$ST/leftover-rc" 2>/dev/null || echo 1)"; fi
    echo "GO: no old key found"; exit 0 ;;
  node)
    say "node $* PGPASSFILE=${PGPASSFILE:-unset}"
    mkdir -p "$WINDRV_LIVE/store" && echo written-by-trial > "$WINDRV_LIVE/store/trial-written.txt"
    echo $$ > "$ST/listener"
    if [ -f "$ST/killnode" ]; then kill -9 "$(cat "$WINDRV_BK/window/driver/lock/pid")" 2>/dev/null; fi
    sleep 300 & SLP=$!
    trap 'kill $SLP 2>/dev/null; rm -f "$ST/listener"; exit 0' TERM
    wait $SLP
    exit 0 ;;
  npm)
    say "npm $* PGPASSFILE=${PGPASSFILE:-unset}"; exit 0 ;;
  npx)
    say "npx $* PGPASSFILE=${PGPASSFILE:-unset}"
    case "$*" in
      *pg-catalog-compare*) echo "RESULT: CATALOG OK, ROWS NOT COMPARED, SEQUENCE POSITIONS NOT COMPARED"; exit 3 ;;
      *) echo "reference-baseline: 1 migration(s) applied to fleet_ref"; exit 0 ;;
    esac ;;
  tmux|crontab|caffeinate)
    exit 0 ;;
  lsof)
    for f in "$ST/listener" "$ST/dash-listener"; do
      if [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null; then cat "$f"; fi
    done
    exit 0 ;;
  launchctl)
    case "$1" in
      print) label="${2##*/}"; grep -qx "$label" "$ST/loaded" 2>/dev/null; exit $? ;;
      disable) label="${2##*/}"; say "launchctl disable $label"; echo "$label" >> "$ST/disabled" ;;
      enable) label="${2##*/}"; say "launchctl enable $label"
        if [ -f "$ST/disabled" ]; then grep -vx "$label" "$ST/disabled" > "$ST/d2"; mv "$ST/d2" "$ST/disabled"; fi ;;
      print-disabled) [ -f "$ST/disabled" ] && while read -r l; do echo "\"$l\" => disabled"; done < "$ST/disabled" ;;
    esac
    exit 0 ;;
  psql)
    U=""; D=""; SQL=""; F=""
    while [ $# -gt 0 ]; do
      case "$1" in
        -U) U="$2"; shift ;;
        -d) D="$2"; shift ;;
        -v|-h|-p) shift ;;
        -c) SQL="$2"; shift ;;
        -f) F="$2"; shift ;;
        -*c) SQL="$2"; shift ;;
      esac
      shift
    done
    say "psql user=$U db=$D sql=${SQL:-file:$F} PGPASSFILE=${PGPASSFILE:-unset}"
    if [ "$U" = sa ] && [ -s "$ST/bad-su" ]; then # one line per login that fails
      sed 1d "$ST/bad-su" > "$ST/bad-su.new"; mv "$ST/bad-su.new" "$ST/bad-su"
      echo "fake superuser login failure" >&2; exit 2
    fi
    [ -f "$ST/badlogin" ] && [ "$U" = marveen_app ] && { echo "fake login failure" >&2; exit 2; }
    [ -n "${PGPASSFILE:-}" ] && [ -f "$PGPASSFILE" ] && cat "$PGPASSFILE" >> "$ST/calls.log"
    case "$SQL" in
      *"from schedules"*)
        [ -f "$ST/sched-fail" ] && { echo "fake schedules error" >&2; exit 1; }
        [ -f "$ST/sched-hit" ] && cat "$ST/sched-hit"; exit 0 ;;
      *string_agg*) sort "$ST/dbs" | paste -sd, - ;;
      *"RENAME TO"*)
        old="$(echo "$SQL" | sed -n 's/.*DATABASE \([^ ]*\) RENAME TO.*/\1/p')"
        new="$(echo "$SQL" | sed -n 's/.*RENAME TO \([^ ;]*\).*/\1/p')"
        grep -vx "$old" "$ST/dbs" > "$ST/dbs.new"; echo "$new" >> "$ST/dbs.new"; mv "$ST/dbs.new" "$ST/dbs" ;;
      *"DROP DATABASE"*)
        name="$(echo "$SQL" | awk '{print $NF}')"
        grep -vx "$name" "$ST/dbs" > "$ST/dbs.new"; mv "$ST/dbs.new" "$ST/dbs" ;;
      *"select current_user"*) echo "$U" ;;
      *to_regnamespace*) echo app ;;
      *)
        case "$(basename "$F")" in
          sequences.sql) echo "seq 1" ;;
          reference-create.sql) echo "CREATE DATABASE" ;;
          reference-grants.sql) echo "GRANT" ;;
        esac ;;
    esac
    exit 0 ;;
esac
exit 0
EOF
chmod +x "$ST/dispatch"
for n in psql pg_dump pg_restore launchctl lsof crontab node npm npx tmux caffeinate; do ln -s "$ST/dispatch" "$STUBS/$n"; done
printf 'marveen\nmarveen_drill_tpl\n' > "$ST/dbs"

# ---------- repositories: C0 is the live develop; C1 is the cutover commit (not an ancestor of develop) ----------

$GIT init -q -b develop "$LIVE"
echo '{"a":1}' > "$LIVE/.claude/settings.json"
echo "MAIN_AGENT_ID=jarvis" > "$LIVE/.env"; echo "ok" > "$LIVE/dist/index.js"
printf '#!/bin/bash\nexit 0\n' > "$LIVE/scripts/doctor.sh"
printf '#!/bin/bash\nmkdir -p "$HOME/.claude/hooks"\nfor f in telegram_progress.py telegram_progress_clear.py telegram_progress_reply_clear.py telegram_progress_watchdog.py; do if [ -f "$HOME/.claude/hooks/$f" ] && [ ! -L "$HOME/.claude/hooks/$f" ]; then echo "installed $f" > "$HOME/.claude/hooks/$f"; fi; done\n[ -f "$ST/installer-fails-once" ] && { rm -f "$ST/installer-fails-once"; exit 1; }\nexit 0\n' > "$LIVE/scripts/install-telegram-progress-hook.sh"
cp "$LIVE/scripts/doctor.sh" "$LIVE/scripts/install-prod-tree-guard-hook.sh"
$GIT -C "$LIVE" add -A && $GIT -C "$LIVE" commit -q -m "C0 live develop"
C0="$(git -C "$LIVE" rev-parse HEAD)"
echo "cutover" > "$LIVE/cutover-tree-marker.txt"
$GIT -C "$LIVE" add -A && $GIT -C "$LIVE" commit -q -m "C1 cutover"
C1="$(git -C "$LIVE" rev-parse HEAD)"
$GIT -C "$LIVE" checkout -q develop && $GIT -C "$LIVE" reset -q --hard "$C0"
echo "backups/" >> "$LIVE/.git/info/exclude"
# the cutover tree is a clone of the live repo, detached at C1 (the NEW SHA): its HEAD is what the MEHET binds
$GIT -C "$LIVE" branch -f cutover-c1 "$C1"
git clone -q "$LIVE" "$TREE" && git -C "$TREE" checkout -q --detach "$C1"
mkdir -p "$TREE/scripts/cutover"
for n in cutover.sh window-backup.sh window-units.sh window-files.sh rehearsal.sh env-leftover-check.sh; do
  ln -s "$ST/dispatch" "$TREE/scripts/cutover/$n"
done
: > "$TREE/scripts/cutover/sequences.sql"; : > "$TREE/scripts/cutover/reference-create.sql"; : > "$TREE/scripts/cutover/reference-grants.sql"
echo "scripts/cutover/" >> "$TREE/.git/info/exclude"
TREE_HEAD="$(git -C "$TREE" rev-parse HEAD)"
mkdir -p "$LIVE/backups"
echo "dump" > "$LIVE/backups/marveen-20270102-090000.dump"
for u in dashboard channels channel-watchdog channel-keepalive-probe telegram-progress-watchdog; do
  echo "plist" > "$HT/Library/LaunchAgents/com.fixture.$u.plist"
done
echo "x" > "$HT/.pgpass-fleet-backup"; echo "x" > "$HT/.pgpass-fleet-drill"
NEW="$C1"

# ---------- cell helpers ----------

reset_cell() { # fresh journal, fresh state, live repo back at develop (C0), clean
  for f in "$ST/listener" "$ST/dash-listener"; do
    if [ -f "$f" ]; then kill "$(cat "$f")" 2>/dev/null || true; fi
  done
  rm -rf "$BK"; mkdir -p "$BK"
  rm -f "$ST/dash-listener" "$ST/bad-su" "$ST/badlogin" "$ST/note2" "$ST/calls.log" "$ST/fail" "$ST/killdriver" "$ST/blocker" "$ST/note" "$ST/sched-hit" "$ST/sched-fail" "$ST/listener" "$ST/loaded" "$ST/disabled"
  echo OLD > "$ST/state"
  printf 'marveen\nmarveen_drill_tpl\n' > "$ST/dbs"
  printf 'com.fixture.dashboard\ncom.fixture.channels\ncom.fixture.channel-watchdog\ncom.fixture.channel-keepalive-probe\ncom.fixture.telegram-progress-watchdog\n' > "$ST/loaded"
  rm -rf "$LIVE/store"
  git -C "$LIVE" checkout -q -f develop && git -C "$LIVE" reset -q --hard "$C0"
}
drv() { # input-file command -> runs the driver in a clean environment; sets RC and OUT
  local input="$1"; shift
  OUT="$ROOT/out.txt"
  env -i PATH="$STUBS:/usr/bin:/bin" HOME="$HT" ST="$ST" \
    WINDRV_TEST=1 WINDRV_LIVE="$LIVE" WINDRV_TREE="$TREE" WINDRV_BK="$BK" WINDRV_HOME="$HT" \
    WINDRV_PORT=5432 WINDRV_APP_PORT=39999 WINDRV_PFX=com.fixture WINDRV_SU=sa WINDRV_NEW_SHA="$NEW" ${EXTRA_ENV:-} \
    bash "$DRIVER" "$@" < "$input" > "$OUT" 2>&1
  RC=$?
  cat "$OUT" >> "$ROOT/all-out.txt"
}
cell() { # name expected-rc (0 passes, 1 refused or failed) ; uses RC/OUT and the checks after it
  local name="$1" want="$2"
  if [ "$RC" = "$want" ]; then PASS=$((PASS + 1)); echo "PASS: $name"
  else FAIL=$((FAIL + 1)); echo "FAIL: $name (rc $RC, want $want)"; sed -n '1,6p' "$OUT" | sed 's/^/    /'; fi
}
check() { # name condition-result
  if [ "$2" = yes ]; then PASS=$((PASS + 1)); echo "PASS: $1"
  else FAIL=$((FAIL + 1)); echo "FAIL: $1"; fi
}
has() { if grep -qF -- "$2" "$1" 2>/dev/null; then echo yes; else echo no; fi; }
order_ok() { # file first second: first occurrence of first is before the first occurrence of second
  local a b
  a="$(grep -nF -- "$2" "$1" | head -1 | cut -d: -f1)"
  b="$(grep -nF -- "$3" "$1" | head -1 | cut -d: -f1)"
  if [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ]; then echo yes; else echo no; fi
}
input_of() { printf '%s\n' "$@" > "$ROOT/in.txt"; echo "$ROOT/in.txt"; }

# ---------- cells ----------

reset_cell
drv "$(input_of SUPW igen)" check; cell "check writes MEHET after the consent" 0
check "check: MEHET record exists" "$([ -f "$BK/window/driver/mehet" ] && echo yes || echo no)"
check "check: the record binds the cutover tree HEAD" "$(has "$BK/window/driver/mehet" "tree=$TREE_HEAD")"

reset_cell
drv "$(input_of SUPW nope)" check; cell "check refused without consent" 1

reset_cell
drv "$(input_of SUPW igen)" check
drv "$(input_of SECRETMARK OWN APP cutover rendben)" cutover; cell "cutover: happy path, steps 0-9 passed" 0
check "cutover: the trial node process gets no PGPASSFILE" "$(has "$ST/calls.log" "node dist/index.js PGPASSFILE=unset")"
check "cutover: a trial write in store/ is listed in trial-diff, not restored" "$(cat "$BK"/window/driver/*/trial-diff.txt 2>/dev/null | grep -q trial-written && echo yes || echo no)"
check "cutover: trial server stopped, listener gone" "$([ ! -f "$ST/listener" ] && echo yes || echo no)"
check "cutover: services stopped before backup" "$(order_ok "$ST/calls.log" 'window-units stop' 'window-backup backup')"
check "cutover: build after backup" "$(order_ok "$ST/calls.log" 'window-backup backup' 'npm run build')"
check "cutover: CSV step before the rename" "$(order_ok "$ST/calls.log" 'cutover convert' 'RENAME TO fleet')"
check "cutover: npm run build ran with PGPASSFILE not set" "$(has "$ST/calls.log" 'npm run build PGPASSFILE=unset')"
check "cutover: the npx helper gets the passfile only as a prefix (path shown)" "$(has "$ST/calls.log" "npx tsx scripts/cutover/reference-baseline.ts src/migrations-pg PGPASSFILE=$BK/window.pgpass")"
check "cutover: passfile removed at exit" "$([ ! -e "$BK/window.pgpass" ] && echo yes || echo no)"
check "cutover: steps 0-9 journal all passed" "$(for s in s0 s1 s2 s3 s4 s5 s6 s7 s8 s9; do grep -q "^$s passed" "$BK/window/driver/"*/steps || { echo no; exit; }; done; echo yes)"
check "cutover: typed password is not in the output or the step files" "$(if grep -rqF -- SECRETMARK "$OUT" "$BK/window/driver" 2>/dev/null; then echo no; else echo yes; fi)"

reset_cell
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
drv "$(input_of dashboard-ok)" start; cell "start: refused without the dashboard confirmation" 1
drv "$(input_of 'dashboard ok')" start; cell "start: step 11 passes after the dashboard confirmation" 0
check "start: enable before units start" "$(order_ok "$ST/calls.log" 'launchctl enable' 'window-units start')"

reset_cell
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
drv "$(input_of 'dashboard ok')" start
drv "$(input_of SUPW 'back after start')" back; cell "back after start: allowed with the typed confirmation" 0
check "back after start: live HEAD back at the old SHA" "$([ "$(git -C "$LIVE" rev-parse HEAD)" = "$C0" ] && echo yes || echo no)"
check "back after start: the trial write in store/ is kept, not restored by back" "$([ -f "$LIVE/store/trial-written.txt" ] && echo yes || echo no)"

reset_cell
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
drv "$(input_of 'dashboard ok')" start
drv "$(input_of SUPW wrong)" back; cell "back after start: a wrong confirmation is refused" 1

reset_cell
drv "$(input_of SUPW igen)" check
echo dump > "$ST/fail"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover; cell "cutover: injected failure stops the run at step s3" 1
check "cutover: FAILED names step s3" "$(has "$OUT" 'FAILED step=s3')"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover; cell "cutover: a second cutover without back is refused (no resume)" 1
rm -f "$ST/fail"
drv "$(input_of SUPW)" back; cell "back after the failure: closes the run" 0
check "back: the services are loaded again" "$([ -s "$ST/loaded" ] && echo yes || echo no)"
check "back: the trial server is not running" "$([ ! -f "$ST/listener" ] && echo yes || echo no)"

reset_cell
drv "$(input_of SUPW igen)" check
echo convert > "$ST/fail"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover; cell "cutover: injected convert failure" 1
rm -f "$ST/fail"
drv "$(input_of SUPW)" back; cell "back after a convert failure (state OLD): no revert, closes" 0
check "back: no revert call when the state is OLD" "$([ "$(grep -c 'cutover revert' "$ST/calls.log" || true)" = 0 ] && echo yes || echo no)"

reset_cell
drv "$(input_of SUPW igen)" check
touch "$ST/killdriver"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
check "cutover killed by SIGKILL at the stop: the driver did not finish (rc $RC)" "$([ "$RC" != 0 ] && echo yes || echo no)"
rm -f "$ST/killdriver"
drv "$(input_of SUPW)" back; cell "back after a SIGKILL: recovers from the observed state" 0
check "back after SIGKILL: the lock is gone" "$([ ! -d "$BK/window/driver/lock" ] && echo yes || echo no)"

reset_cell
drv "$(input_of SUPW igen)" check
mkdir -p "$BK/window/driver/lock" && echo $$ > "$BK/window/driver/lock/pid"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover; cell "a live lock refuses a second driver" 1
rm -rf "$BK/window/driver/lock"

reset_cell
drv "$(input_of 'S\b:c' igen)" check >/dev/null 2>&1
drv "$(input_of 'S\b:c' OWN APP rendben)" cutover >/dev/null 2>&1
check "the passfile line is written escaped and read by psql" "$(has "$ST/calls.log" 'S\\b\:c')"

reset_cell
drv "$(input_of SUPW igen)" check
echo blocker > "$ST/blocker"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover; cell "cutover: a BLOCKER other than the running dashboard stops it" 1
rm -f "$ST/blocker"

reset_cell
echo note > "$ST/note"
drv "$(input_of SUPW igen)" check; cell "check: a pg_hba NOTE from the preflight is NEM MEHET" 1
check "check: the verdict names the NOTE" "$(has "$OUT" "pg_hba line 12")"

reset_cell
echo "id-nightly-backup" > "$ST/sched-hit"
drv "$(input_of SUPW igen)" check; cell "check: an enabled scheduled task with an old identifier is NEM MEHET" 1
check "check: the verdict names the task id" "$(has "$OUT" "id-nightly-backup")"

reset_cell
echo dummy > "$ST/sched-fail"
drv "$(input_of SUPW igen)" check; cell "check: a failing schedules query is NEM MEHET, not an empty list" 1

reset_cell
EXTRA_ENV="MARVEEN_TEST_OLD=1"
drv "$(input_of SUPW igen)" check; cell "check: a MARVEEN_ variable in the owner's shell is NEM MEHET" 1
EXTRA_ENV=""
check "check: the verdict names the variable, not its value" "$(has "$OUT" "MARVEEN_TEST_OLD")"

reset_cell
drv "$(input_of SUPW igen)" check; cell "check: clean fixture still gives MEHET" 0

reset_cell
drv "$(input_of SUPW igen)" check
echo dump > "$ST/fail"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover; cell "cutover: failure at s3 before the trial, for the PID-reuse cell" 1
rm -f "$ST/fail"
sleep 600 >/dev/null 2>&1 & UNRELATED=$!
for d in "$BK"/window/driver/drv-*; do echo "$UNRELATED" > "$d/trial.pid"; done
drv "$(input_of SUPW)" back; cell "back: a recorded PID that is not the trial server is not signalled" 0
check "back: the unrelated process is still alive (reused PID not signalled)" "$(kill -0 "$UNRELATED" 2>/dev/null && echo yes || echo no)"
kill "$UNRELATED" 2>/dev/null || true

reset_cell
drv "$(input_of SUPW igen)" check
# a process with the name of a driver run that is not ours, started first: it must survive this cell
( exec -a 'window-driver.sh cutover' sleep 300 ) >/dev/null 2>&1 & BYSTANDER=$!
fifo="$ROOT/in.fifo"; rm -f "$fifo"; mkfifo "$fifo"
( printf 'SUP\nOWN\nAPP\ncutover\n'; sleep 120 ) > "$fifo" & wpid=$!
drv "$fifo" cutover & djob=$!
i=0; while [ ! -f "$ST/listener" ] && [ "$i" -lt 60 ]; do sleep 1; i=$((i + 1)); done
tpid="$(cat "$ST/listener" 2>/dev/null || true)"
check "SIGTERM cell: the trial server is up before the signal" "$([ -n "$tpid" ] && echo yes || echo no)"
# the PID comes from this fixture's own lock. Never search the process table by name: that can hit another driver run,
# a live cutover included.
dpid="$(cat "$BK/window/driver/lock/pid" 2>/dev/null || true)"
check "SIGTERM cell: the driver of this fixture holds the lock" "$([ -n "$dpid" ] && kill -0 "$dpid" 2>/dev/null && echo yes || echo no)"
[ -n "$dpid" ] && kill -TERM "$dpid" 2>/dev/null
wait "$djob" 2>/dev/null || true
sleep 2
check "SIGTERM to the driver stops the trial server (listener file gone)" "$([ ! -f "$ST/listener" ] && echo yes || echo no)"
check "SIGTERM cell: the next command is on the terminal" "$(has "$ROOT/out.txt" "window-driver.sh back")"
check "SIGTERM cell: the trial process is gone" "$([ -n "$tpid" ] && kill -0 "$tpid" 2>/dev/null && echo no || echo yes)"
check "SIGTERM cell: the passfile is gone" "$([ ! -e "$BK/window.pgpass" ] && echo yes || echo no)"
check "SIGTERM cell: another driver run on the machine is not signalled" "$(kill -0 "$BYSTANDER" 2>/dev/null && echo yes || echo no)"
kill "$BYSTANDER" 2>/dev/null || true
kill "$wpid" 2>/dev/null || true

check "static: the driver has no sed -e (no password in a command line)" "$([ "$(grep -c 'sed -e' "$DRIVER" || true)" = 0 ] && echo yes || echo no)"
check "static: no password variable is exported" "$([ "$(grep -cE 'export .*(SUPW|OWNPW|APPPW)' "$DRIVER" || true)" = 0 ] && echo yes || echo no)"

reset_cell
drv "$(input_of SUPW igen)" check
EXTRA_ENV="TMUX=/tmp/fake-tmux-session"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover; cell "cutover refuses inside tmux" 1
EXTRA_ENV=""
check "cutover inside tmux: the verdict names tmux" "$(has "$OUT" "not inside tmux")"

reset_cell
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP nope)" cutover; cell "cutover: without the typed confirmation the run is refused" 1
check "no confirmation: no service was stopped" "$([ -z "$(grep 'window-units stop' "$ST/calls.log" 2>/dev/null)" ] && echo yes || echo no)"
check "no confirmation: no run folder was opened for cutover" "$([ "$(ls -d "$BK"/window/driver/drv-* 2>/dev/null | wc -l | tr -d ' ')" = 0 ] && echo yes || echo no)"

reset_cell
drv "$(input_of SUPW igen)" check
touch "$ST/badlogin"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover; cell "cutover: a failed app login stops at step 0, before the stop" 1
check "login failure: FAILED names step s0" "$(has "$OUT" "FAILED step=s0")"
check "login failure: no service was stopped" "$([ -z "$(grep 'window-units stop' "$ST/calls.log" 2>/dev/null)" ] && echo yes || echo no)"

reset_cell
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
printf '#!/bin/bash\necho doctor says no\nexit 1\n' > "$LIVE/scripts/doctor.sh"
drv "$(input_of 'dashboard ok')" start; cell "start: a failing doctor.sh is shown and does not fail the run" 0
check "start: the doctor result is printed" "$(has "$OUT" "doctor.sh exit 1")"

reset_cell
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
drv "$(input_of 'dashboard ok')" start
echo custom > "$LIVE/.git/hooks/pre-rebase-custom"
echo "changed after start" > "$LIVE/.git/hooks/post-checkout"
drv "$(input_of SUPW 'back after start')" back; cell "back after start with changed hooks: back still runs" 0
check "hooks: a hook file the installers do not write is kept" "$([ -f "$LIVE/.git/hooks/pre-rebase-custom" ] && echo yes || echo no)"
check "hooks: post-checkout, absent before start, is removed by name" "$([ ! -f "$LIVE/.git/hooks/post-checkout" ] && echo yes || echo no)"

reset_cell
rm -rf "$HT/.claude/hooks"; mkdir -p "$HT/.claude/hooks"; echo "old hook" > "$HT/.claude/hooks/telegram_progress.py"
echo "target-orig" > "$HT/target.py"; ln -s "$HT/target.py" "$HT/.claude/hooks/telegram_progress_reply_clear.py"
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
drv "$(input_of 'dashboard ok')" start; cell "start with a claude hook file present before start" 0
check "claude hooks: start writes the installer copy" "$(grep -q 'installed' "$HT/.claude/hooks/telegram_progress.py" && echo yes || echo no)"
drv "$(input_of SUPW 'back after start')" back; cell "back after start restores the claude hooks" 0
check "claude hooks: a file present before start gets its old content back" "$([ "$(cat "$HT/.claude/hooks/telegram_progress.py")" = "old hook" ] && echo yes || echo no)"
check "claude hooks: a file absent before start stays absent (the installer creates none)" "$([ ! -f "$HT/.claude/hooks/telegram_progress_clear.py" ] && echo yes || echo no)"
check "claude hooks: a symlink before start stays a symlink" "$([ -L "$HT/.claude/hooks/telegram_progress_reply_clear.py" ] && echo yes || echo no)"
check "claude hooks: the symlink target is not touched" "$([ "$(cat "$HT/target.py")" = target-orig ] && echo yes || echo no)"
check "back: the env file gets its pre-cutover content back" "$([ "$(cat "$LIVE/.env")" = "MAIN_AGENT_ID=jarvis" ] && echo yes || echo no)"
check "back: the env restore ran (window-files restore is in the call log)" "$(has "$ST/calls.log" "window-files restore")"
check "back: the window-files restore runs after a completed run (env files come back)" "$(has "$ST/calls.log" "window-files restore")"
check "back: the database note is printed first" "$(has "$OUT" "rows the trial wrote to the database are kept")"

reset_cell
rm -f "$HT/Library/LaunchAgents/com.fixture.telegram-progress-watchdog.plist"
drv "$(input_of SUPW igen)" check; cell "check refuses without the own telegram watchdog plist" 1
check "check: the refusal names the missing own plist" "$(has "$OUT" "own telegram watchdog plist missing")"
echo plist > "$HT/Library/LaunchAgents/com.fixture.telegram-progress-watchdog.plist"

reset_cell
echo plist > "$HT/Library/LaunchAgents/com.oldname.telegram-progress-watchdog.plist"
drv "$(input_of SUPW igen)" check; cell "check refuses with another-named telegram watchdog plist" 1
check "check: the refusal names the other plist" "$(has "$OUT" "another telegram watchdog plist: com.oldname")"
rm -f "$HT/Library/LaunchAgents/com.oldname.telegram-progress-watchdog.plist"

reset_cell
rm -rf "$HT/.claude/hooks"; mkdir -p "$HT/.claude/hooks"; echo "old hook" > "$HT/.claude/hooks/telegram_progress.py"
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
touch "$ST/installer-fails-once"
drv "$(input_of 'dashboard ok')" start; cell "first start fails at the telegram installer" 1
drv "$(input_of 'dashboard ok')" start; cell "start rerun after the failed attempt" 0
drv "$(input_of SUPW 'back after start')" back; cell "back after the rerun" 0
check "start rerun keeps the first snapshot: back restores the pre-start hook content" "$([ "$(cat "$HT/.claude/hooks/telegram_progress.py")" = "old hook" ] && echo yes || echo no)"

reset_cell
drv "$(input_of SUPW igen)" check
touch "$ST/killnode"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
rm -f "$ST/killnode"
check "cutover killed at step 9, after the trial started: the driver did not finish (rc $RC)" "$([ "$RC" != 0 ] && echo yes || echo no)"
LASTDRV="$(ls -d "$BK"/window/driver/drv-* | tail -1)"
check "killed at step 9: the before-listing exists" "$([ -f "$LASTDRV/snap/trial-before.txt" ] && echo yes || echo no)"
check "killed at step 9: no trial diff yet" "$([ ! -f "$LASTDRV/trial-diff.txt" ] && echo yes || echo no)"
drv "$(input_of SUPW)" back; cell "back after a kill at step 9 recovers" 0
check "back after a kill at step 9 writes the trial diff" "$([ -f "$LASTDRV/trial-diff.txt" ] && echo yes || echo no)"

reset_cell
drv "$(input_of SUPW igen)" check
echo "log" > "$LIVE/cilog-untracked.txt"
drv "$(input_of SUPW igen)" check; cell "check: an untracked file in the live tree does not refuse" 0
rm -f "$LIVE/cilog-untracked.txt"

reset_cell
echo note2 > "$ST/note2"
drv "$(input_of SUPW igen)" check; cell "check: a function-body NOTE does not refuse (only pg_hba and drill NOTEs do)" 0

reset_cell
drv "$(input_of SUPW igen)" check
echo dump > "$ST/fail"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover; cell "cutover: failure at s3 again, for the failed.txt check" 1
rm -f "$ST/fail"
check "the reason is kept in the run folder (failed.txt)" "$(cat "$BK"/window/driver/drv-*/failed.txt 2>/dev/null | grep -q '^s3: backup refused' && echo yes || echo no)"

reset_cell
drv "$(input_of SUPW igen)" check
echo dump > "$ST/fail"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
rm -f "$ST/fail"
echo UNKNOWN > "$ST/state"
drv "$(input_of SUPW)" back; cell "back: an UNKNOWN state refuses" 1
check "back UNKNOWN: the database names are unchanged (no rename, no drop)" "$([ "$(cat "$ST/dbs" | sort | paste -sd, -)" = "marveen,marveen_drill_tpl" ] && echo yes || echo no)"
check "back UNKNOWN: the refusal names the state" "$(has "$OUT" "state 'UNKNOWN'")"

# a mistyped superuser password is asked again, and never ends in the advice to restore by hand
reset_cell
drv "$(input_of SUPW igen)" check
echo dump > "$ST/fail"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
rm -f "$ST/fail"
cp "$ST/dbs" "$ROOT/dbs.before"
printf 'x\nx\nx\n' > "$ST/bad-su"
drv "$(input_of BAD BAD BAD)" back; cell "back: three failed superuser logins refuse" 1
check "back bad login: the message names the login" "$(has "$OUT" "no superuser login after 3 tries: nothing was changed")"
check "back bad login: no advice to restore by hand" "$(grep -q 'R-B' "$OUT" && echo no || echo yes)"
check "back bad login: the databases are unchanged" "$(cmp -s "$ST/dbs" "$ROOT/dbs.before" && echo yes || echo no)"
check "back bad login: the passfile is gone" "$([ ! -e "$BK/window.pgpass" ] && echo yes || echo no)"
echo x > "$ST/bad-su"
drv "$(input_of BAD SUPW)" back; cell "back: the second try with the right password closes the run" 0
check "back second try: the run is closed" "$(has "$OUT" "OK back: the run is closed")"

reset_cell
drv "$(input_of SUPW igen)" check
echo dump > "$ST/fail"
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
rm -f "$ST/fail"
: > "$ST/state"
drv "$(input_of SUPW)" back; cell "back: an unreadable state stops" 1
check "back unreadable state: says to run back again" "$(has "$OUT" "the database state could not be read")"
check "back unreadable state: no advice to restore by hand" "$(grep -q 'R-B' "$OUT" && echo no || echo yes)"
# a run folder that takes no more writes (a full disk) must not hide the reason and the next command
chmod 444 "$BK"/window/driver/drv-*/steps "$BK"/window/driver/drv-*/failed.txt
drv "$(input_of SUPW)" back; cell "back: stops when the run folder takes no writes" 1
check "no-write cell: the reason is on the terminal" "$(has "$OUT" "FAILED step=back: the database state could not be read")"
check "no-write cell: the next command is on the terminal" "$(has "$OUT" "window-driver.sh back")"
chmod 644 "$BK"/window/driver/drv-*/steps "$BK"/window/driver/drv-*/failed.txt
# a lock left by a reboot whose PID belongs to another process now: the refusal says how to go on
sleep 300 >/dev/null 2>&1 & OTHER=$!
mkdir -p "$BK/window/driver/lock"; echo "$OTHER" > "$BK/window/driver/lock/pid"
echo OLD > "$ST/state"
drv "$(input_of SUPW)" back; cell "back: a held lock refuses" 1
check "held lock: the refusal names the folder to remove" "$(has "$OUT" "remove $BK/window/driver/lock")"
kill "$OTHER" 2>/dev/null || true
rm -rf "$BK/window/driver/lock"
drv "$(input_of SUPW)" back; cell "back: runs again once the lock is gone" 0

# three restores of back that only show when something moved: develop during the window, a reference database left by an
# interrupted step 7, and a plist that the window-files restore (a stub here) does not put back
reset_cell
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP cutover rendben)" cutover; cell "moved-state cell: the cutover completes" 0
MOVED="$($GIT -C "$LIVE" commit-tree "$C0^{tree}" -p "$C0" -m "develop moved")"
git -C "$LIVE" branch -q -f develop "$MOVED"
echo fleet_ref >> "$ST/dbs"
UNIT_PLIST="$(ls "$HT/Library/LaunchAgents/"com.fixture.*.plist | head -1)"
cp "$UNIT_PLIST" "$ROOT/plist.before"; echo "changed by the cutover" > "$UNIT_PLIST"
drv "$(input_of SUPW)" back; cell "back with a moved develop, a leftover fleet_ref and a changed plist" 0
check "back: HEAD is the old SHA although develop moved" "$([ "$(git -C "$LIVE" rev-parse HEAD)" = "$C0" ] && echo yes || echo no)"
check "back: develop itself is not moved back" "$([ "$(git -C "$LIVE" rev-parse develop)" = "$MOVED" ] && echo yes || echo no)"
check "back: a leftover fleet_ref is dropped" "$(grep -qx fleet_ref "$ST/dbs" && echo no || echo yes)"
check "back: the plist has its pre-cutover content" "$(cmp -s "$UNIT_PLIST" "$ROOT/plist.before" && echo yes || echo no)"
cp "$ROOT/plist.before" "$UNIT_PLIST"

# contract: the strings the driver expects are the strings the real scripts print
check "contract: window-units.sh prints OK window-units stop and start" "$(grep -q 'WIN_NAME="window-units.sh"' "$DIR/cutover/window-units.sh" && grep -q 'win_ok "window-units stop"' "$DIR/cutover/window-units.sh" && grep -q 'win_ok "window-units start"' "$DIR/cutover/window-units.sh" && echo yes || echo no)"
check "contract: window-backup.sh prints OK window-backup record and backup" "$(grep -q 'WIN_NAME="window-backup.sh"' "$DIR/cutover/window-backup.sh" && grep -q 'win_ok "window-backup record"' "$DIR/cutover/window-backup.sh" && grep -q 'win_ok "window-backup backup"' "$DIR/cutover/window-backup.sh" && echo yes || echo no)"
check "contract: window-files.sh prints OK window-files env, plists, restore" "$(grep -q 'WIN_NAME="window-files.sh"' "$DIR/cutover/window-files.sh" && grep -q 'win_ok "window-files env"' "$DIR/cutover/window-files.sh" && grep -q 'win_ok "window-files plists"' "$DIR/cutover/window-files.sh" && grep -q 'win_ok "window-files restore"' "$DIR/cutover/window-files.sh" && echo yes || echo no)"
check "contract: convert.sql echoes convert: COMMITTED" "$(grep -q "convert: COMMITTED" "$DIR/cutover/convert.sql" && echo yes || echo no)"
check "contract: preflight.sql NOTE texts the check filters on" "$(grep -q 'pg_hba line' "$DIR/cutover/preflight.sql" && grep -q 'leftover drill database' "$DIR/cutover/preflight.sql" && echo yes || echo no)"

echo
reset_cell
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
rm -f "$BK"/window/run-*/env.old
drv "$(input_of SUPW)" back; cell "back refuses when DONE is there but env.old is missing" 1
check "refusal: nothing was restored (the env file is still the cutover one)" "$([ "$(cat "$LIVE/.env")" = "FLEET_CHANGED=1" ] && echo yes || echo no)"
check "refusal: window-files restore was not called" "$([ -z "$(grep 'window-files restore' "$ST/calls.log")" ] && echo yes || echo no)"

reset_cell
printf 'FOUND MARVEEN_X in %s/.env\nNO-GO: 1 old key(s) found\n' "$LIVE" > "$ST/leftover"
drv "$(input_of SUPW igen)" check; cell "check: an old key only in a file the window scripts handle does not refuse" 0
rm -f "$ST/leftover"

reset_cell
printf 'FOUND MARVEEN_X in /elsewhere/unknown.env\nNO-GO: 1 old key(s) found\n' > "$ST/leftover"
drv "$(input_of SUPW igen)" check; cell "check: an old key in a file the window scripts do not handle refuses" 1
check "check: the refusal names the unhandled file" "$(has "$OUT" "leftover the window scripts do not handle")"
rm -f "$ST/leftover"

reset_cell
printf 'NO-GO: 1 place(s) could not be checked, 0 old key(s) found\n' > "$ST/leftover"; echo 2 > "$ST/leftover-rc"
drv "$(input_of SUPW igen)" check; cell "check: a place that could not be checked refuses" 1
rm -f "$ST/leftover" "$ST/leftover-rc"

reset_cell
printf 'FOUND MARVEEN_X in %s/.env\nFOUND MARVEEN_Y in %s/agents/a/.env\nNO-GO: 2 old key(s) found\n' "$LIVE" "$LIVE" > "$ST/leftover"
drv "$(input_of SUPW igen)" check; cell "check: two old keys, both handled, with a matching count, do not refuse" 0
rm -f "$ST/leftover"

reset_cell
printf 'FOUND MARVEEN_X in %s/.env\nNO-GO: 2 old key(s) found\n' "$LIVE" > "$ST/leftover"
drv "$(input_of SUPW igen)" check; cell "check: a summary count that does not match the FOUND lines refuses" 1
check "check: the refusal names the mismatch" "$(has "$OUT" "does not match its FOUND lines")"
rm -f "$ST/leftover"

reset_cell
printf 'ERROR cannot check: /x\nFOUND MARVEEN_X in %s/.env\nNO-GO: 1 old key(s) found\n' "$LIVE" > "$ST/leftover"
drv "$(input_of SUPW igen)" check; cell "check: an ERROR line refuses even with a handled key" 1
rm -f "$ST/leftover"

reset_cell
printf 'NO-GO: something else entirely\n' > "$ST/leftover"
drv "$(input_of SUPW igen)" check; cell "check: an unknown NO-GO line refuses" 1
rm -f "$ST/leftover"

check "contract: the stubs print the real strings (convert and revert dry runs, revert, rehearsal)" "$([ -n "$(grep -F 'convert: DRY RUN passed, rolled back, nothing changed' "$DIR/cutover/convert.sql")" ] && [ -n "$(grep -F 'revert: COMMITTED' "$DIR/cutover/revert.sql")" ] && grep -q 'cells passed' "$DIR/cutover/rehearsal.sh" && echo yes || echo no)"

reset_cell
printf 'FOUND MARVEEN_X in %s/.env\n' "$LIVE" > "$ST/leftover"
drv "$(input_of SUPW igen)" check; cell "check: exit 1 with a handled key but no summary line refuses" 1
check "check: the refusal names the missing summary" "$(has "$OUT" "does not match its FOUND lines")"
rm -f "$ST/leftover"

reset_cell
rm -rf "$HT/.claude/hooks"; mkdir -p "$HT/.claude/hooks"; echo "old hook" > "$HT/.claude/hooks/telegram_progress.py"
drv "$(input_of SUPW igen)" check
drv "$(input_of SUPW OWN APP cutover rendben)" cutover
drv "$(input_of 'dashboard ok')" start
chmod 500 "$HT/.claude/hooks"
drv "$(input_of SUPW 'back after start')" back; cell "back with a hook copy that cannot be written exits with an error" 1
check "back: the message names the hook file that was not put back" "$(has "$OUT" "telegram_progress.py")"
check "back: the message says the restore is not full" "$(has "$OUT" "NOT FULLY RESTORED")"
check "back: the run stays open (no backed marker)" "$([ ! -f "$(ls -d "$BK"/window/driver/drv-* | tail -1)/backed" ] && echo yes || echo no)"
check "back: the other restores still ran (env file back to the old content)" "$([ "$(cat "$LIVE/.env")" = "MAIN_AGENT_ID=jarvis" ] && echo yes || echo no)"
chmod 700 "$HT/.claude/hooks"

check "general: no shell error in any driver output (missing ], syntax error, command not found, unbound variable)" "$([ "$(grep -cE 'missing .?\]|syntax error|command not found|unbound variable' "$ROOT/all-out.txt" || true)" = 0 ] && echo yes || echo no)"

echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = 0 ]
