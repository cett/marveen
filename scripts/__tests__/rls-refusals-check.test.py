"""Cells for scripts/rls-refusals-check.py: the growth rule, the baseline, the failure exits and the one-line output.

The API answer comes from a file through RLS_CHECK_API_CMD (cat <file>), so no server and no token is involved.
Fixtures are neutral: route keys use placeholder names.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "rls-refusals-check.py")


class RlsRefusalsCheck(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="rls-check-")
        self.store = os.path.join(self.tmp, "store")
        self.answer = os.path.join(self.tmp, "answer.json")

    def answer_with(self, body):
        with open(self.answer, "w", encoding="utf-8") as fh:
            fh.write(body if isinstance(body, str) else json.dumps(body))

    def run_check(self, cmd=None):
        env = dict(os.environ, FLEET_STORE_DIR=self.store)
        env["MARVEEN_STORE_DIR"] = self.store  # GATE-TWIN
        env["RLS_CHECK_API_CMD"] = cmd if cmd is not None else f"cat {self.answer}"
        proc = subprocess.run([sys.executable, SCRIPT], env=env, capture_output=True, text=True, timeout=60)
        return proc.returncode, proc.stdout.strip()

    def state(self):
        with open(os.path.join(self.store, "rls-refusals-check.json"), encoding="utf-8") as fh:
            return json.load(fh)["total"]

    def test_first_run_with_zero_is_ok_and_sets_the_baseline(self):
        self.answer_with({"rlsRefusals": {}})
        code, line = self.run_check()
        self.assertEqual(code, 0)
        self.assertIn("total 0, previous 0, ok", line)
        self.assertEqual(self.state(), 0)

    def test_growth_since_the_last_run_is_exit_1(self):
        self.answer_with({"rlsRefusals": {}})
        self.run_check()
        self.answer_with({"rlsRefusals": {"POST /api/a/b": 1, "PUT /api/c/d": 1}})
        code, line = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("total 2, previous 0, GREW", line)
        self.assertEqual(self.state(), 2)

    def test_the_same_total_again_is_ok(self):
        self.answer_with({"rlsRefusals": {"POST /api/a/b": 2}})
        self.run_check()
        code, line = self.run_check()
        self.assertEqual(code, 0)
        self.assertIn("previous 2, ok", line)

    def test_a_lower_total_after_a_restart_becomes_the_baseline_and_is_ok(self):
        self.answer_with({"rlsRefusals": {"POST /api/a/b": 5}})
        self.run_check()
        self.answer_with({"rlsRefusals": {"POST /api/a/b": 1}})
        code, _ = self.run_check()
        self.assertEqual(code, 0)
        self.assertEqual(self.state(), 1)

    def test_the_line_names_no_route_and_no_id(self):
        self.answer_with({"rlsRefusals": {"PATCH /api/neutral/route-x": 3}})
        code, line = self.run_check()
        self.assertEqual(code, 1)
        self.assertNotIn("neutral", line)
        self.assertNotIn("route-x", line)

    def test_an_api_failure_is_exit_2_and_the_state_stays(self):
        self.answer_with({"rlsRefusals": {"POST /api/a/b": 1}})
        self.run_check()
        code, line = self.run_check(cmd="false")
        self.assertEqual(code, 2)
        self.assertIn("cannot read the counter (no-answer)", line)
        self.assertEqual(self.state(), 1)

    def test_the_wrapper_exit_3_is_named_no_token(self):
        code, line = self.run_check(cmd=f"{sys.executable} -c 'import sys; sys.exit(3)'")
        self.assertEqual(code, 2)
        self.assertIn("(no-token)", line)
        self.assertFalse(os.path.exists(os.path.join(self.store, "rls-refusals-check.json")))

    def test_the_wrapper_exit_22_is_named_http_refused(self):
        code, line = self.run_check(cmd=f"{sys.executable} -c 'import sys; sys.exit(22)'")
        self.assertEqual(code, 2)
        self.assertIn("(http-refused)", line)

    def test_an_answer_that_is_not_json_is_named_not_json(self):
        self.answer_with("not json at all")
        code, line = self.run_check()
        self.assertEqual(code, 2)
        self.assertIn("(not-json)", line)

    def test_an_answer_without_the_counter_is_exit_2_and_nothing_is_written(self):
        self.answer_with({"other": 1})
        code, line = self.run_check()
        self.assertEqual(code, 2)
        self.assertIn("(no-counter)", line)
        self.assertFalse(os.path.exists(os.path.join(self.store, "rls-refusals-check.json")))

    def test_a_counter_value_that_is_not_a_count_is_exit_2(self):
        self.answer_with({"rlsRefusals": {"POST /api/a/b": "many"}})
        code, line = self.run_check()
        self.assertEqual(code, 2)
        self.assertIn("(bad-counter)", line)

    def test_the_default_call_is_the_admin_kind_of_the_wrapper_next_to_the_script(self):
        import importlib.util

        spec = importlib.util.spec_from_file_location("rls_refusals_check", SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        argv = module.api_argv()
        self.assertEqual(argv[-4:], ["--token", "admin", "GET", "/api/admin/db-context"])
        self.assertEqual(argv[1], os.path.abspath(os.path.join(HERE, "..", "agent-api.sh")))
        self.assertNotIn("main", argv)


if __name__ == "__main__":
    unittest.main()
