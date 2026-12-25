#!/bin/bash
# scripts/verify-restore.sh: no agent, operator or shared dashboard token file may be inside an archive (FAIL), the run
# ends with the token steps, and the verdict never calls a database healthy that it did not check.
# Run: bash scripts/__tests__/verify-restore-tokens.test.sh
#
# The "repo" is a temp dir with a copy of the script, so the real store/ is never touched.

set -u

PASS=0; FAIL=0
TMPDIR_BASE="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_BASE"' EXIT
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$TMPDIR_BASE/repo/scripts"
cp "${SRC_SCRIPTS:-$INSTALL_DIR/scripts}/verify-restore.sh" "$TMPDIR_BASE/repo/scripts/"

PG_LINE='database: not included (PostgreSQL install)'

# make_archive <name> <manifest-line> [file path inside repo/...]: a PostgreSQL-style archive unless the line says otherwise
make_archive() {
  local name="$1" line="$2"
  shift 2
  local stage="$TMPDIR_BASE/stage-$name" extra
  mkdir -p "$stage/repo"
  printf 'manifest\n%s\n' "$line" > "$stage/MANIFEST.txt"
  echo placeholder > "$stage/repo/placeholder.txt"
  for extra in "$@"; do mkdir -p "$stage/repo/$(dirname "$extra")"; echo "not-a-real-token" > "$stage/repo/$extra"; done
  tar -czf "$TMPDIR_BASE/$name.tar.gz" -C "$stage" MANIFEST.txt repo
  echo "$TMPDIR_BASE/$name.tar.gz"
}

run_verify() {  # run_verify <args...>; sets OUT, RC
  OUT="$(bash "$TMPDIR_BASE/repo/scripts/verify-restore.sh" "$@" 2>&1)"; RC=$?
}

echo "verify-restore.sh token and verdict checks"

A="$(make_archive clean "$PG_LINE")"
run_verify "$A"
[ "$RC" -eq 0 ] && pass "clean archive: exit 0" || { fail "clean archive: exit $RC"; echo "$OUT"; }
grep -q "no agent, operator or shared dashboard token file inside the archive" <<<"$OUT" && pass "clean archive: token-file check passes" || fail "clean archive: no token-file pass line"
grep -q "agent-tokens -- issue-operator" <<<"$OUT" && grep -q "BEFORE the dashboard and the agents start" <<<"$OUT" && pass "the output ends with the token steps" || fail "token steps missing from the output"

A="$(make_archive agenttok "$PG_LINE" "agents/alpha/.agent-token")"
run_verify "$A"
[ "$RC" -eq 1 ] && pass "agent token file in the archive: exit 1" || fail "agent token file in the archive: exit $RC"
grep -q "\[FAIL\] an agent, operator or shared dashboard token file is INSIDE the archive" <<<"$OUT" && pass "agent token file: FAIL line names the problem" || fail "agent token file: no FAIL line"

A="$(make_archive roottok "$PG_LINE" ".agent-token")"
run_verify "$A"
[ "$RC" -eq 1 ] && pass "root .agent-token in the archive: exit 1" || fail "root .agent-token in the archive: exit $RC"

A="$(make_archive operatortok "$PG_LINE" "store/.operator-token")"
run_verify "$A"
[ "$RC" -eq 1 ] && pass "operator token file in the archive: exit 1" || fail "operator token file in the archive: exit $RC"

# the shared dashboard token file is not part of a backup, so one inside is a failure
A="$(make_archive sharedtok "$PG_LINE" "store/.dashboard-token")"
run_verify "$A"
[ "$RC" -eq 1 ] && pass "shared dashboard token file in the archive: exit 1" || fail "shared dashboard token file in the archive: exit $RC"
grep -q "shared dashboard token file is INSIDE the archive" <<<"$OUT" && pass "shared token file: FAIL line names the problem" || fail "shared token file: no FAIL line"
grep -q "npm run agent-tokens -- rotate-shared" <<<"$OUT" && pass "the restore steps name rotate-shared" || fail "restore steps lack rotate-shared"

# a decoy that is NOT a token file must not trip the check
A="$(make_archive decoy "$PG_LINE" "agents/alpha/agent-token-notes.md")"
run_verify "$A"
[ "$RC" -eq 0 ] && pass "a file merely named like a token note: exit 0" || fail "decoy tripped the check: exit $RC"

# an archive of an older build holds a SQLite database: everything else is checked, the verdict is NOT VERIFIED
A="$(make_archive oldsqlite "" "store/claudeclaw.db")"
run_verify "$A"
[ "$RC" -eq 3 ] && pass "old SQLite archive: exit 3" || fail "old SQLite archive: exit $RC"
grep -q "NOT VERIFIED" <<<"$OUT" && ! grep -q "ALL CHECKS PASSED" <<<"$OUT" && pass "old SQLite archive: NOT VERIFIED, no OK line" || fail "old SQLite archive: verdict"
# a failed check wins over NOT VERIFIED
A="$(make_archive oldsqlitetok "" "store/claudeclaw.db" "store/.operator-token")"
run_verify "$A"
[ "$RC" -eq 1 ] && pass "old SQLite archive with a token file: exit 1" || fail "old SQLite archive with a token file: exit $RC"

# no database and no line that says it is left out: the archive is incomplete
A="$(make_archive nodb "")"
run_verify "$A"
[ "$RC" -eq 1 ] && grep -q "\[FAIL\] no database in the archive, and MANIFEST.txt does not say it is left out" <<<"$OUT" && pass "no database and no MANIFEST line: FAIL" || fail "no database, no line: exit $RC"

# the drill option is gone: any option is a usage error, never a run that looks like a passed drill
A="$(make_archive usage "$PG_LINE")"
for args in "--drill $A" "$A --drill" "-x $A"; do
  # shellcheck disable=SC2086
  run_verify $args
  [ "$RC" -eq 1 ] && grep -q "^Usage:" <<<"$OUT" && ! grep -q "ALL CHECKS PASSED" <<<"$OUT" && pass "option '${args%% *}': usage, exit 1" || fail "option run '$args': exit $RC"
done

echo ""
echo "verify-restore tokens: ${PASS} passed, ${FAIL} failed"
[ "$FAIL" -eq 0 ]
