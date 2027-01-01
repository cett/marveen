# Shared helpers of the three window scripts (window-units.sh, window-backup.sh, window-files.sh). Sourced, never run.
#
# Common contract (plan/fleetward-window-scripts): default is a dry run, --apply writes; an unknown, repeated or
# valueless argument exits 2 and its value is not echoed; the first failed step stops the run with
# "FAILED step=<name>" and exit 1; a finished run ends with "OK <script> <subcommand>". No secret is ever printed:
# paths, key names, role names, hosts, database names, counts and hashes only.

set -euo pipefail
umask 077

WIN_APPLY=0
# The launchd label prefix of the fleet units (com.<prefix>.<unit>). The test sets a fixture prefix.
WIN_LABEL_PREFIX="${WIN_LABEL_PREFIX:-com.jarvis}"
WIN_ALLOWED=""

win_arg_error() {
  echo "$WIN_NAME: unknown, repeated or valueless argument" >&2
  exit 2
}

# win_parse "$@": reads --apply and the options named in WIN_ALLOWED (e.g. "home host port superuser"), each once,
# with a value. Sets WIN_<NAME> (upper case, dashes as underscores).
win_parse() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --apply)
        [ "$WIN_APPLY" = 0 ] || win_arg_error
        WIN_APPLY=1
        shift ;;
      --*)
        local name="${1#--}"
        case " $WIN_ALLOWED " in *" $name "*) ;; *) win_arg_error ;; esac
        [ $# -ge 2 ] || win_arg_error
        case "$2" in --*|"") win_arg_error ;; esac
        local var
        var="WIN_$(printf '%s' "$name" | tr 'a-z-' 'A-Z_')"
        [ -z "$(eval "printf '%s' \"\${$var}\"")" ] || win_arg_error
        eval "$var=\$2"
        shift 2 ;;
      *) win_arg_error ;;
    esac
  done
}

# win_require VALUE NAME: an option the subcommand needs. Missing is a usage error (exit 2), no default is taken.
win_require() {
  if [ -z "$1" ]; then
    echo "$WIN_NAME: --$2 is required" >&2
    exit 2
  fi
}

win_fail() {
  echo "FAILED step=$1"
  exit 1
}

# win_need_tools NAME...: every external tool the subcommand calls must be on PATH. A missing one is a failed step,
# never a silent "nothing running" (a missing tmux would otherwise look like an empty server list).
win_need_tools() {
  local t
  for t in "$@"; do
    command -v "$t" >/dev/null 2>&1 || win_fail "tool-$t"
  done
}

win_note() { echo "NOTE $*"; }

win_plan() {
  if [ "$WIN_APPLY" = 1 ]; then echo "do: $*"; else echo "would: $*"; fi
}

win_dry_run_notice() {
  if [ "$WIN_APPLY" = 0 ]; then echo "dry run: nothing written, no mutating call made (add --apply)"; fi
}

win_ok() {
  if [ "$WIN_APPLY" = 1 ]; then echo "OK $WIN_NAME $1"; else echo "dry run OK $WIN_NAME $1 (nothing written)"; fi
}

# win_sha256 FILE: prints the hash only.
win_sha256() { shasum -a 256 "$1" | awk '{print $1}'; }

# win_age_minutes FILE: whole minutes since the file was last modified (python3 keeps this portable).
win_age_minutes() {
  python3 -c 'import os,sys,time; print(int((time.time()-os.path.getmtime(sys.argv[1]))//60))' "$1"
}

# win_write_file SRC DST [MODE]: replaces DST through a temp file in the same folder, then mv. Mode 0600 by default.
win_write_file() {
  local dst="$1" mode="${3:-600}" tmp
  tmp="$(dirname "$dst")/.$(basename "$dst").tmp.$$"
  cp "$2" "$tmp"
  chmod "$mode" "$tmp"
  mv "$tmp" "$dst"
}

# The main agent id: the one MAIN_AGENT_ID= line of <live>/.env, quotes and trailing blanks stripped, and only
# [A-Za-z0-9_-]. Printed to the caller (a name, not a secret). Exit 1 when the line count or the shape is wrong.
# Nothing else of the file is read or printed.
win_env_main_id() {
  local env_file="$1/.env" count value
  [ -f "$env_file" ] || return 1
  count="$(grep -c '^MAIN_AGENT_ID=' "$env_file" || true)"
  [ "$count" = 1 ] || return 1
  value="$(grep '^MAIN_AGENT_ID=' "$env_file" | sed -e 's/^MAIN_AGENT_ID=//' -e "s/^[\"']//" -e "s/[\"']\$//" -e 's/[[:space:]]*$//')"
  printf '%s' "$value" | grep -Eq '^[A-Za-z0-9_-]+$' || return 1
  printf '%s' "$value"
}
