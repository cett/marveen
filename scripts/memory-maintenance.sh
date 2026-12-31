#!/usr/bin/env bash
# memory-maintenance.sh -- the nightly memory maintenance, run by the seeded `memory-maintenance` command task.
#
# Usage: bash scripts/memory-maintenance.sh <agent-id>
#
# It starts scripts/memory-maintenance.ts with --apply, which does the maintenance of EVERY tenant directly on the database (tier
# reassignment, version pruning, link-graph upkeep), each tenant under its own row-level security context, and prints
# totals only. The agent id is not used any more; it stays required because the stored command of the task passes it.
# Exit codes (what the command task makes of them):
#   0   every tenant was maintained and every memory was linked
#   1   a tenant failed, or the run could not start: a failed run, the task alerts (the other tenants were still done)
#   42  every tenant was maintained but some memories could not be linked: a FINDING (the command-task findings code,
#       src/web/command-task.ts): one alert when it starts, not an error span.
#   2   usage error
#
# Env: MEMORY_MAINTENANCE_RUNNER  the program that runs the TypeScript entry (default: the tsx of this checkout), for tests.
# Portable to macOS /bin/bash 3.2.
set -uo pipefail

if [ -z "${1:-}" ]; then
  echo "usage: memory-maintenance.sh <agent-id>" >&2
  exit 2
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1
RUNNER="${MEMORY_MAINTENANCE_RUNNER:-$ROOT/node_modules/.bin/tsx}"

"$RUNNER" scripts/with-config.ts memory-maintenance --apply
rc=$?
case "$rc" in
  0 | 42) exit "$rc" ;;
  *)
    echo "memory-maintenance: the run failed (exit $rc)" >&2
    exit 1
    ;;
esac
