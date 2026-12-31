#!/usr/bin/env bash
# `npm ci` for the CI workflow: three attempts with a short wait. Arguments are passed on to npm
# (e.g. `--prefix tools/eslint --ignore-scripts`).
#
# A download that times out now and then (the onnxruntime-node binary of the root install is the usual
# one) would otherwise fail the whole run. `npm ci` starts from an empty node_modules each time, so a
# retry does not build on a half-finished install. A real failure (a bad lockfile, a broken package)
# fails all three attempts and the step stays red.
set -u

for attempt in 1 2 3; do
  if npm ci "$@"; then
    exit 0
  fi
  echo "npm ci failed (attempt $attempt of 3)" >&2
  if [ "$attempt" -lt 3 ]; then
    sleep 15
  fi
done
exit 1
