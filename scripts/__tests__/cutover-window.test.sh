#!/bin/bash
# Cells for the three window scripts (scripts/cutover/window-units.sh, window-backup.sh, window-files.sh).
# Everything runs on made-up folders (mktemp -d): a fake live checkout WITHOUT scripts/cutover (as on develop), a fake
# HOME, a fake backup folder, and a kit folder with copies of the window scripts plus a fake cutover.sh and
# sequences.sql beside them. Every external tool the scripts call is a stub on PATH that logs its call. No live tool,
# no live folder and no real passfile is touched. The secret marker must never reach stdout or stderr.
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
LIVE="$ROOT/live"; HOME_T="$ROOT/home"; BK="$ROOT/backup"; BK2="$ROOT/bk2"; BK3="$ROOT/bk-empty"
STUBS="$ROOT/stubs"; ST="$ROOT/state"; KIT="$ROOT/kit/scripts/cutover"
export ST
# A private TMPDIR: a dry run must leave nothing in it, and a run must leave nothing behind (R11).
mkdir -p "$ROOT/tmpdir"
tmp_files() { find "$ROOT/tmpdir" -type f | wc -l | tr -d ' '; }
mkdir -p "$STUBS" "$ST" "$HOME_T/Library/LaunchAgents" "$LIVE/.claude" "$LIVE/store" "$LIVE/dist" \
  "$LIVE/agents/agent-a" "$LIVE/agents/agent-b" "$LIVE/scripts" "$BK" "$BK2" "$BK3" "$KIT"

# The kit: the window scripts as they are, beside a fake cutover.sh and sequences.sql (the live tree has neither).
cp "$SCRIPTS"/window-*.sh "$KIT/"
cat > "$KIT/cutover.sh" <<'EOF'
#!/bin/bash
echo "state: $(cat "$ST/state" 2>/dev/null || echo OLD)"
echo "PREFLIGHT-NOISE" >&2
if [ -f "$ST/blocker-stderr" ]; then echo "BLOCKER: fake" >&2; fi
EOF
echo "select 1;" > "$KIT/sequences.sql"
chmod 755 "$KIT"/*.sh
echo OLD > "$ST/state"

# The fake live tree: an API stub, and a git checkout on develop whose settings file is the only tracked change.
cat > "$LIVE/scripts/agent-api.sh" <<'EOF'
#!/bin/bash
case "$*" in
  *main-agent*) echo '{"agentId":"agent-a"}' ;;
  *schedules*) echo '[{"name":"nightly-backup","command":"backup.sh"},{"name":"weekly-restore-drill","command":"pg-restore-drill.sh"}]' ;;
esac
EOF
chmod 755 "$LIVE/scripts/agent-api.sh"
( cd "$LIVE" && git init -q -b develop && git config user.email t@example.invalid && git config user.name t \
  && echo "{}" > .claude/settings.json && echo x > README && git add -A && git commit -q -m init \
  && echo "{\"mod\":1}" > .claude/settings.json ) >/dev/null 2>&1
printf 'MAIN_AGENT_ID=agent-a\nMARVEEN_PG_URL=postgres://marveen_app:%s@127.0.0.1:5432/marveen\nMARVEEN_STORE_DIR=/x\n' "$MARK" > "$LIVE/.env"
printf 'MARVEEN_PG_URL=postgres://marveen_app:%s@127.0.0.1:5432/marveen\n' "$MARK" > "$LIVE/agents/agent-a/.env"
printf 'MARVEEN_PG_URL=postgres://marveen_app:%s@127.0.0.1:5432/marveen\n' "$MARK" > "$LIVE/agents/agent-b/.env"
check "setup: the live tree has no scripts/cutover folder" "no" "$([ -e "$LIVE/scripts/cutover" ] && echo yes || echo no)"

# The fake HOME: passfiles with the old names (the backup line names the database marveen, which must become *).
printf '# a comment\nlocalhost:5432:marveen:marveen_backup:%s\n' "$MARK" > "$HOME_T/.pgpass-marveen-backup"
printf 'localhost:5432:marveen:marveen_drill:%s\n' "$MARK" > "$HOME_T/.pgpass-marveen-drill"
chmod 600 "$HOME_T/.pgpass-marveen-backup" "$HOME_T/.pgpass-marveen-drill"
UNITS="dashboard channels channel-watchdog channel-keepalive-probe telegram-progress-watchdog"
for u in $UNITS; do
  printf '<plist><string>MARVEEN_STORE_DIR</string><string>%s</string></plist>\n' "$MARK" > "$HOME_T/Library/LaunchAgents/com.fixture.$u.plist"
  echo "com.fixture.$u" >> "$ST/loaded"
done

# The stubs. Each one logs "<name> <args>" to calls.log first.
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
# mktemp is logged (and still run), so a dry run that creates any temp file shows in calls.log while it runs (R11).
REAL_MKTEMP="$(command -v mktemp)"
mkstub mktemp <<EOF
exec "$REAL_MKTEMP" "\$@"
EOF
REAL_SHA="$(command -v shasum || command -v sha256sum)"
if [ "$(basename "$REAL_SHA")" = shasum ]; then SHA_BODY='exec "'"$REAL_SHA"'" "$@"'; else SHA_BODY='[ "$1" = -a ] && shift 2; exec "'"$REAL_SHA"'" "$@"'; fi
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
[ ! -f "$ST/fail-pg_dumpall" ] || exit 1
echo "-- globals"
EOF
mkstub psql <<'EOF'
case "$*" in
  *pg_stat_activity*)
    c="$(cat "$ST/sess-count" 2>/dev/null || echo 0)"
    if [ "$c" -gt 0 ]; then echo $((c - 1)) > "$ST/sess-count"; echo "marveen_app|x|1"; else cat "$ST/sessions" 2>/dev/null || true; fi ;;
  *schema_version*) echo "15|15" ;;
  *pg_database*) echo "row" ;;
  *pg_db_role_setting*) echo "row" ;;
  *sequences*) [ ! -f "$ST/fail-sequences" ] && echo "seq 1" ;;
esac
EOF

# Every stub on PATH is the stub and not a real tool (the list the scripts call).
for t in launchctl psql tmux pg_dump pg_restore pg_dumpall crontab shasum plutil sleep; do
  p="$(PATH="$STUBS:/usr/bin:/bin" command -v "$t" || true)"
  case "$p" in "$STUBS"/*) ;; *) echo "guard: $t resolves to $p, not the stub"; exit 1 ;; esac
done

OUT="$ROOT/out.txt"
# run NAME RC -- COMMAND...: a clean environment, the stubs first on PATH, the test's HOME and state folder.
run() {
  local name="$1" want="$2"; shift 3
  : > "$ST/calls.log"
  env -i PATH="$STUBS:/usr/bin:/bin" HOME="$HOME_T" ST="$ST" TMPDIR="$ROOT/tmpdir" WIN_LABEL_PREFIX=com.fixture TMUX="${TMUX_VALUE:-}" bash "$@" > "$OUT" 2>&1
  local rc=$?
  check "$name: exit" "$want" "$rc"
  if grep -q "$MARK" "$OUT"; then fail "$name: secret marker printed"; else pass "$name: no secret in output"; fi
}
calls_mutating() { grep -Ec '^(launchctl (bootout|bootstrap)|tmux kill-server|pg_dump|pg_dumpall|pg_restore|psql .*-f)' "$ST/calls.log" || true; }
# A listing of the files of a folder with their checksums; the git folder is left out (git may refresh its index).
tree_of() { (cd "$1" && find . -type f -not -path './.git/*' | sort | while read -r f; do cksum "$f"; done); }
exists() { if [ -e "$1" ]; then echo yes; else echo no; fi; }

echo "window-units"
run "units usage: a value given twice" 2 -- "$SCRIPTS/window-units.sh" stop --home "$HOME_T" --home "$HOME_T" --host h --port 1 --superuser s
run "units usage: unknown option, value not echoed" 2 -- "$SCRIPTS/window-units.sh" start --host VALUE-NOT-ECHOED
check "units usage: value not echoed" "0" "$(grep -c VALUE-NOT-ECHOED "$OUT" || true)"
echo agent-a-channels > "$ST/tmux"
before="$(tree_of "$HOME_T")"
run "units stop dry run" 0 -- "$KIT/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s
check "units stop dry run: no mutating call" "0" "$(calls_mutating)"
check "units stop dry run: tmux kept" "yes" "$(exists "$ST/tmux")"
check "units stop dry run: home tree unchanged" "$before" "$(tree_of "$HOME_T")"
TMUX_VALUE=/tmp/x run "units stop refuses inside tmux" 1 -- "$KIT/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s --apply
check "units stop refused: no call" "0" "$(calls_mutating)"
echo "marveen_app|x|1" > "$ST/sessions"
run "units stop: a session left is refused after the retries" 1 -- "$KIT/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s --apply
check "units stop: FAILED step printed" "1" "$(grep -c 'FAILED step=verify-db-sessions' "$OUT" || true)"
check "units stop: retried 9 times before it failed" "9" "$(grep -c '^sleep' "$ST/calls.log" || true)"
: > "$ST/sessions"
echo 2 > "$ST/sess-count"
run "units stop: a session that closes late is allowed" 0 -- "$KIT/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s --apply
check "units stop late close: sleeps before the pass" "yes" "$([ "$(grep -c '^sleep' "$ST/calls.log")" -ge 2 ] && echo yes || echo no)"
check "units stop apply: no unit left" "0" "$(wc -l < "$ST/loaded" | tr -d ' ')"
check "units stop apply: tmux gone" "no" "$(exists "$ST/tmux")"
run "units stop again: already stopped" 0 -- "$KIT/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s --apply

run "units start: no tmux session, watchdogs not started" 1 -- "$KIT/window-units.sh" start --home "$HOME_T" --live "$LIVE" --apply
check "units start: FAILED step=tmux-wait" "1" "$(grep -c 'FAILED step=tmux-wait' "$OUT" || true)"
check "units start: no watchdog loaded" "0" "$(grep -c 'watchdog\|keepalive' "$ST/loaded" || true)"
echo agent-a-channels > "$ST/tmux"
run "units start apply" 0 -- "$KIT/window-units.sh" start --home "$HOME_T" --live "$LIVE" --apply
check "units start apply: five loaded" "5" "$(wc -l < "$ST/loaded" | tr -d ' ')"
run "units start again: already loaded" 0 -- "$KIT/window-units.sh" start --home "$HOME_T" --live "$LIVE" --apply

mv "$HOME_T/Library/LaunchAgents/com.fixture.dashboard.plist" "$ROOT/dashboard.plist"
run "units start: dashboard plist missing is refused" 1 -- "$KIT/window-units.sh" start --home "$HOME_T" --live "$LIVE" --apply
mv "$ROOT/dashboard.plist" "$HOME_T/Library/LaunchAgents/com.fixture.dashboard.plist"

# The session name comes from the one MAIN_AGENT_ID line of the live .env: a missing, doubled or malformed line is refused.
mkdir -p "$ROOT/live-none" "$ROOT/live-two" "$ROOT/live-shape"
printf 'OTHER_KEY=/x\n' > "$ROOT/live-none/.env"
printf 'MAIN_AGENT_ID=agent-a\nMAIN_AGENT_ID=agent-b\n' > "$ROOT/live-two/.env"
printf 'MAIN_AGENT_ID=agent a\n' > "$ROOT/live-shape/.env"
run "units start: no MAIN_AGENT_ID line is refused" 1 -- "$KIT/window-units.sh" start --home "$HOME_T" --live "$ROOT/live-none" --apply
run "units start: two MAIN_AGENT_ID lines are refused" 1 -- "$KIT/window-units.sh" start --home "$HOME_T" --live "$ROOT/live-two" --apply
run "units start: malformed MAIN_AGENT_ID is refused" 1 -- "$KIT/window-units.sh" start --home "$HOME_T" --live "$ROOT/live-shape" --apply
echo other-channels > "$ST/tmux"
run "units start: wrong session name is refused" 1 -- "$KIT/window-units.sh" start --home "$HOME_T" --live "$LIVE" --apply
echo agent-a-channels > "$ST/tmux"
before="$(tree_of "$HOME_T")"
run "units start: dry run with the right session" 0 -- "$KIT/window-units.sh" start --home "$HOME_T" --live "$LIVE"
check "units start dry run: home tree unchanged" "$before" "$(tree_of "$HOME_T")"
rm -f "$ST/tmux"

# R6: a missing tool is a failed step, not an empty server list. PATH holds the scripts' tools, but no tmux.
PB="$ROOT/partial-bin"; mkdir -p "$PB"
for t in bash grep sed awk cat cmp cp mv rm mkdir chmod date dirname basename python3 git id tr mktemp ls wc head env; do
  p="$(command -v "$t" 2>/dev/null || true)"
  if [ -n "$p" ]; then ln -sf "$p" "$PB/$t"; fi
done
for t in launchctl psql crontab sleep plutil shasum pg_dump pg_restore pg_dumpall; do ln -sf "$STUBS/$t" "$PB/$t"; done
env -i PATH="$PB" HOME="$HOME_T" ST="$ST" bash "$KIT/window-units.sh" stop --home "$HOME_T" --host h --port 5432 --superuser s --apply > "$OUT" 2>&1
check "units stop without tmux: exit 1" "1" "$?"
check "units stop without tmux: FAILED step=tool-tmux" "1" "$(grep -c 'FAILED step=tool-tmux' "$OUT" || true)"

echo "window-backup"
BA=(--live "$LIVE" --home "$HOME_T" --backup "$BK" --host h --port 5432 --superuser s)
before="$(tree_of "$BK")"
run "record dry run" 0 -- "$KIT/window-backup.sh" record "${BA[@]}"
check "record dry run: backup folder unchanged" "$before" "$(tree_of "$BK")"
check "record dry run: no run folder" "0" "$(ls "$BK" 2>/dev/null | grep -c '^run-' || true)"
run "record apply" 0 -- "$KIT/window-backup.sh" record "${BA[@]}" --apply
RUN="$BK/$(cat "$BK/current-run")"
check "record apply: schedules has both tasks" "2" "$(wc -l < "$RUN/schedules.txt" | tr -d ' ')"
check "record apply: settings diff kept out of the output" "0" "$(grep -c '"mod"' "$OUT" || true)"
before="$(tree_of "$BK")"
run "backup dry run" 0 -- "$KIT/window-backup.sh" backup "${BA[@]}"
check "backup dry run: backup folder unchanged" "$before" "$(tree_of "$BK")"
check "backup dry run: no mutating call" "0" "$(calls_mutating)"
run "backup apply" 0 -- "$KIT/window-backup.sh" backup "${BA[@]}" --apply
check "backup apply: DONE written" "yes" "$(exists "$RUN/DONE")"
check "backup apply: dump hashed" "yes" "$(exists "$RUN/marveen-window.dump.sha256")"
check "backup apply: preflight output is not printed (R12)" "0" "$(grep -c PREFLIGHT-NOISE "$OUT" || true)"
check "backup apply: superuser pg_dumpall without -w" "1" "$(grep -c 'pg_dumpall --globals-only.* -U s$' "$ST/calls.log" || true)"
check "backup apply: backup role dump with -w" "1" "$(grep -c '^pg_dump -w ' "$ST/calls.log" || true)"
before="$(tree_of "$BK")"
run "backup again: already done" 0 -- "$KIT/window-backup.sh" backup "${BA[@]}" --apply
check "backup again: no second dump" "0" "$(grep -c '^pg_dump' "$ST/calls.log" || true)"
check "backup again: backup folder unchanged" "$before" "$(tree_of "$BK")"
touch -t 202001010000 "$RUN/DONE"
run "backup: a DONE older than 60 minutes is refused" 1 -- "$KIT/window-backup.sh" backup "${BA[@]}" --apply
check "backup old DONE: FAILED step=done-too-old" "1" "$(grep -c 'FAILED step=done-too-old' "$OUT" || true)"
touch "$RUN/DONE"

echo "window-backup: refusals and the redo"
echo "BLOCK" > "$ST/state"
mkdir -p "$BK2"
run "record into a second folder" 0 -- "$KIT/window-backup.sh" record --live "$LIVE" --home "$HOME_T" --backup "$BK2" --host h --port 5432 --superuser s --apply
run "backup refused when the state is not OLD" 1 -- "$KIT/window-backup.sh" backup --live "$LIVE" --home "$HOME_T" --backup "$BK2" --host h --port 5432 --superuser s --apply
echo OLD > "$ST/state"
touch "$ST/blocker-stderr"
run "backup refused when BLOCKER comes on the preflight's stderr" 1 -- "$KIT/window-backup.sh" backup --live "$LIVE" --home "$HOME_T" --backup "$BK2" --host h --port 5432 --superuser s --apply
check "backup stderr BLOCKER: FAILED step=preflight-blocker" "1" "$(grep -c 'FAILED step=preflight-blocker' "$OUT" || true)"
check "backup stderr BLOCKER: the line is not printed (R12)" "0" "$(grep -c 'BLOCKER' "$OUT" || true)"
rm -f "$ST/blocker-stderr"
BK2_ARGS=(--live "$LIVE" --home "$HOME_T" --backup "$BK2" --host h --port 5432 --superuser s)
touch "$ST/fail-pg_dump"
run "backup: a failing dump stops at that step" 1 -- "$KIT/window-backup.sh" backup "${BK2_ARGS[@]}" --apply
check "backup fail dump: FAILED step=dump" "1" "$(grep -c 'FAILED step=dump' "$OUT" || true)"
check "backup fail dump: no later copy step ran" "0" "$(grep -c '^pg_dumpall' "$ST/calls.log" || true)"
rm -f "$ST/fail-pg_dump"
touch "$ST/fail-sequences"
run "backup: a failing step after the copies" 1 -- "$KIT/window-backup.sh" backup "${BK2_ARGS[@]}" --apply
check "backup fail sequences: FAILED step=sequences" "1" "$(grep -c 'FAILED step=sequences' "$OUT" || true)"
BK2_RUN="$BK2/$(cat "$BK2/current-run")"
check "backup fail sequences: copy made" "yes" "$(exists "$BK2_RUN/store")"
check "backup fail sequences: no DONE" "no" "$(exists "$BK2_RUN/DONE")"
rm -f "$ST/fail-sequences"
run "backup redo after the failure" 0 -- "$KIT/window-backup.sh" backup "${BK2_ARGS[@]}" --apply
check "backup redo: no nested store/store copy (R4)" "no" "$(exists "$BK2_RUN/store/store")"
check "backup redo: no nested store/store.partial copy (R4)" "no" "$(exists "$BK2_RUN/store/store.partial")"
check "backup redo: store copy in place" "yes" "$(exists "$BK2_RUN/store")"

run "plists with no record: refused with its FAILED line (R2)" 1 -- "$SCRIPTS/window-files.sh" plists --home "$HOME_T" --backup "$BK3" --apply
check "plists no record: FAILED step=no-current-run printed" "1" "$(grep -c 'FAILED step=no-current-run' "$OUT" || true)"

echo "window-files"
cp "$LIVE/.env" "$ROOT/env.before"
cp "$LIVE/agents/agent-b/.env" "$ROOT/env-b.before"
before="$(tree_of "$HOME_T")"
run "files passfiles dry run" 0 -- "$SCRIPTS/window-files.sh" passfiles --home "$HOME_T"
check "files passfiles dry run: home tree unchanged" "$before" "$(tree_of "$HOME_T")"
check "files passfiles dry run: no temp file (R11)" "0" "$(tmp_files)"
check "files passfiles dry run: no mktemp call (R11)" "0" "$(grep -c '^mktemp' "$ST/calls.log" || true)"
run "files passfiles apply" 0 -- "$SCRIPTS/window-files.sh" passfiles --home "$HOME_T" --apply
check "files passfiles: backup database is *, role renamed (R7)" "1" "$(grep -c "localhost:5432:\*:fleet_backup:" "$HOME_T/.pgpass-fleet-backup" || true)"
check "files passfiles: comment kept" "1" "$(grep -c '# a comment' "$HOME_T/.pgpass-fleet-backup" || true)"
check "files passfiles: drill database renamed" "1" "$(grep -c "localhost:5432:fleet:fleet_drill:" "$HOME_T/.pgpass-fleet-drill" || true)"
check "files passfiles: old files kept" "yes" "$(exists "$HOME_T/.pgpass-marveen-backup")"
check "files passfiles: mode 0600" "600" "$(stat -c %a "$HOME_T/.pgpass-fleet-backup" 2>/dev/null || stat -f %Lp "$HOME_T/.pgpass-fleet-backup")"
before="$(tree_of "$HOME_T")"
run "files passfiles again: already done" 0 -- "$SCRIPTS/window-files.sh" passfiles --home "$HOME_T" --apply
check "files passfiles again: home tree unchanged" "$before" "$(tree_of "$HOME_T")"

run "files env refused without a backup" 1 -- "$SCRIPTS/window-files.sh" env --live "$LIVE" --home "$HOME_T" --backup "$BK3" --apply
check "files env refused: .env untouched" "0" "$(cmp -s "$ROOT/env.before" "$LIVE/.env"; echo $?)"
before="$(tree_of "$LIVE")"
run "files env dry run" 0 -- "$SCRIPTS/window-files.sh" env --live "$LIVE" --home "$HOME_T" --backup "$BK"
check "files env dry run: live tree unchanged" "$before" "$(tree_of "$LIVE")"
check "files env dry run: no temp file (R11)" "0" "$(tmp_files)"
check "files env dry run: no mktemp call (R11)" "0" "$(grep -c '^mktemp' "$ST/calls.log" || true)"

# R5: the third file (agent-b) differs from its saved original. Nothing may be written, not even the first two files.
echo "edited" >> "$LIVE/agents/agent-b/.env"
run "files env: a later file that differs is refused before any write" 1 -- "$SCRIPTS/window-files.sh" env --live "$LIVE" --home "$HOME_T" --backup "$BK" --apply
check "files env refused: FAILED step names agent-b" "1" "$(grep -c 'FAILED step=env-differs-from-original-agents/agent-b/.env' "$OUT" || true)"
check "files env refused (R5): .env untouched" "0" "$(cmp -s "$ROOT/env.before" "$LIVE/.env"; echo $?)"
check "files env refused (R5): agent-a untouched" "1" "$(grep -c 'MARVEEN_PG_URL' "$LIVE/agents/agent-a/.env" || true)"
check "files env refused (R5): no FLEET_ key written" "0" "$(grep -c 'FLEET_' "$LIVE/.env" || true)"
grep -v '^edited$' "$LIVE/agents/agent-b/.env" > "$ROOT/b.tmp" && cp "$ROOT/b.tmp" "$LIVE/agents/agent-b/.env"
check "files env refused: agent-b is back to its first state" "0" "$(cmp -s "$ROOT/env-b.before" "$LIVE/agents/agent-b/.env"; echo $?)"

run "files env apply" 0 -- "$SCRIPTS/window-files.sh" env --live "$LIVE" --home "$HOME_T" --backup "$BK" --apply
check "files env: no MARVEEN_ key left" "0" "$(grep -c '^MARVEEN_' "$LIVE/.env" || true)"
check "files env: MAIN_AGENT_ID line identical" "MAIN_AGENT_ID=agent-a" "$(grep '^MAIN_AGENT_ID=' "$LIVE/.env")"
check "files env: URL role renamed" "1" "$(grep -c 'FLEET_PG_URL=postgres://fleet_app:' "$LIVE/.env" || true)"
check "files env: summary prints host, user and database for each of the three files" "3" "$(grep -c 'host=127.0.0.1:5432 user=fleet_app db=fleet' "$OUT" || true)"
check "files env: agent-b converted too" "1" "$(grep -c 'FLEET_PG_URL=postgres://fleet_app:' "$LIVE/agents/agent-b/.env" || true)"
before="$(tree_of "$LIVE")"
run "files env again: already done" 0 -- "$SCRIPTS/window-files.sh" env --live "$LIVE" --home "$HOME_T" --backup "$BK" --apply
check "files env again: live tree unchanged" "$before" "$(tree_of "$LIVE")"

run "files plists apply" 0 -- "$SCRIPTS/window-files.sh" plists --home "$HOME_T" --backup "$BK" --apply
check "files plists: progress watchdog moved" "no" "$(exists "$HOME_T/Library/LaunchAgents/com.fixture.telegram-progress-watchdog.plist")"
check "files plists: other plist renamed" "1" "$(grep -c 'FLEET_STORE_DIR' "$HOME_T/Library/LaunchAgents/com.fixture.dashboard.plist" || true)"
before="$(tree_of "$HOME_T")"
run "files plists again: already done" 0 -- "$SCRIPTS/window-files.sh" plists --home "$HOME_T" --backup "$BK" --apply
check "files plists again: home tree unchanged" "$before" "$(tree_of "$HOME_T")"

run "files restore apply" 0 -- "$SCRIPTS/window-files.sh" restore --live "$LIVE" --home "$HOME_T" --backup "$BK" --apply
check "files restore: .env byte-identical" "0" "$(cmp -s "$ROOT/env.before" "$LIVE/.env"; echo $?)"
check "files restore: agent-b env byte-identical" "0" "$(cmp -s "$ROOT/env-b.before" "$LIVE/agents/agent-b/.env"; echo $?)"
check "files restore: progress watchdog back" "yes" "$(exists "$HOME_T/Library/LaunchAgents/com.fixture.telegram-progress-watchdog.plist")"

echo "window-backup: a new record without a backup is not restorable (R3)"
sleep 1
run "record again (second run folder)" 0 -- "$KIT/window-backup.sh" record "${BA[@]}" --apply
run "restore after a record without a backup is refused" 1 -- "$SCRIPTS/window-files.sh" restore --live "$LIVE" --home "$HOME_T" --backup "$BK" --apply
check "restore refused: no OK line" "0" "$(grep -c '^OK ' "$OUT" || true)"
check "restore refused: FAILED step=no-done-marker" "1" "$(grep -c 'FAILED step=no-done-marker' "$OUT" || true)"

echo "window-files: a password with @ is refused and not printed"
mkdir -p "$ROOT/live-at" "$ROOT/bk-at/run-20200101-000000"
printf 'MARVEEN_PG_URL=postgres://marveen_app:%s@x@127.0.0.1:5432/marveen\n' "$MARK" > "$ROOT/live-at/.env"
cp "$ROOT/live-at/.env" "$ROOT/bk-at/run-20200101-000000/env.old"
echo run-20200101-000000 > "$ROOT/bk-at/current-run"
: > "$ROOT/bk-at/run-20200101-000000/DONE"
before="$(tree_of "$ROOT/live-at")"
run "files env: a PG password with @ is converted and its rest is not printed (S1)" 0 -- "$SCRIPTS/window-files.sh" env --live "$ROOT/live-at" --home "$HOME_T" --backup "$ROOT/bk-at" --apply
check "files env @: summary prints the host, user and database" "1" "$(grep -c 'host=127.0.0.1:5432 user=fleet_app db=fleet' "$OUT" || true)"
check "files env @: password kept, role and database renamed" "1" "$(grep -c "fleet_app:${MARK}@x@127.0.0.1:5432/fleet" "$ROOT/live-at/.env" || true)"
check "files env @: no password fragment printed" "0" "$(grep -c '@x' "$OUT" || true)"

echo
check "no temp file is left in TMPDIR at the end (R11)" "0" "$(tmp_files)"
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = 0 ]
