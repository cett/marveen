#!/usr/bin/env bash
# Pre-modification backup.
#
# RULE: before ANY system modification (schema change,
# feature deploy, config edit that the live service reads), snapshot the
# critical mutable state first. Code is already safe in git; this captures the
# state git does NOT track: the vault and runtime config, and the SQLite DB on a SQLite install (on a PostgreSQL install the
# database is not captured here: the newest nightly dump is the restore point, and the script says so).
#
# Rolling retention: keep the newest $KEEP snapshots, prune the rest.
# Usage: scripts/pre-modify-backup.sh [label]
#   label is an optional short tag for the snapshot dir (e.g. "openrouter-ui").
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
STORE="$REPO/store"
BKDIR="$STORE/backups"
KEEP=10
LABEL="${1:-manual}"
TS="$(date +%Y%m%d-%H%M%S)"
DEST="$BKDIR/${TS}-${LABEL}"

# portable_sha256 (sha256sum or shasum). A missing helper file only degrades the manifest to NOHASH entries.
. "$REPO/scripts/lib/portable.sh" 2>/dev/null || echo "  WARN scripts/lib/portable.sh missing -- the manifest will carry NOHASH instead of hashes"

# Is this install on PostgreSQL? Then store/claudeclaw.db is a frozen file and a sqlite3 snapshot of it would say
# "consistent snapshot ok" about data the install no longer uses. The helper is REQUIRED: without it the script cannot
# tell a PostgreSQL install from a SQLite one, and guessing SQLite is the false green this check exists to stop. This
# script has no `set -e`, so a failed source must stop it by hand (backup.sh stops on its own through `set -e`).
# shellcheck source=scripts/pg-configured.sh
. "$REPO/scripts/pg-configured.sh" || { echo "pre-modify-backup: ERROR -- scripts/pg-configured.sh is missing or unreadable; refusing to guess whether this install runs on PostgreSQL" >&2; exit 1; }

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
  echo "  db: NOT captured (PostgreSQL install): the database is in PostgreSQL; the newest nightly dump is the restore point"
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
# Consistent SQLite snapshot (NOT a raw cp -- the live dashboard may be mid-write).
elif [ -f "$STORE/claudeclaw.db" ]; then
  sqlite3 "$STORE/claudeclaw.db" ".backup '$DEST/claudeclaw.db'" \
    && echo "  db: consistent snapshot ok" \
    || echo "  db: WARNING snapshot failed"
fi

# Small critical state git does not track. Explicit list -- store/ also holds
# ~1.7G of large/regenerable data we deliberately do NOT copy.
#
# agents-desired.json, auto-restart.json and schedule-last-run.json are NOT
# listed here (groups 3-5/8): their state now lives in the SQLite DB
# (agent_settings / system_config), already captured by the .backup above --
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

# Rotate: keep the newest $KEEP snapshot dirs, remove older ones.
if [ -d "$BKDIR" ]; then
  ls -1dt "$BKDIR"/*/ 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
    rm -rf "$old" && echo "  pruned old snapshot: $(basename "$old")"
  done
fi

SIZE="$(du -sh "$DEST" 2>/dev/null | cut -f1)"
# The last line is the one an operator reads: on PostgreSQL it must not say "ok" about a snapshot with no database.
if [ "$ON_PG" -eq 1 ]; then
  echo "backup ok: $DEST ($SIZE, retain newest $KEEP) -- DATABASE NOT INCLUDED (PostgreSQL install)"
else
  echo "backup ok: $DEST ($SIZE, retain newest $KEEP)"
fi
