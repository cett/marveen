#!/usr/bin/env python3
"""Unit tests for scripts/seed-coverage-check.py: every seed is registered, or exempt with a reason.

The pure rule (evaluate, registered_names, render) is tested directly. main() runs against temporary seed and manifest
folders with the schedule list injected, so no API is called. fetch_schedules is tested with subprocess mocked.
The committed manifest is checked against the real seed folder (every exemption names a seed).

Privacy: neutral fixture names only (seed-a, seed-b).
"""
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr
from unittest.mock import patch

_SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_SCRIPT = os.path.join(_SCRIPTS, "seed-coverage-check.py")
_spec = importlib.util.spec_from_file_location("seed_coverage_check", _SCRIPT)
mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
sys.modules[_spec.name] = mod  # dataclasses look the module up by name while it loads
_spec.loader.exec_module(mod)  # type: ignore[union-attr]


def _live(name, status="live"):
    return {"name": name, "status": status, "schedule": "0 * * * *"}


class PureRule(unittest.TestCase):
    def test_clean_when_every_seed_is_registered(self):
        f = mod.evaluate(["seed-a", "seed-b"], ["seed-a", "seed-b", "other"], {})
        self.assertFalse(f.any())
        self.assertEqual(mod.render(f), [])

    def test_an_unregistered_seed_without_exemption_is_named(self):
        f = mod.evaluate(["seed-a", "seed-b"], ["seed-a"], {})
        self.assertEqual(f.unregistered, ["seed-b"])
        self.assertEqual(mod.render(f), ["seed coverage: 1 seed(s) not registered and not exempt: seed-b"])

    def test_an_exemption_covers_an_unregistered_seed(self):
        # the mutant that drops the exemption check would name seed-b here
        f = mod.evaluate(["seed-a", "seed-b"], ["seed-a"], {"seed-b": "reason"})
        self.assertFalse(f.any())

    def test_an_exemption_with_no_seed_folder_is_stale(self):
        f = mod.evaluate(["seed-a"], ["seed-a"], {"gone": "reason"})
        self.assertEqual(f.stale, ["gone"])
        self.assertTrue(any("stale" in line for line in mod.render(f)))

    def test_an_exemption_whose_schedule_is_registered_is_redundant(self):
        f = mod.evaluate(["seed-a"], ["seed-a"], {"seed-a": "reason"})
        self.assertEqual(f.redundant, ["seed-a"])
        self.assertTrue(any("redundant" in line for line in mod.render(f)))

    def test_a_draft_counts_as_registered(self):
        # the mutant that counts only live schedules would name seed-a here
        names = mod.registered_names([_live("seed-a", status="draft")])
        self.assertEqual(names, {"seed-a"})
        self.assertFalse(mod.evaluate(["seed-a"], names, {}).any())

    def test_registered_names_skips_items_without_a_name(self):
        names = mod.registered_names([{"status": "live"}, {"name": ""}, "seed-a", None, _live("seed-b")])
        self.assertEqual(names, {"seed-b"})


class CompactAlert(unittest.TestCase):
    """The stderr line: one line, within the alert's first 200 chars, the seed names first."""

    def test_the_seed_names_are_in_the_first_200_chars_even_with_many_findings(self):
        many = [f"seed-{i:03d}" for i in range(60)]
        line = mod.compact(mod.Findings(unregistered=many, stale=["gone"], redundant=["seed-x"]))
        self.assertLessEqual(len(line), mod.ALERT_MAX_CHARS)
        self.assertIn("seed-000", line[:200])
        self.assertTrue(line.endswith("..."))

    def test_a_short_list_keeps_every_kind_of_finding(self):
        line = mod.compact(mod.Findings(unregistered=["seed-b"], stale=["gone"], redundant=["seed-a"]))
        self.assertEqual(
            line,
            "seed coverage: not registered and not exempt: seed-b; stale exemption: gone; redundant exemption: seed-a",
        )

    def test_folder_names_with_newlines_do_not_break_the_line(self):
        line = mod.compact(mod.Findings(unregistered=["seed\nb"]))
        self.assertNotIn("\n", line)
        self.assertIn("seed b", line)


class MainWithFixtures(unittest.TestCase):
    """main() against a temporary seed folder and manifest; the schedule list is injected."""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="seed-coverage-")
        self.seeds = os.path.join(self.root, "seed-scheduled-tasks")
        os.makedirs(os.path.join(self.seeds, "seed-a"))
        os.makedirs(os.path.join(self.seeds, "seed-b"))
        open(os.path.join(self.seeds, "README.md"), "w").close()  # a file is not a seed
        self.manifest = os.path.join(self.root, "exemptions.json")
        self.write_manifest({})
        self.patches = [
            patch.object(mod, "SEED_DIR", self.seeds),
            patch.object(mod, "MANIFEST", self.manifest),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        shutil.rmtree(self.root, ignore_errors=True)

    def write_manifest(self, exemptions):
        with open(self.manifest, "w", encoding="utf-8") as fh:
            json.dump({"exemptions": exemptions}, fh)

    def run_main(self, schedules):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = mod.main(["--agent", "agent-a"], fetch=lambda api, auth: schedules)
        return code, out.getvalue(), err.getvalue()

    def test_all_registered_exits_zero_and_says_so(self):
        code, out, _ = self.run_main([_live("seed-a"), _live("seed-b")])
        self.assertEqual(code, mod.EXIT_OK)
        self.assertIn("ok (2 seeds: 2 registered, 0 exempt)", out)

    def test_an_unregistered_seed_exits_42_and_names_it_on_stderr(self):
        code, _, err = self.run_main([_live("seed-a")])
        self.assertEqual(code, mod.EXIT_FINDING)
        self.assertIn("seed-b", err)
        self.assertEqual(err.splitlines()[0], "seed coverage: not registered and not exempt: seed-b")

    def test_the_alert_line_is_on_stderr_and_stdout_is_not_its_carrier(self):
        # the mutant that prints the alert to stdout only leaves stderr empty
        code, out, err = self.run_main([_live("seed-a")])
        self.assertEqual(code, mod.EXIT_FINDING)
        self.assertEqual(len(err.splitlines()), 1)
        self.assertLessEqual(len(err.splitlines()[0]), mod.ALERT_MAX_CHARS)
        self.assertIn("seed-b", out)  # stdout keeps the full list for a manual run

    def test_the_default_auth_is_token_main_when_no_agent_is_given(self):
        # the mutant "else []" (no auth flag by default) is caught here, not by the --agent tests
        seen = []

        def capture(api, auth):
            seen.append(list(auth))
            return [_live("seed-a"), _live("seed-b")]

        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = mod.main([], fetch=capture)
        self.assertEqual(code, mod.EXIT_OK)
        self.assertEqual(seen, [["--token", "main"]])

    def test_an_exemption_makes_the_unregistered_seed_pass(self):
        self.write_manifest({"seed-b": "reason for seed-b"})
        code, out, _ = self.run_main([_live("seed-a")])
        self.assertEqual(code, mod.EXIT_OK)
        self.assertIn("1 registered, 1 exempt", out)

    def test_a_stale_exemption_exits_42_and_names_it_on_stderr(self):
        self.write_manifest({"seed-b": "reason", "gone": "reason"})
        code, _, err = self.run_main([_live("seed-a"), _live("seed-b")])
        self.assertEqual(code, mod.EXIT_FINDING)
        self.assertIn("stale exemption: gone", err.splitlines()[0])

    def test_a_redundant_exemption_exits_42_and_names_it_on_stderr(self):
        self.write_manifest({"seed-b": "reason"})
        code, _, err = self.run_main([_live("seed-a"), _live("seed-b")])
        self.assertEqual(code, mod.EXIT_FINDING)
        self.assertIn("redundant exemption: seed-b", err.splitlines()[0])

    def test_a_draft_schedule_satisfies_its_seed(self):
        code, _, _ = self.run_main([_live("seed-a"), _live("seed-b", status="draft")])
        self.assertEqual(code, mod.EXIT_OK)

    def test_a_schedule_list_that_cannot_be_read_exits_2(self):
        def broken(api, auth):
            raise mod.ScheduleListError("the API wrapper exited with 3")

        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = mod.main(["--agent", "agent-a"], fetch=broken)
        self.assertEqual(code, mod.EXIT_ERROR)
        self.assertIn("cannot read the schedule list", err.getvalue())

    def test_a_manifest_with_an_empty_reason_exits_2(self):
        self.write_manifest({"seed-b": "   "})
        code, _, err = self.run_main([_live("seed-a")])
        self.assertEqual(code, mod.EXIT_ERROR)
        self.assertIn("cannot read the seed folder or the manifest", err)

    def test_a_manifest_that_is_not_json_exits_2(self):
        with open(self.manifest, "w", encoding="utf-8") as fh:
            fh.write("{not json")
        code, _, _ = self.run_main([_live("seed-a"), _live("seed-b")])
        self.assertEqual(code, mod.EXIT_ERROR)


class FetchSchedules(unittest.TestCase):
    """The wrapper call: a JSON list or a ScheduleListError, the default auth is --token main, no token in the arguments."""

    def _run(self, returncode=0, stdout="[]", stderr=""):
        done = subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)
        return patch.object(mod.subprocess, "run", return_value=done)

    def test_a_json_list_is_returned(self):
        with self._run(stdout=json.dumps([_live("seed-a")])):
            self.assertEqual(mod.fetch_schedules("api.sh", ["--agent", "agent-a"]), [_live("seed-a")])

    def test_the_arguments_carry_the_auth_flag_and_the_route_only(self):
        with self._run() as run:
            mod.fetch_schedules("api.sh", ["--token", "main"])
        args = run.call_args[0][0]
        self.assertEqual(args, ["bash", "api.sh", "--token", "main", "GET", "/api/schedules"])

    def test_a_failed_wrapper_is_an_error_with_its_first_line(self):
        with self._run(returncode=3, stderr="agent-api: refused (E1): first line\nsecond\n"):
            with self.assertRaises(mod.ScheduleListError) as cm:
                mod.fetch_schedules("api.sh", ["--token", "main"])
        self.assertIn("exited with 3", str(cm.exception))
        self.assertIn("first line", str(cm.exception))
        self.assertNotIn("second", str(cm.exception))

    def test_an_answer_that_is_not_json_is_an_error(self):
        with self._run(stdout="<html>"):
            with self.assertRaises(mod.ScheduleListError):
                mod.fetch_schedules("api.sh", ["--token", "main"])

    def test_an_answer_that_is_not_a_list_is_an_error(self):
        with self._run(stdout=json.dumps({"schedules": []})):
            with self.assertRaises(mod.ScheduleListError):
                mod.fetch_schedules("api.sh", ["--token", "main"])

    def test_a_missing_wrapper_is_an_error(self):
        with patch.object(mod.subprocess, "run", side_effect=OSError("no bash")):
            with self.assertRaises(mod.ScheduleListError):
                mod.fetch_schedules("api.sh", ["--token", "main"])


class CommittedManifest(unittest.TestCase):
    def test_every_exemption_names_a_real_seed_folder_and_has_a_reason(self):
        exemptions = mod.load_exemptions(mod.MANIFEST)
        seeds = set(mod.seed_names(mod.SEED_DIR))
        self.assertTrue(exemptions)
        for name, reason in exemptions.items():
            self.assertIn(name, seeds, f"exemption {name} has no seed folder")
            self.assertTrue(reason.strip(), f"exemption {name} has no reason")

    def test_the_manifest_is_outside_the_seed_folder(self):
        self.assertFalse(mod.MANIFEST.startswith(mod.SEED_DIR + os.sep))


if __name__ == "__main__":
    unittest.main()
