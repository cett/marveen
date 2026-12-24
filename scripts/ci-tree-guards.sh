#!/usr/bin/env bash
# The Python tests that read the source, web or docs trees. The `gates` job runs them when the `python` group of
# scripts/ci-changed-paths.sh skips the full Python run, so a change to those trees still meets every check over them.
# Each takes seconds. A test that starts reading one of those trees belongs in this list
# (scripts/__tests__/ci-changed-paths.test.sh fails until it is listed or its input runs the full Python tests).
#
#   bash scripts/ci-tree-guards.sh          run them, exit 1 when any failed
#   bash scripts/ci-tree-guards.sh --list   print the names

set -u

GUARDS="
db-outside-sql-ratchet
error-token-i18n
gmail-send-route-ratchet
hook-input-rewrite
log-message-literal-ratchet
non-ts-db-access-ratchet
sqlite-dialect-ratchet
unbounded-tag-rx-ratchet
"

if [ "${1:-}" = "--list" ]; then
  for name in $GUARDS; do echo "$name"; done
  exit 0
fi

cd "$(dirname "$0")/.." || exit 2

fail=0
for name in $GUARDS; do
  f="scripts/__tests__/$name.test.py"
  echo "== $f =="
  python3 "$f" || fail=1
done
exit "$fail"
