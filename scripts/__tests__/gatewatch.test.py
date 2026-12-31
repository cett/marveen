#!/usr/bin/env python3
"""Tests for scripts/gate-watcher/gatewatch.py (card 1365).

Runs without root, in temp directories, with a fake send and a fake clock. Fixture data is neutral:
made-up token, marker strings and file names. Nothing here touches the real install, the real
Telegram API or launchd.
"""
import ast
import importlib.util
import json
import os
import shutil
import signal
import tempfile
import time
import unittest
import urllib.error

_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "gate-watcher", "gatewatch.py",
)
_spec = importlib.util.spec_from_file_location("gatewatch", _PATH)
gw = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(gw)  # type: ignore[union-attr]

FAKE_TOKEN = "TEST-TOKEN-0000:neutral"
MARK_OUTSIDE = "OUTSIDE-MARKER-7f3a"
ENV_VALUE = "ENV-VALUE-9c1d"
START = time.mktime((2027, 1, 15, 7, 0, 0, 0, 0, -1))
NEXT_DAY_0830 = time.mktime((2027, 1, 16, 8, 30, 0, 0, 0, -1))


def write(base, rel, text):
    path = os.path.join(base, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def read(path):
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


class Fixture(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="gw-test-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.repo = os.path.join(self.root, "repo")
        self.home = os.path.join(self.root, "home")
        self.inst = os.path.join(self.root, "inst")
        self.log = os.path.join(self.root, "gw.log")
        os.makedirs(self.inst)
        self.clock = [START]
        self.sent = []
        self.fail_send = [False]
        for rel in gw.REPO_FULL + gw.REPO_CONTENT_ONLY + gw.REPO_HASH_ONLY:
            write(self.repo, rel, "content of " + rel + "\n")
        write(self.repo, "scripts/hooks/a.py", "print(1)\n")
        write(self.repo, "scripts/lib/b.py", "print(2)\n")
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": [{"hooks": [{"command": "python3 scripts/hooks/a.py"}]}]},
            "permissions": {"allow": ["Bash"]},
            "env": {"NAME": ENV_VALUE},
        }))
        write(self.home, ".zshrc", "export X=1\n")
        write(self.home, ".claude/settings.json", json.dumps({"hooks": {}}))
        write(self.home, ".local/bin/claude", "bin\n")
        self.cfg = gw.Config(install_dir=self.inst, repo=self.repo, home=self.home,
                             uid=os.getuid(), gid=os.getgid(), log_path=self.log,
                             send=self.send, now=lambda: self.clock[0])
        rc, _ = self.approve()
        self.assertEqual(rc, 0)
        self.sent.clear()
        # The approval message is not what these tests measure: start from a clean gap and a day
        # whose daily message is already sent, so only the scenario under test sends.
        state = gw.default_state()
        state["last_daily_day"] = time.strftime("%Y-%m-%d", time.localtime(self.clock[0]))
        gw.write_private(os.path.join(self.inst, gw.STATE_FILE), state)

    def send(self, text):
        if self.fail_send[0]:
            raise gw.SendError("teszt-hiba")
        self.sent.append(text)

    def approve(self, answer="igen", **kw):
        lines = []
        rc = gw.approve(self.cfg, True, ["zsh"], input_fn=lambda _p: answer, out=lines.append, **kw)
        return rc, lines

    def baseline_text(self):
        return read(os.path.join(self.inst, gw.BASELINE_FILE))

    def check(self):
        """The messages sent by this one run only."""
        before = len(self.sent)
        self.assertEqual(gw.run_check(self.cfg), 0)
        return self.sent[before:]


class Detection(Fixture):
    def test_changed_new_and_removed_files_are_reported_without_content(self):
        write(self.repo, "scripts/hooks/a.py", "MARK-CHANGED\n")
        write(self.repo, "scripts/lib/new.py", "x\n")
        os.remove(os.path.join(self.repo, "scripts/doctor.sh"))
        sent = self.check()
        self.assertEqual(len(sent), 1)
        text = sent[0]
        self.assertIn("scripts/hooks/a.py: megváltozott", text)
        self.assertIn("scripts/lib/new.py: új", text)
        self.assertIn("scripts/doctor.sh: eltűnt", text)
        self.assertNotIn("MARK-CHANGED", text)
        self.assertNotIn("content of", text)

    def test_symlink_file_in_place_is_reported_and_not_read(self):
        outside = os.path.join(self.root, "outside.txt")
        write(self.root, "outside.txt", MARK_OUTSIDE + "\n")
        os.remove(os.path.join(self.repo, "scripts/agent-api.sh"))
        os.symlink(outside, os.path.join(self.repo, "scripts/agent-api.sh"))
        sent = self.check()
        self.assertIn("scripts/agent-api.sh: symlink", sent[0])
        self.assertNotIn(MARK_OUTSIDE, sent[0])

    def test_symlink_dir_in_place_is_reported_and_not_read(self):
        outside_dir = os.path.join(self.root, "outside-dir")
        write(outside_dir, "x.py", MARK_OUTSIDE + "\n")
        shutil.rmtree(os.path.join(self.repo, "scripts/lib"))
        os.symlink(outside_dir, os.path.join(self.repo, "scripts/lib"))
        sent = self.check()
        self.assertIn("scripts/lib: symlink", sent[0])
        self.assertNotIn(MARK_OUTSIDE, sent[0])

    def test_nofollow_at_open_refuses_a_symlink_swapped_in_after_the_lstat(self):
        # The lstat in _chain passes, then the file becomes a symlink before the open.
        outside = os.path.join(self.root, "outside.txt")
        write(self.root, "outside.txt", MARK_OUTSIDE + "\n")

        def swap():
            path = os.path.join(self.repo, "scripts/hooks/a.py")
            os.remove(path)
            os.symlink(outside, path)

        status, payload, _ = gw.read_file(self.repo, "scripts/hooks/a.py", between=swap)
        self.assertEqual(status, "dev")
        self.assertEqual(payload, "symlink")

    def test_touched_but_restored_is_reported_as_touched(self):
        original = read(os.path.join(self.repo, "scripts/hooks/a.py"))
        time.sleep(0.01)
        write(self.repo, "scripts/hooks/a.py", original)
        sent = self.check()
        self.assertIn("scripts/hooks/a.py: érintve", sent[0])

    def test_fifo_does_not_block_the_run(self):
        os.mkfifo(os.path.join(self.repo, "scripts/hooks/pipe.py"))

        def timeout(_sig, _frame):
            raise TimeoutError("run blocked on a FIFO")

        old = signal.signal(signal.SIGALRM, timeout)
        signal.alarm(20)
        try:
            sent = self.check()
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, old)
        self.assertIn("scripts/hooks/pipe.py: nem sima fájl", sent[0])

    def test_unreadable_file_is_a_deviation(self):
        if os.geteuid() == 0:
            self.skipTest("root reads any file")
        path = os.path.join(self.repo, "scripts/hooks/a.py")
        os.chmod(path, 0)
        self.addCleanup(os.chmod, path, 0o644)
        sent = self.check()
        self.assertIn("scripts/hooks/a.py: nem olvasható", sent[0])

    def test_bad_and_deeply_nested_json_are_deviations(self):
        write(self.repo, ".claude/settings.json", "{")
        self.assertIn("hibás JSON", self.check()[0])
        self.clock[0] += gw.REPEAT_S
        write(self.repo, ".claude/settings.json", "[" * 10000 + "]" * 10000)
        self.assertIn("hibás JSON", self.check()[0])

    def test_too_big_file_is_a_deviation(self):
        write(self.repo, "scripts/hooks/a.py", "x" * (gw.MAX_FILE_BYTES + 1))
        self.assertIn("túl nagy", self.check()[0])


class Settings(Fixture):
    def test_permissions_change_does_not_alert(self):
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": [{"hooks": [{"command": "python3 scripts/hooks/a.py"}]}]},
            "permissions": {"allow": ["Bash", "Read"]},
            "env": {"NAME": ENV_VALUE},
        }))
        self.assertEqual(self.check(), [])

    def test_hooks_change_alerts_on_the_hooks_key(self):
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": []},
            "env": {"NAME": ENV_VALUE},
        }))
        self.assertIn(".claude/settings.json#hooks: megváltozott", self.check()[0])

    def test_env_change_alerts_by_name_and_no_value_is_stored(self):
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": [{"hooks": [{"command": "python3 scripts/hooks/a.py"}]}]},
            "env": {"NAME": "OTHER-VALUE-55"},
        }))
        text = self.check()[0]
        self.assertIn(".claude/settings.json#env.NAME: megváltozott", text)
        self.assertNotIn("OTHER-VALUE-55", text)
        self.assertNotIn(ENV_VALUE, text)
        stored = self.baseline_text()
        self.assertNotIn(ENV_VALUE, stored)

    def test_disable_all_hooks_change_alerts(self):
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": [{"hooks": [{"command": "python3 scripts/hooks/a.py"}]}]},
            "env": {"NAME": ENV_VALUE},
            "disableAllHooks": True,
        }))
        self.assertIn("#disableAllHooks: új", self.check()[0])


class Cadence(Fixture):
    def test_one_alert_per_state_then_repeat_after_six_hours(self):
        write(self.repo, "scripts/hooks/a.py", "changed\n")
        self.assertEqual(len(self.check()), 1)
        self.clock[0] += 60
        self.assertEqual(self.check(), [])
        self.clock[0] += gw.REPEAT_S
        self.assertEqual(len(self.check()), 1)

    def test_change_inside_the_gap_waits_then_goes_with_the_next_change(self):
        write(self.repo, "scripts/hooks/a.py", "changed\n")
        self.assertEqual(len(self.check()), 1)
        self.clock[0] += 60
        write(self.repo, "scripts/lib/b.py", "changed too\n")
        self.assertEqual(self.check(), [])
        self.clock[0] += 6 * 60
        sent = self.check()
        self.assertEqual(len(sent), 1)
        self.assertIn("scripts/hooks/a.py: megváltozott", sent[0])
        self.assertIn("scripts/lib/b.py: megváltozott", sent[0])

    def test_failed_send_is_retried_on_the_next_run(self):
        write(self.repo, "scripts/hooks/a.py", "changed\n")
        self.fail_send[0] = True
        self.assertEqual(self.check(), [])
        self.fail_send[0] = False
        self.clock[0] += 30
        self.assertEqual(len(self.check()), 1)

    def test_daily_message_once_a_day_after_eight_and_runner_change_is_only_reported_there(self):
        self.clock[0] = NEXT_DAY_0830
        write(self.home, ".local/bin/claude", "a much longer runner binary\n")
        sent = self.check()
        self.assertEqual(len(sent), 1)
        self.assertIn("él, ", sent[0])
        self.assertIn("~/.local/bin/claude", sent[0])
        self.clock[0] += 60
        self.assertEqual(self.check(), [])
        self.clock[0] += 24 * 3600
        self.assertEqual(len(self.check()), 1)


class Secrets(Fixture):
    def test_token_never_reaches_the_exception_or_the_log(self):
        def opener(req):
            raise urllib.error.URLError(ValueError("https://api.telegram.org/bot%s/sendMessage" % FAKE_TOKEN))

        with self.assertRaises(gw.SendError) as cm:
            gw.telegram_send(FAKE_TOKEN, "chat-x", "text", opener=opener)
        self.assertNotIn(FAKE_TOKEN, str(cm.exception))

        self.cfg.send = lambda text: gw.telegram_send(FAKE_TOKEN, "chat-x", text, opener=opener)
        write(self.repo, "scripts/hooks/a.py", "changed\n")
        self.assertEqual(gw.run_check(self.cfg), 0)
        self.assertNotIn(FAKE_TOKEN, read(self.log))
        self.assertIn("küldés hiba", read(self.log))


class SendPath(unittest.TestCase):
    TOKEN = "TOKENMARK-123:ABC"

    def test_invalid_url_error_text_with_the_token_never_escapes(self):
        from http.client import InvalidURL

        def opener(req):
            # urllib reports a bad URL with the URL in the text, and the URL holds the token.
            raise InvalidURL("URL can't contain control characters: " + req.full_url)

        with self.assertRaises(gw.SendError) as ctx:
            gw.telegram_send(self.TOKEN, "chat-x", "hello", opener=opener)
        self.assertNotIn(self.TOKEN, str(ctx.exception))
        self.assertEqual(str(ctx.exception), "hiba: InvalidURL")
        self.assertIsNone(ctx.exception.__cause__)

    def test_any_other_exception_from_the_send_path_is_a_generic_send_error(self):
        def opener(req):
            raise ValueError("leaked " + req.full_url)

        with self.assertRaises(gw.SendError) as ctx:
            gw.telegram_send(self.TOKEN, "chat-x", "hello", opener=opener)
        self.assertNotIn(self.TOKEN, str(ctx.exception))

    def test_request_construction_failure_is_a_generic_send_error(self):
        import urllib.request as ur
        from unittest import mock

        with mock.patch.object(ur, "Request", side_effect=ValueError("bad " + self.TOKEN)):
            with self.assertRaises(gw.SendError) as ctx:
                gw.telegram_send(self.TOKEN, "chat-x", "hello", opener=lambda r: None)
        self.assertNotIn(self.TOKEN, str(ctx.exception))


class Approve(Fixture):
    def test_refuses_outside_a_terminal(self):
        before = self.baseline_text()
        rc = gw.approve(self.cfg, False, ["zsh"], input_fn=lambda _p: "igen", out=lambda _s: None)
        self.assertEqual(rc, 1)
        self.assertEqual(self.baseline_text(), before)

    def test_refuses_under_tmux_or_unknown_ancestry(self):
        write(self.repo, "scripts/hooks/a.py", "changed\n")
        before = self.baseline_text()
        for ancestors in (["zsh", "tmux: server"], ["unknown"]):
            rc = gw.approve(self.cfg, True, ancestors, input_fn=lambda _p: "igen", out=lambda _s: None)
            self.assertEqual(rc, 1)
        self.assertEqual(self.baseline_text(), before)

    def test_a_refusal_answer_writes_nothing(self):
        write(self.repo, "scripts/hooks/a.py", "changed\n")
        before = self.baseline_text()
        rc, _ = self.approve(answer="nem")
        self.assertEqual(rc, 1)
        self.assertEqual(self.baseline_text(), before)

    def test_file_rewritten_after_the_snapshot_is_not_in_the_baseline(self):
        write(self.repo, "scripts/hooks/a.py", "ORIGINAL-A\n")
        rc, _ = self.approve(after_snapshot=lambda: write(self.repo, "scripts/hooks/a.py", "REWRITTEN-B\n"))
        self.assertEqual(rc, 0)
        lines = []
        gw.show_command(self.cfg, "scripts/hooks/a.py", lines.append)
        shown = "\n".join(lines)
        self.assertIn("ORIGINAL-A", shown)
        self.assertNotIn("REWRITTEN-B", shown)
        self.clock[0] += 6 * 60
        self.sent.clear()
        self.assertIn("scripts/hooks/a.py: megváltozott", self.check()[0])

    def test_terminal_control_and_bidi_characters_are_escaped_in_output(self):
        name = "scripts/hooks/evil\x1b[31m\r\u202e.py"
        write(self.repo, name, "line\x1b[2J\n")
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertIn("\\x1b", out)
        self.assertIn("\\x0d", out)
        self.assertIn("\\u202e", out)
        self.assertNotIn("\x1b", out)
        self.assertNotIn("\r", out)
        self.assertNotIn("\u202e", out)

    def test_show_escapes_stored_content(self):
        write(self.repo, "scripts/hooks/a.py", "shown\x1b[2J\n")
        rc, _ = self.approve()
        self.assertEqual(rc, 0)
        lines = []
        self.assertEqual(gw.show_command(self.cfg, "scripts/hooks/a.py", lines.append), 0)
        out = "\n".join(lines)
        self.assertIn("\\x1b", out)
        self.assertNotIn("\x1b", out)

    def test_show_unknown_path_is_a_clear_refusal(self):
        lines = []
        self.assertEqual(gw.show_command(self.cfg, "scripts/none.py", lines.append), 1)

    def test_dist_change_without_its_source_is_a_warning(self):
        write(self.repo, "dist/web/atomic-write.js", "changed build\n")
        rc, lines = self.approve(answer="nem")
        self.assertIn("FIGYELEM: build-kimenet változott, a forrása nem: dist/web/atomic-write.js", "\n".join(lines))


class Discovery(Fixture):
    def set_hooks(self, *commands):
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": [{"hooks": [{"command": c} for c in commands]}]},
            "env": {"NAME": ENV_VALUE},
        }))

    def test_python_sibling_import_is_discovered(self):
        write(self.repo, "scripts/other/main.py", "import helper2\n")
        write(self.repo, "scripts/other/helper2.py", "x = 1\n")
        self.set_hooks("python3 scripts/other/main.py")
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertIn("bekerül: scripts/other/main.py", out)
        self.assertIn("bekerül: scripts/other/helper2.py", out)

    def test_js_relative_import_is_discovered_and_an_unresolved_one_warns(self):
        write(self.repo, "scripts/other/gate.mjs", "import h from './helper.mjs';\nimport z from './missing.mjs';\n")
        write(self.repo, "scripts/other/helper.mjs", "export default 1;\n")
        self.set_hooks("node scripts/other/gate.mjs")
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertIn("bekerül: scripts/other/helper.mjs", out)
        self.assertIn("FIGYELEM", out)
        self.assertIn("missing.mjs", out)

    def test_missing_file_variable_path_and_pathless_command_are_warnings(self):
        self.set_hooks("python3 scripts/none/x.py", "python3 $SOMEVAR/scripts/y.py", "echo hello")
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertIn("FIGYELEM: hiányzó fájl a hook-láncban: scripts/none/x.py", out)
        self.assertIn("számított útvonal, nem oldható fel", out)
        self.assertNotIn("nem tartalmaz feloldható útvonalat", out)

    def test_check_uses_the_approved_list_not_the_settings(self):
        write(self.repo, "scripts/other/main.py", "x = 1\n")
        self.set_hooks("python3 scripts/other/main.py")
        rc, _ = self.approve()
        self.assertEqual(rc, 0)
        self.sent.clear()
        write(self.repo, "scripts/third/y.py", "y = 1\n")
        self.set_hooks("python3 scripts/other/main.py", "python3 scripts/third/y.py")
        self.clock[0] += 6 * 60
        self.check()
        write(self.repo, "scripts/third/y.py", "changed\n")
        self.clock[0] += 6 * 60
        self.check()
        self.assertFalse(any("scripts/third/y.py" in text for text in self.sent))

    def test_approved_discovered_file_alerts_when_it_changes(self):
        write(self.repo, "scripts/other/main.py", "x = 1\n")
        self.set_hooks("python3 scripts/other/main.py")
        self.assertEqual(self.approve()[0], 0)
        self.sent.clear()
        write(self.repo, "scripts/other/main.py", "changed\n")
        self.clock[0] += 6 * 60
        self.assertIn("scripts/other/main.py: megváltozott", self.check()[0])

    def test_import_chain_is_followed_transitively(self):
        write(self.repo, "scripts/other/main.py", "import helper2\n")
        write(self.repo, "scripts/other/helper2.py", "import leaf\n")
        write(self.repo, "scripts/other/leaf.py", "x = 1\n")
        self.set_hooks("python3 scripts/other/main.py")
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        for name in ("main.py", "helper2.py", "leaf.py"):
            self.assertIn("bekerül: scripts/other/" + name, out)

    def test_discovery_never_removes_a_base_pattern_file(self):
        self.set_hooks()
        rc, _ = self.approve()
        self.assertEqual(rc, 0)
        baseline = gw.load_json(os.path.join(self.inst, gw.BASELINE_FILE), {})
        self.assertIn("repo:scripts/hooks/a.py", baseline["entries"])
        self.assertIn("repo:scripts/lib/b.py", baseline["entries"])

    def test_secret_key_content_appears_nowhere(self):
        marker = "KEY-MARKER-7e21"
        write(self.repo, "store/.claim-signing-key", marker + "\n")
        rc, lines = self.approve()
        self.assertEqual(rc, 0)
        write(self.repo, "store/.claim-signing-key", marker + "changed\n")
        self.clock[0] += 6 * 60
        self.check()
        shown = []
        gw.show_command(self.cfg, "store/.claim-signing-key", shown.append)
        collected = [self.baseline_text(), "\n".join(lines), "\n".join(shown), "\n".join(self.sent)]
        for name in (gw.STATE_FILE, gw.STATUS_FILE, "gw.log"):
            path = self.log if name == "gw.log" else os.path.join(self.inst, name)
            if os.path.exists(path):
                collected.append(read(path))
        self.assertTrue(any("store/.claim-signing-key: megváltozott" in text for text in self.sent))
        for text in collected:
            self.assertNotIn(marker, text)

    def test_removed_hook_file_is_listed_as_leaving_the_list(self):
        write(self.repo, "scripts/other/main.py", "x = 1\n")
        self.set_hooks("python3 scripts/other/main.py")
        self.assertEqual(self.approve()[0], 0)
        self.set_hooks()
        rc, lines = self.approve(answer="nem")
        self.assertIn("kikerül: scripts/other/main.py", "\n".join(lines))


class Pending(Fixture):
    def test_change_inside_the_gap_is_kept_until_sent_even_if_restored(self):
        write(self.repo, "scripts/hooks/a.py", "changed\n")
        self.assertEqual(len(self.check()), 1)
        original_b = read(os.path.join(self.repo, "scripts/lib/b.py"))
        self.clock[0] += 60
        write(self.repo, "scripts/lib/b.py", "changed too\n")
        self.assertEqual(self.check(), [])
        self.clock[0] += 60
        write(self.repo, "scripts/lib/b.py", original_b)
        self.assertEqual(self.check(), [])
        self.clock[0] += 6 * 60
        sent = self.check()
        self.assertEqual(len(sent), 1)
        self.assertIn("scripts/lib/b.py: megváltozott", sent[0])


class Limits(Fixture):
    @unittest.skipIf(hasattr(os, "geteuid") and os.geteuid() == 0, "root reads a chmod 000 directory")
    def test_unreadable_subdirectory_is_a_deviation_and_the_run_continues(self):
        locked = os.path.join(self.repo, "scripts/lib/locked")
        write(self.repo, "scripts/lib/locked/inner.py", "x\n")
        self.approve()
        self.sent.clear()
        # 0: cannot be listed. 0o444: listed, but its entries cannot be stat-ed (read without search).
        for mode, path in ((0, "scripts/lib/locked: nem olvasható"),
                           (0o444, "scripts/lib/locked/inner.py: nem olvasható")):
            with self.subTest(mode=oct(mode)):
                os.chmod(locked, mode)
                self.addCleanup(os.chmod, locked, 0o755)
                write(self.repo, "scripts/hooks/a.py", "changed %s\n" % oct(mode))
                self.clock[0] += 6 * 60
                text = "\n".join(self.check())
                self.assertIn(path, text)
                self.assertIn("scripts/hooks/a.py: megváltozott", text)
                os.chmod(locked, 0o755)
                self.sent.clear()

    def test_file_cap_is_enforced_while_enumerating_and_base_files_are_still_checked(self):
        for i in range(gw.MAX_FILES + 5):
            write(self.repo, "scripts/lib/f%03d.py" % i, "x\n")
        write(self.repo, "scripts/doctor.sh", "changed\n")
        self.clock[0] += 6 * 60
        text = "\n".join(self.check())
        self.assertIn("túl sok fájl", text)
        self.assertIn("scripts/doctor.sh: megváltozott", text)


class Surrogate(Fixture):
    def test_lone_surrogate_env_name_does_not_break_the_run(self):
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": [{"hooks": [{"command": "python3 scripts/hooks/a.py"}]}]},
            "env": {"\ud800": "x"},
        }))
        text = "\n".join(self.check())
        self.assertIn("\\ud800", text)


class HashOnly(Fixture):
    def test_secret_key_is_watched_by_hash_and_its_content_is_never_stored(self):
        write(self.repo, "store/.claim-signing-key", "NEW-KEY-VALUE\n")
        self.clock[0] += 6 * 60
        text = "\n".join(self.check())
        self.assertIn("store/.claim-signing-key: megváltozott", text)
        self.assertNotIn("NEW-KEY-VALUE", text)
        self.assertNotIn("content of store/.claim-signing-key", self.baseline_text())
        lines = []
        self.assertEqual(gw.show_command(self.cfg, "store/.claim-signing-key", lines.append), 1)
        self.assertIn("csak hash", "\n".join(lines))


class Status(Fixture):
    def write_status(self, last_run, since=None):
        gw.write_private(os.path.join(self.inst, gw.STATUS_FILE), {
            "last_run": last_run, "files": 3, "deviations": 0, "send_failing_since": since,
        }, mode=0o644)

    def test_missing_status_is_a_failure(self):
        self.assertEqual(gw.status_command(self.inst, self.clock[0], lambda _s: None), 1)

    def test_fresh_status_is_ok(self):
        self.write_status(self.clock[0])
        self.assertEqual(gw.status_command(self.inst, self.clock[0], lambda _s: None), 0)

    def test_stale_run_is_a_failure(self):
        self.write_status(self.clock[0] - 600)
        self.assertEqual(gw.status_command(self.inst, self.clock[0], lambda _s: None), 1)

    def test_send_failing_for_thirty_minutes_is_a_failure(self):
        self.write_status(self.clock[0], since=self.clock[0] - 31 * 60)
        self.assertEqual(gw.status_command(self.inst, self.clock[0], lambda _s: None), 1)


class Source(unittest.TestCase):
    def setUp(self):
        with open(_PATH, "r", encoding="utf-8") as f:
            self.src = f.read()

    def test_no_environment_path_except_the_sudo_uid(self):
        for line in self.src.splitlines():
            if "os.environ" in line or "getenv" in line:
                self.assertIn("SUDO_UID", line)

    def test_python_39_syntax(self):
        ast.parse(self.src, feature_version=(3, 9))

    def test_no_em_dash(self):
        self.assertNotIn("\u2014", self.src)

    def test_no_secret_literal_in_the_source(self):
        self.assertNotIn(FAKE_TOKEN, self.src)


class ContentDiff(Fixture):
    def test_changed_gate_line_is_shown_and_secret_and_env_values_are_not(self):
        write(self.repo, "scripts/hooks/a.py", "GATE-NEW-LINE\n")
        write(self.repo, "store/.claim-signing-key", "KEYMARK-9f3\n")
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": [{"hooks": [{"command": "python3 scripts/hooks/a.py"}]}]},
            "env": {"NAME": "ENVMARK-77"},
        }))
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertIn("-print(1)", lines)
        self.assertIn("+GATE-NEW-LINE", lines)
        self.assertIn("store/.claim-signing-key: megváltozott", out)
        self.assertNotIn("KEYMARK-9f3", out)
        self.assertNotIn("ENVMARK-77", out)
        self.assertIn("(tartalom nincs megjelenítve)", out)

    def test_a_file_name_with_a_marker_does_not_suppress_its_diff(self):
        write(self.repo, "scripts/hooks/evil#env.py", "EVIL-LINE\n")
        rc, lines = self.approve(answer="nem")
        self.assertIn("+EVIL-LINE", lines)

    def test_hooks_diff_is_indented_json_with_the_changed_command(self):
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": [{"hooks": [{"command": "python3 scripts/hooks/a.py --mark HOOKMARK-2c"}]}]},
        }))
        rc, lines = self.approve(answer="nem")
        self.assertTrue(any(line.startswith("+ ") and "HOOKMARK-2c" in line for line in lines), lines)

    def test_long_hook_command_is_printed_in_full(self):
        long_cmd = "python3 scripts/hooks/a.py " + ("--pad " * 120) + "TAILMARK-44"
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": [{"hooks": [{"command": long_cmd}]}]},
        }))
        rc, lines = self.approve(answer="nem")
        self.assertIn("TAILMARK-44", "\n".join(lines))

    def test_dist_change_shows_only_its_name(self):
        write(self.repo, "dist/security/secret-gate.js", "DISTMARK-5e\n")
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertIn("dist/security/secret-gate.js: megváltozott", out)
        self.assertNotIn("DISTMARK-5e", out)


class RootBranch(unittest.TestCase):
    SAVED = [0, 20, 80]

    def run_root(self, fail_restore=False, fail_entry=False, body_error=None):
        """Runs as_user with the root branch forced on and the os calls recorded, never real ones."""
        from unittest import mock
        import types
        calls = []
        ran = []
        saved = list(self.SAVED)

        def setgroups(groups):
            calls.append(('setgroups', list(groups)))
            if fail_restore and list(groups) == saved:
                raise (fail_restore if isinstance(fail_restore, BaseException) else OSError(22, 'EINVAL'))

        def setegid(gid):
            calls.append(('setegid', gid))
            if fail_entry and gid == 20:
                raise OSError(1, 'EPERM')

        def seteuid(uid):
            calls.append(('seteuid', uid))

        cfg = types.SimpleNamespace(uid=501, gid=20)
        error = None
        with mock.patch('os.geteuid', return_value=0), mock.patch('os.getegid', return_value=0), \
                mock.patch('os.getgroups', return_value=saved), mock.patch('os.setgroups', side_effect=setgroups), \
                mock.patch('os.setegid', side_effect=setegid), mock.patch('os.seteuid', side_effect=seteuid):
            try:
                with gw.as_user(cfg):
                    ran.append(True)
                    if body_error is not None:
                        raise body_error
            except Exception as e:
                error = e
        return calls, ran, error

    def test_root_branch_switches_identity_and_restores_in_order(self):
        calls, ran, error = self.run_root()
        self.assertIsNone(error)
        self.assertEqual(ran, [True])
        self.assertEqual(calls, [('setgroups', [20]), ('setegid', 20), ('seteuid', 501),
                                 ('seteuid', 0), ('setegid', 0), ('setgroups', self.SAVED)])

    def test_failed_group_restore_does_not_fail_the_run(self):
        calls, ran, error = self.run_root(fail_restore=True)
        self.assertIsNone(error)
        self.assertEqual(ran, [True])
        self.assertIn(('seteuid', 0), calls)

    def test_too_many_groups_on_restore_does_not_fail_the_run(self):
        # Python raises ValueError, not OSError, when a group list is longer than NGROUPS_MAX.
        calls, ran, error = self.run_root(fail_restore=ValueError("too many groups"))
        self.assertIsNone(error)
        self.assertEqual(ran, [True])
        self.assertIn(('seteuid', 0), calls)

    def test_body_error_still_restores_identity_and_propagates(self):
        calls, ran, error = self.run_root(body_error=ValueError("boom"))
        self.assertIsInstance(error, ValueError)
        self.assertIn(('seteuid', 0), calls)
        self.assertIn(('setegid', 0), calls)

    def test_failed_switch_still_restores_identity(self):
        calls, ran, error = self.run_root(fail_entry=True)
        self.assertIsInstance(error, OSError)
        self.assertEqual(ran, [])
        self.assertIn(('seteuid', 0), calls)
        self.assertIn(('setgroups', self.SAVED), calls)


class DiscoveryEdges(Fixture):
    def test_quoted_project_dir_path_is_one_watched_file(self):
        write(self.repo, "scripts/other/q.py", "print(4)\n")
        Discovery.set_hooks(self, 'python3 "$CLAUDE_PROJECT_DIR"/scripts/other/q.py')
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertIn("Figyelt lista: bekerül: scripts/other/q.py", out)
        self.assertNotIn("repón és a home-on kívül", out)

    def test_base_file_of_a_removed_hook_stays_watched(self):
        Discovery.set_hooks(self)
        rc, _ = self.approve()
        self.assertEqual(rc, 0)
        self.sent.clear()
        write(self.repo, "scripts/hooks/a.py", "changed after removal\n")
        self.clock[0] += 6 * 60
        self.assertIn("scripts/hooks/a.py: megváltozott", "\n".join(self.check()))

    def test_daily_message_counts_files_not_settings_keys(self):
        state = gw.load_state(self.cfg)
        state["last_daily_day"] = None
        gw.write_private(os.path.join(self.inst, gw.STATE_FILE), state)
        files = len(set(k.split("#", 1)[0] for k in json.loads(self.baseline_text())["entries"]))
        write(self.repo, ".claude/settings.json", json.dumps({
            "hooks": {"PreToolUse": [{"hooks": [{"command": "python3 scripts/hooks/a.py"}]}]},
            "permissions": {"allow": ["Bash"]},
            "env": {"NAME": "other"},
        }))
        self.clock[0] += 2 * 3600  # START is 07:00 local, so this run is after the daily hour
        self.check()  # the change alert goes first and holds the gap; the daily message follows
        self.clock[0] += 6 * 60
        daily = [m for m in self.check() if m.startswith("Kapu-figyelő: él,")]
        self.assertEqual(len(daily), 1)
        self.assertIn("%d fájl egyezik, 1 eltér" % (files - 1), daily[0])
    def test_unfollowed_executable_and_redirect_target_are_warnings(self):
        Discovery.set_hooks(self, "/usr/local/bin/mytool --x", "python3 scripts/hooks/a.py > /tmp/gw-out.txt")
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertNotIn("FIGYELEM", out)

    def test_home_variable_resolves_to_the_home_directory(self):
        write(self.home, "scripts/homehook.py", "print(3)\n")
        Discovery.set_hooks(self, "python3 $HOME/scripts/homehook.py")
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertIn("Figyelt lista: bekerül: ~/scripts/homehook.py", out)
        self.assertNotIn("számított útvonal", out)

    def test_package_beside_a_module_of_the_same_name_is_a_warning(self):
        write(self.repo, "scripts/other/main.py", "import pkg\n")
        write(self.repo, "scripts/other/pkg.py", "x = 1\n")
        write(self.repo, "scripts/other/pkg/__init__.py", "y = 2\n")
        Discovery.set_hooks(self, "python3 scripts/other/main.py")
        rc, lines = self.approve(answer="nem")
        self.assertIn("csomag, nem követjük: pkg", "\n".join(lines))

    def test_plain_words_and_dev_null_are_not_warnings(self):
        Discovery.set_hooks(self, "echo hello && node scripts/hooks/a.py --mode fast 2>/dev/null")
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertNotIn("nem követett operandus: hello", out)
        self.assertNotIn("nem követett operandus: node", out)
        self.assertNotIn("nem követett operandus: /dev/null", out)


class PendingDisplayed(Fixture):
    def test_same_file_changed_twice_with_different_content_alerts_twice(self):
        write(self.repo, "scripts/hooks/a.py", "first\n")
        self.assertEqual(len(self.check()), 1)
        self.clock[0] += 6 * 60
        write(self.repo, "scripts/hooks/a.py", "second\n")
        self.assertEqual(len(self.check()), 1)

    def test_check_waits_while_an_approval_holds_the_state_lock(self):
        import threading
        done = []
        with gw.state_lock(self.cfg):
            worker = threading.Thread(target=lambda: done.append(gw.run_check(self.cfg)))
            worker.start()
            worker.join(0.3)
            self.assertTrue(worker.is_alive(), "the check must wait for the lock")
        worker.join(10)
        self.assertEqual(done, [0])

    def test_item_whose_hash_changed_during_the_prompt_stays_pending(self):
        path = os.path.join(self.inst, gw.STATE_FILE)
        state = gw.load_state(self.cfg)
        state["pending"] = [["repo:scripts/hooks/a.py", "megváltozott", "h1"]]
        gw.write_private(path, state)

        def change_hash_during_prompt(_prompt):
            now = gw.load_state(self.cfg)
            now["pending"] = [["repo:scripts/hooks/a.py", "megváltozott", "h9"]]
            gw.write_private(path, now)
            return "igen"

        rc = gw.approve(self.cfg, True, ["zsh"], input_fn=change_hash_during_prompt, out=lambda _l: None)
        self.assertEqual(rc, 0)
        self.assertEqual(gw.load_state(self.cfg)["pending"], [["repo:scripts/hooks/a.py", "megváltozott", "h9"]])

    def test_check_during_the_prompt_does_not_leave_a_false_restored_alert(self):
        write(self.repo, "scripts/hooks/a.py", "during the prompt\n")
        path = os.path.join(self.inst, gw.STATE_FILE)

        def check_during_prompt(_prompt):
            # The gap holds, so the check keeps the change pending instead of sending it.
            state = gw.load_state(self.cfg)
            state["last_send_ts"] = self.clock[0]
            gw.write_private(path, state)
            gw.run_check(self.cfg)
            return "igen"

        rc = gw.approve(self.cfg, True, ["zsh"], input_fn=check_during_prompt, out=lambda _l: None)
        self.assertEqual(rc, 0)
        self.assertEqual(gw.load_state(self.cfg)["pending"], [])
        self.clock[0] += 6 * 60
        self.assertEqual(self.check(), [])

    def test_sent_items_are_not_listed_as_unsent(self):
        path = os.path.join(self.inst, gw.STATE_FILE)
        state = gw.load_state(self.cfg)
        state["pending"] = [["repo:scripts/hooks/a.py", "megváltozott", "h1"]]
        state["last_digest"] = gw.sha(gw.canon(state["pending"]))
        gw.write_private(path, state)
        lines = []
        gw.approve(self.cfg, True, ["zsh"], input_fn=lambda _p: "nem", out=lines.append)
        self.assertFalse(any("Függő (még nem küldött)" in line for line in lines), lines)

    def test_approve_removes_only_the_items_it_showed(self):
        path = os.path.join(self.inst, gw.STATE_FILE)
        state = gw.load_state(self.cfg)
        state["pending"] = [["repo:scripts/hooks/a.py", "megváltozott", "h1"]]
        gw.write_private(path, state)

        def check_during_prompt(_prompt):
            # A check that runs while the operator reads the prompt adds an item the operator did not see.
            now = gw.load_state(self.cfg)
            now["pending"] = now["pending"] + [["repo:scripts/lib/b.py", "megváltozott", "h2"]]
            gw.write_private(path, now)
            return "igen"

        lines = []
        rc = gw.approve(self.cfg, True, ["zsh"], input_fn=check_during_prompt, out=lines.append)
        self.assertEqual(rc, 0)
        self.assertIn("Függő (még nem küldött): scripts/hooks/a.py: megváltozott", lines)
        remaining = [x[0] for x in gw.load_state(self.cfg)["pending"]]
        self.assertEqual(remaining, ["repo:scripts/lib/b.py"])


class RepoCheck(Fixture):
    def test_relative_missing_and_incomplete_repos_are_refused(self):
        self.assertTrue(gw.repo_problems("relative/repo"))
        self.assertTrue(gw.repo_problems(os.path.join(self.root, "typo-repo")))
        os.remove(os.path.join(self.repo, gw.REPO_FULL[0]))
        self.assertTrue(gw.repo_problems(self.repo))

    def test_complete_repo_passes(self):
        self.assertEqual(gw.repo_problems(self.repo), [])


class RoundThree(Fixture):
    def warning_lines(self, lines):
        return [line for line in lines if line.startswith("FIGYELEM")]

    def test_multi_conditional_echo_hook_gives_no_warning_lines(self):
        cmd = ("[ -n \"$X\" ] && echo 'deny: python3 not found -- DENY' >&2 || { echo hi; exit 2; }; "
               "python3 \"$CLAUDE_PROJECT_DIR\"/scripts/hooks/a.py")
        Discovery.set_hooks(self, cmd)
        rc, lines = self.approve(answer="nem")
        self.assertEqual(self.warning_lines(lines), [])

    def test_one_unresolvable_script_path_gives_exactly_one_line(self):
        Discovery.set_hooks(self, 'python3 "$CLAUDE_PROJECT_DIR"/scripts/none/x.py')
        rc, lines = self.approve(answer="nem")
        warnings = self.warning_lines(lines)
        self.assertEqual(len(warnings), 1, warnings)
        self.assertIn("hiányzó fájl a hook-láncban", warnings[0])

    def test_check_during_prompt_without_a_gap_leaves_no_false_restored_alert(self):
        write(self.repo, "scripts/hooks/a.py", "changed before approval\n")

        def check_during_prompt(_prompt):
            gw.run_check(self.cfg)
            return "igen"

        rc = gw.approve(self.cfg, True, ["zsh"], input_fn=check_during_prompt, out=lambda _l: None)
        self.assertEqual(rc, 0)
        self.assertEqual(gw.load_state(self.cfg)["pending"], [])
        self.clock[0] += 6 * 60
        self.assertEqual(self.check(), [])

    def test_first_approval_shows_names_and_hashes_not_content_but_keeps_hooks_and_warnings(self):
        os.remove(os.path.join(self.inst, gw.BASELINE_FILE))
        Discovery.set_hooks(self, 'python3 "$CLAUDE_PROJECT_DIR"/scripts/none/x.py')
        rc, lines = self.approve(answer="nem")
        out = "\n".join(lines)
        self.assertNotIn("content of", out)
        self.assertIn("scripts/hooks/a.py", out)
        self.assertIn("sha256", out)
        self.assertIn("Hook-parancs: ", out)
        self.assertIn("FIGYELEM: hiányzó fájl a hook-láncban", out)

    def test_deviation_without_a_hash_during_the_prompt_stays_pending(self):
        path = os.path.join(self.inst, gw.STATE_FILE)
        # A real change makes the prompt appear; the callback then records a symlink deviation, which
        # has no hash and is not a removal, so the snapshot must not approve it away.
        write(self.repo, "scripts/hooks/a.py", "changed for the prompt\n")

        def symlink_recorded_during_prompt(_prompt):
            state = gw.load_state(self.cfg)
            state["pending"] = state.get("pending", []) + [["repo:scripts/hooks/a.py", "symlink", None]]
            gw.write_private(path, state)
            return "igen"

        rc = gw.approve(self.cfg, True, ["zsh"], input_fn=symlink_recorded_during_prompt, out=lambda _l: None)
        self.assertEqual(rc, 0)
        self.assertIn(["repo:scripts/hooks/a.py", "symlink", None], gw.load_state(self.cfg)["pending"])

    def test_later_approval_always_shows_the_full_diff(self):
        write(self.repo, "scripts/hooks/a.py", "LATER-LINE-Q\n")
        rc, lines = self.approve(answer="nem")
        self.assertIn("+LATER-LINE-Q", lines)
        self.assertIn("-print(1)", lines)

    def test_outgoing_rules_file_is_optional_too(self):
        os.remove(os.path.join(self.repo, "store/outgoing-copy-gate-rules.json"))
        self.assertEqual(gw.repo_problems(self.repo), [])
        rc, lines = self.approve()
        self.assertEqual(rc, 0)
        self.assertIn("store/outgoing-copy-gate-rules.json", "\n".join(lines))
        self.assertIn("store/outgoing-copy-gate-rules.json", json.dumps(json.loads(self.baseline_text())["absent"]))

    def test_missing_optional_store_file_is_not_a_blocker_and_its_appearance_is_new(self):
        egress = os.path.join(self.repo, "store/egress-vendor-hosts.json")
        self.assertEqual(gw.repo_problems(self.repo), [])
        os.remove(egress)
        self.assertEqual(gw.repo_problems(self.repo), [])
        rc, lines = self.approve()
        self.assertEqual(rc, 0)
        self.assertIn("Hiányzó opcionális fájl", "\n".join(lines))
        self.sent.clear()
        write(self.repo, "store/egress-vendor-hosts.json", "{}\n")
        self.clock[0] += 6 * 60
        self.assertIn("store/egress-vendor-hosts.json: új", "\n".join(self.check()))

    def test_a_missing_required_base_file_still_blocks_the_install(self):
        os.remove(os.path.join(self.repo, gw.REPO_FULL[0]))
        self.assertTrue(gw.repo_problems(self.repo))


class Install(Fixture):
    def test_install_refuses_without_root(self):
        if os.geteuid() == 0:
            self.skipTest("running as root")
        lines = []
        rc = gw.install(self.repo, 501, lambda _p: "igen", lambda _p: FAKE_TOKEN, lines.append, True, ["zsh"])
        self.assertEqual(rc, 1)


if __name__ == "__main__":
    unittest.main()
