#!/usr/bin/env bash
# Cutover window step 8: find env keys that still carry the old prefix. The application reads the FLEET_ names only
# and has no guard of its own, so a leftover key is silently ignored. Every finding is a NO-GO.
#
# Usage:
#   bash scripts/cutover/env-leftover-check.sh --root <live install dir> --host <pg host> --port <pg port>
#        [--database fleet] [--user fleet_backup] [--home <dir>] [--system-root <dir>]
#
# Run it in a plain shell: the shell's own environment is one of the places checked. The database password comes
# from the passfile (PGPASSFILE) or from psql's prompt.
#
# Prints the source and the key NAME only, never a line or a value.
# Exit 0: nothing found (GO). Exit 1: old keys found (NO-GO). Exit 2: a place could not be checked (NO-GO).
#
# --system-root prefixes /etc, /Library and /run/secrets; it exists for the test.
set -u -o pipefail

# A key starts where the text is not inside a longer word, so a value that merely contains the prefix is not reported.
NAME_RE='(^|[^A-Za-z0-9_])MARVEEN_[A-Z0-9_]*'

usage() { echo "env-leftover-check: $*" >&2; exit 2; }

ROOT=''; HOME_DIR="${HOME:-}"; SYS=''; PG_HOST=''; PG_PORT=''; PG_DB='fleet'; PG_USER_NAME='fleet_backup'
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage "missing value for $1"
  case "$1" in
    --root) ROOT="$2" ;;
    --home) HOME_DIR="$2" ;;
    --system-root) SYS="$2" ;;
    --host) PG_HOST="$2" ;;
    --port) PG_PORT="$2" ;;
    --database) PG_DB="$2" ;;
    --user) PG_USER_NAME="$2" ;;
    *) usage "unknown argument: $1" ;;
  esac
  shift 2
done
[ -n "$ROOT" ] || usage '--root <live install dir> is required (not the cutover checkout)'
[ -n "$PG_HOST" ] && [ -n "$PG_PORT" ] || usage '--host and --port are required'
[ -n "$HOME_DIR" ] && [ -d "$HOME_DIR" ] || usage "home directory not found: $HOME_DIR"
# Without this a mistyped --root would skip every file of the installation and report GO.
[ -f "$ROOT/.env" ] || usage "no .env under --root: $ROOT"

found=0
errors=0

fail() { echo "ERROR cannot check: $1"; errors=$((errors + 1)); }

# report <source> reads matched text on stdin and prints each old key name once.
report() {
  local source="$1" names name
  names="$(grep -aohE "$NAME_RE" | grep -aoh 'MARVEEN_[A-Z0-9_]*' | sort -u)"
  [ -n "$names" ] || return 0
  while IFS= read -r name; do
    echo "FOUND $name in $source"
    found=$((found + 1))
  done <<<"$names"
}

# A directory that exists but cannot be listed would silently yield no files.
dir_ok() {
  [ -e "$1" ] || return 1
  if [ ! -d "$1" ] || [ ! -r "$1" ] || [ ! -x "$1" ]; then fail "$1"; return 1; fi
  return 0
}

# Absent is fine; present and unreadable is not.
readable_file() {
  [ -f "$1" ] || return 1
  [ -r "$1" ] || { fail "$1"; return 1; }
  return 0
}

scan_text() { readable_file "$1" || return 0; report "$1" <"$1"; }

scan_plist() {
  local file="$1" xml
  readable_file "$file" || return 0
  # A binary plist stores a length byte before each string, which can look like part of the word: convert first.
  if command -v plutil >/dev/null 2>&1; then
    xml="$(plutil -convert xml1 -o - -- "$file" 2>/dev/null)" || { fail "$file"; return 0; }
    report "$file" <<<"$xml"
  elif [ "$(head -c 6 "$file")" = 'bplist' ]; then
    fail "$file (binary plist and no plutil)"
  else
    report "$file" <"$file"
  fi
}

# Settings and MCP files: only the env blocks and the hook commands. The rest of these files holds prompt history and
# permission entries, where an old name changes nothing.
scan_json() {
  local file="$1" text
  readable_file "$file" || return 0
  text="$(python3 -I -c '
import json, sys

def walk(node, inside):
    if isinstance(node, dict):
        for key, value in node.items():
            if inside:
                print(key)
            walk_value(key, value, inside)
    elif isinstance(node, list):
        for value in node:
            walk(value, inside)
    elif inside and isinstance(node, str):
        print(node)

def walk_value(key, value, inside):
    if key == "command" and isinstance(value, str):
        print(value)
    else:
        walk(value, inside or key in ("env", "args"))

with open(sys.argv[1], encoding="utf-8") as handle:
    walk(json.load(handle), False)
' "$file" 2>/dev/null)" || { fail "$file (not readable as JSON)"; return 0; }
  report "$file" <<<"$text"
}

# scan_tree <dir> <maxdepth> <scanner> <find name expression...>
scan_tree() {
  local dir="$1" depth="$2" scanner="$3" list file
  shift 3
  dir_ok "$dir" || return 0
  list="$(find -H "$dir" -maxdepth "$depth" \( "$@" \) 2>/dev/null)" || fail "$dir"
  [ -n "$list" ] || return 0
  while IFS= read -r file; do
    "$scanner" "$file"
  done <<<"$list"
}

# 1. env files
scan_text "$ROOT/.env"
scan_tree "$ROOT/agents" 2 scan_text -name .env

# 2. secret mounts: the file name is the key
if dir_ok "$SYS/run/secrets"; then
  for entry in "$SYS"/run/secrets/*; do
    [ -e "$entry" ] || continue
    report "$SYS/run/secrets" <<<"${entry##*/}"
  done
fi

# 3. launchd plists
for dir in "$HOME_DIR/Library/LaunchAgents" "$SYS/Library/LaunchAgents" "$SYS/Library/LaunchDaemons"; do
  scan_tree "$dir" 1 scan_plist -name '*.plist'
done

# 4. systemd units and drop-ins
for dir in "$HOME_DIR/.config/systemd/user" "$SYS/etc/systemd/system" "$SYS/etc/systemd/user"; do
  scan_tree "$dir" 2 scan_text -name '*.service' -o -name '*.timer' -o -name '*.conf' -o -name '*.env'
done

# 5. settings and MCP files
scan_json "$HOME_DIR/.claude.json"
scan_tree "$HOME_DIR/.claude" 1 scan_json -name 'settings*.json'
scan_tree "$ROOT/.claude" 1 scan_json -name 'settings*.json'
scan_json "$ROOT/.mcp.json"
scan_tree "$ROOT/agents" 3 scan_json -name 'settings*.json' -o -name .mcp.json -o -name .claude.json

# 6. shell rc files
for file in .zshenv .zprofile .zshrc .zlogin .bash_profile .bash_login .bashrc .profile; do
  scan_text "$HOME_DIR/$file"
done
for file in zshenv zprofile zshrc zlogin profile bashrc bash.bashrc environment; do
  scan_text "$SYS/etc/$file"
done

# 7. command schedules. row_security=off makes a role that would see only some rows fail instead of passing empty.
unset PGSERVICE PGSERVICEFILE PGSYSCONFDIR PGHOSTADDR PGOPTIONS PGPASSWORD
if rows="$(psql -X -q -A -t -F ' ' -v ON_ERROR_STOP=1 -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER_NAME" -d "$PG_DB" \
  -c 'SET row_security = off' \
  -c "SELECT id, translate(concat_ws(' ', command, pre_check), E'\\n\\r', '  ') FROM public.schedules")"; then
  while IFS=' ' read -r id text; do
    [ -n "$id" ] && report "schedule $id" <<<"$text"
  done <<<"$rows"
else
  fail 'command schedules (psql failed)'
fi

# 8. this shell, and the launchd session environment for the keys that matter most
report 'the shell environment' <<<"$(compgen -e)"
if command -v launchctl >/dev/null 2>&1; then
  for name in MARVEEN_PG_URL MARVEEN_PG_MIGRATE_URL MARVEEN_STORE_DIR; do
    if value="$(launchctl getenv "$name")"; then
      [ -z "$value" ] || report 'the launchd environment (launchctl getenv)' <<<"$name"
    else
      fail "launchctl getenv $name"
    fi
  done
  value=''
fi

if [ "$errors" -gt 0 ]; then
  echo "NO-GO: $errors place(s) could not be checked, $found old key(s) found"
  exit 2
fi
if [ "$found" -gt 0 ]; then
  echo "NO-GO: $found old key(s) found"
  exit 1
fi
echo 'GO: no old key found'
