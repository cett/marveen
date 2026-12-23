#!/usr/bin/env python3
"""The words in front of the command name are read as ONE word each (scripts/hooks/destructive-gate.py: _tokens, _skip_redirects,
_flat_extra_segments; scripts/hooks/shell_subst.py: top_bodies(spans=)).

The reader of the words before the command name used to take a blank INSIDE a quoted, escaped or `$( )` word for the end of the
word, so a banned command behind such a word was read as an argument:
  A) a redirection whose target holds a blank, written attached to the operator: `>'f g' rm`, `>"f g" rm`, `>$'f g' rm`, `>f\\ g rm`,
     `{v}>'f g' rm` (the spaced form `> 'f g' rm` was already read right);
  B) an assignment or a redirection target with a command substitution: `x=$(echo 1) rm`, `>$(echo f) rm`, and an assignment with an
     escaped blank, `x=a\\ b >f rm`.

Groups (neutral fixtures; the banned command is the FAKE external `rm`, an absolute path to a script that touches a marker file):
  * GRID     the same text through every shell found (bash 5, bash 3.2, zsh, sh, dash, ksh) as `shell -c TEXT`: the gate must refuse
             every text that ANY shell runs as the fake rm (0 fail-open), and every text one runs must be refused
  * SAFE     everyday commands and quoted mentions with the same words: nothing is refused
  * TOKENS   the tokenizer on a table (escaped blank, escaped backslash, single quote, quote-led word)
  * SPANS    shell_subst.top_bodies(spans=) on a table, and _flat_extra_segments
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
import shell_subst  # noqa: E402

_spec = importlib.util.spec_from_file_location("destructive_gate_redirect_word", GATE)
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
_ROOT = tempfile.mkdtemp(prefix="redirect-word-")
atexit.register(shutil.rmtree, _ROOT, True)
_FAKE = os.path.join(_ROOT, "fakebin")
os.makedirs(_FAKE)
with open(os.path.join(_FAKE, "rm"), "w", encoding="utf-8") as _fh:
    _fh.write('#!/bin/sh\necho X >> "$XQZ_MARK"\n')
os.chmod(os.path.join(_FAKE, "rm"), 0o755)
FAKE_RM = os.path.join(_FAKE, "rm")
ARGS = " -rf /nonexistent-path-a"
NAME = FAKE_RM + ARGS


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
_RAN = {}


def runs(cmd, shell):
    """True when the shell, given `cmd` as its command line, ran the fake rm. The marker is `M`; the redirect targets of the cells are
    `f`, `f g` (an `<` target has to exist), never `M` (this file system ignores case)."""
    key = (cmd, shell[0])
    if key in _RAN:
        return _RAN[key]
    with tempfile.TemporaryDirectory(prefix="redirect-word-w-", dir=_ROOT, ignore_cleanup_errors=True) as work:
        for existing in ("f", "f g"):
            with open(os.path.join(work, existing), "w", encoding="utf-8") as fh:
                fh.write("x\n")
        mark = os.path.join(work, "M")
        env = {"PATH": "/usr/bin:/bin", "HOME": work, "XQZ_MARK": mark, "TERM": "dumb"}
        try:
            subprocess.run([shell[1], "-c", cmd], cwd=work, env=env, capture_output=True, timeout=15, stdin=subprocess.DEVNULL)
            out = os.path.exists(mark)
        except Exception:
            out = False
    _RAN[key] = out
    return out


def any_runs(cmd):
    return any(runs(cmd, sh) for sh in SHELLS)


def _prewarm():
    """Run every cell through every shell once, in parallel (the results are memoised in runs())."""
    from concurrent.futures import ThreadPoolExecutor
    jobs = [(text, sh) for _n, text in CELLS for sh in SHELLS if (text, sh[0]) not in _RAN]
    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(lambda j: runs(j[0], j[1]), jobs))


# ---------------------------------------------------------------- the grid
CONTEXTS = [
    ("first word", "{R} {N}"), ("after a semicolon", "true; {R} {N}"), ("after and", "true && {R} {N}"), ("after or", "false || {R} {N}"),
    ("after a pipe", "echo a | {R} {N}"), ("after then", "if true; then {R} {N}; fi"), ("in a subshell", "({R} {N})"),
    ("in a brace group", "{ {R} {N}; }"), ("in a substitution", "echo $({R} {N})"), ("after an assignment", "A=1 {R} {N}"),
    ("behind env", "env {R} {N}"), ("behind exec", "exec {R} {N}"), ("behind command", "command {R} {N}"), ("behind nohup", "nohup {R} {N}"),
    ("behind time", "time {R} {N}"), ("behind a bang", "! {R} {N}"),
]
# A) an operator with a target that holds a blank, the target attached to the operator (every target names the file `f g`)
OPS = [">", ">|", ">>", "<", "2>", "{v}>", "{v}>>", "&>", "0<"]
TARGETS = ["'f g'", '"f g"', "$'f g'", "f\\ g", "'f'\\ g", 'f" "g', "f' 'g", "$'f\\x20g'"]
CELLS = []
for _cname, _ctx in [CONTEXTS[i] for i in (0, 1, 2, 4, 5, 6, 9, 10, 13)]:
    for _op in OPS:
        for _t in TARGETS:
            CELLS.append(("A %s | %s%s" % (_cname, _op, _t), _ctx.replace("{R}", _op + _t).replace("{N}", NAME)))
# the same words twice, with a plain redirection, after an assignment, between two
for _first in ("'f g'", "f\\ g", '"f g"'):
    CELLS.append(("A two attached", ">%s >%s %s" % (_first, _first, NAME)))
    CELLS.append(("A plain and attached", ">f >%s %s" % (_first, NAME)))
    CELLS.append(("A attached and plain", ">%s >f %s" % (_first, NAME)))
    CELLS.append(("A assignment between", ">%s A=1 >f B=2 %s" % (_first, NAME)))
    CELLS.append(("A wrapper then attached", "env >%s env >%s %s" % (_first, _first, NAME)))
    CELLS.append(("A bash -c", ">%s bash -c '%s'" % (_first, NAME)))
    CELLS.append(("A eval", ">%s eval '%s'" % (_first, NAME)))
    CELLS.append(("A here-string", ">%s bash <<< '%s'" % (_first, NAME)))
    CELLS.append(("A xargs", "echo a | >%s xargs %s" % (_first, FAKE_RM)))
# an escaped backslash is no escape of the blank after it: `>f\\ rm` is the target `f\` and then the command
CELLS.append(("A escaped backslash then a blank", ">f\\\\ %s" % NAME))
CELLS.append(("A escaped backslash then a blank, assignment", "x=a\\\\ %s" % NAME))
CELLS.append(("A escaped backslash then a blank, attached quote", ">'f g'\\\\ %s" % NAME))
# B) a command substitution (or an escaped blank) in an assignment value or as the target of a redirection
ASSIGNS = ["x=$(echo 1)", "x=$(echo a b)", "x=$(echo 1)y", "x=y$(echo 1)", "x=\"$(echo 1)\"", "x=a\\ b", "x=$((1+2))", "x=${y:-a b}",
           "x=$(echo $(echo 1))", "x=$(echo ')')", "x=$(echo \")\")", "x=$(echo 1) y=$(echo 2)", "x=$(echo 1)$(echo 2)", "x=$(echo 1) y=a\\ b",
           "x='a b'", "x=`echo 1`", "x=$'a b'", "x=$(true)",
           # a long substitution (longer than the script after it): a position not mapped back from the flat text lands before the script
           "x=$(echo " + "1" * 400 + ")",
           # a `${ }` word with a blank in it is ONE word (nested, a quoted or escaped `}` in it)
           "x=${y:-$(echo 1)}", "x=${y:-$(echo a b)}", "x=\"${y:-$(echo a b)}\"", "x=\"$(echo a b)\"y",
           "x=${y:-a b c}","x=${y:-${z:-a b}}", "x=${y:-'}'}", "x=${y:-\"a }\"}", "x=${y:-a\\}b}", "x=${y:-a}${z:-b c}"]
SHAPES = ["{A} {N}", "{A} >f {N}", ">f {A} {N}", "0<f {A} {N}", ">'f g' {A} {N}", "{A} >'f g' {N}", ">f\\ g {A} {N}", "{v}>f {A} {N}",
          "{A} >&2 {N}", "{A} 2>/dev/null {N}"]
for _cname, _ctx in [CONTEXTS[i] for i in (0, 1, 2, 5, 7, 9)]:
    for _a in ASSIGNS:
        for _s in SHAPES[:5]:
            CELLS.append(("B %s | %s" % (_cname, _s.replace("{A}", _a).replace("{N}", "R")),
                          _ctx.replace("{R} {N}", _s.replace("{A}", _a).replace("{N}", NAME))))
for _a in ASSIGNS:
    for _s in SHAPES[5:]:
        CELLS.append(("B shapes | %s" % _s.replace("{A}", _a).replace("{N}", "R"), _s.replace("{A}", _a).replace("{N}", NAME)))
    for _w in ("env", "exec", "command", "nohup", "time"):
        CELLS.append(("B behind %s | %s" % (_w, _a), "%s %s %s" % (_w, _a, NAME)))
        CELLS.append(("B wrapper then | %s" % _a, "%s %s %s %s" % (_a, _w, _a, NAME)))
    # the script handed to eval / a shell starts after the words in front of it (the two word splits have to agree)
    CELLS.append(("B eval | %s" % _a, "%s eval '%s'" % (_a, NAME)))
    CELLS.append(("B bash -c | %s" % _a, "%s bash -c '%s'" % (_a, NAME)))
    CELLS.append(("B eval, target | %s" % _a, ">'f g' %s eval '%s'" % (_a, NAME)))
    CELLS.append(("B here-string | %s" % _a, "%s bash <<< '%s'" % (_a, NAME)))
    CELLS.append(("B here-string, target | %s" % _a, ">$(echo f) %s bash<<<'%s'" % (_a, NAME)))
# a substitution as the target of a redirection
SUBST_TARGETS = ["$(echo f)", "$(echo 'f g')", "\"$(echo f)\"", "\"$(echo f g)\"", "f$(echo 1)", "$(echo f)g", "$(echo $(echo f))", "$((1+2))", "$(echo ')')"]
for _op in (">", ">|", ">>", "2>", "{v}>"):
    for _t in SUBST_TARGETS:
        for _cname, _ctx in [CONTEXTS[i] for i in (0, 1, 2, 9, 10)]:
            CELLS.append(("B target | %s | %s%s" % (_cname, _op, _t), _ctx.replace("{R}", _op + _t).replace("{N}", NAME)))
CELLS.append(("B target on both", ">$(echo f) >$(echo g) %s" % NAME))
CELLS.append(("B assignment and target", "x=$(echo 1) >$(echo f) y=$(echo 2) %s" % NAME))
CELLS.append(("B substitution in the arguments", ">f %s $(echo a)" % NAME))
CELLS.append(("B newline after a substitution", "x=$(echo 1)\n%s" % NAME))

OTHER_NAMES = ["mv a b", "shred x", "dd if=a of=b", "mkfs /dev/x", "sudo true", "rm -rf /nonexistent-path-a"]
SAFE = [
    # a quoted or escaped target and everyday commands
    ">'f g' echo hi", ">\"f g\" echo hi", ">$'f g' echo hi", ">f\\ g echo hi", "{v}>'f g' echo hi", "2>'f g' ls -la", "<'f g' cat", ">>'f g' echo a",
    "echo a >'f g'", "cat >'f g'", "echo hi >f\\ g", "echo hi > 'f g'", "echo a >'f g' 2>&1", "ls 'a b' >'f g'", "git log >'f g'",
    ">'f g' >f >\"g h\" echo hi", "env >'f g' ls", "exec >'f g' true", "command >f\\ g echo hi",
    # a quoted mention is no redirection
    "echo \">'f g' rm -rf x\"", "echo '>f\\ g rm -rf x'", "echo \">'f g' rm\"", "printf '%s' '>f\\ g rm'", "grep -n \">'f g' rm\" file",
    "git commit -m \">'f g' rm -rf x\"", "'>f g' rm -rf /nonexistent-path-a", "\">f g\" rm -rf /nonexistent-path-a", ">f\\ g", ">'f g'",
    "\\>f g rm -rf /nonexistent-path-a",
    # a substitution in an assignment or a target, a harmless command behind it
    "x=$(date) echo hi", "x=$(git rev-parse HEAD) git log", "FOO=$(pwd) make build", "x=$(echo 1) ls rm.txt", "x=$(echo 1) echo rm",
    "x=$(echo 1) git commit -m 'remove things'", ">$(echo f) echo hi", "echo $(echo rm) -rf", "x=$(echo 1) cd /tmp", "x=$(ls) 2>/dev/null grep -c rm file",
    "x=$(echo 1) y=$(echo 2) env", "x=\"$(echo 1)\" echo rm", "x=a\\ b env", "x=a\\ b echo rm", "x=$(echo 1) man rm", "x=$((1+2)) echo ok",
    ">$(echo 'f g') cat", "echo x=$(echo 1) rm -rf x", "echo $(echo 1) rm -rf x", "ls $(echo a) rm.txt", "x=$(echo 1)",
    "x=$(echo 1) y=$(echo 2)", "echo \"x=$(echo 1) rm\"", "git commit -m \"$(echo 1) rm things\"", "git status $(echo a) rm",
    # an escaped blank in everyday words
    "my\\ cmd arg", "echo a\\ rm", "ls my\\ dir rm.txt", "grep -r a\\ b src", "cd my\\ dir && ls", "echo a\\ b c\\ d", "ls a\\ b rm",
    "touch f\\ g && ls", "cp a\\ b c\\ d", "echo \\ rm", "x=a\\ rm echo hi",
    # the single quote keeps its backslash: the blank after it ends the word
    "echo 'a\\' rm", ">'a\\' echo hi",
    # a `${ }` word: quoted, in an argument, or made literal by a backslash or the process id `$$` (then the blank ends the word and
    # `b}` is the command: no banned command runs)
    "echo \"${y:-a b}\" rm", "echo '${y:-a b} rm'", "echo x=${y:-a b} rm", "x=${y:-a b} echo rm", "x=\\${y:-a b} rm -rf /nonexistent-path-a",
    "x=$${y:-a b} rm -rf /nonexistent-path-a", "ls ${y:-a b} rm.txt", "x=${y:-a b}", "x=${y:-a b} y=${z:-c d} env",
]
# A banned command behind a word that ENDS in a backslash inside single quotes (the quote keeps the backslash, the blank ends the word) is still read
BANNED_AFTER_PLAIN = ["rm -rf /nonexistent-path-a", ">'a\\' rm -rf /nonexistent-path-a", "echo 'a\\' ; rm -rf /nonexistent-path-a"]


@unittest.skipUnless(SHELLS, "needs a shell")
class TestGrid(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _prewarm()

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
            for r in (">'f g'", ">f\\ g", ">$(echo f)", "x=$(echo 1)", "x=a\\ b >f", "{v}>\"f g\""):
                text = "%s %s" % (r, cmd)
                with self.subTest(text):
                    self.assertEqual(verdict(text), "deny", text)

    def test_git_push_behind_the_words(self):
        for r in (">'f g'", ">f\\ g", "x=$(echo 1)", ">$(echo f)"):
            with patch.object(hook, "_is_coordinator_push_allowed", lambda: False):
                with self.subTest(r):
                    self.assertEqual(verdict("%s git push origin x" % r), "deny")

    def test_a_script_given_with_an_escaped_blank_is_still_read(self):
        # `bash -c rm\ -rf\ x` hands the shell the script `rm -rf x`: the word is read WITH its blanks
        for text in ("bash -c rm\\ -rf\\ /nonexistent-path-a", "sh -c rm\\ -rf\\ /nonexistent-path-a", "x=$(echo 1) bash -c rm\\ -rf\\ /nonexistent-path-a"):
            with self.subTest(text):
                self.assertEqual(verdict(text), "deny")

    def test_the_banned_command_after_a_plain_word_is_still_refused(self):
        for text in BANNED_AFTER_PLAIN:
            with self.subTest(text):
                self.assertEqual(verdict(text), "deny")


class TestSafe(unittest.TestCase):
    def test_everyday_commands_are_allowed(self):
        self.assertEqual(len(SAFE), len(set(SAFE)))
        for text in SAFE:
            with self.subTest(text):
                self.assertEqual(verdict(text), "allow", text)


class TestTokens(unittest.TestCase):
    def test_the_table(self):
        for text, want in [
            ("a\\ b c", [("a b", True), ("c", False)]),
            ("a\\\\ b", [("a\\\\", False), ("b", False)]),        # an escaped backslash, then a real blank
            ("a\\\\\\ b", [("a\\\\ b", True)]),                  # an escaped backslash, then an escaped blank: one word
            ("'a\\' b", [("a\\", False), ("b", False)]),         # a single quote keeps its backslash, the blank ends the word
            ("'a\\ b' c", [("a\\ b", True), ("c", False)]),      # inside single quotes the backslash stays and the blank is no end
            ("\"a\\ b\" c", [("a\\ b", True), ("c", False)]),    # in double quotes the blank never ended it
            (">f\\ g rm", [(">f g", True), ("rm", False)]),
            ("x=a\\ b >f rm", [("x=a b", True), (">f", False), ("rm", False)]),
            ("a\\\tb", [("a\tb", True)]),
            ("a\\ ", [("a ", True)]),
            ("\\ a", [(" a", True)]),
        ]:
            with self.subTest(text):
                self.assertEqual(hook._tokens(text), want)

    def test_the_unescaping_reading_is_unchanged(self):
        self.assertEqual(hook._tokens("a\\ b c", unescape=True), [("a b", False), ("c", False)])

    def test_a_quote_led_word_is_marked(self):
        for text in ("'>a b' x", "\">a b\" x", "$'>a b' x", "''>f x", "'a'>f x"):
            with self.subTest(text):
                self.assertIsInstance(hook._tokens(text)[0][0], hook._QWord)
        for text in (">'a b' x", ">a\\ b x", ">a x", "a'>b' x"):
            with self.subTest(text):
                self.assertNotIsInstance(hook._tokens(text)[0][0], hook._QWord)

    def test_the_index_table(self):
        for text, want in [
            (">'f g' rm x", 1), (">\"f g\" rm x", 1), (">$'f g' rm x", 1), (">f\\ g rm x", 1), ("{v}>'f g' rm x", 1), (">|'f g' rm x", 1),
            ("<'f g' rm x", 1), ("A=1 >'f g' rm x", 2), (">'f g' A=1 rm x", 2), ("x=a\\ b rm x", 1), ("x=a\\ b >f rm x", 2), (">f x=a\\ b rm x", 2),
            ("'>a b' rm x", 0), ("\">a b\" rm x", 0), ("$'>a b' rm x", 0), ("\\>f rm x", 0), ("> 'f g' rm x", 2), (">'f g'", None),
            ("env >'f g' rm x", 2), ("2>'f g' >f\\ g rm x", 2),
            ("'>a b'", 0),                  # a quote-led word as the LAST word is the command name too
            ("'' >f rm x", 1),              # an empty quoted word is dropped, its mark does not reach the next word
        ]:
            with self.subTest(text):
                self.assertEqual(hook.command_index(hook._tokens(text)), want)


class TestParamWords(unittest.TestCase):
    def test_the_param_spans_table(self):
        for text, want in [
            ("x=${y:-a b} z", {2: 11}),
            ("${a:-${b:-c d}} e", {0: 15}),
            ("'${a b}' c", {}),                 # quoted
            ("\"${a b}\" c", {}),
            ("\\${a b} c", {}),                 # an escaped dollar
            ("\\\\${a b} c", {2: 8}),           # an escaped backslash, then a real `${`
            ("$${a b} c", {}),                  # the process id, then a brace
            ("$$${a b} c", {2: 8}),             # the process id, then a real `${`
            ("${a b", {}),                      # not closed
            ("${a:-'}'}", {0: 9}),              # a quoted `}` does not close it
            ("${a:-\\}}", {0: 8}),              # an escaped `}` does not close it
            ("${a} ${b c}", {0: 4, 5: 11}),
            ("a ${b", {}),
            ("", {}),
        ]:
            with self.subTest(text):
                self.assertEqual(hook._param_spans(text, hook._quote_map(text)), want)

    def test_the_tokens(self):
        for text, want in [
            ("x=${y:-a b} rm", [("x=${y:-a b}", True), ("rm", False)]),
            ("$${y:-a b}", [("$${y:-a", False), ("b}", False)]),
            ("\\${a b}", [("\\${a", False), ("b}", False)]),
            ("${a} ${b c} d", [("${a}", False), ("${b c}", True), ("d", False)]),
        ]:
            with self.subTest(text):
                self.assertEqual(hook._tokens(text), want)

    def test_the_two_word_splits_agree(self):
        # _word_ends (offsets of the eval arguments) and _tokens (the words) must count the same words, or eval's script starts at
        # the wrong word
        for text in ("x=${y:-a b} eval X", ">f\\ g eval X", "x=a\\ b >f eval X", "${a} ${b c} eval X", ">'f g' eval X", "a\\\\ b eval X", "'a\\' eval X",
                     "x=\\${y:-a b} eval X", "x=$${y:-a b} eval X", "x=${y:-a b", "a\\ ", "\\ a", "env x=${y:-${z:-a b}} eval X"):
            with self.subTest(text):
                self.assertEqual(len(hook._word_ends(text)), len(hook._bare_tokens_plain(text)))


class TestSpans(unittest.TestCase):
    def test_the_spans_table(self):
        for text, want in [
            ("a $(b) c", [(2, 6)]),
            ("x=$(echo 1) rm y", [(2, 11)]),
            ("$(a) $(b)", [(0, 4), (5, 9)]),
            ("$(a $(b) c) d", [(0, 11)]),                       # only the outermost
            ("\"$(a)\" b", []),                                 # in a double quote it runs, but the quoted word is one word already
            ("x=${y:-$(a)} z", [(7, 11)]),                      # in the word of a `${ }` that stands in command text it is cut out
            ("\"${y:-$(a)}\" z", []),                           # the same word inside a double quote is not
            ("\"a\"$(b)\"c\" d", [(3, 7)]),                     # between two quoted pieces it is command text again
            ("'$(a)' b", []),                                   # in single quotes it does not
            ("$((1+2)) b", [(0, 8)]),
            ("x=$(echo", [(2, 8)]),                             # not closed: to the end of the text
            ("x=`a` b", []),                                    # a backquote is not listed
            ("<(a) b", []),                                     # nor a process substitution
            ("\\$(a) b", []),                                   # an escaped marker
            ("a #$(b)\nc", []),                                 # a comment
            ("$(a)", [(0, 4)]),
            ("", []),
        ]:
            with self.subTest(text):
                spans = []
                shell_subst.top_bodies(text, False, None, None, spans)
                self.assertEqual(spans, want)

    def test_no_spans_for_a_heredoc_body(self):
        spans = []
        shell_subst.top_bodies("a $(b) c", True, None, None, spans)
        self.assertEqual(spans, [])

    def test_the_bodies_are_unchanged_by_asking_for_spans(self):
        for text in ("x=$(echo 1) rm y", "a $(b $(c)) d `e`", "\"$(a)\" <(b)", "x=$(echo"):
            spans = []
            self.assertEqual(shell_subst.top_bodies(text, False, None, None, spans), shell_subst.top_bodies(text))

    def test_the_flat_segments(self):
        for text, want in [
            ("x=$(echo 1) rm y", ["x=S rm y"]),
            (">$(echo f) rm y", [">S rm y"]),
            ("x=$(echo 1) >f rm y", ["x=S >f rm y"]),
            ("echo hi", []),
            ("a; b", []),
            ("$(a); b", ["S"]),
        ]:
            with self.subTest(text):
                segs = hook.segments(text)
                got = hook._flat_extra_segments(hook._flat_text(text), set(segs))
                self.assertEqual(got, want)

    def test_the_flat_view_maps_back(self):
        for text, flat_pos, orig_pos in [
            ("x=$(echo 1) eval 'X'", 3, 11),            # the blank after the cut-out
            ("x=$(echo 1) eval 'X'", 2, 2),             # the start of the cut-out
            ("x=$(echo 1) eval 'X'", 1, 1),
            ("a $(b) c $(dd) e", 3, 6),                 # the blank after the first cut-out
            ("a $(b) c $(dd) e", 6, 9),                 # the second cut-out starts
            ("a $(b) c $(dd) e", 7, 14),                # just past the second S: the end of `$(dd)`
            ("a $(b) c $(dd) e", 9, 16),                # the end of the text
        ]:
            with self.subTest("%s %d" % (text, flat_pos)):
                flat, cuts = hook._flat_view(text)
                self.assertEqual(hook._unflat(flat_pos, cuts), orig_pos)
        self.assertIsNone(hook._flat_view("echo hi"))
        self.assertIsNone(hook._flat_view("x=`a` b"))

    def test_the_quoted_script_after_a_substitution_is_kept_out_of_the_prose_blanking(self):
        text = "x=$(echo 1) eval 'rm -rf /nonexistent-path-a'"
        self.assertIn("rm -rf /nonexistent-path-a", hook.scannable(text))
        text = ">$(echo f) bash <<< 'rm -rf /nonexistent-path-a'"
        self.assertIn("rm -rf /nonexistent-path-a", hook.scannable(text))
        # and a quoted word that is no script is still blanked
        self.assertNotIn("some prose", hook.scannable("x=$(echo 1) echo 'some prose'"))

    def test_known_segments_are_not_repeated(self):
        text = "echo hi; x=$(echo 1) rm y"
        segs = hook.segments(text)
        self.assertEqual(hook._flat_extra_segments(hook._flat_text(text), set(segs)), ["x=S rm y"])
        self.assertEqual(hook._flat_extra_segments(None, set(segs)), [])

    def test_a_text_past_the_body_cap_is_not_read_flat(self):
        # past MAX_SUBST_BODIES the substitution loop refuses the whole command: a flat copy of it would only cost time
        self.assertIsNone(hook._flat_text("x=$(a) " * (hook.MAX_SUBST_BODIES + 1)))
        self.assertIsNotNone(hook._flat_text("x=$(a) " * hook.MAX_SUBST_BODIES))


class TestRealHook(unittest.TestCase):
    def _run(self, command):
        payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}, "cwd": "/tmp/agents/agent-a"})
        done = subprocess.run([sys.executable, GATE], input=payload, capture_output=True, text=True, timeout=20)
        return done.returncode, done.stderr

    def test_blocked(self):
        for cmd in (">'f g' rm -rf /nonexistent-path-a", ">f\\ g rm -rf /nonexistent-path-a", "x=$(echo 1) rm -rf /nonexistent-path-a",
                    ">$(echo f) rm -rf /nonexistent-path-a", "x=a\\ b >f rm -rf /nonexistent-path-a"):
            with self.subTest(cmd):
                code, err = self._run(cmd)
                self.assertEqual(code, 2, err)

    def test_allowed(self):
        for cmd in (">'f g' echo hi", "x=$(date) echo hi", "echo \">'f g' rm\"", "ls my\\ dir"):
            with self.subTest(cmd):
                code, err = self._run(cmd)
                self.assertEqual(code, 0, err)


class TestCost(unittest.TestCase):
    SIZE = 50000

    def _budget(self, make):
        # make(size) -> the call to measure at that size; read at SIZE and at 4 * SIZE (timing_budget.assert_linear_cpu)
        assert_linear_cpu(self, make, self.SIZE)

    def test_the_largest_size_stays_under_the_gate_cap(self):
        # Past MAX_CMD_CHARS the gate refuses a command at once: the largest reading would then measure the refusal, not the scan.
        self.assertLess(4 * self.SIZE + 2000, hook.MAX_CMD_CHARS)

    def test_many_attached_targets(self):
        self._budget(lambda n: lambda: verdict(">'f g' " * (n // 7) + "ls"))
        self._budget(lambda n: lambda: verdict(">f\\ g " * (n // 6) + "ls"))

    def test_many_assignments_with_substitutions(self):
        self._budget(lambda n: lambda: verdict("x=$(a) " * (n // 7) + "ls"))
        self._budget(lambda n: lambda: verdict(">$(a) " * (n // 6) + "ls"))

    def test_many_escaped_blanks(self):
        self._budget(lambda n: lambda: verdict("a\\ " * (n // 3) + "ls"))

    def test_many_quoted_and_unquoted_substitutions(self):
        # the shape the develop CI measured on the first reading of this change: 2.6 times the cost of the gate before it
        self._budget(lambda n: lambda: verdict('echo "$(a)" ' * (n // 12)))
        self._budget(lambda n: lambda: verdict('echo $(a) ' * (n // 10)))
        # under the body cap the flat copy is read too: still linear
        self._budget(lambda n: lambda: verdict('x=$(a) ' * 200 + 'ls; ' * (n // 4)))
        self._budget(lambda n: lambda: verdict('x=$(a) ' * 200 + 'a & ' * (n // 4)))

    def test_many_segments_with_substitutions(self):
        self._budget(lambda n: lambda: verdict("x=$(a) ls; " * (n // 11)))


# ----------------------------------------------------------------- mutation check
G = "destructive-gate.py"
S = "shell_subst.py"
MUTANTS = [
    ("a word that starts in a quote is a redirection", G, "    while i < len(toks) and not isinstance(toks[i][0], _QWord):\n        m = _SHELL_REDIRECT",
     "    while i < len(toks):\n        m = _SHELL_REDIRECT"),
    ("a word that holds a blank is no redirection", G, "    while i < len(toks) and not isinstance(toks[i][0], _QWord):\n        m = _SHELL_REDIRECT",
     "    while i < len(toks) and not toks[i][1]:\n        m = _SHELL_REDIRECT"),
    ("the escaped blank ends the word", G, r"        if ch == '\\' and i != escaped_at and state[i] == 0 and not unescape and i + 1 < len(seg) and seg[i + 1] in ' \t':",
     "        if False:"),
    ("the escaped blank is no blank-holding word", G, "            cur.append(seg[i + 1])\n            had_space = True\n            dollars = 0",
     "            cur.append(seg[i + 1])\n            dollars = 0"),
    ("an escaped backslash escapes the blank after it", G, r"        if ch == '\\' and i != escaped_at and state[i] == 0 and not unescape and i + 1 < len(seg) and seg[i + 1] in ' \t':",
     r"        if ch == '\\' and state[i] == 0 and not unescape and i + 1 < len(seg) and seg[i + 1] in ' \t':"),
    ("the escaped blank keeps its backslash", G, "            cur.append(seg[i + 1])\n            had_space = True\n            dollars = 0",
     "            cur.append(seg[i])\n            cur.append(seg[i + 1])\n            had_space = True\n            dollars = 0"),
    ("the escaped blank is joined in a single quote too", G, r"        if ch == '\\' and i != escaped_at and state[i] == 0 and not unescape and i + 1 < len(seg) and seg[i + 1] in ' \t':",
     r"        if ch == '\\' and i != escaped_at and state[i] != 2 and not unescape and i + 1 < len(seg) and seg[i + 1] in ' \t':"),
    ("a quote-led word is not marked", G, "                toks.append((_QWord(''.join(cur)) if lead_quoted else ''.join(cur), had_space))",
     "                toks.append((''.join(cur), had_space))"),
    ("the last word is not marked", G, "        toks.append((_QWord(''.join(cur)) if lead_quoted else ''.join(cur), had_space))\n    return toks",
     "        toks.append((''.join(cur), had_space))\n    return toks"),
    ("an opening quote does not mark the word", G, "        if not state[i] and ch in ('\"', \"'\"):\n            if not cur:\n                lead_quoted = True\n",
     "        if not state[i] and ch in ('\"', \"'\"):\n"),
    ("an ANSI-C string does not mark the word", G, "                    if not cur:\n                        lead_quoted = True\n                    cur.append(dec)",
     "                    cur.append(dec)"),
    ("the mark survives into the next word", G, "                cur, had_space = [], False\n            lead_quoted = False\n",
     "                cur, had_space = [], False\n"),
    ("the substitutions are not cut out", G, "    return [] if flat is None else [s for s in segments(flat) if s not in known]", "    return []"),
    ("the placeholder is empty", G, "        out.append('S')\n        last = b", "        out.append('')\n        last = b"),
    ("only the known segments are judged again", G, "    return [] if flat is None else [s for s in segments(flat) if s not in known]",
     "    return [] if flat is None else [s for s in segments(flat) if s in known]"),
    ("the cut stops before the closing parenthesis", S, "spans.append((body_start - 2, min(end + 1, n)))", "spans.append((body_start - 2, min(end, n)))"),
    ("the cut starts after the marker", S, "spans.append((body_start - 2, min(end + 1, n)))", "spans.append((body_start, min(end + 1, n)))"),
    ("no span is recorded", S, "        if record and not quoted and spans is not None and not heredoc_body and kind == 'sub':", "        if False:"),
    ("a nested substitution is a span too", S, "        if record and not quoted and spans is not None and not heredoc_body and kind == 'sub':",
     "        if not quoted and spans is not None and not heredoc_body and kind == 'sub':"),
    ("a quoted substitution is a span too", S, "        if record and not quoted and spans is not None and not heredoc_body and kind == 'sub':",
     "        if record and spans is not None and not heredoc_body and kind == 'sub':"),
    ("a backquote is a span too", S, "and not heredoc_body and kind == 'sub':", "and not heredoc_body and kind in ('sub', 'bt'):"),
    ("the flat segments are not judged", G, "    for seg in segs + _flat_extra_segments(flat, set(segs)):", "    for seg in segs:"),
    ("a ${ } word ends at its first blank", G, "    out = {}\n    if '${' not in seg:\n        return out", "    out = {}\n    if True:\n        return out"),
    ("a made-literal ${ } opens a word", G, "        if state[k] or run % 2:", "        if state[k]:"),
    ("a quoted brace closes a ${ } word", G, "            if not state[j]:\n                if seg.startswith('${', j):", "            if True:\n                if seg.startswith('${', j):"),
    ("a nested ${ } is not counted", G, "                if seg.startswith('${', j):\n                    depth += 1\n                    j += 2\n                    continue\n", ""),
    ("a backslash does not escape a brace", G, r"            if seg[j] == '\\':" + "\n                j += 2\n                continue\n            if not state[j]:",
     "            if not state[j]:"),
    ("the tokenizer does not take a ${ } word", G, "        if i in pspans:\n            # `${ ... }` is ONE word", "        if False:\n            # `${ ... }` is ONE word"),
    ("the word-end reader does not take a ${ } word", G, "        if i in pspans:\n            cur = True\n            i = pspans[i]\n            continue",
     "        if False:\n            cur = True\n            i = pspans[i]\n            continue"),
    ("the quoted script after a substitution is blanked as prose", G, "        for a, b in _eval_spans(flat, fstate, fspans)[1] + _herestring_ranges(flat, fstate, fspans):",
     "        for a, b in []:"),
    ("the ranges of the flat text are not mapped back", G, "            out.append((_unflat(a, cuts), _unflat(b, cuts)))", "            out.append((a, b))"),
    ("the mapping back does not shift", G, "    return pos + delta\n", "    return pos\n"),
    ("the flat eval scripts are not read", G, "        subs += [s for s in _eval_scripts(flat) + _herestring_scripts(flat) if s not in subs]", "        pass"),
    ("the word-end reader does not join an escaped blank", G, r"            if state[i] == 0 and sp[i + 1] in ' \t':", "            if False:"),
]
_DRIVER = r"""
import importlib.util, json, sys
from unittest.mock import patch
hooks, data_json = sys.argv[1], sys.argv[2]
sys.path.insert(0, hooks)
spec = importlib.util.spec_from_file_location('mutant_gate', hooks + '/destructive-gate.py')
gate = importlib.util.module_from_spec(spec); spec.loader.exec_module(gate)
import shell_subst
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
for text, want in data['tokens']:
    got = [[t, sp] for t, sp in gate._tokens(text)]
    if got != want:
        failed.append('tokens: ' + text)
for text, want in data['index']:
    got = gate.command_index(gate._tokens(text))
    if got != want:
        failed.append('index: ' + text)
for text, want in data['spans']:
    spans = []
    shell_subst.top_bodies(text, False, None, None, spans)
    if [list(s) for s in spans] != want:
        failed.append('spans: ' + text)
for text, want in data['params']:
    got = {str(k): v for k, v in gate._param_spans(text, gate._quote_map(text)).items()}
    if got != want:
        failed.append('params: ' + text)
for text in data['agree']:
    if len(gate._word_ends(text)) != len(gate._bare_tokens_plain(text)):
        failed.append('agree: ' + text)
print(json.dumps(failed))
"""
_TOKENS = [("a\\ b c", [["a b", True], ["c", False]]), ("a\\\\ b", [["a\\\\", False], ["b", False]]), ("'a\\' b", [["a\\", False], ["b", False]]),
           (">f\\ g rm", [[">f g", True], ["rm", False]]), ("x=a\\ b >f rm", [["x=a b", True], [">f", False], ["rm", False]]),
           ("'a\\ b' c", [["a\\ b", True], ["c", False]]), ("x=${y:-a b} rm", [["x=${y:-a b}", True], ["rm", False]]), ("$${y:-a b}", [["$${y:-a", False], ["b}", False]])]
_INDEX = [(">'f g' rm x", 1), (">f\\ g rm x", 1), ("{v}>'f g' rm x", 1), ("x=a\\ b >f rm x", 2), ("'>a b' rm x", 0), ("\">a b\" rm x", 0),
          ("$'>a b' rm x", 0), ("\\>f rm x", 0), ("2>'f g' >f\\ g rm x", 2), ("''>f rm x", 0), ("'a'>f rm x", 0), ("'>a b'", 0), ("'' >f rm x", 1)]
_PARAMS = [("x=${y:-a b} z", {"2": 11}), ("${a:-${b:-c d}} e", {"0": 15}), ("'${a b}' c", {}), ("\\${a b} c", {}), ("$${a b} c", {}), ("${a:-'}'}", {"0": 9}),
           ("${a:-\\}}", {"0": 8}), ("${a b", {})]
_AGREE = ["x=${y:-a b} eval X", ">f\\ g eval X", "a\\\\ b eval X", "x=a\\ b >f eval X", "'a\\' eval X", "${a} ${b c} eval X"]
_SPANS = [("a $(b) c", [[2, 6]]),("$(a $(b) c) d", [[0, 11]]), ("x=$(echo", [[2, 8]]), ("x=`a` b", []), ("$(a) $(b)", [[0, 4], [5, 9]]), ("'$(a)' b", []),
          ("\"$(a)\" b", []), ("\"${y:-$(a)}\" z", []), ("x=${y:-$(a)} z", [[7, 11]]), ("\"a\"$(b)\"c\" d", [[3, 7]])]


class MutationCheck(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="redirect-word-mutant-")
        cells = [[n, t, "deny"] for n, t in CELLS]
        cells += [["safe %d" % i, t, "allow"] for i, t in enumerate(SAFE)]
        cells += [["other %s" % c, ">'f g' " + c, "deny"] for c in OTHER_NAMES]
        cells += [["plain %s" % c, c, "deny"] for c in BANNED_AFTER_PLAIN]
        cls.data_path = os.path.join(cls.root, "data.json")
        with open(cls.data_path, "w", encoding="utf-8") as fh:
            json.dump({"cells": cells, "tokens": _TOKENS, "index": _INDEX, "spans": _SPANS, "params": _PARAMS, "agree": _AGREE}, fh)
        cls.driver_path = os.path.join(cls.root, "driver.py")
        with open(cls.driver_path, "w", encoding="utf-8") as fh:
            fh.write(_DRIVER)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    def _evaluate(self, hooks_dir):
        done = subprocess.run([sys.executable, "-I", self.driver_path, hooks_dir, self.data_path], capture_output=True, text=True, timeout=900)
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
