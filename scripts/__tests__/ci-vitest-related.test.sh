#!/bin/bash
# scripts/ci-vitest-related.sh selection contract, on a throwaway git repo with a stub runner that
# records how it was called. Run: bash scripts/__tests__/ci-vitest-related.test.sh

set -u

PASS=0; FAIL=0
TMPDIR_BASE="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_BASE"' EXIT
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$INSTALL_DIR/scripts/ci-vitest-related.sh"

# The stub runner: records its arguments, exits with $STUB_EXIT (default 0).
STUB="$TMPDIR_BASE/stub-vitest"
cat > "$STUB" <<'EOF'
#!/bin/bash
echo "$@" > "$STUB_LOG"
exit "${STUB_EXIT:-0}"
EOF
chmod +x "$STUB"

# new_repo <name>: a repo with a base commit holding a few files; echoes the path. BASE is the base commit.
new_repo() {
  local r="$TMPDIR_BASE/$1"
  mkdir -p "$r/src/__tests__" "$r/docs" "$r/scripts"
  ( cd "$r" && git init -q && git config user.email t@example.invalid && git config user.name t \
    && echo "export const a = 1" > src/a.ts && echo "test" > src/__tests__/a.test.ts \
    && echo "doc" > docs/readme.md && echo "{}" > package.json && echo "old" > src/gone.ts \
    && git add -A && git commit -q -m base )
  echo "$r"
}

# run_in <repo>: runs the script against the repo's first commit; sets OUT, RC, CALL ("" when the runner was not called).
run_in() {
  local r="$1"
  local base; base="$(cd "$r" && git rev-list --max-parents=0 HEAD)"
  export STUB_LOG="$r/call.log"; rm -f "$STUB_LOG"
  OUT="$(cd "$r" && VITEST_CMD="$STUB" bash "$SCRIPT" "$base" "${@:2}" 2>&1)"; RC=$?
  CALL=""; [ -f "$STUB_LOG" ] && CALL="$(cat "$STUB_LOG")"
}
commit_change() {  # commit_change <repo> <command...>
  local r="$1"; shift
  ( cd "$r" && eval "$@" && git add -A && git commit -q -m change )
}

echo "ci-vitest-related.sh selection"

R="$(new_repo docsonly)"; commit_change "$R" 'echo more >> docs/readme.md'
run_in "$R"
[ "$RC" -eq 0 ] && [ -z "$CALL" ] && pass "a docs-only change: skipped cleanly, the runner is not called" || fail "docs-only: rc=$RC call='$CALL'"

R="$(new_repo srcchange)"; commit_change "$R" 'echo "export const b = 2" >> src/a.ts'
run_in "$R"
[ "$CALL" = "related src/a.ts --run --passWithNoTests" ] && pass "a source change: vitest related on that file, with --run --passWithNoTests" || fail "source change: call='$CALL'"

R="$(new_repo testchange)"; commit_change "$R" 'echo more >> src/__tests__/a.test.ts; echo "export const c = 3" > src/c.ts'
run_in "$R"
[ "$CALL" = "related src/__tests__/a.test.ts src/c.ts --run --passWithNoTests" ] && pass "changed test files and sources are both passed (new files included)" || fail "test+source: call='$CALL'"

R="$(new_repo deleted)"; commit_change "$R" 'git rm -q src/gone.ts'
run_in "$R"
[ "$RC" -eq 0 ] && [ -z "$CALL" ] && pass "a deleted file is not passed to vitest (nothing to run, skipped)" || fail "deleted: rc=$RC call='$CALL'"

R="$(new_repo pkg)"; commit_change "$R" 'echo "{\"a\":1}" > package.json'
run_in "$R"
[ "$CALL" = "run" ] && pass "package.json changed: the whole suite" || fail "package.json: call='$CALL'"

R="$(new_repo vconf)"; commit_change "$R" 'echo "export default {}" > vitest.config.ts'
run_in "$R"
[ "$CALL" = "run" ] && pass "vitest.config.ts changed: the whole suite" || fail "vitest.config.ts: call='$CALL'"

R="$(new_repo tsconf)"; commit_change "$R" 'echo "{}" > tsconfig.json'
run_in "$R"
[ "$CALL" = "run" ] && pass "tsconfig.json changed: the whole suite" || fail "tsconfig.json: call='$CALL'"

R="$(new_repo lock)"; commit_change "$R" 'echo "{}" > package-lock.json'
run_in "$R"
[ "$CALL" = "run" ] && pass "package-lock.json changed: the whole suite" || fail "package-lock.json: call='$CALL'"

R="$(new_repo nested)"; commit_change "$R" 'mkdir -p docs/sub && echo "{}" > docs/sub/package.json'
run_in "$R"
[ -z "$CALL" ] && pass "a package.json elsewhere in the tree is not the root one: skipped" || fail "nested package.json: call='$CALL'"

R="$(new_repo failing)"; commit_change "$R" 'echo "export const b = 2" >> src/a.ts'
export STUB_EXIT=1; run_in "$R"; unset STUB_EXIT
[ "$RC" -eq 1 ] && pass "a failing vitest run fails the step (exit code passes through)" || fail "failing run: rc=$RC"

OUT="$(cd "$TMPDIR_BASE" && bash "$SCRIPT" 2>&1)"; RC=$?
[ "$RC" -eq 2 ] && pass "no base sha: usage error, exit 2" || fail "no base sha: rc=$RC"

# The default runner is the time-limited wrapper, not a bare npx: VITEST_CMD unset, the wrapper's own test hook
# (VITEST_GUARD_CMD) points at the recording stub, so the stub only gets the call when it went through the wrapper.
default_run_in() {
  local r="$1"
  local base; base="$(cd "$r" && git rev-list --max-parents=0 HEAD)"
  export STUB_LOG="$r/call.log"; rm -f "$STUB_LOG"
  OUT="$(cd "$r" && env -u VITEST_CMD VITEST_GUARD_CMD="$STUB" bash "$SCRIPT" "$base" 2>&1)"; RC=$?
  CALL=""; [ -f "$STUB_LOG" ] && CALL="$(cat "$STUB_LOG")"
}
R="$(new_repo defrelated)"; commit_change "$R" 'echo "export const b = 2" >> src/a.ts'
default_run_in "$R"
[ "$RC" -eq 0 ] && [ "$CALL" = "related src/a.ts --run --passWithNoTests" ] && pass "default runner: vitest-guard.py, the related call reaches vitest unchanged" || fail "default related: rc=$RC call='$CALL' out='$OUT'"

R="$(new_repo defwhole)"; commit_change "$R" 'echo "{\"a\":1}" > package.json'
default_run_in "$R"
[ "$RC" -eq 0 ] && [ "$CALL" = "run" ] && pass "default runner: the whole-suite fallback goes through vitest-guard.py too" || fail "default whole: rc=$RC call='$CALL' out='$OUT'"

R="$(new_repo deffail)"; commit_change "$R" 'echo "export const b = 2" >> src/a.ts'
export STUB_EXIT=3; default_run_in "$R"; unset STUB_EXIT
[ "$RC" -eq 3 ] && pass "default runner: the vitest exit code passes through the wrapper" || fail "default failing: rc=$RC"

# Workflow files are in no import graph, so the tests that read them as text are searched for: without that a pull
# request that changes only a workflow ran no vitest, and a broken shard list was red only on develop after the merge.
# wf_repo <name>: new_repo whose base also holds a workflow, a test that reads it by its path string, one that reads it
# by joined path segments, and (from new_repo) a test that does not read it.
wf_repo() {
  local r; r="$(new_repo "$1")"
  ( cd "$r" && mkdir -p .github/workflows && echo "jobs: {}" > .github/workflows/ci.yml \
    && echo "read('.github/workflows/ci.yml')" > src/__tests__/wf.test.ts \
    && echo "join(ROOT, '.github', 'workflows', 'ci.yml')" > src/__tests__/wfjoin.test.ts \
    && git add -A && git commit -q --amend -m base )
  echo "$r"
}
BOTH="src/__tests__/wf.test.ts src/__tests__/wfjoin.test.ts"

R="$(wf_repo wfonly)"; commit_change "$R" 'echo "# x" >> .github/workflows/ci.yml'
run_in "$R"
[ "$CALL" = "related $BOTH --run --passWithNoTests" ] && pass "a workflow-only change runs every test that reads the workflows" || fail "workflow only: rc=$RC call='$CALL' out='$OUT'"

R="$(wf_repo wfnew)"; commit_change "$R" 'echo "jobs: {}" > .github/workflows/other.yml'
run_in "$R"
[ "$CALL" = "related $BOTH --run --passWithNoTests" ] && pass "a new workflow file counts as a workflow change" || fail "new workflow: rc=$RC call='$CALL' out='$OUT'"

R="$(wf_repo wfsrc)"; commit_change "$R" 'echo "# x" >> .github/workflows/ci.yml; echo "export const b = 2" >> src/a.ts'
run_in "$R"
[ "$CALL" = "related $BOTH src/a.ts --run --passWithNoTests" ] && pass "a workflow and a source change: both are passed" || fail "workflow+source: call='$CALL'"

R="$(wf_repo wfdup)"; commit_change "$R" 'echo "# x" >> .github/workflows/ci.yml; echo "// x" >> src/__tests__/wf.test.ts'
run_in "$R"
[ "$CALL" = "related $BOTH --run --passWithNoTests" ] && pass "a changed workflow test is passed once" || fail "workflow+its test: call='$CALL'"

R="$(wf_repo wfpkg)"; commit_change "$R" 'echo "# x" >> .github/workflows/ci.yml; echo "{\"a\":1}" > package.json'
run_in "$R"
[ "$CALL" = "run" ] && pass "a workflow and package.json: still the whole suite" || fail "workflow+package.json: call='$CALL'"

R="$(new_repo wfnotest)"; commit_change "$R" 'mkdir -p .github/workflows && echo "jobs: {}" > .github/workflows/ci.yml'
run_in "$R"
[ "$RC" -eq 1 ] && [ -z "$CALL" ] && pass "a workflow change with no test reading the workflows fails, it is not a silent skip" || fail "no workflow test: rc=$RC call='$CALL'"

# The shard argument reaches every branch that calls the runner: a branch that dropped it would run the same files on
# every shard and, with the whole list on one runner, hide that the shards no longer split anything.
R="$(new_repo shardrelated)"; commit_change "$R" 'echo "export const b = 2" >> src/a.ts'
run_in "$R" --shard=1/2
[ "$CALL" = "related src/a.ts --run --passWithNoTests --shard=1/2" ] && pass "the shard argument reaches the related call" || fail "shard related: call='$CALL'"

R="$(new_repo shardwhole)"; commit_change "$R" 'echo "{\"a\":1}" > package.json'
run_in "$R" --shard=2/2
[ "$CALL" = "run --shard=2/2" ] && pass "the shard argument reaches the whole-suite call" || fail "shard whole: call='$CALL'"

R="$(wf_repo shardwf)"; commit_change "$R" 'echo "# x" >> .github/workflows/ci.yml'
run_in "$R" --shard=1/2
[ "$CALL" = "related $BOTH --run --passWithNoTests --shard=1/2" ] && pass "the shard argument reaches the workflow-tests call" || fail "shard workflow: call='$CALL' out='$OUT'"

for cfg in src/__tests__/helpers/vitest-env.ts src/__tests__/helpers/pg-global-setup-optional.ts src/__tests__/pg/global-setup.ts; do
  R="$(new_repo "setup-$(basename "$cfg" .ts)")"; commit_change "$R" "mkdir -p \"$(dirname "$cfg")\" && echo 'export {}' > $cfg"
  run_in "$R"
  [ "$CALL" = "run" ] && pass "$cfg changed (in no test's import graph): the whole suite" || fail "$cfg: call='$CALL'"
done

# The repository's own pins of the shard list, the matrix legs and the PostgreSQL gate are among the files the search
# finds: a test that reaches the workflow in a way the search does not know would drop out, and this cell is red.
PINS="ci-pg-client-tools ci-pg-parity-gate ci-python-shards ci-coverage-merge"
R="$(new_repo wfpins)"
( cd "$R" && mkdir -p .github/workflows && echo "jobs: {}" > .github/workflows/ci.yml \
  && for t in $PINS; do cp "$INSTALL_DIR/src/__tests__/$t.test.ts" src/__tests__/; done \
  && git add -A && git commit -q --amend -m base )
commit_change "$R" 'echo "# x" >> .github/workflows/ci.yml'
run_in "$R"
missing=""
for t in $PINS; do case " $CALL " in *" src/__tests__/$t.test.ts "*) ;; *) missing="$missing $t" ;; esac; done
[ -z "$missing" ] && pass "the repository's own workflow pin tests are selected" || fail "pin tests not selected:$missing call='$CALL'"

echo ""
echo "ci-vitest-related: ${PASS} passed, ${FAIL} failed"
[ "$FAIL" -eq 0 ]
