#!/usr/bin/env python3
"""Tests of scripts/cutover/gate-map-check.py, on a throw-away git repository."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "cutover", "gate-map-check.py")
GATE = "scripts/hooks/gate-a.py"

BASE = """import os
STORE = os.environ.get("MARVEEN_STORE_DIR")
AGENT = os.environ.get("MAIN_AGENT_ID", "marveen")
# the Marveen gate
ROLE = "marveen_owner"
ALLOW = False
"""
RENAMED = """import os
STORE = os.environ.get("FLEET_STORE_DIR")
AGENT = os.environ.get("MAIN_AGENT_ID", "fleetward")
# the Fleetward gate
ROLE = "fleet_owner"
ALLOW = False
"""


class Repo:
    def __init__(self, root):
        self.root = root
        self.git("init", "-q")

    def git(self, *args):
        env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull)
        done = subprocess.run(
            ["git", "-C", self.root, "-c", "user.name=a", "-c", "user.email=a@example.invalid", *args],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        return done.stdout.decode().strip()

    def commit(self, files):
        for rel, text in files.items():
            path = os.path.join(self.root, rel)
            if text is None:
                os.remove(path)
                continue
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", "c")
        return self.git("rev-parse", "HEAD")


class MapCheckTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        os.mkdir(os.path.join(self.tmp.name, "repo"))
        self.repo = Repo(os.path.join(self.tmp.name, "repo"))
        self.base = self.repo.commit({GATE: BASE, "src/app.ts": "const a = 'MARVEEN_X'\n"})
        self.declarations = os.path.join(self.tmp.name, "declarations.json")
        self.declare([])

    def declare(self, entries):
        with open(self.declarations, "w", encoding="utf-8") as f:
            json.dump(entries, f)

    def run_check(self, base=None):
        done = subprocess.run(
            [sys.executable, SCRIPT, "--repo", self.repo.root, "--base", base or self.base,
             "--declarations", self.declarations],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        return done.returncode, done.stdout.decode()

    def undeclared(self, out):
        return [line.split()[-1] for line in out.splitlines() if "FAIL undeclared" in line]

    def test_a_plain_rename_passes(self):
        self.repo.commit({GATE: RENAMED})
        code, out = self.run_check()
        self.assertEqual(code, 0, out)

    def test_a_changed_decision_is_not_a_rename(self):
        self.repo.commit({GATE: RENAMED.replace("ALLOW = False", "ALLOW = True")})
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertEqual(len(self.undeclared(out)), 1, out)
        self.assertIn("+ ALLOW = True", out)

    def test_a_declared_difference_passes_and_shows_its_reason(self):
        self.repo.commit({GATE: RENAMED.replace("ALLOW = False", "ALLOW = True")})
        ident = self.undeclared(self.run_check()[1])[0]
        self.declare([{"file": GATE, "hunk": ident, "reason": "agreed change"}])
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("agreed change", out)

    def test_a_declaration_does_not_cover_another_text(self):
        self.repo.commit({GATE: RENAMED.replace("ALLOW = False", "ALLOW = True")})
        ident = self.undeclared(self.run_check()[1])[0]
        self.declare([{"file": GATE, "hunk": ident, "reason": "agreed change"}])
        self.repo.commit({GATE: RENAMED.replace("ALLOW = False", "ALLOW = 1")})
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("matches nothing", out)

    def test_a_declaration_without_a_reason_is_refused(self):
        self.declare([{"file": GATE, "hunk": "0" * 16, "reason": " "}])
        self.assertEqual(self.run_check()[0], 2)

    def test_a_lower_case_path_is_not_covered_by_the_map(self):
        base = self.repo.commit({GATE: BASE + 'WORKER = "~/.marveen-worker"\n'})
        self.repo.commit({GATE: RENAMED + 'WORKER = "~/.fleetward-worker"\n'})
        code, out = self.run_check(base)
        self.assertEqual(code, 1, out)
        self.assertEqual(len(self.undeclared(out)), 1, out)

    def test_an_old_name_left_at_head_fails_even_in_an_unchanged_line(self):
        base = self.repo.commit({GATE: BASE + "# see ~/marveen\n"})
        self.repo.commit({GATE: RENAMED + "# see ~/marveen\n"})
        code, out = self.run_check(base)
        self.assertEqual(code, 1, out)
        self.assertIn("old name left", out)

    def test_an_added_gate_file_fails(self):
        self.repo.commit({GATE: RENAMED, "scripts/lib/new.mjs": "export const a = 1\n"})
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("scripts/lib/new.mjs: gate file added", out)

    def test_a_removed_gate_file_fails(self):
        self.repo.commit({GATE: None})
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("gate file removed", out)

    def test_a_mode_change_fails(self):
        self.repo.commit({GATE: RENAMED})
        os.chmod(os.path.join(self.repo.root, GATE), 0o755)
        self.repo.commit({})
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("mode changed", out)

    def test_a_file_outside_the_gate_paths_is_not_checked(self):
        self.repo.commit({GATE: RENAMED, "src/app.ts": "const a = 'changed'\n"})
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertNotIn("src/app.ts", out)

    def test_an_unknown_ref_is_an_error_not_a_pass(self):
        self.assertEqual(self.run_check("no-such-ref")[0], 2)


if __name__ == "__main__":
    unittest.main()
