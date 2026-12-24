#!/usr/bin/env bash
# Runs the python gate tests (scripts/__tests__/*.test.py) in parallel and reports like the old serial loop:
# one "== file ==" block per test, a summary, exit 1 when any test failed. The CI "Python tests (shard)" step
# calls it once per matrix shard; a local run without -s runs every file.
#
#   bash scripts/run-python-tests.sh [-j N] [-d DIR] [-s I/N] [-w FILE] [-P]
#
#   -j N      parallel jobs (default: PYTEST_JOBS, else 4)
#   -d DIR    test directory (default scripts/__tests__)
#   -s I/N    run only shard I of N (1-based; default 1/1, every file). Every shard computes the same split of
#             all the files into N shards and checks it: exit 2 unless each file is in exactly one shard and no
#             shard is empty. So a shard cannot run a file another shard also runs, and no file falls out.
#   -w FILE   weights, one "seconds file-name" per line (default python-test-weights.txt next to this script). A file
#             that is not listed weighs DEFAULT_WEIGHT.
#   -P        print the split ("shard<TAB>path", all files) after the check, and run nothing.
#
# The split is greedy, longest first: the files sorted by weight (heaviest first, then by name) each go to the
# shard with the smallest total so far. The same files and weights always give the same split.
# Portable to the bash 3.2 of macOS: no associative arrays, no mapfile, no `wait -n`.
set -u

DEFAULT_WEIGHT=2 # the mean of the files under 10 s in the measured CI runs (1.86 s), rounded up: a new file never weighs 0
TAB="$(printf '\t')"

# The test files of DIR, one path per line, sorted. Empty when there are none.
list_tests() {
  ls "$DIR"/*.test.py 2>/dev/null | sort
}

# Prints "shard<TAB>path" for each path of $1 (one per line), split over $2 shards, longest first.
plan_split() {
  local list="$1" n="$2"
  awk -v D="$DEFAULT_WEIGHT" 'FNR == NR { if ($0 !~ /^#/ && NF >= 2) w[$2] = $1; next }
    { k = split($0, a, "/"); b = a[k]; ww = (b in w) ? w[b] : D; printf "%d\t%s\n", ww, $0 }' \
    "$WEIGHTS" <(printf '%s\n' "$list") \
  | sort -t "$TAB" -k1,1nr -k2,2 \
  | awk -v N="$n" -F"$TAB" '{ best = 1; for (i = 2; i <= N; i++) if (load[i] < load[best]) best = i; load[best] += $1; printf "%d\t%s\n", best, $2 }'
}

# Checks the split $2 ("shard<TAB>path" lines) of the file list $1 over $3 shards. Returns 0 when every listed file is in
# exactly one shard, every shard number is 1..$3, and no shard is empty. Otherwise says why on stderr and returns 1.
check_plan() {
  local list="$1" plan="$2" n="$3" paths k
  if [ -z "$list" ]; then echo "run-python-tests: no *.test.py in $DIR" >&2; return 1; fi
  if [ "$(printf '%s\n' "$plan" | grep -c .)" != "$(printf '%s\n' "$list" | grep -c .)" ]; then
    echo "run-python-tests: the split does not hold every file exactly once (count differs)" >&2; return 1
  fi
  paths="$(printf '%s\n' "$plan" | cut -f2 | sort)"
  if [ -n "$(printf '%s\n' "$paths" | uniq -d)" ]; then
    echo "run-python-tests: the split puts a file in two shards: $(printf '%s\n' "$paths" | uniq -d | tr '\n' ' ')" >&2; return 1
  fi
  if [ "$paths" != "$(printf '%s\n' "$list" | sort)" ]; then
    echo "run-python-tests: the split is not the set of test files" >&2; return 1
  fi
  if printf '%s\n' "$plan" | awk -F"$TAB" -v N="$n" '$1 < 1 || $1 > N { bad = 1 } END { exit bad }'; then :; else
    echo "run-python-tests: the split has a shard number outside 1..$n" >&2; return 1
  fi
  k=1
  while [ "$k" -le "$n" ]; do
    if [ -z "$(printf '%s\n' "$plan" | awk -F"$TAB" -v K="$k" '$1 == K { print }')" ]; then
      echo "run-python-tests: shard $k of $n is empty" >&2; return 1
    fi
    k=$((k + 1))
  done
  return 0
}

# Reads I/N into SHARD_I and SHARD_N. Returns 1 unless both are whole numbers with 1 <= I <= N.
parse_shard() {
  local spec="$1"
  case "$spec" in */*) ;; *) return 1 ;; esac
  SHARD_I="${spec%/*}"
  SHARD_N="${spec#*/}"
  case "$SHARD_I" in ''|*[!0-9]*) return 1 ;; esac
  case "$SHARD_N" in ''|*[!0-9]*) return 1 ;; esac
  [ "$SHARD_N" -ge 1 ] && [ "$SHARD_I" -ge 1 ] && [ "$SHARD_I" -le "$SHARD_N" ]
}

# Sourced (the test scripts/__tests__/run-python-tests.test.sh does that to call the checks): stop here, run nothing.
# Executed: BASH_SOURCE[0] is this file and equals $0, so the run goes on.
if [ "${BASH_SOURCE[0]}" != "$0" ]; then return 0; fi

JOBS="${PYTEST_JOBS:-4}"
DIR="scripts/__tests__"
SHARD="1/1"
WEIGHTS="$(dirname "$0")/python-test-weights.txt"
PLAN_ONLY=0
while getopts "j:d:s:w:P" opt; do
  case "$opt" in
    j) JOBS="$OPTARG" ;;
    d) DIR="$OPTARG" ;;
    s) SHARD="$OPTARG" ;;
    w) WEIGHTS="$OPTARG" ;;
    P) PLAN_ONLY=1 ;;
    *) echo "usage: run-python-tests.sh [-j N] [-d DIR] [-s I/N] [-w FILE] [-P]" >&2; exit 2 ;;
  esac
done
case "$JOBS" in ''|*[!0-9]*|0) echo "run-python-tests: -j needs a positive number" >&2; exit 2 ;; esac
if ! parse_shard "$SHARD"; then
  echo "run-python-tests: -s needs I/N with 1 <= I <= N (got '$SHARD')" >&2; exit 2
fi
if [ ! -f "$WEIGHTS" ]; then echo "run-python-tests: no weights file $WEIGHTS" >&2; exit 2; fi

ALL="$(list_tests)"
PLAN="$(plan_split "$ALL" "$SHARD_N")"
check_plan "$ALL" "$PLAN" "$SHARD_N" || exit 2
if [ "$PLAN_ONLY" = 1 ]; then printf '%s\n' "$PLAN"; exit 0; fi

MINE="$(printf '%s\n' "$PLAN" | awk -F"$TAB" -v K="$SHARD_I" '$1 == K { print $2 }')"
MINE_COUNT="$(printf '%s\n' "$MINE" | grep -c .)"

OUT="$(mktemp -d "${TMPDIR:-/tmp}/pytests.XXXXXX")" || exit 2
trap 'rm -rf "$OUT"' EXIT

run_one() {
  local f="$1" base start end
  base="$(basename "$f")"
  start="$(date +%s)"
  python3 "$f" > "$OUT/$base.log" 2>&1
  echo $? > "$OUT/$base.rc"
  end="$(date +%s)"
  echo $((end - start)) > "$OUT/$base.sec"
}
export -f run_one
export OUT

T0="$(date +%s)"
printf '%s\n' "$MINE" | xargs -P "$JOBS" -I{} bash -c 'run_one "$1"' _ {}
T1="$(date +%s)"

fail=0
failed_list=""
total_sec=0
for f in $MINE; do
  base="$(basename "$f")"
  rc="$(cat "$OUT/$base.rc" 2>/dev/null || echo 99)"
  sec="$(cat "$OUT/$base.sec" 2>/dev/null || echo 0)"
  total_sec=$((total_sec + sec))
  echo "== $f == (${sec}s)"
  cat "$OUT/$base.log" 2>/dev/null
  if [ "$rc" != 0 ]; then
    fail=1
    failed_list="$failed_list $f"
    echo "!! $f exited $rc"
  fi
done

echo
echo "python tests: shard $SHARD_I/$SHARD_N, $MINE_COUNT file(s), $JOBS job(s), wall $((T1 - T0))s, sum of the tests ${total_sec}s"
if [ "$fail" != 0 ]; then
  echo "FAILED:$failed_list"
  exit 1
fi
echo "all passed"
exit 0
