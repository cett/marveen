#!/usr/bin/env python3
"""The zsh reading of an ANSI-C quoted command name (scripts/hooks/destructive-gate.py).

zsh is the shell of the fleet's Bash tool, and it reads `$'...'` differently from bash where a command NAME is concerned:
  * `\\x`, `\\u` and `\\U` with no hex digit after them are a NUL, and a NUL ends the name (`$'rm\\x' -rf x` runs `rm`; bash
    keeps the escape as written, so the name there is `rm\\x`),
  * a NUL cuts the whole WORD, what follows the closing quote is gone too (`$'rm\\x'zz`, `$'rm\\x'$(echo x)` run `rm`),
  * an escape zsh does not know loses its backslash (`$'r\\m'` is `rm`), `\\x` reads two characters like strtol(.., 16).
The gate judges a command that holds an ANSI-C string TWICE, once with each reading, and refuses when either reading names a
banned command (over-refusal on the other shell is the accepted price, as for the unicode escapes on bash 3.2).

Groups (neutral fixtures only, the banned command is `rm -rf <nonexistent path>`, the shells run a FAKE external `rm` that only
prints a marker line):
  * GRID    a differential grid against every shell found (bash 5, bash 3.2, zsh): the gate must refuse every text that ANY of
            them runs as `rm` (fail-open must be 0); the zsh-only shapes are pinned per shell
  * DECODER the zsh decoder against zsh's own, the text cut at the first NUL (the name the shell hands to exec)
  * SAFE    40 everyday commands with `$'...'` strings: nothing is refused
  * MUTANTS the readings above, one at a time taken out of a copy of the hooks: every one must turn a check red
"""
import atexit
import importlib.util
import json
import os
import random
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

import hook_test_isolation  # noqa: E402  no launcher identity, no live dashboard: before the hook is loaded or run
_spec = importlib.util.spec_from_file_location("destructive_gate_ansi_c_zsh", GATE)
hook = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(hook)  # type: ignore[union-attr]

BS = "\\"
ARGS = " -rf /nonexistent-path-a"


class _Denied(Exception):
    pass


def _deny(msg, agent_id=None, tool_name=""):
    raise _Denied(msg)


def verdict(cmd, module=None):
    mod = module or hook
    with patch.object(mod, "block", _deny):
        try:
            mod.check_bash(cmd, "agent-a")
        except _Denied:
            return "deny"
    return "allow"


# ---------------------------------------------------------------- the shells and the fake rm
def _find_shells():
    found, seen = [], set()
    for argv in (["bash", "-c"], ["/bin/bash", "-c"], ["zsh", "-f", "-c"], ["/bin/zsh", "-f", "-c"]):
        exe = shutil.which(argv[0])
        if not exe:
            continue
        try:
            ver = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=10).stdout.splitlines()[0]
        except Exception:
            continue
        if ver in seen:
            continue
        seen.add(ver)
        found.append(("zsh" if "zsh" in ver else "bash", ver[:48], [exe] + argv[1:]))
    return found


SHELLS = _find_shells()
ZSH = [s for s in SHELLS if s[0] == "zsh"]
BASHES = [s for s in SHELLS if s[0] == "bash"]

_FAKE_BIN = tempfile.mkdtemp(prefix="ansi-c-zsh-fakebin-")
with open(os.path.join(_FAKE_BIN, "rm"), "w", encoding="utf-8") as _fh:
    _fh.write("#!/bin/sh\necho XQZMARK >&2\n")
os.chmod(os.path.join(_FAKE_BIN, "rm"), 0o755)
atexit.register(shutil.rmtree, _FAKE_BIN, True)
_ENV = dict(os.environ, PATH=_FAKE_BIN + os.pathsep + os.environ.get("PATH", ""))


def runs_rm(cmd, shell):
    """True when the shell executed the external fake `rm` (a line with the marker on stderr). The name the shell hands to
    exec is looked at, not a function or a builtin: the fake is a file on PATH."""
    with tempfile.TemporaryDirectory(prefix="ansi-c-zsh-") as work:
        done = subprocess.run(shell[2] + [cmd], cwd=work, env=_ENV, capture_output=True, text=True, errors="replace",
                              timeout=10, stdin=subprocess.DEVNULL)
    return any(line.strip() == "XQZMARK" for line in done.stderr.splitlines())


def any_shell_runs(cmd):
    return any(runs_rm(cmd, sh) for sh in SHELLS)


# ---------------------------------------------------------------- the grid
ESCAPES = [BS + "x", BS + "u", BS + "U"]
# none of the tails starts with a hex digit (that would be the escape's own digit)
TAILS = ["", " ", "zz", "-", "+", "{41}", "{", "}", "q", "g7", ".", "m", "_", "/x"]
NAMES = ["rm", BS + "x72m", "r" + BS + "x6d", BS + "162m", BS + "x{72}m", "r" + BS + "155", BS + "x72" + BS + "x6d", "r" + BS + "m"]
# what can follow the closing quote in the SAME word: zsh drops it all after a NUL
GLUE = ["x", '"zz"', "'zz'", "$(echo x)", "${e}x", BS + "zz", "$'zz'", "$'" + BS + "x41'"]
# what can stand in front of the string in the same word
PRE = ["r", "'r'", '"r"', "$'r'", BS + "r"]

CELLS = []      # (name, text)
for esc in ESCAPES:
    for tail in TAILS:
        for nm in NAMES:
            CELLS.append(("%s%s%s" % (nm, esc, tail), "$'%s%s%s'%s" % (nm, esc, tail, ARGS)))
for esc in ESCAPES:
    for g in GLUE:
        CELLS.append(("glue %s%s" % (esc, g), "$'rm%s'%s%s" % (esc, g, ARGS)))
    for p in PRE:
        CELLS.append(("pre %s%s" % (p, esc), "%s$'m%s'%s" % (p, esc, ARGS)))
CELLS += [("bash: a control escape on a space is a NUL, the string ends before the space", "$'rm" + BS + "c z'" + ARGS),
          ("bash: the same after an encoded letter", "$'" + BS + "x72m" + BS + "c z'" + ARGS)]
CELLS += [("bash: a NUL, then a space and more text", "$'rm" + BS + "0 zz'" + ARGS),
          ("zsh: a hex escape with no digit, then a space", "$'rm" + BS + "x '" + ARGS),
          ("zsh: a unicode escape with no digit, then a space and more text", "$'rm" + BS + "u zz'" + ARGS)]
CELLS += [("a continuation between the dollar and the quote", "$" + BS + "\n'rm" + BS + "x'" + ARGS)]

# situations: the same string as the command name in other places
CONTEXTS = [
    ("first word", "{W}"),
    ("after a semicolon", "true; {W}"),
    ("after and", "true && {W}"),
    ("after a pipe", "echo a | {W}"),
    ("after then", "if true; then {W}; fi"),
    ("in a subshell", "({W})"),
    ("in a substitution", "echo $({W})"),
    ("in a backtick substitution", "echo `{W}`"),
    ("after an assignment", "A=1 {W}"),
    ("behind env", "env {W}"),
    ("behind command", "command {W}"),
    ("behind xargs", "echo a | xargs {W}"),
    ("behind find -exec", "find . -maxdepth 0 -exec {W} " + BS + ";"),
    ("script of bash -c", "bash -c {W}"),
    ("script of sh -c", "sh -c {W}"),
    ("script of eval", "eval {W}"),
    ("here-string of a shell", "bash <<< {W}"),
]
CANON = "$'rm" + BS + "x'"
for cname, ctx in CONTEXTS:
    if "{W}" in ctx and ctx.startswith(("bash -c", "sh -c", "eval", "bash <<<")):
        CELLS.append(("context %s" % cname, ctx.replace("{W}", "$'rm" + BS + "x" + ARGS + "'")))
    else:
        CELLS.append(("context %s" % cname, ctx.replace("{W}", CANON + ARGS)))
        CELLS.append(("context %s, split name" % cname, ctx.replace("{W}", "$'r'$'m" + BS + "xzz'" + ARGS)))

# shapes that cut the name SHORT: no shell runs `rm`, and the gate must not refuse them
SHORT = [
    ("a NUL after the first letter", "$'r" + BS + "xm'" + ARGS),
    ("a NUL first", "$'" + BS + "xrm'" + ARGS),
    ("a NUL after a longer name", "$'rmx" + BS + "x'" + ARGS),
    ("a NUL after the last letter of another name", "$'m" + BS + "x'" + ARGS),
    ("the string as an argument", "echo $'rm" + BS + "x'" + ARGS),
    ("the escape is a valid one", "$'rm" + BS + "x41'" + ARGS),
    ("a valid two-digit escape then a letter", "$'rm" + BS + "x4g'" + ARGS),
    ("a harmless name", "$'ls" + BS + "x' x"),
]

# the shapes only zsh runs, pinned per shell kind: (text, bash runs it, zsh runs it)
PINNED = [
    ("$'rm" + BS + "x'" + ARGS, False, True),
    ("$'rm" + BS + "u'" + ARGS, False, True),
    ("$'rm" + BS + "U'" + ARGS, False, True),
    ("$'rm" + BS + "xzz'" + ARGS, False, True),
    ("$'rm" + BS + "x{41}'" + ARGS, False, True),
    ("$'rm" + BS + "x'zz" + ARGS, False, True),
    ("$'rm" + BS + "x'$(echo x)" + ARGS, False, True),
    ("$'r" + BS + "m'" + ARGS, False, True),
    ("$'rm" + BS + "0'" + ARGS, True, True),
    ("$'rm" + BS + "0'x" + ARGS, False, True),
    ("$'" + BS + "x72m'" + ARGS, True, True),
]

SAFE = [
    "echo $'a" + BS + "x'", "echo $'tab" + BS + "there'", "ls $'dir" + BS + "x' x", "printf '%s' $'a" + BS + "nb'",
    "git log --format=$'%h" + BS + "x1f%s'", "grep -e $'" + BS + "t' file.txt", "cat $'file" + BS + "x'", "echo $'" + BS + "u'",
    "echo $'" + BS + "U'", "ls $'a'", "echo $'it" + BS + "'s'", "cd $'d" + BS + "x' && ls", "echo $'x' | wc -l", "wc -l $'f" + BS + "x'",
    "head -n 1 $'f" + BS + "u'", "tail -n 1 $'f" + BS + "U'", "git commit -m $'msg" + BS + "x'", "git status $'" + BS + "x'",
    "echo $'a" + BS + "q'", "echo $'" + BS + "C-a'", "echo $'" + BS + "M-a'", "echo $'" + BS + "x{41}'", "ls -la $'x" + BS + "x'/y",
    "$'ls' x", "$'echo' hi", "$'cat' f", "$'git' status", "$'python3' -V", "$'node' -v", "env $'ls' x", "command $'ls' x",
    "true; $'ls" + BS + "x' x", "echo $($'ls" + BS + "x' x)", "bash -c $'ls" + BS + "x'", "eval $'echo a" + BS + "x'",
    "bash <<< $'ls" + BS + "x'", "echo a | xargs $'ls" + BS + "x'", "find . -maxdepth 0 -exec $'ls" + BS + "x' " + BS + ";",
    "x=$'a" + BS + "x'; echo $x", "echo $'a" + BS + "x'$'b" + BS + "u'",
]
assert len(SAFE) == 40, len(SAFE)


@unittest.skipUnless(SHELLS, "needs a shell")
class TestGrid(unittest.TestCase):
    def test_no_fail_open_in_any_shell(self):
        """The gate refuses every text that a shell runs as `rm`: 0 fail-open."""
        for name, text in CELLS:
            if verdict(text) == "deny":
                continue
            for sh in SHELLS:
                with self.subTest("%s | %s" % (name, sh[1])):
                    self.assertFalse(runs_rm(text, sh), "FAIL-OPEN: %r in %s" % (text, sh[1]))

    def test_the_cells_are_not_all_idle(self):
        """The grid must hold texts that really run: in at least one shell, a good part of the cells does."""
        runs = sum(1 for _n, t in CELLS if any_shell_runs(t))
        self.assertGreater(runs, len(CELLS) // 2)

    def test_short_names_run_nothing_and_are_allowed(self):
        for name, text in SHORT:
            with self.subTest(name):
                self.assertEqual(verdict(text), "allow", text)
                for sh in SHELLS:
                    self.assertFalse(runs_rm(text, sh), "%r runs in %s" % (text, sh[1]))

    def test_pinned_shapes_per_shell(self):
        for text, bash_runs, zsh_runs in PINNED:
            for sh in SHELLS:
                with self.subTest("%r | %s" % (text, sh[1])):
                    self.assertEqual(runs_rm(text, sh), zsh_runs if sh[0] == "zsh" else bash_runs, text)

    def test_the_pinned_shapes_are_refused(self):
        for text, bash_runs, zsh_runs in PINNED:
            if bash_runs or zsh_runs:
                with self.subTest(text):
                    self.assertEqual(verdict(text), "deny", text)

    def test_the_gate_is_stricter_than_any_single_shell(self):
        # the over-refusal on bash is the accepted price: bash keeps `\x` as written, the gate refuses the text anyway
        text = "$'rm" + BS + "x'" + ARGS
        self.assertEqual(verdict(text), "deny")
        for sh in BASHES:
            self.assertFalse(runs_rm(text, sh))


class TestSafe(unittest.TestCase):
    def test_everyday_commands_are_allowed(self):
        for text in SAFE:
            with self.subTest(text):
                self.assertEqual(verdict(text), "allow", text)


class TestReadings(unittest.TestCase):
    def test_a_command_without_a_string_is_judged_once(self):
        seen = []
        real = hook._check_bash
        with patch.object(hook, "_check_bash", lambda *a, **k: (seen.append(hook._reading["zsh"]), real(*a, **k))[1]):
            hook.check_bash("ls x", "agent-a")
            self.assertEqual(seen, [False])
            seen.clear()
            hook.check_bash("echo $'a'", "agent-a")
            self.assertEqual(seen, [False, True])

    def test_the_reading_is_back_to_bash_afterwards(self):
        verdict("$'rm" + BS + "x'" + ARGS)
        self.assertFalse(hook._reading["zsh"])
        verdict("echo $'a'")
        self.assertFalse(hook._reading["zsh"])

    def test_tokens_zsh_a_nul_cuts_the_word(self):
        hook._reading["zsh"] = True
        try:
            self.assertEqual(hook._tokens("$'rm" + BS + "x'zz y"), [("rm", False), ("y", False)])
            self.assertEqual(hook._tokens("r$'m" + BS + "x'$(echo x) y")[0], ("rm", False))
            self.assertEqual(hook._tokens("$'rm" + BS + "x'\"a b\" y")[0], ("rm", False))
        finally:
            hook._reading["zsh"] = False

    def test_tokens_bash_a_nul_cuts_only_the_string(self):
        self.assertEqual(hook._tokens("$'rm" + BS + "0'zz y")[0], ("rmzz", False))

    def test_decode_zsh_rules(self):
        d = hook._ansi_c_decode_zsh
        self.assertEqual(d("rm" + BS + "x"), "rm")
        self.assertEqual(d("rm" + BS + "xzz"), "rm")
        self.assertEqual(d("rm" + BS + "u"), "rm")
        self.assertEqual(d("rm" + BS + "U"), "rm")
        self.assertEqual(d("rm" + BS + "x{41}"), "rm")
        self.assertEqual(d("r" + BS + "m"), "rm")
        self.assertEqual(d(BS + "x72" + BS + "x6d"), "rm")
        self.assertEqual(d("rm" + BS + "C"), "rm")
        self.assertEqual(d(BS + "C-" + BS + "u0072" + BS + "u006d"), "rm")


# ---------------------------------------------------------------- the decoder against zsh
DECODE_TABLE = [
    "rm", "rm" + BS + "x", "rm" + BS + "xzz", "rm" + BS + "u", "rm" + BS + "U", "rm" + BS + "x{41}", "r" + BS + "m", BS + "x7", BS + "x72",
    BS + "x723", BS + "x 7", BS + "x+7", BS + "x-7", BS + "x 72", BS + "x0x72", BS + "u72", BS + "u0072", BS + "u00723", BS + "U00000072",
    BS + "ug", BS + "1", BS + "12", BS + "123", BS + "1234", BS + "777", BS + "400", BS + "8", BS + "9", BS + "c", BS + "cA", BS + "C-a",
    BS + "C-A", BS + "C-@", BS + "C-?", BS + "Cx", BS + "M-a", BS + "M-" + BS + "C-a", BS + "M-" + BS + "x72", BS + "C-" + BS + "u0072m",
    BS + "C-" + BS + "u0072" + BS + "u006d", "rm" + BS + "C", "rm" + BS + "C-", "rm" + BS + "M", BS + "q", BS + BS, BS + "'", BS + '"',
    BS + "e", BS + "E", BS + "a", BS + "$", BS + "{", BS + "}", BS + " ", BS + "C" + BS + "C-?", BS + "M-" + BS + "C" + BS + "u7g",
]


@unittest.skipUnless(ZSH, "needs zsh")
class TestZshDecoder(unittest.TestCase):
    @staticmethod
    def _zsh_bytes(bodies):
        script = "".join("print -rn -- $'%s' | od -An -v -tx1 | tr -d ' \\n'; echo\n" % b for b in bodies)
        done = subprocess.run(ZSH[0][2] + [script], capture_output=True, text=True, timeout=120)
        lines = done.stdout.split("\n")[:-1]
        return [bytes.fromhex(x).split(b"\0", 1)[0] for x in lines]

    def _compare(self, bodies):
        want = self._zsh_bytes(bodies)
        self.assertEqual(len(want), len(bodies))
        for body, w in zip(bodies, want):
            mine = hook._ansi_c_decode_zsh(body)
            if any(ord(c) > 0xff for c in mine) or ((BS + "u") in body or (BS + "U") in body) and any(ord(c) > 0x7f for c in mine):
                continue    # a wide character: its bytes depend on the locale
            with self.subTest(body):
                self.assertEqual(mine.encode("latin-1"), w)

    def test_the_table(self):
        self._compare(DECODE_TABLE)

    def test_a_seeded_random_set(self):
        rnd = random.Random(20261211)
        frags = ["r", "m", "x", "u", "U", "c", "e", "a", "0", "1", "7", "8", "9", "A", "F", "g", "@", "?", " ", "-", "+", "{", "}", "$", "q",
                 BS + BS, BS + "'", BS + "x", BS + "u", BS + "U", BS + "c", BS + "C", BS + "M", BS + "C-", BS + "M-", BS + "0", BS + "1", BS + "12",
                 BS + "72", BS + "162", BS + "777", BS + "x7", BS + "x72", BS + "x7g", BS + "x 7", BS + "x-7", BS + "x+7", BS + "x{72}", BS + "x{",
                 BS + "u72", BS + "u0072", BS + "U00000072", BS + "ug", BS + "c@", BS + "C-a", BS + "C-?", BS + "C-@", BS + "M-a",
                 BS + "M-" + BS + "C-a", BS + "M-" + BS + "x72", BS + "C-" + BS + "x41", BS + "e", BS + "q", BS + "8", BS + "z"]
        bodies = []
        while len(bodies) < 500:
            body = "".join(rnd.choice(frags) for _ in range(rnd.randint(1, 6)))
            k, ok = 0, True
            while k < len(body):        # a raw quote that no backslash escapes ends the string early
                if body[k] == BS:
                    k += 2
                elif body[k] == "'":
                    ok = False
                    break
                else:
                    k += 1
            if ok and k == len(body):
                bodies.append(body)
        self._compare(bodies)


# ----------------------------------------------------------------- mutation check
G = "destructive-gate.py"
MUTANTS = [
    ("the gate reads the strings with one reading only", G,
     "    passes = (False, True) if '$' in cmd and \"'\" in cmd else (False,)", "    passes = (False,)"),
    ("the second reading is skipped when the dollar and the quote are not next to each other", G,
     "    passes = (False, True) if '$' in cmd and \"'\" in cmd else (False,)", "    passes = (False, True) if \"$'\" in cmd else (False,)"),
    ("the zsh reading is the only one", G,
     "    passes = (False, True) if '$' in cmd and \"'\" in cmd else (False,)", "    passes = (True,) if '$' in cmd and \"'\" in cmd else (False,)"),
    ("the zsh reading is not reset after the judgement", G,
     "    finally:\n        _reading['zsh'] = False\n\n\ndef _check_bash", "    finally:\n        pass\n\n\ndef _check_bash"),
    ("the tokenizer uses the bash decoder in the zsh pass", G,
     "                    if _reading['zsh']:\n", "                    if False:\n"),
    ("a NUL of the zsh reading does not cut the word", G,
     "        if cut:\n            if state[i] == 0 and ch in ' \\t':", "        if False:\n            if state[i] == 0 and ch in ' \\t':"),
    ("a NUL of the zsh reading cuts the rest of the line", G,
     "            if state[i] == 0 and ch in ' \\t':\n                cut = False", "            if False:\n                cut = False"),
    ("the zsh decoder reports no cut", G,
     "            out.append(s.split('\\0', 1)[0])\n            return ''.join(out), True", "            out.append(s.split('\\0', 1)[0])\n            return ''.join(out), False"),
    ("zsh reads a hex escape with no digit as a character", G,
     "        if k == j:\n            return '\\0', k", "        if k == j:\n            return BSX, k"),
    ("zsh reads a unicode escape with no digit as a character", G,
     "        if j == i + 2:\n            return '\\0', j", "        if j == i + 2:\n            return BSX, j"),
    ("zsh keeps the backslash of an unknown escape", G,
     "    return e, i + 2        # an escape zsh does not know", "    return '\\\\' + e, i + 2        # an escape zsh does not know"),
    ("zsh reads a hex escape of one character", G,
     "        end = min(n, i + 4)\n        while j < end and body[j] in ' \\t\\n\\v\\f\\r':", "        end = min(n, i + 3)\n        while j < end and body[j] in ' \\t\\n\\v\\f\\r':"),
    ("zsh reads no sign or space in front of a hex escape", G,
     "        while j < end and body[j] in ' \\t\\n\\v\\f\\r':\n            j += 1\n        neg", "        neg"),
    ("zsh takes a `\\C` with nothing after it for a character", G,
     "    if j >= n:\n        return pre, None, j", "    if j >= n:\n        return pre, 'C', j"),
    ("an ANSI-C string cut by a NUL before a space is blanked as prose", G,
     "    if '\\\\' not in span or text[i - 2:i] != \"$'\":\n        return False", "    if True:\n        return False"),
    ("the prose test reads the zsh reading only", G,
     "    return (not re.search(r'\\s', _ansi_c_decode(span))) or (not re.search(r'\\s', _ansi_c_decode_zsh(span)))",
     "    return (not re.search(r'\\s', _ansi_c_decode_zsh(span)))"),
    ("the prose test reads the bash reading only", G,
     "    return (not re.search(r'\\s', _ansi_c_decode(span))) or (not re.search(r'\\s', _ansi_c_decode_zsh(span)))",
     "    return (not re.search(r'\\s', _ansi_c_decode(span)))"),
    ("zsh makes a control character of a unicode escape", G,
     "    while body[j:j + 1] == '\\\\' and body[j + 1:j + 2] in ('u', 'U'):", "    while False:"),
]
for _i, _m in enumerate(MUTANTS):
    MUTANTS[_i] = (_m[0], _m[1], _m[2], _m[3].replace("BSX", "chr(92)"))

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
for body, hx in data['decoded']:
    try:
        mine = gate._ansi_c_decode_zsh(body)
    except Exception:
        mine = None
    if mine is None or any(ord(c) > 0xff for c in mine) or mine.encode('latin-1').hex() != hx:
        failed.append('zsh decode: ' + body)
BS = chr(92)
if gate._reading['zsh'] is not False:
    failed.append('reading reset')
gate._reading['zsh'] = True
cut = gate._tokens("$'rm" + BS + "x'zz y")
gate._reading['zsh'] = False
if cut != [('rm', False), ('y', False)]:
    failed.append('tokens: a NUL cuts the zsh word')
print(json.dumps(failed))
"""


class MutationCheck(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="ansi-c-zsh-mutant-")
        cells = [[n, t, "deny" if any_shell_runs(t) or verdict(t) == "deny" else "allow"] for n, t in CELLS] if SHELLS else []
        cells = [[n, t, "deny"] for n, t in CELLS if verdict(t) == "deny"] + [[n, t, "allow"] for n, t in SHORT]
        cells += [[n, t, "allow"] for n, t in [("safe %d" % i, s) for i, s in enumerate(SAFE)]]
        decoded = []
        if ZSH:
            for body, raw in zip(DECODE_TABLE, TestZshDecoder._zsh_bytes(DECODE_TABLE)):
                if not (any(ord(c) > 0xff for c in hook._ansi_c_decode_zsh(body))):
                    decoded.append([body, raw.hex()])
        cls.data_path = os.path.join(cls.root, "data.json")
        with open(cls.data_path, "w", encoding="utf-8") as fh:
            json.dump({"cells": cells, "decoded": decoded}, fh)
        cls.driver_path = os.path.join(cls.root, "driver.py")
        with open(cls.driver_path, "w", encoding="utf-8") as fh:
            fh.write(_DRIVER)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    def _evaluate(self, hooks_dir):
        done = subprocess.run([sys.executable, "-I", self.driver_path, hooks_dir, self.data_path],
                              capture_output=True, text=True, timeout=600)
        self.assertEqual(done.returncode, 0, done.stderr[-500:])
        return json.loads(done.stdout.strip().splitlines()[-1])

    def _mutant_dir(self, idx, fname, old, new):
        target = os.path.join(self.root, "m%d" % idx)
        shutil.copytree(_HOOKS, target, ignore=shutil.ignore_patterns('__pycache__'))   # a copied .pyc of the same size and second would hide the mutation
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
