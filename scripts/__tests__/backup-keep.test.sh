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

PASS=0; FAIL=0
TMPDIR_BASE="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_BASE"' EXIT
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }
INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"

KEYCHAIN_STUB="$TMPDIR_BASE/security-stub"
printf '#!/bin/bash\nexit 44\n' > "$KEYCHAIN_STUB"; chmod 755 "$KEYCHAIN_STUB"

# mkrepo <name> <old-count>: a temp PostgreSQL install with the script, an empty HOME, and <old-count> older archives (each
# with its checksum sidecar), the oldest first, mtimes in the past so the new archive is always the newest.
mkrepo() {
  local r="$TMPDIR_BASE/$1" i
  mkdir -p "$r/scripts" "$r/store" "$r/home" "$r/backups"
  # BACKUP_SH: another copy of the script (how a mutant is run against these checks)
  cp "${BACKUP_SH:-$INSTALL_DIR/scripts/backup.sh}" "$r/scripts/backup.sh"
  cp "$INSTALL_DIR/scripts/pg-configured.sh" "$INSTALL_DIR/scripts/pg-restore-point.sh" "$r/scripts/"
  mkdir -p "$r/scripts/lib" && cp "$INSTALL_DIR/scripts/lib/portable.sh" "$r/scripts/lib/"
  # the main-agent notice goes to this stub, which appends its argument to notify.log next to it (never to the dashboard)
  cat > "$r/notify-stub" <<'STUB'
#!/bin/bash
printf '%s\n' "$1" >> "$(dirname "$0")/notify.log"
STUB
  chmod 755 "$r/notify-stub"
  # a stub that cannot deliver the notice (the dashboard is down)
  printf '#!/bin/bash\nexit 1\n' > "$r/notify-fail"; chmod 755 "$r/notify-fail"
  : > "$r/store/.pg-installed"   # the marker of a PostgreSQL install
  # The dump step runs on every PostgreSQL install. These stubs stand for psql, pg_dump and pg_restore (a 16.x server, a
  # placeholder dump), so the retention cells below see the dump the way a real install writes it. No database is involved.
  mkdir -p "$r/pgbin"
  cat > "$r/pgbin/pgstub" <<'PGSTUB'
#!/bin/bash
case "$(basename "$0")" in
  psql) if [[ "$*" == *--version* ]]; then echo "psql (PostgreSQL) 16.0"; else echo 160000; fi ;;
  pg_dump)
    if [[ "$*" == *--version* ]]; then echo "pg_dump (PostgreSQL) 16.0"; exit 0; fi
    out=""; while [[ $# -gt 0 ]]; do [[ "$1" == -f ]] && out="$2"; shift; done
    printf 'PGDMP-stub\n' > "$out" ;;
  pg_restore) if [[ "$*" == *--version* ]]; then echo "pg_restore (PostgreSQL) 16.0"; fi; exit 0 ;;
esac
PGSTUB
  chmod 755 "$r/pgbin/pgstub"
  for t in psql pg_dump pg_restore; do ln -s pgstub "$r/pgbin/$t"; done
  printf '*:*:*:*:stub\n' > "$r/home/.pgpass-fleet-backup"; chmod 600 "$r/home/.pgpass-fleet-backup"
  # a valid stamp per archive (month 1 or 2, day 1..28): up to 56 older archives, each one a day apart
  for ((i = 1; i <= $2; i++)); do
    local stamp
    stamp="2020$(printf '%02d' $(( (i - 1) / 28 + 1 )))$(printf '%02d' $(( (i - 1) % 28 + 1 )))"
    : > "$r/backups/fleet-archive-${stamp}-000000.tar.gz"
    : > "$r/backups/fleet-archive-${stamp}-000000.sha256"
    touch -t "${stamp}0000" "$r/backups/fleet-archive-${stamp}-000000.tar.gz" "$r/backups/fleet-archive-${stamp}-000000.sha256"
  done
  echo "$r"
}
# run_in <repo> [VAR=value ...]: the script with the given extra environment; stdout+stderr in $OUT, exit code in $RC.
run_in() { local r="$1"; shift; sleep 1; OUT="$( cd "$r" && env HOME="$r/home" BACKUP_SECURITY_BIN="$KEYCHAIN_STUB" BACKUP_NOTIFY_CMD="$r/notify-stub" PG_DRILL_BIN_DIR="$r/pgbin" "$@" bash scripts/backup.sh 2>&1 )"; RC=$?; }
# archives <repo>: how many archives the backups directory holds
archives() { ls -1 "$1"/backups/fleet-archive-*.tar.gz "$1"/backups/claudeclaw-*.tar.gz 2>/dev/null | wc -l | tr -d ' '; }

echo "(a) a refused value: exit non-zero, a named message, nothing written, the old archives untouched"
for bad in 0 abc 010 -1 1.5 " 5" "5 " "1e2" "+3" 18446744073709551616 9223372036854775808 1000000000; do
  R="$(mkrepo "bad-$(printf '%s' "$bad" | tr -c 'A-Za-z0-9' '_')" 3)"
  run_in "$R" "BACKUP_KEEP=$bad"
  [ "$RC" -ne 0 ] && pass "BACKUP_KEEP='$bad' exits non-zero ($RC)" || fail "BACKUP_KEEP='$bad' exited 0 (output: $OUT)"
  case "$OUT" in *BACKUP_KEEP*) pass "BACKUP_KEEP='$bad' names the variable in its message" ;; *) fail "BACKUP_KEEP='$bad' gave no message naming BACKUP_KEEP: $OUT" ;; esac
  [ "$(archives "$R")" = "3" ] && pass "BACKUP_KEEP='$bad' leaves the 3 old archives (and writes no new one)" || fail "BACKUP_KEEP='$bad': $(archives "$R") archives, expected 3"
  [ -f "$R/backups/fleet-archive-20200101-000000.sha256" ] && pass "BACKUP_KEEP='$bad' leaves the old checksum sidecar" || fail "BACKUP_KEEP='$bad' removed an old sidecar"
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
echo 2 > "$R/backups/.applied-keep"   # the count was applied before: the guard (f) does not hold this prune
run_in "$R" "BACKUP_KEEP=2"
[ "$RC" -eq 0 ] && pass "BACKUP_KEEP=2 exits 0" || fail "BACKUP_KEEP=2 exit $RC: $OUT"
[ "$(archives "$R")" = "2" ] && pass "BACKUP_KEEP=2 leaves 2 archives" || fail "BACKUP_KEEP=2 left $(archives "$R") archives"
NEWEST="$(ls -1t "$R"/backups/fleet-archive-*.tar.gz | head -1)"
case "$NEWEST" in */fleet-archive-2020*) fail "the newest archive is an old one: $NEWEST" ;; *) pass "the new archive survived the pruning" ;; esac
[ ! -e "$R/backups/fleet-archive-20200101-000000.sha256" ] && pass "the pruned archive's checksum sidecar is gone too" || fail "a pruned archive left its sidecar"
R="$(mkrepo keep1 2)"
echo 1 > "$R/backups/.applied-keep"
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

# (f) and (g) of scripts/__tests__/backup-keep.test.sh: the retention guard.
# A held count is PENDING (not applied) until it has waited; tests age the pending record instead of sleeping.
pend_age() { echo "$1 $(( $(date +%s) - 25000 ))" > "$R/backups/.pending-keep"; }
pend_now() { echo "$1 $(date +%s)" > "$R/backups/.pending-keep"; }
echo "(f) retention guard: a run that would delete more than one archive is held when the count is new or lower; the held count prunes on a later run once it has waited; a normal daily run is not held"
R="$(mkrepo guard 40)"
run_in "$R" "BACKUP_KEEP=30"
[ "$RC" -eq 0 ] && pass "first run with a count (old .env value): exits 0" || fail "guard first run: exit $RC: $OUT"
[ "$(archives "$R")" = "41" ] && pass "first run: 11 would go, nothing pruned (40 old + 1 new = 41)" || fail "guard first run: $(archives "$R") archives, expected 41"
[ ! -e "$R/backups/.applied-keep" ] && pass "first run records no applied count (a held count is not applied)" || fail "guard first run wrote an applied count"
[ "$(cut -d' ' -f1 "$R/backups/.pending-keep" 2>/dev/null)" = "30" ] && pass "first run records 30 as pending" || fail "guard first run: no pending 30"
[ "$(wc -l < "$R/notify.log" 2>/dev/null | tr -d ' ')" = "1" ] && pass "first run notifies the main agent once" || fail "guard first run: notify log: $(cat "$R/notify.log" 2>/dev/null)"
case "$OUT" in *"nothing is pruned"*) pass "first run says nothing was pruned" ;; *) fail "guard first run: no notice: $OUT" ;; esac
pend_age 30
run_in "$R" "BACKUP_KEEP=30"
[ "$(archives "$R")" = "30" ] && pass "the held count, aged, prunes to 30 on the next run" || fail "guard aged run: $(archives "$R") archives, expected 30"
[ "$(cat "$R/backups/.applied-keep" 2>/dev/null)" = "30" ] && pass "the pruning run records 30 as applied" || fail "guard aged run: no applied 30"
[ ! -e "$R/backups/.pending-keep" ] && pass "the pending record is removed after pruning" || fail "guard aged run left a pending record"
sleep 1
run_in "$R" "BACKUP_KEEP=30"
[ "$(archives "$R")" = "30" ] && pass "a normal daily run (one over the count) prunes that one and is not held" || fail "guard daily run: $(archives "$R") archives, expected 30"
[ "$(wc -l < "$R/notify.log" | tr -d ' ')" = "1" ] && pass "a normal daily run sends no notice" || fail "guard daily run: extra notice"
sleep 1
run_in "$R" "BACKUP_KEEP=10"
[ "$(archives "$R")" = "31" ] && pass "a lowered count (10) is held: 31 archives, nothing pruned" || fail "guard lowered: $(archives "$R") archives, expected 31"
[ "$(cut -d' ' -f1 "$R/backups/.pending-keep" 2>/dev/null)" = "10" ] && pass "the lowered count is pending" || fail "guard lowered: pending is not 10"
[ "$(cat "$R/backups/.applied-keep" 2>/dev/null)" = "30" ] && pass "the lowered count does not change the applied 30" || fail "guard lowered changed the applied count"
[ "$(wc -l < "$R/notify.log" | tr -d ' ')" = "2" ] && pass "the lowered count notifies the main agent" || fail "guard lowered: notify log: $(cat "$R/notify.log")"
pend_age 10
run_in "$R" "BACKUP_KEEP=10"
[ "$(archives "$R")" = "10" ] && pass "the aged lowered count prunes to 10" || fail "guard lowered aged: $(archives "$R") archives, expected 10"

echo "(g) retention guard: pending counts, notification failure, damaged records"
R="$(mkrepo g-changed 40)"
run_in "$R" "BACKUP_KEEP=10"
[ "$(archives "$R")" = "41" ] && pass "g: a held 10 prunes nothing (41 archives)" || fail "g: $(archives "$R") archives, expected 41"
[ ! -e "$R/backups/.applied-keep" ] && pass "g: a held 10 is not recorded as applied" || fail "g: a held 10 was recorded as applied"
sleep 1
run_in "$R" "BACKUP_KEEP=20"
[ "$(archives "$R")" = "42" ] && pass "g: a changed 20 is held too (42 archives, nothing pruned)" || fail "g: changed 20: $(archives "$R") archives, expected 42"
[ "$(cut -d' ' -f1 "$R/backups/.pending-keep")" = "20" ] && pass "g: the pending count follows the new value" || fail "g: pending did not follow 20"
[ "$(wc -l < "$R/notify.log" | tr -d ' ')" = "2" ] && pass "g: a changed value while held sends a new notice (2 in all)" || fail "g: changed value notify log: $(cat "$R/notify.log")"
R="$(mkrepo g-notify-fail 40)"
run_in "$R" "BACKUP_KEEP=30" "BACKUP_NOTIFY_CMD=$R/notify-fail"
[ "$RC" -eq 3 ] && pass "g: a held run whose notice fails exits 3" || fail "g: notice failure exit $RC, expected 3: $OUT"
[ "$(archives "$R")" = "41" ] && pass "g: a held run whose notice fails keeps every archive" || fail "g: notice failure: $(archives "$R") archives"
[ ! -e "$R/backups/.pending-keep" ] && pass "g: a failed notice records no pending count" || fail "g: a failed notice left a pending record"
case "$OUT" in *"could not be notified"*) pass "g: the failure is printed" ;; *) fail "g: no failure line: $OUT" ;; esac
# the held-retention error line starts by saying the archive itself was made: the failure is the retention, not the backup
grep -q '^backup: the archive was created' <<<"$OUT" && pass "g: the held-retention error starts with the archive being created" || fail "g: held-retention error does not start with the archive: $OUT"
R="$(mkrepo g-damaged 40)"
echo "abc1" > "$R/backups/.applied-keep"
run_in "$R" "BACKUP_KEEP=30"
[ "$(archives "$R")" = "41" ] && pass "g: a damaged applied record is no record: the count is held" || fail "g: damaged applied: $(archives "$R") archives, expected 41"
R="$(mkrepo g-young 40)"
pend_now 30
before="$(cat "$R/backups/.pending-keep")"
run_in "$R" "BACKUP_KEEP=30"
[ "$(archives "$R")" = "41" ] && pass "g: a young pending count is still held" || fail "g: young pending pruned: $(archives "$R") archives"
[ "$(cat "$R/backups/.pending-keep")" = "$before" ] && pass "g: holding the same count keeps its original timestamp" || fail "g: pending timestamp was reset"

echo "(h) a failed notice keeps everything, twice in a row, and the next successful notice is what records the hold"
R="$(mkrepo h-fail-twice 40)"
run_in "$R" "BACKUP_KEEP=10" "BACKUP_NOTIFY_CMD=$R/notify-fail"
[ "$RC" -eq 3 ] && pass "h: first failed notice exits 3" || fail "h: first failed notice exit $RC"
sleep 1
run_in "$R" "BACKUP_KEEP=10" "BACKUP_NOTIFY_CMD=$R/notify-fail"
[ "$RC" -eq 3 ] && pass "h: second failed notice in a row exits 3 again (it signals again)" || fail "h: second failed notice exit $RC"
[ "$(archives "$R")" = "42" ] && pass "h: two failed notices keep every archive (40 old + 2 new = 42)" || fail "h: $(archives "$R") archives, expected 42"
[ ! -e "$R/backups/.pending-keep" ] && [ ! -e "$R/backups/.applied-keep" ] && pass "h: no count is recorded after failed notices" || fail "h: a count was recorded after failed notices"
sleep 1
run_in "$R" "BACKUP_KEEP=10"
[ "$RC" -eq 0 ] && pass "h: a successful notice afterwards exits 0" || fail "h: successful notice exit $RC"
[ "$(cut -d' ' -f1 "$R/backups/.pending-keep" 2>/dev/null)" = "10" ] && pass "h: the successful notice records the hold as pending" || fail "h: no pending 10 after the successful notice"
[ "$(archives "$R")" = "43" ] && pass "h: still nothing pruned (43 archives)" || fail "h: $(archives "$R") archives, expected 43"

echo "(i) missing or damaged state files never cause a deletion"
R="$(mkrepo i-missing 40)"
run_in "$R" "BACKUP_KEEP=30"
[ "$(archives "$R")" = "41" ] && pass "i: no state file at all: held, nothing pruned" || fail "i: missing state: $(archives "$R") archives, expected 41"
R="$(mkrepo i-damaged-pending 40)"
echo "30" > "$R/backups/.pending-keep"
run_in "$R" "BACKUP_KEEP=30"
[ "$(archives "$R")" = "41" ] && pass "i: a pending record without a time is no record: held" || fail "i: damaged pending pruned: $(archives "$R") archives"
R="$(mkrepo i-damaged-applied 40)"
printf 'abc1\n' > "$R/backups/.applied-keep"
run_in "$R" "BACKUP_KEEP=30"
[ "$(archives "$R")" = "41" ] && pass "i: a damaged applied record is no record: held" || fail "i: damaged applied pruned: $(archives "$R") archives"
R="$(mkrepo i-pending-no-applied-garbage 40)"
printf '30 %s\nextra\n' "$(date +%s)" > "$R/backups/.pending-keep"
run_in "$R" "BACKUP_KEEP=30"
[ "$(archives "$R")" = "41" ] && pass "i: a multi-line pending record is no record: held" || fail "i: multi-line pending pruned: $(archives "$R") archives"

echo "(j) a new or lower count is announced before its first deletion, even when that deletion is one archive"
R="$(mkrepo p4-keep1 1)"
run_in "$R" "BACKUP_KEEP=1"
[ "$RC" -eq 0 ] && pass "j: keep=1 with one old archive: exits 0" || fail "j: keep=1 exit $RC: $OUT"
[ "$(archives "$R")" = "2" ] && pass "j: keep=1 holds the one old archive (2 archives: old + new)" || fail "j: keep=1: $(archives "$R") archives, expected 2"
[ "$(wc -l < "$R/notify.log" | tr -d ' ')" = "1" ] && pass "j: keep=1 notifies the main agent" || fail "j: keep=1 notify log: $(cat "$R/notify.log" 2>/dev/null)"
[ "$(cut -d' ' -f1 "$R/backups/.pending-keep" 2>/dev/null)" = "1" ] && pass "j: keep=1 records 1 as pending" || fail "j: keep=1: no pending 1"
pend_age 1
sleep 1
run_in "$R" "BACKUP_KEEP=1"
[ "$(archives "$R")" = "1" ] && pass "j: the aged keep=1 prunes the old archive" || fail "j: aged keep=1: $(archives "$R") archives, expected 1"
R="$(mkrepo p4-30to29 29)"
echo 30 > "$R/backups/.applied-keep"
run_in "$R" "BACKUP_KEEP=29"
[ "$(archives "$R")" = "30" ] && pass "j: 30 -> 29 holds the one archive that would go (30 archives: 29 old + new)" || fail "j: 30 -> 29: $(archives "$R") archives, expected 30"
[ "$(cut -d' ' -f1 "$R/backups/.pending-keep" 2>/dev/null)" = "29" ] && pass "j: 30 -> 29 records 29 as pending" || fail "j: 30 -> 29: no pending 29"
[ "$(cat "$R/backups/.applied-keep")" = "30" ] && pass "j: 30 -> 29 keeps 30 as applied" || fail "j: 30 -> 29 changed the applied count"
[ "$(wc -l < "$R/notify.log" | tr -d ' ')" = "1" ] && pass "j: 30 -> 29 notifies once" || fail "j: 30 -> 29 notify log: $(cat "$R/notify.log" 2>/dev/null)"
R="$(mkrepo p4-daily 30)"
echo 30 > "$R/backups/.applied-keep"
run_in "$R" "BACKUP_KEEP=30"
[ "$(archives "$R")" = "30" ] && pass "j: an unchanged count (30) prunes its one daily archive at once" || fail "j: unchanged 30: $(archives "$R") archives, expected 30"
[ ! -e "$R/notify.log" ] && pass "j: an unchanged count sends no notice" || fail "j: unchanged count notified: $(cat "$R/notify.log")"
R="$(mkrepo p4-quiet-lower 5)"
echo 30 > "$R/backups/.applied-keep"
run_in "$R" "BACKUP_KEEP=29"
[ "$(archives "$R")" = "6" ] && pass "j: a lower count that deletes nothing deletes nothing (6 archives)" || fail "j: quiet lower: $(archives "$R") archives, expected 6"
[ "$(cat "$R/backups/.applied-keep")" = "30" ] && pass "j: a lower count that deletes nothing leaves the applied 30 (its first deletion is held)" || fail "j: quiet lower recorded $(cat "$R/backups/.applied-keep")"
R="$(mkrepo p4-quiet-then-delete 5)"
echo 30 > "$R/backups/.applied-keep"
run_in "$R" "BACKUP_KEEP=29"
sleep 1
R2="$R"
for ((i = 6; i <= 29; i++)); do : > "$R2/backups/fleet-archive-2020$(printf '%02d' $(( (i - 1) / 28 + 1 )))$(printf '%02d' $(( (i - 1) % 28 + 1 )))-000000.tar.gz"; done
sleep 1  # the archive name has a one-second stamp: a second run in the same second would overwrite the first one's archive
run_in "$R" "BACKUP_KEEP=29"
[ "$(archives "$R")" = "31" ] && pass "j: after the quiet lower count, the first real deletion is held (31 archives, nothing pruned)" || fail "j: quiet then delete: $(archives "$R") archives, expected 31"
[ "$(cut -d' ' -f1 "$R/backups/.pending-keep" 2>/dev/null)" = "29" ] && pass "j: that held deletion records 29 as pending" || fail "j: quiet then delete: no pending 29"

echo "(k) a confirmed lower-count deletion is recorded, so the next single surplus archive is not held again"
R="$(mkrepo k-confirmed-lower 12)"
echo 30 > "$R/backups/.applied-keep"
echo "10 0" > "$R/backups/.pending-keep"   # held before with this count, and long enough ago: this run prunes
run_in "$R" "BACKUP_KEEP=10"
[ "$(archives "$R")" = "10" ] && pass "k: the confirmed lower count prunes to 10" || fail "k: confirmed prune: $(archives "$R") archives, expected 10"
[ "$(cat "$R/backups/.applied-keep")" = "10" ] && pass "k: the confirmed deletion records 10 as applied" || fail "k: applied after confirmed prune: $(cat "$R/backups/.applied-keep" 2>/dev/null), expected 10"
sleep 1  # one-second archive stamp
: > "$R/backups/fleet-archive-20991231-235959.tar.gz"
run_in "$R" "BACKUP_KEEP=10"
[ "$(archives "$R")" = "10" ] && pass "k: the next single surplus archive is pruned at once (10 archives)" || fail "k: next surplus: $(archives "$R") archives, expected 10"
[ ! -e "$R/notify.log" ] && pass "k: the next surplus deletion sends no notice" || fail "k: next surplus notified: $(cat "$R/notify.log")"

echo "(l) old claudeclaw- and new fleet-archive- archives share one count: the oldest go, whatever the name"
R="$(mkrepo mixed-names 4)"   # fleet-archive-20200101..04 (mkrepo's names)
# 01 and 02 become legacy claudeclaw- archives (mv keeps their mtimes, so the order is by age, not by name)
mv "$R/backups/fleet-archive-20200101-000000.tar.gz" "$R/backups/claudeclaw-20200101-000000.tar.gz"
mv "$R/backups/fleet-archive-20200101-000000.sha256" "$R/backups/claudeclaw-20200101-000000.sha256"
mv "$R/backups/fleet-archive-20200102-000000.tar.gz" "$R/backups/claudeclaw-20200102-000000.tar.gz"
mv "$R/backups/fleet-archive-20200102-000000.sha256" "$R/backups/claudeclaw-20200102-000000.sha256"
echo 4 > "$R/backups/.applied-keep"
echo "2 0" > "$R/backups/.pending-keep"   # held before with this count, and long enough ago: this run prunes
run_in "$R" "BACKUP_KEEP=2"
[ "$RC" -eq 0 ] && pass "l: the mixed archives prune to 2, exit 0" || fail "l: mixed prune exit $RC: $OUT"
[ "$(archives "$R")" = "2" ] && pass "l: 4 old (2 per name) + 1 new = 2 left, counted across both names" || fail "l: $(archives "$R") archives left, expected 2: $(ls "$R/backups" | tr '\n' ' ')"
[ ! -e "$R/backups/claudeclaw-20200101-000000.tar.gz" ] && [ ! -e "$R/backups/claudeclaw-20200101-000000.sha256" ] && pass "l: the oldest legacy archive and its sidecar are pruned" || fail "l: oldest claudeclaw- survived"
[ ! -e "$R/backups/claudeclaw-20200102-000000.tar.gz" ] && pass "l: a legacy archive in the middle is pruned too" || fail "l: middle legacy archive survived: $(ls "$R/backups" | tr '\n' ' ')"
[ ! -e "$R/backups/fleet-archive-20200103-000000.tar.gz" ] && pass "l: the new-name archive beyond the count is pruned" || fail "l: fleet-archive 03 survived: $(ls "$R/backups" | tr '\n' ' ')"
[ -f "$R/backups/fleet-archive-20200104-000000.tar.gz" ] && pass "l: the newest archive before this run stays (new name)" || fail "l: newest archive before this run was pruned"
[ "$(cat "$R/backups/.applied-keep")" = "2" ] && pass "l: the pruning run records 2 as applied" || fail "l: applied after mixed prune: $(cat "$R/backups/.applied-keep")"

# Multi-day simulation of the state table in scripts/backup.sh. One day = one run (which adds one archive) and then the
# pending count, if any, is aged by a day, as the next morning's run would find it.
age_pending() {
  local f="$1/backups/.pending-keep" c
  if [ -f "$f" ]; then read -r c _ < "$f"; echo "$c $(( $(date +%s) - 86400 ))" > "$f"; fi
}
notices() { if [ -f "$1/notify.log" ]; then wc -l < "$1/notify.log" | tr -d ' '; else echo 0; fi; }
# sim_day <repo> <keep> <day> <archives expected after the run> <notices expected in total>
sim_day() {
  sleep 1  # one-second archive stamp
  run_in "$1" "BACKUP_KEEP=$2"
  age_pending "$1"
  local a n
  a="$(archives "$1")"; n="$(notices "$1")"
  [ "$a" = "$4" ] && pass "sim $1 day $3 (K=$2): $a archives" || fail "sim $1 day $3 (K=$2): $a archives, expected $4"
  [ "$n" = "$5" ] && pass "sim $1 day $3: $n notice(s) in total" || fail "sim $1 day $3: $n notices in total, expected $5"
}

R="$(mkrepo sim-30-to-29 30)"
echo 30 > "$R/backups/.applied-keep"
sim_day "$R" 29 1 31 1   # the first lower run: announced once, held
sim_day "$R" 29 2 29 1   # the next day, the held count has waited: pruned to 29, recorded as applied
sim_day "$R" 29 3 29 1   # daily rotation from here on: no notice
sim_day "$R" 29 4 29 1
sim_day "$R" 29 5 29 1
sim_day "$R" 29 6 29 1
[ "$(cat "$R/backups/.applied-keep")" = "29" ] && pass "sim 30->29: the applied count is 29 after the confirmed prune" || fail "sim 30->29 applied: $(cat "$R/backups/.applied-keep")"

R="$(mkrepo sim-30-to-keep1 30)"
echo 30 > "$R/backups/.applied-keep"
sim_day "$R" 1 1 31 1
sim_day "$R" 1 2 1 1
sim_day "$R" 1 3 1 1
sim_day "$R" 1 4 1 1
sim_day "$R" 1 5 1 1
sim_day "$R" 1 6 1 1
[ "$(cat "$R/backups/.applied-keep")" = "1" ] && pass "sim keep=1: the applied count is 1 after the confirmed prune" || fail "sim keep=1 applied: $(cat "$R/backups/.applied-keep")"

R="$(mkrepo sim-raise-then-lower 29)"
echo 29 > "$R/backups/.applied-keep"
sim_day "$R" 30 1 30 0   # a raise: nothing to prune, recorded as applied 30
[ "$(cat "$R/backups/.applied-keep")" = "30" ] && pass "sim raise: the raised count 30 is recorded" || fail "sim raise applied: $(cat "$R/backups/.applied-keep")"
sim_day "$R" 29 2 31 1   # lowered again: announced once, held
sim_day "$R" 29 3 29 1   # waited: pruned to 29
sim_day "$R" 29 4 29 1   # daily rotation, no notice
sim_day "$R" 29 5 29 1

echo
echo "(h) database dumps: a run with no dump still prunes the archives; a dump placed by hand is neither counted nor pruned"
R="$(mkrepo nodump 5)"
# no PostgreSQL marker: this install writes no dump at all, so the prune runs with no dump file anywhere
python3 -c 'import os, sys; os.remove(sys.argv[1])' "$R/store/.pg-installed"
printf '[]\n' > "$R/scheduled-tasks.json"   # something to archive, so the run gets as far as the retention
run_in "$R" "BACKUP_KEEP=2"
pend_age 2
run_in "$R" "BACKUP_KEEP=2"
[ "$RC" -eq 0 ] && [ "$(archives "$R")" = "2" ] && pass "no dump: the pruning run exits 0 and leaves 2 archives" || fail "no dump: exit $RC, $(archives "$R") archives: $OUT"
[ "$(cat "$R/backups/.applied-keep" 2>/dev/null)" = "2" ] && pass "no dump: the applied count is recorded" || fail "no dump: no applied 2 recorded"

R="$(mkrepo oldprefix 5)"
printf 'old\n' > "$R/backups/marveen-20200101-000000.dump"
printf 'dump\n' > "$R/backups/fleet-20200102-000000.dump"
printf 'dump\n' > "$R/backups/fleet-20200103-000000.dump"
run_in "$R" "BACKUP_KEEP=1"
pend_age 1
run_in "$R" "BACKUP_KEEP=1"
[ -f "$R/backups/marveen-20200101-000000.dump" ] && pass "old prefix: a marveen- dump is never pruned (it is not an own dump)" || fail "old prefix: the old-prefix dump was pruned"
[ "$(ls "$R"/backups/fleet-[0-9]*.dump | wc -l | tr -d ' ')" = "1" ] && pass "old prefix: the fleet- dumps are pruned to keep 1, the old one is not counted" || fail "old prefix: fleet dump count wrong: $(ls "$R/backups" | tr '\n' ' ')"

R="$(mkrepo handdump 5)"
printf 'hand\n' > "$R/backups/fleet-20200101-000000-manual.dump"
printf 'dump\n' > "$R/backups/fleet-20200101-000000.dump"
printf 'dump\n' > "$R/backups/fleet-20200102-000000.dump"
printf 'dump\n' > "$R/backups/fleet-20200103-000000.dump"
run_in "$R" "BACKUP_KEEP=2"
pend_age 2
run_in "$R" "BACKUP_KEEP=2"
[ "$RC" -eq 0 ] && pass "hand dump: the pruning run exits 0" || fail "hand dump: exit $RC: $OUT"
[ -f "$R/backups/fleet-20200101-000000-manual.dump" ] && pass "hand dump: a dump with another name survives the prune" || fail "hand dump: pruned a hand-placed dump"
[ ! -e "$R/backups/fleet-20200101-000000.dump" ] && pass "hand dump: the oldest own dump is pruned (own names only, keep 2)" || fail "hand dump: own dump 20200101 not pruned"
[ ! -e "$R/backups/fleet-20200103-000000.dump" ] && [ ! -e "$R/backups/fleet-20200102-000000.dump" ] \
  && pass "hand dump: all three old own dumps are pruned (the two runs' own dumps are the newest by stamp)" \
  || fail "hand dump: old own dumps not all pruned: $(ls "$R/backups" | tr '\n' ' ')"
[ "$(ls "$R"/backups/fleet-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].dump | wc -l | tr -d ' ')" = "2" ] && pass "hand dump: exactly 2 own dumps remain (keep 2)" || fail "hand dump: own dump count is not 2"

echo "(i) the dumps are counted apart: with KEEP 3, three archives without a dump that are newer than three with one leave the three newest dumps"
R="$(mkrepo countapart 6)"
for n in 1 2 3; do
  printf 'dump\n' > "$R/backups/fleet-2020010${n}-000000.dump"
  printf 'x\n' > "$R/backups/fleet-2020010${n}-000000.dump.sha256"
done
run_in "$R" "BACKUP_KEEP=3"   # held: the count is new (its dump is written, nothing pruned)
pend_age 3
run_in "$R" "BACKUP_KEEP=3"
[ "$RC" -eq 0 ] && pass "countapart: the pruning run exits 0" || fail "countapart: exit $RC: $OUT"
[ "$(ls "$R"/backups/fleet-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].dump | wc -l | tr -d ' ')" = "3" ] \
  && pass "countapart: exactly 3 dumps remain" || fail "countapart: dump count: $(ls "$R/backups" | tr '\n' ' ')"
[ -f "$R/backups/fleet-20200103-000000.dump" ] && [ ! -e "$R/backups/fleet-20200101-000000.dump" ] \
  && [ ! -e "$R/backups/fleet-20200102-000000.dump" ] \
  && pass "countapart: the dumped archive 03 (one of the 3 newest dumps) stays, 01 and 02 go" \
  || fail "countapart: $(ls "$R/backups" | tr '\n' ' ')"

echo "backup-keep: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
