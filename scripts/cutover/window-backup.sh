#!/bin/bash
# The backup of the cutover window (plan/fleetward-window-scripts, section 2).
#
#   window-backup.sh record --live DIR --home DIR --backup DIR --host H --port P --superuser U [--apply]
#   window-backup.sh backup --live DIR --home DIR --backup DIR --host H --port P --superuser U [--apply]
#
# record: before the window. Checks the live tree, then writes the files of a new run folder <backup>/run-<stamp>/
# and names it in <backup>/current-run.
# backup: after stop. Dumps and copies into the current run folder; the marker DONE is written last.
# cutover.sh and sequences.sql are read from this script's own folder: the live tree may not have them yet.
# Default is a dry run. Exit 0 done or already done, 1 refused or a step failed, 2 usage.
# No password is read or printed: the backup role's dump uses its passfile through PGPASSFILE (with -w); the superuser
# calls have no -w, so psql may ask for the password.

WIN_NAME="window-backup.sh"
. "$(dirname "$0")/window-lib.sh"
HERE="$(cd "$(dirname "$0")" && pwd)"

[ $# -ge 1 ] || { echo "usage: window-backup.sh record|backup ..." >&2; exit 2; }
SUB="$1"; shift
case "$SUB" in
  record|backup) ;;
  *) echo "usage: window-backup.sh record|backup ..." >&2; exit 2 ;;
esac

WIN_LIVE=""; WIN_HOME=""; WIN_BACKUP=""; WIN_HOST=""; WIN_PORT=""; WIN_SUPERUSER=""
WIN_ALLOWED="live home backup host port superuser"
win_parse "$@"
win_require "$WIN_LIVE" live
win_require "$WIN_HOME" home
win_require "$WIN_BACKUP" backup
win_require "$WIN_HOST" host
win_require "$WIN_PORT" port
win_require "$WIN_SUPERUSER" superuser

LIVE="$WIN_LIVE"
HOME_DIR="$WIN_HOME"
BACKUP="$WIN_BACKUP"
UNITS="dashboard channels channel-watchdog channel-keepalive-probe telegram-progress-watchdog"
RECORD_FILES="old-sha.txt settings-local.diff main-agent.json db-grants.txt db-settings.txt schedules.txt"
RUN_DIR=""

psql_run() {
  psql -X -A -t -v ON_ERROR_STOP=1 -h "$WIN_HOST" -p "$WIN_PORT" -U "$WIN_SUPERUSER" "$@"
}

api_get() {
  bash "$LIVE/scripts/agent-api.sh" --token main GET "$1"
}

agent_id_of() {
  python3 -c 'import json,sys; print(json.load(sys.stdin)["agentId"])'
}

# The run folder named in current-run. Sets RUN_DIR; a missing or malformed name is a failed step.
select_run() {
  [ -f "$BACKUP/current-run" ] || win_fail no-record
  local name
  name="$(cat "$BACKUP/current-run")"
  printf '%s' "$name" | grep -Eq '^run-[0-9]{8}-[0-9]{6}$' || win_fail bad-current-run
  RUN_DIR="$BACKUP/$name"
  [ -d "$RUN_DIR" ] || win_fail no-run-folder
}

# A fresh copy of a live folder at DST inside the run folder DIR. The run's own partial copy is replaced, never nested
# into; the live folder is the source of truth, so a redo copies it again.
copy_dir() {
  local src="$1" dst="$2" dir="$3"
  case "$dst" in "$dir"/*) ;; *) win_fail copy-outside-run ;; esac
  rm -rf "$dst" "$dst.partial"
  cp -Rp "$src" "$dst.partial" || win_fail "copy-$(basename "$dst")"
  mv "$dst.partial" "$dst"
}

# A copy of a file that is kept as it was first saved: an existing saved copy must match the source, else refused.
copy_saved() {
  local src="$1" dst="$2" dir="$3"
  case "$dst" in "$dir"/*) ;; *) win_fail copy-outside-run ;; esac
  if [ -f "$dst" ]; then
    cmp -s "$src" "$dst" || win_fail "saved-differs-$(basename "$dst")"
    return 0
  fi
  cp -p "$src" "$dst.partial" || win_fail "copy-$(basename "$dst")"
  mv "$dst.partial" "$dst"
}

record() {
  win_need_tools git python3 psql

  # Checks first. The branch and the tracked changes of the live checkout.
  local branch dirty
  branch="$(git -C "$LIVE" branch --show-current)"
  [ "$branch" = develop ] || win_fail "live-branch"
  dirty="$(git -C "$LIVE" status --porcelain --untracked-files=no | awk '{print $NF}' | grep -vx '.claude/settings.json' || true)"
  [ -z "$dirty" ] || win_fail "live-tracked-changes"

  # The main agent: the one MAIN_AGENT_ID line of the .env equals the agentId the running app reports.
  local env_id api_json api_id
  env_id="$(win_env_main_id "$LIVE")" || win_fail "main-agent-env-line"
  api_json="$(api_get /api/v1/main-agent)" || win_fail "main-agent-api"
  api_id="$(printf '%s' "$api_json" | agent_id_of)" || win_fail "main-agent-json"
  [ -n "$api_id" ] && [ "$env_id" = "$api_id" ] || win_fail "main-agent-mismatch"
  echo "main agent: $api_id (one MAIN_AGENT_ID line, equal to the app)"

  # The schema: 15 rows, newest version 15.
  local sv
  sv="$(psql_run -d marveen -c "SELECT count(*) || '|' || max(version) FROM schema_version")" || win_fail "schema-connect"
  [ "$sv" = "15|15" ] || win_fail "schema-version"
  echo "schema_version: 15|15"

  local stamp run dir
  stamp="$(date +%Y%m%d-%H%M%S)"
  run="run-$stamp"
  dir="$BACKUP/$run"
  win_plan "new run folder $dir with: $RECORD_FILES; current-run names it"
  if [ "$WIN_APPLY" = 0 ]; then
    win_dry_run_notice
    win_ok "window-backup record"
    return 0
  fi

  [ ! -e "$dir" ] || win_fail run-exists
  mkdir -p "$dir"
  chmod 700 "$dir"

  git -C "$LIVE" rev-parse HEAD > "$dir/old-sha.txt"
  # The diff goes to the file only, never to the output (its content is the settings file).
  git -C "$LIVE" diff -- .claude/settings.json > "$dir/settings-local.diff" || true
  printf '%s\n' "$api_json" > "$dir/main-agent.json"

  # Roles and their memberships are in globals.sql, not here.
  psql_run -d marveen -c "select datname, datacl from pg_database where datname like 'marveen%' order by 1" > "$dir/db-grants.txt" \
    || win_fail "db-grants"
  psql_run -d marveen -c "select * from pg_db_role_setting order by setdatabase, setrole" > "$dir/db-settings.txt" \
    || win_fail "db-settings"

  local sched
  sched="$(api_get /api/v1/schedules)" || win_fail "schedules-api"
  printf '%s' "$sched" | python3 -c '
import json, sys
want = {"nightly-backup", "weekly-restore-drill"}
rows = {t["name"]: t.get("command", "") for t in json.load(sys.stdin) if t.get("name") in want}
missing = want - set(rows)
if missing:
    sys.exit(3)
for name in sorted(rows):
    print(name + "\t" + rows[name].replace("\n", " "))
' > "$dir/schedules.txt" || win_fail "schedule-missing"

  printf '%s\n' "$run" > "$BACKUP/current-run.partial"
  mv "$BACKUP/current-run.partial" "$BACKUP/current-run"
  echo "record: $dir"
  win_ok "window-backup record"
}

backup() {
  win_need_tools psql pg_dump pg_restore pg_dumpall tmux shasum python3
  select_run
  local dir="$RUN_DIR" f
  for f in $RECORD_FILES; do
    [ -f "$dir/$f" ] || win_fail "no-record-file"
  done

  # The database is still the old one, with no blocker, and the .env is still the old one.
  # Both streams of the preflight are read here and never printed: only the checks below report on them.
  local status=0 out
  out="$(bash "$HERE/cutover.sh" preflight --host "$WIN_HOST" --port "$WIN_PORT" --database marveen --superuser "$WIN_SUPERUSER" 2>&1)" || status=$?
  [ "$status" = 0 ] || win_fail "preflight"
  printf '%s\n' "$out" | grep -q '^state: OLD$' || win_fail "preflight-state"
  if printf '%s\n' "$out" | grep -q '^BLOCKER: '; then win_fail "preflight-blocker"; fi
  echo "preflight: state OLD, no blocker"

  grep -qE '^(export )?MARVEEN_' "$LIVE/.env" || win_fail "env-already-new"
  if tmux ls >/dev/null 2>&1; then win_fail "tmux-running"; fi

  # DONE: a recent one means the dump is already there; an old one means the run has to be recorded again.
  if [ -f "$dir/DONE" ]; then
    local age
    age="$(win_age_minutes "$dir/DONE")"
    if [ "$age" -ge 60 ]; then win_fail "done-too-old"; fi
    (cd "$dir" && shasum -a 256 -c marveen-window.dump.sha256 >/dev/null) || win_fail "dump-hash"
    echo "already done: $dir"
    win_ok "window-backup backup"
    return 0
  fi

  win_plan "pg_dump -Fc of the old database into $dir/marveen-window.dump (via .partial, listed with pg_restore -l, hashed)"
  win_plan "pg_dumpall --globals-only --no-role-passwords (superuser) into $dir/globals.sql"
  win_plan "copy store agents dist; env.old; settings.json; plists/; passfiles/; sequences-before.txt; DONE last"
  if [ "$WIN_APPLY" = 0 ]; then
    win_dry_run_notice
    win_ok "window-backup backup"
    return 0
  fi

  local pgpass="$HOME_DIR/.pgpass-marveen-backup"
  [ -f "$pgpass" ] || win_fail "backup-passfile"

  PGPASSFILE="$pgpass" pg_dump -w -Fc -h "$WIN_HOST" -p "$WIN_PORT" -U marveen_backup -d marveen -f "$dir/marveen-window.dump.partial" \
    || win_fail dump
  pg_restore -l "$dir/marveen-window.dump.partial" >/dev/null || win_fail dump-list
  mv "$dir/marveen-window.dump.partial" "$dir/marveen-window.dump"
  (cd "$dir" && shasum -a 256 marveen-window.dump > marveen-window.dump.sha256)

  pg_dumpall --globals-only --no-role-passwords -h "$WIN_HOST" -p "$WIN_PORT" -U "$WIN_SUPERUSER" > "$dir/globals.sql.partial" \
    || win_fail globals
  mv "$dir/globals.sql.partial" "$dir/globals.sql"

  local d
  for d in store agents dist; do
    [ -e "$LIVE/$d" ] || win_fail "copy-$d-missing"
    copy_dir "$LIVE/$d" "$dir/$d" "$dir"
  done
  copy_saved "$LIVE/.env" "$dir/env.old" "$dir"
  copy_saved "$LIVE/.claude/settings.json" "$dir/settings.json" "$dir"

  mkdir -p "$dir/plists" "$dir/passfiles"
  local u
  for u in $UNITS; do
    copy_saved "$HOME_DIR/Library/LaunchAgents/${WIN_LABEL_PREFIX}.$u.plist" "$dir/plists/${WIN_LABEL_PREFIX}.$u.plist" "$dir"
  done
  copy_saved "$pgpass" "$dir/passfiles/$(basename "$pgpass")" "$dir"
  if [ -f "$HOME_DIR/.pgpass-marveen-drill" ]; then
    copy_saved "$HOME_DIR/.pgpass-marveen-drill" "$dir/passfiles/$(basename "$HOME_DIR/.pgpass-marveen-drill")" "$dir"
  else
    win_note "no drill passfile: not copied"
  fi

  psql_run -d marveen -f "$HERE/sequences.sql" > "$dir/sequences-before.txt" || win_fail sequences
  [ -s "$dir/sequences-before.txt" ] || win_fail sequences-empty

  printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$dir/DONE"
  echo "backup: $dir"
  win_ok "window-backup backup"
}

case "$SUB" in
  record) record ;;
  backup) backup ;;
esac
