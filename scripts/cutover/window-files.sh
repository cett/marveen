#!/bin/bash
# The file changes of the cutover window (plan/fleetward-window-scripts, section 3).
#
#   window-files.sh passfiles --home DIR [--apply]
#   window-files.sh env       --live DIR --home DIR --backup DIR [--apply]
#   window-files.sh plists    --home DIR --backup DIR [--apply]
#   window-files.sh restore   --live DIR --home DIR --backup DIR [--apply]
#
# Only the owner runs this on the live machine. Default is a dry run. The script never prints a line of a passfile,
# an env file or a plist: key names, role names, host, database and counts only. A file is replaced through a temp
# file in the same folder and mv. Exit 0 done or already done, 1 refused or a step failed, 2 usage.

WIN_NAME="window-files.sh"
. "$(dirname "$0")/window-lib.sh"

[ $# -ge 1 ] || { echo "usage: window-files.sh passfiles|env|plists|restore ..." >&2; exit 2; }
SUB="$1"; shift
case "$SUB" in
  passfiles) WIN_ALLOWED="home" ;;
  env) WIN_ALLOWED="live home backup" ;;
  plists) WIN_ALLOWED="home backup" ;;
  restore) WIN_ALLOWED="live home backup" ;;
  *) echo "usage: window-files.sh passfiles|env|plists|restore ..." >&2; exit 2 ;;
esac

WIN_LIVE=""; WIN_HOME=""; WIN_BACKUP=""
win_parse "$@"
win_require "$WIN_HOME" home
HOME_DIR="$WIN_HOME"
LIVE="$WIN_LIVE"
BACKUP="$WIN_BACKUP"
UNITS="dashboard channels channel-watchdog channel-keepalive-probe telegram-progress-watchdog"

# The current run folder, with DONE (the backup is complete) required by env and plists.
current_run_dir() {
  [ -n "$BACKUP" ] || win_fail no-backup-dir
  [ -f "$BACKUP/current-run" ] || win_fail no-current-run
  printf '%s/%s' "$BACKUP" "$(cat "$BACKUP/current-run")"
}

need_done() {
  local dir
  dir="$(current_run_dir)"
  [ -f "$dir/DONE" ] || win_fail no-done-marker
  printf '%s' "$dir"
}

# passfiles: the backup and drill passfiles of the new names, from the old ones. Transform in python, one process.
passfiles() {
  local src_backup="$HOME_DIR/.pgpass-marveen-backup" dst_backup="$HOME_DIR/.pgpass-fleet-backup"
  local src_drill="$HOME_DIR/.pgpass-marveen-drill" dst_drill="$HOME_DIR/.pgpass-fleet-drill"
  [ -f "$src_backup" ] || win_fail no-old-backup-passfile

  local pair
  for pair in "backup:$src_backup:$dst_backup" "drill:$src_drill:$dst_drill"; do
    local kind src dst
    kind="${pair%%:*}"; rest="${pair#*:}"; src="${rest%%:*}"; dst="${rest#*:}"
    if [ ! -f "$src" ]; then
      if [ "$kind" = drill ]; then win_note "no drill passfile: nothing to write"; continue; fi
      win_fail no-old-backup-passfile
    fi
    local tmp="$(dirname "$dst")/.$(basename "$dst").new.$$"
    if ! python3 - "$src" "$tmp" "$kind" <<'PY'
import re, sys
src, dst, kind = sys.argv[1], sys.argv[2], sys.argv[3]
out = []
for line in open(src, encoding="utf-8", newline=""):
    body = line.rstrip("\r\n")
    end = line[len(body):]
    if body.strip() == "" or body.lstrip().startswith("#"):
        out.append(line)
        continue
    fields = body.split(":", 4)
    if len(fields) != 5:
        sys.exit(3)
    head = ":".join(fields[:4])
    if "\\" in head:
        sys.exit(4)
    host, port, database, user, password = fields
    if not re.fullmatch(r"marveen_[a-z]+", user):
        sys.exit(5)
    user = "fleet_" + user[len("marveen_"):]
    if kind == "drill" and database != "*":
        if database != "marveen":
            sys.exit(6)
        database = "fleet"
    out.append(":".join([host, port, database, user, password]) + end)
with open(dst, "w", encoding="utf-8", newline="") as f:
    f.writelines(out)
PY
    then
      echo "refused: $kind passfile does not match the rule" ; rm -f "$tmp"; win_fail "passfile-$kind"
    fi
    if [ -f "$dst" ]; then
      if cmp -s "$tmp" "$dst"; then
        rm -f "$tmp"; echo "already done: $kind passfile"; continue
      fi
      rm -f "$tmp"; win_fail "passfile-$kind-exists-differs"
    fi
    win_plan "write $(basename "$dst") (mode 0600) from $(basename "$src")"
    if [ "$WIN_APPLY" = 1 ]; then
      chmod 600 "$tmp"; mv "$tmp" "$dst"
    else
      rm -f "$tmp"
    fi
  done
  win_dry_run_notice
  win_ok "window-files passfiles"
}

# The env rename: MARVEEN_ keys to FLEET_, and the PG URLs' role and database. Everything else stays as it is.
env_transform() {
  # args: ORIGINAL (the copy from before the window), OUT. Writes the expected result to OUT. Exit 3: both names exist,
  # 4: a PG URL does not parse. The input is always the original, so a re-run gives the same result.
  python3 - "$1" "$2" <<'PY'
import re, sys
cur_path, out_path = sys.argv[1], sys.argv[2]
cur = open(cur_path, encoding="utf-8", newline="").read()
keys = re.findall(r"^(?:export )?(MARVEEN_\w+)=", cur, re.M)
fleet_keys = set(re.findall(r"^(?:export )?(FLEET_\w+)=", cur, re.M))
for k in keys:
    if "FLEET_" + k[len("MARVEEN_"):] in fleet_keys:
        sys.exit(3)
url_re = re.compile(r"postgres(?:ql)?://([^:@/\s'\"]+)(:[^@/\s]*)?@([^/\s'\"]+)/([^?\s'\"]+)")
def fix_url(m):
    user, pw, host, db = m.group(1), m.group(2) or "", m.group(3), m.group(4)
    if re.fullmatch(r"marveen_(owner|app|backup|drill)", user):
        user = "fleet_" + user[len("marveen_"):]
    if db == "marveen":
        db = "fleet"
    return m.group(0)[: m.start(1) - m.start(0)] + user + pw + "@" + host + "/" + db + m.group(0)[m.end(4) - m.start(0):]
out_lines = []
for line in cur.splitlines(keepends=True):
    m = re.match(r"^(export )?(MARVEEN_)(\w+)=(.*)$", line.rstrip("\r\n"))
    if m:
        prefix, _, name, value = m.group(1) or "", m.group(2), m.group(3), m.group(4)
        if name.startswith("PG") and "URL" in name:
            if not url_re.search(value):
                sys.exit(4)
            value = url_re.sub(fix_url, value)
        line = prefix + "FLEET_" + name + "=" + value + line[len(line.rstrip("\r\n")):]
    elif re.match(r"^(export )?FLEET_PG\w*URL=", line):
        if url_re.search(line):
            line = url_re.sub(fix_url, line)
    out_lines.append(line)
open(out_path, "w", encoding="utf-8", newline="").write("".join(out_lines))
PY
}

env_files() {
  local run="$1" f
  local targets="$LIVE/.env"
  local d
  for d in "$LIVE"/agents/*/; do
    [ -f "$d/.env" ] && targets="$targets $d.env"
  done
  for f in $targets; do
    local rel="${f#$LIVE/}"
    local orig="$run/env.old"
    case "$rel" in
      .env) orig="$run/env.old" ;;
      agents/*) orig="$run/$rel" ;;
    esac
    [ -f "$orig" ] || win_fail "no-original-$rel"
    local tmp="$(dirname "$f")/.env.new.$$" status=0
    env_transform "$orig" "$tmp" || status=$?
    if [ "$status" != 0 ]; then rm -f "$tmp"; win_fail "env-refused-$rel"; fi
    if cmp -s "$tmp" "$f"; then rm -f "$tmp"; echo "already done: $rel"; continue; fi
    # The file must still be the original; anything else (an edit made since the backup) is refused, not merged.
    if ! cmp -s "$orig" "$f"; then rm -f "$tmp"; win_fail "env-differs-from-original-$rel"; fi
    local mid_before mid_after
    mid_before="$(grep '^MAIN_AGENT_ID=' "$f" || true)"
    mid_after="$(grep '^MAIN_AGENT_ID=' "$tmp" || true)"
    [ "$mid_before" = "$mid_after" ] || { rm -f "$tmp"; win_fail "main-agent-line-changed"; }
    win_plan "rewrite $rel: MARVEEN_ keys to FLEET_, PG URL role and database renamed"
    if [ "$WIN_APPLY" = 1 ]; then
      chmod 600 "$tmp"; mv "$tmp" "$f"
    else
      rm -f "$tmp"
    fi
  done
}

env_cmd() {
  local run
  run="$(need_done)"
  env_files "$run"
  if [ "$WIN_APPLY" = 1 ]; then
    if grep -qE '^(export )?MARVEEN_' "$LIVE/.env"; then win_fail "env-old-key-left"; fi
    python3 - "$LIVE/.env" <<'PY' || win_fail "pg-url-unparsed"
import re, sys
for line in open(sys.argv[1], encoding="utf-8"):
    if re.match(r"^(export )?FLEET_PG\w*URL=", line):
        m = re.search(r"postgres(?:ql)?://([^:@/\s]+)(?::[^@/\s]*)?@[^/\s]+/([^?\s'\"]+)", line)
        if not m:
            sys.exit(1)
        print("%s: user=%s db=%s" % (line.split("=", 1)[0].replace("export ", ""), m.group(1), m.group(2)))
PY
  fi
  win_dry_run_notice
  win_ok "window-files env"
}

plists_cmd() {
  local run
  run="$(need_done)"
  local agents="$HOME_DIR/Library/LaunchAgents"
  local moved="$run/moved-progress-watchdog.plist"
  local p="$agents/${WIN_LABEL_PREFIX}.telegram-progress-watchdog.plist"
  if [ -f "$p" ]; then
    win_plan "move ${WIN_LABEL_PREFIX}.telegram-progress-watchdog.plist to the run folder"
    if [ "$WIN_APPLY" = 1 ]; then mv "$p" "$moved"; fi
  else
    echo "already done: progress watchdog plist not present"
  fi
  local f
  for f in "$agents"/${WIN_LABEL_PREFIX}.*.plist; do
    [ -f "$f" ] || continue
    if grep -q 'MARVEEN_' "$f"; then
      win_plan "replace MARVEEN_ with FLEET_ in $(basename "$f")"
      if [ "$WIN_APPLY" = 1 ]; then
        local tmp="$(dirname "$f")/.$(basename "$f").new.$$"
        sed -e 's/MARVEEN_/FLEET_/g' "$f" > "$tmp"
        chmod 600 "$tmp"; mv "$tmp" "$f"
      fi
    fi
    if [ "$WIN_APPLY" = 1 ] && command -v plutil >/dev/null 2>&1; then
      plutil -lint "$f" >/dev/null || win_fail "plutil-$(basename "$f")"
    fi
  done
  win_dry_run_notice
  win_ok "window-files plists"
}

restore_cmd() {
  local run
  run="$(current_run_dir)"
  [ -d "$run" ] || win_fail no-run-folder
  local pairs f src dst
  if [ -f "$run/env.old" ]; then win_plan "restore $LIVE/.env from the run"; fi
  if [ "$WIN_APPLY" = 1 ] && [ -f "$run/env.old" ]; then
    cp -p "$run/env.old" "$LIVE/.env.restore.$$" && mv "$LIVE/.env.restore.$$" "$LIVE/.env"
    cmp -s "$run/env.old" "$LIVE/.env" || win_fail restore-env
  fi
  if [ -d "$run/agents" ]; then
    for src in "$run"/agents/*/.env; do
      [ -f "$src" ] || continue
      dst="$LIVE/agents/${src#$run/agents/}"
      win_plan "restore ${dst#$LIVE/}"
      if [ "$WIN_APPLY" = 1 ]; then
        cp -p "$src" "$dst.restore.$$" && mv "$dst.restore.$$" "$dst"
        cmp -s "$src" "$dst" || win_fail restore-agent-env
      fi
    done
  fi
  local u
  for u in $UNITS; do
    src="$run/plists/${WIN_LABEL_PREFIX}.$u.plist"
    [ -f "$src" ] || continue
    dst="$HOME_DIR/Library/LaunchAgents/${WIN_LABEL_PREFIX}.$u.plist"
    win_plan "restore $(basename "$dst")"
    if [ "$WIN_APPLY" = 1 ]; then
      cp -p "$src" "$dst.restore.$$" && mv "$dst.restore.$$" "$dst"
      cmp -s "$src" "$dst" || win_fail "restore-plist-$u"
    fi
  done
  win_dry_run_notice
  win_ok "window-files restore"
}

case "$SUB" in
  passfiles) passfiles ;;
  env) env_cmd ;;
  plists) plists_cmd ;;
  restore) restore_cmd ;;
esac
