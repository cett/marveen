#!/usr/bin/env bash
# Prints the newest marveen-<date>-<time>.dump among the directories given as arguments, or nothing when there is none.
# The restore drill (scripts/pg-restore-drill.sh) calls it to choose its dump; the choice is tested on its own
# (scripts/__tests__/pg-drill-pick-dump.test.sh). Only regular files named exactly marveen-<YYYYMMDD>-<HHMMSS>.dump are considered.
#
# Usage: pg-drill-pick-dump.sh DIR [DIR...]
# Exit status: 0 always (an empty result is the "no dump" answer), 2 when called without a directory.

if [[ $# -eq 0 ]]; then
  echo "usage: pg-drill-pick-dump.sh DIR [DIR...]" >&2
  exit 2
fi

candidates=()
for dir in "$@"; do
  for file in "${dir}"/marveen-*.dump; do
    [[ -f "${file}" ]] || continue
    base="${file##*/}"
    # The strict stamp only: a hand-placed file with a date-like name (marveen-20200101-000000-manual.dump) is not a dump of a run.
    if [[ "${base}" =~ ^marveen-[0-9]{8}-[0-9]{6}\.dump$ ]]; then
      candidates+=("${file}")
    fi
  done
done

# Nothing matched: the empty array is never expanded below.
[[ ${#candidates[@]} -eq 0 ]] && exit 0

ls -1t -- "${candidates[@]}" | head -1
exit 0
