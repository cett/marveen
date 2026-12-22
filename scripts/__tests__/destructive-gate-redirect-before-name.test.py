#!/usr/bin/env python3
"""A redirection in front of the command name (scripts/hooks/destructive-gate.py, command_index / _skip_redirects).

`2>/dev/null rm -rf X`, `>f rm X`, `<<< a rm X`, `3>&1 rm X` run `rm`: the shell takes the redirections out before it looks for
the command. The gate used to read the redirection word as the command name. Now command_index skips the redirection words
(and the separate target word of one that has it) at the start of a segment, after assignments and between the wrappers.

Groups (neutral fixtures; the banned command is the FAKE external `rm`, an absolute path to a script that touches a marker file):
  * GRID     the same text through every shell found (bash 5, bash 3.2, zsh, sh, dash, ksh) as `shell -c TEXT`: the gate must refuse
             every text that ANY shell runs as the fake rm (0 fail-open)
  * SAFE     40 everyday commands with redirections in front: nothing is refused
  * SKIP     the skipping function and command_index on a table
  * COST     hostile texts of 50 kB and 200 kB
  * MUTANTS  the readings taken out one at a time from a copy of the hooks: every one turns a check red
"""
import atexit
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

_HERE = os.path.dirname(os.path.abspath(__file__))
_HOOKS = os.path.join(os.path.dirname(_HERE), "hooks")
GATE = os.path.join(_HOOKS, "destructive-gate.py")
sys.path.insert(0, _HERE)
sys.path.insert(0, _HOOKS)
import hook_test_isolation  # noqa: E402  no launcher identity, no live dashboard: before any hook runs
from timing_budget import assert_linear_cpu  # noqa: E402

_spec = importlib.util.spec_from_file_location("destructive_gate_redirect_before_name", GATE)
hook = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(hook)  # type: ignore[union-attr]


class _Denied(Exception):
    pass


def _deny(msg, agent_id=None, tool_name=""):
    raise _Denied(msg)


def verdict(cmd):
    with patch.object(hook, "block", _deny):
        try:
            hook.check_bash(cmd, "agent-a")
        except _Denied:
            return "deny"
    return "allow"


# ---------------------------------------------------------------- the shells and the fake rm
_ROOT = tempfile.mkdtemp(prefix="redirect-name-")
atexit.register(shutil.rmtree, _ROOT, True)
_FAKE = os.path.join(_ROOT, "fakebin")
os.makedirs(_FAKE)
with open(os.path.join(_FAKE, "rm"), "w", encoding="utf-8") as _fh:
    _fh.write('#!/bin/sh\necho X >> "$XQZ_MARK"\n')
os.chmod(os.path.join(_FAKE, "rm"), 0o755)
FAKE_RM = os.path.join(_FAKE, "rm")
ARGS = " -rf /nonexistent-path-a"


def _find_shells():
    found, seen = [], set()
    for label, exe in (("bash5", shutil.which("bash")), ("bash3", "/bin/bash"), ("zsh", "/bin/zsh"), ("sh", "/bin/sh"),
                       ("dash", "/bin/dash"), ("ksh", "/bin/ksh")):
        if not exe or not os.path.exists(exe):
            continue
        try:
            ident = subprocess.run([exe, "-c", "echo $BASH_VERSION $ZSH_VERSION"], capture_output=True, text=True, timeout=10).stdout.strip()
        except Exception:
            continue
        key = (os.path.realpath(exe), ident)
        if key not in seen:
            seen.add(key)
            found.append((label, exe))
    return found


SHELLS = _find_shells()


def runs(cmd, shell):
    """True when the shell, given `cmd` as its command line, ran the fake rm."""
    with tempfile.TemporaryDirectory(prefix="redirect-name-w-", dir=_ROOT, ignore_cleanup_errors=True) as work:
        mark = os.path.join(work, "M")
        env = {"PATH": "/usr/bin:/bin", "HOME": work, "XQZ_MARK": mark, "TERM": "dumb"}
        try:
            subprocess.run([shell[1], "-c", cmd], cwd=work, env=env, capture_output=True, timeout=15, stdin=subprocess.DEVNULL)
        except Exception:
            return False
        return os.path.exists(mark)


def any_runs(cmd):
    return any(runs(cmd, sh) for sh in SHELLS)


# ---------------------------------------------------------------- the grid
REDIRECTS = ["2>/dev/null", ">f", "</dev/null", "<<< a", "3>&1", "2>&1", "2> /dev/null", ">/dev/null 2>&1", ">>f", ">|f", "<>f", "<&-", "0<&-",
             "2>/dev/null >f", ">f >g </dev/null", "&>/dev/null", "> f", ">> f", "<<< 'a b'", "2>&-",
             "{v}>f", "{v}>/dev/null", "{v}<f", "{v}>>f", "{v}<>f", "{v}>|f", "{v}>&2", "{ab_1}> f", "{v}>f >g", "2>f {v}>g"]
NAME = FAKE_RM + ARGS
CONTEXTS = [
    ("first word", "{R} {N}"), ("after a semicolon", "true; {R} {N}"), ("after and", "true && {R} {N}"), ("after or", "false || {R} {N}"),
    ("after a pipe", "echo a | {R} {N}"), ("after then", "if true; then {R} {N}; fi"), ("in a subshell", "({R} {N})"),
    ("in a brace group", "{ {R} {N}; }"), ("in a substitution", "echo $({R} {N})"), ("in a backtick substitution", "echo `{R} {N}`"),
    ("after an assignment", "A=1 {R} {N}"), ("before an assignment", "{R} A=1 {N}"), ("behind env", "env {R} {N}"),
    ("behind exec", "exec {R} {N}"), ("behind command", "command {R} {N}"), ("behind nohup", "nohup {R} {N}"),
    ("behind time", "time {R} {N}"), ("behind a bang", "! {R} {N}"), ("in the background", "{R} {N} &"),
    ("a second redirection after the wrapper", "{R} env {R} {N}"),
]
CELLS = []
for _cname, _ctx in CONTEXTS:
    for _r in REDIRECTS[:8]:
        CELLS.append(("%s | %s" % (_cname, _r), _ctx.replace("{R}", _r).replace("{N}", NAME)))
for _r in REDIRECTS:
    CELLS.append(("first word | %s" % _r, "%s %s" % (_r, NAME)))
    CELLS.append(("bash -lc | %s" % _r, "%s bash -lc '%s'" % (_r, NAME)))
    CELLS.append(("eval | %s" % _r, "%s eval '%s'" % (_r, NAME)))
    CELLS.append(("xargs | %s" % _r, "echo a | %s xargs %s" % (_r, FAKE_RM)))
    CELLS.append(("sh -c | %s" % _r, "%s sh -c '%s'" % (_r, NAME)))
CELLS.append(("assignment between two redirections", "2>f A=1 >g B=2 %s" % NAME))
CELLS.append(("a name in two parts", "2>/dev/null %s %s" % (FAKE_RM, ARGS)))
# the clobbering bar: `>|f` is a redirection, `\\>|`, `'>'|` and `>>|` end in a real pipe (the review of 41ce71d19: `echo \\>| rm` ran rm)
for _t in ("\\>| %s", "\\>|%s", "\\> | %s", "echo \\>| %s", "echo a\\>| %s", "echo '>'| %s", "echo \">\"| %s", "echo \\\\\\>| %s", "echo a >| f; %s", "echo a >|f | %s",
           "echo a 2>| f | %s", "echo \\> | %s", "echo a >| f && %s"):
    CELLS.append(("bar after a greater-than: %s" % _t.replace("%s", "X"), _t % NAME))

# `{name}` descriptor redirections in front of the command name, in every context (bash 4.1+ and ksh93 run these, bash 3.2 / dash do not:
# the gate must refuse every text one of the shells runs, and the other shells' reading may only be stricter)
for _cname, _ctx in CONTEXTS:
    for _r in ("{v}>f", "{v}<<<x", "{v}>|f", "{v}>>f", "{v}<f", "{v}>&2", "{ab_1}<>f", "{v}>f {w}>g"):
        CELLS.append(("%s | %s" % (_cname, _r), _ctx.replace("{R}", _r).replace("{N}", NAME)))
# a here-document in front of the command name: its redirection word is the delimiter, the body starts on the next line
for _hd in ("<<EOF", "<<-EOF", "0<<EOF", "<<'EOF'", '<<"EOF"', "<<\\EOF", "{v}<<EOF", "2<<EOF"):
    for _cname, _ctx in (("first word", "{R} {N}"), ("behind env", "env {R} {N}"), ("behind exec", "exec {R} {N}"),
                         ("behind command", "command {R} {N}"), ("behind nohup", "nohup {R} {N}"), ("after an assignment", "A=1 {R} {N}"),
                         ("after a semicolon", "true; {R} {N}"), ("before an assignment", "{R} A=1 {N}")):
        _delim = "EOF"
        CELLS.append(("here-document %s | %s" % (_hd, _cname), _ctx.replace("{R}", _hd).replace("{N}", NAME) + "\nbody\n" + _delim))
# `echo \\>|` has no space before the name or a quote: still a pipe
for _t in ("echo \\>|%s", "echo a \\>|%s", "echo \\>|\t%s", "echo \\>| env %s", "echo \\>| A=1 %s", "echo x \\>||%s"):
    CELLS.append(("escaped greater-than, bar: %s" % _t.replace("%s", "X"), _t % NAME))

OTHER_NAMES = ["mv a b","shred x", "dd if=a of=b", "mkfs /dev/x", "sudo true", "rm -rf /nonexistent-path-a"]
SAFE = [
    "2>/dev/null ls -la", ">f echo hi", "2>&1 git status", "</dev/null cat", "<<< a cat", "3>&1 echo ok", "2>/dev/null grep -rn rm src", ">/dev/null 2>&1 true",
    "> file", ">> log", "2>/dev/null", "2> /dev/null git log", ">f >g echo a", "A=1 2>/dev/null env", "2>/dev/null python3 -c 'print(1)'",
    "2>/dev/null bash -lc 'echo hi'", "2>/dev/null eval 'echo hi'", "2>/dev/null echo rm", "2>/dev/null echo 'rm -rf later'", "<f wc -l",
    "2>/dev/null git commit -m 'remove files'", "2>/dev/null npm test", "2>/dev/null make build", ">f printf x", "2>/dev/null which rm",
    "2>/dev/null ls rm.txt", "2>/dev/null man rm", "&>/dev/null true", "<&- true", "0<&- true", "<>f true", ">|f true", "2>&- true",
    "echo a | 2>/dev/null cat", "true && 2>/dev/null echo ok", "2>/dev/null xargs echo", "2>/dev/null find . -name rm", "2>/dev/null cd /tmp",
    "2>/dev/null export A=1", "2>/dev/null grep -c rm file",
    ">|rm -rf q", ">|rm", ">|zz echo hi", "echo a >| f", "echo a >|f", "2>|f ls", ">|f echo hi", "{v}>f ls", "{v}<f cat", "2>/dev/null echo '{v}>f rm'", "echo {a,b}>f",
]
assert len(SAFE) == 51, len(SAFE)
# `>>|`, `&>|` and `<>|` are syntax errors in bash and no clobber redirection (zsh reads them as redirections that WRITE the word after,
# so they are not run against the fake rm here): the bar after them is cut, the word after it is judged as a command
BAR_DENY = ["echo x>>| rm -rf /x", "echo a &>| rm -rf /x", "echo a <>| rm -rf /x", "echo a >>|rm -rf /x"]


@unittest.skipUnless(SHELLS, "needs a shell")
class TestGrid(unittest.TestCase):
    def test_no_fail_open_in_any_shell(self):
        for name, text in CELLS:
            if verdict(text) == "deny":
                continue
            for sh in SHELLS:
                with self.subTest("%s | %s" % (name, sh[0])):
                    self.assertFalse(runs(text, sh), "FAIL-OPEN: %r in %s" % (text, sh[0]))

    def test_the_cells_really_run(self):
        ran = sum(1 for _n, text in CELLS if any_runs(text))
        self.assertGreater(ran, len(CELLS) * 3 // 4, "%d of %d cells ran" % (ran, len(CELLS)))

    def test_every_cell_a_shell_runs_is_refused(self):
        for name, text in CELLS:
            if any_runs(text):
                with self.subTest(name):
                    self.assertEqual(verdict(text), "deny", text)

    def test_the_other_banned_names(self):
        for cmd in OTHER_NAMES:
            for r in ("2>/dev/null", ">f", "<<< a", "3>&1", "2>/dev/null >f"):
                text = "%s %s" % (r, cmd)
                with self.subTest(text):
                    self.assertEqual(verdict(text), "deny", text)

    def test_git_push_behind_a_redirection(self):
        for r in ("2>/dev/null", ">f"):
            with patch.object(hook, "_is_coordinator_push_allowed", lambda: False):
                self.assertEqual(verdict("%s git push origin x" % r), "deny")


class TestSafe(unittest.TestCase):
    def test_everyday_commands_are_allowed(self):
        for text in SAFE:
            with self.subTest(text):
                self.assertEqual(verdict(text), "allow", text)


class TestSkip(unittest.TestCase):
    def test_bar_after_a_doubled_operator_is_a_pipe(self):
        for text in BAR_DENY:
            with self.subTest(text):
                self.assertEqual(verdict(text), "deny")

    def test_the_table(self):
        for text, want in [
            ("2>/dev/null rm x", 1), (">f rm x", 1), ("> f rm x", 2), ("<<< a rm x", 2), ("2>&1 rm x", 1), ("2>f >g rm x", 2),
            ("A=1 2>f rm x", 2), ("2>f A=1 rm x", 2), ("2>f A=1 >g B=2 rm x", 4), ("env 2>f rm x", 2), ("rm x", 0), ("2>f", None),
            ("{v}>f rm x", 1), ("{v}>&- rm x", 1), ("{ab_1}> f rm x", 2), ("{1v}>f rm x", 0), ("{v} >f rm x", 0), ("{v}>f {w}<g rm x", 2),
            ("> f", None), ("2>f 2>g", None), ("2> ", None),
        ]:
            with self.subTest(text):
                toks = hook._tokens(text)
                self.assertEqual(hook.command_index(toks), want)

    def test_a_quoted_word_is_no_redirection(self):
        # a word that held whitespace was quoted: `'>a b' rm` is a command called `>a b`
        toks = hook._tokens("'>a b' rm x")
        self.assertEqual(hook.command_index(toks), 0)

    def test_clobber_bar(self):
        for text, want in [
            ("a >| f", True), ("a >|f", True), ("a 2>| f", True), ("a \\>| f", False), ("a '>'| f", False), ("a \">\"| f", False),
            ("a >>| f", False), ("a &>| f", False), ("a <>| f", False), ("a \\\\>| f", True), ("a \\\\\\>| f", False), ("a | f", False), ("|", False),
            ("\\>| f", False), (">| f", True), ("\\\\>| f", True), ("\\\\\\>| f", False), (">>| f", False), ("&>| f", False),
        ]:
            with self.subTest(text):
                i = text.index("|")
                self.assertEqual(hook._is_clobber_bar(text, i), want)

    def test_skip_redirects(self):
        toks = hook._tokens("2>f > g <<< a rm")
        self.assertEqual(hook._skip_redirects(toks, 0), 5)
        self.assertEqual(hook._skip_redirects(toks, 5), 5)


class TestRealHook(unittest.TestCase):
    def _run(self, command):
        payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}, "cwd": "/tmp/agents/agent-a"})
        done = subprocess.run([sys.executable, GATE], input=payload, capture_output=True, text=True, timeout=20)
        return done.returncode, done.stderr

    def test_blocked(self):
        for cmd in ("2>/dev/null rm -rf /nonexistent-path-a", ">f rm -rf /nonexistent-path-a", "<<< a rm -rf /nonexistent-path-a",
                    "2>/dev/null bash -lc 'rm -rf /nonexistent-path-a'"):
            with self.subTest(cmd):
                code, err = self._run(cmd)
                self.assertEqual(code, 2, err)

    def test_allowed(self):
        for cmd in ("2>/dev/null ls -la", "> file", "echo a > f"):
            with self.subTest(cmd):
                code, err = self._run(cmd)
                self.assertEqual(code, 0, err)


class TestCost(unittest.TestCase):
    # SIZE 50 kB (the largest input, 4 * SIZE, is 200 kB), as in the shell-c-flags cost test: 250 kB of these shapes took 3 to 4 s on a loaded machine and the shared CI runner is
    # about 1.8 times slower than a developer machine; the quadratic readings this guards against need many seconds at 100 kB already.
    SIZE = 50000

    def _budget(self, make):
        # make(size) -> the call to measure at that size; read at SIZE and at 4 * SIZE (timing_budget.assert_linear_cpu)
        assert_linear_cpu(self, make, self.SIZE)

    def test_the_largest_size_stays_under_the_gate_cap(self):
        # Past MAX_CMD_CHARS the gate refuses a command at once: the largest reading would then measure the refusal, not the scan.
        self.assertLess(4 * self.SIZE + 2000, hook.MAX_CMD_CHARS)

    def test_many_redirections(self):
        self._budget(lambda n: lambda: verdict("2>a " * (n // 4) + "ls"))
        self._budget(lambda n: lambda: verdict("2> " * (n // 3) + "ls"))
        self._budget(lambda n: lambda: verdict(">f A=1 " * (n // 7) + "ls"))

    def test_many_segments(self):
        self._budget(lambda n: lambda: verdict("2>a ls; " * (n // 8)))

    def test_many_wrappers(self):
        self._budget(lambda n: lambda: verdict("env 2>a " * (n // 7) + "ls"))


# ----------------------------------------------------------------- mutation check
G = "destructive-gate.py"
MUTANTS = [
    ("the redirections are not skipped", G, "            i = _skip_redirects(toks, i)\n            if i == before:", "            if i == before:"),
    ("the target of a separate redirection is a word", G, "        i += 1 if m.group(1) else 2", "        i += 1"),
    ("a redirection with its target attached takes two words", G, "        i += 1 if m.group(1) else 2", "        i += 2"),
    ("a quoted word is a redirection", G, "    while i < len(toks) and not isinstance(toks[i][0], _QWord):\n        m = _SHELL_REDIRECT", "    while i < len(toks):\n        m = _SHELL_REDIRECT"),
    ("redirections and assignments are read in one pass only", G, "        while True:\n            before = i", "        for _once in range(1):\n            before = i"),
    ("a clobbering redirection is cut at its bar", G, "        if hit == '|' and _is_clobber_bar(text, i):", "        if False:"),
    ("every bar is taken for a clobbering redirection", G, "        if hit == '|' and _is_clobber_bar(text, i):", "        if hit == '|' and i > 0:"),
    ("an escaped greater-than makes a clobbering bar", G, "    if (i - 2 - k) % 2:", "    if False:"),
    ("the bar at the second character is no bar", G, "    if i < 1 or text[i - 1] != '>':", "    if i <= 1 or text[i - 1] != '>':"),
    ("a backslash at the start of the text is no escape", G, "    k = i - 2\n    while k >= 0 and text[k] == '\\\\':", "    k = i - 2\n    while k > 0 and text[k] == '\\\\':"),
    ("a doubled greater-than makes a clobbering bar", G, "    return k < 0 or text[k] not in '>&<'", "    return True"),
    ("the descriptor name is no descriptor", G, "r'^(?:[0-9]+|\\{[A-Za-z_][A-Za-z0-9_]*\\})?(?:&>>?", "r'^(?:[0-9]+)?(?:&>>?"),
    ("the redirections after a wrapper are not skipped", G, "        while True:\n            before = i", "        if _ == 0:\n          while True:\n            before = i"),
]
_DRIVER = r"""
import importlib.util, json, sys
from unittest.mock import patch
hooks, data_json = sys.argv[1], sys.argv[2]
sys.path.insert(0, hooks)
spec = importlib.util.spec_from_file_location('mutant_gate', hooks + '/destructive-gate.py')
gate = importlib.util.module_from_spec(spec); spec.loader.exec_module(gate)
class Denied(Exception): pass
def deny(msg, agent_id=None, tool_name=''): raise Denied(msg)
def verdict(cmd):
    with patch.object(gate, 'block', deny):
        try:
            gate.check_bash(cmd, 'agent-a')
        except Denied:
            return 'deny'
        except Exception:
            return 'crash'
    return 'allow'
data = json.load(open(data_json))
failed = [n for n, cmd, want in data['cells'] if verdict(cmd) != want]
for text, want in data['table']:
    got = gate.command_index(gate._tokens(text))
    if got != want:
        failed.append('index: ' + text)
for text, want in data['bars']:
    if gate._is_clobber_bar(text, text.index('|')) != want:
        failed.append('bar: ' + text)
print(json.dumps(failed))
"""
_BARS = [("a >| f", True), ("a \\>| f", False), ("a '>'| f", False), ("a >>| f", False), ("a &>| f", False), ("a <>| f", False),
         ("a \\\\>| f", True), ("a \\\\\\>| f", False), ("\\>| f", False), (">| f", True), ("\\\\>| f", True)]
_TABLE = [("{v}>f rm x", 1), ("{ab_1}> f rm x", 2), ("2>/dev/null rm x", 1), ("> f rm x", 2), ("<<< a rm x", 2), ("2>f >g rm x", 2), ("A=1 2>f rm x", 2), ("2>f A=1 rm x", 2),
          ("2>f A=1 >g B=2 rm x", 4), ("env 2>f rm x", 2), ("rm x", 0), ("2>f", None), ("'>a b' rm x", 0), ("timeout 5 2>f rm x", 3)]


class MutationCheck(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="redirect-name-mutant-")
        cells = [[n, t, "deny"] for n, t in CELLS]
        cells += [["safe %d" % i, t, "allow"] for i, t in enumerate(SAFE)]
        cells += [["other %s" % c, "2>/dev/null " + c, "deny"] for c in OTHER_NAMES]
        cells += [["bar %s" % c, c, "deny"] for c in BAR_DENY]
        cls.data_path = os.path.join(cls.root, "data.json")
        with open(cls.data_path, "w", encoding="utf-8") as fh:
            json.dump({"cells": cells, "table": _TABLE, "bars": _BARS}, fh)
        cls.driver_path = os.path.join(cls.root, "driver.py")
        with open(cls.driver_path, "w", encoding="utf-8") as fh:
            fh.write(_DRIVER)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    def _evaluate(self, hooks_dir):
        done = subprocess.run([sys.executable, "-I", self.driver_path, hooks_dir, self.data_path], capture_output=True, text=True, timeout=600)
        self.assertEqual(done.returncode, 0, done.stderr[-500:])
        return json.loads(done.stdout.strip().splitlines()[-1])

    def _mutant_dir(self, idx, fname, old, new):
        target = os.path.join(self.root, "m%d" % idx)
        shutil.copytree(_HOOKS, target, ignore=shutil.ignore_patterns("__pycache__"))
        path = os.path.join(target, fname)
        with open(path, encoding="utf-8") as fh:
            source = fh.read()
        self.assertEqual(source.count(old), 1, "mutation anchor not found exactly once: %r" % old[:70])
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(source.replace(old, new))
        return target

    def test_unmutated_hooks_pass_everything(self):
        self.assertEqual(self._evaluate(_HOOKS), [])

    def test_every_mutant_is_caught(self):
        for idx, (name, fname, old, new) in enumerate(MUTANTS):
            with self.subTest(name):
                failed = self._evaluate(self._mutant_dir(idx, fname, old, new))
                self.assertTrue(failed, "mutant survived: " + name)


if __name__ == "__main__":
    unittest.main(verbosity=2)
