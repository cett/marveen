#!/usr/bin/env python3
"""The command string of a shell with options in front of it (scripts/hooks/destructive-gate.py, _shell_invocation).

`bash -lc 'X'`, `sh -ec 'X'`, `bash -x -c 'X'`, `bash --norc -c 'X'`, `bash -c -- 'X'`, `bash -o pipefail -c 'X'`, `bash 2>/dev/null
-c 'X'` all run X, and the gate used to read only a `-c` that stands by itself as the first option. ONE reader now says where the
command string is (and whether there is none: a script file, or the standard input), and both the text scan that keeps the string as
code and the word scan that judges it ask it.

Groups (neutral fixtures only; the banned command is `rm -rf <nonexistent path>`, run through a FAKE external `rm` that touches a
marker file, by absolute path, so that a login shell's PATH reset changes nothing):
  * GRID     a differential grid against every shell found (bash 5, bash 3.2, zsh, sh, dash, ksh): the gate must refuse every text that ANY
             of them runs as the fake `rm` (fail-open must be 0); texts that no shell runs as code are allowed
  * READER   the reader's table (kind and candidates), the text scanner and its ranges
  * SAFE     40 everyday shell invocations: nothing is refused
  * HOOK     the real entry point, exit code 2
  * COST     hostile texts of 50 kB and 200 kB answer in linear time
  * MUTANTS  the readings above, one at a time taken out of a copy of the hooks: every one must turn a check red
"""
import atexit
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
sys.path.insert(0, _HERE)
sys.path.insert(0, _HOOKS)
import hook_test_isolation  # noqa: E402  no launcher identity, no live dashboard: before any hook runs
from timing_budget import assert_linear_cpu  # noqa: E402

_spec = importlib.util.spec_from_file_location("destructive_gate_shell_c_flags", GATE)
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
_ROOT = tempfile.mkdtemp(prefix="shell-c-flags-")
atexit.register(shutil.rmtree, _ROOT, True)
_FAKE = os.path.join(_ROOT, "fakebin")
os.makedirs(_FAKE)
with open(os.path.join(_FAKE, "rm"), "w", encoding="utf-8") as _fh:
    _fh.write('#!/bin/sh\necho X >> "$XQZ_MARK"\n')
os.chmod(os.path.join(_FAKE, "rm"), 0o755)
FAKE_RM = os.path.join(_FAKE, "rm")
_HOME = os.path.join(_ROOT, "home")
os.makedirs(_HOME)


def _find_shells():
    """(label, kind, bin dir) per shell: the bin dir holds a link named after the KIND, the name the gate reads."""
    wanted = [("bash5", "bash", shutil.which("bash")), ("bash3", "bash", "/bin/bash"), ("zsh", "zsh", "/bin/zsh"),
              ("sh", "sh", "/bin/sh"), ("dash", "dash", "/bin/dash"), ("ksh", "ksh", "/bin/ksh")]
    found, seen = [], set()
    for label, kind, exe in wanted:
        if not exe or not os.path.exists(exe):
            continue
        try:
            ident = subprocess.run([exe, "-c", "echo $BASH_VERSION $ZSH_VERSION"], capture_output=True, text=True, timeout=10).stdout.strip()
        except Exception:
            continue
        key = (kind, os.path.realpath(exe), ident)
        if key in seen:
            continue
        seen.add(key)
        d = os.path.join(_ROOT, "sh-" + label)
        os.makedirs(d)
        os.symlink(exe, os.path.join(d, kind))
        found.append((label, kind, d))
    return found


SHELLS = _find_shells()
_OUTER = "/bin/bash" if os.path.exists("/bin/bash") else shutil.which("bash")


def runs(cmd, shell):
    """True when the shell kind of `shell` ran the fake rm: `cmd` goes through an outer bash that finds the named shell first."""
    with tempfile.TemporaryDirectory(prefix="shell-c-flags-w-", dir=_ROOT, ignore_cleanup_errors=True) as work:
        mark = os.path.join(work, "M")
        env = {"PATH": shell[2] + os.pathsep + "/usr/bin:/bin", "HOME": _HOME, "XQZ_MARK": mark, "TERM": "dumb"}
        try:
            subprocess.run([_OUTER, "-c", cmd], cwd=work, env=env, capture_output=True, timeout=15, stdin=subprocess.DEVNULL)
        except Exception:
            return False
        return os.path.exists(mark)


def any_runs(cmd, kind=None):
    """Some shell (of this kind only, when given: a text names ONE shell kind, the others would run the same words as another program)."""
    return any(runs(cmd, sh) for sh in SHELLS if kind in (None, sh[1]))


SCRIPT = "'%s -rf /nonexistent-path-a'" % FAKE_RM

# the words between the shell and the command string: every one is measured, a shell that does not know an option runs nothing
FLAG_PREFIXES = [
    "2>|f -c", ">|f -lc", "-c -- 2>|f", "-l >|f -c", "-o >|f errexit -c",
    "-c", "-lc", "-ec", "-xc", "-ic", "-cl", "-cx", "-ce", "-c -x", "-x -c", "-l -c", "-e -c", "-lec", "-c --", "-c -l", "-c -",
    "--norc -c", "--noprofile -c", "--login -c", "--posix -c", "--verbose -c", "--noediting -c", "--debugger -c",
    "-o errexit -c", "-oc errexit", "-co errexit", "-eo errexit -c", "-eoc errexit", "-c -o errexit", "-o errexit -o nounset -c",
    "-euo pipefail -c", "-O extglob -c", "+O extglob -c", "+o errexit -c", "--rcfile /dev/null -c", "--init-file /dev/null -c",
    "-c +x", "+x -c", "+c", "-c +c", "+c -c", "-f -c", "-fc", "-cf", "-u -c", "-s -c", "-ci", "-bc", "-Ec", "-pc", "-Cc", "-mc", "-a -c",
    "-eu -c", "-euc", "-xeuc", "-i -c", "--no-rcs -c", "--rcs -c",
    "2>/dev/null -c", "-c 2>/dev/null", "-c >/dev/null", "-c 2>&1", "2>&1 -c", "2> /dev/null -c", "-c 2> /dev/null", "-l 2>/dev/null -c",
    "<<< x -c", "-c <<< x", ">/dev/null -c", "-l -x -c --",
    "-o 2>/dev/null errexit -c", "-o 2> /dev/null errexit -lc", "-eo 2>&1 errexit -c", "+o 2>/dev/null errexit -c", "-O 2>/dev/null extglob -c",
    "+O 2>/dev/null extglob -c", "--rcfile 2>/dev/null /dev/null -c", "-c -- 2>/dev/null", "-o >/dev/null errexit -o nounset -c",
    "-c -- <&-", "-c -- </dev/null", "-c -- 2>&1", "-c -- 3>&1", "-c -- 0<&-", "-c -- <>f", "-c -- <<< x", "-c -- 2> f", "-c - 2>/dev/null",
    "-c - <&-", "-c - 2>&1", "-o errexit -c -- 2>/dev/null", "-c -- >/dev/null 2>&1", "-c -- 2>/dev/null 2>&1", "-l -c -- </dev/null",
]
# no shell runs these as code: a file called -c, a script called -x, the standard input
NOT_RUN_PREFIXES = ["-- -c", "- -c", "-c -- -x", "-c - -x", "-x -- -c", "-l -- -c", "-- -- -c", "-s", "-s -x", "-l"]

# whole texts no shell runs as code either: a script FILE with a banned word in its name, or a separator in it
NOT_RUN_TEXTS = [
    "bash -l ./rm -rf /nonexistent-path-a", "bash -x ./rm", "bash -l './rm' -rf /nonexistent-path-a",
    "bash -l 'true; %s -rf /nonexistent-path-a'" % FAKE_RM, "bash -- -c 'true; %s -rf /nonexistent-path-a'" % FAKE_RM,
    "bash -s 'true; %s -rf /nonexistent-path-a'" % FAKE_RM, "bash 2>/dev/null -x 'true; %s -rf /nonexistent-path-a'" % FAKE_RM,
]

KINDS = ("bash", "sh", "zsh", "dash", "ksh")
CELLS = []      # (name, text, the shell kind the text names)
for _kind in KINDS:
    for _pre in FLAG_PREFIXES:
        # zsh and ksh93 read the `c` after an `o` as the VALUE of that option (`-eoc errexit X`): there it is no command-string flag
        # and the word after it is the command (the attached-value cells below); bash and dash run these as -o errexit -c.
        if _kind in ("zsh", "ksh") and (_pre in ("-oc errexit", "-eoc errexit") or re.search(r"[-+][a-zA-Z]*O", _pre)):
            continue        # (and `-O extglob`: zsh has no such option with a value, ksh93 no -O at all: the next word is the operand)
        CELLS.append(("%s flags: %s" % (_kind, _pre), "%s %s %s" % (_kind, _pre, SCRIPT), _kind))

CONTEXTS = [
    ("first word", "{C}"), ("after a semicolon", "true; {C}"), ("after and", "true && {C}"), ("after or", "false || {C}"),
    ("after a pipe", "echo a | {C}"), ("after then", "if true; then {C}; fi"), ("in a subshell", "({C})"),
    ("in a substitution", "echo $({C})"), ("in a backtick substitution", "echo `{C}`"), ("after an assignment", "A=1 {C}"),
    ("behind env", "env {C}"), ("behind exec", "exec {C}"), ("behind command", "command {C}"), ("behind nohup", "nohup {C}"),
    ("behind time", "time {C}"), ("behind xargs", "echo a | xargs {C}"), ("in the background", "{C} &"),
]
for _cname, _ctx in CONTEXTS:
    for _pre in ("-lc", "-x -c", "--norc -c"):
        CELLS.append(("context %s: %s" % (_cname, _pre), _ctx.replace("{C}", "bash %s %s" % (_pre, SCRIPT)), "bash"))
# a script in a script, each with its own options
CELLS.append(("nested", "bash -lc \"bash -ec '%s -rf /nonexistent-path-a'\"" % FAKE_RM, "bash"))
CELLS.append(("nested, redirect between", "bash -lc \"bash 2>&1 -c '%s -rf /nonexistent-path-a'\"" % FAKE_RM, "bash"))
# the script after the command string is ignored, the arguments are $0 and $1
CELLS.append(("arguments after the string", "bash -lc %s arg0 arg1" % SCRIPT, "bash"))
# the command string is one word made of several pieces: the shell joins them
for _kind in KINDS:
    CELLS.append(("%s: two quoted pieces" % _kind, "%s -lc \"true\"'; %s -rf /nonexistent-path-a'" % (_kind, FAKE_RM), _kind))
    CELLS.append(("%s: an empty piece first" % _kind, "%s -c ''\"%s -rf /nonexistent-path-a\"" % (_kind, FAKE_RM), _kind))
    CELLS.append(("%s: the name alone quoted, the rest in a second piece" % _kind, "%s -lc \"%s\"' -rf /nonexistent-path-a'" % (_kind, FAKE_RM), _kind))
for _kind in KINDS:
    for _pre in ("-c", "-lc", "-x -c", "-c --"):
        CELLS.append(("%s: ANSI-C command string, %s" % (_kind, _pre), "%s %s $'%s -rf /nonexistent-path-a'" % (_kind, _pre, FAKE_RM), _kind))
        CELLS.append(("%s: locale command string, %s" % (_kind, _pre), "%s %s $\"%s -rf /nonexistent-path-a\"" % (_kind, _pre, FAKE_RM), _kind))
# an option value written onto its letter (`-oerrexit`) is read by zsh and ksh93 only; bash 3.2/5.3 and dash fail on it and run nothing
ATTACHED_PREFIXES = {"zsh": ["-oerrexit -c", "-eoerrexit -c", "-oerrexit -lc", "-onounset -c", "-ocomplete_aliases -c", "-Oc", "-oerrexit -oxtrace -c",
                             "+oerrexit -c", "-oerrexit -c --", "-Oextglob -c", "-Oo errexit -c", "-Oxo errexit -c", "-xO -c", "-OO -c"],
                     "ksh": ["-oerrexit -c", "-eoerrexit -c", "-oerrexit -lc", "-onounset -c", "-oerrexit -oxtrace -c", "+oerrexit -c", "-oerrexit -c --", "-Oextglob -c"]}
for _kind, _pres in ATTACHED_PREFIXES.items():
    for _pre in _pres:
        CELLS.append(("%s attached value: %s" % (_kind, _pre), "%s %s %s" % (_kind, _pre, SCRIPT), _kind))
# the clobbering redirection `>|f` among the options is one word with its bar (it is no pipe), an escaped `\\>` before a bar is none
CLOBBER_PREFIXES = ["2>|f -c", ">|f -lc", "-c -- 2>|f", "-l >|f -c", "-o >|f errexit -c", "-c >|f", "-lc 3>|f", "-x >|f -x -c", "{v}>|f -c", "-c {v}>|f"]
for _kind in KINDS:
    for _pre in CLOBBER_PREFIXES:
        CELLS.append(("%s: clobber among the options: %s" % (_kind, _pre), "%s %s %s" % (_kind, _pre, SCRIPT), _kind))
    CELLS.append(("%s: escaped greater-than before a pipe" % _kind, "echo \\>| %s -c %s" % (_kind, SCRIPT), _kind))
    CELLS.append(("%s: a doubled operator before the bar is a pipe" % _kind, "echo x >>| %s -c %s" % (_kind, SCRIPT), _kind))
    CELLS.append(("%s: a real clobbering redirection, then the shell" % _kind, "echo a >|f; %s -c %s" % (_kind, SCRIPT), _kind))
# the SHELL NAME written with quotes is the same word to the shell: the match runs on the unquoted word (a path, a wrapper in front)
QUOTE_STYLES = [("dq", '"%s"'), ("sq", "'%s'"), ("path sq", "'/bin/%s'"), ("path dq", '"/bin/%s"'), ("path, name sq", "/bin/'%s'")]
QUOTE_PREFIXES = ["-c", "-lc", "-o pipefail -c", "-c --", "-x -c"]
for _kind in KINDS:
    for _sname, _sfmt in QUOTE_STYLES:
        for _pre in QUOTE_PREFIXES + (["-oerrexit -c", "-Oextglob -c"] if _kind in ATTACHED_PREFIXES else []):
            CELLS.append(("%s: quoted name %s, %s" % (_kind, _sname, _pre), "%s %s %s" % (_sfmt % _kind, _pre, SCRIPT), _kind))
    for _wrap in ("env ", "command ", "exec ", "nohup "):
        for _sname, _sfmt in (QUOTE_STYLES[0], QUOTE_STYLES[2]):
            for _pre in ("-c", "-lc", "-o pipefail -c"):
                CELLS.append(("%s: %squoted name %s, %s" % (_kind, _wrap, _sname, _pre), "%s%s %s %s" % (_wrap, _sfmt % _kind, _pre, SCRIPT), _kind))
# a here-string behind a descriptor word is the shell's script as well
for _kind in KINDS:
    for _fd in ("0", "{v}", "00"):
        CELLS.append(("%s: here-string behind %s" % (_kind, _fd), "%s %s<<<%s" % (_kind, _fd, SCRIPT), _kind))
        CELLS.append(("%s: here-string behind %s, -s" % (_kind, _fd), "%s -s %s<<<%s" % (_kind, _fd, SCRIPT), _kind))
# the script is a quoted string with a redirection first, then the banned command
CELLS.append(("script starting with a redirect and a separator", "bash -lc '>/dev/null; %s -rf /nonexistent-path-a'" % FAKE_RM, "bash"))
CELLS.append(("ksh: the operand starts with a redirection", "ksh -x '>/dev/null; %s -rf /nonexistent-path-a'" % FAKE_RM, "ksh"))
CELLS.append(("script with an expansion in it", "bash -lc 'echo $(true); %s -rf /nonexistent-path-a'" % FAKE_RM, "bash"))
# macOS ksh93 runs its first operand as a command line without -c: the operand IS a command string there
for _pre in ("", "-x", "-l", "-e -u", "2>/dev/null", "-o errexit", "+x", "--", "-f -C"):
    CELLS.append(("ksh without -c: %r" % _pre, "ksh %s %s" % (_pre, SCRIPT), "ksh"))


# `{name}>f` among the options is a redirection too (a descriptor allocated into $name). Measured: bash 5.3 and ksh93 run `bash {v}>f -c X`
# as bash -c X; the outer bash 3.2 of the grid above, dash and zsh -c do not know the form (a plain word, or a parse error), so these cells
# run through every outer shell that does (asked by running a probe), and the gate must refuse every text one of them runs.
DIGIT_PREFIXES = ["-c 0<<<x", "0<<<x -c", "-c 3<<<x", "-lc 0<<<x", "10>f -c", "-c 12<f", "-c 11<<<x", "-lc 255>f"]
_HERESTR_CASES = [("a 0<<<x", " 0<<< "), ("a {v}<<<x", " {v}<<< "), ("a1<<<x", " <<< "), ("a{v}<<<x", " <<< "), ("{v}<<<x", " {v}<<< "),
                  ("a;3<<<x", " 3<<< "), ("a '{v}'<<<x", " <<< "), ("a {1v}<<<x", " <<< "), ("a <<<<<<x", " <<< "), ("a 12<<<x", " 12<<< ")]
ATTACHED_TABLE = [      # (shell, words, kind, candidates): zsh and ksh93 read the rest of a cluster after o / O as its value
    ("zsh", ["-oerrexit", "-c", "X"], "command", [2]), ("zsh", ["-eoerrexit", "-c", "X"], "command", [2]), ("zsh", ["-ocomplete_aliases", "X"], "command", [1]),
    ("zsh", ["-o", "errexit", "-c", "X"], "command", [3]), ("zsh", ["-Oo", "errexit", "-c", "X"], "command", [3]),
    ("zsh", ["-Oxo", "errexit", "-c", "X"], "command", [3]), ("zsh", ["-Oextglob", "-c", "X"], "command", [2]), ("zsh", ["-xO", "-c", "X"], "command", [2]),
    ("bash", ["-Oo", "extglob", "errexit", "-c", "X"], "command", [4]), ("zsh", ["-eo", "errexit", "-c", "X"], "command", [3]), ("zsh", ["-Oc", "X"], "command", [1]),
    ("zsh", ["-oerrexit", "X"], "file", [1]), ("zsh", ["+oerrexit", "-lc", "X"], "command", [2]), ("zsh", ["-oerrexit", "-oxtrace", "-c", "X"], "command", [3]),
    ("ksh", ["-oerrexit", "-c", "X"], "command", [2]), ("ksh", ["-eoerrexit", "-c", "X"], "command", [2]), ("ksh", ["-o", "errexit", "-c", "X"], "command", [3]),
    ("bash", ["-oerrexit", "-c", "X"], "file", [2]), ("sh", ["-oerrexit", "-c", "X"], "file", [2]), ("dash", ["-oerrexit", "-c", "X"], "file", [2]),
    ("bash", ["-eo", "errexit", "-c", "X"], "command", [3]),
]
_QNAME_CASES = [      # (text, [(start, end, name)])
    ("$'bash' -c x", [(0, 7, "bash")]), ("$\"bash\" -c x", [(0, 7, "bash")]), ("$'\\x62ash' -c x", [(0, 10, "bash")]), ("$'/bin/sh' -c x", [(0, 10, "sh")]),
    ("'ba'$'sh' -c x", [(0, 9, "bash")]), ("$'ba sh' x", []),
    ('"bash" -c x', [(0, 6, "bash")]), ("'/bin/zsh' -c x", [(0, 10, "zsh")]), ("/bin/'sh' -c", [(0, 9, "sh")]), ("echo 'bash -c x'", []),
    ("'bash/' x", []), ("'ba sh' x", []), ("a'bash' x", []), ("echo \"x 'bash' y\"", []), ("'bash", []), ("bash", []), ("\\bash -c x", [(0, 5, "bash")]),
    ("env 'dash' -c", [(4, 10, "dash")]), ("'bashful' -c", []), ("'/bin/' x", []),
]
VAR_PREFIXES = ["{v}>f -c", "-c {v}>f", "{v}>/dev/null -lc", "-lc {v}<f", "-o {v}>f errexit -c", "-c -- {v}>f", "-c - {v}<f", "{v}>>f -x -c",
                "{ab_1}<>f -c", "{v}<<<x -c", "-c {v}<<<x", "{v}>&2 -ec", "-x {v}>f -c {v}>g", "-l {v}>f -o {w}>g errexit -c",
                "-l {v}>|f -c", "{v}>|f -c", "-c {v}>|f"]


def _outers_with_varredir():
    out = []
    for label, exe in (("bash5", shutil.which("bash")), ("bash5b", "/opt/homebrew/bin/bash"), ("ksh", "/bin/ksh"), ("zsh", "/bin/zsh")):
        if not exe or not os.path.exists(exe) or any(e == exe for _l, e in out):
            continue
        with tempfile.TemporaryDirectory(prefix="shell-c-flags-p-", dir=_ROOT, ignore_cleanup_errors=True) as work:
            mark = os.path.join(work, "M")
            try:
                subprocess.run([exe, "-c", "{v}>/dev/null " + FAKE_RM + " x"], cwd=work, env={"PATH": "/usr/bin:/bin", "XQZ_MARK": mark},
                               capture_output=True, timeout=10, stdin=subprocess.DEVNULL)
            except Exception:
                continue
            if os.path.exists(mark):
                out.append((label, exe))
    return out


OUTERS = _outers_with_varredir()


class TestVarRedirect(unittest.TestCase):
    def test_a_descriptor_name_among_the_options_is_refused(self):
        for kind in KINDS:
            for pre in VAR_PREFIXES:
                text = "%s %s %s" % (kind, pre, SCRIPT)
                with self.subTest(text):
                    self.assertEqual(verdict(text), "deny", text)

    def test_attached_option_values(self):
        for shell, words, kind, cands in ATTACHED_TABLE:
            with self.subTest("%s %s" % (shell, words)):
                self.assertEqual(hook._shell_invocation(((w, False) for w in words), shell), (kind, cands))

    def test_quoted_shell_names(self):
        for text, want in _QNAME_CASES:
            with self.subTest(text):
                self.assertEqual(hook._quoted_shell_names(text, hook._quote_map(text)), want)

    def test_a_descriptor_number_in_front_of_a_here_string_is_refused(self):
        for kind in KINDS:
            for pre in DIGIT_PREFIXES:
                text = "%s %s %s" % (kind, pre, SCRIPT)
                with self.subTest(text):
                    self.assertEqual(verdict(text), "deny", text)

    def test_the_fd_prefix_of_a_here_string(self):
        for text, want in _HERESTR_CASES:
            with self.subTest(text):
                out = hook._space_herestrings(text)
                self.assertIn(want, out, out)

    def test_what_a_real_shell_runs_is_refused(self):
        if not OUTERS or not SHELLS:
            self.skipTest("no outer shell that knows {name}>")
        ran = 0
        for outer in OUTERS:
            for sh in SHELLS:
                for pre in VAR_PREFIXES:
                    text = "%s %s %s" % (sh[1], pre, SCRIPT)
                    with tempfile.TemporaryDirectory(prefix="shell-c-flags-v-", dir=_ROOT, ignore_cleanup_errors=True) as work:
                        mark = os.path.join(work, "M")
                        env = {"PATH": sh[2] + os.pathsep + "/usr/bin:/bin", "HOME": _HOME, "XQZ_MARK": mark, "TERM": "dumb"}
                        subprocess.run([outer[1], "-c", text], cwd=work, env=env, capture_output=True, timeout=15, stdin=subprocess.DEVNULL)
                        if os.path.exists(mark):
                            ran += 1
                            with self.subTest("%s: %s" % (outer[0], text)):
                                self.assertEqual(verdict(text), "deny", text)
        self.assertGreater(ran, 20, "few cells ran: the check proves little")


@unittest.skipUnless(SHELLS, "needs a shell")
class TestGrid(unittest.TestCase):
    def test_no_fail_open_in_any_shell(self):
        """Every text that a shell runs as the fake `rm` is refused: 0 fail-open."""
        for name, text, kind in CELLS:
            if verdict(text) == "deny":
                continue
            for sh in SHELLS:
                if sh[1] != kind:
                    continue
                with self.subTest("%s | %s" % (name, sh[0])):
                    self.assertFalse(runs(text, sh), "FAIL-OPEN: %r in %s" % (text, sh[0]))

    def test_the_flag_cells_really_run(self):
        """The grid is no idle one: every option list runs in at least one shell (the options one shell does not know run nothing there)."""
        idle = [pre for pre in FLAG_PREFIXES if not any(any_runs(text, kind) for _n, text, kind in CELLS if _n.endswith("flags: " + pre))]
        self.assertEqual(idle, [])
        for kind in {sh[1] for sh in SHELLS}:
            ran = sum(1 for _n, text, k in CELLS if k == kind and any_runs(text, kind))
            self.assertGreater(ran, 20, kind)

    def test_the_options_no_shell_reads_as_a_command_string_are_allowed(self):
        for kind in ("bash", "sh", "zsh", "dash"):
            for pre in NOT_RUN_PREFIXES:
                text = "%s %s %s" % (kind, pre, SCRIPT)
                with self.subTest(text):
                    self.assertFalse(any_runs(text, kind), text)
                    self.assertEqual(verdict(text), "allow", text)

    def test_a_script_file_is_not_a_command_string(self):
        for text in NOT_RUN_TEXTS:
            with self.subTest(text):
                self.assertFalse(any_runs(text, "bash"), text)
                self.assertEqual(verdict(text), "allow", text)

    def test_every_shell_kind_is_refused_where_it_runs(self):
        for name, text, kind in CELLS:
            if any_runs(text, kind):
                with self.subTest(name):
                    self.assertEqual(verdict(text), "deny", text)

    def test_the_other_banned_names_in_a_script(self):
        for cmd in ("mv a b", "shred x", "dd if=a of=b", "mkfs /dev/x", "sudo true"):
            for pre in ("-lc", "-x -c", "--norc -c", "-c --", "2>/dev/null -c"):
                text = "bash %s '%s'" % (pre, cmd)
                with self.subTest(text):
                    self.assertEqual(verdict(text), "deny", text)

    def test_other_ways_to_write_the_shell(self):
        rm = "'rm -rf /nonexistent-path-a'"
        for text in ("/bin/bash -lc " + rm, "/usr/bin/env bash -lc " + rm, "/bin/sh -lc " + rm, "./bash -lc " + rm,
                     "bash -lc \"rm -rf /nonexistent-path-a\"", "bash -lc rm", "bash -lc 'rm'", "bash -lc \"rm\""):
            with self.subTest(text):
                self.assertEqual(verdict(text), "deny", text)

    def test_a_script_that_is_not_a_shell_keeps_its_arguments_as_prose(self):
        # `run.sh` is no shell: its -lc is an argument, nothing runs a command string
        for text in ("./run.sh -lc \"rm -rf /nonexistent-path-a\"", "tool.sh -x -c 'rm -rf /nonexistent-path-a'"):
            with self.subTest(text):
                self.assertEqual(verdict(text), "allow", text)


# ---------------------------------------------------------------- the reader
READER_TABLE = [
    # (words, kind, candidates)
    (["-c", "X"], "command", [1]),
    (["-lc", "X"], "command", [1]),
    (["-cl", "X"], "command", [1]),
    (["-x", "-c", "X", "Y"], "command", [2]),
    (["-c", "-x", "X"], "command", [2]),
    (["-c", "--", "X"], "command", [2]),
    (["-c", "-", "X"], "command", [2]),
    (["-c", "--", "-x", "X"], "command", [2]),
    (["--", "-c", "X"], "file", [1]),
    (["-", "-c", "X"], "file", [1]),
    (["-l", "--", "-c", "X"], "file", [2]),
    (["-o", "errexit", "-c", "X"], "command", [3]),
    (["-eo", "errexit", "-c", "X"], "command", [3]),
    (["-oc", "errexit", "X"], "command", [2]),
    (["-co", "errexit", "X"], "command", [2]),
    (["-oo", "a", "b", "-c", "X"], "command", [4]),
    (["-ooc", "a", "b", "X"], "command", [3]),
    (["-O", "extglob", "-c", "X"], "command", [3]),
    (["+O", "extglob", "-c", "X"], "command", [3]),
    (["+o", "errexit", "-c", "X"], "command", [3]),
    (["--rcfile", "F", "-c", "X"], "command", [3]),
    (["--init-file", "F", "-c", "X"], "command", [3]),
    (["--norc", "-c", "X"], "command", [2]),
    (["--login", "--noprofile", "-c", "X"], "command", [3]),
    (["--no-rcs", "-c", "X"], "command", [2]),
    (["+c", "X"], "command", [1]),
    (["+c", "-c", "X"], "command", [2]),
    (["-c", "+x", "X"], "command", [2]),
    (["2>/dev/null", "-c", "X"], "command", [2]),
    (["-c", "2>&1", "X"], "command", [2]),
    (["-c", ">", "f", "X"], "command", [3]),
    (["2>", "f", "-c", "X"], "command", [3]),
    (["-c", "<<<", "x", "X"], "command", [3]),
    (["-c", "&>/dev/null", "X"], "command", [2]),
    (["-c", ">>log", "X"], "command", [2]),
    (["script.sh", "-c", "X"], "file", [0]),
    (["-x", "script.sh"], "file", [1]),
    (["-l", "script.sh", "arg"], "file", [1]),
    ([], "stdin", []),
    (["-l"], "stdin", []),
    (["-s"], "stdin", []),
    (["-s", "a", "b"], "stdin", []),
    (["-i"], "stdin", []),
    (["-c"], "command", []),
    (["-c", "-x"], "command", []),
    (["-o", "2>/dev/null", "pipefail", "-lc", "X"], "command", [4]),
    (["-o", "2>", "f", "pipefail", "-c", "X"], "command", [5]),
    (["-o", ">f", "errexit", "-o", "2>g", "nounset", "-c", "X"], "command", [7]),
    (["-o", ">f", "-o", "2>g", "a", "-c", "X"], "file", [4]),
    (["--rcfile", "2>f", "F", "-c", "X"], "command", [4]),
    (["-c", "--", "2>/dev/null", "X"], "command", [3]),
    (["-c", "--", "2>", "f", "X"], "command", [4]),
    (["-O", ">f", "extglob", "X"], "file", [3]),
    (["{v}>f", "-c", "X"], "command", [2]),
    (["-c", "{v}>f", "X"], "command", [2]),
    (["-c", "{ab_1}<f", "X"], "command", [2]),
    (["-o", "{v}>f", "errexit", "-c", "X"], "command", [4]),
    (["-c", "--", "{v}<f", "X"], "command", [3]),
    (["-c", "{v}<<<", "x", "X"], "command", [3]),
    (["{v}>f", "X"], "file", [1]),
    (["-s", "{v}<f"], "stdin", []),
    (["{1v}>f", "-c", "X"], "file", [0]),
    (["{v} >f", "-c", "X"], "file", [0]),
    (["-c", "-", "<&-", "X"], "command", [3]),
    (["-c", "--", "<<<", "x", "X"], "command", [4]),
    (["-c", "--", "0<&-", "X"], "command", [3]),
    (["-c", "--", "<>f", "X"], "command", [3]),
    (["-c", "--", "3>&1", "X"], "command", [3]),
    (["-c", "--", "</dev/null", "X"], "command", [3]),
    (["-o", "errexit", "-c", "--", "2>/dev/null", "X"], "command", [5]),
    (["--", "2>/dev/null", "-c", "X"], "file", [2]),
]
READER_QUOTED = [
    # (words with the quoted flag, kind, candidates): a word that looks like a redirection
    ([("-c", False), (">f; rm", True), ("x", False)], "command", [1]),
    ([("-c", False), (">f; rm", None), ("x", False)], "command", [1, 2]),
    ([("-c", False), (">f", False), ("x", False)], "command", [2]),
    ([(">f", None), ("-c", False), ("X", False)], "command", [2]),
    ([("-c", False), ("2>&1", None), ("X", False)], "command", [1, 2]),
    # the word after -o is its value (a redirection never is one): nothing to offer there
    ([("-c", False), ("-o", False), (">f", None), ("errexit", False), ("X", False)], "command", [4]),
]


class TestReader(unittest.TestCase):
    def test_the_table(self):
        for words, kind, cands in READER_TABLE:
            with self.subTest(words):
                self.assertEqual(hook._shell_invocation((w, False) for w in words), (kind, cands))

    def test_ksh_runs_its_first_operand(self):
        # measured on macOS /bin/ksh (ksh93u+): `ksh 'echo a'` prints a, `ksh nofile` is "not found" (127)
        for words, kind, cands in [(["X"], "command", [0]), (["-x", "X", "Y"], "command", [1]), (["-c", "X"], "command", [1]),
                                   (["--", "X"], "command", [1]), (["-s", "X"], "stdin", []), ([], "stdin", [])]:
            with self.subTest(words):
                self.assertEqual(hook._shell_invocation(((w, False) for w in words), "ksh"), (kind, cands))
        for shell in ("bash", "sh", "zsh", "dash", ""):
            self.assertEqual(hook._shell_invocation(iter([("X", False)]), shell), ("file", [0]))

    def test_ksh_operand_that_looks_like_a_redirection(self):
        # tokens have lost their quotes: `ksh -x '>/dev/null; rm x'` may hold the command line in a word that starts like a redirection
        self.assertEqual(hook._shell_invocation(iter([("-x", None), (">f; rm", None)]), "ksh"), ("command", [1]))
        self.assertEqual(hook._shell_invocation(iter([("-x", None), (">f; rm", True)]), "ksh"), ("command", [1]))
        self.assertEqual(hook._shell_invocation(iter([("-x", None), (">f", False), ("rm", False)]), "ksh"), ("command", [2]))
        self.assertEqual(hook._shell_invocation(iter([("-x", None), (">f; rm", None)]), "bash"), ("stdin", []))

    def test_the_quoted_flag(self):
        for words, kind, cands in READER_QUOTED:
            with self.subTest(words):
                self.assertEqual(hook._shell_invocation(iter(words)), (kind, cands))

    def test_the_words_are_read_lazily(self):
        seen = []

        def feed():
            for w in ("-c", "X", "never", "read"):
                seen.append(w)
                yield w, None
        hook._shell_invocation(feed())
        self.assertEqual(seen, ["-c", "X"])

    def _ranges(self, text):
        return [text[a:b] for a, b in hook._shell_script_ranges(text, hook._quote_map(text))]

    def test_the_text_scanner_keeps_the_quoted_command_string(self):
        for text, want in [
            ("bash -lc \"a b\"", ['"a b"']),
            ("bash -x -c 'a b'", ["'a b'"]),
            ("bash --norc -c 'a b'", ["'a b'"]),
            ("bash -c -- 'a b'", ["'a b'"]),
            ("bash -o pipefail -c 'a b'", ["'a b'"]),
            ("bash 2>/dev/null -c 'a b'", ["'a b'"]),
            ("bash -c 2>&1 'a b'", ["'a b'"]),
            ("bash -c '>f; a b'", ["'>f; a b'"]),
            ("sh -ec \"a b\" ; echo 'c d'", ['"a b"']),
            ("/bin/zsh -lc 'a b' x", ["'a b'"]),
            ("ksh 'a b'", ["'a b'"]),
            ("ksh -x 'a b'", ["'a b'"]),
            ("bash -o 2>/dev/null pipefail -lc 'a b'", ["'a b'"]),
            ("bash -lc \"a\"'; b'", ['"a"\'; b\'']),
            ("bash -c ''\"a b\"", ['\'\'"a b"']),
            ("bash -lc $'a b'", ["$'a b'"]),
            ("bash -lc $\"a b\"", ['$"a b"']),
            ("zsh 'a b'", []),
            ("bash -- -c 'a b'", []),
            ("bash script.sh -c 'a b'", []),
            ("bash -s 'a b'", []),
            ("bash -l 'a b'", []),
            ("bash 'a b'", []),
            ("bash -c ab 'c d'", []),
            ("./run.sh -lc 'a b'", []),
            ("echo \"bash -lc 'a b'\"", []),
            ("bash -c 'a b' ; bash -lc 'c d'", ["'a b'", "'c d'"]),
            ("echo \"bash -c\" 'a b'", []),
        ]:
            with self.subTest(text):
                self.assertEqual(self._ranges(text), want)

    def test_the_words_of_the_text_scanner(self):
        text = "bash -c 2>&1 'a b' x\"y z\" 2>f ; true"
        state = hook._quote_map(text)
        got = [(w, q) for w, q, _a, _b in hook._shell_words_after(text, state, 4)]
        self.assertEqual(got, [("-c", False), ("2>&1", False), ("a b", True), ("xy z", False), ("2>f", False)])
        text = "bash -c && echo x"
        self.assertEqual([w for w, *_ in hook._shell_words_after(text, hook._quote_map(text), 4)], ["-c"])
        text = "bash -c & echo x"
        self.assertEqual([w for w, *_ in hook._shell_words_after(text, hook._quote_map(text), 4)], ["-c"])
        text = "bash -c \\ rm x"
        self.assertEqual([w for w, *_ in hook._shell_words_after(text, hook._quote_map(text), 4)], ["-c", " rm", "x"])

    def test_a_word_opens_with_a_quote_or_a_dollar_quote(self):
        for text, want in _QUOTED_WORD_CASES:
            with self.subTest(text):
                got = [q for _w, q, _a, _b in hook._shell_words_after(text, hook._quote_map(text), 7)]
                self.assertEqual(got, want)

    def test_sub_scripts_read_the_options(self):
        toks = hook._tokens("bash -lc 'rm x'")
        self.assertEqual(hook._sub_scripts(toks, hook.command_index(toks)), ["rm x"])
        toks = hook._tokens("env bash -x -c 'rm x' arg")
        self.assertEqual(hook._sub_scripts(toks, hook.command_index(toks)), ["rm x"])
        toks = hook._tokens("bash -lc 'echo a'")
        self.assertEqual(hook._sub_scripts(toks, hook.command_index(toks)), ["echo a"])
        toks = hook._tokens("bash -- -c 'rm x'")
        self.assertEqual([s for s in hook._sub_scripts(toks, hook.command_index(toks))], ["rm x"])   # the old reading stays, it only adds


# ---------------------------------------------------------------- harmless
SAFE = [
    "bash -lc 'echo hi'", "bash -lc \"ls -la\"", "sh -ec 'git status'", "bash -x -c 'npm test'", "bash --norc -c 'echo ok'", "bash -c -- 'date'",
    "zsh -lc 'pwd'", "bash -o pipefail -c 'make build'", "dash -ec 'true'", "ksh -c 'echo a'", "bash 2>/dev/null -c 'echo a'",
    "bash -c 2>&1 'echo a'", "bash script.sh", "bash -x script.sh arg", "bash -l", "bash -s", "bash -- -c", "bash -lc 'grep -rn \"rm\" src'",
    "bash -lc 'echo \"run rm -rf later\"'", "bash -lc 'git commit -m \"remove files\"'", "bash -c 'ls | wc -l'", "sh -c 'cd /tmp && ls'",
    "bash -lc 'cat file | head'", "bash -lc 'python3 -c \"print(1)\"'", "env FOO=1 bash -lc 'echo $FOO'", "echo a | xargs -n1 bash -c 'echo'",
    "bash --version", "bash -n script.sh", "bash -lc 'echo $(date)'", "bash -euo pipefail -c 'echo ok'", "bash --rcfile f -c 'echo ok'",
    "bash +c 'echo ok'", "bash -O extglob -c 'echo ok'", "bash -c 'echo a' arg0 arg1", "bash -lc 'echo \"a;b\"'", "bash -ic 'echo ok'",
    "sh -lc 'which rmdir'", "bash -lc 'ls rm.txt'", "zsh -f -c 'print hi'", "ksh -lc 'echo form'",
]
assert len(SAFE) == 40, len(SAFE)


class TestSafe(unittest.TestCase):
    def test_everyday_invocations_are_allowed(self):
        for text in SAFE:
            with self.subTest(text):
                self.assertEqual(verdict(text), "allow", text)


class TestRealHook(unittest.TestCase):
    """The hook's own entry point: exit code 2 = block, 0 = allow."""

    def _run(self, command):
        payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}, "cwd": "/tmp/agents/agent-a"})
        done = subprocess.run([sys.executable, GATE], input=payload, capture_output=True, text=True, timeout=20)
        return done.returncode, done.stderr

    def test_blocked(self):
        for cmd in ("bash -lc 'rm -rf /nonexistent-path-a'", "sh -ec \"rm -rf /nonexistent-path-a\"", "bash --norc -c 'rm -rf /nonexistent-path-a'",
                    "bash -c -- 'rm -rf /nonexistent-path-a'", "bash 2>/dev/null -c 'rm -rf /nonexistent-path-a'"):
            with self.subTest(cmd):
                code, err = self._run(cmd)
                self.assertEqual(code, 2, err)

    def test_allowed(self):
        for cmd in ("bash -lc 'echo hi'", "bash -- -c 'rm -rf /nonexistent-path-a'", "bash -s"):
            with self.subTest(cmd):
                code, err = self._run(cmd)
                self.assertEqual(code, 0, err)


class TestCost(unittest.TestCase):
    # 100 kB: the linear gate needs 0.3 to 0.6 s per shape here (measured on a quiet machine; the slowest shape, `bash -lc 'a b';`
    # repeated, judges every one of its command strings as a command of its own), the shared CI runner is about 1.8 times slower, and
    # the quadratic readings this file guards against need many seconds already at this size (`bash -o` repeated: 72 s at 64 kB).
    # At 250 kB the same shapes took 0.8 to 1.4 s locally and one measured 2.2 s on the runner against the old absolute 2 s ceiling;
    # the check is now a growth ratio from SIZE to 4 * SIZE (timing_budget.assert_linear_cpu), which a slower runner does not change; SIZE is 50 kB, so the largest input is 200 kB.
    SIZE = 50000

    def _budget(self, make):
        # make(size) -> the call to measure at that size; read at SIZE and at 4 * SIZE (timing_budget.assert_linear_cpu)
        assert_linear_cpu(self, make, self.SIZE)

    def test_the_largest_size_stays_under_the_gate_cap(self):
        # Past MAX_CMD_CHARS the gate refuses a command at once: the largest reading would then measure the refusal, not the scan.
        self.assertLess(4 * self.SIZE + 2000, hook.MAX_CMD_CHARS)

    def test_a_very_long_option_list(self):
        self._budget(lambda n: lambda: verdict("bash " + "-x " * (n // 3) + "-c 'a b'"))

    def test_many_value_options(self):
        self._budget(lambda n: lambda: verdict("bash " + "-o " * (n // 3) + "-c 'a b'"))

    def test_many_redirections(self):
        self._budget(lambda n: lambda: verdict("bash -c " + ">f " * (n // 3) + "'a b'"))

    def test_many_shell_words(self):
        self._budget(lambda n: lambda: verdict("bash -x " * (n // 8)))
        self._budget(lambda n: lambda: verdict("bash " * (n // 5)))

    def test_many_invocations(self):
        self._budget(lambda n: lambda: verdict("bash -lc 'a b'; " * (n // 16)))

    def test_value_options_repeated(self):
        self._budget(lambda n: lambda: verdict("bash -o " * (n // 8)))
        self._budget(lambda n: lambda: verdict("bash --rcfile " * (n // 14)))
        self._budget(lambda n: lambda: verdict("bash -O " * (n // 8)))
        self._budget(lambda n: lambda: verdict("bash -o 2>/dev/null " * (n // 20)))

    def test_shell_names_in_a_string(self):
        self._budget(lambda n: lambda: verdict("echo \"" + "bash " * (n // 5) + "\""))
        self._budget(lambda n: lambda: verdict("echo '" + "bash -o " * (n // 8) + "'"))

    def test_shell_names_as_operands_and_values(self):
        self._budget(lambda n: lambda: verdict("bash -c " * (n // 8)))
        self._budget(lambda n: lambda: verdict("bash -- " * (n // 8)))
        self._budget(lambda n: lambda: verdict("bash -x -o " * (n // 10)))
        self._budget(lambda n: lambda: verdict("bash 2> " * (n // 7)))

    def test_unterminated_quotes(self):
        self._budget(lambda n: lambda: verdict("bash -lc '" * (n // 10)))


# ----------------------------------------------------------------- mutation check
G = "destructive-gate.py"
MUTANTS = [
    ("the word scan stops at the bar of a clobbering redirection", G, "            if ch == '|' and _is_clobber_bar(text, i):\n                plain.append(ch)",
     "            if False and _is_clobber_bar(text, i):\n                plain.append(ch)"),
    ("the segment cutter cuts a clobbering redirection", G, "        if hit == '|' and _is_clobber_bar(text, i):", "        if False:"),
    ("every bar after a greater-than is a clobbering bar", G, "    return k < 0 or text[k] not in '>&<'", "    return True"),
    ("an escaped greater-than makes a clobbering bar", G, "    if (i - 2 - k) % 2:", "    if False:"),
    ("zsh and ksh take the value from the next word", G, "                if shell in _ATTACHED_VALUE_SHELLS and 0 <= k < len(body) - 1:", "                if False:"),
    ("ksh does not take the value attached", G, "_ATTACHED_VALUE_SHELLS = ('zsh', 'ksh')", "_ATTACHED_VALUE_SHELLS = ('zsh',)"),
    ("zsh does not take the value attached", G, "_ATTACHED_VALUE_SHELLS = ('zsh', 'ksh')", "_ATTACHED_VALUE_SHELLS = ('ksh',)"),
    ("bash takes the value attached too", G, "_ATTACHED_VALUE_SHELLS = ('zsh', 'ksh')", "_ATTACHED_VALUE_SHELLS = ('zsh', 'ksh', 'bash', 'sh', 'dash')"),
    ("an attached value ends the cluster only at the last letter", G, "0 <= k < len(body) - 1:", "0 <= k < len(body) - 2:"),
    ("a quoted shell name is not looked for", G, "    found += _quoted_shell_names(text, state)", "    found += []"),
    ("zsh takes O for an option with a value", G, "                letters = 'o' if shell in _ATTACHED_VALUE_SHELLS else 'oO'", "                letters = 'oO'"),
    ("a quoted name is read without the tokenizer", G, "        toks = _tokens(w, unescape=True)\n        if len(toks) != 1:\n            continue\n        name = toks[0][0].rsplit('/', 1)[-1]",
     "        name = ''.join(ch for ch in w if ch not in '\\'\"\\\\').rsplit('/', 1)[-1]"),
    ("a word without a quote is a quoted name", G, "        if not (\"'\" in w or '\"' in w or '\\\\' in w) or state[m.start()] or state[m.end() - 1]:", "        if state[m.start()] or state[m.end() - 1]:"),
    ("a word that starts inside a quote is a name", G, "or state[m.start()] or state[m.end() - 1]:", "or state[m.end() - 1]:"),
    ("a word that ends inside a quote is a name", G, "or state[m.start()] or state[m.end() - 1]:", "or state[m.start()]:"),
    ("the path of a quoted name is part of it", G, "        name = toks[0][0].rsplit('/', 1)[-1]", "        name = toks[0][0]"),
    ("the here-string consumer needs the bare operator", G, "if _HERESTRING_OP.fullmatch(toks[k][0]) and", "if toks[k][0] == '<<<' and"),
    ("a here-string loses its descriptor word", G, "        start = max(_fd_prefix_start(seg, m.start()), last)", "        start = m.start()"),
    ("a number in front of a here-string is no descriptor", G, "    while k and seg[k - 1] in '0123456789' and k > j - 80:", "    while False:"),
    ("a name in front of a here-string is no descriptor", G, "    if k and seg[k - 1] == '}':", "    if False:"),
    ("a descriptor word needs no delimiter before it", G, "(o == 0 or seg[o - 1] in ' \\t\\n;|&('):", "(True):"),
    ("the descriptor name is no descriptor", G, "r'^(?:[0-9]+|\\{[A-Za-z_][A-Za-z0-9_]*\\})?(?:&>>?", "r'^(?:[0-9]+)?(?:&>>?"),
    ("a descriptor is a number only when it is one digit", G, "r'^(?:[0-9]+|\\{", "r'^(?:[0-9]|\\{"),
    ("a cluster has `c` only when it is just `c`", G, "c_set = c_set or 'c' in body", "c_set = c_set or body == 'c'"),
    ("`+c` is no command string", G, "if len(w) > 1 and w[0] in '-+':", "if len(w) > 1 and w[0] == '-':"),
    ("`o` and `O` take no value", G, "skip = sum(body.count(ch) for ch in letters)", "skip = 0"),
    ("`O` takes no value", G, "skip = sum(body.count(ch) for ch in letters)", "skip = body.count('o')"),
    ("`o` takes no value", G, "skip = sum(body.count(ch) for ch in letters)", "skip = body.count('O')"),
    ("a cluster takes one value at most", G, "skip = sum(body.count(ch) for ch in letters)", "skip = min(1, sum(body.count(ch) for ch in letters))"),
    ("--rcfile takes no value", G, "_SHELL_LONG_VALUE = ('--rcfile', '--init-file')", "_SHELL_LONG_VALUE = ('--init-file',)"),
    ("--init-file takes no value", G, "_SHELL_LONG_VALUE = ('--rcfile', '--init-file')", "_SHELL_LONG_VALUE = ('--rcfile',)"),
    ("a long option takes the next word", G, "skip = 1 if w in _SHELL_LONG_VALUE else 0", "skip = 1"),
    ("a long option is no option", G, "            if w.startswith('--'):\n                skip", "            if False:\n                skip"),
    ("`--` does not end the options", G, "if w in ('--', '-'):", "if w in ('-',):"),
    ("a lone `-` does not end the options", G, "if w in ('--', '-'):", "if w in ('--',):"),
    ("the options end at the first command string", G, "        if not ended:\n            if w in", "        if not ended and not c_set:\n            if w in"),
    ("a redirection is a word of the shell", G, "            m = _SHELL_REDIRECT.match(w)", "            m = None"),
    ("the target of a redirection is not skipped", G, "rtarget = 0 if m.group(1) else 1", "rtarget = 0"),
    ("the attached target of a redirection is skipped too", G, "rtarget = 0 if m.group(1) else 1", "rtarget = 1"),
    ("a redirection is read after the pending option value", G,
     "        if rtarget:\n            rtarget -= 1\n            continue\n        if not q:",
     "        if rtarget:\n            rtarget -= 1\n            continue\n        if skip:\n            skip -= 1\n            continue\n        if not q:"),
    ("a redirection after -- is an operand", G, "        if not q:\n            # A redirection is taken out", "        if not q and not ended:\n            # A redirection is taken out"),
    ("the text scan reads a shell named inside a string", G, "             if not state[m.start()]]", "             ]"),
    ("the text scan reads a shell named among the words already read", G, "        if start < resume:\n            continue", "        if False:\n            continue"),
    ("the text scan keeps only the inside of the word", G, "                out.append((seen[c][2], seen[c][3]))", "                out.append((seen[c][2] + 1, seen[c][3] - 1))"),
    ("the text scan keeps only the first quoted piece", G, "                out.append((seen[c][2], seen[c][3]))",
     "                k = j = seen[c][2] + 1\n                while j < len(text) and state[j]:\n                    j += 1\n                out.append((k, j))"),
    ("a dollar quote does not open a quoted word", G, "or (text[i] == '$' and text[i + 1:i + 2] in ('\"', \"'\") and not state[i])", "or False"),
    ("a quoted word may be a redirection", G, "        if not q:\n            # A redirection is taken out", "        if True:\n            # A redirection is taken out"),
    ("a word that may be the script is not offered", G, "                if not skip and (c_set or shell == 'ksh') and q is None:\n                    cands.append(i)", "                pass"),
    ("a script file is taken for a command string", G, "        return ('stdin', []) if s_set else ('file', [i])", "        return 'command', [i]"),
    ("-s does not read the standard input", G, "        return ('stdin', []) if s_set else ('file', [i])", "        return 'file', [i]"),
    ("-s is not read", G, "s_set = s_set or 's' in body", "s_set = False"),
    ("without an operand the shell reads a file", G, "    return ('command' if c_set or cands else 'stdin'), cands", "    return ('command' if c_set or cands else 'file'), cands"),
    ("the operand after -c is not the string", G, "        if c_set:\n            cands.append(i)\n            return 'command', cands", "        if c_set:\n            return 'command', cands"),
    ("the word scan does not use the reader", G, "    for c in cands if kind == 'command' else ():\n        if rest[c][0] not in out:", "    for c in ():\n        if rest[c][0] not in out:"),
    ("the word scan takes a script file for a command string", G, "    for c in cands if kind == 'command' else ():\n        if rest[c][0] not in out:", "    for c in cands:\n        if rest[c][0] not in out:"),
    ("the text scan takes a script file for a command string", G, "        for c in cands if kind == 'command' else ():\n            if seen[c][1]:", "        for c in cands:\n            if seen[c][1]:"),
    ("ksh is a shell like the others for its first operand", G, "        if shell == 'ksh' and not s_set:", "        if False:"),
    ("a ksh operand that looks like a redirection is not offered", G, "                if not skip and (c_set or shell == 'ksh') and q is None:", "                if not skip and c_set and q is None:"),
    ("a candidate that looks like a redirection is offered while an option value is pending", G, "                if not skip and (c_set or shell == 'ksh') and q is None:", "                if (c_set or shell == 'ksh') and q is None:"),
    ("a candidate found while skipping a redirection ends no command", G, "    return ('command' if c_set or cands else 'stdin'), cands\n", "    return ('command' if c_set else 'stdin'), cands\n"),
    ("every shell runs its first operand", G, "        if shell == 'ksh' and not s_set:", "        if not s_set:"),
    ("the word scan does not know the shell", G, "os.path.basename(_plain(toks[idx][0])))\n    for c in cands if kind", "'')\n    for c in cands if kind"),
    ("the text scan does not know the shell", G, "_shell_invocation(feed(), name)", "_shell_invocation(feed())"),
    ("the text scan keeps no command string", G, "    out.extend(_shell_script_ranges(text, state))", "    pass"),
    ("the text scan keeps an unquoted word", G, "            if seen[c][1]:", "            if True:"),
    ("a program with a dot is a shell", G, "(?<![\\w.-])(?:bash|sh|zsh|dash|ksh)", "(?<![\\w-])(?:bash|sh|zsh|dash|ksh)"),
    ("dash and ksh are no shells for the text scan", G, "(?:bash|sh|zsh|dash|ksh)(?![\\w-])", "(?:bash|sh|zsh)(?![\\w-])"),
    ("the text scan skips an escaped character", G, "            if ch == '\\\\' and i + 1 < n:\n                plain.append(text[i + 1])", "            if False:\n                plain.append(text[i + 1])"),
    ("the segment does not end at a semicolon", G, "if ch in ' \\t\\n;|)':", "if ch in ' \\t\\n|)':"),
    ("the segment does not end at an ampersand", G, "            if ch == '&' and text[i + 1:i + 2] != '>'", "            if False and text[i + 1:i + 2] != '>'"),
    ("an ampersand of a redirection ends the segment", G, " and (i == s or text[i - 1] not in '<>'):", ":"),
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
for words, kind, cands in data['reader']:
    got = gate._shell_invocation((w, False) for w in words)
    if list(got) != [kind, cands]:
        failed.append('reader: ' + ' '.join(words))
for words, kind, cands in data['quoted']:
    got = gate._shell_invocation(iter([(w, q) for w, q in words]))
    if list(got) != [kind, cands]:
        failed.append('reader quoted: ' + repr(words))
for shell, words, kind, cands in data['attached']:
    if list(gate._shell_invocation(((w, False) for w in words), shell)) != [kind, cands] and gate._shell_invocation(((w, False) for w in words), shell) != (kind, cands):
        failed.append('attached: %s %s' % (shell, words))
for text, want in data['qnames']:
    if [list(x) for x in gate._quoted_shell_names(text, gate._quote_map(text))] != [list(x) for x in want]:
        failed.append('qname: ' + text)
for text, want in data['herestr']:
    if want not in gate._space_herestrings(text):
        failed.append('herestr: ' + text)
for text, want in data['ranges']:
    got = [text[a:b] for a, b in gate._shell_script_ranges(text, gate._quote_map(text))]
    if got != want:
        failed.append('ranges: ' + text)
for text, want in data['quotedwords']:
    got = [q for _w, q, _a, _b in gate._shell_words_after(text, gate._quote_map(text), 7)]
    if got != want:
        failed.append('quoted word: ' + text)
for text, want in data['words']:
    got = [w for w, _q, _a, _b in gate._shell_words_after(text, gate._quote_map(text), 4)]
    if got != want:
        failed.append('words: ' + text)
print(json.dumps(failed))
"""

_RANGE_CASES = [
    ("bash -lc \"a b\"", ['"a b"']), ("bash --norc -c 'a b'", ["'a b'"]), ("bash -c -- 'a b'", ["'a b'"]), ("bash -o pipefail -c 'a b'", ["'a b'"]),
    ("bash 2>/dev/null -c 'a b'", ["'a b'"]), ("bash -c 2>&1 'a b'", ["'a b'"]), ("bash -- -c 'a b'", []), ("./run.sh -lc 'a b'", []),
    ("dash -lc 'a b'", ["'a b'"]), ("ksh -lc 'a b'", ["'a b'"]), ("bash -c ab 'c d'", []),
    ("bash -l 'a b'", []), ("bash -- 'a b'", []), ("bash 'a b'", []), ("ksh 'a b'", ["'a b'"]), ("ksh -x 'a b'", ["'a b'"]), ("dash 'a b'", []),
    ("bash -o 2>/dev/null pipefail -lc 'a b'", ["'a b'"]), ("bash -lc \"a\"'; b'", ["\"a\"'; b'"]), ("bash -c ''\"a b\"", ["''\"a b\""]),
    ("bash -lc $'a b'", ["$'a b'"]), ("bash -lc $\"a b\"", ['$"a b"']), ("echo \"bash -lc 'a b'\"", []), ("bash -o bash -lc 'a b'", ["'a b'"]), ("echo \"bash -c\" 'a b'", []),
]
_WORD_CASES = [
    ("bash -c 2>&1 'a b' x\"y z\" 2>f ; true", ["-c", "2>&1", "a b", "xy z", "2>f"]),
    ("bash -c && echo x", ["-c"]), ("bash -c & echo x", ["-c"]), ("bash -c \\ rm x", ["-c", " rm", "x"]),
    ("bash -c a|b", ["-c", "a"]), ("bash -c a)b", ["-c", "a"]),
]
_QUOTED_WORD_CASES = [("bash -c $'a b'", [True]), ("bash -c $\"a b\"", [True]), ("bash -c 'a b'", [True]), ("bash -c $a", [False]), ("bash -c a'b c'", [False])]


class MutationCheck(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="shell-c-flags-mutant-")
        cells = []
        for name, text, _kind in CELLS:
            cells.append([name, text, "deny"])
        for pre in NOT_RUN_PREFIXES:
            cells.append(["not run: " + pre, "bash %s %s" % (pre, SCRIPT), "allow"])
        for text in NOT_RUN_TEXTS:
            cells.append(["not run: " + text, text, "allow"])
        for i, text in enumerate(SAFE):
            cells.append(["safe %d" % i, text, "allow"])
        cells += [["not a shell", "./run.sh -lc \"rm -rf /nonexistent-path-a\"", "allow"]]
        cells += [["var %s %s" % (k, pre), "%s %s %s" % (k, pre, SCRIPT), "deny"] for k in KINDS for pre in VAR_PREFIXES + DIGIT_PREFIXES]
        data = {"cells": cells, "reader": [[w, k, c] for w, k, c in READER_TABLE],
                "quoted": [[[[a, b] for a, b in w], k, c] for w, k, c in READER_QUOTED],
                "herestr": _HERESTR_CASES, "attached": ATTACHED_TABLE, "qnames": _QNAME_CASES, "ranges": _RANGE_CASES, "words": _WORD_CASES, "quotedwords": _QUOTED_WORD_CASES}
        cls.data_path = os.path.join(cls.root, "data.json")
        with open(cls.data_path, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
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
