#!/bin/bash
# The file changes of the cutover window (plan/fleetward-window-scripts, section 3).
#
#   window-files.sh passfiles --home DIR [--apply]
#   window-files.sh env       --live DIR --home DIR --backup DIR [--apply]
#   window-files.sh plists    --home DIR --backup DIR [--apply]
#   window-files.sh restore   --live DIR --home DIR --backup DIR [--apply]
#
# Only the owner runs this on the live machine. Default is a dry run. The script never prints a line of a passfile,
# an env file or a plist: key names, role names, host, database and counts only. A dry run computes and compares in
# memory and writes nothing, not even a temp file. An apply writes a temp file beside the target (mode 0600) and moves
# it into place. env refuses before it writes anything. Exit 0 done or already done, 1 refused or a step failed, 2 usage.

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
RUN_DIR=""

# The run folder named in current-run. Sets RUN_DIR; this runs in the shell itself, so its FAILED line is printed.
select_run() {
  [ -n "$BACKUP" ] || win_fail no-backup-dir
  [ -f "$BACKUP/current-run" ] || win_fail no-current-run
  local name
  name="$(cat "$BACKUP/current-run")"
  printf '%s' "$name" | grep -Eq '^run-[0-9]{8}-[0-9]{6}$' || win_fail bad-current-run
  RUN_DIR="$BACKUP/$name"
  [ -d "$RUN_DIR" ] || win_fail no-run-folder
}

# The run must be complete (DONE is the last step of backup) and hold the original env file.
select_done_run() {
  select_run
  [ -f "$RUN_DIR/DONE" ] || win_fail no-done-marker
  [ -f "$RUN_DIR/env.old" ] || win_fail no-env-original
}

# passfile_tool MODE SRC DST KIND [OUT]. check: prints new, same or differs (nothing is written, nothing is printed of the
# content). write: writes the new passfile to OUT. Comments and blank lines stay; the password field is copied byte for
# byte. The backup role's database becomes *; the drill role's marveen becomes fleet.
passfile_tool() {
  python3 - "$@" <<'PY'
import os, re, sys
mode, src, dst, kind = sys.argv[1:5]
out_path = sys.argv[5] if len(sys.argv) > 5 else None
lines = []
for line in open(src, encoding="utf-8", newline=""):
    body = line.rstrip("\r\n")
    end = line[len(body):]
    if body.strip() == "" or body.lstrip().startswith("#"):
        lines.append(line)
        continue
    fields = body.split(":", 4)
    if len(fields) != 5:
        sys.exit(3)
    if "\\" in ":".join(fields[:4]):
        sys.exit(4)
    host, port, database, user, password = fields
    if not re.fullmatch(r"marveen_[a-z]+", user):
        sys.exit(5)
    user = "fleet_" + user[len("marveen_"):]
    if kind == "backup":
        database = "*"
    elif database != "*":
        if database != "marveen":
            sys.exit(6)
        database = "fleet"
    lines.append(":".join([host, port, database, user, password]) + end)
text = "".join(lines)
if mode == "write":
    open(out_path, "w", encoding="utf-8", newline="").write(text)
    print("written")
    sys.exit(0)
if not os.path.exists(dst):
    print("new")
    sys.exit(0)
cur = open(dst, encoding="utf-8", newline="").read()
print("same" if cur == text else "differs")
PY
}

# env_tool MODE ORIG CUR [OUT]. The rename of one env file: MARVEEN_ keys to FLEET_, and the PG URLs' role and database.
# Everything else stays. check: prints same (CUR already has the result) or changed; write: writes the result to OUT.
# Exit 3: both names of a key exist. 4: a PG URL does not parse. 5: CUR differs from ORIG (an edit since the backup).
# 6: the MAIN_AGENT_ID line would change. The password is kept as it is, even with an @ in it: the separator is the last
# @ before the host, and only the role and the database change.
env_tool() {
  python3 - "$@" <<'PY'
import re, sys
mode, orig_path, cur_path = sys.argv[1], sys.argv[2], sys.argv[3]
out_path = sys.argv[4] if len(sys.argv) > 4 else None
orig = open(orig_path, encoding="utf-8", newline="").read()
cur = open(cur_path, encoding="utf-8", newline="").read()
url_re = re.compile(r"postgres(?:ql)?://([^:@/\s'\"]+)(:[^/\s'\"]*)?@([^@/\s'\"]+)/([^?\s'\"]+)")

def fix_url(m):
    user, pw, host, db = m.group(1), m.group(2) or "", m.group(3), m.group(4)
    if re.fullmatch(r"marveen_(owner|app|backup|drill)", user):
        user = "fleet_" + user[len("marveen_"):]
    if db == "marveen":
        db = "fleet"
    return m.group(0)[: m.start(1) - m.start(0)] + user + pw + "@" + host + "/" + db + m.group(0)[m.end(4) - m.start(0):]

def transform(text):
    keys = re.findall(r"^(?:export )?(MARVEEN_\w+)=", text, re.M)
    fleet_keys = set(re.findall(r"^(?:export )?(FLEET_\w+)=", text, re.M))
    for k in keys:
        if "FLEET_" + k[len("MARVEEN_"):] in fleet_keys:
            sys.exit(3)
    out_lines = []
    for line in text.splitlines(keepends=True):
        m = re.match(r"^(export )?(MARVEEN_)(\w+)=(.*)$", line.rstrip("\r\n"))
        if m:
            prefix, name, value = m.group(1) or "", m.group(3), m.group(4)
            if name.startswith("PG") and "URL" in name:
                if not url_re.search(value):
                    sys.exit(4)
                value = url_re.sub(fix_url, value)
            line = prefix + "FLEET_" + name + "=" + value + line[len(line.rstrip("\r\n")):]
        elif re.match(r"^(export )?FLEET_PG\w*URL=", line):
            if url_re.search(line):
                line = url_re.sub(fix_url, line)
        out_lines.append(line)
    return "".join(out_lines)

expected = transform(orig)
if expected == cur:
    print("same")
    sys.exit(0)
if orig != cur:
    sys.exit(5)
main_line = lambda t: re.findall(r"^MAIN_AGENT_ID=.*$", t, re.M)
if main_line(cur) != main_line(expected):
    sys.exit(6)
if mode == "check":
    print("changed")
    sys.exit(0)
open(out_path, "w", encoding="utf-8", newline="").write(expected)
print("written")
PY
}

# Prints the host, user and database of each FLEET_PG*URL key of one env file, never the password: the password is
# everything up to the last @ before the host, and the host cannot hold an @.
env_urls_summary() {
  python3 - "$1" "$2" <<'PY'
import re, sys
label, path = sys.argv[1], sys.argv[2]
pat = re.compile(r"^(?:export )?(FLEET_PG\w*URL)=.*?postgres(?:ql)?://([^:@/\s'\"]+)(?::[^/\s'\"]*)?@([^@/\s'\"]+)/([^?\s'\"]+)")
for line in open(path, encoding="utf-8"):
    m = pat.match(line)
    if m:
        print("%s %s: host=%s user=%s db=%s" % (label, m.group(1), m.group(3), m.group(2), m.group(4)))
PY
}

passfiles() {
  win_need_tools python3
  [ -f "$HOME_DIR/.pgpass-marveen-backup" ] || win_fail no-old-backup-passfile

  local kind src dst state status
  for kind in backup drill; do
    if [ "$kind" = backup ]; then
      src="$HOME_DIR/.pgpass-marveen-backup"
      dst="$HOME_DIR/.pgpass-fleet-backup"
    else
      src="$HOME_DIR/.pgpass-marveen-drill"
      dst="$HOME_DIR/.pgpass-fleet-drill"
      if [ ! -f "$src" ]; then win_note "no drill passfile: nothing to write"; continue; fi
    fi
    status=0
    state="$(passfile_tool check "$src" "$dst" "$kind")" || status=$?
    if [ "$status" != 0 ]; then win_fail "passfile-$kind-rule"; fi
    case "$state" in
      same) echo "already done: $kind passfile"; continue ;;
      differs) win_fail "passfile-$kind-exists-differs" ;;
    esac
    win_plan "write $(basename "$dst") (mode 0600) from $(basename "$src")"
    if [ "$WIN_APPLY" = 1 ]; then
      passfile_tool write "$src" "$dst" "$kind" "$dst.new.$$" >/dev/null || win_fail "passfile-$kind-write"
      chmod 600 "$dst.new.$$"
      mv "$dst.new.$$" "$dst"
    fi
  done
  win_dry_run_notice
  win_ok "window-files passfiles"
}

env_cmd() {
  win_need_tools python3 grep
  select_done_run

  local targets="$LIVE/.env" d f rel orig state status k changed=0
  for d in "$LIVE"/agents/*/; do
    if [ -f "$d.env" ]; then targets="$targets $d.env"; fi
  done

  # Pass 1: check every target. Nothing is written in this pass, and a refusal on any target stops the run.
  local -a dsts=() origs=()
  for f in $targets; do
    rel="${f#$LIVE/}"
    case "$rel" in
      .env) orig="$RUN_DIR/env.old" ;;
      agents/*/.env) orig="$RUN_DIR/$rel" ;;
      *) win_fail "env-target" ;;
    esac
    [ -f "$orig" ] || win_fail "no-original-$rel"
    status=0
    state="$(env_tool check "$orig" "$f")" || status=$?
    case "$status" in
      0) ;;
      3) win_fail "env-both-names-$rel" ;;
      4) win_fail "env-pg-url-$rel" ;;
      5) win_fail "env-differs-from-original-$rel" ;;
      6) win_fail "main-agent-line-changed-$rel" ;;
      *) win_fail "env-check-$rel" ;;
    esac
    if [ "$state" = same ]; then echo "already done: $rel"; continue; fi
    dsts[$changed]="$f"
    origs[$changed]="$orig"
    changed=$((changed + 1))
  done

  # Pass 2: write. Only reached when every target passed pass 1.
  k=0
  while [ "$k" -lt "$changed" ]; do
    f="${dsts[$k]}"
    orig="${origs[$k]}"
    rel="${f#$LIVE/}"
    win_plan "rewrite $rel: MARVEEN_ keys to FLEET_, PG URL role and database renamed"
    if [ "$WIN_APPLY" = 1 ]; then
      env_tool write "$orig" "$f" "$f.new.$$" >/dev/null || win_fail "env-write-$rel"
      chmod 600 "$f.new.$$"
      mv "$f.new.$$" "$f"
    fi
    k=$((k + 1))
  done

  if [ "$WIN_APPLY" = 1 ]; then
    for f in $targets; do
      rel="${f#$LIVE/}"
      if grep -qE '^(export )?MARVEEN_' "$f"; then win_fail "env-old-key-left-$rel"; fi
      env_urls_summary "$rel" "$f" || win_fail "pg-url-unparsed-$rel"
    done
  fi
  win_dry_run_notice
  win_ok "window-files env"
}

plists_cmd() {
  win_need_tools sed
  select_done_run
  local agents="$HOME_DIR/Library/LaunchAgents"
  local prog="$agents/${WIN_LABEL_PREFIX}.telegram-progress-watchdog.plist"
  local moved="$RUN_DIR/moved-progress-watchdog.plist"
  local f

  if [ -f "$prog" ]; then
    [ ! -e "$moved" ] || win_fail moved-exists
    win_plan "move ${WIN_LABEL_PREFIX}.telegram-progress-watchdog.plist to the run folder"
    if [ "$WIN_APPLY" = 1 ]; then mv "$prog" "$moved"; fi
  else
    echo "already done: progress watchdog plist not present"
  fi

  for f in "$agents/${WIN_LABEL_PREFIX}."*.plist; do
    [ -f "$f" ] || continue
    if grep -q 'MARVEEN_' "$f"; then
      win_plan "replace MARVEEN_ with FLEET_ in $(basename "$f")"
      if [ "$WIN_APPLY" = 1 ]; then
        sed -e 's/MARVEEN_/FLEET_/g' "$f" > "$f.new.$$"
        chmod 600 "$f.new.$$"
        mv "$f.new.$$" "$f"
      fi
    fi
  done

  if [ "$WIN_APPLY" = 1 ] && command -v plutil >/dev/null 2>&1; then
    for f in "$agents/${WIN_LABEL_PREFIX}."*.plist; do
      [ -f "$f" ] || continue
      plutil -lint "$f" >/dev/null || win_fail "plutil-$(basename "$f")"
    done
  fi
  win_dry_run_notice
  win_ok "window-files plists"
}

restore_cmd() {
  select_done_run
  local src dst rel u

  win_plan "restore $LIVE/.env from the run"
  if [ "$WIN_APPLY" = 1 ]; then
    cp -p "$RUN_DIR/env.old" "$LIVE/.env.restore.$$"
    mv "$LIVE/.env.restore.$$" "$LIVE/.env"
    cmp -s "$RUN_DIR/env.old" "$LIVE/.env" || win_fail restore-env
  fi

  if [ -d "$RUN_DIR/agents" ]; then
    for src in "$RUN_DIR"/agents/*/.env; do
      [ -f "$src" ] || continue
      rel="${src#$RUN_DIR/}"
      dst="$LIVE/$rel"
      win_plan "restore $rel"
      if [ "$WIN_APPLY" = 1 ]; then
        cp -p "$src" "$dst.restore.$$"
        mv "$dst.restore.$$" "$dst"
        cmp -s "$src" "$dst" || win_fail restore-agent-env
      fi
    done
  fi

  for u in $UNITS; do
    src="$RUN_DIR/plists/${WIN_LABEL_PREFIX}.$u.plist"
    [ -f "$src" ] || continue
    dst="$HOME_DIR/Library/LaunchAgents/${WIN_LABEL_PREFIX}.$u.plist"
    win_plan "restore $(basename "$dst")"
    if [ "$WIN_APPLY" = 1 ]; then
      cp -p "$src" "$dst.restore.$$"
      mv "$dst.restore.$$" "$dst"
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
