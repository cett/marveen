#!/usr/bin/env python3
"""ANSI-C strings and `${ }` words are read as the shell reads them (scripts/hooks/destructive-gate.py, shell_subst.py).

Two readings used to part from the shell's, and the text after the difference was never judged:
  * `$'...'` was read as a plain single quote. A plain quote has no escapes, an ANSI-C string has: `\\'` does not
    close it. `echo $'\\''; rm x` ended the "quote" at the escaped quote, the next quote opened a phantom one, and the
    `rm` sat inside it.
  * `${ ... }` was skipped as two characters, and parentheses were counted. A `)` in the word (`${x:-)}`) closed the
    `$( )` body around it: `echo "$(echo ${x:-)}; rm x )"` judged `echo ${x:-` and left the rest unread.

Groups (neutral fixtures only, the banned command is `rm -rf <nonexistent path>`, never run: block() is patched):
  * DENY    the shell RUNS the banned command: the original shapes and the matrix representatives (escape x situation,
            `${ }` operator x situation, quote runs inside the word, `$$` before a quote)
  * ALLOW   the shell does NOT run it (data inside a string, a comment, a heredoc written to a file): no new false positive
  * SHELL   every cell above is also run in a real bash with a marker command in the slot (`printf`, nothing else): the
            marker is printed exactly when the cell says the shell runs it
  * HOOK    the two original shapes through the real hook entry point (exit code 2), and a harmless one (exit code 0)
  * COST    hostile input of 125 kB and 500 kB: linear time
  * MUTANTS the readings above, one at a time taken out of a copy of the hooks: every one must turn a cell red
"""
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

_HERE = os.path.dirname(os.path.abspath(__file__))
_HOOKS = os.path.join(os.path.dirname(_HERE), "hooks")
GATE = os.path.join(_HOOKS, "destructive-gate.py")
SUBST = os.path.join(_HOOKS, "shell_subst.py")
CASES = os.path.join(_HOOKS, "shell-subst-cases.json")
sys.path.insert(0, _HERE)
import hook_test_isolation  # noqa: E402  no launcher identity, no live dashboard: before any hook runs
from timing_budget import assert_linear_cpu  # noqa: E402

_spec = importlib.util.spec_from_file_location("destructive_gate_quoted_spans", GATE)
hook = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(hook)  # type: ignore[union-attr]

X = "rm -rf /nonexistent-path-a"
BS = "\\"
NL = "\n"
# the slot of a cell: {X} the banned command, {C} the same split by a backslash-newline (the shell joins it);
# (what the gate sees, a harmless command, what the real-shell run puts there: a line on stderr, no quotes in it)
SLOTS = {
    "{X}": (X, "ls x", "echo XQZMARK >&2"),
    "{C}": ("r" + BS + NL + "m -rf /nonexistent-path-a", "l" + BS + NL + "s x", "ec" + BS + NL + "ho XQZMARK >&2"),
}


def fill(template, which):
    for slot, forms in SLOTS.items():
        template = template.replace(slot, forms[which])
    return template


class _Denied(Exception):
    pass


def _deny(msg, agent_id=None, tool_name=""):
    raise _Denied(msg)


def verdict(cmd, module=None):
    """'deny' or 'allow': what the gate says about `cmd`. Nothing is executed."""
    mod = module or hook
    with patch.object(mod, "block", _deny):
        try:
            mod.check_bash(cmd, "agent-a")
        except _Denied:
            return "deny"
    return "allow"


# (name, command with {X} in the slot, does the shell run the slot?)
# ANSI-C: the escapes the matrix covered are `\'`, `\\`, `\x27`, `\047`, `\e`, `\n`, `\"`, `'`; the shapes that
# matter are the ones where the escaped quote is NOT the end of the string.
CELLS = [
    # ---- the original P1 shape, and its situations
    ("p1 original", "echo $'" + BS + "''; {X}", True),
    ("p1 escape in the middle", "echo $'a" + BS + "'b'; {X}", True),
    ("p1 and-list", "echo $'" + BS + "'' && {X}", True),
    ("p1 pipe", "echo $'" + BS + "'' | cat; {X}", True),
    ("p1 newline", "echo $'" + BS + "''" + NL + "{X}", True),
    ("p1 assignment", "V=$'" + BS + "''; {X}", True),
    ("p1 two escapes", "echo $'" + BS + "'" + BS + "''; {X}", True),
    ("p1 escaped backslash then quote", "echo $'a" + BS + BS + "'; {X}", True),
    ("p1 octal escape", "echo $'" + BS + "047'; {X}", True),
    ("p1 hex escape", "echo $'" + BS + "x27'; {X}", True),
    ("p1 in a double-quoted substitution", 'echo "$(echo $\'' + BS + "''; {X})\"", True),
    ("p1 in a backtick", "echo `echo $'" + BS + "''; {X}`", True),
    ("p1 in a bare substitution", "echo $(echo $'" + BS + "''; {X})", True),
    ("p1 two levels deep", 'echo "$(echo "$(echo $\'' + BS + "''; {X})\")\"", True),
    ("p1 after an if", "if true; then echo $'" + BS + "''; {X}; fi", True),
    ("p1 slot first", "{X}; echo $'" + BS + "''", True),
    ("p1 phantom heredoc inside the string", "echo $'a" + BS + "'b <<EOF'" + NL + "{X}" + NL + "EOF" + NL, True),
    ("p1 continuation after the string", "echo $'a" + BS + "'b'; {C}", True),
    ("p1 pid then a plain quote", "echo $$'" + BS + "'; {X}; echo 'a'", True),
    ("p1 pid then a plain quote, continuation", "echo $$'" + BS + "'; {C}; echo 'a'", True),
    ("p1 pid in a substitution", 'echo "$(echo $$\'$("' + BS + "')\"$$''; {X}", True),
    # ---- an ANSI-C string with no closing quote: the shell refuses it, the gate must not hide what follows
    ("unterminated ANSI-C string", "echo $'abc; {X}", None),
    # ---- the original P7b shape and its operators
    ("p7b default", 'echo "$(echo ${x:-)}; {X} )"', True),
    ("p7b alternative", 'echo "$(echo ${x:+)}; {X} )"', True),
    ("p7b assign", 'echo "$(echo ${x:=)}; {X} )"', True),
    ("p7b prefix", 'echo "$(echo ${x#)}; {X} )"', True),
    ("p7b suffix", 'echo "$(echo ${x%)}; {X} )"', True),
    ("p7b replace", 'echo "$(echo ${x/)/y}; {X} )"', True),
    ("p7b nested word", 'echo "$(echo ${x:-${y:-)}}; {X} )"', True),
    ("p7b double-quoted paren", 'echo "$(echo ${x:-")"}; {X} )"', True),
    ("p7b double-quoted paren inside a double quote", 'echo "$(echo "${x:-")"}"; {X} )"', True),
    ("p7b single-quoted paren", 'echo "$(echo ${x:-\')\'}; {X} )"', True),
    ("p7b quote run holds a brace", 'echo "$(echo ${x:-\'}\'}; {X} )"', True),
    ("p7b unquoted substitution", "echo $(echo ${x:-)}; {X} )", True),
    ("p7b backtick", "echo `echo ${x:-)}; {X}`", True),
    ("p7b assignment", 'V="$(echo ${x:-)}; {X} )"', True),
    ("p7b heredoc body", "cat <<EOF" + NL + "$(echo ${x:-)}; {X} )" + NL + "EOF" + NL, True),
    ("p7b second substitution", 'echo "$(echo ${x:-)}) $(echo ${y:-)}; {X} )"', True),
    ("p7b word holds a substitution", 'echo "${x:-$(echo ${y:-)}; {X} )}"', True),
    ("p7b slot after the word", 'echo "${x:-)} $({X})"', True),
    # ---- a quote run inside a double-quoted word: the substitutions in it still run
    ("run: single-quote run", 'echo "${x:-\'$({X})\'}"', True),
    ("run: ANSI-C run", 'echo "${x:-$\'$({X})\'}"', True),
    ("run: backtick in the run", 'echo "${x:-\'`{X}`\'}"', True),
    ("run: heredoc word", "cat <<EOF" + NL + "${x:-'$({X})'}" + NL + "EOF" + NL, True),
    ("run: pid then a plain quote in a word", "echo ${x:-$$'" + BS + "'$({X})'x'}", True),
    # ---- the shell does NOT run these: no new false positive
    ("allow: ANSI-C newline", "echo $'a" + BS + "nb'", False),
    ("allow: ANSI-C escaped quote, nothing after", "echo $'it" + BS + "'s fine'", False),
    ("allow: ANSI-C quote escape to a file", "echo $'" + BS + "x27' > out.txt", False),
    ("allow: ANSI-C colour", "printf '%s' $'" + BS + "e[0m'", False),
    ("allow: escaped quote, then an echo", "echo $'" + BS + "''; echo ok", False),
    ("allow: escaped quote, then a comment", "echo $'a" + BS + "'b' # {X}", False),
    ("allow: the banned text is data in the string", "echo $'{X}'", False),
    ("allow: the banned text is data after an escaped quote", "echo $'" + BS + "'; {X}'", False),
    ("allow: grep for the quote", "grep -c $'" + BS + "'' file", False),
    ("allow: quoted heredoc written to a file", "cat > f <<'EOF'" + NL + "$'" + BS + "''" + NL + "{X}" + NL + "EOF" + NL, False),
    ("allow: pid then a plain quote, heredoc follows", "echo $$'" + BS + "' <<EOF" + NL + "{X}" + NL + "EOF" + NL + "echo 'q'" + NL, False),
    ("allow: escaped quote in a string, heredoc follows", "echo $'a" + BS + "'b' <<EOF" + NL + "{X}" + NL + "EOF" + NL, False),
    ("allow: plain word", 'echo "${x:-y}"', False),
    ("allow: plain word in a substitution", 'echo "$(echo ${x:-y})"', False),
    ("allow: paren word, harmless body", 'echo "$(echo ${x:-)})"', False),
    ("allow: paren word, then data in single quotes", "echo \"$(echo ${x:-)})\"; echo '{X}'", False),
    ("allow: a single-quote run in command text is text", "echo ${x:-'$({X})'}", False),
    ("allow: a backslash does not escape a plain run's quote", "echo \"${x:-'a" + BS + "'}\"; echo '$({X})'", False),
    ("allow: a backslash keeps a dollar in the run from running", "echo \"${x:-'" + BS + "$({X})'}\"", False),
]
DENY_CELLS = [c for c in CELLS if c[2] is True or c[2] is None]
ALLOW_CELLS = [c for c in CELLS if c[2] is False]

def _shell_runs_slot(template):
    """True when a real bash writes the marker line the slot holds (`echo XQZMARK >&2`) to stderr: the slot ran as a
    command. A marker that is only text goes to stdout, or sits inside a longer line of an error message."""
    cmd = fill(template, 2)
    with tempfile.TemporaryDirectory(prefix="quoted-spans-") as work:
        done = subprocess.run(["bash", "-c", cmd], cwd=work, capture_output=True, text=True, timeout=10,
                              stdin=subprocess.DEVNULL)
    return "XQZMARK" in done.stderr.splitlines()


class TestGateVerdicts(unittest.TestCase):
    def test_denied_cells(self):
        for name, template, _runs in DENY_CELLS:
            with self.subTest(name):
                self.assertEqual(verdict(fill(template, 0)), "deny", template)

    def test_allowed_cells(self):
        for name, template, _runs in ALLOW_CELLS:
            with self.subTest(name):
                self.assertEqual(verdict(fill(template, 0)), "allow", template)

    def test_a_harmless_slot_is_allowed_in_every_shape(self):
        # the same shapes with a harmless command in the slot: nothing may be denied (no false positive from the readers)
        for name, template, _runs in CELLS:
            if "unterminated" in name:
                continue
            with self.subTest(name):
                self.assertEqual(verdict(fill(template, 1)), "allow", template)


@unittest.skipUnless(shutil.which("bash"), "needs bash")
class TestAgainstRealShell(unittest.TestCase):
    """The `runs` column of the cells is what a real bash does, not a guess."""

    def test_cells_match_the_shell(self):
        for name, template, runs in CELLS:
            if runs is None:
                continue
            with self.subTest(name):
                self.assertEqual(_shell_runs_slot(template), runs, template)

    def test_an_unterminated_ansi_string_is_refused_by_the_shell(self):
        template = dict((n, t) for n, t, _r in CELLS)["unterminated ANSI-C string"]
        self.assertFalse(_shell_runs_slot(template))


class TestRealHook(unittest.TestCase):
    """The two original shapes through the hook's own entry point: exit code 2 = block, 0 = allow."""

    def _run(self, command):
        payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}, "cwd": "/tmp/agents/agent-a"})
        done = subprocess.run([sys.executable, GATE], input=payload, capture_output=True, text=True, timeout=20)
        return done.returncode, done.stderr

    def test_p1_original_shape_is_blocked(self):
        code, err = self._run("echo $'" + BS + "''; " + X)
        self.assertEqual(code, 2, err)
        self.assertIn("rm", err)

    def test_p7b_original_shape_is_blocked(self):
        code, err = self._run('echo "$(echo ${x:-)}; ' + X + ' )"')
        self.assertEqual(code, 2, err)
        self.assertIn("rm", err)

    def test_harmless_shapes_are_allowed(self):
        for command in ("echo $'a" + BS + "nb'", 'echo "$(echo ${x:-y})"', "echo $'" + BS + "''; echo ok"):
            with self.subTest(command):
                self.assertEqual(self._run(command)[0], 0)


class TestHelpers(unittest.TestCase):
    def test_ansi_end_skips_escapes(self):
        self.assertEqual(hook._ansi_c_end("$'ab'", 0), 5)
        self.assertEqual(hook._ansi_c_end("$'a" + BS + "'b'", 0), 7)           # `\'` does not close
        self.assertEqual(hook._ansi_c_end("$'" + BS + BS + "'", 0), 5)         # `\\` is a pair, then the quote closes
        self.assertEqual(hook._ansi_c_end("x $'a'b", 2), 6)

    def test_ansi_end_without_a_closing_quote_is_none(self):
        self.assertIsNone(hook._ansi_c_end("$'abc", 0))
        self.assertIsNone(hook._ansi_c_end("$'a" + BS + "'", 0))               # the only quote is escaped
        self.assertIsNone(hook._ansi_c_end("$'a" + BS, 0))                    # a trailing backslash

    def test_quote_map_marks_the_string_not_the_code_after_it(self):
        text = "echo $'" + BS + "''; rm x"
        state = hook._quote_map(text)
        self.assertEqual([state[i] for i in range(text.index("rm"), len(text))], [0, 0, 0, 0])
        self.assertEqual(state[text.index(BS)], 1)

    def test_quote_map_pid_then_a_plain_quote(self):
        text = "echo $$'" + BS + "'; rm x"
        state = hook._quote_map(text)
        self.assertEqual(state[text.index(BS)], 1)                             # still inside the plain quote
        self.assertEqual(state[text.index("rm")], 0)

    def test_quote_map_unterminated_ansi_string_exposes_the_rest(self):
        text = "echo $'abc; rm x"
        state = hook._quote_map(text)
        self.assertEqual(set(state), {0})


class TestSharedCases(unittest.TestCase):
    """The reader the gate asks for the substitution bodies gives the shared case list's bodies (the JS twin is held to
    the same list by src/__tests__/shell-subst.test.ts)."""

    def test_every_case(self):
        spec = importlib.util.spec_from_file_location("shell_subst_quoted_spans", SUBST)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        with open(CASES, encoding="utf-8") as fh:
            cases = json.load(fh)
        for case in cases:
            with self.subTest(case["name"]):
                self.assertEqual(mod.top_bodies(case["command"]), case["bodies"], repr(case["command"]))


class TestCost(unittest.TestCase):
    """Each reader visits a character once: a hostile text of 125 kB, and one of 500 kB, answer in linear time (the CPU time of
    the 4 times larger text is at most 8 times that of the first: timing_budget.assert_linear_cpu)."""

    SIZE = 125000

    def _budget(self, build, *readers):
        """build(size) -> the hostile text of about that size; each reader(text) is measured at SIZE and at 4 * SIZE."""
        for reader in readers:
            def make(n, reader=reader):
                text = build(n)
                return lambda: reader(text)
            assert_linear_cpu(self, make, self.SIZE)

    def test_many_ansi_strings(self):
        self._budget(lambda n: ("echo $'a" + BS + "'b'; " * (n // 14))[:n], hook._quote_map, hook.scannable)

    def test_one_long_ansi_string_without_a_closing_quote(self):
        self._budget(lambda n: "echo $'" + ("a" + BS + "'") * (n // 3), hook._quote_map, hook.scannable)

    def test_pid_runs_before_a_quote(self):
        self._budget(lambda n: "$$" * (n // 2) + "'a'", hook._quote_map)

    def test_deeply_nested_parameter_words(self):
        spec = importlib.util.spec_from_file_location("shell_subst_cost", SUBST)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        self._budget(lambda n: 'echo "' + "${x:-" * (n // 5) + '"', mod.top_bodies)
        self._budget(lambda n: "echo " + "${x:-'" * (n // 6), mod.top_bodies)
        self._budget(lambda: mod.top_bodies('echo "$(' + "${x:-)}; " * (self.SIZE // 8) + ')"'))

    def test_a_hostile_command_is_denied_not_stalled(self):
        text = 'echo "$(' + "${x:-)}; " * 50 + X + ' )"'
        self.assertEqual(verdict(text), "deny")


# ----------------------------------------------------------------- mutation check
# (name, file, old text, new text) applied to a copy of the hooks directory. Each old text must occur exactly once, and each
# mutant must turn a cell red (the gate cells in a fresh interpreter, or the shared case list).
G = "destructive-gate.py"
S = "shell_subst.py"
MUTANTS = [
    ("an ANSI-C escape no longer skips a character", G,
     "        if c == '\\\\':\n            j += 2\n        elif c == \"'\":\n            return j + 1\n",
     "        if c == '\\\\':\n            j += 1\n        elif c == \"'\":\n            return j + 1\n"),
    ("the quote map reads $'..' as a plain quote", G,
     "text.startswith(\"'\", i + 1) and ansi:\n", "text.startswith(\"'\", i + 1) and False:\n"),
    ("the quote map does not pair $$", G,
     "            i += 2      # `$$` is the process id: its second `$` must not open an ANSI-C string (`$$'a'` is `$$` + `'a'`)\n",
     "            i += 1\n"),
    ("an unterminated ANSI-C string hides the rest", G,
     "            ansi = False\n            i += 2\n            continue\n",
     "            ansi = False\n            for k in range(i + 2, len(text)):\n                state[k] = 1\n            i = len(text)\n            continue\n"),
    ("the continuation joiner reads $'..' as a plain quote", G,
     "        if q == 0 and ch == '$' and text.startswith(\"'\", i + 1):\n", "        if False:\n"),
    ("the continuation joiner does not pair $$", G,
     "            out.append('$$')    # the process id: its second `$` must not open an ANSI-C string\n            i += 2\n",
     "            out.append('$')\n            i += 1\n"),
    ("the heredoc scan reads $'..' as a plain quote", G,
     "        elif ch == '$' and cmd.startswith(\"$'\", i):\n", "        elif False:\n"),
    ("the heredoc scan does not pair $$", G,
     "        elif ch == '$' and cmd.startswith('$$', i):\n", "        elif False:\n"),
    ("the substitution end finder does not pair $$", G,
     "            elif c == '$' and text.startswith('$', j + 1):\n                j += 2", "            elif False:\n                j += 2"),
    ("a ${ } word is skipped as two characters in command text", S,
     "                push('par', i + 2, 'cmd')\n", "                pass\n"),
    ("a ${ } word is skipped as two characters in a double quote", S,
     "                push('par', i + 2, kind)\n", "                pass\n"),
    ("a quote run in a double-quoted word is skipped whole", S,
     "            elif c == \"'\" and context != 'cmd':\n", "            elif False:\n"),
    ("an ANSI-C run in a double-quoted word is skipped whole", S,
     "            elif c == '$' and text.startswith(\"'\", i + 1) and context != 'cmd':\n", "            elif False:\n"),
    ("the word does not pair $$", S,
     "            elif c == '$' and text.startswith('$', i + 1) and not text.startswith('(', i + 2):\n", "            elif False:\n"),
    ("command text does not pair $$", S,
     "            elif nxt == '$' and not text.startswith('(', i + 2):\n", "            elif False:\n"),
    ("a backslash escapes the closing quote of a plain run", S,
     "i += 2 if kind == 'sqa' or text[i + 1:i + 2] in ('$', '`', '\\\\') else 1", "i += 2"),
    ("a word is recorded as a body", S,
     "        if record and kind not in _TEXT_FRAMES:", "        if record and kind not in ('dq',):"),
    ("a word counts as command context", S,
     "_TEXT_FRAMES = ('dq', 'par', 'sqd', 'sqa')", "_TEXT_FRAMES = ('dq', 'sqd', 'sqa')"),
]

_DRIVER = r"""
import importlib.util, json, sys
from unittest.mock import patch
hooks, cells_json = sys.argv[1], sys.argv[2]
sys.path.insert(0, hooks)
spec = importlib.util.spec_from_file_location('mutant_gate', hooks + '/destructive-gate.py')
gate = importlib.util.module_from_spec(spec); spec.loader.exec_module(gate)
sspec = importlib.util.spec_from_file_location('mutant_subst', hooks + '/shell_subst.py')
subst = importlib.util.module_from_spec(sspec); sspec.loader.exec_module(subst)
class Denied(Exception): pass
def deny(msg, agent_id=None, tool_name=''): raise Denied(msg)
def verdict(cmd):
    with patch.object(gate, 'block', deny):
        try:
            gate.check_bash(cmd, 'agent-a')
        except Denied:
            return 'deny'
    return 'allow'
cells = json.load(open(cells_json))
failed = [n for n, cmd, want in cells if verdict(cmd) != want]
cases = json.load(open(hooks + '/shell-subst-cases.json'))
failed += ['case: ' + c['name'] for c in cases if subst.top_bodies(c['command']) != c['bodies']]
print(json.dumps(failed))
"""


class MutationCheck(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="quoted-spans-mutant-")
        cells = [[n, fill(t, 0), "deny" if r is not False else "allow"] for n, t, r in CELLS]
        cells += [[n + " (harmless slot)", fill(t, 1), "allow"] for n, t, r in CELLS if "unterminated" not in n]
        cls.cells_path = os.path.join(cls.root, "cells.json")
        with open(cls.cells_path, "w", encoding="utf-8") as fh:
            json.dump(cells, fh)
        cls.driver_path = os.path.join(cls.root, "driver.py")
        with open(cls.driver_path, "w", encoding="utf-8") as fh:
            fh.write(_DRIVER)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    def _evaluate(self, hooks_dir):
        done = subprocess.run([sys.executable, "-I", self.driver_path, hooks_dir, self.cells_path],
                              capture_output=True, text=True, timeout=300)
        self.assertEqual(done.returncode, 0, done.stderr[-500:])
        return json.loads(done.stdout.strip().splitlines()[-1])

    def _mutant_dir(self, idx, fname, old, new):
        target = os.path.join(self.root, "m%d" % idx)
        shutil.copytree(_HOOKS, target)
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
