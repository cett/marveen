#!/bin/bash
# scripts/ci-npm-ci.sh: the retry contract on stub `npm` and `sleep` binaries, and the rule that ci.yml and secret-gate.yml
# install only through it. Run: bash scripts/__tests__/ci-npm-ci.test.sh

set -u

PASS=0; FAIL=0
TMPDIR_BASE="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_BASE"' EXIT
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1 (expected: $2, got: $3)"; }
eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "$2" "$3"; fi; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$INSTALL_DIR/scripts/ci-npm-ci.sh"
WORKFLOWS="$INSTALL_DIR/.github/workflows"

# The stub npm records each call and fails the first $STUB_FAILURES of them. The stub sleep records the
# wait instead of waiting.
mkdir -p "$TMPDIR_BASE/bin"
cat > "$TMPDIR_BASE/bin/npm" <<'EOF'
#!/bin/bash
echo "$*" >> "$STUB_DIR/npm.log"
[ "$(wc -l < "$STUB_DIR/npm.log")" -gt "$STUB_FAILURES" ]
EOF
cat > "$TMPDIR_BASE/bin/sleep" <<'EOF'
#!/bin/bash
echo "$*" >> "$STUB_DIR/sleep.log"
EOF
chmod +x "$TMPDIR_BASE/bin/npm" "$TMPDIR_BASE/bin/sleep"

# run <name> <failures> [npm args...]: sets RC, CALLS, WAITS, ARGS, ERR. Runs under `bash -e`, as a
# workflow step does.
run() {
  local dir="$TMPDIR_BASE/$1" failures="$2"
  shift 2
  mkdir -p "$dir"; : > "$dir/npm.log"; : > "$dir/sleep.log"
  STUB_DIR="$dir" STUB_FAILURES="$failures" PATH="$TMPDIR_BASE/bin:$PATH" \
    bash -e "$SCRIPT" "$@" > /dev/null 2> "$dir/err.log"
  RC=$?
  CALLS=$(wc -l < "$dir/npm.log" | tr -d ' ')
  WAITS=$(tr '\n' ' ' < "$dir/sleep.log")
  ARGS=$(sort -u "$dir/npm.log")
  ERR=$(cat "$dir/err.log")
}

run first-time 0
eq "success at once: exit" 0 "$RC"
eq "success at once: one call" 1 "$CALLS"
eq "success at once: no wait" "" "$WAITS"
eq "success at once: plain ci" "ci" "$ARGS"

run third-time 2 --prefix tools/eslint --ignore-scripts
eq "two failures then success: exit" 0 "$RC"
eq "two failures then success: three calls" 3 "$CALLS"
eq "two failures then success: two waits" "15 15 " "$WAITS"
eq "arguments reach every attempt" "ci --prefix tools/eslint --ignore-scripts" "$ARGS"

run real-failure 99
eq "a real failure: exit" 1 "$RC"
eq "a real failure: exactly three calls" 3 "$CALLS"
eq "a real failure: no wait after the last attempt" "15 15 " "$WAITS"
case "$ERR" in
  *"attempt 3 of 3"*) pass "a real failure: the last attempt is reported" ;;
  *) fail "a real failure: the last attempt is reported" "attempt 3 of 3" "$ERR" ;;
esac

for name in ci.yml secret-gate.yml; do
  workflow="$WORKFLOWS/$name"
  # No step installs with a bare `npm ci`. Comment lines and step names may mention it.
  bare=$(grep -nE 'npm +(ci|clean-install)' "$workflow" | grep -vE '^[0-9]+: *(#|- name:)' || true)
  eq "$name has no bare npm ci" "" "$bare"
  # Guard against the check above passing on an empty or moved file: the workflow does call the script.
  used=$(grep -cF 'bash scripts/ci-npm-ci.sh' "$workflow")
  if [ "${used:-0}" -gt 0 ]; then pass "$name calls the script ($used times)"; else fail "$name calls the script" ">0" "$used"; fi
done

echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
