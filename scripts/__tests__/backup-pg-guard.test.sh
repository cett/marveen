#!/bin/bash
# What backup.sh and verify-restore.sh do about the database (scripts/pg-configured.sh). A backup must never claim to
# contain the database, and an install that still holds a SQLite database without being configured for PostgreSQL gets
# no backup at all: an archive without its data, and a retention that pushes the older archives out, would be worse.
#
# Each case runs the real scripts in a throwaway install root (a copy of scripts/) with the URL placed in ONE layer at a
# time: the secret mount, the environment, the .env file, or the marker alone. store/claudeclaw.db is a plain file here:
# no script opens it.
#
# Cells: A2 blank and absent layers with a SQLite file: refusal (exit 2), nothing written, nothing pruned; A3 each PG
# layer: an archive without the database that says so; A4 verify-restore skips the database, exit 0, and says it was not
# checked; A6 the URL never appears in any output or in the archive. The URL is a placeholder with a marker string.
# Run: bash scripts/__tests__/backup-pg-guard.test.sh

set -u

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1 -- expected: $2, got: $3"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="${SRC_SCRIPTS:-$INSTALL_DIR/scripts}"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT

URL='postgres://leakmarker-user:leakmarker-pass@leakmarker-host.invalid:5432/leakmarker'
MARK='leakmarker'

SETUP="$ROOT/install"
mkdir -p "$SETUP/scripts/lib" "$SETUP/store" "$SETUP/secrets"
# the test HOME: its own, empty, never the runner's (a real HOME can hold files the backup archives, or none)
mkdir -p "$ROOT/home"
. "$SRC/__tests__/pg-client-stubs.sh"; install_pg_stubs "$SETUP" "$ROOT/home"
printf '[]\n' > "$SETUP/scheduled-tasks.json"
cp "$SRC/backup.sh" "$SRC/verify-restore.sh" "$SRC/pg-configured.sh" "$SRC/pg-restore-point.sh" "$SETUP/scripts/"
cp "$SRC/lib/portable.sh" "$SETUP/scripts/lib/" 2>/dev/null || true
printf 'placeholder of an old SQLite database\n' > "$SETUP/store/claudeclaw.db"

# run_in <layer> <script> [args...]: runs a script of the install with the URL in one layer only
#   layer: mount | env | file | marker | markerenv | none | blank
run_in() {
  local layer="$1" script="$2"
  shift 2
  local envs=(PATH="$PATH" HOME="$ROOT/home" PG_DRILL_BIN_DIR="$SETUP/pgbin" BACKUP_SECURITY_BIN=/usr/bin/false)
  rm -f "$SETUP/.env"
  case "$layer" in
    mount) printf '%s\n' "$URL" > "$SETUP/secrets/MARVEEN_PG_URL"; envs+=(SECRET_MOUNT_DIR="$SETUP/secrets") ;;
    env) envs+=(MARVEEN_PG_URL="$URL" SECRET_MOUNT_DIR="$SETUP/nomount") ;;
    file) printf 'MARVEEN_PG_URL=%s\n' "$URL" > "$SETUP/.env"; envs+=(SECRET_MOUNT_DIR="$SETUP/nomount") ;;
    marker) envs+=(MARVEEN_PG_CONFIGURED=1 SECRET_MOUNT_DIR="$SETUP/nomount") ;;
    markerenv) printf 'OTHER_KEY=1\n' > "$SETUP/.env"; envs+=(MARVEEN_PG_CONFIGURED=1 SECRET_MOUNT_DIR="$SETUP/nomount") ;;
    blank) printf '%s\n' '  ' > "$SETUP/secrets/MARVEEN_PG_URL"; printf 'MARVEEN_PG_URL=   \n' > "$SETUP/.env"
           envs+=(MARVEEN_PG_URL='   ' SECRET_MOUNT_DIR="$SETUP/secrets") ;;
    none) envs+=(SECRET_MOUNT_DIR="$SETUP/nomount") ;;
  esac
  [[ "$layer" == mount || "$layer" == blank ]] || rm -f "$SETUP/secrets/MARVEEN_PG_URL"
  (cd "$SETUP" && env -i "${envs[@]}" bash "scripts/$script" "$@" 2>&1)
}

# A2: blank and absent layers, a SQLite file in the store: refused before anything is written or pruned. The two seeded
# archives and BACKUP_KEEP=1 make a retention run visible.
mkdir -p "$SETUP/backups"
printf 'old\n' > "$SETUP/backups/claudeclaw-20200101-000000.tar.gz"
printf 'older\n' > "$SETUP/backups/claudeclaw-20190101-000000.tar.gz"
BEFORE="$(ls "$SETUP/backups" | tr '\n' ' ')"
for layer in blank none; do
  OUT="$(BACKUP_KEEP=1 run_in "$layer" backup.sh)"; RC=$?
  if [[ $RC -eq 2 ]] && grep -q 'ABORT -- store/claudeclaw.db exists' <<<"$OUT"; then pass "A2: $layer layers: backup refused (exit 2)"; else fail "A2 $layer refusal" "exit 2 with ABORT" "exit $RC: $(head -c 200 <<<"$OUT")"; fi
  if [[ "$(ls "$SETUP/backups" | tr '\n' ' ')" == "$BEFORE" ]]; then pass "A2: $layer layers: no archive written, none pruned"; else fail "A2 $layer side effect" "$BEFORE" "$(ls "$SETUP/backups" | tr '\n' ' ')"; fi
done

# A3: backup with each layer: archive written, exit 0, no database inside, the MANIFEST line, the stderr notice
for layer in mount env file marker markerenv; do
  rm -rf "$SETUP/backups"
  OUT="$(run_in "$layer" backup.sh)"; RC=$?
  A="$(ls -1t "$SETUP"/backups/claudeclaw-*.tar.gz 2>/dev/null | head -1)"
  LIST="$(tar -tzf "$A" 2>/dev/null)"
  MAN="$(tar -xzOf "$A" MANIFEST.txt 2>/dev/null)"
  if [[ $RC -eq 0 && -n "$A" ]]; then pass "A3: $layer layer: backup exits 0 and writes an archive"; else fail "A3 $layer backup" "exit 0 and an archive" "exit $RC: $(head -c 200 <<<"$OUT")"; fi
  if ! grep -q 'claudeclaw.db' <<<"$LIST"; then pass "A3: $layer layer: the database file is not in the archive"; else fail "A3 $layer database excluded" "no claudeclaw.db" "present"; fi
  if grep -qxF 'database: not included (PostgreSQL install)' <<<"$MAN"; then pass "A3: $layer layer: MANIFEST says the database is not included"; else fail "A3 $layer MANIFEST line" "the line" "absent"; fi
  # run_in merges stderr into the output: the notice is in the captured output (stdout + stderr)
  if grep -q 'NOTICE -- this install is configured for PostgreSQL' <<<"$OUT"; then pass "A3: $layer layer: the stderr notice is printed"; else fail "A3 $layer notice" "the NOTICE line" "absent"; fi
  if grep -qx 'repo/scheduled-tasks.json' <<<"$LIST"; then pass "A3: $layer layer: the rest of the packing list is still archived"; else fail "A3 $layer packing list" "repo/scheduled-tasks.json" "absent"; fi
  # A6: the URL never appears in the output, the archive listing, or the manifest
  if ! grep -q "$MARK" <<<"$OUT$LIST$MAN"; then pass "A6: $layer layer: the URL is not in the output or the archive"; else fail "A6 $layer leak" "no $MARK anywhere" "found"; fi
  # A4: verify-restore on the PostgreSQL archive: the database is skipped, the other checks decide, and it says so
  VOUT="$(cd "$SETUP" && env -i PATH="$PATH" HOME="$ROOT/home" bash scripts/verify-restore.sh "$A" 2>&1)"; VRC=$?
  if [[ $VRC -eq 0 ]] && grep -q '\[SKIP\] database not in this archive (PostgreSQL install)' <<<"$VOUT" && grep -q 'the database was NOT checked or compared' <<<"$VOUT"; then
    pass "A4: $layer archive: verify skips the database, says it was not checked, exit 0"
  else
    fail "A4 $layer verify" "exit 0 with the SKIP and NOTE lines" "exit $VRC"
  fi
done

# One source: the two backup entry points source scripts/pg-configured.sh, and define no copy of the function.
for name in backup.sh pre-modify-backup.sh; do
  if grep -qF 'scripts/pg-configured.sh"' "$SRC/$name" && ! grep -q '^pg_configured() {' "$SRC/$name"; then
    pass "$name sources scripts/pg-configured.sh and holds no copy of the detection function"
  else
    fail "$name detection source" "sources pg-configured.sh, no copy" "differs"
  fi
done

echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
