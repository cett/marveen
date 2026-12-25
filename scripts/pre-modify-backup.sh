#!/usr/bin/env bash
# Pre-modification backup.
#
# RULE: before ANY system modification (schema change,
# feature deploy, config edit that the live service reads), snapshot the
# critical mutable state first. Code is already safe in git; this captures the
# state git does NOT track: the vault and runtime config. The database is in PostgreSQL and is not captured here unless
# --pg-dump asks for it: the newest nightly dump is the restore point, and the script says so. An install that still holds a
# SQLite database and is not configured for PostgreSQL is refused (exit 1).
#
# Rolling retention: keep the newest $KEEP snapshots, prune the rest.
# Usage: scripts/pre-modify-backup.sh [--pg-dump] [label]
#   label is an optional short tag for the snapshot dir (e.g. "openrouter-ui").
#   --pg-dump (opt-in, PostgreSQL install only): also take a fresh pg_dump into the snapshot dir, the restore point a risky
#   change needs. The dump is verified with pg_restore -l and carries a sha256 sidecar. A failure is a NON-ZERO exit and
#   removes its partial dump: the caller asked for a restore point, and "warn and exit 0" would hide that there is none.
#   A run killed by a signal leaves at most a hidden temporary file, never a marveen-pg.dump without its sidecar.
#   The credential is the backup role's passfile (the one the nightly dump and the drill use): no new secret, no serving URL.
#   On an install that is not configured for PostgreSQL the flag is refused (exit 1).
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
STORE="$REPO/store"
BKDIR="$STORE/backups"
KEEP=10
PG_DUMP=0
LABEL=manual
for arg in "$@"; do
  case "$arg" in
    --pg-dump) PG_DUMP=1 ;;
    # an unknown option is refused before anything is created: a typo (--pg-dumps) must not become a label and exit 0
    --*) echo "pre-modify-backup: unknown option $arg (the only option is --pg-dump)" >&2; exit 2 ;;
    *) LABEL="$arg" ;;
  esac
done
TS="$(date +%Y%m%d-%H%M%S)"
DEST="$BKDIR/${TS}-${LABEL}"

# portable_sha256 (sha256sum or shasum). A missing helper file only degrades the manifest to NOHASH entries.
. "$REPO/scripts/lib/portable.sh" 2>/dev/null || echo "  WARN scripts/lib/portable.sh missing -- the manifest will carry NOHASH instead of hashes"

# Is this install configured for PostgreSQL? The helper is REQUIRED: without it the script cannot say where the data is.
# This script has no `set -e`, so a failed source must stop it by hand (backup.sh stops on its own through `set -e`).
# shellcheck source=scripts/pg-configured.sh
. "$REPO/scripts/pg-configured.sh" || { echo "pre-modify-backup: ERROR -- scripts/pg-configured.sh is missing or unreadable; refusing to guess whether this install runs on PostgreSQL" >&2; exit 1; }

# --pg-dump: refused before anything is created on an install that is not on PostgreSQL (no snapshot directory is left behind).
if [ "$PG_DUMP" -eq 1 ] && ! pg_configured "$REPO"; then
  echo "pre-modify-backup: --pg-dump refused: this is not a PostgreSQL install" >&2
  exit 1
fi
# An install with a SQLite database and no PostgreSQL: a snapshot without the database must not look like a restore point,
# and its rotation would push out the older snapshots that do hold the data. Refused before anything is created.
if [ -f "$STORE/claudeclaw.db" ] && ! pg_configured "$REPO"; then
  echo "pre-modify-backup: ERROR -- store/claudeclaw.db exists and this install is not configured for PostgreSQL. This build cannot snapshot a SQLite database: use the last-sqlite-build tag. Nothing was created or pruned." >&2
  exit 1
fi

# --pg-dump, the restore point. It uses the drill's connection facts and defaults (pg-restore-drill.sh), and the backup role's
# passfile, which the nightly dump already uses. Nothing new is created and no serving URL is used: MARVEEN_PG_URL is the
# serving role, bound by row-level security (a dump through it is partial). The passfile is checked by test -f and stat only:
# it is never read, never printed, never put in an argument or an error text. Error texts name files by path and the role by
# name. The dump is written under a temporary name and renamed into place only after it is verified: a failure removes the
# temporary file, the sidecar and the stderr file (PG_DUMP_REASON says why; the caller turns that into exit 1). There is no
# trap: a run killed by a signal leaves at most these hidden files, and the sidecar is written before the dump takes its
# final name, so a marveen-pg.dump never exists without its sidecar.
PG_DUMP_REASON=""
PG_DUMP_HASH=""
PG_DUMP_SIZE=""
pg_dump_die() {
  PG_DUMP_REASON="$1"
  rm -f "$2/marveen-pg.dump" "$2/marveen-pg.dump.sha256" "$2/.marveen-pg.dump.partial" \
        "$2/.marveen-pg.dump.sha256.partial" "$2/.pg-dump.err"
  return 1
}
pg_dump_find_bin() {  # the drill's lookup: BIN_DIR first, then PATH
  local bin_dir="${PG_DRILL_BIN_DIR-/opt/homebrew/opt/postgresql@16/bin}"
  if [ -n "$bin_dir" ] && [ -x "$bin_dir/$1" ]; then echo "$bin_dir/$1"; return 0; fi
  command -v "$1" 2>/dev/null
}
pg_dump_restore_point() {
  local dest="$1"
  local host="${PG_DRILL_HOST:-127.0.0.1}" port="${PG_DRILL_PORT:-5432}" db="${PG_DRILL_DB:-marveen}"
  local role="${PG_DRILL_BACKUP_ROLE:-marveen_backup}"
  local passfile="${PG_DRILL_BACKUP_PASSFILE:-${HOME}/.pgpass-marveen-backup}"
  local limit="${PG_DUMP_TIMEOUT_SECS:-900}"
  local dump="$dest/marveen-pg.dump" err="$dest/.pg-dump.err"
  local part="$dest/.marveen-pg.dump.partial" side_tmp="$dest/.marveen-pg.dump.sha256.partial"
  # The serving URL and the owner URL, and a password in the environment, never reach the client tools: they are not used.
  unset MARVEEN_PG_URL MARVEEN_PG_MIGRATE_URL PGPASSWORD
  local mode psql pgd pgr server_num server_major client_major restore_major

  [ -f "$passfile" ] || { pg_dump_die "no backup passfile at $passfile" "$dest"; return 1; }
  mode="$(stat -c '%a' "$passfile" 2>/dev/null || stat -f '%Lp' "$passfile" 2>/dev/null || true)"
  [ "$mode" = "600" ] || { pg_dump_die "the backup passfile $passfile is not mode 0600" "$dest"; return 1; }

  psql="$(pg_dump_find_bin psql || true)"
  pgd="$(pg_dump_find_bin pg_dump || true)"
  pgr="$(pg_dump_find_bin pg_restore || true)"
  [ -n "$psql" ] && [ -n "$pgd" ] && [ -n "$pgr" ] || { pg_dump_die "psql, pg_dump or pg_restore not found (PG_DRILL_BIN_DIR)" "$dest"; return 1; }

  # The client and the server must be the same major: a newer client sets parameters an older server does not know.
  server_num="$(PGPASSFILE="$passfile" PGCONNECT_TIMEOUT=10 "$psql" -X -w -q -A -t -h "$host" -p "$port" -U "$role" -d "$db" \
    -c 'SHOW server_version_num' 2>/dev/null | tr -d '[:space:]')"
  client_major="$("$pgd" --version 2>/dev/null | sed -n 's/^pg_dump (PostgreSQL) \([0-9][0-9]*\).*/\1/p' | head -1)"
  restore_major="$("$pgr" --version 2>/dev/null | sed -n 's/^pg_restore (PostgreSQL) \([0-9][0-9]*\).*/\1/p' | head -1)"
  [[ "$server_num" =~ ^[0-9]{5,6}$ && "$client_major" =~ ^[0-9]+$ && "$restore_major" =~ ^[0-9]+$ ]] \
    || { pg_dump_die "cannot read the server version as role $role (or the client versions)" "$dest"; return 1; }
  server_major=$((server_num / 10000))
  [ "$client_major" -eq "$server_major" ] && [ "$restore_major" -eq "$server_major" ] \
    || { pg_dump_die "the client is PostgreSQL $client_major (pg_restore $restore_major), not the server's major ($server_major)" "$dest"; return 1; }

  # -w: never prompts. The passfile is read by libpq from PGPASSFILE, the connection string is never built.
  # Order: the dump is written and verified under its temporary name; the sidecar is written next under its temporary name,
  # then the sidecar takes its final name, and the dump is renamed into place last. A marveen-pg.dump therefore never exists
  # without its sidecar, and a kill between the steps leaves only hidden files (or a sidecar with no dump, which is no restore point).
  PGPASSFILE="$passfile" PGCONNECT_TIMEOUT=10 portable_timeout "$limit" "$pgd" -Fc -w -h "$host" -p "$port" -U "$role" -d "$db" \
    -f "$part" 2>"$err"
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    # 124 is timeout/gtimeout stopping the command, 142 is the perl alarm fallback (128 + SIGALRM). Any other status is
    # pg_dump failing by itself, and the time limit is not part of that story.
    case "$rc" in
      124|142) pg_dump_die "pg_dump was stopped by the time limit of ${limit} s (status $rc)" "$dest" ;;
      *)       pg_dump_die "pg_dump exited with status $rc" "$dest" ;;
    esac
    return 1
  fi
  [ -s "$part" ] || { pg_dump_die "pg_dump wrote no file" "$dest"; return 1; }
  "$pgr" -l "$part" > /dev/null 2>"$err" || { pg_dump_die "pg_restore cannot list the dump" "$dest"; return 1; }
  chmod 600 "$part" || { pg_dump_die "cannot set the mode of the dump" "$dest"; return 1; }
  PG_DUMP_HASH="$(portable_sha256 "$part")" || { pg_dump_die "cannot hash the dump" "$dest"; return 1; }
  printf '%s  %s\n' "$PG_DUMP_HASH" "$dump" > "$side_tmp" || { pg_dump_die "cannot write the sidecar" "$dest"; return 1; }
  mv -f "$side_tmp" "$dump.sha256" || { pg_dump_die "cannot place the sidecar" "$dest"; return 1; }
  mv -f "$part" "$dump" || { pg_dump_die "cannot place the dump" "$dest"; return 1; }
  PG_DUMP_SIZE="$(du -sh "$dump" 2>/dev/null | cut -f1)"
  rm -f "$err"
  return 0
}

# The snapshot holds the database, the vault and its key: owner-only. umask 077 makes every new file and directory
# private whatever the caller's umask is, and the directories are chmod 700 so a pre-existing one is tightened too.
umask 077
mkdir -p "$BKDIR"
chmod 700 "$BKDIR"
mkdir -p "$DEST"

# PostgreSQL install: the database is NOT captured here. No pg_dump from this helper (no credential handling in a
# snapshot script): the restore point is the newest nightly dump, named below with its age.
ON_PG=0
if pg_configured "$REPO"; then
  ON_PG=1
  # With --pg-dump the dump is taken a few lines below and reported there (taken or FAILED): "NOT captured" would be a
  # statement about a run that has not finished, and wrong once it succeeds.
  if [ "$PG_DUMP" -eq 0 ]; then
    echo "  db: NOT captured (PostgreSQL install): the database is in PostgreSQL; the newest nightly dump is the restore point"
  fi
  PG_DUMP_DIR="${PG_DRILL_DUMP_DIR:-$HOME/pg-backups}"
  # Same pattern as scripts/pg-restore-drill.sh: marveen-<date>-<time>.dump only, never a probe dump.
  NEWEST_DUMP="$(ls -1t "$PG_DUMP_DIR"/marveen-[0-9]*-[0-9]*.dump 2>/dev/null | head -1 || true)"
  if [ -n "$NEWEST_DUMP" ]; then
    if DUMP_AGE="$(portable_age "$NEWEST_DUMP" 2>/dev/null)"; then
      echo "  newest dump: $(basename "$NEWEST_DUMP") ($((DUMP_AGE / 3600)) h old)"
    else
      echo "  newest dump: $(basename "$NEWEST_DUMP") (age unknown)"
    fi
  else
    echo "  newest dump: none found in $PG_DUMP_DIR"
  fi
fi

# --pg-dump: the restore point on a PostgreSQL install. A failure is recorded here and turned into a non-zero exit at the end.
PG_DUMP_FAILED=0
if [ "$PG_DUMP" -eq 1 ]; then
  if pg_dump_restore_point "$DEST"; then
    echo "  pg_dump: restore point taken in the snapshot dir ($PG_DUMP_SIZE, sha256 ${PG_DUMP_HASH:0:12}), verified with pg_restore -l"
  else
    echo "  pg_dump: FAILED -- ${PG_DUMP_REASON:-unknown reason}"
    PG_DUMP_FAILED=1
  fi
fi

# Small critical state git does not track. Explicit list -- store/ also holds
# ~1.7G of large/regenerable data we deliberately do NOT copy.
#
# agents-desired.json, auto-restart.json and schedule-last-run.json are NOT
# listed here (groups 3-5/8): their state now lives in the database
# (agent_settings / system_config), covered by the PostgreSQL dump --
# copying the retired .json side-cars would back up stale, no-longer-read data.
for f in vault.json .vault-key .dashboard-token \
         openrouter-models.json command-task-health.json; do
  [ -f "$STORE/$f" ] && cp -p "$STORE/$f" "$DEST/" 2>/dev/null
done
# cp -p carries the source's mode: a loosely moded vault or key file must not stay readable in the copy.
chmod -R go-rwx "$DEST" 2>/dev/null

# Personal, untracked scripts -- the ones git will NOT bring back.
#
# These hold install-specific data (chat ids, absolute home paths, account-bound
# token refreshers), so they are deliberately never pushed upstream -- which
# means git can never restore them, and this folder is the ONLY copy. On
# 2026-07-26 a branch switch silently deleted pre-modify-backup.sh itself (it
# lived only on a feature branch); nothing errored, it was simply gone.
#
# WHICH files count as personal is per-install, so the list is data, not code:
# store/personal-scripts.txt, one repo-relative path per line (# comments and
# blank lines ignored). With no such file we fall back to every untracked,
# executable script git already knows nothing about -- which is exactly the set
# at risk. Either way the manifest makes the post-update check possible: compare
# the live tree against personal-scripts/MANIFEST.txt after any update or
# branch switch.
PERSONAL_DIR="$DEST/personal-scripts"
PERSONAL_LIST="$STORE/personal-scripts.txt"
mkdir -p "$PERSONAL_DIR"
: > "$PERSONAL_DIR/MANIFEST.txt"
PERSONAL_MISSING=0
PERSONAL_SAVED=0

if [ -f "$PERSONAL_LIST" ]; then
  PERSONAL_FILES="$(grep -vE '^\s*(#|$)' "$PERSONAL_LIST")"
else
  # Untracked files under scripts/ are by definition the ones git cannot restore.
  PERSONAL_FILES="$(git -C "$REPO" ls-files --others --exclude-standard -- scripts/ 2>/dev/null)"
fi

for rel in $PERSONAL_FILES; do
  if [ -f "$REPO/$rel" ]; then
    mkdir -p "$PERSONAL_DIR/$(dirname "$rel")"
    cp -p "$REPO/$rel" "$PERSONAL_DIR/$rel" 2>/dev/null
    # macOS has no sha256sum; portable_sha256 falls back to shasum. A file that cannot be hashed is marked
    # NOHASH, never written with an empty hash (an empty column looks like a valid, matching entry).
    file_hash="$(portable_sha256 "$REPO/$rel")" || file_hash="NOHASH"
    printf '%s  %s\n' "${file_hash:-NOHASH}" "$rel" >> "$PERSONAL_DIR/MANIFEST.txt"
    PERSONAL_SAVED=$((PERSONAL_SAVED + 1))
  else
    # Only reachable via an explicit list: a named file that is already gone is
    # the exact loss this backup exists to catch, so say so loudly.
    printf 'MISSING  %s\n' "$rel" >> "$PERSONAL_DIR/MANIFEST.txt"
    PERSONAL_MISSING=$((PERSONAL_MISSING + 1))
  fi
done
if [ "$PERSONAL_MISSING" -gt 0 ]; then
  echo "  personal-scripts: WARNING $PERSONAL_MISSING file(s) ALREADY MISSING from the live tree ($PERSONAL_SAVED saved)"
else
  echo "  personal-scripts: $PERSONAL_SAVED saved + manifest"
fi

# Code rollback reference (the code itself lives in git).
git -C "$REPO" rev-parse HEAD          > "$DEST/git-HEAD.txt"    2>/dev/null
git -C "$REPO" branch --show-current   > "$DEST/git-branch.txt"  2>/dev/null

# Rotate: keep the newest $KEEP snapshot dirs, remove older ones. Not after a failed --pg-dump: the caller asked for a restore
# point and got none, and a failed run must not cost the older restore points their place (F1).
if [ "${PG_DUMP_FAILED:-0}" -eq 0 ] && [ -d "$BKDIR" ]; then
  ls -1dt "$BKDIR"/*/ 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
    rm -rf "$old" && echo "  pruned old snapshot: $(basename "$old")"
  done
fi

SIZE="$(du -sh "$DEST" 2>/dev/null | cut -f1)"
# The last line is the one an operator reads: on PostgreSQL it must not say "ok" about a snapshot with no database.
if [ "$PG_DUMP_FAILED" -eq 1 ]; then
  echo "backup FAILED: no restore point (${PG_DUMP_REASON:-pg_dump failed})"
  exit 1
fi
if [ "$ON_PG" -eq 1 ] && [ "$PG_DUMP" -eq 1 ]; then
  echo "backup ok: $DEST ($SIZE, retain newest $KEEP) -- DATABASE INCLUDED (pg_dump, $PG_DUMP_SIZE, sha256 ${PG_DUMP_HASH:0:12})"
elif [ "$ON_PG" -eq 1 ]; then
  echo "backup ok: $DEST ($SIZE, retain newest $KEEP) -- DATABASE NOT INCLUDED (PostgreSQL install)"
else
  echo "backup ok: $DEST ($SIZE, retain newest $KEEP) -- DATABASE NOT INCLUDED (no PostgreSQL configured)"
fi
