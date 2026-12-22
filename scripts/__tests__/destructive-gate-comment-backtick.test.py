#!/usr/bin/env python3
"""Comments and backtick substitutions are read as the shell reads them (scripts/hooks/destructive-gate.py).

Two readings used to part from the shell's, and the text after the difference was never judged:
  * a quote character inside a COMMENT flipped the quote state. `echo hi # it's` + newline + `rm x` opened a phantom
    single quote at the apostrophe; the quote of the NEXT line closed it, and the `rm` sat between them as "data".
  * a quote inside a BACKTICK substitution outside quotes ran on past the closing backtick. The body of a backtick
    is a scope of its own: `echo `echo 'a`; rm x` runs the `rm` (the quote belongs to the body, whose own syntax
    error does not stop the command around it).

Groups (neutral fixtures only, the banned command is `rm -rf <nonexistent path>`, never run: block() is patched):
  * DENY    the shell RUNS the banned command: the original shapes and the matrix (situation x comment/backtick shape)
  * ALLOW   the shell does NOT run it (data inside a quote the old reading got wrong, data in a comment): no new false positive
  * SHELL   every cell above is also run in a real bash with a marker command in the slot: the marker is printed
            exactly when the cell says the shell runs it
  * HOOK    one original shape per reading through the real hook entry point (exit code 2), and a harmless one (exit code 0)
  * COST    hostile input of 125 kB and 500 kB: linear time
  * MUTANTS the readings above, one at a time taken out of a copy of the hooks: every one must turn a cell red
"""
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
import hook_test_isolation  # noqa: E402  no launcher identity, no live dashboard: before any hook runs
from timing_budget import assert_linear_cpu  # noqa: E402

_spec = importlib.util.spec_from_file_location("destructive_gate_comment_backtick", GATE)
hook = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(hook)  # type: ignore[union-attr]

X = "rm -rf /nonexistent-path-a"
BS = "\\"
NL = "\n"
BT = "`"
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


# (name, command with {X} in the slot, does the shell run the slot?  None = the shell refuses the command)
CELLS = [
    # ---- comments: the quote characters in a comment open nothing
    ("comment: apostrophe, slot on the next line", "echo hi # it's" + NL + "{X}", True),
    ("comment: double quote, slot on the next line", 'echo hi # say "x' + NL + "{X}", True),
    ("comment: backtick, slot on the next line", "echo hi # a" + BT + "b" + NL + "{X}", True),
    ("comment: dollar-quote, slot on the next line", "echo hi # $'" + NL + "{X}", True),
    ("comment: apostrophe after a semicolon", "true; # it's" + NL + "{X}", True),
    ("comment: apostrophe after an and-list", "true && # it's" + NL + "{X}", True),
    ("comment: apostrophe glued after a semicolon", "true;# it's" + NL + "{X}", True),
    ("comment: apostrophe glued after an and-list", "true&&# it's" + NL + "{X}", True),
    ("comment: apostrophe glued after an opening parenthesis", "(# it's" + NL + "{X})", True),
    ("comment: apostrophe glued after a pipe", "echo hi |# it's" + NL + "cat; {X}", True),
    ("hash in a word: a quote runs over lines", "echo a#b 'c" + NL + "d'; {X}", True),
    ("hash in a word: continuation split slot", "echo a#b; {C}", True),
    ("comment: apostrophe on a line of its own", "# it's" + NL + "{X}", True),
    ("comment: apostrophe after a tab", "echo hi\t# it's" + NL + "{X}", True),
    ("comment: apostrophe in a parenthesised group", "(echo hi # it's" + NL + "{X})", True),
    ("comment: apostrophe, slot after a second comment", "echo a # it's" + NL + "echo b # it's" + NL + "{X}", True),
    ("comment: apostrophe, continuation split slot", "echo hi # it's" + NL + "{C}", True),
    ("comment: apostrophe in a bare substitution", "echo $(echo hi # it's" + NL + "{X})", True),
    ("comment: apostrophe in a double-quoted substitution", 'echo "$(echo hi # it\'s' + NL + '{X})"', True),
    ("comment: apostrophe in a backtick", "echo " + BT + "echo hi # it's" + NL + "{X}" + BT, True),
    ("comment: apostrophe after a heredoc", "cat <<EOF" + NL + "a" + NL + "EOF" + NL + "# it's" + NL + "{X}", True),
    ("comment: apostrophe in an if", "if true; then # it's" + NL + "{X}; fi", True),
    # ---- backtick: the quotes of its body end with it
    ("bt: single quote left open", "echo " + BT + "echo 'a" + BT + "; {X}", True),
    ("bt: double quote left open", "echo " + BT + 'echo "a' + BT + "; {X}", True),
    ("bt: dollar-quote left open", "echo " + BT + "echo $'a" + BT + "; {X}", True),
    ("bt: and-list", "echo " + BT + "echo 'a" + BT + " && {X}", True),
    ("bt: pipe", "echo " + BT + "echo 'a" + BT + " | cat; {X}", True),
    ("bt: newline", "echo " + BT + "echo 'a" + BT + NL + "{X}", True),
    ("bt: assignment", "V=" + BT + "echo 'a" + BT + "; {X}", True),
    ("bt: slot first", "{X}; echo " + BT + "echo 'a" + BT, True),
    ("bt: after an if", "if true; then echo " + BT + "echo 'a" + BT + "; {X}; fi", True),
    ("bt: two backticks", "echo " + BT + "echo 'a" + BT + " " + BT + 'echo "b' + BT + "; {X}", True),
    ("bt: continuation split slot", "echo " + BT + "echo 'a" + BT + "; {C}", True),
    ("bt: the slot is the body", "echo " + BT + "{X}" + BT, True),
    ("bt: the slot after a quote in the body", "echo " + BT + "echo 'a'; {X}" + BT, True),
    ("bt: escaped backtick inside the body", "echo " + BT + "echo " + BS + BT + "ls" + BS + BT + BT + "; {X}", True),
    ("bt: escaped backtick, quote left open", "echo " + BT + "echo " + BS + BT + "'a" + BS + BT + BT + "; {X}", True),
    ("bt: in a double-quoted word, quote left open", 'echo "' + BT + "echo 'a" + BT + '"; {X}', True),
    ("bt: phantom heredoc inside the body", "echo " + BT + "echo 'a <<EOF" + BT + NL + "{X}" + NL + "EOF" + NL, True),
    # ---- an unclosed backtick: the shell refuses it, the gate must not hide what follows
    ("unterminated backtick", "echo " + BT + "echo a; {X}", None),
    # ---- a `#` that is NOT at the start of a word opens no comment: its quote opens a quote, the slot behind it runs
    ("hash after an escaped space", "echo a" + BS + " #'" + NL + "foo'; {X}", True),
    ("hash after an escaped semicolon", "echo a" + BS + ";#'" + NL + "foo'; {X}", True),
    ("hash after a substitution", "echo $(true)#'" + NL + "foo'; {X}", True),
    ("hash after an arithmetic expansion", "echo $((1))#'" + NL + "foo'; {X}", True),
    ("hash after a process substitution", "cat <(true)#'" + NL + "foo'; {X}", True),
    ("hash after a continuation inside a word", "echo a" + BS + NL + "#'" + NL + "foo'; {X}", True),
    ("hash after an escaped space, phantom heredoc in the quote", "echo a" + BS + " #'" + NL + "cat <<EOF" + NL + "'; {X}" + NL + "EOF" + NL, True),
    ("hash after a substitution, phantom heredoc in the quote", "echo $(true)#'" + NL + "cat <<EOF" + NL + "'; {X}" + NL + "EOF" + NL, True),
    ("hash after an arithmetic expansion, phantom heredoc in the quote", "echo $((1))#'" + NL + "cat <<EOF" + NL + "'; {X}" + NL + "EOF" + NL, True),
    ("hash after a process substitution, phantom heredoc in the quote", "cat <(true)#'" + NL + "cat <<EOF" + NL + "'; {X}" + NL + "EOF" + NL, True),
    ("hash after an escaped space, continuation split slot", "echo a" + BS + " #; {C}", True),
    ("hash after an escaped semicolon, continuation split slot", "echo a" + BS + ";#; {C}", True),
    ("hash after a substitution, continuation split slot", "echo $(true)#; {C}", True),
    ("hash after an arithmetic expansion, continuation split slot", "echo $((1))#; {C}", True),
    ("hash after a process substitution, continuation split slot", "cat <(true)#; {C}", True),
    # ---- a `)` closes a `case` pattern inside a substitution: the `#` after the substitution is part of a word (a parser
    # tells the cases apart, the gate refuses them)
    ("hash after a substitution that holds a case pattern", "echo $(case x in a) true;; esac)#'" + NL + "foo'; {X}", True),
    ("hash after a substitution that holds two case patterns", "echo $(case x in a) true;; b) true;; esac)#'" + NL + "foo'; {X}", True),
    ("hash after a substitution, behind a quoted one", "echo 'a)#b'; echo $(true)#'" + NL + "foo'; {X}", True),
    ("hash after a substitution, behind an escaped one", "echo a" + BS + ")#b; echo $(true)#'" + NL + "foo'; {X}", True),
    ("hash after a case pattern is a comment", "case x in a)# it's" + NL + "true;; esac" + NL + "{X}", True),
    ("hash after a case pattern, continuation split slot", "case x in a)# it's" + NL + "true;; esac" + NL + "{C}", True),
    # ---- a `#` that IS at the start of a word still opens a comment (after a plain group, after a continuation)
    ("comment after a plain subshell", "(true)# it's" + NL + "{X}", True),
    ("comment after a plain subshell, phantom heredoc", "(true)# it's" + NL + "cat <<EOF" + NL + "a" + NL + "EOF" + NL + "{X}", True),
    ("comment after a continuation behind a space", "echo a " + BS + NL + "# it's" + NL + "{X}", True),
    ("comment after a plain group, continuation split slot", "(true)# it's" + NL + "{C}", True),
    # ---- a line that starts with `#` inside a quote that runs over lines is data: its closing quote closes the quote
    ("hash line closes a quote that runs over lines", "echo 'a" + NL + "#'" + NL + "{X}", True),
    ("hash line closes a double quote that runs over lines", 'echo "a' + NL + '#"' + NL + "{X}", True),
    # ---- the body of a backtick is unescaped by the shell before it is read
    ("bt: escaped backslash then a quote", "echo " + BT + "echo " + BS + BS + "'; {X}" + BT, True),
    ("bt: escaped backslash then a quote, slot after", "echo " + BT + "echo " + BS + BS + "'" + BT + "; {X}", True),
    ("bt: escaped backslash then a quote, comment closes it", "echo " + BT + "echo " + BS + BS + "'; {X} #'" + BT, True),
    ("bt: escaped dollar then a quote", "echo " + BT + "echo " + BS + "$'a" + BT + "; {X}", True),
    ("bt: nested backtick, quote left open", "echo " + BT + "echo " + BS + BT + "echo '" + BS + BT + "; {X}" + BT, True),
    ("bt: nested backtick, quoted data", "echo " + BT + "echo " + BS + BT + "echo 'a'" + BS + BT + BT + "; {X}", True),
    ("bt: escaped backslash, continuation split slot", "echo " + BT + "echo " + BS + BS + "'; {C}" + BT, True),
    # ---- the shell does NOT run these: no new false positive
    ("allow: apostrophe in a comment, slot is data in quotes", "echo hi # it's" + NL + "echo '{X}'", False),
    ("allow: double quote in a comment, slot is data in quotes", 'echo hi # say "x' + NL + "echo '{X}'", False),
    ("allow: apostrophe in a comment, slot is data in double quotes", "echo hi # it's" + NL + 'echo "{X}"', False),
    ("allow: apostrophe in a comment, quoted heredoc", "echo hi # it's" + NL + "cat > f <<'EOF'" + NL + "{X}" + NL + "EOF" + NL, False),
    ("allow: hash in a word opens no comment", "echo a#b" + NL + "echo '{X}'", False),
    ("allow: hash in a single quote", "echo '# x' ; echo '{X}'", False),
    ("allow: bt: slot is data in quotes after the body", "echo " + BT + "echo 'a" + BT + "; echo '{X}'", False),
    ("allow: bt: slot is data in double quotes after the body", "echo " + BT + "echo 'a" + BT + '; echo "{X}"', False),
    ("allow: bt: two bodies, slot is data between them", "echo " + BT + "echo 'a" + BT + " '{X}' " + BT + "echo 'b" + BT, False),
    ("allow: bt: a backtick in single quotes is text", "echo '" + BT + "'; echo '{X}'", False),
    ("allow: bt: a backtick in double quotes holds the slot as data", 'echo "' + BT + "echo '{X}'" + BT + '"', False),
    ("allow: bt: slot is data in a quote inside the body", "echo " + BT + "echo '{X}'" + BT, False),
    ("allow: bt: slot is data in a double quote inside the body", "echo " + BT + 'echo "{X}"' + BT, False),
    ("allow: bt: heredoc after the body holds the slot as data", "echo " + BT + "echo 'a" + BT + "; cat <<EOF" + NL + "{X}" + NL + "EOF" + NL, False),
    ("allow: comment, then a separator inside quotes holding the slot", "echo hi # c" + NL + "echo 'a; {X}'", False),
    ("allow: bt: a separator inside quotes in the body holds the slot", "echo " + BT + "echo 'a; {X}'" + BT, False),
    ("allow: bt: a quote glued to the closing backtick opens a quote", "echo " + BT + "echo hi" + BT + "'; {X}'", False),
    ("allow: a hash after a parenthesis inside single quotes is data", "echo 'a)#b'; echo '{X}'", False),
    ("allow: a hash after a parenthesis inside double quotes is data", 'echo "(a)#1"; echo "{X}"', False),
    ("allow: a hash after an escaped parenthesis is part of a word", "echo a" + BS + ")#b" + NL + "echo '{X}'", False),
    ("allow: a parenthesis then a space then a comment", "(true) # it's" + NL + "echo '{X}'", False),
    ("allow: bt: harmless body", "echo " + BT + "echo ok" + BT, False),
]


def refused_by_design(name, template):
    """A command with an unquoted, unescaped `)` right before a `#` is refused whatever it runs: the shell reads the `#` by
    what the `)` closes (see destructive-gate.py, _paren_hash). Cells of that shape have no harmless-slot twin. (The `allow:`
    cells that hold a `)#` hold it quoted or escaped.)"""
    return not name.startswith("allow:") and ")#" in template.replace(BS + ")#", "")


DENY_CELLS = [c for c in CELLS if c[2] is True or c[2] is None]
ALLOW_CELLS = [c for c in CELLS if c[2] is False]


def _shell_runs_slot(template):
    """True when a real bash writes the marker line the slot holds (`echo XQZMARK >&2`) to stderr: the slot ran as a
    command. A marker that is only text goes to stdout, or sits inside a longer line of an error message."""
    cmd = fill(template, 2)
    with tempfile.TemporaryDirectory(prefix="comment-backtick-") as work:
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
            if "unterminated" in name or refused_by_design(name, template):
                continue
            with self.subTest(name):
                self.assertEqual(verdict(fill(template, 1)), "allow", template)

    def test_a_hash_after_a_parenthesis_is_refused_whatever_runs(self):
        # the over-refusal is the price of not guessing: a space between the `)` and the `#` is the way out
        for name, template, _runs in CELLS:
            if refused_by_design(name, template):
                with self.subTest(name):
                    self.assertEqual(verdict(fill(template, 1)), "deny", template)
        self.assertEqual(verdict("(true) # note" + NL + "ls x"), "allow")
        self.assertEqual(verdict("echo $(true) # note" + NL + "ls x"), "allow")


@unittest.skipUnless(shutil.which("bash"), "needs bash")
class TestAgainstRealShell(unittest.TestCase):
    """The `runs` column of the cells is what a real bash does, not a guess."""

    def test_cells_match_the_shell(self):
        for name, template, runs in CELLS:
            if runs is None:
                continue
            with self.subTest(name):
                self.assertEqual(_shell_runs_slot(template), runs, template)

    def test_an_unterminated_backtick_is_refused_by_the_shell(self):
        template = dict((n, t) for n, t, _r in CELLS)["unterminated backtick"]
        self.assertFalse(_shell_runs_slot(template))


class TestRealHook(unittest.TestCase):
    """One original shape per reading through the hook's own entry point: exit code 2 = block, 0 = allow."""

    def _run(self, command):
        payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}, "cwd": "/tmp/agents/agent-a"})
        done = subprocess.run([sys.executable, GATE], input=payload, capture_output=True, text=True, timeout=20)
        return done.returncode, done.stderr

    def test_comment_shape_is_blocked(self):
        code, err = self._run("echo hi # it's" + NL + X)
        self.assertEqual(code, 2, err)
        self.assertIn("rm", err)

    def test_backtick_shape_is_blocked(self):
        code, err = self._run("echo " + BT + "echo 'a" + BT + "; " + X)
        self.assertEqual(code, 2, err)
        self.assertIn("rm", err)

    def test_harmless_shapes_are_allowed(self):
        for command in ("echo hi # it's" + NL + "echo ok", "echo " + BT + "echo 'a" + BT + "; echo ok",
                        "echo hi # it's" + NL + "echo '" + X + "'"):
            with self.subTest(command):
                self.assertEqual(self._run(command)[0], 0)


class TestHelpers(unittest.TestCase):
    def test_backtick_end_finds_the_next_unescaped_backtick(self):
        self.assertEqual(hook._backtick_end("`ab`", 0), 4)
        self.assertEqual(hook._backtick_end("x `a'b` y", 2), 7)                 # a quote in the body does not matter
        self.assertEqual(hook._backtick_end("`a" + BS + BT + "b`", 0), 6)       # an escaped backtick does not close
        self.assertEqual(hook._backtick_end("`a" + BS + BS + "`", 0), 5)        # `\\` is a pair, then the backtick closes

    def test_backtick_end_without_a_closing_backtick_is_none(self):
        self.assertIsNone(hook._backtick_end("`abc", 0))
        self.assertIsNone(hook._backtick_end("`a" + BS + BT, 0))               # the only backtick is escaped
        self.assertIsNone(hook._backtick_end("`a" + BS, 0))                    # a trailing backslash

    def test_quote_map_a_comment_opens_no_quote(self):
        text = "echo hi # it's" + NL + "rm x"
        state = hook._quote_map(text)
        self.assertEqual(set(state), {0})

    def test_quote_map_a_hash_inside_a_word_is_no_comment(self):
        text = "echo a#b 'c" + NL + "d' rm x"
        state = hook._quote_map(text)
        self.assertEqual(state[text.index("'") + 1], 1)                       # the quote after `a#b` still opens
        self.assertEqual(state[text.index("rm")], 0)

    def test_quote_map_a_backtick_body_ends_with_the_backtick(self):
        text = "echo " + BT + "echo 'a" + BT + "; rm x"
        state = hook._quote_map(text)
        self.assertEqual([state[i] for i in range(text.index("rm"), len(text))], [0, 0, 0, 0])
        self.assertEqual(state[text.index("'") + 1], 1)                        # the open quote is read INSIDE the body

    def test_quote_map_an_unclosed_backtick_reads_flat(self):
        text = "echo " + BT + "echo 'a; rm x"
        state = hook._quote_map(text)
        self.assertEqual(state[text.index("rm")], 1)                           # as before: the quote runs on

    def test_comment_prefix_covers_the_shell_word_starts(self):
        for ch in " \t\n;|&()<>":
            self.assertIn(ch, hook._COMMENT_AFTER)
        for ch in "a'\"$`":
            self.assertNotIn(ch, hook._COMMENT_AFTER)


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

    def test_many_comments_with_quotes(self):
        self._budget(lambda n: ("echo a # it's" + NL) * (n // 14), hook._quote_map, hook.scannable)

    def test_one_long_comment(self):
        self._budget(lambda n: "echo a # " + "it's \"x` " * (n // 9), hook._quote_map, hook.scannable)

    def test_many_backtick_bodies(self):
        self._budget(lambda n: ("echo " + BT + "echo 'a" + BT + "; ") * (n // 20), hook._quote_map, hook.scannable)

    def test_one_long_backtick_without_a_closing_backtick(self):
        self._budget(lambda n: "echo " + BT + ("a" + BS + BT) * (n // 3), hook._quote_map, hook.scannable)

    def test_an_unclosed_backtick_before_many_escaped_ones(self):
        self._budget(lambda n: BT + ("x " + BS + BT) * (n // 4), hook._quote_map)

    def test_a_hostile_command_is_denied_not_stalled(self):
        text = ("echo a # it's" + NL) * 50 + ("echo " + BT + "echo 'a" + BT + "; ") * 50 + X
        self.assertEqual(verdict(text), "deny")


# ----------------------------------------------------------------- mutation check
# (name, file, old text, new text) applied to a copy of the hooks directory. Each old text must occur exactly once, and each
# mutant must turn a cell red (the gate cells in a fresh interpreter).
G = "destructive-gate.py"
MUTANTS = [
    ("the quote map reads a comment as command text", G,
     "        if q == 0 and ch == '#' and _comment_opens(text, i, escaped):\n            # A COMMENT",
     "        if False:\n            # A COMMENT"),
    ("the quote map reads no comment after a semicolon", G,
     "_COMMENT_AFTER = ' \\t\\n;|&()<>'", "_COMMENT_AFTER = ' \\t\\n|&()<>'"),
    ("the quote map reads no comment after a tab", G,
     "_COMMENT_AFTER = ' \\t\\n;|&()<>'", "_COMMENT_AFTER = ' \\n;|&()<>'"),
    ("the quote map reads no comment after an opening parenthesis", G,
     "_COMMENT_AFTER = ' \\t\\n;|&()<>'", "_COMMENT_AFTER = ' \\t\\n;|&)<>'"),
    ("the quote map reads a comment from the middle of a word", G,
     "        if q == 0 and ch == '#' and _comment_opens(text, i, escaped):\n            # A COMMENT",
     "        if q == 0 and ch == '#':\n            # A COMMENT"),
    ("a comment runs to the end of the text", G,
     "            i = len(text) if e < 0 else e\n            continue\n        if q == 0 and ch == '`':",
     "            i = len(text)\n            continue\n        if q == 0 and ch == '`':"),
    ("the quote map reads a backtick body as part of the surrounding quotes", G,
     "        if q == 0 and ch == '`':\n            # A backtick substitution OUTSIDE quotes",
     "        if False:\n            # A backtick substitution OUTSIDE quotes"),
    ("the quote map marks no state inside a backtick body", G,
     "                    state[i + 1:end - 1] = _quote_map(text[i + 1:end - 1])\n", "                    pass\n"),
    # (no cell tells this one apart: the body is judged as a command of its own as well, and that reading catches every shape
    # a cell can hold; the DRIVER's function-level check below does)
    ("the quote map reads the raw quotes of a backtick body that holds a backslash", G,
     "                if '\\\\' not in text[i + 1:end - 1]:\n", "                if True:\n"),
    ("the backtick end ignores a backslash", G,
     "        j += 2 if text[j] == '\\\\' else 1\n    return j + 1 if j < n else None",
     "        j += 1\n    return j + 1 if j < n else None"),
    ("the backtick end skips the closing backtick", G,
     "    return j + 1 if j < n else None\n\n\ndef _comment_opens",
     "    return j + 2 if j < n else None\n\n\ndef _comment_opens"),
    ("the heredoc scan reads a comment as command text", G,
     "        elif ch == '#' and _comment_opens(cmd, i, escaped):", "        elif False:"),
    ("the heredoc scan reads a backtick body as part of the surrounding quotes", G,
     "        elif ch == '`' and _backtick_end(cmd, i) is not None:", "        elif False:"),
    ("the continuation joiner reads a backtick body as part of the surrounding quotes", G,
     "        if q == 0 and ch == '`':\n            # a backtick substitution is a scope of its own: a quote in its body ends with it, and",
     "        if False:\n            # a backtick substitution is a scope of its own: a quote in its body ends with it, and"),
    ("the continuation joiner reads a comment from the middle of a word", G,
     "        if q == 0 and ch == '#' and _comment_opens(text, i, escaped):\n            # An unquoted",
     "        if q == 0 and ch == '#':\n            # An unquoted"),
    # ---- the word start: what the character before the `#` is for the shell
    ("an escaped character ends a word", G,
     "    if p in escaped:\n        return False", "    if False:\n        return False"),
    ("a backslash-newline is a character", G,
     "    while p >= 1 and p in escaped and text[p] == '\\n':\n        p -= 2", "    while False:\n        p -= 2"),
    ("the quote map does not record an escaped character", G,
     "            state[i + 1] = q\n            escaped.add(i + 1)\n", "            state[i + 1] = q\n"),
    ("the heredoc scan does not record an escaped character", G,
     "        if ch == '\\\\':\n            escaped.add(i + 1)\n            i += 2", "        if ch == '\\\\':\n            i += 2"),
    ("the continuation joiner does not record an escaped character", G,
     "        if ch == '\\\\' and i + 1 < n:\n            escaped.add(i + 1)\n", "        if ch == '\\\\' and i + 1 < n:\n"),
    # ---- a `)` right before a `#`: the shell reads the `#` by what the `)` closes, so the gate refuses the command
    ("a hash after a closing parenthesis is not refused", G,
     "    if _paren_hash(text):\n", "    if False:\n"),
    ("a hash after an ESCAPED closing parenthesis is refused", G,
     "        if state[k] == 0 and state[k + 1] == 0 and slashes % 2 == 0:", "        if state[k] == 0 and state[k + 1] == 0:"),
    ("a hash after a quoted closing parenthesis is refused", G,
     "        if state[k] == 0 and state[k + 1] == 0 and slashes % 2 == 0:", "        if slashes % 2 == 0:"),
    ("only the first closing parenthesis before a hash is looked at", G,
     "        k = text.find(')#', k + 1)\n    return False", "        break\n    return False"),
    # (same: the body's own judgement joins it again; the DRIVER's function-level check below catches it)
    ("the continuation joiner removes a backslash-newline only outside a backtick body", G,
     "out.append('`' + text[i + 1:end - 1].replace('\\\\\\n', '') + '`')", "out.append('`' + text[i + 1:end - 1] + '`')"),
    # ---- a line that starts with `#`
    ("a line that starts with a hash is blanked inside a quote", G,
     " and not continued and state[pos + len(ln) - len(stripped)] == 0:", " and not continued:"),
    ("a line that starts with a hash is blanked after a continuation", G,
     " and not continued and state[pos + len(ln) - len(stripped)] == 0:", " and state[pos + len(ln) - len(stripped)] == 0:"),
]

_DRIVER = r"""
import importlib.util, json, sys
from unittest.mock import patch
hooks, cells_json = sys.argv[1], sys.argv[2]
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
    return 'allow'
cells = json.load(open(cells_json))
failed = [n for n, cmd, want in cells if verdict(cmd) != want]
# function-level checks of the two defence-in-depth readings no whole command tells apart (the body is judged on its own as well)
BS, BT = chr(92), chr(96)
body = 'echo ' + BT + 'echo ' + BS + BS + "'; rm x #'" + BT
if set(gate._quote_map(body)) != {0}:
    failed.append('state: a backtick body that holds a backslash keeps state 0')
if gate._join_continuations('echo ' + BT + 'r' + BS + chr(10) + 'm x' + BT) != 'echo ' + BT + 'rm x' + BT:
    failed.append('join: a backslash-newline in a backtick body goes')
print(json.dumps(failed))
"""


class MutationCheck(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="comment-backtick-mutant-")
        cells = [[n, fill(t, 0), "deny" if r is not False else "allow"] for n, t, r in CELLS]
        cells += [[n + " (harmless slot)", fill(t, 1), "deny" if refused_by_design(n, t) else "allow"]
                  for n, t, r in CELLS if "unterminated" not in n]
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
