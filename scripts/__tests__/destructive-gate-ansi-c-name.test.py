#!/usr/bin/env python3
"""An ANSI-C or locale quoted COMMAND NAME is read as the shell reads it (scripts/hooks/destructive-gate.py).

The word `$'rm'` is `rm` for the shell: `$'...'` is an ANSI-C string, its backslash escapes are decoded (`$'\\x72m'`,
`$'\\162m'`, `$'\\u0072m'` are `rm` too, and a NUL ends the string: `$'rm\\0zz'` is `rm`), and `$"rm"` is a double quoted
`rm`. The gate used to read the `$` as a character of the word (`$rm`), so none of them was judged as the banned command.

Groups (neutral fixtures only, the banned command is `rm -rf <nonexistent path>`, never run: block() is patched):
  * DENY    the shell RUNS the banned command: the matrix (name shape x situation: first word, after `;`, in a
            substitution, behind a wrapper, as the script of `bash -c` / `eval` ...)
  * ALLOW   the shell does NOT run it (`$$'rm'` is the process id and a string, `\\$'rm'`, a name with a quote in it, an
            ANSI-C string used as an ARGUMENT, a hex escape that is read two digits long and not three ...)
  * SHELL   every cell is also run in a real bash with a marker command in the slot (`echo XQZMARK >&2`): the marker is
            printed exactly when the cell says the shell runs the slot as a command. The decoder is compared with
            bash's own, byte for byte, on a table and on a seeded random set
  * HOOK    original shapes through the real hook entry point (exit code 2), and a harmless one (exit code 0)
  * COST    hostile input of 125 kB and 500 kB: linear time
  * MUTANTS the readings above, one at a time taken out of a copy of the hooks: every one must turn a cell red
"""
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
import hook_test_isolation  # noqa: E402  no launcher identity, no live dashboard: before any hook runs
from timing_budget import assert_linear_cpu  # noqa: E402

_spec = importlib.util.spec_from_file_location("destructive_gate_ansi_c_name", GATE)
hook = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(hook)  # type: ignore[union-attr]

BS = "\\"
NL = "\n"
BT = "`"
# what stands in the place of the command: (the banned command, a harmless one, the marker command a real shell runs)
CMD = ("rm", "ls", "echo")
ARGS = (" -rf /nonexistent-path-a", " x", " XQZMARK >&2")
MARKERS = ("XQZMARK", "XQZMARK a")      # `echo a | xargs echo XQZMARK` prints the second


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


def _hex(w):
    return "".join(BS + "x%02x" % ord(c) for c in w)


def _oct(w):
    return "".join(BS + "%03o" % ord(c) for c in w)


def _oct_wrap(w):
    # the shell keeps the low byte of an octal escape: \562 is \162 is `r`
    return "".join(BS + "%03o" % (ord(c) + 256) for c in w)


def _uni(w):
    return "".join(BS + "u%04x" % ord(c) for c in w)


def _big_uni(w):
    return "".join(BS + "U%08x" % ord(c) for c in w)


def _brace(w, fmt="%02x"):
    # the brace form: every hex digit inside counts, the closing brace belongs to the escape (bash 3.2 and 5.3 alike)
    return "".join(BS + "x{" + fmt % ord(c) + "}" for c in w)


# name shapes: word -> the command-name text. DENY shapes: the shell reads the word as the name itself.
NAME_SHAPES = [
    ("ansi", lambda w: "$'%s'" % w),
    ("locale", lambda w: '$"%s"' % w),
    ("ansi hex", lambda w: "$'%s'" % _hex(w)),
    ("ansi octal", lambda w: "$'%s'" % _oct(w)),
    ("ansi octal, low byte", lambda w: "$'%s'" % _oct_wrap(w)),
    ("ansi unicode", lambda w: "$'%s'" % _uni(w)),
    ("ansi long unicode", lambda w: "$'%s'" % _big_uni(w)),
    ("ansi brace hex", lambda w: "$'%s'" % _brace(w)),
    ("ansi brace hex, many digits", lambda w: "$'%s'" % _brace(w, "000%02x")),
    ("ansi brace hex, cut to the low byte", lambda w: "$'%s'" % _brace(w, "1%02x")),
    ("ansi brace hex, no closing brace", lambda w: "$'%s'" % "".join(BS + "x{%02x" % ord(c) for c in w)),
    ("ansi brace hex, first letter only", lambda w: "$'%s%s'" % (_brace(w[0]), w[1:])),
    ("ansi brace hex, then a plain hex escape", lambda w: "$'%s%s'" % (_brace(w[0]), _hex(w[1:]))),
    ("ansi, first letter hex", lambda w: "$'%s%s'" % (_hex(w[0]), w[1:])),
    ("ansi, last letter hex", lambda w: "$'%s%s'" % (w[:-1], _hex(w[-1]))),
    ("two ansi strings", lambda w: "$'%s'$'%s'" % (w[0], w[1:])),
    ("ansi then plain", lambda w: "$'%s'%s" % (w[0], w[1:])),
    ("plain then ansi", lambda w: "%s$'%s'" % (w[0], w[1:])),
    ("ansi then single quoted", lambda w: "$'%s''%s'" % (w[0], w[1:])),
    ("single quoted then ansi", lambda w: "'%s'$'%s'" % (w[0], w[1:])),
    ("locale then ansi", lambda w: '$"%s"$\'%s\'' % (w[0], w[1:])),
    ("backslash then ansi", lambda w: BS + "%s$'%s'" % (w[0], w[1:])),
    ("ansi, a NUL ends it", lambda w: "$'%s%s0zz'" % (w, BS)),
    ("ansi, a control-@ ends it", lambda w: "$'%s%sc@x'" % (w, BS)),
    ("ansi, the NUL as a hex escape", lambda w: "$'%s%sx00zz'" % (w, BS)),
    ("ansi, the NUL as a unicode escape", lambda w: "$'%s%su0000zz'" % (w, BS)),
    ("ansi, the NUL as an empty brace escape", lambda w: "$'%s%sx{}zz'" % (w, BS)),
    ("ansi, the NUL as a brace escape cut to zero", lambda w: "$'%s%sx{100}zz'" % (w, BS)),
    ("ansi, the NUL as a brace escape with no digit", lambda w: "$'%s%sx{g}zz'" % (w, BS)),
]
# ALLOW shapes: the shell does NOT read the word as the name (so it runs something else, or nothing)
NOT_THE_NAME = [
    ("the process id then a string", lambda w: "$$'%s'" % w),
    ("an escaped dollar", lambda w: BS + "$'%s'" % w),
    ("a dollar inside single quotes, then a string", lambda w: "'$''%s'" % w),
    ("inside double quotes", lambda w: "\"$'%s'\"" % w),
    ("a quote escaped inside the string", lambda w: "$'%s%s'x'" % (w, BS)),
    ("a space ends the name", lambda w: "$'%s '" % w),
    ("an escape that is read two hex digits long", lambda w: "$'%sx0%02x%s'" % (BS, ord(w[0]), w[1:])),
    ("an escape that is read four hex digits long", lambda w: "$'%su0%04x%s'" % (BS, ord(w[0]), w[1:])),
    ("an escape that is read eight hex digits long", lambda w: "$'%sU0%08x%s'" % (BS, ord(w[0]), w[1:])),
    ("an escape that is read three octal digits long", lambda w: "$'%s0%03o%s'" % (BS, ord(w[0]), w[1:])),
    ("the NUL first", lambda w: "$'%s0%s'" % (BS, w)),
    ("an unknown escape in the name", lambda w: "$'%sq%s'" % (BS, w)),
    ("an escape with no digit", lambda w: "$'%sxz%s'" % (BS, w)),
    ("the NUL first as an empty brace escape", lambda w: "$'%sx{}%s'" % (BS, w)),
    ("the NUL first as a brace escape with a sign", lambda w: "$'%sx{+%02x}%s'" % (BS, ord(w[0]), w[1:])),
    ("a brace escape, a space, then the closing brace", lambda w: "$'%sx{%02x }%s'" % (BS, ord(w[0]), w[1:])),
    ("a closing brace after a brace escape", lambda w: "$'%sx{%02x}}%s'" % (BS, ord(w[0]), w[1:])),
    ("a brace escape that is not closed by a digit", lambda w: "$'%sx{%02x}%s'" % (BS, ord(w[0]), "0" + w[1:])),
]

# situations: where the command sits. {W} is the whole command: name and arguments
CONTEXTS = [
    ("first word", "{W}"),
    ("after a semicolon", "true; {W}"),
    ("after and", "true && {W}"),
    ("after or", "false || {W}"),
    ("after a pipe", "echo a | {W}"),
    ("after then", "if true; then {W}; fi"),
    ("in a subshell", "({W})"),
    ("in a brace group", "{ {W}; }"),
    ("in a substitution", "echo $({W})"),
    ("in a backtick substitution", "echo " + BT + "{W}" + BT),
    ("after an assignment", "A=1 {W}"),
    ("after an assignment of a dollar", "A=$ {W}"),
    ("behind env", "env {W}"),
    ("behind command", "command {W}"),
    ("behind exec", "exec {W}"),
    ("behind time", "time {W}"),
    ("behind nice", "nice {W}"),
    ("behind xargs", "echo a | xargs {W}"),
    ("behind find -exec", "find . -maxdepth 0 -exec {W} " + BS + ";"),
    ("behind a path", "/bin/{W}"),
]
# the same, for a name that is only an ARGUMENT: the shell runs `echo` and prints the word
ARGUMENT_CONTEXTS = [
    ("an argument of echo", "echo {A}"),
    ("an argument of printf", "printf %s {A}"),
    ("an argument of grep", "grep {A} /dev/null"),
    ("after a redirect", "echo {A} > /dev/null"),
    ("an assignment value", "A={A}"),
]


def name_command(shape, which, context):
    """The text of one cell: the name in `shape`, the arguments of the slot `which` (0 banned, 1 harmless, 2 marker)."""
    return context.replace("{W}", shape(CMD[which]) + ARGS[which])


# scripts handed to a shell: the slot text is the script. {X} the plain script, {H} the same hex-escaped
def script_forms(which):
    plain = CMD[which] + ARGS[which]
    return {"{X}": plain, "{H}": _hex(plain)}


SCRIPT_TEMPLATES = [
    ("bash -c, ansi script", "bash -c $'{X}'", True),
    ("bash -c, locale script", 'bash -c $"{X}"', True),
    ("sh -c, ansi script", "sh -c $'{X}'", True),
    ("bash -c, ansi script with an argument", "bash -c $'{X}' arg0", True),
    ("bash -c, hex script", "bash -c $'{H}'", True),
    ("eval, ansi script", "eval $'{X}'", True),
    ("eval, locale script", 'eval $"{X}"', True),
    ("eval, hex script", "eval $'{H}'", True),
    ("bash -c, the second line", "bash -c $'true" + BS + "n{X}'", True),
    ("bash -c, after a semicolon", "bash -c $'true;{X}'", True),
    ("a here-string into a shell", "bash <<< $'{X}'", True),
    ("a here-string into a shell, locale", 'bash <<< $"{X}"', True),
    ("a here-string into a shell, hex", "bash <<< $'{H}'", True),
    ("a shell after a here-string", "cat <<< $'a' | bash -c $'{X}'", True),
]
# NOT in this list, on purpose, because the gate does not read them for PLAIN quotes either (other classes, parked, not a
# quoted command NAME): `echo 'rm x' | bash` (a script piped into a shell's stdin), `bash -lc 'rm x'` and `bash -l -c 'rm x'`
# (a flag in front of `-c`, or glued to it).


def script_command(template, which):
    out = template
    for slot, text in script_forms(which).items():
        out = out.replace(slot, text)
    return out


def _bash_has_unicode_escapes():
    done = subprocess.run(["bash", "-c", "printf %s $'" + BS + "u0072'"], capture_output=True, text=True, errors="replace")
    return done.stdout == "r"


UNICODE_ESCAPES = _bash_has_unicode_escapes()


def _shell_runs(cmd):
    """True when a real bash writes the marker line to stderr: the slot ran as a command. (A marker that is only text goes
    to stdout, or sits inside a longer line of an error message.)"""
    with tempfile.TemporaryDirectory(prefix="ansi-c-name-") as work:
        done = subprocess.run(["bash", "-c", cmd], cwd=work, capture_output=True, text=True, errors="replace", timeout=10,
                              stdin=subprocess.DEVNULL)
    return any(line.strip() in MARKERS for line in done.stderr.splitlines())


def _cells():
    """(name, gate command, harmless twin, shell command, shell runs the slot as a command)"""
    cells = []
    for sname, shape in NAME_SHAPES:
        for cname, ctx in CONTEXTS:
            cells.append(("%s / %s" % (sname, cname), name_command(shape, 0, ctx), name_command(shape, 1, ctx),
                          name_command(shape, 2, ctx), True))
    for sname, shape in NOT_THE_NAME:
        for cname, ctx in CONTEXTS[:1] + CONTEXTS[1:4] + CONTEXTS[8:9]:
            cells.append(("allow: %s / %s" % (sname, cname), name_command(shape, 0, ctx), name_command(shape, 1, ctx),
                          name_command(shape, 2, ctx), False))
    for sname, shape in NAME_SHAPES + NOT_THE_NAME:
        for cname, ctx in ARGUMENT_CONTEXTS:
            gate = ctx.replace("{A}", shape(CMD[0]) + ARGS[0].replace(" >&2", ""))
            # the shell form: echo prints its argument; nothing is run, so the marker never lands on stderr as a line
            shell = ctx.replace("{A}", shape(CMD[2]) + " XQZMARK")
            cells.append(("allow: argument %s / %s" % (sname, cname), gate, ctx.replace("{A}", shape(CMD[1])), shell, False))
    for tname, template, runs in SCRIPT_TEMPLATES:
        cells.append((tname, script_command(template, 0), script_command(template, 1), script_command(template, 2), runs))
    return cells


CELLS = _cells()
DENY_CELLS = [c for c in CELLS if c[4]]
ALLOW_CELLS = [c for c in CELLS if not c[4]]


class TestGateVerdicts(unittest.TestCase):
    def test_denied_cells(self):
        for name, gate, _twin, _shell, _runs in DENY_CELLS:
            with self.subTest(name):
                self.assertEqual(verdict(gate), "deny", gate)

    def test_allowed_cells(self):
        for name, gate, _twin, _shell, _runs in ALLOW_CELLS:
            with self.subTest(name):
                self.assertEqual(verdict(gate), "allow", gate)

    def test_a_harmless_command_is_allowed_in_every_shape(self):
        # the same shapes with a harmless command in the slot: nothing may be denied (no false positive from the reader)
        for name, _gate, twin, _shell, _runs in CELLS:
            with self.subTest(name):
                self.assertEqual(verdict(twin), "allow", twin)

    def test_the_other_banned_names_are_read_the_same_way(self):
        for banned in ("mv", "shred", "sudo", "mkfs", "dd"):
            for shape in (lambda w: "$'%s'" % w, lambda w: '$"%s"' % w, lambda w: "$'%s'" % _hex(w)):
                with self.subTest(banned + " " + shape("x")):
                    self.assertEqual(verdict(shape(banned) + " a b"), "deny")

    def test_an_unterminated_ansi_string_does_not_crash_the_gate(self):
        # the shell refuses the command; the gate must neither raise nor read the text after it as data
        for cmd in ("$'rm -rf /nonexistent-path-a", "echo $'a; rm -rf /nonexistent-path-a", "true; $'rm"):
            with self.subTest(cmd):
                self.assertIn(verdict(cmd), ("deny", "allow"))
        self.assertEqual(verdict("echo $'a; rm -rf /nonexistent-path-a"), "deny")

    def test_the_text_after_an_ansi_name_is_still_read(self):
        self.assertEqual(verdict("$'ls' x; rm -rf /nonexistent-path-a"), "deny")
        self.assertEqual(verdict("$'echo' a; $'rm' -rf /nonexistent-path-a"), "deny")
        self.assertEqual(verdict("$'echo' $'rm' -rf /nonexistent-path-a"), "allow")


@unittest.skipUnless(shutil.which("bash"), "needs bash")
class TestAgainstRealShell(unittest.TestCase):
    """The `runs` column of the cells is what a real bash does, not a guess."""

    def test_cells_match_the_shell(self):
        for name, _gate, _twin, shell, runs in CELLS:
            if not UNICODE_ESCAPES and (BS + "u" in shell or BS + "U" in shell):
                continue    # bash 3.2 has no unicode escapes: the gate reads them anyway (it over-refuses there, never under)
            with self.subTest(name):
                self.assertEqual(_shell_runs(shell), runs, shell)

    def test_an_unterminated_ansi_string_is_refused_by_the_shell(self):
        self.assertFalse(_shell_runs("echo $'a; echo XQZMARK >&2"))


DECODE_TABLE = [
    "rm", "r" + BS + "x6d", BS + "x72m", BS + "x72" + BS + "x6d", BS + "162" + BS + "155", BS + "562" + BS + "155",
    BS + "u0072m", BS + "U00000072m", BS + "x7", BS + "x7g", BS + "xg", BS + "x", BS + "u", BS + "U", BS + "c@", BS + "cA",
    BS + "c?", BS + "c" + BS + BS, BS + "c" + BS + BS + "x72", BS + "e", BS + "E", BS + "a", BS + "n", BS + "t",
    BS + BS, BS + BS + "x72", BS + "'", BS + '"', BS + "?", BS + "q", BS + "0", BS + "00", BS + "000", BS + "0000", BS + "1",
    BS + "777", BS + "400", "rm" + BS + "0zz", "rm" + BS + "x00zz", "rm" + BS + "u0000zz", "rm" + BS + "c@zz",
    BS + "x{72}m", BS + "x{72}", BS + "x{7}2", "a" + BS + "x{}b", "a" + BS + "x{72b", BS + "x{72}}", BS + "x{0072}", "a" + BS + "x{ 72}b",
    BS + "x{123456789}z", BS + "x{g}", BS + "x{72 }", BS + "x{7" + BS + "2}", BS + "x{{72}}", BS + "x{100}", BS + "x{+72}", BS + "x{72}6d",
    BS + "x{72" + BS + "x6d", "a" + BS + "x{", BS + "x{72}" + BS + "x{", BS + "u{72}", BS + "U{72}", BS + "x{07e}" + BS + "x7e",
    BS + "x072m", BS + "u00072m", BS + "U000000072m", BS + "0162m", BS + "x6d6", BS + "u006d6", BS + "x" + "7" + BS + "x2",
]


@unittest.skipUnless(shutil.which("bash"), "needs bash")
class TestDecoder(unittest.TestCase):
    """`_ansi_c_decode` against bash's own, byte for byte."""

    @staticmethod
    def _bash_bytes(bodies):
        script = "".join("printf '%%s' $'%s' | od -An -v -tx1 | tr -d ' \\n'; echo\n" % b for b in bodies)
        done = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=120)
        lines = done.stdout.split("\n")[:-1]
        return [bytes.fromhex(x) for x in lines]

    def _compare(self, bodies):
        want = self._bash_bytes(bodies)
        self.assertEqual(len(want), len(bodies))
        for body, w in zip(bodies, want):
            mine = hook._ansi_c_decode(body)
            if any(ord(c) > 0xff for c in mine) or ((BS + "u") in body or (BS + "U") in body) and any(ord(c) > 0x7f for c in mine):
                continue
            if not UNICODE_ESCAPES and ((BS + "u") in body or (BS + "U") in body):
                continue    # a character above one byte: the bytes depend on the locale of the shell
            with self.subTest(body):
                self.assertEqual(mine.encode("latin-1"), w)

    def test_the_table(self):
        self._compare(DECODE_TABLE)

    def test_a_seeded_random_set(self):
        rnd = random.Random(20261211)
        frags = ["r", "m", "x", "u", "U", "c", "e", "a", "0", "1", "7", "9", "A", "F", "g", "@", "?", " ", BS, BS + BS, BS + "'",
                 BS + "x", BS + "u", BS + "U", BS + "c", BS + "0", BS + "1", BS + "72", BS + "162", BS + "777", BS + "x72", BS + "x7g",
                 BS + "u72", BS + "u0072", BS + "U00000072", BS + "x{", BS + "x{72}", BS + "x{72", BS + "x{0072}", "{", "}", BS + "c@", BS + "c?", BS + "c" + BS + BS, BS + "e", BS + "q", "$"]
        bodies = []
        while len(bodies) < 600:
            body = "".join(rnd.choice(frags) for _ in range(rnd.randint(1, 7)))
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


class TestRealHook(unittest.TestCase):
    """Original shapes through the hook's own entry point: exit code 2 = block, 0 = allow."""

    def _run(self, command):
        payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}, "cwd": "/tmp/agents/agent-a"})
        done = subprocess.run([sys.executable, GATE], input=payload, capture_output=True, text=True, timeout=20)
        return done.returncode, done.stderr

    def test_ansi_name_is_blocked(self):
        code, err = self._run("$'rm' -rf /nonexistent-path-a")
        self.assertEqual(code, 2, err)
        self.assertIn("rm", err)

    def test_hex_name_is_blocked(self):
        code, err = self._run("$'" + BS + "x72" + BS + "x6d' -rf /nonexistent-path-a")
        self.assertEqual(code, 2, err)

    def test_locale_name_is_blocked(self):
        code, err = self._run('$"rm" -rf /nonexistent-path-a')
        self.assertEqual(code, 2, err)

    def test_a_script_in_an_ansi_string_is_blocked(self):
        code, err = self._run("bash -c $'true" + BS + "nrm -rf /nonexistent-path-a'")
        self.assertEqual(code, 2, err)

    def test_harmless_shapes_are_allowed(self):
        for cmd in ("$'ls' x", '$"ls" x', "echo $'rm'", "$$'rm' x"):
            with self.subTest(cmd):
                code, err = self._run(cmd)
                self.assertEqual(code, 0, err)


class TestHelpers(unittest.TestCase):
    def test_tokens_an_ansi_string_is_one_decoded_word(self):
        self.assertEqual(hook._tokens("$'rm' x"), [("rm", False), ("x", False)])
        self.assertEqual(hook._tokens("$'" + BS + "x72m' x")[0], ("rm", False))
        self.assertEqual(hook._tokens('$"rm" x')[0], ("rm", False))

    def test_tokens_a_decoded_space_is_a_space_inside_a_quote(self):
        self.assertEqual(hook._tokens("$'a b' c"), [("a b", True), ("c", False)])
        self.assertEqual(hook._tokens("$'a" + BS + "tb' c")[0], ("a\tb", True))

    def test_tokens_a_second_dollar_of_the_process_id_opens_nothing(self):
        self.assertEqual(hook._tokens("$$'rm' x")[0], ("$$rm", False))
        self.assertEqual(hook._tokens("$$$'rm' x")[0], ("$$rm", False))

    def test_tokens_an_escaped_dollar_opens_nothing(self):
        self.assertEqual(hook._tokens(BS + "$'rm' x")[0], (BS + "$rm", False))

    def test_tokens_an_escaped_backslash_does_not_escape_the_dollar(self):
        self.assertEqual(hook._tokens(BS + BS + "$'rm' x")[0], (BS + BS + "rm", False))

    def test_tokens_an_unterminated_ansi_string_is_read_flat(self):
        self.assertEqual(hook._tokens("$'rm x"), [("$rm", False), ("x", False)])

    def test_tokens_the_unescaped_reading_decodes_too(self):
        self.assertEqual(hook._tokens("$'rm' x", unescape=True)[0], ("rm", False))

    def test_decode_stops_at_the_nul_and_keeps_the_rest_of_the_word(self):
        self.assertEqual(hook._ansi_c_decode("rm" + BS + "0zz"), "rm")
        self.assertEqual(hook._tokens("$'rm" + BS + "0zz'x y")[0], ("rmx", False))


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

    def test_many_ansi_words(self):
        self._budget(lambda n: "$'" + BS + "x72m' " * (n // 9), hook._tokens)

    def test_one_long_ansi_string(self):
        self._budget(lambda n: "$'" + (BS + "x72" + BS + "162" + BS + "u0072") * (n // 16) + "'", hook._tokens, hook._quote_map)

    def test_many_unterminated_openers(self):
        self._budget(lambda n: "$" * (n // 2) + "'" + "x" * (n // 2), hook._tokens)
        self._budget(lambda n: ("x $" + BS + "'") * (n // 5), hook._tokens)

    def test_many_dollars(self):
        self._budget(lambda n: "$$$ " * (n // 4), hook._tokens)

    def test_a_hostile_command_is_denied_not_stalled(self):
        text = ("echo $'a" + BS + "x72' ") * 50 + "; $'rm' -rf /nonexistent-path-a"
        self.assertEqual(verdict(text), "deny")


# ----------------------------------------------------------------- mutation check
# (name, file, old text, new text) applied to a copy of the hooks directory. Each old text must occur exactly once, and each
# mutant must turn a cell red (the gate cells in a fresh interpreter).
G = "destructive-gate.py"
MUTANTS = [
    ("the tokenizer reads no ANSI-C string", G,
     "            if seg[i + 1] == \"'\":\n                end = _ansi_c_end(seg, i)", "            if False:\n                end = _ansi_c_end(seg, i)"),
    ("the tokenizer reads no locale string", G,
     "            elif seg[i + 1] == '\"':\n                i += 1", "            elif False:\n                i += 1"),
    ("an ANSI-C string is not decoded", G,
     "                        dec = _ansi_c_decode(seg[i + 2:end - 1])", "                        dec = seg[i + 2:end - 1]"),
    ("the second dollar of a pair opens an ANSI-C string", G,
     "i + 1 < len(seg) and dollars % 2 == 0:", "i + 1 < len(seg):"),
    ("an escaped dollar opens an ANSI-C string", G,
     "if ch == '$' and state[i] == 0 and i != escaped_at and i + 1 < len(seg)", "if ch == '$' and state[i] == 0 and i + 1 < len(seg)"),
    ("a dollar inside a quote opens an ANSI-C string", G,
     "if ch == '$' and state[i] == 0 and i != escaped_at and i + 1 < len(seg)", "if ch == '$' and i != escaped_at and i + 1 < len(seg)"),
    ("an escaped backslash escapes the dollar after it", G,
     "if ch == '\\\\' and i != escaped_at and state[i] != 1 and i + 1 < len(seg):", "if ch == '\\\\' and state[i] != 1 and i + 1 < len(seg):"),
    ("the dollar count is not reset by another character", G,
     "        if ch == '$' and state[i] == 0 and i != escaped_at:\n            dollars += 1\n        else:\n            dollars = 0",
     "        if ch == '$' and state[i] == 0 and i != escaped_at:\n            dollars += 1"),
    ("a decoded space is no space inside a quote", G,
     "                    if any(c in ' \\t\\n' for c in dec):\n                        had_space = True\n", ""),
    ("the decoder keeps the text after a NUL", G, "return ''.join(out).split('\\0', 1)[0]", "return ''.join(out)"),
    ("the decoder reads no hex escape", G, "_ANSI_C_DIGITS = {'x': (", "_ANSI_C_DIGITS = {'X': ("),
    ("the decoder reads no short unicode escape", G, "'u': ('0123456789abcdefABCDEF', 4),", "'w': ('0123456789abcdefABCDEF', 4),"),
    ("the decoder reads no long unicode escape", G, "'U': ('0123456789abcdefABCDEF', 8)}", "'W': ('0123456789abcdefABCDEF', 8)}"),
    ("the decoder reads a hex escape of one digit", G, "'x': ('0123456789abcdefABCDEF', 2)", "'x': ('0123456789abcdefABCDEF', 1)"),
    ("the decoder reads a hex escape of three digits", G, "'x': ('0123456789abcdefABCDEF', 2)", "'x': ('0123456789abcdefABCDEF', 3)"),
    ("the decoder reads a short unicode escape of three digits", G, "'u': ('0123456789abcdefABCDEF', 4)", "'u': ('0123456789abcdefABCDEF', 3)"),
    ("the decoder reads a short unicode escape of five digits", G, "'u': ('0123456789abcdefABCDEF', 4)", "'u': ('0123456789abcdefABCDEF', 5)"),
    ("the decoder reads a long unicode escape of seven digits", G, "'U': ('0123456789abcdefABCDEF', 8)", "'U': ('0123456789abcdefABCDEF', 7)"),
    ("the decoder reads a long unicode escape of nine digits", G, "'U': ('0123456789abcdefABCDEF', 8)", "'U': ('0123456789abcdefABCDEF', 9)"),
    ("the decoder reads no brace hex escape", G,
     "        elif e == 'x' and body[i + 2:i + 3] == '{':", "        elif False:"),
    ("the decoder reads a brace hex escape of two digits", G,
     "            while j < n and body[j] in '0123456789abcdefABCDEF':", "            while j < n and j < i + 5 and body[j] in '0123456789abcdefABCDEF':"),
    ("the decoder keeps more than the low byte of a brace hex escape", G,
     "chr(int(body[i + 3:j], 16) & 0xff if j > i + 3 else 0)", "chr(int(body[i + 3:j], 16) if j > i + 3 else 0)"),
    ("the decoder reads a brace escape with no digit as a character", G,
     "& 0xff if j > i + 3 else 0)", "& 0xff if j > i + 3 else 1)"),
    ("the decoder leaves the closing brace of a brace hex escape", G,
     "            i = j + 1 if body[j:j + 1] == '}' else j\n", "            i = j\n"),
    ("the decoder takes any character for the closing brace of a brace hex escape", G,
     "            i = j + 1 if body[j:j + 1] == '}' else j\n", "            i = j + 1\n"),
    ("the decoder reads no octal escape", G, "        elif e in '01234567':\n            j = i + 1", "        elif False:\n            j = i + 1"),
    ("the decoder reads an octal escape of two digits", G, "        elif e in '01234567':\n            j = i + 1\n            while j < n and j < i + 4 and body[j] in '01234567':",
     "        elif e in '01234567':\n            j = i + 1\n            while j < n and j < i + 3 and body[j] in '01234567':"),
    ("the decoder reads an octal escape of four digits", G, "        elif e in '01234567':\n            j = i + 1\n            while j < n and j < i + 4 and body[j] in '01234567':",
     "        elif e in '01234567':\n            j = i + 1\n            while j < n and j < i + 5 and body[j] in '01234567':"),
    ("the decoder keeps more than the low byte of an octal escape", G, "out.append(chr(int(body[i + 1:j], 8) & 0xff))", "out.append(chr(int(body[i + 1:j], 8)))"),
    ("the decoder reads a control escape as text", G, "        elif e == 'c' and i + 2 < n:", "        elif False:"),
    ("the decoder takes a control-backslash for one character", G,
     "            i += 4 if x == '\\\\' and body[i + 3:i + 4] == '\\\\' else 3", "            i += 3"),
    ("the decoder reads an escape with no digits as a character", G,
     "            if j == i + 2:\n                out.append('\\\\' + e)        # no digit after it: written as it stands\n                i += 2",
     "            if j == i + 2:\n                out.append('\\x00')\n                i += 2"),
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
        except Exception:
            return 'crash'
    return 'allow'
data = json.load(open(cells_json))
failed = [n for n, cmd, want in data['cells'] if verdict(cmd) != want]
# the decoder against what bash made of the same bodies (hex of the bytes)
BS = chr(92)
for body, hx in data['decoded']:
    if any(b >= 0x80 for b in bytes.fromhex(hx)) and (BS + 'u' in body or BS + 'U' in body):
        continue    # the bytes of a wide character depend on the locale of the shell
    try:
        mine = gate._ansi_c_decode(body)
    except Exception:
        mine = None
    if mine is None or any(ord(c) > 0xff for c in mine) or mine.encode('latin-1').hex() != hx:
        failed.append('decode: ' + body)
# function-level checks of readings no whole command tells apart
BS = chr(92)
checks = [
    ('tokens: a decoded space is a space inside a quote', gate._tokens("$'a b' c")[0] == ('a b', True)),
    ('tokens: an escaped backslash does not escape the dollar after it', gate._tokens(BS + BS + "$'rm' x")[0] == (BS + BS + 'rm', False)),
    ('tokens: the process id opens nothing', gate._tokens("$$'rm' x")[0] == ('$$rm', False)),
    ('tokens: a NUL ends the string, the word goes on', gate._tokens("$'rm" + BS + "0zz'x y")[0] == ('rmx', False)),
]
failed += [n for n, ok in checks if not ok]
print(json.dumps(failed))
"""


class MutationCheck(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="ansi-c-name-mutant-")
        cells = [[n, g, "deny" if r else "allow"] for n, g, _t, _s, r in CELLS]
        cells += [[n + " (harmless slot)", t, "allow"] for n, _g, t, _s, _r in CELLS]
        cells += [["unterminated: no crash", "echo $'a; rm -rf /nonexistent-path-a", "deny"],
                  ["unterminated: opener alone", "$'rm", "allow"]]
        bodies = [b for b in DECODE_TABLE if UNICODE_ESCAPES or ((BS + "u") not in b and (BS + "U") not in b)]
        decoded = []
        if shutil.which("bash"):
            for body, raw in zip(bodies, TestDecoder._bash_bytes(bodies)):
                decoded.append([body, raw.hex()])
        cls.cells_path = os.path.join(cls.root, "cells.json")
        with open(cls.cells_path, "w", encoding="utf-8") as fh:
            json.dump({"cells": cells, "decoded": decoded}, fh)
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
