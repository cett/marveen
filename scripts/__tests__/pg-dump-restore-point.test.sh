#!/bin/bash
# pre-modify-backup.sh --pg-dump: the restore point a risky change needs, on a PostgreSQL install only.
#
# Every cell runs the real script in a throwaway install root with fake psql, pg_dump and pg_restore on PATH
# (PG_DRILL_BIN_DIR points at them), and a throwaway backup-role passfile (PG_DRILL_BACKUP_PASSFILE). No real PostgreSQL,
# no real passfile, no live database. The stubs log their arguments and PGPASSFILE, so "the backup role, -w, -Fc, the passfile
# by path" is measured, not read off the code.
#
# Cells:
#   D1  no flag on PostgreSQL: no pg_dump is run, the last line is the old "DATABASE NOT INCLUDED" line
#   D2  the passfile is missing: exit 1, no dump, the message names the path
#   D3  the passfile is mode 0644: exit 1, no dump, the message names the path
#   D4  pg_dump exits 1 after writing bytes: exit 1, the partial dump and its sidecar are gone
#   D5  pg_restore -l fails on the dump: exit 1, the dump and its sidecar are gone
#   D6  success: exit 0, the dump is mode 0600, the sidecar is "<sha256>  <path>" and matches, the last line says
#       DATABASE INCLUDED with the size and the sha256 prefix
#   D7  the passfile content (a unique canary) is never in stdout, stderr or any file of the snapshot
#   D8  pg_dump gets -w, -Fc, -U marveen_backup, and PGPASSFILE is the passfile path
#   D9  client and server majors differ (pg_dump 15, server 16): exit 1, the message names the versions, no dump
#   D10 --pg-dump on a SQLite install: exit 1, the refusal names the reason, no pg_dump run, no snapshot directory
#   D11 time limit: a pg_dump that runs past PG_DUMP_TIMEOUT_SECS is stopped: exit 1, no partial dump
#
# Run: bash scripts/__tests__/pg-dump-restore-point.test.sh

set -u

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1 -- expected: $2, got: $3"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="${SRC_SCRIPTS:-$INSTALL_DIR/scripts}"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
PG_LOG="$ROOT/pg.log"
CANARY="PGPASSWORD-CANARY-$$-$RANDOM"

mkdir -p "$ROOT/pgbin" "$ROOT/home" "$ROOT/nomount"

# the fake client tools: log every call, and behave as their control variables say
cat > "$ROOT/pgbin/psql" <<'EOF'
#!/bin/bash
printf 'psql %s PGPASSFILE=%s MARVEEN_PG_URL=%s MARVEEN_PG_MIGRATE_URL=%s PGPASSWORD=%s\n' "$*" "${PGPASSFILE:-}" "${MARVEEN_PG_URL-unset}" "${MARVEEN_PG_MIGRATE_URL-unset}" "${PGPASSWORD-unset}" >> "$PG_LOG"
[[ -n "${PGSTUB_FAIL:-}" ]] && exit 1
echo "${PGSTUB_SERVER:-160004}"
EOF
cat > "$ROOT/pgbin/pg_dump" <<'EOF'
#!/bin/bash
printf 'pg_dump %s PGPASSFILE=%s MARVEEN_PG_URL=%s MARVEEN_PG_MIGRATE_URL=%s PGPASSWORD=%s\n' "$*" "${PGPASSFILE:-}" "${MARVEEN_PG_URL-unset}" "${MARVEEN_PG_MIGRATE_URL-unset}" "${PGPASSWORD-unset}" >> "$PG_LOG"
if [[ "${1:-}" == "--version" ]]; then echo "pg_dump (PostgreSQL) ${PGDUMP_VERSION:-16.4}"; exit 0; fi
out=""; prev=""
for a in "$@"; do [[ "$prev" == "-f" ]] && out="$a"; prev="$a"; done
# written 0644 on purpose: the script's own chmod 600 is what makes the dump private (its umask alone would not, for a real pg_dump)
[[ -n "$out" ]] && { printf 'PGDMP-STUB\n' > "$out"; chmod 644 "$out"; }
[[ "${PGDUMP_SLEEP:-0}" != 0 ]] && sleep "$PGDUMP_SLEEP"
exit "${PGDUMP_RC:-0}"
EOF
cat > "$ROOT/pgbin/pg_restore" <<'EOF'
#!/bin/bash
printf 'pg_restore %s\n' "$*" >> "$PG_LOG"
if [[ "${1:-}" == "--version" ]]; then echo "pg_restore (PostgreSQL) ${PGRESTORE_VERSION:-${PGDUMP_VERSION:-16.4}}"; exit 0; fi
if [[ "${PGRESTORE_RC:-0}" == 0 ]]; then echo ';  Archive created'; echo '1; 0 0 TABLE memories'; fi
exit "${PGRESTORE_RC:-0}"
EOF
chmod +x "$ROOT/pgbin/"*

# mk_install <name> [sqlite]: a throwaway install with the helper and a snapshot-able store
mk_install() {
  local r="$ROOT/$1"
  mkdir -p "$r/scripts/lib" "$r/store"
  cp "$SRC/pre-modify-backup.sh" "$r/scripts/"
  cp "$SRC/lib/portable.sh" "$r/scripts/lib/" 2>/dev/null || true
  cp "$SRC/pg-configured.sh" "$r/scripts/"
  echo "$r"
}

# passfile <path> <mode>: a backup-role passfile with the canary as its content
passfile() { printf 'localhost:5432:*:marveen_backup:%s\n' "$CANARY" > "$1"; chmod "$2" "$1"; }

# run_pg <install> <label> [flag]: sets OUT (stdout and stderr), RC. EXTRA holds extra VAR=value assignments.
run_pg() {
  local r="$1" label="$2" flag="${3:-}"
  local args=(); [[ -n "$flag" ]] && args+=("$flag")
  OUT="$(cd "$r" && env -i PATH="$ROOT/pgbin:/usr/bin:/bin" HOME="$ROOT/home" SECRET_MOUNT_DIR="$ROOT/nomount" \
    PG_LOG="$PG_LOG" PG_DRILL_BIN_DIR="$ROOT/pgbin" PG_DRILL_BACKUP_PASSFILE="$PASSFILE" \
    "${EXTRA[@]}" bash scripts/pre-modify-backup.sh "${args[@]}" "$label" 2>&1 < /dev/null)"
  RC=$?
}

pg_calls() { grep -c "^pg_dump" "$PG_LOG" 2>/dev/null || true; }
# the dump itself (-Fc), not the version probes (pg_dump --version) that come before it
dump_runs() { grep -c -- "-Fc" "$PG_LOG" 2>/dev/null || true; }
dump_files() { find "$1" -name 'marveen-pg.dump*' 2>/dev/null | wc -l | tr -d ' '; }
PG=(MARVEEN_PG_CONFIGURED=1)

# ---------------------------------------------------------------------------------------------------------------------
echo "pre-modify-backup.sh --pg-dump"

R="$(mk_install d1)"; PASSFILE="$ROOT/pgpass-ok"; passfile "$PASSFILE" 600; : > "$PG_LOG"
EXTRA=("${PG[@]}"); run_pg "$R" d1
if [[ "$(pg_calls)" == 0 ]] && [[ "$(tail -n 1 <<<"$OUT")" == *'-- DATABASE NOT INCLUDED (PostgreSQL install)' ]]; then
  pass "D1: no flag: no pg_dump, the old last line"; else fail "D1 default" "no pg_dump and NOT INCLUDED" "pg_dump calls $(pg_calls), last: $(tail -n 1 <<<"$OUT")"; fi

R="$(mk_install d2)"; PASSFILE="$ROOT/no-such-pgpass"; : > "$PG_LOG"
EXTRA=("${PG[@]}"); run_pg "$R" d2 --pg-dump
if [[ $RC -ne 0 ]] && grep -qF "$PASSFILE" <<<"$OUT" && [[ "$(dump_files "$R/store/backups")" == 0 && "$(pg_calls)" == 0 ]]; then
  pass "D2: passfile missing: exit $RC, the path is named, no dump"; else fail "D2 missing passfile" "non-zero, the path, no dump" "exit $RC: $(head -c 160 <<<"$OUT")"; fi

R="$(mk_install d3)"; PASSFILE="$ROOT/pgpass-644"; passfile "$PASSFILE" 644; : > "$PG_LOG"
EXTRA=("${PG[@]}"); run_pg "$R" d3 --pg-dump
if [[ $RC -ne 0 ]] && grep -q 'not mode 0600' <<<"$OUT" && [[ "$(dump_files "$R/store/backups")" == 0 && "$(pg_calls)" == 0 ]]; then
  pass "D3: passfile mode 0644: exit $RC, refused, no dump"; else fail "D3 mode" "non-zero, mode message, no dump" "exit $RC: $(head -c 160 <<<"$OUT")"; fi

R="$(mk_install d4)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=("${PG[@]}" PGDUMP_RC=1); run_pg "$R" d4 --pg-dump
SNAP="$(ls -1d "$R"/store/backups/*-d4 2>/dev/null | head -1)"
if [[ $RC -ne 0 ]] && grep -q 'backup FAILED: no restore point' <<<"$OUT" && [[ "$(dump_files "$R/store/backups")" == 0 ]]; then
  pass "D4: pg_dump fails after writing: exit $RC, FAILED line, partial dump and sidecar removed"; else fail "D4 partial dump" "non-zero, FAILED, no dump files" "exit $RC, files $(dump_files "$R/store/backups"): $(tail -n 1 <<<"$OUT")"; fi

R="$(mk_install d5)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=("${PG[@]}" PGRESTORE_RC=1); run_pg "$R" d5 --pg-dump
if [[ $RC -ne 0 ]] && grep -q 'pg_restore cannot list' <<<"$OUT" && [[ "$(dump_files "$R/store/backups")" == 0 ]]; then
  pass "D5: pg_restore -l fails: exit $RC, removed"; else fail "D5 verify" "non-zero, reason, no dump files" "exit $RC: $(tail -n 1 <<<"$OUT")"; fi

R="$(mk_install d6)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=("${PG[@]}"); run_pg "$R" d6 --pg-dump
DUMP="$(ls -1 "$R"/store/backups/*-d6/marveen-pg.dump 2>/dev/null | head -1)"
if [[ $RC -eq 0 && -f "$DUMP" ]]; then pass "D6: success: exit 0, the dump is there"; else fail "D6 success" "exit 0 and a dump" "exit $RC"; fi
MODE="$(stat -c '%a' "$DUMP" 2>/dev/null || stat -f '%Lp' "$DUMP" 2>/dev/null || true)"  # GNU first: on Linux, stat -f is filesystem status
if [[ -n "$DUMP" && "$MODE" == 600 ]]; then pass "D6: the dump is mode 0600"; else fail "D6 mode" "600" "$MODE"; fi
# the path in the sidecar is the script's own (physical, pwd -P) path: /var and /private/var name the same directory on macOS
PHYS_DUMP="$(cd "$(dirname "$DUMP")" && pwd -P)/marveen-pg.dump"
if [[ -f "$DUMP.sha256" ]] && [[ "$(awk '{print $1}' "$DUMP.sha256")" == "$(shasum -a 256 "$DUMP" | awk '{print $1}')" ]] && [[ "$(awk '{print $2}' "$DUMP.sha256")" == "$PHYS_DUMP" ]]; then
  pass "D6: the sidecar is '<sha256>  <path>' and matches"; else fail "D6 sidecar" "matching sha256 and the full path" "$(cat "$DUMP.sha256" 2>/dev/null)"; fi
if [[ "$(tail -n 1 <<<"$OUT")" == *'-- DATABASE INCLUDED (pg_dump, '*', sha256 '????????????')' ]]; then
  pass "D6: the last line says DATABASE INCLUDED with the size and the sha256 prefix"; else fail "D6 last line" "DATABASE INCLUDED (pg_dump, <size>, sha256 <12>)" "$(tail -n 1 <<<"$OUT")"; fi

# D7: the canary is in the passfile only
if ! grep -rqF "$CANARY" "$R/store/backups" && ! grep -qF "$CANARY" <<<"$OUT" && ! grep -qF "$CANARY" "$PG_LOG"; then
  pass "D7: the passfile content is in no output and no snapshot file"; else fail "D7 secret leak" "no canary" "found"; fi

# D8: the arguments and the environment of pg_dump
if grep -q '^pg_dump .*-w' "$PG_LOG" && grep -q '^pg_dump .*-Fc' "$PG_LOG" && grep -q '^pg_dump .*-U marveen_backup' "$PG_LOG" && grep -qF "PGPASSFILE=$PASSFILE" "$PG_LOG"; then
  pass "D8: pg_dump runs with -w, -Fc, -U marveen_backup and PGPASSFILE of the passfile"; else fail "D8 arguments" "-w -Fc -U marveen_backup PGPASSFILE=<passfile>" "$(grep '^pg_dump' "$PG_LOG" | head -1)"; fi

R="$(mk_install d9)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=("${PG[@]}" PGDUMP_VERSION=15.8); run_pg "$R" d9 --pg-dump
if [[ $RC -ne 0 ]] && grep -q 'not the server.s major' <<<"$OUT" && [[ "$(dump_files "$R/store/backups")" == 0 ]]; then
  pass "D9: client 15, server 16: exit $RC, refused, no dump"; else fail "D9 major" "non-zero, major message, no dump" "exit $RC: $(head -c 160 <<<"$OUT")"; fi

R="$(mk_install d10)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=(); run_pg "$R" d10 --pg-dump
if [[ $RC -eq 1 ]] && grep -q 'not a PostgreSQL install' <<<"$OUT" && [[ "$(pg_calls)" == 0 && ! -d "$R/store/backups" ]]; then
  pass "D10: SQLite install: exit 1, refused, no pg_dump, no snapshot directory"; else fail "D10 sqlite" "exit 1, refusal, nothing created" "exit $RC: $(head -c 160 <<<"$OUT")"; fi

R="$(mk_install d11)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=("${PG[@]}" PGDUMP_SLEEP=8 PG_DUMP_TIMEOUT_SECS=1); run_pg "$R" d11 --pg-dump
if [[ $RC -ne 0 ]] && grep -q 'backup FAILED' <<<"$OUT" && [[ "$(dump_files "$R/store/backups")" == 0 ]]; then
  pass "D11: time limit: the dump is stopped, exit $RC, no partial file"; else fail "D11 time limit" "non-zero, FAILED, no dump" "exit $RC: $(tail -n 1 <<<"$OUT")"; fi

# D12: no override: the default passfile is the backup role's, under HOME
R="$(mk_install d12)"; : > "$PG_LOG"
cp "$ROOT/pgpass-ok" "$ROOT/home/.pgpass-marveen-backup"; chmod 600 "$ROOT/home/.pgpass-marveen-backup"
OUT="$(cd "$R" && env -i PATH="$ROOT/pgbin:/usr/bin:/bin" HOME="$ROOT/home" SECRET_MOUNT_DIR="$ROOT/nomount" PG_LOG="$PG_LOG" \
  PG_DRILL_BIN_DIR="$ROOT/pgbin" MARVEEN_PG_CONFIGURED=1 bash scripts/pre-modify-backup.sh --pg-dump d12 2>&1 < /dev/null)"; RC=$?
if [[ $RC -eq 0 ]] && grep -qF "PGPASSFILE=$ROOT/home/.pgpass-marveen-backup" "$PG_LOG"; then
  pass "D12: no override: the default passfile is the backup role's under HOME"; else fail "D12 default passfile" "exit 0 and PGPASSFILE under HOME" "exit $RC: $(head -c 160 <<<"$OUT")"; fi

# D13 (F1): a failed run does not rotate: ten older snapshots and the failed one, eleven, all remain
R="$(mk_install d13)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
for i in 1 2 3 4 5 6 7 8 9 10; do mkdir -p "$R/store/backups/20261101-0000$(printf '%02d' "$i")-old$i"; done
EXTRA=("${PG[@]}" PGDUMP_RC=1); run_pg "$R" d13 --pg-dump
COUNT="$(ls -1d "$R"/store/backups/*/ | wc -l | tr -d ' ')"
if [[ $RC -ne 0 && "$COUNT" == 11 ]]; then pass "D13: a failed --pg-dump does not rotate: 10 older snapshots and the failed one remain"; else fail "D13 rotation" "11 snapshot dirs and exit non-zero" "$COUNT dirs, exit $RC"; fi

# D14: a successful run still rotates to the newest ten
R="$(mk_install d14)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
for i in 1 2 3 4 5 6 7 8 9 10; do mkdir -p "$R/store/backups/20261101-0000$(printf '%02d' "$i")-old$i"; done
EXTRA=("${PG[@]}"); run_pg "$R" d14 --pg-dump
COUNT="$(ls -1d "$R"/store/backups/*/ | wc -l | tr -d ' ')"
if [[ $RC -eq 0 && "$COUNT" == 10 && ! -d "$R/store/backups/20261101-000001-old1" ]]; then pass "D14: a successful run rotates to the newest ten (the oldest goes)"; else fail "D14 rotation" "10 dirs, the oldest gone, exit 0" "$COUNT dirs, exit $RC"; fi

# D15 (F2): an unknown option (a typo of --pg-dump) is refused before anything is created, and runs no pg_dump
R="$(mk_install d15)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=("${PG[@]}"); run_pg "$R" d15 --pg-dumps
if [[ $RC -eq 2 ]] && grep -q 'unknown option --pg-dumps' <<<"$OUT" && [[ "$(pg_calls)" == 0 && ! -d "$R/store/backups" ]]; then
  pass "D15: an unknown option: exit 2, named, no pg_dump, no snapshot directory"; else fail "D15 unknown option" "exit 2, named, nothing created" "exit $RC: $(head -c 160 <<<"$OUT")"; fi

# D16 (G1): the pg_restore client major is checked on its own
R="$(mk_install d16)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=("${PG[@]}" PGRESTORE_VERSION=15.8); run_pg "$R" d16 --pg-dump
if [[ $RC -ne 0 ]] && grep -q 'not the server.s major' <<<"$OUT" && [[ "$(dump_files "$R/store/backups")" == 0 && "$(dump_runs)" == 0 ]]; then
  pass "D16: pg_restore 15 against server 16: exit $RC, refused, no dump"; else fail "D16 pg_restore major" "non-zero, major message, no dump" "exit $RC: $(tail -n 3 <<<"$OUT" | tr "\n" "|")"; fi

# D17 (G1): the server major is checked on its own: a client 16 against a server 15
R="$(mk_install d17)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=("${PG[@]}" PGSTUB_SERVER=150004); run_pg "$R" d17 --pg-dump
if [[ $RC -ne 0 ]] && grep -q 'not the server.s major' <<<"$OUT" && [[ "$(dump_files "$R/store/backups")" == 0 ]]; then
  pass "D17: client 16 against server 15: exit $RC, refused, no dump"; else fail "D17 server major" "non-zero, major message, no dump" "exit $RC: $(head -c 160 <<<"$OUT")"; fi

# D18: the server version cannot be read (psql fails): fail closed, no dump
R="$(mk_install d18)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=("${PG[@]}" PGSTUB_FAIL=1); run_pg "$R" d18 --pg-dump
if [[ $RC -ne 0 ]] && grep -q 'cannot read the server version' <<<"$OUT" && [[ "$(dump_files "$R/store/backups")" == 0 && "$(dump_runs)" == 0 ]]; then
  pass "D18: the server version cannot be read: exit $RC, fails closed, no dump"; else fail "D18 psql error" "non-zero, cannot-read message, no dump" "exit $RC: $(tail -n 3 <<<"$OUT" | tr "\n" "|")"; fi

# D19 (G2): the serving URL never reaches the tools: a canary MARVEEN_PG_URL is in no output, log or snapshot
R="$(mk_install d19)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
URL_CANARY="postgres://canary-user:URLCANARY-$RANDOM@canary-host.invalid:5432/canary"
MIG_CANARY="postgres://canary-owner:MIGCANARY-$RANDOM@canary-host.invalid:5432/canary"
PW_CANARY="PWCANARY-$RANDOM"
EXTRA=("${PG[@]}" "MARVEEN_PG_URL=$URL_CANARY" "MARVEEN_PG_MIGRATE_URL=$MIG_CANARY" "PGPASSWORD=$PW_CANARY"); run_pg "$R" d19 --pg-dump
if [[ $RC -eq 0 ]] && ! grep -rqF -e "URLCANARY" -e "MIGCANARY" -e "PWCANARY" "$R/store/backups" && ! grep -qF -e "URLCANARY" -e "MIGCANARY" -e "PWCANARY" <<<"$OUT" \
  && ! grep -qF -e "URLCANARY" -e "MIGCANARY" -e "PWCANARY" "$PG_LOG" && grep -q '^pg_dump .*-U marveen_backup' "$PG_LOG" \
  && grep -q 'MARVEEN_PG_URL=unset MARVEEN_PG_MIGRATE_URL=unset PGPASSWORD=unset' "$PG_LOG"; then
  pass "D19: the serving, owner and password canaries reach no tool, output or snapshot; the dump uses the backup role"; else fail "D19 serving URL" "no canary anywhere, all three unset in the tools, dump via the backup role" "exit $RC"; fi

# D20 (H1): the pg_dump client major on its own: pg_dump 15 against pg_restore 16 and a server of 16
R="$(mk_install d20)"; PASSFILE="$ROOT/pgpass-ok"; : > "$PG_LOG"
EXTRA=("${PG[@]}" PGDUMP_VERSION=15.8 PGRESTORE_VERSION=16.4); run_pg "$R" d20 --pg-dump
if [[ $RC -ne 0 ]] && grep -q 'the client is PostgreSQL 15' <<<"$OUT" && [[ "$(dump_files "$R/store/backups")" == 0 && "$(dump_runs)" == 0 ]]; then
  pass "D20: pg_dump 15, pg_restore 16, server 16: exit $RC, the pg_dump client refused on its own, no dump"; else fail "D20 pg_dump major alone" "non-zero, client 15 named, no dump" "exit $RC: $(tail -n 2 <<<"$OUT" | tr '\n' '|')"; fi

echo
echo "pre-modify-backup --pg-dump: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
