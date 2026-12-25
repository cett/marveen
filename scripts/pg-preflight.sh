#!/usr/bin/env bash
# pg-preflight: may this install take a PostgreSQL-only build? Run by update.sh after the pull and BEFORE the build and the
# service restart, so a SQLite install is stopped while it is still running its last working version.
#
#   exit 0   proceed: a PostgreSQL URL resolves (secret mount, environment, .env) or the store holds the PostgreSQL marker
#   exit 78  stop (EX_CONFIG, the same code the boot refusal uses): no URL and no marker. Either the store holds a SQLite
#            install (it must migrate first) or nothing is configured at all. The message goes to stderr.
#
# The decision is scripts/pg-configured.sh (one definition of "this install is PostgreSQL", shared with backup.sh and the
# restore scripts); this file adds only the SQLite-file facts for the message. Nothing is opened, written, renamed or
# deleted: the file is looked at with `test` and `stat`, never with sqlite3, so no -wal/-shm side file can appear. The
# message names the path, size and date of the file, never its content, and never a URL value.
#
# Usage: pg-preflight.sh [install-root]      (default: the directory above scripts/)
# Also sourceable: pg_preflight_check <install-root> returns the same codes and prints the same message.

# Mirrors LAST_SQLITE_BUILD_REF in src/db/pg/url.ts (a cell compares the two).
PG_PREFLIGHT_LAST_SQLITE_REF="last-sqlite-build"

_pg_preflight_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/pg-configured.sh
. "$_pg_preflight_dir/pg-configured.sh"

# The store that holds the SQLite file: $MARVEEN_STORE_DIR when set (as the app reads it), else <install>/store.
_pg_preflight_store() {
  if [[ -n "${MARVEEN_STORE_DIR:-}" ]]; then
    printf '%s' "${MARVEEN_STORE_DIR%/}"
  else
    printf '%s' "${1%/}/store"
  fi
}

pg_preflight_check() {
  local root="${1:?install root}"
  if pg_configured "$root"; then
    return 0
  fi

  local store db size mtime
  store="$(_pg_preflight_store "$root")"
  db="$store/claudeclaw.db"
  {
    echo "This build is PostgreSQL-only, and MARVEEN_PG_URL is not set (no secret mount, no environment value, no .env line, no store marker)."
    # -e follows a symlink; -L catches a dangling one. Either way a file is "there".
    if [[ -e "$db" || -L "$db" ]]; then
      size="$(stat -c %s "$db" 2>/dev/null || stat -f %z "$db" 2>/dev/null || echo unknown)"
      mtime="$(stat -c %y "$db" 2>/dev/null || stat -f %Sm -t '%Y-%m-%dT%H:%M:%S' "$db" 2>/dev/null || echo unknown)"
      echo "The store holds a SQLite install: $db (${size} bytes, modified ${mtime})."
      echo "It must migrate before it can take this build. The file was not opened, renamed or written."
    else
      echo "The store holds no SQLite install either: nothing is configured to run on."
    fi
    echo "Provision PostgreSQL and move the data (docs/pg-provisioning.md; the copy tool is in the build tagged ${PG_PREFLIGHT_LAST_SQLITE_REF}), set MARVEEN_PG_URL (secret mount, environment or the 0600 .env of the install), then update again."
    echo "To stay on SQLite, stay on the build tagged ${PG_PREFLIGHT_LAST_SQLITE_REF}."
  } >&2
  return 78
}

# Executed (not sourced): run the check on the given install root.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  pg_preflight_check "${1:-$(cd "$_pg_preflight_dir/.." && pwd)}"
  exit $?
fi
