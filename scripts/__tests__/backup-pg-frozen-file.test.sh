#!/bin/bash
# scripts/backup.sh never opens a SQLite database file that is still in the store (store/claudeclaw.db) and archives
# nothing of it: with PostgreSQL configured the archive goes without it, without PostgreSQL the backup is refused.
#
# Cells:
#   B1 PostgreSQL install, the layer set ONE at a time (the environment, the .env file, the marker): the archive has no
#      repo/store/residual-gate-audit.sql and no claudeclaw.db, MANIFEST.txt has no residual line and still says the
#      database is not included, nothing of the frozen file (a marker in it and in its -wal) is anywhere in the archive,
#      the sqlite3 shim logged ZERO calls in the run, and the SHA-256 of the frozen file (and of its -wal) is unchanged
#   B2 the same file without a PostgreSQL layer: the backup is refused (exit 2), nothing is written or pruned, the file
#      is not opened and unchanged
#   B3 the PostgreSQL URL never appears in the output, the archive listing or the MANIFEST (the archived .env may carry it)
#
# SRC_SCRIPTS: another copy of scripts/ (how a mutant is run against these cells).
# Run: bash scripts/__tests__/backup-pg-frozen-file.test.sh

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
ROW_MARK_A='frozen-file-marker-91c2'
ROW_MARK_B='frozen-wal-marker-4be7'
SHIM_LOG="$ROOT/shim.log"
mkdir -p "$ROOT/bin" "$ROOT/nomount"
# the shim only records: any call shows up in the log, and the cells ask for zero
printf '#!/bin/bash\nprintf "sqlite3 %%s\\n" "$*" >> "$SHIM_LOG"\nexit 1\n' > "$ROOT/bin/sqlite3"
chmod +x "$ROOT/bin/sqlite3"

sha_of() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'; else sha256sum "$1" | awk '{print $1}'; fi; }

# mkrepo <name>: a temp install with the scripts, its own empty HOME and a frozen SQLite file with its -wal. No script
# may open either, so they are plain files with a marker each.
mkrepo() {
  local r="$ROOT/$1"
  mkdir -p "$r/scripts/lib" "$r/store" "$r/home"
  printf '[]\n' > "$r/scheduled-tasks.json"
  cp "$SRC/backup.sh" "$SRC/pg-configured.sh" "$SRC/pg-restore-point.sh" "$r/scripts/"
  cp "$SRC/lib/portable.sh" "$r/scripts/lib/" 2>/dev/null || true
  printf '%s\n' "$ROW_MARK_A" > "$r/store/claudeclaw.db"
  printf '%s\n' "$ROW_MARK_B" > "$r/store/claudeclaw.db-wal"
  echo "$r"
}

# run_backup <repo> <layer>: the real script; layer env | file | marker | none (the PostgreSQL layer in ONE place)
run_backup() {
  local r="$1" layer="$2"
  local envs=(PATH="$ROOT/bin:$PATH" HOME="$r/home" BACKUP_SECURITY_BIN=/usr/bin/false SECRET_MOUNT_DIR="$ROOT/nomount" SHIM_LOG="$SHIM_LOG")
  rm -f "$r/.env"
  case "$layer" in
    env) envs+=(FLEET_PG_URL="$URL") ;;
    file) printf 'FLEET_PG_URL=%s\n' "$URL" > "$r/.env" ;;
    marker) envs+=(FLEET_PG_CONFIGURED=1) ;;
  esac
  (cd "$r" && env -i "${envs[@]}" bash scripts/backup.sh 2>&1)
}
newest() { ls -1t "$1"/backups/fleet-archive-*.tar.gz 2>/dev/null | head -1; }
sha_wal() { sha_of "$1/store/claudeclaw.db-wal"; }

for layer in env file marker; do
  R="$(mkrepo b1-$layer)"; : > "$SHIM_LOG"
  DB_BEFORE="$(sha_of "$R/store/claudeclaw.db")"; WAL_BEFORE="$(sha_wal "$R")"
  OUT="$(run_backup "$R" "$layer")"; RC=$?
  A="$(newest "$R")"
  LIST="$(tar -tzf "$A" 2>/dev/null)"
  MAN="$(tar -xzOf "$A" MANIFEST.txt 2>/dev/null)"
  X="$ROOT/x-$layer"; mkdir -p "$X"; tar -xzf "$A" -C "$X" 2>/dev/null

  # This temp home has no backup role passfile, so the database dump cannot run: the archive is still written and the run
  # exits 4 with the explicit message (a PostgreSQL install never exits 0 without its restore point).
  [[ $RC -eq 4 && -n "$A" ]] && grep -q 'NO DATABASE DUMP' <<<"$OUT" && pass "B1 $layer: archive written, exit 4 with NO DATABASE DUMP (no passfile here)" || fail "B1 $layer backup" "exit 4, NO DATABASE DUMP, and an archive" "exit $RC: $(tail -c 300 <<<"$OUT")"
  if ! grep -q 'residual' <<<"$LIST"; then pass "B1 $layer: no residual dump in the archive"; else fail "B1 $layer residual file" "none" "$(grep residual <<<"$LIST")"; fi
  if ! grep -q 'claudeclaw.db' <<<"$LIST"; then pass "B1 $layer: no database file in the archive"; else fail "B1 $layer database" "none" "present"; fi
  if ! grep -qi 'residual' <<<"$MAN"; then pass "B1 $layer: MANIFEST.txt has no residual line"; else fail "B1 $layer MANIFEST" "no residual line" "$(grep -i residual <<<"$MAN")"; fi
  grep -qxF 'database: not included (PostgreSQL install)' <<<"$MAN" && pass "B1 $layer: MANIFEST says the database is not included" || fail "B1 $layer MANIFEST database line" "present" "absent"
  if ! grep -rqE "$ROW_MARK_A|$ROW_MARK_B" "$X" 2>/dev/null; then pass "B1 $layer: nothing of the frozen file is anywhere in the archive"; else fail "B1 $layer frozen content" "none" "found"; fi
  if ! grep -qi 'residual' <<<"$OUT"; then pass "B1 $layer: the run says nothing about residual tables"; else fail "B1 $layer output" "no residual text" "present"; fi
  [[ "$(grep -c '^sqlite3' "$SHIM_LOG")" == "0" ]] && pass "B1 $layer: the sqlite3 shim logged ZERO calls" || fail "B1 $layer sqlite3 calls" "0" "$(grep '^sqlite3' "$SHIM_LOG" | head -2 | tr '\n' '|')"
  [[ "$(sha_of "$R/store/claudeclaw.db")" == "$DB_BEFORE" && "$(sha_wal "$R")" == "$WAL_BEFORE" ]] && pass "B1 $layer: the frozen file and its -wal are byte-identical" || fail "B1 $layer frozen file" "same SHA-256" "changed"
  # (the archive CONTENT may carry the install's own .env, by design; the output, the listing and the MANIFEST must not)
  if ! grep -q "$MARK" <<<"$OUT$LIST$MAN"; then pass "B3 $layer: the PostgreSQL URL is not in the output, the listing or the MANIFEST"; else fail "B3 $layer leak" "no $MARK" "found"; fi
done

# B2: no PostgreSQL layer, the same file: refused before anything is written or pruned
R="$(mkrepo b2)"; : > "$SHIM_LOG"
mkdir -p "$R/backups"; printf 'old\n' > "$R/backups/fleet-archive-20200101-000000.tar.gz"
DB_BEFORE="$(sha_of "$R/store/claudeclaw.db")"; WAL_BEFORE="$(sha_wal "$R")"
OUT="$(BACKUP_KEEP=1 run_backup "$R" none)"; RC=$?
[[ $RC -eq 2 ]] && grep -q 'ABORT -- store/claudeclaw.db exists' <<<"$OUT" && pass "B2: no PostgreSQL layer: refused with exit 2" || fail "B2 refusal" "exit 2 with ABORT" "exit $RC: $(tail -c 300 <<<"$OUT")"
[[ "$(ls "$R/backups")" == "fleet-archive-20200101-000000.tar.gz" ]] && pass "B2: nothing written, nothing pruned" || fail "B2 side effect" "the one old archive" "$(ls "$R/backups" | tr '\n' ' ')"
[[ "$(grep -c '^sqlite3' "$SHIM_LOG")" == "0" ]] && pass "B2: the sqlite3 shim logged ZERO calls" || fail "B2 sqlite3 calls" "0" "$(head -2 "$SHIM_LOG" | tr '\n' '|')"
[[ "$(sha_of "$R/store/claudeclaw.db")" == "$DB_BEFORE" && "$(sha_wal "$R")" == "$WAL_BEFORE" ]] && pass "B2: the frozen file and its -wal are byte-identical" || fail "B2 frozen file" "same SHA-256" "changed"

echo ""
echo "backup-pg-frozen-file: ${PASS} passed, ${FAIL} failed"
[[ $FAIL -eq 0 ]]
