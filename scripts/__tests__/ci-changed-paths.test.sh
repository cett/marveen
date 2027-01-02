#!/bin/bash
# Contract tests for scripts/ci-changed-paths.sh (the step filter of the `gates` job and the job filter of `pg-parity`).
#
# Each cell builds a throwaway git repository with two commits, runs the script on their shas and compares the answer.
# The derivation of the `scripts` group is re-run here: every repo path that a Python or shell test reads as text must
# be answered `true` by the group, so a new test that reads a file this group does not cover turns the derivation cell red.
#
# Run: bash scripts/__tests__/ci-changed-paths.test.sh

set -u

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1 -- expected: $2, got: $3"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="${CI_CHANGED_PATHS_BIN:-$INSTALL_DIR/scripts/ci-changed-paths.sh}"

ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
REPO="$ROOT/repo"
mkdir -p "$REPO/src/__tests__" "$REPO/scripts"
cp "$SRC" "$REPO/ci-changed-paths.sh"
git -C "$REPO" init -q
git -C "$REPO" -c user.email=t@example.invalid -c user.name=t add -A
git -C "$REPO" -c user.email=t@example.invalid -c user.name=t commit -qm base
BASE_SHA="$(git -C "$REPO" rev-parse HEAD)"

# change <path>...: commit the given paths on top of base and echo the head sha
change() {
  local p
  for p in "$@"; do
    mkdir -p "$REPO/$(dirname "$p")"
    echo "x" >> "$REPO/$p"
  done
  git -C "$REPO" add -A
  git -C "$REPO" -c user.email=t@example.invalid -c user.name=t commit -qm "change" --allow-empty
  git -C "$REPO" rev-parse HEAD
}

# answer <group> <base> <head> [env...]: the script's answer, run from inside the throwaway repo
answer() {
  local group="$1" base="$2" head="$3"
  shift 3
  (cd "$REPO" && env -i PATH="$PATH" HOME="$HOME" "$@" bash ./ci-changed-paths.sh "$base" "$head" "$group")
}

# cell <expected> <name> <group> <base> <head> [env...]
cell() {
  local expected="$1" name="$2" group="$3" base="$4" head="$5"
  shift 5
  local got
  got="$(answer "$group" "$base" "$head" "$@")"
  if [ "$got" = "$expected" ]; then pass "$name"; else fail "$name" "$expected" "$got"; fi
}

# A throwaway head that changes only documentation
HEAD_DOCS="$(change docs/notes.md)"
cell false "docs only: the scripts group is skipped" scripts "$BASE_SHA" "$HEAD_DOCS"

# A scripts file
git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_SCRIPTS="$(change scripts/hooks/example-gate.py)"
cell true "one scripts file: the scripts group runs" scripts "$BASE_SHA" "$HEAD_SCRIPTS"

# A src file that a Python test reads (src/db.ts is in the derivation)
git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_SRC="$(change src/db.ts)"
cell true "a src file a Python test reads: the scripts group runs" scripts "$BASE_SHA" "$HEAD_SRC"

# An empty diff
cell false "empty diff: nothing runs" scripts "$BASE_SHA" "$BASE_SHA"

# No base: cannot compute, run it
cell true "no base: run it" scripts "" "$HEAD_DOCS"

# A zero sha (first push of a branch): run it
ZERO="0000000000000000000000000000000000000000"
cell true "zero sha base: run it" scripts "$ZERO" "$HEAD_DOCS"

# A push to develop always runs everything, even for docs only
cell true "push to develop: always run" scripts "$BASE_SHA" "$HEAD_DOCS" GITHUB_EVENT_NAME=push GITHUB_REF_NAME=develop

# pg group
git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_PG_DB="$(change src/db/tasks.ts)"
cell true "pg: a src/db file runs the PG parity" pg "$BASE_SHA" "$HEAD_PG_DB"

git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_PG_DBTEST="$(change src/__tests__/db-example.test.ts)"
cell true "pg: a database test file runs the PG parity" pg "$BASE_SHA" "$HEAD_PG_DBTEST"

git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_PG_DRILL="$(change scripts/pg-restore-drill.sh)"
cell true "pg: a change to the PostgreSQL restore drill runs the PG parity" pg "$BASE_SHA" "$HEAD_PG_DRILL"

git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_PG_DRILL_T="$(change scripts/__tests__/pg-restore-drill.pg.test.ts)"
cell true "pg: a change to the drill's PG test runs the PG parity" pg "$BASE_SHA" "$HEAD_PG_DRILL_T"

git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_PG_OTHER_SCRIPT="$(change scripts/backup.sh)"
cell false "pg: another script (backup.sh) does not run the PG parity" pg "$BASE_SHA" "$HEAD_PG_OTHER_SCRIPT"

git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_PG_CI="$(change .github/workflows/ci.yml)"
cell true "pg: a change to ci.yml runs the PG parity" pg "$BASE_SHA" "$HEAD_PG_CI"

# the database tests also run as the app role in pg-suite, so a source change outside src/db must reach it too
git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_PG_APPROVALS="$(change src/web/routes/approvals.ts)"
cell true "pg: a src/web route change (outside src/db) runs the PG parity" pg "$BASE_SHA" "$HEAD_PG_APPROVALS"

git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_PG_VCFG="$(change vitest.config.ts)"
cell true "pg: a change to the default vitest config runs the PG parity" pg "$BASE_SHA" "$HEAD_PG_VCFG"

# the watchdog hook is read as text by a database test: a change to it must reach pg-suite
git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_PG_WATCHDOG="$(change scripts/hooks/context-watchdog.py)"
cell true "pg: a change to the context-watchdog hook (read by a database test) runs the PG parity" pg "$BASE_SHA" "$HEAD_PG_WATCHDOG"

# the other inputs that database tests read from outside src/
for input in scripts/hooks/gate_audit_lib.py scripts/__tests__/gate-audit-lib.test.py docs/user-guide/en/11-settings.md \
  docs/user-guide/hu/11-beallitasok.md web/lang/en.js web/lang/hu.js; do
  git -C "$REPO" reset -q --hard "$BASE_SHA"
  HEAD_PG_INPUT="$(change "$input")"
  cell true "pg: a change to $input (read by a database test) runs the PG parity" pg "$BASE_SHA" "$HEAD_PG_INPUT"
done

cell false "pg: docs only is skipped" pg "$BASE_SHA" "$HEAD_DOCS"

cell true "pg: the ci-full label runs it on a docs-only change" pg "$BASE_SHA" "$HEAD_DOCS" CI_FULL_LABEL=1

# The script itself and its test: a change to either answers true for both groups (the decider never judges its own change).
git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_SELF="$(change scripts/ci-changed-paths.sh)"
cell true "pg: a change to the script itself runs the PG parity" pg "$BASE_SHA" "$HEAD_SELF"
git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_SELF="$(change scripts/ci-changed-paths.sh)"
cell true "scripts: a change to the script itself runs the scripts group" scripts "$BASE_SHA" "$HEAD_SELF"
git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_SELF_T="$(change scripts/__tests__/ci-changed-paths.test.sh)"
cell true "pg: a change to the script's test runs the PG parity" pg "$BASE_SHA" "$HEAD_SELF_T"

# Derivation: every repo path that a Python or shell test reads as text must run the scripts group.
DERIVED="$(cd "$INSTALL_DIR" && python3 - <<'PY'
import glob
import os
import re

root = os.getcwd()
files = glob.glob(os.path.join(root, "scripts", "__tests__", "*.test.py")) + glob.glob(os.path.join(root, "scripts", "__tests__", "*.test.sh"))
tok = re.compile(r"[\"']((?:src|docs|tools|scripts|web|\.github|migrations-pg|migrations)/[A-Za-z0-9_./-]+|CHANGELOG\.md|README\.md|package(?:-lock)?\.json|vitest[A-Za-z0-9_.-]*\.(?:ts|mjs)|docs/[A-Za-z0-9_./-]+)[\"']")
found = set()
for f in files:
    text = open(f, encoding="utf-8", errors="replace").read()
    for m in tok.finditer(text):
        p = m.group(1)
        if any(ch in p for ch in "*{}$"):
            continue
        if os.path.exists(os.path.join(root, p)) and not os.path.isdir(os.path.join(root, p)):
            found.add(p)
print("\n".join(sorted(found)))
PY
)"
COUNT=0
while IFS= read -r p; do
  [ -n "$p" ] || continue
  COUNT=$((COUNT + 1))
  git -C "$REPO" reset -q --hard "$BASE_SHA"
  H="$(change "$p")"
  cell true "derivation: a change to $p runs the scripts group" scripts "$BASE_SHA" "$H"
done <<EOF
$DERIVED
EOF
echo "  derivation covered $COUNT paths"

# --- the python group ---

# one_file <expected> <group> <path>: a change to that single path on top of base
one_file() {
  local expected="$1" group="$2" path="$3" head
  git -C "$REPO" reset -q --hard "$BASE_SHA"
  head="$(change "$path")"
  cell "$expected" "$group: $path -> $expected" "$group" "$BASE_SHA" "$head"
}

# Gates, hooks, settings and everything not classified: the Python tests run.
for p in scripts/hooks/example-gate.py scripts/email-send-gate.mjs tools/qa/t1.mjs .github/workflows/ci.yml \
  package.json .claude/settings.json templates/settings.json.template seed-skills/example/SKILL.md \
  seed-scheduled-tasks/example/task-config.json update.sh install.sh \
  src/__tests__/fixtures/example.json src/web/agent-scaffold-hooks.ts src/web/worker-hooks.ts \
  src/web/agent-scaffold.ts src/web/hook-registration-guard.ts src/security/secret-gate.ts src/prompt-safety.ts \
  src/web/example-settings.ts src/web/example-gate.ts src/web/useExampleHook.ts src/security/example.ts new-top-level/example.txt .env.example; do
  one_file true python "$p"
done

# The trees no Python test reads (the whole-tree checks over them run in ci-tree-guards.sh).
for p in src/__tests__/example.test.ts src/__tests__/example-gate.test.ts src/web/routes/approvals.ts src/db/tasks.ts \
  web/app.js web/lang/en.js docs/notes.md CHANGELOG.md README.md src/migrations-pg/0001_example.sql src/db-migrations-pg.ts; do
  one_file false python "$p"
done

# A change to the harness settings or to what is installed from the repo also runs the shell tests and the slow gate cells.
for p in .claude/settings.json templates/settings.json.template seed-skills/example/SKILL.md \
  seed-scheduled-tasks/example/task-config.json update.sh; do
  one_file true scripts "$p"
done

# The PostgreSQL migrations and their loader: no shell or Python test reads them, so the scripts group does not run for
# them. The pg group does (every src/ file runs the PostgreSQL parity).
for p in src/migrations-pg/0001_example.sql src/db-migrations-pg.ts; do
  one_file false scripts "$p"
  one_file true pg "$p"
done

# One gate file among many skipped ones is enough for the full run.
git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_MIXED="$(change CHANGELOG.md docs/notes.md web/app.js src/db/tasks.ts scripts/hooks/example-gate.py)"
cell true "python: one gate file among skipped ones runs them" python "$BASE_SHA" "$HEAD_MIXED"

# A gate file moved into a skipped tree is still listed under its old name.
git -C "$REPO" reset -q --hard "$BASE_SHA"
RENAME_BASE="$(change scripts/hooks/moved-gate.py)"
mkdir -p "$REPO/docs"
git -C "$REPO" mv scripts/hooks/moved-gate.py docs/moved-gate.py
git -C "$REPO" -c user.email=t@example.invalid -c user.name=t commit -qm "move"
RENAME_HEAD="$(git -C "$REPO" rev-parse HEAD)"
cell true "python: a gate file moved to docs/ runs them" python "$RENAME_BASE" "$RENAME_HEAD"
cell true "scripts: a gate file moved to docs/ runs them" scripts "$RENAME_BASE" "$RENAME_HEAD"

# A name git quotes cannot be classified.
git -C "$REPO" reset -q --hard "$BASE_SHA"
HEAD_QUOTED="$(change 'docs/a"b.md')"
cell true "python: a quoted file name runs them" python "$BASE_SHA" "$HEAD_QUOTED"
cell true "scripts: a quoted file name runs them" scripts "$BASE_SHA" "$HEAD_QUOTED"
cell true "pg: a quoted file name runs the PG parity" pg "$BASE_SHA" "$HEAD_QUOTED"

cell true "python: push to develop always runs" python "$BASE_SHA" "$HEAD_DOCS" GITHUB_EVENT_NAME=push GITHUB_REF_NAME=develop
cell true "python: no base runs them" python "" "$HEAD_DOCS"
cell true "an unknown group answers true (an older base copy of the script)" nosuchgroup "$BASE_SHA" "$HEAD_DOCS"

# The guard list: every entry is a test file.
GUARDS="$(bash "${CI_TREE_GUARDS_BIN:-$INSTALL_DIR/scripts/ci-tree-guards.sh}" --list)"
MISSING=""
for name in $GUARDS; do
  [ -f "$INSTALL_DIR/scripts/__tests__/$name.test.py" ] || MISSING="$MISSING $name"
done
if [ -n "$GUARDS" ] && [ -z "$MISSING" ]; then pass "guard list: every entry exists"; else fail "guard list: every entry exists" "no missing file" "$MISSING"; fi

# Derivation for the python group: a Python test outside the guard list may name a path of the source, web or docs
# trees only when a change to it runs the full Python tests, or when the pair is listed below as synthetic (the test
# builds that file in a temporary tree, or the path is only text in a command it judges).
PY_DERIVED="$(cd "$INSTALL_DIR" && GUARDS="$GUARDS" python3 - <<'PY'
import glob
import os
import re

SYNTHETIC = {
    ("auth-admin-gate", "src/agent-tokens.ts"),
    ("auth-admin-gate", "src/dashboard-user"),
    ("vitest-guard", "src/__tests__"),
    ("generate-changelog", "CHANGELOG.md"),
    ("generate-error-schema", "docs/openapi.yaml"),
    ("generate-error-schema", "src/api-error-catalog.ts"),
    ("seed-coverage", "README.md"),
    ("skill-lint", "README.md"),
    ("window-driver-pg", "src/migrations-pg"),  # opt-in on macOS: it skips itself in CI, whatever changed
}
# tests that name a bare "src" / "web" / "docs" directory of a temporary tree, never of the repo
SYNTHETIC_TREES = {
    "browser-content-notice", "gate-audit-lib", "generate-error-schema", "hook-audit-trace",
    "secret-read-gate", "secret-read-gate-heads", "secret-read-gate-tokens", "vitest-guard",
}

root = os.getcwd()
guards = set(os.environ["GUARDS"].split())
literal = re.compile(r"[\"']((?:src|web|docs)/[A-Za-z0-9_./-]+|CHANGELOG\.md|README\.md)[\"']")
joined = re.compile(r"[\"'](src|web|docs)[\"']((?:\s*,\s*[\"'][A-Za-z0-9_.-]+[\"'])*)")
for f in sorted(glob.glob(os.path.join(root, "scripts", "__tests__", "*.test.py"))):
    name = os.path.basename(f)[: -len(".test.py")]
    if name in guards:
        continue
    text = open(f, encoding="utf-8", errors="replace").read()
    paths = {m.group(1) for m in literal.finditer(text)}
    for m in joined.finditer(text):
        tail = re.findall(r"[\"']([A-Za-z0-9_.-]+)[\"']", m.group(2))
        if ".." in tail and name in SYNTHETIC_TREES:
            continue
        if tail:
            paths.add("/".join([m.group(1)] + tail))
        elif name not in SYNTHETIC_TREES:
            print("BARE %s %s" % (name, m.group(1)))
    for p in sorted({q.rstrip("/") for q in paths}):
        if (name, p) in SYNTHETIC or (".." in p.split("/") and name in SYNTHETIC_TREES):
            continue
        full = os.path.join(root, p)
        if os.path.isdir(full):
            print("PATH %s %s/probe" % (name, p))
        elif os.path.isfile(full):
            print("PATH %s %s" % (name, p))
PY
)" || PY_DERIVED="BARE derivation failed"
PY_COUNT=0
while read -r kind name p; do
  [ -n "$kind" ] || continue
  if [ "$kind" = "BARE" ]; then
    fail "python derivation: $name names the $p tree" "listed in ci-tree-guards.sh or SYNTHETIC_TREES" "neither"
    continue
  fi
  PY_COUNT=$((PY_COUNT + 1))
  git -C "$REPO" reset -q --hard "$BASE_SHA"
  H="$(change "$p")"
  cell true "python derivation: $name reads $p" python "$BASE_SHA" "$H"
done <<EOF
$PY_DERIVED
EOF
if [ "$PY_COUNT" -gt 0 ]; then pass "python derivation covered $PY_COUNT paths"; else fail "python derivation covered paths" ">0" "$PY_COUNT"; fi

# The workflow: the Python tests are skipped only on an explicit false, and the guards run exactly then.
CI="$INSTALL_DIR/.github/workflows/ci.yml"
wired() {
  if grep -qF -- "$2" "$CI"; then pass "ci.yml: $1"; else fail "ci.yml: $1" "$2" "missing"; fi
}
wired "asks the python group" '"$HEAD_SHA" python)'
wired "Python tests run unless the answer is false" "if: steps.paths.outputs.python != 'false'"
wired "guards run when the answer is false" "if: steps.paths.outputs.python == 'false'"
wired "the guards step runs the script" "run: bash scripts/ci-tree-guards.sh"

echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
