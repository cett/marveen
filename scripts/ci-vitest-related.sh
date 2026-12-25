#!/usr/bin/env bash
# CI helper: run vitest on a pull request, but only for what the PR touches.
#
# The full vitest suite runs on every push to develop (the Coverage step of the test job); on a pull
# request that would make every PR wait for it, and without anything here a stale test only failed AFTER
# the merge. So a PR runs `vitest related` on the TypeScript files it changed: vitest follows the import
# graph and runs every test that reaches them (and the changed test files themselves).
#
#   changed files = merge-base(BASE_SHA, HEAD)..HEAD, added/copied/modified/renamed only
#   - nothing TypeScript/JavaScript or workflow among them (docs, shell, python): skip cleanly, exit 0
#   - vitest config/setup, package.json, the lockfile or a tsconfig changed: the whole suite (fallback;
#     the import graph cannot say what such a change reaches)
#   - a file under .github/workflows/ changed: the *.test.ts files that read the workflows are added to the list
#     (none found is a failure)
#   - otherwise: `vitest related <files> --run --passWithNoTests` (no test reaching the files is no failure)
#
# Usage: scripts/ci-vitest-related.sh <base-sha> [vitest arguments...]
# The arguments after the base go to every vitest call, whichever branch makes it: the CI job passes --shard=i/N, so
# the shards split the same file list instead of each running all of it.
# The runner is scripts/vitest-guard.py by default: vitest under a time limit (600 s for `related`, 1800 s for the
# whole suite), the whole process group killed when it is over, so a hung run cannot hold the job and leave workers
# behind. VITEST_CMD overrides the runner; the tests use it to record the call.

set -euo pipefail

BASE_SHA="${1:-}"
if [[ -z "${BASE_SHA}" ]]; then
  echo "usage: $0 <base-sha> [vitest arguments...]" >&2
  exit 2
fi
shift
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VITEST_CMD="${VITEST_CMD:-python3 ${SCRIPT_DIR}/vitest-guard.py --}"

MERGE_BASE="$(git merge-base "${BASE_SHA}" HEAD)"
CHANGED="$(git diff --name-only --diff-filter=ACMR "${MERGE_BASE}" HEAD)"

if [[ -z "${CHANGED}" ]]; then
  echo "ci-vitest-related: no changed files, skipping."
  exit 0
fi

# A change that decides how every test runs: no import graph can narrow it down (the config's own helpers and the global
# setups are in no test's graph either).
if grep -qE '^(vitest\.(config|workspace|setup)[^/]*|vite\.config\.[^/]*|package\.json|package-lock\.json|tsconfig[^/]*\.json|src/__tests__/helpers/(vitest-env|pg-global-setup-optional)\.ts|src/__tests__/pg/global-setup\.ts)$' <<<"${CHANGED}"; then
  echo "ci-vitest-related: test configuration or dependencies changed, running the whole suite."
  # shellcheck disable=SC2086
  exec ${VITEST_CMD} run "$@"
fi

# TypeScript/JavaScript sources and tests only; node_modules/dist never appear in a diff, agents/ is excluded by vitest.
FILES="$(grep -E '^(src|scripts|tests)/.*\.(ts|tsx|mts|cts|js|mjs|cjs)$' <<<"${CHANGED}" || true)"

# A workflow is in no import graph either, but only the tests that read it as text depend on it: they are searched for
# (no hand-kept list), by the path written as one string or as joined segments. They pin what makes CI skip a part of
# the tests and stay green (a shard missing from the matrix, a continue-on-error on the PostgreSQL matrix job).
if grep -qE '^\.github/workflows/' <<<"${CHANGED}"; then
  WORKFLOW_TESTS="$(git grep -lE "\.github(/|['\"], *['\"])workflows" -- '*.test.ts' || true)"
  if [[ -z "${WORKFLOW_TESTS}" ]]; then
    echo "ci-vitest-related: a workflow changed, but no test that reads the workflows was found." >&2
    exit 1
  fi
  FILES="$(printf '%s\n%s\n' "${FILES}" "${WORKFLOW_TESTS}" | grep . | LC_ALL=C sort -u)"
fi

if [[ -z "${FILES}" ]]; then
  echo "ci-vitest-related: no TypeScript or JavaScript among the changed files, skipping."
  exit 0
fi

echo "ci-vitest-related: running the tests that reach $(wc -l <<<"${FILES}" | tr -d ' ') changed file(s):"
sed 's/^/  /' <<<"${FILES}"
# One word per line -> the argument list (paths in this repo contain no spaces).
# shellcheck disable=SC2086
exec ${VITEST_CMD} related $(tr '\n' ' ' <<<"${FILES}") --run --passWithNoTests "$@"
