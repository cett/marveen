#!/bin/bash
# The operations scripts around the database: pre-modify-backup.sh and verify-restore.sh must not open a SQLite database
# file that is still in the store (store/claudeclaw.db) and must not say they captured or checked a database.
#
# Every cell runs the real script in a throwaway install root (a copy of scripts/ and a plain file as the old database)
# with the PostgreSQL layer set ONE at a time (the environment, the .env file, the marker). A PATH shim for sqlite3 logs
# every call, so "never opened the file" is measured, not read off the code. The URL is a placeholder with a marker
# string; it must never reach any output.
#
# Cells:
#   P1  pre-modify-backup on PostgreSQL: no database snapshot, the NOT captured line, exit 0, zero sqlite3 calls; P1b the
#       newest dump is named (a probe dump never is); P1c no dump is said so
#   P2  pre-modify-backup without PostgreSQL but with the SQLite file: refused (exit 1), nothing created or pruned;
#       P2b without the file: a snapshot whose last line says DATABASE NOT INCLUDED
#   P3  pre-modify-backup with the helper missing: refuses (exit 1) before it creates a snapshot directory
#   V1  verify-restore of a PostgreSQL archive: exit 0, says the database was NOT checked, the file in the install is
#       untouched; V2 of an old SQLite archive: NOT VERIFIED (exit 3); both with zero sqlite3 calls
#
# SRC_SCRIPTS: another copy of scripts/ (how a mutant is run against these cells).
# Run: bash scripts/__tests__/pg-aware-ops-scripts.test.sh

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
SHIM_LOG="$ROOT/shim.log"
mkdir -p "$ROOT/bin" "$ROOT/home" "$ROOT/nomount"
printf '#!/bin/bash\nprintf "sqlite3 %%s\\n" "$*" >> "$SHIM_LOG"\nexit 1\n' > "$ROOT/bin/sqlite3"
chmod +x "$ROOT/bin/sqlite3"

sha_of() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'; else sha256sum "$1" | awk '{print $1}'; fi; }

# mk_install <name> [nohelper] [nodb]: a throwaway install, by default with the old database file
mk_install() {
  local r="$ROOT/$1"
  mkdir -p "$r/scripts/lib" "$r/store"
  cp "$SRC/pre-modify-backup.sh" "$SRC/verify-restore.sh" "$r/scripts/"
  cp "$SRC/lib/portable.sh" "$r/scripts/lib/" 2>/dev/null || true
  [[ "${2:-}" == nohelper ]] || cp "$SRC/pg-configured.sh" "$r/scripts/"
  [[ "${3:-}" == nodb ]] || printf 'placeholder of an old SQLite database\n' > "$r/store/claudeclaw.db"
  echo "$r"
}

# run_in <install> <layer> <script> [args...]: sets OUT (stdout + stderr), RC. The PostgreSQL layer is set in ONE place:
#   env | file | marker | none.
run_in() {
  local r="$1" layer="$2" script="$3"
  shift 3
  local envs=(PATH="$ROOT/bin:$PATH" HOME="$ROOT/home" SHIM_LOG="$SHIM_LOG" SECRET_MOUNT_DIR="$ROOT/nomount")
  printf 'OTHER_KEY=1\n' > "$r/.env"
  case "$layer" in
    env) envs+=(MARVEEN_PG_URL="$URL") ;;
    file) printf 'MARVEEN_PG_URL=%s\n' "$URL" >> "$r/.env" ;;
    marker) envs+=(MARVEEN_PG_CONFIGURED=1) ;;
    none) ;;
  esac
  [[ -n "${EXTRA_ENV:-}" ]] && envs+=("$EXTRA_ENV")
  OUT="$(cd "$r" && env -i "${envs[@]}" bash "scripts/$script" "$@" 2>&1 </dev/null)"; RC=$?
}

shim_calls() { grep -c "^sqlite3" "$SHIM_LOG" 2>/dev/null || true; }
reset_log() { : > "$SHIM_LOG"; }
no_leak() { if ! grep -q "$MARK" <<<"$OUT"; then pass "$1: the URL is not in the output"; else fail "$1 leak" "no $MARK" "found"; fi; }

# ---------------------------------------------------------------------------------------------------------------------
echo "pre-modify-backup.sh"
for layer in env file marker; do
  R="$(mk_install p1-$layer)"; reset_log
  FROZEN_BEFORE="$(sha_of "$R/store/claudeclaw.db")"
  EXTRA_ENV="PG_DRILL_DUMP_DIR=$ROOT/no-dumps" run_in "$R" "$layer" pre-modify-backup.sh p1
  SNAP="$(ls -1d "$R"/store/backups/*-p1 2>/dev/null | head -1)"
  [[ $RC -eq 0 ]] && pass "P1 $layer: exit 0" || fail "P1 $layer exit" "0" "$RC"
  [[ -n "$SNAP" && ! -e "$SNAP/claudeclaw.db" ]] && pass "P1 $layer: no database in the snapshot" || fail "P1 $layer snapshot" "a snapshot dir without claudeclaw.db" "${SNAP:-none}"
  if grep -qF 'db: NOT captured (PostgreSQL install): the database is in PostgreSQL; the newest nightly dump is the restore point' <<<"$OUT"; then pass "P1 $layer: the NOT captured line"; else fail "P1 $layer NOT captured" "the line" "absent"; fi
  if [[ "$(tail -n 1 <<<"$OUT")" == *'-- DATABASE NOT INCLUDED (PostgreSQL install)' ]]; then pass "P1 $layer: the LAST line says DATABASE NOT INCLUDED"; else fail "P1 $layer last line" "ends with -- DATABASE NOT INCLUDED (PostgreSQL install)" "$(tail -n 1 <<<"$OUT")"; fi
  [[ "$(shim_calls)" == "0" ]] && pass "P1 $layer: zero sqlite3 calls" || fail "P1 $layer sqlite3 calls" "0" "$(shim_calls)"
  [[ "$(sha_of "$R/store/claudeclaw.db")" == "$FROZEN_BEFORE" ]] && pass "P1 $layer: the old database file is unchanged" || fail "P1 $layer old file" "same sha" "changed"
  no_leak "P1 $layer"
done

# P1b: the newest nightly dump is named with its age; a probe dump and a foreign file never are
DUMPS="$ROOT/dumps"; mkdir -p "$DUMPS"
touch -t 202611260330 "$DUMPS/marveen-20261126-033014.dump"
touch -t 202611270330 "$DUMPS/marveen-20261127-033014.dump"
touch "$DUMPS/marveen-probe-20261128.dump" "$DUMPS/notes.txt"
R="$(mk_install p1b)"
EXTRA_ENV="PG_DRILL_DUMP_DIR=$DUMPS" run_in "$R" env pre-modify-backup.sh p1b
if grep -qE 'newest dump: marveen-20261127-033014\.dump \([0-9]+ h old\)' <<<"$OUT"; then pass "P1b: the newest nightly dump is named with its age"; else fail "P1b newest dump" "marveen-20261127-033014.dump (N h old)" "$(grep 'dump' <<<"$OUT" | head -2 | tr '\n' '|')"; fi
if ! grep -q 'probe' <<<"$OUT"; then pass "P1b: a probe dump is never named"; else fail "P1b probe" "no probe name" "named"; fi
# P1c: no dump at all
R="$(mk_install p1c)"
EXTRA_ENV="PG_DRILL_DUMP_DIR=$ROOT/empty-dumps" run_in "$R" env pre-modify-backup.sh p1c
if grep -q 'newest dump: none found' <<<"$OUT"; then pass "P1c: no dump is said so"; else fail "P1c no dump" "newest dump: none found" "$(head -c 200 <<<"$OUT")"; fi

# P2: the old database file and no PostgreSQL layer: refused, nothing created, the old snapshots stay. Twelve seeded
# snapshots make a rotation visible (the script keeps ten).
R="$(mk_install p2)"; reset_log
for i in 01 02 03 04 05 06 07 08 09 10 11 12; do mkdir -p "$R/store/backups/202001${i}-000000-old"; done
BEFORE="$(ls "$R/store/backups" | tr '\n' ' ')"
run_in "$R" none pre-modify-backup.sh p2
if [[ $RC -eq 1 ]] && grep -q 'ERROR -- store/claudeclaw.db exists' <<<"$OUT"; then pass "P2: no PostgreSQL layer: refused with exit 1"; else fail "P2 refusal" "exit 1 and the error" "exit $RC: $(head -c 200 <<<"$OUT")"; fi
if [[ "$(ls "$R/store/backups" | tr '\n' ' ')" == "$BEFORE" && "$(shim_calls)" == "0" ]]; then pass "P2: nothing created, nothing pruned, zero sqlite3 calls"; else fail "P2 side effect" "the twelve old snapshots" "$(ls "$R/store/backups" | tr '\n' ' ')"; fi

# P2b: no database file and no PostgreSQL layer: the snapshot is taken and says it holds no database
R="$(mk_install p2b helper nodb)"
run_in "$R" none pre-modify-backup.sh p2b
if [[ $RC -eq 0 && "$(tail -n 1 <<<"$OUT")" == *'-- DATABASE NOT INCLUDED (no PostgreSQL configured)' ]]; then pass "P2b: no database, no PostgreSQL: DATABASE NOT INCLUDED, exit 0"; else fail "P2b last line" "exit 0, DATABASE NOT INCLUDED (no PostgreSQL configured)" "exit $RC: $(tail -n 1 <<<"$OUT")"; fi

# P3: the helper is missing: refuse loudly, before any snapshot directory exists
R="$(mk_install p3 nohelper)"; reset_log
run_in "$R" none pre-modify-backup.sh p3
if [[ $RC -eq 1 ]] && grep -q 'pg-configured.sh is missing' <<<"$OUT"; then pass "P3: helper missing: exit 1 with the error"; else fail "P3 helper missing" "exit 1 and the error" "exit $RC: $(head -c 160 <<<"$OUT")"; fi
if [[ -z "$(ls -A "$R/store/backups" 2>/dev/null)" && "$(shim_calls)" == "0" ]]; then pass "P3: helper missing: no snapshot directory, zero sqlite3 calls"; else fail "P3 side effect" "nothing created" "something was"; fi

# ---------------------------------------------------------------------------------------------------------------------
echo "verify-restore.sh"
# a PostgreSQL archive (no database inside, the MANIFEST says so) and a SQLite archive of the old kind
STAGE="$ROOT/stage-pg"; mkdir -p "$STAGE/repo"
printf 'database: not included (PostgreSQL install)\n' > "$STAGE/MANIFEST.txt"; echo placeholder > "$STAGE/repo/placeholder.txt"
tar -czf "$ROOT/pg.tar.gz" -C "$STAGE" MANIFEST.txt repo
STAGE="$ROOT/stage-sqlite"; mkdir -p "$STAGE/repo/store"
printf 'manifest\n' > "$STAGE/MANIFEST.txt"
printf 'placeholder of an old SQLite database\n' > "$STAGE/repo/store/claudeclaw.db"
tar -czf "$ROOT/sqlite.tar.gz" -C "$STAGE" MANIFEST.txt repo

for layer in env file marker none; do
  R="$(mk_install v1-$layer)"; reset_log
  FROZEN_BEFORE="$(sha_of "$R/store/claudeclaw.db")"
  run_in "$R" "$layer" verify-restore.sh "$ROOT/pg.tar.gz"
  [[ $RC -eq 0 ]] && pass "V1 $layer: PostgreSQL archive: exit 0" || fail "V1 $layer exit" "0" "$RC: $(tail -c 200 <<<"$OUT")"
  grep -q 'the database was NOT checked or compared' <<<"$OUT" && pass "V1 $layer: says the database was NOT checked" || fail "V1 $layer note" "the NOT checked note" "absent"
  run_in "$R" "$layer" verify-restore.sh "$ROOT/sqlite.tar.gz"
  if [[ $RC -eq 3 ]] && grep -q 'NOT VERIFIED' <<<"$OUT" && ! grep -q 'ALL CHECKS PASSED' <<<"$OUT"; then pass "V2 $layer: old SQLite archive: NOT VERIFIED (exit 3)"; else fail "V2 $layer" "exit 3, NOT VERIFIED, no ALL CHECKS PASSED" "exit $RC"; fi
  [[ "$(shim_calls)" == "0" && "$(sha_of "$R/store/claudeclaw.db")" == "$FROZEN_BEFORE" ]] && pass "V1/V2 $layer: zero sqlite3 calls, the install's file is unchanged" || fail "V1/V2 $layer database" "untouched" "$(shim_calls) calls"
  no_leak "V1/V2 $layer"
done

echo ""
echo "pg-aware-ops-scripts: ${PASS} passed, ${FAIL} failed"
[[ $FAIL -eq 0 ]]
