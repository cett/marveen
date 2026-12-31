#!/usr/bin/env bash
# Restore point of backup.sh against a disposable PostgreSQL cluster (temp dir, own port, trust auth).
# Without the PostgreSQL server tools the test is skipped on a developer machine and fails in CI, where a skip would hide
# that the dump step is not tested.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1 -- $2"; }

# Debian and Ubuntu keep the server tools out of PATH, in a directory per major version.
if ! command -v initdb >/dev/null 2>&1; then
  for bin in /usr/lib/postgresql/*/bin; do
    [[ -x "$bin/initdb" && -x "$bin/pg_dump" ]] && PATH="$bin:$PATH"
  done
fi
if ! command -v initdb >/dev/null 2>&1 || ! command -v pg_ctl >/dev/null 2>&1; then
  echo "pg-restore-point: SKIP (no PostgreSQL tools)"
  [[ -n "${CI:-}" ]] && exit 1
  exit 0
fi

ROOT="$(mktemp -d /tmp/pgrp-test.XXXXXX)"
PORT=$((55000 + RANDOM % 900))
DATA="$ROOT/data"; HOME_T="$ROOT/home"; BK="$ROOT/backups"; SRC="$ROOT/src"
mkdir -p "$HOME_T" "$BK" "$SRC"
cleanup() {
  pg_ctl -D "$DATA" -m immediate stop >/dev/null 2>&1 || true
  python3 -c 'import shutil,sys; shutil.rmtree(sys.argv[1], ignore_errors=True)' "$ROOT"
}
trap cleanup EXIT

initdb -D "$DATA" -U postgres --auth=trust >/dev/null 2>&1 || { echo "initdb failed"; exit 1; }
started=0
for _try in 1 2 3 4 5; do
  if pg_ctl -D "$DATA" -o "-p $PORT -k $ROOT -c listen_addresses=127.0.0.1" -l "$ROOT/pg.log" -w start >/dev/null 2>&1; then
    started=1; break
  fi
  PORT=$((55000 + RANDOM % 900))   # a busy port: try another
done
[[ "$started" -eq 1 ]] || { echo "cluster did not start (see $ROOT/pg.log)"; exit 1; }
PSQL=(psql -X -q -h 127.0.0.1 -p "$PORT" -U postgres)
"${PSQL[@]}" -c 'CREATE DATABASE marveen' >/dev/null
"${PSQL[@]}" -d marveen -c 'CREATE ROLE marveen_backup LOGIN BYPASSRLS' >/dev/null
"${PSQL[@]}" -d marveen -c 'CREATE TABLE t (a int); INSERT INTO t VALUES (1),(2),(3); GRANT SELECT ON t TO marveen_backup' >/dev/null
PASSFILE="$HOME_T/.pgpass-marveen-backup"
printf '127.0.0.1:%s:marveen:marveen_backup:unused\n' "$PORT" > "$PASSFILE"
chmod 600 "$PASSFILE"

export PG_DRILL_HOST=127.0.0.1 PG_DRILL_PORT="$PORT" PG_DRILL_DB=marveen PG_DRILL_BACKUP_ROLE=marveen_backup
export PG_DRILL_BACKUP_PASSFILE="$PASSFILE" PG_DRILL_BIN_DIR="" HOME="$HOME_T"
# shellcheck source=/dev/null
. "$HERE/lib/portable.sh"
# shellcheck source=/dev/null
. "$HERE/pg-restore-point.sh"

echo "pg-restore-point: disposable cluster on port $PORT"
STAMP=20270101-030000
if (umask 077; pg_restore_point_write "$BK" "$STAMP"); then pass "dump written"; else fail "dump written" "$PG_DUMP_REASON"; fi
[[ -f "$BK/marveen-$STAMP.dump" && -f "$BK/marveen-$STAMP.dump.sha256" ]] && pass "final dump and sidecar present" || fail "final names" "$(ls -a "$BK" | tr '\n' ' ')"
SIDE_HASH="$(awk '{print $1}' "$BK/marveen-$STAMP.dump.sha256" 2>/dev/null)"
[[ -n "$SIDE_HASH" && "$SIDE_HASH" == "$(portable_sha256 "$BK/marveen-$STAMP.dump")" ]] && pass "sidecar hash matches the dump" || fail "sidecar hash" "mismatch"
# GNU stat first: on Linux `stat -f` is another command (file system status) and prints to stdout before it fails.
MODE="$(stat -c '%a' "$BK/marveen-$STAMP.dump" 2>/dev/null || stat -f '%Lp' "$BK/marveen-$STAMP.dump")"
[[ "$MODE" == "600" ]] && pass "dump mode 0600" || fail "dump mode" "$MODE"
LEFT="$(ls -a "$BK" | grep -c 'partial\|\.err$' || true)"
[[ "$LEFT" == "0" ]] && pass "no temporary files left" || fail "temporary files" "$LEFT left"
pg_restore -l "$BK/marveen-$STAMP.dump" >/dev/null 2>&1 && pass "pg_restore -l lists the dump" || fail "pg_restore -l" "failed"

# same stamp again (two runs in one second): refused, and the earlier dump and sidecar are untouched
BEFORE_HASH="$(portable_sha256 "$BK/marveen-$STAMP.dump")"
if pg_restore_point_write "$BK" "$STAMP"; then fail "same stamp refused" "it wrote again"; else
  [[ "$PG_DUMP_REASON" == *"already exists"* && -f "$BK/marveen-$STAMP.dump" && "$(portable_sha256 "$BK/marveen-$STAMP.dump")" == "$BEFORE_HASH" \
     && -f "$BK/marveen-$STAMP.dump.sha256" ]] && pass "same stamp: refused, the earlier dump and sidecar untouched" \
    || fail "same stamp" "$PG_DUMP_REASON"
fi

# failure: passfile with a loose mode -> reason, nothing written under the stamp
S2=20270101-040000
chmod 644 "$PASSFILE"
if pg_restore_point_write "$BK" "$S2"; then fail "loose passfile refused" "it wrote a dump"; else
  [[ "$PG_DUMP_REASON" == *"not mode 0600"* && ! -e "$BK/marveen-$S2.dump" && ! -e "$BK/marveen-$S2.dump.sha256" ]] \
    && pass "loose passfile: refused, nothing written under the new stamp" || fail "loose passfile" "$PG_DUMP_REASON"
fi
chmod 600 "$PASSFILE"

# failure: missing passfile
export PG_DRILL_BACKUP_PASSFILE="$HOME_T/missing"
if pg_restore_point_write "$BK" "$S2"; then fail "missing passfile refused" "it wrote a dump"; else
  [[ "$PG_DUMP_REASON" == *"no backup passfile"* ]] && pass "missing passfile: named reason, nothing written" || fail "missing passfile" "$PG_DUMP_REASON"
fi
export PG_DRILL_BACKUP_PASSFILE="$PASSFILE"

# failure: a role without the right is refused by the server, and the run leaves nothing behind
export PG_DRILL_BACKUP_ROLE=marveen_nobody
if pg_restore_point_write "$BK" "$S2"; then fail "unknown role refused" "it wrote a dump"; else
  [[ ! -e "$BK/marveen-$S2.dump" && -z "$(ls -a "$BK" | grep "$S2" || true)" ]] && pass "unknown role: refused, no file under the new stamp" \
    || fail "unknown role" "files: $(ls -a "$BK" | tr '\n' ' ')"
fi
export PG_DRILL_BACKUP_ROLE=marveen_backup

# backup.sh end to end in a temp copy of the repo: a dump beside the archive, dump retention, and a failed run that prunes nothing.
REPO="$ROOT/repo"
mkdir -p "$REPO/scripts/lib" "$REPO/store" "$ROOT/nomount"
cp "$HERE/backup.sh" "$HERE/pg-configured.sh" "$HERE/pg-restore-point.sh" "$REPO/scripts/"
cp "$HERE/lib/portable.sh" "$REPO/scripts/lib/"
printf '[]\n' > "$REPO/scheduled-tasks.json"   # something to archive, so the normal path runs (not the nothing-to-archive exit)
run_backup() {
  (cd "$REPO" && env -i PATH="$PATH" HOME="$HOME_T" MARVEEN_PG_CONFIGURED=1 BACKUP_KEEP=2 BACKUP_SECURITY_BIN=/usr/bin/false \
    SECRET_MOUNT_DIR="$ROOT/nomount" PG_DRILL_HOST=127.0.0.1 PG_DRILL_PORT="$PORT" PG_DRILL_DB=marveen \
    PG_DRILL_BACKUP_ROLE=marveen_backup PG_DRILL_BACKUP_PASSFILE="$PASSFILE" PG_DRILL_BIN_DIR="" \
    bash scripts/backup.sh 2>&1)
}
mkdir -p "$REPO/backups"; chmod 700 "$REPO/backups"
printf '2\n' > "$REPO/backups/.applied-keep"
for old in marveen-20260101-000000 marveen-20260102-000000; do
  printf 'old\n' > "$REPO/backups/$old.dump"; printf 'x  %s.dump\n' "$old" > "$REPO/backups/$old.dump.sha256"
done
touch -t 202601010000 "$REPO/backups/marveen-20260101-000000.dump"
touch -t 202601020000 "$REPO/backups/marveen-20260102-000000.dump"

OUT="$(run_backup)"; RC=$?
NEW="$(ls -1t "$REPO/backups"/marveen-*.dump 2>/dev/null | head -1)"
[[ $RC -eq 0 && -n "$NEW" && "$(basename "$NEW")" != marveen-20260101-000000.dump && "$(basename "$NEW")" != marveen-20260102-000000.dump && -f "${NEW}.sha256" ]] \
  && pass "backup.sh: exit 0, a new dump and its sidecar beside the archive" \
  || fail "backup.sh success" "exit $RC: $(tail -c 300 <<<"$OUT")"
[[ ! -e "$REPO/backups/marveen-20260101-000000.dump" && -f "$REPO/backups/marveen-20260102-000000.dump" ]] \
  && pass "dump retention: the oldest dump is pruned, the newest two kept" || fail "dump retention" "$(ls -1 "$REPO/backups" | tr '\n' ' ')"
ARC="$(ls -1t "$REPO/backups"/claudeclaw-*.tar.gz 2>/dev/null | head -1)"
tar -tzf "$ARC" 2>/dev/null | grep -q 'marveen-' && fail "archive stays database-free" "a dump is in the archive" || pass "the archive does not contain the dump"

# few archives, many dumps, a lowered count and no applied record: the dumps are held (notice, nothing deleted)
printf 'stub\n' > "$ROOT/notify.sh"; chmod +x "$ROOT/notify.sh"
rm -f "$REPO/backups/.applied-keep" "$REPO/backups/.pending-keep"
for old in marveen-20260201-000000 marveen-20260202-000000 marveen-20260203-000000; do
  printf 'old\n' > "$REPO/backups/$old.dump"; printf 'x\n' > "$REPO/backups/$old.dump.sha256"
  touch -t 202602010000 "$REPO/backups/$old.dump"
done
sleep 1
BEFORE="$(ls -1 "$REPO/backups"/marveen-*.dump | wc -l | tr -d ' ')"
OUT="$(cd "$REPO" && env -i PATH="$PATH" HOME="$HOME_T" MARVEEN_PG_CONFIGURED=1 BACKUP_KEEP=2 BACKUP_NOTIFY_CMD="$ROOT/notify.sh" \
  BACKUP_SECURITY_BIN=/usr/bin/false SECRET_MOUNT_DIR="$ROOT/nomount" PG_DRILL_HOST=127.0.0.1 PG_DRILL_PORT="$PORT" PG_DRILL_DB=marveen \
  PG_DRILL_BACKUP_ROLE=marveen_backup PG_DRILL_BACKUP_PASSFILE="$PASSFILE" PG_DRILL_BIN_DIR="" bash scripts/backup.sh 2>&1)"; RC=$?
AFTER="$(ls -1 "$REPO/backups"/marveen-*.dump | wc -l | tr -d ' ')"
[[ "$AFTER" -eq $((BEFORE + 1)) ]] && grep -q 'would be pruned' <<<"$OUT" \
  && pass "lowered count, many dumps: held and announced, nothing deleted" \
  || fail "lowered count held" "dumps $BEFORE -> $AFTER, exit $RC: $(tail -c 250 <<<"$OUT")"
rm -f "$REPO/backups"/marveen-202602*

# failed run: no passfile -> exit 4, the archive is written, and nothing is pruned (the old dump stays beyond the count)
printf 'old\n' > "$REPO/backups/marveen-20260103-000000.dump"; printf 'x\n' > "$REPO/backups/marveen-20260103-000000.dump.sha256"
touch -t 202601030000 "$REPO/backups/marveen-20260103-000000.dump"
mv "$PASSFILE" "$PASSFILE.off"
sleep 1   # backup.sh stamps at one-second resolution: a new stamp for this run
BEFORE="$(ls -1 "$REPO/backups"/marveen-*.dump | wc -l | tr -d ' ')"
OUT="$(run_backup)"; RC=$?
mv "$PASSFILE.off" "$PASSFILE"
AFTER="$(ls -1 "$REPO/backups"/marveen-*.dump | wc -l | tr -d ' ')"
[[ $RC -eq 4 ]] && grep -q 'NO DATABASE DUMP' <<<"$OUT" && grep -q 'FIX -- provision the backup role' <<<"$OUT" && grep -q 'F03-operations.md' <<<"$OUT" \
  && pass "failed dump: exit 4, NO DATABASE DUMP, and the FIX line with the docs reference" || fail "failed dump exit" "exit $RC: $(tail -c 300 <<<"$OUT")"
[[ "$BEFORE" == "$AFTER" ]] && pass "failed dump: nothing pruned" \
  || fail "failed dump prune" "$BEFORE before, $AFTER after; files: $(ls -1 "$REPO/backups" | tr '\n' ' '); run: $(tail -c 400 <<<"$OUT")"

# nothing to archive on a PostgreSQL install: the dump is still taken (the early exit used to skip it)
mv "$REPO/scheduled-tasks.json" "$ROOT/st.json"
sleep 1
BEFORE="$(ls -1 "$REPO/backups"/marveen-*.dump | wc -l | tr -d ' ')"
OUT="$(run_backup)"; RC=$?
mv "$ROOT/st.json" "$REPO/scheduled-tasks.json"
AFTER="$(ls -1 "$REPO/backups"/marveen-*.dump | wc -l | tr -d ' ')"
[[ $RC -eq 0 && "$AFTER" -eq $((BEFORE + 1)) ]] && grep -q 'nothing to archive' <<<"$OUT" \
  && pass "nothing to archive: the dump is still written, exit 0" \
  || fail "nothing to archive" "exit $RC, dumps $BEFORE -> $AFTER: $(tail -c 200 <<<"$OUT")"

# leftovers of a killed run: this script's own names older than a day are removed at the start of a run; a fresh one of its
# names and an old file with another name are kept
echo "leftovers: own partial names older than a day are removed; a fresh own name and an old foreign name are kept"
printf 'dead\n' > "$BK/.marveen-20250101-000000.dump.partial"
printf 'dead\n' > "$BK/.marveen-20250101-000000.dump.sha256.partial"
printf 'dead\n' > "$BK/.pg-dump-20250101-000000.err"
printf 'live\n' > "$BK/.marveen-20250102-000000.dump.partial"
printf 'foreign\n' > "$BK/.marveen-notes.dump.partial"
python3 -c 'import os, sys, time; t = time.time() - 25 * 3600; [os.utime(p, (t, t)) for p in sys.argv[1:]]' \
  "$BK/.marveen-20250101-000000.dump.partial" "$BK/.marveen-20250101-000000.dump.sha256.partial" \
  "$BK/.pg-dump-20250101-000000.err" "$BK/.marveen-notes.dump.partial"
if (umask 077; pg_restore_point_write "$BK" "20260103-000000"); then
  [ ! -e "$BK/.marveen-20250101-000000.dump.partial" ] && [ ! -e "$BK/.marveen-20250101-000000.dump.sha256.partial" ] \
    && [ ! -e "$BK/.pg-dump-20250101-000000.err" ] \
    && pass "own leftovers older than a day are removed (partial, sidecar partial, error file)" \
    || fail "own leftovers not removed" "$(ls -a "$BK" | tr '\n' ' ')"
  [ -f "$BK/.marveen-20250102-000000.dump.partial" ] && pass "a fresh own partial is kept" || fail "fresh own partial removed" "$(ls -a "$BK" | tr '\n' ' ')"
  [ -f "$BK/.marveen-notes.dump.partial" ] && pass "an old file with another name is kept" || fail "a foreign file was removed" "$(ls -a "$BK" | tr '\n' ' ')"
else
  fail "leftovers: the dump was not written" "$PG_DUMP_REASON"
fi

echo "pg-restore-point: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
