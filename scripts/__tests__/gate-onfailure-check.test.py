#!/usr/bin/env python3
"""scripts/gate-onfailure-check.py: a PreToolUse gate entry without onFailure "block", or a claude older than 2.1.314, FAILs.

The check reads the tracked project settings, every sub-agent's settings and the user-level settings, and the
installed claude version. Nothing is written. The gate list is the one in src/web/agent-scaffold-hooks.ts
(GATE_HOOK_SCRIPTS); a test keeps the two equal so a gate added on one side cannot be missed on the other.
"""
import importlib.util
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
SCRIPT = os.path.join(ROOT, "scripts", "gate-onfailure-check.py")


def load():
    spec = importlib.util.spec_from_file_location("gate_onfailure_check", SCRIPT)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


MOD = load()


def gate_cmd(script):
    return "command -v python3 >/dev/null 2>&1 || { echo 'x: DENY' >&2; exit 2; }; python3 \"/p/scripts/hooks/%s\"" % script


def settings(*hooks, other=None):
    ptu = [{"matcher": "Bash", "hooks": [h]} for h in hooks]
    cfg = {"hooks": {"PreToolUse": ptu}}
    if other:
        cfg["hooks"].update(other)
    return cfg


def gate(script="destructive-gate.py", on_failure="block"):
    h = {"type": "command", "command": gate_cmd(script), "timeout": 10}
    if on_failure is not None:
        h["onFailure"] = on_failure
    return h


class CheckTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self.tmp.name, "root")
        self.home = os.path.join(self.tmp.name, "home")
        os.makedirs(os.path.join(self.root, ".claude"))
        os.makedirs(os.path.join(self.root, "agents"))
        os.makedirs(os.path.join(self.home, ".claude"))

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, path, cfg):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(cfg if isinstance(cfg, str) else json.dumps(cfg))

    def project(self, cfg):
        self.write(os.path.join(self.root, ".claude", "settings.json"), cfg)

    def agent(self, name, cfg):
        self.write(os.path.join(self.root, "agents", name, ".claude", "settings.json"), cfg)

    def user(self, cfg):
        self.write(os.path.join(self.home, ".claude", "settings.json"), cfg)

    def run_check(self, version=(2, 1, 316), reason=""):
        return MOD.check(self.root, self.home, version, reason)

    def by(self, results, subject):
        return [(r["level"], r["message"]) for r in results if r["subject"] == subject]

    def test_all_gates_with_the_field_is_ok(self):
        self.project(settings(gate("destructive-gate.py"), gate("auth-admin-gate.py")))
        self.agent("a1", settings(gate("tenant-skill-gate.py")))
        self.user(settings(gate("egress-gate.mjs")))
        res = self.run_check()
        for subject in ("claude", "project settings", "agent a1", "user settings"):
            self.assertEqual([lvl for lvl, _ in self.by(res, subject)], ["OK"], subject)
        self.assertFalse([r for r in res if r["level"] == "FAIL"])

    def test_a_gate_without_the_field_or_with_continue_fails_per_file(self):
        self.project(settings(gate("destructive-gate.py", None)))
        self.agent("a1", settings(gate("auth-admin-gate.py", "continue"), gate("tenant-skill-gate.py")))
        self.user(settings(gate("egress-gate.mjs", None)))
        res = self.run_check()
        self.assertEqual([lvl for lvl, _ in self.by(res, "project settings")], ["FAIL"])
        msg = self.by(res, "agent a1")[0]
        self.assertEqual(msg[0], "FAIL")
        self.assertIn("1 of 2 gate entries without onFailure", msg[1])
        self.assertIn("startup backfill", msg[1])          # a sub-agent is fixed by the dashboard restart
        usr = self.by(res, "user settings")[0]
        self.assertEqual(usr[0], "FAIL")
        self.assertIn("by hand", usr[1])                    # the scaffold never writes the user-level file

    def test_the_main_agents_own_settings_file_is_a_hand_edit_not_a_dashboard_restart(self):
        # agents/<main>/.claude/settings.json is the cwd file of the main agent's second session; the startup
        # backfill skips the main agent (refuseMainAgentHookWrite), so "restart the dashboard" would be untrue.
        self.agent("jarvis", settings(gate("destructive-gate.py", None)))
        self.agent("a1", settings(gate("destructive-gate.py", None)))
        res = MOD.check(self.root, self.home, (2, 1, 316), "", main_agent="jarvis")
        main = self.by(res, "agent jarvis")[0]
        self.assertEqual(main[0], "FAIL")
        self.assertIn("main agent: not written by the dashboard", main[1])
        self.assertIn("add onFailure:block by hand", main[1])
        self.assertNotIn("install-", main[1])                      # no installer writes a gate entry
        self.assertNotIn("restart the dashboard", main[1])
        other = self.by(res, "agent a1")[0]
        self.assertIn("restart the dashboard", other[1])           # a sub-agent is unchanged
        self.assertNotIn("main agent", other[1])

    def test_the_main_agent_id_comes_from_the_environment_then_dotenv_then_the_default(self):
        saved = os.environ.pop("MAIN_AGENT_ID", None)
        try:
            self.assertEqual(MOD.main_agent_id(self.root), "fleetward")
            self.write(os.path.join(self.root, ".env"), "A=1\nMAIN_AGENT_ID=\"jarvis\"\n")
            self.assertEqual(MOD.main_agent_id(self.root), "jarvis")
            os.environ["MAIN_AGENT_ID"] = "other"
            self.assertEqual(MOD.main_agent_id(self.root), "other")
            # check() without an explicit main_agent uses it
            os.environ["MAIN_AGENT_ID"] = "a1"
            self.agent("a1", settings(gate("destructive-gate.py", None)))
            self.assertIn("main agent:", self.by(self.run_check(), "agent a1")[0][1])
        finally:
            os.environ.pop("MAIN_AGENT_ID", None)
            if saved is not None:
                os.environ["MAIN_AGENT_ID"] = saved

    def test_a_non_gate_hook_is_ignored_and_a_file_without_gates_is_info(self):
        logger = {"type": "command", "command": 'python3 "/p/scripts/hooks/tool-log-capture.py"', "timeout": 5}
        self.project(settings(gate("destructive-gate.py"), logger, other={"PostToolUse": [{"hooks": [dict(gate("destructive-gate.py", None))]}]}))
        self.agent("a1", settings(logger))
        res = self.run_check()
        self.assertEqual([lvl for lvl, _ in self.by(res, "project settings")], ["OK"])     # PostToolUse is not looked at
        self.assertEqual([lvl for lvl, _ in self.by(res, "agent a1")], ["INFO"])

    def test_every_gate_script_is_recognised_by_basename_only(self):
        for script in MOD.GATE_SCRIPTS:
            with self.subTest(script=script):
                self.assertTrue(MOD.is_gate_command('x "/p/scripts/hooks/%s"' % script))
                self.assertFalse(MOD.is_gate_command('x "/p/scripts/hooks/my-%s.bak"' % script.split(".")[0]))
        self.assertFalse(MOD.is_gate_command('python3 "/p/scripts/hooks/tool-log-capture.py"'))

    def test_missing_project_settings_and_unreadable_files_fail_an_absent_agent_or_user_file_does_not(self):
        res = self.run_check()                                  # no project settings written at all
        self.assertEqual([lvl for lvl, _ in self.by(res, "project settings")], ["FAIL"])
        self.project(settings(gate()))
        self.agent("broken", "{ not json")
        res = self.run_check()
        self.assertEqual([lvl for lvl, _ in self.by(res, "agent broken")], ["FAIL"])
        self.assertEqual(self.by(res, "user settings"), [])    # no user-level file: nothing to check

    def test_the_claude_version_gate(self):
        self.project(settings(gate()))
        cases = [((2, 1, 313), "FAIL"), ((2, 1, 314), "OK"), ((2, 1, 295), "FAIL"), ((2, 1, 316), "OK"), ((2, 0, 999), "FAIL"), ((3, 0, 0), "OK"), (None, "WARN")]
        for version, level in cases:
            with self.subTest(version=version):
                res = self.run_check(version, "cannot run `claude --version`")
                self.assertEqual([lvl for lvl, _ in self.by(res, "claude")], [level])

    def test_parse_version(self):
        self.assertEqual(MOD.parse_version("2.1.310 (Claude Code)"), (2, 1, 310))
        self.assertIsNone(MOD.parse_version("claude: command not found"))
        self.assertIsNone(MOD.parse_version(""))

    def test_the_gate_list_equals_the_one_in_the_scaffold(self):
        with open(os.path.join(ROOT, "src", "web", "agent-scaffold-hooks.ts"), encoding="utf-8") as f:
            ts = f.read()
        block = re.search(r"export const GATE_HOOK_SCRIPTS: readonly string\[\] = \[(.*?)\]", ts, re.S).group(1)
        self.assertEqual(sorted(re.findall(r"'([^']+)'", block)), sorted(MOD.GATE_SCRIPTS))


def worker_settings(scripts=None, on_failure="block", other_post=True):
    """A worker settings object: one gate entry per script (default: every worker entry script)."""
    scripts = MOD.WORKER_ENTRY_SCRIPTS if scripts is None else scripts
    cfg = settings(*[gate(sc, on_failure) for sc in scripts])
    if other_post:
        cfg["hooks"]["PostToolUse"] = [{"matcher": "Write", "hooks": [{"type": "command", "command": "python3 /p/artifact-store-sync.py"}]}]
    return cfg


class WorkerTest(unittest.TestCase):
    """The worker homes: a worker without a gate entry runs ungated (bypass permissions, no hook) and FAILs."""

    # the temp-dir fixture and the file helpers of CheckTest, without re-running its tests
    setUp, tearDown, write, project, by = CheckTest.setUp, CheckTest.tearDown, CheckTest.write, CheckTest.project, CheckTest.by

    def worker(self, folder, cfg, config_dir=True):
        base = os.path.join(self.home, folder)
        os.makedirs(base, exist_ok=True)
        if config_dir:
            os.makedirs(os.path.join(base, ".claude-config"), exist_ok=True)
        if cfg is not None:
            self.write(os.path.join(base, ".claude-config", "settings.json"), cfg)

    def run_env(self, env=None, main="main-a"):
        return MOD.check(self.root, self.home, (2, 1, 316), "", main_agent=main, env=env if env is not None else {})

    def workers(self, res):
        return [r for r in res if r["subject"].startswith("worker ")]

    def test_the_entry_set_is_the_gate_list_without_the_in_process_gate(self):
        self.assertEqual(MOD.IN_PROCESS_GATE_SCRIPTS, ("outgoing-copy-gate.py",))
        self.assertEqual(sorted(MOD.WORKER_ENTRY_SCRIPTS + MOD.IN_PROCESS_GATE_SCRIPTS), sorted(MOD.GATE_SCRIPTS))
        self.assertEqual(len(MOD.WORKER_ENTRY_SCRIPTS), len(MOD.GATE_SCRIPTS) - 1)

    def test_the_in_process_list_equals_the_one_in_worker_hooks(self):
        with open(os.path.join(ROOT, "src", "web", "worker-hooks.ts"), encoding="utf-8") as f:
            ts = f.read()
        block = re.search(r"export const IN_PROCESS_GATE_SCRIPTS: readonly string\[\] = \[(.*?)\]", ts, re.S).group(1)
        self.assertEqual(re.findall(r"'([^']+)'", block), list(MOD.IN_PROCESS_GATE_SCRIPTS))

    def test_a_complete_worker_is_ok(self):
        self.project(settings(gate()))
        self.worker(".main-a-worker", worker_settings())
        res = self.run_env()
        self.assertEqual(self.by(res, "worker .main-a-worker"), [("OK", "%d gate entries, all with onFailure \"block\"" % len(MOD.WORKER_ENTRY_SCRIPTS))])
        self.assertFalse([r for r in res if r["level"] == "FAIL"])

    def test_a_worker_file_without_a_gate_entry_fails(self):
        self.project(settings(gate()))
        self.worker(".main-a-worker", {"enabledPlugins": {}, "hooks": {"PostToolUse": [{"hooks": [{"type": "command", "command": "python3 /p/artifact-store-sync.py"}]}]}})
        self.worker(".main-a-worker-fast", {"enabledPlugins": {}})
        res = self.run_env()
        for subject in ("worker .main-a-worker", "worker .main-a-worker-fast"):
            lvl, msg = self.by(res, subject)[0]
            self.assertEqual(lvl, "FAIL", subject)
            self.assertIn("no entry for", msg)
            self.assertIn("destructive-gate.py", msg)
            self.assertIn("respawn the worker", msg)

    def test_an_entry_without_onfailure_or_with_continue_fails_and_a_missing_script_fails(self):
        self.project(settings(gate()))
        self.worker(".main-a-worker", worker_settings(on_failure=None))
        self.worker(".main-a-worker-fast", worker_settings(on_failure="continue"))
        self.worker(".other-worker", worker_settings(scripts=MOD.WORKER_ENTRY_SCRIPTS[:-1]))
        res = self.run_env()
        for subject in ("worker .main-a-worker", "worker .main-a-worker-fast"):
            lvl, msg = self.by(res, subject)[0]
            self.assertEqual(lvl, "FAIL", subject)
            self.assertIn("%d entries without onFailure" % len(MOD.WORKER_ENTRY_SCRIPTS), msg)
        lvl, msg = self.by(res, "worker .other-worker")[0]
        self.assertEqual(lvl, "FAIL")
        self.assertIn("no entry for %s" % MOD.WORKER_ENTRY_SCRIPTS[-1], msg)
        self.assertNotIn("without onFailure", msg)

    def test_one_script_short_is_enough_to_fail_for_every_script(self):
        self.project(settings(gate()))
        for i, script in enumerate(MOD.WORKER_ENTRY_SCRIPTS):
            with self.subTest(script=script):
                self.worker(".main-a-worker", worker_settings(scripts=[s for s in MOD.WORKER_ENTRY_SCRIPTS if s != script]))
                lvl, msg = self.by(self.run_env(), "worker .main-a-worker")[0]
                self.assertEqual(lvl, "FAIL")
                self.assertIn("no entry for %s" % script, msg)

    def test_the_entry_must_be_a_pretooluse_one(self):
        self.project(settings(gate()))
        cfg = {"hooks": {"PostToolUse": [{"hooks": [dict(gate(sc)) for sc in MOD.WORKER_ENTRY_SCRIPTS]}]}}
        self.worker(".main-a-worker", cfg)
        self.assertEqual(self.by(self.run_env(), "worker .main-a-worker")[0][0], "FAIL")

    def test_a_config_dir_without_a_settings_file_fails_and_a_broken_file_fails(self):
        self.project(settings(gate()))
        self.worker(".main-a-worker", None)
        self.worker(".main-a-worker-fast", "{ not json")
        res = self.run_env()
        lvl, msg = self.by(res, "worker .main-a-worker")[0]
        self.assertEqual(lvl, "FAIL")
        self.assertIn("without any gate hook", msg)
        self.assertEqual(self.by(res, "worker .main-a-worker-fast")[0][0], "FAIL")

    def test_a_missing_worker_folder_is_no_line(self):
        self.project(settings(gate()))
        self.assertEqual(self.workers(self.run_env()), [])

    def test_a_worker_like_folder_without_a_config_dir_is_not_a_worker(self):
        self.project(settings(gate()))
        self.worker(".stray-worker-notes", None, config_dir=False)
        self.worker(".qa-example-worker", worker_settings())
        self.assertEqual([r["subject"] for r in self.workers(self.run_env())], ["worker .qa-example-worker"])

    def test_the_homes_come_from_the_main_id_the_environment_the_dotenv_and_the_folder_scan(self):
        self.project(settings(gate()))
        elsewhere = os.path.join(self.tmp.name, "elsewhere-slow")
        elsewhere_fast = os.path.join(self.tmp.name, "elsewhere-fast")
        for d in (elsewhere, elsewhere_fast):
            os.makedirs(os.path.join(d, ".claude-config"))
        self.worker(".main-a-worker", worker_settings())
        self.worker(".main-a-worker-fast", worker_settings())
        self.worker(".qa-example-worker", worker_settings())
        res = self.run_env({"FLEET_WORKER_DIR": elsewhere})
        self.assertEqual(sorted(r["subject"] for r in self.workers(res)),
                         sorted(["worker .main-a-worker", "worker .main-a-worker-fast", "worker .qa-example-worker", "worker elsewhere-slow"]))
        self.assertEqual(self.by(res, "worker elsewhere-slow")[0][0], "FAIL")          # no settings file there
        self.write(os.path.join(self.root, ".env"), "FLEET_WORKER_DIR_FAST=\"%s\"\n" % elsewhere_fast)
        res = self.run_env({})
        self.assertIn("worker elsewhere-fast", [r["subject"] for r in self.workers(res)])
        # another main id: its own folders, not the first one's
        res = self.run_env(main="main-b")
        self.assertNotIn("worker .main-b-worker", [r["subject"] for r in self.workers(res)])

    def test_the_old_worker_dir_variables_add_no_worker_home(self):
        # the pre-rename names are dead, from the environment and from .env; the FLEET_ names are read above
        self.project(settings(gate()))
        slow = os.path.join(self.tmp.name, "old-name-slow")
        fast = os.path.join(self.tmp.name, "old-name-fast")
        for d in (slow, fast):
            os.makedirs(os.path.join(d, ".claude-config"))
        res = self.run_env({"MARVEEN_WORKER_DIR": slow, "MARVEEN_WORKER_DIR_FAST": fast})
        self.assertEqual(self.workers(res), [])
        self.write(os.path.join(self.root, ".env"),
                   "MARVEEN_WORKER_DIR=\"%s\"\nMARVEEN_WORKER_DIR_FAST=\"%s\"\n" % (slow, fast))
        self.assertEqual(self.workers(self.run_env({})), [])

    def test_the_derived_homes_of_the_main_id_are_checked_even_without_a_config_dir(self):
        # workerHomeFor(main, slow|fast): a home that exists but has no .claude-config yet is a worker that was never
        # set up by ensureWorkerCwd; the folder scan would skip it (no config dir), the derived path must not
        self.project(settings(gate()))
        self.worker(".main-a-worker", None, config_dir=False)
        self.worker(".main-a-worker-fast", None, config_dir=False)
        self.worker(".main-b-worker", None, config_dir=False)
        res = self.run_env(main="main-a")
        self.assertEqual(sorted(r["subject"] for r in self.workers(res)), ["worker .main-a-worker", "worker .main-a-worker-fast"])
        self.assertEqual({r["level"] for r in self.workers(res)}, {"FAIL"})
        res = self.run_env(main="main-b")
        self.assertEqual([r["subject"] for r in self.workers(res)], ["worker .main-b-worker"])

    def test_each_worker_home_is_reported_once(self):
        self.project(settings(gate()))
        self.worker(".main-a-worker", worker_settings())
        res = self.run_env({"FLEET_WORKER_DIR": os.path.join(self.home, ".main-a-worker")})
        self.assertEqual([r["subject"] for r in self.workers(res)], ["worker .main-a-worker"])

    def test_the_folder_scan_needs_the_leading_dot(self):
        # <home>/.<name>-worker is the worker layout; a visible folder with the same tail and a config dir is somebody's other folder
        self.project(settings(gate()))
        self.worker("visible-example-worker", worker_settings())
        self.worker(".hidden-example-worker", worker_settings())
        self.assertEqual([r["subject"] for r in self.workers(self.run_env())], ["worker .hidden-example-worker"])

    def test_the_settings_key_list_equals_the_one_in_worker_hooks(self):
        with open(os.path.join(ROOT, "src", "web", "worker-hooks.ts"), encoding="utf-8") as f:
            ts = f.read()
        block = re.search(r"export const HOOK_DISABLING_SETTINGS_KEYS: readonly string\[\] = \[(.*?)\]", ts, re.S).group(1)
        self.assertEqual(re.findall(r"'([^']+)'", block), list(MOD.HOOK_DISABLING_SETTINGS_KEYS))
        self.assertEqual(list(MOD.HOOK_DISABLING_SETTINGS_KEYS), ["disableAllHooks", "allowManagedHooksOnly"])

    def test_a_worker_file_with_a_key_that_switches_hooks_off_fails_even_with_every_entry_in_place(self):
        self.project(settings(gate()))
        for key in MOD.HOOK_DISABLING_SETTINGS_KEYS:
            for value in (True, False):
                cfg = worker_settings()
                cfg[key] = value
                self.worker(".main-a-worker", cfg)
                res = self.by(self.run_env(), "worker .main-a-worker")
                self.assertEqual([lvl for lvl, _ in res], ["FAIL"], (key, value))
                self.assertIn(key, res[0][1])
                self.assertIn("switches the hooks off", res[0][1])

    def test_both_keys_are_named_and_a_nested_or_hooks_level_key_of_that_name_is_not_a_finding(self):
        self.project(settings(gate()))
        cfg = worker_settings()
        cfg["disableAllHooks"] = True
        cfg["allowManagedHooksOnly"] = True
        self.worker(".main-a-worker", cfg)
        msg = self.by(self.run_env(), "worker .main-a-worker")[0][1]
        self.assertIn("disableAllHooks, allowManagedHooksOnly", msg)
        ok = worker_settings()
        ok["foreign"] = {"disableAllHooks": True}
        ok["hooks"]["disableAllHooks"] = True
        self.worker(".main-a-worker", ok)
        self.assertEqual([lvl for lvl, _ in self.by(self.run_env(), "worker .main-a-worker")], ["OK"])

    def test_a_home_that_is_a_file_is_ignored(self):
        self.project(settings(gate()))
        with open(os.path.join(self.home, ".main-a-worker"), "w") as f:
            f.write("x")
        self.assertEqual(self.workers(self.run_env()), [])


class CliTest(unittest.TestCase):
    def run_cli(self, version_text, cfg):
        with tempfile.TemporaryDirectory() as tmp:
            root, home, bindir = (os.path.join(tmp, d) for d in ("root", "home", "bin"))
            for d in (os.path.join(root, ".claude"), os.path.join(root, "agents"), home, bindir):
                os.makedirs(d)
            with open(os.path.join(root, ".claude", "settings.json"), "w") as f:
                json.dump(cfg, f)
            fake = os.path.join(bindir, "claude")
            with open(fake, "w") as f:
                f.write("#!/bin/sh\necho '%s'\n" % version_text)
            os.chmod(fake, os.stat(fake).st_mode | stat.S_IEXEC)
            env = {"PATH": bindir + ":/usr/bin:/bin", "HOME": home}
            p = subprocess.run([sys.executable, "-I", SCRIPT, "--root", root, "--home", home, "--json"], capture_output=True, text=True, env=env)
            return p.returncode, json.loads(p.stdout)

    def test_exit_code_follows_the_fail_count(self):
        code, out = self.run_cli("2.1.316 (Claude Code)", settings(gate()))
        self.assertEqual((code, out["fail"]), (0, 0))
        code, out = self.run_cli("2.1.316 (Claude Code)", settings(gate(on_failure=None)))
        self.assertEqual((code, out["fail"]), (1, 1))
        code, out = self.run_cli("2.1.100 (Claude Code)", settings(gate()))
        self.assertEqual((code, out["fail"]), (1, 1))
        code, out = self.run_cli("no version here", settings(gate()))
        self.assertEqual((code, out["fail"], out["warn"]), (0, 0, 1))


if __name__ == "__main__":
    unittest.main()
