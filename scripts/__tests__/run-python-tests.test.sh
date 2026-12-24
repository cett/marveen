#!/usr/bin/env bash
# Tests of scripts/run-python-tests.sh: a failing file fails the run, a passing set passes, every file gets its
# "== file ==" block, the output order is the file name order whatever finishes first, a bad -j is refused.
# The shard split of the CI "Python tests (shard)" step is tested at the end: a split must hold every test file
# exactly once, the shards must not be empty, the malformed -s specs must refuse, and a shard whose file fails must be red.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
RUNNER="$HERE/../run-python-tests.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/run-python-tests-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
fails=0
check() { # name, condition result (0 = ok)
  if [ "$2" = 0 ]; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

mkdir "$TMP/pass" "$TMP/mixed"
printf 'import time\ntime.sleep(1)\nprint("slow-one")\n' > "$TMP/pass/a-slow.test.py"
printf 'print("fast-one")\n' > "$TMP/pass/b-fast.test.py"
cp "$TMP/pass/a-slow.test.py" "$TMP/mixed/a-slow.test.py"
printf 'import sys\nprint("boom")\nsys.exit(3)\n' > "$TMP/mixed/b-bad.test.py"

out="$(bash "$RUNNER" -j 2 -d "$TMP/pass" 2>&1)"; rc=$?
check "a passing set exits 0" "$rc"
echo "$out" | grep -q "all passed"; check "a passing set says so" "$?"
echo "$out" | grep -q "== $TMP/pass/a-slow.test.py =="; check "each file has its block" "$?"
first="$(echo "$out" | grep -n "slow-one" | head -1 | cut -d: -f1)"
second="$(echo "$out" | grep -n "fast-one" | head -1 | cut -d: -f1)"
[ -n "$first" ] && [ -n "$second" ] && [ "$first" -lt "$second" ]; check "blocks come in name order, not finish order" "$?"

out="$(bash "$RUNNER" -j 2 -d "$TMP/mixed" 2>&1)"; rc=$?
[ "$rc" = 1 ]; check "a failing file exits 1" "$?"
echo "$out" | grep -q "FAILED: $TMP/mixed/b-bad.test.py"; check "the failing file is named" "$?"
echo "$out" | grep -q "boom"; check "the failing file's output is kept" "$?"
echo "$out" | grep -q "slow-one"; check "the passing file still ran" "$?"

# A job that dies before it records its exit code (here: the python kills the shell that wraps it, as an OOM kill
# or a runner timeout would) leaves no .rc file. That is a failure, never a pass.
mkdir "$TMP/died"
cp "$TMP/pass/b-fast.test.py" "$TMP/died/a-fast.test.py"
printf 'import os, signal\nprint("dying")\nos.kill(os.getppid(), signal.SIGKILL)\n' > "$TMP/died/b-died.test.py"
out="$(bash "$RUNNER" -j 2 -d "$TMP/died" 2>&1)"; rc=$?
[ "$rc" = 1 ]; check "a job that died without an exit code exits 1" "$?"
echo "$out" | grep -q "FAILED: $TMP/died/b-died.test.py"; check "the dead job is named as failed" "$?"
echo "$out" | grep -q "b-died.test.py exited 99"; check "the missing exit code reads as 99, not 0" "$?"
echo "$out" | grep -q "all passed" && no_pass=1 || no_pass=0
[ "$no_pass" = 0 ]; check "a dead job never prints 'all passed'" "$?"

bash "$RUNNER" -j 0 -d "$TMP/pass" > /dev/null 2>&1; rc=$?
[ "$rc" = 2 ]; check "-j 0 is refused" "$?"
bash "$RUNNER" -d "$TMP/nothing" > /dev/null 2>&1; rc=$?
[ "$rc" = 2 ]; check "a directory with no tests is refused" "$?"

# --- the shard split (-s I/N) -------------------------------------------------------------------------------------
# Throwaway fixtures: five passing files (t1..t5) and a weights file that makes t1 and t2 the heaviest.
GOOD="$TMP/shard-good"
mkdir "$GOOD"
i=1
while [ "$i" -le 5 ]; do
  printf 'print("t%s")\n' "$i" > "$GOOD/t$i.test.py"
  i=$((i + 1))
done
W="$TMP/weights.txt"
printf '40 t1.test.py\n10 t2.test.py\n' > "$W"

for spec in 0/3 4/3 x/3 1/0 3 1/2/3 /3 1/ 1/x; do
  bash "$RUNNER" -d "$GOOD" -w "$W" -s "$spec" -P > /dev/null 2>&1; rc=$?
  [ "$rc" = 2 ]; check "-s $spec is refused (rc 2)" "$?"
done

plan="$(bash "$RUNNER" -d "$GOOD" -w "$W" -s 1/2 -P)"; rc=$?
[ "$rc" = 0 ]; check "the split of 5 files over 2 shards runs (rc 0)" "$?"
[ "$(printf '%s\n' "$plan" | grep -c .)" = 5 ]; check "the split has one line per file" "$?"
planned="$(printf '%s\n' "$plan" | cut -f2 | sort)"
[ -z "$(printf '%s\n' "$planned" | uniq -d)" ] && [ "$planned" = "$(ls "$GOOD"/*.test.py | sort)" ]
check "every file is in the split once, and nothing else" "$?"
[ "$(printf '%s\n' "$plan" | cut -f1 | grep -c '^1$')" -ge 1 ] && [ "$(printf '%s\n' "$plan" | cut -f1 | grep -c '^2$')" -ge 1 ]
check "both shards are non-empty" "$?"
[ "$plan" = "$(bash "$RUNNER" -d "$GOOD" -w "$W" -s 1/2 -P)" ]; check "the split is deterministic" "$?"

out1="$(bash "$RUNNER" -d "$GOOD" -w "$W" -s 1/2 -j 2 2>&1)"; rc1=$?
out2="$(bash "$RUNNER" -d "$GOOD" -w "$W" -s 2/2 -j 2 2>&1)"; rc2=$?
[ "$rc1" = 0 ]; check "shard 1/2 passes (rc 0)" "$?"
[ "$rc2" = 0 ]; check "shard 2/2 passes (rc 0)" "$?"
union="$(printf '%s\n%s\n' "$out1" "$out2" | grep '^== ' | sed 's/ (.*//' | sort)"
[ "$(printf '%s\n' "$union" | grep -c .)" = 5 ] && [ -z "$(printf '%s\n' "$union" | uniq -d)" ]
check "the two shards run each file once, all five" "$?"

TWO="$TMP/shard-two"
mkdir "$TWO"
printf 'print("a")\n' > "$TWO/a.test.py"
printf 'print("b")\n' > "$TWO/b.test.py"
bash "$RUNNER" -d "$TWO" -w "$W" -s 1/3 -P > /dev/null 2>&1; rc=$?
[ "$rc" = 2 ]; check "2 files over 3 shards: an empty shard is refused (rc 2)" "$?"

BAD="$TMP/shard-bad"
mkdir "$BAD"
printf 'print("ok")\n' > "$BAD/t1.test.py"
printf 'import sys\nsys.exit(1)\n' > "$BAD/t2.test.py"
out="$(bash "$RUNNER" -d "$BAD" -w "$W" -s 1/1 -j 2 2>&1)"; rc=$?
[ "$rc" = 1 ]; check "a failing file in a shard is red (rc 1)" "$?"
echo "$out" | grep -q "FAILED:.*t2.test.py"; check "the failing file of the shard is named" "$?"

# The check itself refuses a split that is wrong, whatever the planner did. The runner is sourced, so only the checks run.
(
  DIR="$GOOD"
  # shellcheck disable=SC1090
  . "$RUNNER"
  list="$(printf 'a.test.py\nb.test.py\nc.test.py')"
  tab="$(printf '\t')"
  r_good=0; r_missing=0; r_twice=0; r_extra=0; r_empty=0; r_range=0
  check_plan "$list" "$(printf '1%sa.test.py\n2%sb.test.py\n2%sc.test.py' "$tab" "$tab" "$tab")" 2 > /dev/null 2>&1 || r_good=1
  check_plan "$list" "$(printf '1%sa.test.py\n2%sb.test.py' "$tab" "$tab")" 2 > /dev/null 2>&1 && r_missing=1
  check_plan "$list" "$(printf '1%sa.test.py\n2%sb.test.py\n2%sb.test.py' "$tab" "$tab" "$tab")" 2 > /dev/null 2>&1 && r_twice=1
  check_plan "$list" "$(printf '1%sa.test.py\n2%sb.test.py\n2%sz.test.py' "$tab" "$tab" "$tab")" 2 > /dev/null 2>&1 && r_extra=1
  check_plan "$list" "$(printf '1%sa.test.py\n1%sb.test.py\n1%sc.test.py' "$tab" "$tab" "$tab")" 2 > /dev/null 2>&1 && r_empty=1
  check_plan "$list" "$(printf '1%sa.test.py\n2%sb.test.py\n5%sc.test.py' "$tab" "$tab" "$tab")" 2 > /dev/null 2>&1 && r_range=1
  echo "RESULT $r_good $r_missing $r_twice $r_extra $r_empty $r_range"
) > "$TMP/checks.txt" 2>&1
res="$(grep '^RESULT' "$TMP/checks.txt" | cut -d' ' -f2-)"
set -- $res
# The variable of an earlier version of the runner must not change a direct run: the files still run.
out="$(RUN_PYTHON_TESTS_SOURCE_ONLY=1 bash "$RUNNER" -d "$GOOD" -w "$W" -s 1/2 -j 2 2>&1)"; rc=$?
[ "$rc" = 0 ] && echo "$out" | grep -q '^== '; check "a direct run still runs its files, whatever RUN_PYTHON_TESTS_SOURCE_ONLY says" "$?"
[ "$1" = 0 ]; check "the check accepts a good split" "$?"
[ "$2" = 0 ]; check "a missing file is refused" "$?"
[ "$3" = 0 ]; check "a file that is in two shards is refused" "$?"
[ "$4" = 0 ]; check "an unknown file (not a test file) is refused" "$?"
[ "$5" = 0 ]; check "an empty shard is refused" "$?"
[ "$6" = 0 ]; check "a shard number out of range is refused" "$?"

[ "$fails" = 0 ]
