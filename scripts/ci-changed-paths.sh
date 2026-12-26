#!/usr/bin/env bash
# Decides whether a group of CI steps must run for this change. Prints `true` or `false`.
#
# Usage: scripts/ci-changed-paths.sh <base-sha> <head-sha> <group>
#   group `scripts`: the shell tests (`gates` job) and the slow gate cells (`gates-slow` job).
#   group `python`:  the Python tests (the step-level filter of the `gates` job).
#   group `pg`:      the PostgreSQL parity job (the job-level filter of `pg-parity`).
#
# Fail-safe: the answer is `true` whenever it cannot be computed (no base, a zero sha on a first push, a shallow
# clone without the base, a failing diff). A skipped check must never be a guess; the cost of a wrong `true` is minutes.
#
# Always `true` on a push to develop (the full run is the safety net after a merge), and `true` for the `pg` group when
# the pull request carries the label `ci-full` (CI_FULL_LABEL=1, set by the workflow from the event payload).
#
# Derivation of the `scripts` group (kept in step with the tests by scripts/__tests__/ci-changed-paths.test.sh, which
# re-derives the list from the Python and shell tests and fails on any path a test reads that this group does not cover):
#   - the gate code and its tooling: scripts/**, tools/**, .github/**, and the package files
#   - the harness settings and what is installed from the repo: .claude/**, templates/**, seed-skills/**,
#     seed-scheduled-tasks/**, update.sh
#   - the repo files that the tests read as text: CHANGELOG.md, README.md, docs/openapi.yaml, vitest.config.ts,
#     web/**, src/__tests__/**, and the src/ files named by the ratchets and the static checks (listed below).
#
# The `python` group works the other way round: everything runs the Python tests except the trees that are known not
# to reach them (most of src/, web/, docs/, CHANGELOG.md, README.md). A path nobody has classified runs them. The
# checks that read those trees as a whole take seconds and run in scripts/ci-tree-guards.sh whenever the Python tests
# are skipped.
#
# The `pg` group: every file under src/ (pg-suite runs the PostgreSQL tests and the app-role run of the database tests,
# so a source change must reach it), the inputs that the database tests read from outside src/ (listed in in_pg_group),
# vitest*.config.ts, the package files, and .github/workflows/ci.yml.

set -u

base="${1:-}"
head="${2:-}"
group="${3:-}"

yes() { echo true; exit 0; }
no() { echo false; exit 0; }

case "$group" in
  scripts|python|pg) ;;
  *) yes ;;
esac

# A push to develop runs everything (the safety net after a merge).
if [ "${GITHUB_EVENT_NAME:-}" = "push" ] && [ "${GITHUB_REF_NAME:-}" = "develop" ]; then
  yes
fi

# The label that asks for the full PG run on a pull request.
if [ "$group" = "pg" ] && [ "${CI_FULL_LABEL:-0}" = "1" ]; then
  yes
fi

# No base, or a zero sha (a first push of a branch): the diff cannot be computed, run it.
case "$base" in ""|*[!0]*) ;; *) yes ;; esac
[ -n "$head" ] || yes
[ -n "$base" ] || yes

# --no-renames: a file moved out of a tree that runs the tests must be listed under its old name too.
files=$(git -c core.quotepath=false diff --no-renames --name-only "$base...$head" 2>/dev/null) || yes
[ -n "$files" ] || no

in_scripts_group() {
  case "$1" in
    scripts/*|tools/*|.github/*|package.json|package-lock.json) return 0 ;;
    .claude/*|templates/*|seed-skills/*|seed-scheduled-tasks/*|update.sh) return 0 ;;
    vitest.config.ts|CHANGELOG.md|README.md|docs/openapi.yaml) return 0 ;;
    web/*|src/__tests__/*) return 0 ;;
    # src/migrations-pg/* and src/db-migrations-pg.ts are not listed: no shell or Python test reads them, and the pg group runs for
    # every src/ file. The scripts group has no entry for the PostgreSQL migrations on purpose.
    src/agent-tokens.ts|src/api-error-catalog.ts|src/channel-coordinator-main.ts|src/config.ts) return 0 ;;
    src/db.ts|src/db/tasks.ts|src/generated/api.ts|src/otel-signals.ts) return 0 ;;
    src/pane-state.ts|src/security/secret-gate.ts|src/skill-sync.ts|src/web/routes/static.ts) return 0 ;;
    src/web/update-checker.ts) return 0 ;;
  esac
  return 1
}

in_python_group() {
  case "$1" in
    # what Python tests read under src/, and the sources that define gates, hooks and settings
    src/__tests__/fixtures/*) return 0 ;;
    src/__tests__/*) return 1 ;;
    src/*[Hh]ook*|src/*[Gg]ate*|src/*[Ss]ettings*|src/*scaffold*|src/security/*|src/prompt-safety.ts) return 0 ;;
    # not read by any Python test (the whole-tree checks over these run in scripts/ci-tree-guards.sh)
    src/*|web/*|docs/*|CHANGELOG.md|README.md) return 1 ;;
  esac
  return 0
}

in_pg_group() {
  case "$1" in
    src/*) return 0 ;;
    vitest.config.ts|vitest.pg*.config.ts|package.json|package-lock.json|.github/workflows/ci.yml) return 0 ;;
    # the PostgreSQL restore drill and its test (the test lives under scripts/, outside the PG test directory)
    scripts/pg-restore-drill.sh|scripts/__tests__/pg-restore-drill.pg.test.ts) return 0 ;;
    # the hook that the hooks-watchdog-facts database test reads as text (it lives under scripts/, outside src/)
    scripts/hooks/context-watchdog.py) return 0 ;;
    # the inputs that database tests read as text from outside src/ (the audit-retention and gate-audit tests, the i18n
    # contracts, the user guide's settings table). The push to develop runs the PG job unconditionally: it is the final net.
    scripts/hooks/gate_audit_lib.py|scripts/__tests__/gate-audit-lib.test.py) return 0 ;;
    docs/user-guide/en/11-settings.md|docs/user-guide/hu/11-beallitasok.md) return 0 ;;
    web/lang/en.js|web/lang/hu.js) return 0 ;;
  esac
  # The database test files are all under src/ (the first case of this function).
  return 1
}

while IFS= read -r f; do
  [ -n "$f" ] || continue
  # A change to this script or to its test answers true for every group: the rule that decides the run is never
  # decided by the change it judges (the workflow also runs the base copy, see ci.yml). A name that git still quotes
  # cannot be classified, so it runs everything too.
  case "$f" in
    scripts/ci-changed-paths.sh|scripts/__tests__/ci-changed-paths.test.sh|\"*) yes ;;
  esac
  case "$group" in
    scripts) in_scripts_group "$f" && yes ;;
    python) in_python_group "$f" && yes ;;
    pg) in_pg_group "$f" && yes ;;
  esac
done <<EOF
$files
EOF

no
