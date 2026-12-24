#!/bin/bash
# scripts/backup.sh: BACKUP_KEEP is the retention count. A value that is not a positive whole number without leading zeros
# (0, abc, 010, -1, 1.5, " 5") must be refused BEFORE anything is written: with the old code `tail -n +$((KEEP + 1))` then
# pruned the archive that was just written (0), failed in arithmetic (abc), or read the number as octal (010 = 8), and the
# run still ended with exit 0 and no backup. A value of 10 or more digits is refused too: 2^64 wrapped to 0 in the
# retention line (KEEP + 1), so the retention deleted every archive, exit 0 (2^63 wraps the same way). An unset or empty BACKUP_KEEP takes the stored or .env count (else 30); with no count source at all nothing is pruned.
# Run: bash scripts/__tests__/backup-keep.test.sh
#
# Every scenario runs in a temp "repo" holding a copy of the script and its own HOME, so the real store/, backups/ and home
# are never touched. BACKUP_SECURITY_BIN is a stub that fails, so the real keychain is never asked.

set -u

if ! command -v sqlite3 >/dev/null 2>&1; then echo "SKIP: sqlite3 not installed"; exit 0; fi

PASS=0; FAIL=0
TMPDIR_BASE="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_BASE"' EXIT
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }
INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"

KEYCHAIN_STUB="$TMPDIR_BASE/security-stub"
printf '#!/bin/bash\nexit 44\n' > "$KEYCHAIN_STUB"; chmod 755 "$KEYCHAIN_STUB"

# mkrepo <name> <old-count>: a temp repo with the script, an empty HOME, a database, and <old-count> older archives (each
# with its checksum sidecar), the oldest first, mtimes in the past so the new archive is always the newest.
mkrepo() {
  local r="$TMPDIR_BASE/$1" i
  mkdir -p "$r/scripts" "$r/store" "$r/home" "$r/backups"
  # BACKUP_SH: another copy of the script (how a mutant is run against these checks)
  cp "${BACKUP_SH:-$INSTALL_DIR/scripts/backup.sh}" "$r/scripts/backup.sh"
  cp "$INSTALL_DIR/scripts/pg-configured.sh" "$r/scripts/"
  sqlite3 "$r/store/claudeclaw.db" 'CREATE TABLE a(x); INSERT INTO a VALUES (1),(2);' >/dev/null
  chmod 600 "$r/store/claudeclaw.db"
  # a valid stamp per archive (month 1 or 2, day 1..28): up to 56 older archives, each one a day apart
  for ((i = 1; i <= $2; i++)); do
    local stamp
    stamp="2020$(printf '%02d' $(( (i - 1) / 28 + 1 )))$(printf '%02d' $(( (i - 1) % 28 + 1 )))"
    : > "$r/backups/claudeclaw-${stamp}-000000.tar.gz"
    : > "$r/backups/claudeclaw-${stamp}-000000.sha256"
    touch -t "${stamp}0000" "$r/backups/claudeclaw-${stamp}-000000.tar.gz" "$r/backups/claudeclaw-${stamp}-000000.sha256"
  done
  echo "$r"
}
# run_in <repo> [VAR=value ...]: the script with the given extra environment; stdout+stderr in $OUT, exit code in $RC.
run_in() { local r="$1"; shift; OUT="$( cd "$r" && env HOME="$r/home" BACKUP_SECURITY_BIN="$KEYCHAIN_STUB" "$@" bash scripts/backup.sh 2>&1 )"; RC=$?; }
# archives <repo>: how many archives the backups directory holds
archives() { ls -1 "$1"/backups/claudeclaw-*.tar.gz 2>/dev/null | wc -l | tr -d ' '; }

echo "(a) a refused value: exit non-zero, a named message, nothing written, the old archives untouched"
for bad in 0 abc 010 -1 1.5 " 5" "5 " "1e2" "+3" 18446744073709551616 9223372036854775808 1000000000; do
  R="$(mkrepo "bad-$(printf '%s' "$bad" | tr -c 'A-Za-z0-9' '_')" 3)"
  run_in "$R" "BACKUP_KEEP=$bad"
  [ "$RC" -ne 0 ] && pass "BACKUP_KEEP='$bad' exits non-zero ($RC)" || fail "BACKUP_KEEP='$bad' exited 0 (output: $OUT)"
  case "$OUT" in *BACKUP_KEEP*) pass "BACKUP_KEEP='$bad' names the variable in its message" ;; *) fail "BACKUP_KEEP='$bad' gave no message naming BACKUP_KEEP: $OUT" ;; esac
  [ "$(archives "$R")" = "3" ] && pass "BACKUP_KEEP='$bad' leaves the 3 old archives (and writes no new one)" || fail "BACKUP_KEEP='$bad': $(archives "$R") archives, expected 3"
  [ -f "$R/backups/claudeclaw-20200101-000000.sha256" ] && pass "BACKUP_KEEP='$bad' leaves the old checksum sidecar" || fail "BACKUP_KEEP='$bad' removed an old sidecar"
done

echo "(b) an unset or empty BACKUP_KEEP prunes nothing below the count (a run with 3 old archives keeps all 4)"
R="$(mkrepo unset 3)"
run_in "$R"
[ "$RC" -eq 0 ] && pass "unset: exits 0" || fail "unset: exit $RC: $OUT"
[ "$(archives "$R")" = "4" ] && pass "unset: 3 old + 1 new = 4 archives" || fail "unset: $(archives "$R") archives, expected 4"
R="$(mkrepo empty 3)"
run_in "$R" "BACKUP_KEEP="
[ "$RC" -eq 0 ] && pass "empty: exits 0" || fail "empty: exit $RC: $OUT"
[ "$(archives "$R")" = "4" ] && pass "empty: 3 old + 1 new = 4 archives" || fail "empty: $(archives "$R") archives, expected 4"

echo "(c) a valid value prunes to exactly that many, the new archive is the one that stays"
R="$(mkrepo keep2 3)"
run_in "$R" "BACKUP_KEEP=2"
[ "$RC" -eq 0 ] && pass "BACKUP_KEEP=2 exits 0" || fail "BACKUP_KEEP=2 exit $RC: $OUT"
[ "$(archives "$R")" = "2" ] && pass "BACKUP_KEEP=2 leaves 2 archives" || fail "BACKUP_KEEP=2 left $(archives "$R") archives"
NEWEST="$(ls -1t "$R"/backups/claudeclaw-*.tar.gz | head -1)"
case "$NEWEST" in */claudeclaw-2020*) fail "the newest archive is an old one: $NEWEST" ;; *) pass "the new archive survived the pruning" ;; esac
[ ! -e "$R/backups/claudeclaw-20200101-000000.sha256" ] && pass "the pruned archive's checksum sidecar is gone too" || fail "a pruned archive left its sidecar"
R="$(mkrepo keep1 2)"
run_in "$R" "BACKUP_KEEP=1"
[ "$RC" -eq 0 ] && [ "$(archives "$R")" = "1" ] && pass "BACKUP_KEEP=1 keeps exactly the new archive" || fail "BACKUP_KEEP=1: exit $RC, $(archives "$R") archives"
R="$(mkrepo keep10 0)"
run_in "$R" "BACKUP_KEEP=10"
[ "$RC" -eq 0 ] && [ "$(archives "$R")" = "1" ] && pass "BACKUP_KEEP=10 (two digits, no leading zero) is accepted" || fail "BACKUP_KEEP=10: exit $RC, $(archives "$R") archives"

echo "(d) the largest accepted value (9 digits) runs and prunes nothing: no overflow in the retention line"
R="$(mkrepo keep9 3)"
run_in "$R" "BACKUP_KEEP=999999999"
[ "$RC" -eq 0 ] && pass "BACKUP_KEEP=999999999 exits 0" || fail "BACKUP_KEEP=999999999 exit $RC: $OUT"
[ "$(archives "$R")" = "4" ] && pass "BACKUP_KEEP=999999999: 3 old + 1 new = 4 archives (nothing pruned)" || fail "BACKUP_KEEP=999999999: $(archives "$R") archives, expected 4"

echo "(e) no BACKUP_KEEP in the environment and no stored or .env count (the runner is not in this temp repo): nothing is pruned, the 30 default is not applied"
R="$(mkrepo no-count-source 40)"
run_in "$R"
[ "$RC" -eq 0 ] && pass "no count source: exits 0 (the archive is written)" || fail "no count source: exit $RC: $OUT"
[ "$(archives "$R")" = "41" ] && pass "no count source: 40 old + 1 new = 41 archives (no prune to 30)" || fail "no count source: $(archives "$R") archives, expected 41"
case "$OUT" in *"no retention this run"*) pass "no count source: a notice says retention did not run" ;; *) fail "no count source: no notice: $OUT" ;; esac

echo
echo "backup-keep: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
