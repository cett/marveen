#!/bin/bash
# Cells for the three window scripts (scripts/cutover/window-units.sh, window-backup.sh, window-files.sh).
# Everything runs on made-up folders (mktemp -d): a fake live checkout, a fake HOME, a fake backup folder. Every tool the
# scripts call (launchctl, tmux, psql, pg_dump, pg_restore, pg_dumpall, crontab, sleep, plutil, shasum) is a stub on
# PATH that logs its call. No live tool, no live folder and no real passfile is touched. The secret marker must never
# reach stdout or stderr.
# Run: bash scripts/__tests__/cutover-window.test.sh

set -u

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }
check() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 -- expected $2, got $3"; fi; }

SCRIPTS="$(cd "$(dirname "$0")/../cutover" && pwd)"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT

MARK='SECRETMARK-7f3a'
LIVE="$ROOT/live"; HOME_T="$ROOT/home"; BK="$ROOT/backup"; BK2="$ROOT/bk2"; STUBS="$ROOT/stubs"; ST="$ROOT/state"
export ST
mkdir -p "$STUBS" "$ST" "$HOME_T/Library/LaunchAgents" "$LIVE/scripts/cutover" "$LIVE/.claude" "$LIVE/store" "$LIVE/dist" "$LIVE/agents/agent-a" "$BK2"

REAL_SHA="$(command -v shasum || command -v sha256sum)"
if [ "$(basename "$REAL_SHA")" = shasum ]; then SHA_BODY='exec "'"$REAL_SHA"'" "$@"'; else SHA_BODY='[ "$1" = -a ] && shift 2; exec "'"$REAL_SHA"'" "$@"'; fi

# mkstub NAME: the body on stdin; a call is logged first.
mkstub() {
  { echo '#!/bin/bash'; echo "echo \"$1 \$*\" >> \"\$ST/calls.log\""; cat; } > "$STUBS/$1"
  chmod 755 "$STUBS/$1"
}
mkstub launchctl <<'EOF'
case "$1" in
  print) label="${2##*/}"; grep -qx "$label" "$ST/loaded" 2>/dev/null ;;
  bootout) grep -vx "${2##*/}" "$ST/loaded" > "$ST/loaded.tmp" 2>/dev/null; mv "$ST/loaded.tmp" "$ST/loaded"; [ ! -f "$ST/fail-bootout" ] ;;
  bootstrap) basename "$3" .plist >> "$ST/loaded" ;;
esac
EOF
mkstub tmux <<'EOF'
case "$1" in
  ls) [ -f "$ST/tmux" ] ;;
  has-session) t="${3#=}"; grep -qx "$t" "$ST/tmux" 2>/dev/null ;;
  kill-server) rm -f "$ST/tmux" ;;
esac
EOF
mkstub crontab <<'EOF'
exit 0
EOF
mkstub sleep <<'EOF'
exit 0
EOF
mkstub plutil <<'EOF'
exit 0
EOF
mkstub shasum <<EOF
$SHA_BODY
EOF
mkstub pg_dump <<'EOF'
f=""; while [ $# -gt 0 ]; do [ "$1" = -f ] && f="$2"; shift; done
printf 'DUMP' > "$f"
[ ! -f "$ST/fail-pg_dump" ]
EOF
mkstub pg_restore <<'EOF'
exit 0
EOF
mkstub pg_dumpall <<'EOF'
echo "-- globals"
EOF
mkstub psql <<'EOF'
case "$*" in
  *pg_stat_activity*) cat "$ST/sessions" 2>/dev/null || true ;;
  *schema_version*) echo "15|15" ;;
  *pg_auth_members*|*pg_database*|*pg_settings*) echo "row" ;;
  *sequences*) echo "seq 1" ;;
esac
EOF
# The fake checkout's preflight and API: the state comes from a file the cells set.
cat > "$LIVE/scripts/cutover/cutover.sh" <<'EOF'
#!/bin/bash
echo "state: $(cat "$ST/state" 2>/dev/null || echo OLD)"
EOF
cat > "$LIVE/scripts/agent-api.sh" <<'EOF'
#!/bin/bash
case "$*" in
  *main-agent*) echo '{"agentId":"agent-a"}' ;;
  *schedules*) echo '[{"name":"nightly-backup","command":"backup.sh"},{"name":"weekly-restore-drill","command":"pg-restore-drill.sh"}]' ;;
esac
EOF
chmod 755 "$LIVE/scripts/agent-api.sh" "$LIVE/scripts/cutover/cutover.sh"

# The fake checkout: a git repo on develop; the settings file is the only tracked change allowed.
( cd "$LIVE" && git init -q -b develop && git config user.email t@example.invalid && git config user.name t \
  && echo "{}" > .claude/settings.json && echo x > README && git add -A && git commit -q -m init \
  && echo "{\"mod\":1}" > .claude/settings.json ) >/dev/null 2>&1
printf 'MAIN_AGENT_ID=agent-a\nMARVEEN_PG_URL=postgres://marveen_app:%s@127.0.0.1:5432/marveen\nMARVEEN_STORE_DIR=/x\n' "$MARK" > "$LIVE/.env"
printf 'MARVEEN_PG_URL=postgres://marveen_app:%s@127.0.0.1:5432/marveen\n' "$MARK" > "$LIVE/agents/agent-a/.env"
printf 'localhost:5432:*:marveen_backup:%s\n# a comment\n' "$MARK" > "$HOME_T/.pgpass-marveen-backup"
printf 'localhost:5432:marveen:marveen_drill:%s\n' "$MARK" > "$HOME_T/.pgpass-marveen-drill"
chmod 600 "$HOME_T/.pgpass-marveen-backup" "$HOME_T/.pgpass-marveen-drill"
UNITS="dashboard channels channel-watchdog channel-keepalive-probe telegram-progress-watchdog"
for u in $UNITS; do
  printf '<plist><string>MARVEEN_STATE</string><string>%s</string></plist>\n' "$MARK" > "$HOME_T/Library/LaunchAgents/com.fixture.$u.plist"
  echo "com.fixture.$u" >> "$ST/loaded"
done

OUT="$ROOT/out.txt"
# run NAME RC -- COMMAND...: runs with a clean environment, the stubs first on PATH, the HOME of the test.
run() {
  local name="$1" want="$2"; shift 3
  : > "$ST/calls.log"
  env -i PATH="$STUBS:/usr/bin:/bin" HOME="$HOME_T" ST="$ST" WIN_LABEL_PREFIX=com.fixture TMUX="${TMUX_VALUE:-}" bash "$@" > "$OUT" 2>&1
  local rc=$?
  check "$name: exit" "$want" "$rc"
  if grep -q "$MARK" "$OUT"; then fail "$name: secret marker printed"; else pass "$name: no secret in output"; fi
}
calls_mutating() { grep -Ec '^(launchctl (bootout|bootstrap)|tmux kill-server|pg_dump|pg_dumpall|pg_restore|psql .*-f)' "$ST/calls.log" || true; }
tree_sum() { (cd "$1" && find . -type f | sort | while read -r f; do cksum "$f"; done); }
exists() { if [ -e "$1" ]; then echo yes; else echo no; fi; }

echo "window-units"
run "units usage: a value given twice" 2 -- "$SCRIPTS/window-units.sh" stop --home "$HOME_T" --home "$HOME_T" --host h --port 1 --superuser s
run "units usage: unknown option, value not echoed" 2 -- "$SCRIPTS/window-units.sh" start --host VALUE-NOT-ECHOED
check "units usage: value not echoed" "0" "$(grep -c VALUE-NOT-ECHOED "$OUT" || true)"
echo tmux > "$ST/tmux"
run "units stop dry run" 0 -- "$SCRIPTS/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s
check "units stop dry run: no mutating call" "0" "$(calls_mutating)"
check "units stop dry run: tmux kept" "yes" "$(exists "$ST/tmux")"
echo agent-a-channels > "$ST/tmux"
TMUX_VALUE=/tmp/x run "units stop refuses inside tmux" 1 -- "$SCRIPTS/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s --apply
check "units stop refused: no call" "0" "$(calls_mutating)"
run "units stop apply" 0 -- "$SCRIPTS/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s --apply
check "units stop apply: no unit left" "0" "$(wc -l < "$ST/loaded" | tr -d ' ')"
check "units stop apply: tmux gone" "no" "$(exists "$ST/tmux")"
run "units stop again: already stopped" 0 -- "$SCRIPTS/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s --apply
echo "marveen_app	x	1" > "$ST/sessions"
run "units stop: a session left is refused" 1 -- "$SCRIPTS/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s --apply
: > "$ST/sessions"
run "units start: no session, watchdogs not started" 1 -- "$SCRIPTS/window-units.sh" start --home "$HOME_T" --live "$LIVE" --apply
check "units start: no watchdog loaded" "0" "$(grep -c 'watchdog\|keepalive' "$ST/loaded" || true)"
echo agent-a-channels > "$ST/tmux"
run "units start apply" 0 -- "$SCRIPTS/window-units.sh" start --home "$HOME_T" --live "$LIVE" --apply
check "units start apply: five loaded" "5" "$(wc -l < "$ST/loaded" | tr -d ' ')"
mv "$HOME_T/Library/LaunchAgents/com.fixture.dashboard.plist" "$ROOT/dashboard.plist"
run "units start: dashboard plist missing is refused" 1 -- "$SCRIPTS/window-units.sh" start --home "$HOME_T" --live "$LIVE" --apply
mv "$ROOT/dashboard.plist" "$HOME_T/Library/LaunchAgents/com.fixture.dashboard.plist"
# The session name comes from the one MAIN_AGENT_ID line of the live .env: a missing, doubled or malformed line is refused.
mkdir -p "$ROOT/live-none" "$ROOT/live-two" "$ROOT/live-shape"
printf 'OTHER_KEY=/x\n' > "$ROOT/live-none/.env"
printf 'MAIN_AGENT_ID=agent-a\nMAIN_AGENT_ID=agent-b\n' > "$ROOT/live-two/.env"
printf 'MAIN_AGENT_ID=agent a\n' > "$ROOT/live-shape/.env"
run "units start: no MAIN_AGENT_ID line is refused" 1 -- "$SCRIPTS/window-units.sh" start --home "$HOME_T" --live "$ROOT/live-none" --apply
run "units start: two MAIN_AGENT_ID lines are refused" 1 -- "$SCRIPTS/window-units.sh" start --home "$HOME_T" --live "$ROOT/live-two" --apply
run "units start: malformed MAIN_AGENT_ID is refused" 1 -- "$SCRIPTS/window-units.sh" start --home "$HOME_T" --live "$ROOT/live-shape" --apply
echo other-channels > "$ST/tmux"
run "units start: wrong session name is refused" 1 -- "$SCRIPTS/window-units.sh" start --home "$HOME_T" --live "$LIVE" --apply
echo agent-a-channels > "$ST/tmux"
run "units start: dry run with the right session" 0 -- "$SCRIPTS/window-units.sh" start --home "$HOME_T" --live "$LIVE"
rm -f "$ST/tmux"

echo "window-backup"
BA=(--live "$LIVE" --home "$HOME_T" --backup "$BK" --host h --port 5432 --superuser s)
run "record dry run" 0 -- "$SCRIPTS/window-backup.sh" record "${BA[@]}"
check "record dry run: no run folder" "0" "$(ls "$BK" 2>/dev/null | grep -c '^run-' || true)"
run "record apply" 0 -- "$SCRIPTS/window-backup.sh" record "${BA[@]}" --apply
RUN="$BK/$(cat "$BK/current-run")"
check "record apply: schedules has both tasks" "2" "$(wc -l < "$RUN/schedules.txt" | tr -d ' ')"
check "record apply: settings diff kept out of the output" "0" "$(grep -c '"mod"' "$OUT" || true)"
run "backup apply" 0 -- "$SCRIPTS/window-backup.sh" backup "${BA[@]}" --apply
check "backup apply: DONE written" "yes" "$(exists "$RUN/DONE")"
check "backup apply: dump hashed" "yes" "$(exists "$RUN/marveen-window.dump.sha256")"
run "backup again: already done" 0 -- "$SCRIPTS/window-backup.sh" backup "${BA[@]}" --apply
check "backup again: no second dump" "0" "$(grep -c '^pg_dump' "$ST/calls.log" || true)"
python3 -c 'import os,sys,time; t=time.time()-7200; os.utime(sys.argv[1],(t,t))' "$RUN/DONE"
run "backup: a DONE older than 60 minutes is refused" 1 -- "$SCRIPTS/window-backup.sh" backup "${BA[@]}" --apply
echo "BLOCK" > "$ST/state"
mkdir -p "$BK2"
run "record into a second folder" 0 -- "$SCRIPTS/window-backup.sh" record --live "$LIVE" --home "$HOME_T" --backup "$BK2" --host h --port 5432 --superuser s --apply
run "backup refused when the state is not OLD" 1 -- "$SCRIPTS/window-backup.sh" backup --live "$LIVE" --home "$HOME_T" --backup "$BK2" --host h --port 5432 --superuser s --apply
echo "OLD" > "$ST/state"
touch "$ST/fail-pg_dump"
run "backup: a failing dump stops at that step" 1 -- "$SCRIPTS/window-backup.sh" backup --live "$LIVE" --home "$HOME_T" --backup "$BK2" --host h --port 5432 --superuser s --apply
check "backup fail: FAILED step=dump" "1" "$(grep -c 'FAILED step=dump' "$OUT" || true)"
check "backup fail: no DONE" "no" "$(exists "$BK2/$(cat "$BK2/current-run")/DONE")"
check "backup fail: later copy step did not run" "0" "$(grep -c '^pg_dumpall' "$ST/calls.log" || true)"
rm -f "$ST/fail-pg_dump"

echo "window-files"
cp "$LIVE/.env" "$ROOT/env.before"
run "files passfiles dry run" 0 -- "$SCRIPTS/window-files.sh" passfiles --home "$HOME_T"
check "files passfiles dry run: no new file" "no" "$(exists "$HOME_T/.pgpass-fleet-backup")"
run "files passfiles apply" 0 -- "$SCRIPTS/window-files.sh" passfiles --home "$HOME_T" --apply
check "files passfiles: backup role renamed, database kept" "1" "$(grep -c "localhost:5432:\*:fleet_backup:" "$HOME_T/.pgpass-fleet-backup" || true)"
check "files passfiles: drill database renamed" "1" "$(grep -c "localhost:5432:fleet:fleet_drill:" "$HOME_T/.pgpass-fleet-drill" || true)"
check "files passfiles: old files kept" "yes" "$(exists "$HOME_T/.pgpass-marveen-backup")"
check "files passfiles: mode 0600" "600" "$(stat -c %a "$HOME_T/.pgpass-fleet-backup" 2>/dev/null || stat -f %Lp "$HOME_T/.pgpass-fleet-backup")"
run "files passfiles again: already done" 0 -- "$SCRIPTS/window-files.sh" passfiles --home "$HOME_T" --apply
run "files env refused without DONE" 1 -- "$SCRIPTS/window-files.sh" env --live "$LIVE" --home "$HOME_T" --backup "$BK2" --apply
check "files env refused: .env untouched" "0" "$(cmp -s "$ROOT/env.before" "$LIVE/.env"; echo $?)"
run "files env dry run" 0 -- "$SCRIPTS/window-files.sh" env --live "$LIVE" --home "$HOME_T" --backup "$BK"
check "files env dry run: .env untouched" "0" "$(cmp -s "$ROOT/env.before" "$LIVE/.env"; echo $?)"
run "files env apply" 0 -- "$SCRIPTS/window-files.sh" env --live "$LIVE" --home "$HOME_T" --backup "$BK" --apply
check "files env: no MARVEEN_ key left" "0" "$(grep -c '^MARVEEN_' "$LIVE/.env" || true)"
check "files env: MAIN_AGENT_ID line identical" "MAIN_AGENT_ID=agent-a" "$(grep '^MAIN_AGENT_ID=' "$LIVE/.env")"
check "files env: URL role renamed" "1" "$(grep -c 'FLEET_PG_URL=postgres://fleet_app:' "$LIVE/.env" || true)"
run "files env again: already done" 0 -- "$SCRIPTS/window-files.sh" env --live "$LIVE" --home "$HOME_T" --backup "$BK" --apply
echo "edited" >> "$LIVE/.env"
run "files env: an edit since the backup is refused" 1 -- "$SCRIPTS/window-files.sh" env --live "$LIVE" --home "$HOME_T" --backup "$BK" --apply
sed -i.bak '/^edited$/d' "$LIVE/.env" && rm -f "$LIVE/.env.bak"
run "files plists apply" 0 -- "$SCRIPTS/window-files.sh" plists --home "$HOME_T" --backup "$BK" --apply
check "files plists: progress watchdog moved" "no" "$(exists "$HOME_T/Library/LaunchAgents/com.fixture.telegram-progress-watchdog.plist")"
run "files restore apply" 0 -- "$SCRIPTS/window-files.sh" restore --live "$LIVE" --home "$HOME_T" --backup "$BK" --apply
check "files restore: .env byte-identical" "0" "$(cmp -s "$ROOT/env.before" "$LIVE/.env"; echo $?)"
check "files restore: progress watchdog back" "yes" "$(exists "$HOME_T/Library/LaunchAgents/com.fixture.telegram-progress-watchdog.plist")"

echo
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = 0 ]
