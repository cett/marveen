#!/usr/bin/env python3
"""Head positions of scripts/hooks/secret-read-gate.py: the shapes that move or hide the COMMAND WORD of a reader.

The gate decides what a command reads by the command word (a recursive grep, `rg`, `find -exec`, an archiver, a recursive copier
over a directory that holds a protected file) and by the words of the command. A redirection, an assignment, a wrapper with its
options, an expansion that is empty at run time and an option cluster all stand in front of, or inside, the command word without
changing which program runs. The gate therefore judges a SET of candidate command words (`_head_candidates`), not one.

The bulk of the cells run through ONE in-process import of the gate (the file name has a hyphen: importlib) over a throw-away
install tree, as a table: shape x context (top level, `$( )`, backticks, `bash -c`, behind `env` / `sudo` / `command`, after `;`,
`&&` and `|`). The subprocess cells keep the exit-code contract: exit 2, the reason names the file only (never a path, never the
content), exit 0 and silence for an allowed call. Neutral fixtures only (agent-a, agent-b).

  1. Candidate heads (redirections, expansions, glued expansions, wrapper options): BLOCK table, FP table, timing at the size limit.

Run: python3 <thisfile>   (SECRET_GATE_PATH names a gate file other than scripts/hooks/secret-read-gate.py)
"""
import contextlib
import importlib.util
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
GATE_SRC = os.environ.get('SECRET_GATE_PATH') or os.path.join(SCRIPTS, 'hooks', 'secret-read-gate.py')
TOKEN = 'tok-' + 'c3' * 16
KEY = 'a1' * 32
GENERIC = 'a token file is not for an agent to read or change'
MAX_TEXT = 200000
# The slow cells (timings near the size limit, the differential fuzz) run when HEADS_SLOW=1: the CI `gates-slow` job sets it, a local
# run without it stays small. One 200000-character worst-case cell stays in the plain run.
SLOW = unittest.skipUnless(os.environ.get('HEADS_SLOW') == '1', 'slow cell: HEADS_SLOW=1 (set by the CI gates-slow job)')
LIMIT_SECONDS = 5.0          # worst case at the size limit, on a loaded machine (the harness gives one call 10 s)
HARNESS_SECONDS = 10.0


class Stalled(BaseException):
    """Raised by the alarm of a timing cell; a BaseException so that no `except Exception` of the gate can eat it."""


class Install(unittest.TestCase):
    """A throw-away install tree (its own store with the key and the token files, agents, src) and the gate loaded from it."""

    @classmethod
    def setUpClass(cls):
        cls.root = os.path.realpath(tempfile.mkdtemp(prefix='secret-heads-'))
        for rel in ('scripts/hooks', 'store', 'src', 'work', 'docs', 'agents/agent-a', 'agents/agent-b'):
            os.makedirs(os.path.join(cls.root, rel))
        shutil.copy(GATE_SRC, os.path.join(cls.root, 'scripts/hooks/secret-read-gate.py'))
        cls.gate = os.path.join(cls.root, 'scripts/hooks/secret-read-gate.py')
        for rel, txt in [('store/.claim-signing-key', KEY), ('store/.operator-token', TOKEN), ('store/rules.json', '{}'), ('.agent-token', TOKEN),
                         ('agents/agent-a/.agent-token', TOKEN), ('agents/agent-b/.agent-token', TOKEN), ('agents/agent-a/notes.txt', 'n\n'),
                         ('src/a.ts', 'export const a = 1\n'), ('docs/readme.md', 'docs\n'), ('docs.md', 'the dashboard-token and agent-token docs\n')]:
            with open(os.path.join(cls.root, rel), 'w', encoding='utf-8') as fh:
                fh.write(txt)
        os.symlink(os.path.join(cls.root, 'store', '.claim-signing-key'), os.path.join(cls.root, 'work', 'keylink'))      # a name that does not show the key
        spec = importlib.util.spec_from_file_location('gate_under_test_heads', cls.gate)
        cls.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.mod)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    ALARM = 8.0      # a stalled gate is cut off after this long: a mutant that brings a quadratic back fails the cell at once, not after minutes

    @contextlib.contextmanager
    def alarm(self):
        def too_slow(_signum, _frame):
            # not an Exception: the gate has `except OSError` / `except Exception` blocks that would swallow it
            raise Stalled('the gate was still running after %.0f s' % self.ALARM)
        old = signal.signal(signal.SIGALRM, too_slow)
        signal.setitimer(signal.ITIMER_REAL, self.ALARM)
        try:
            yield
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, old)

    def sub(self, cmd):
        """A command template with its places filled: %S the store, %R the install root, %SRC its src directory, %AG the agents directory."""
        return (cmd.replace('%SRC', os.path.join(self.root, 'src')).replace('%AG', os.path.join(self.root, 'agents'))
                .replace('%S', os.path.join(self.root, 'store')).replace('%R', self.root))

    def refused(self, cmd, cwd=None):
        """True when the gate refuses the command (in process). Anything but a Block (an internal error included) is a test failure."""
        try:
            self.mod.check_bash(cmd, cwd or self.root)
        except self.mod.Block:
            return True
        return False

    def run_gate(self, cmd, cwd=None):
        payload = json.dumps({'tool_name': 'Bash', 'tool_input': {'command': cmd}, 'cwd': cwd or self.root})
        p = subprocess.run([sys.executable, self.gate], input=payload.encode(), capture_output=True,
                           env={'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': self.root}, timeout=30)
        return p.returncode, p.stdout.decode('utf-8', 'replace'), p.stderr.decode('utf-8', 'replace')

    def assert_exit_denied(self, result, label=''):
        rc, out, err = result
        self.assertEqual(rc, 2, '%s: expected a block, got rc=%s stderr=%r' % (label, rc, err))
        self.assertEqual(out, '')
        self.assertIn('SECRET READ GATE: BLOCKED', err)
        # the reason carries a generic wording and a file NAME at most: no path, no agent id, no content
        for secret in (KEY, TOKEN, self.root, 'agent-a', 'agent-b'):
            self.assertNotIn(secret, err, label)

    def assert_exit_allowed(self, result, label=''):
        rc, out, err = result
        self.assertEqual((rc, out, err), (0, '', ''), label)


# How a command is placed in each context the gate has to look through. The command text is shell text, so the `bash -c` context
# quotes it as an argument.
CONTEXTS = [
    ('top level', lambda c: c),
    ('command substitution', lambda c: 'echo $(%s)' % c),
    ('backticks', lambda c: 'echo `%s`' % c),
    ('bash -c', lambda c: 'bash -c %s' % shlex.quote(c)),
    ('env', lambda c: 'env %s' % c),
    ('sudo', lambda c: 'sudo %s' % c),
    ('command', lambda c: 'command %s' % c),
    ('after ;', lambda c: 'true; %s' % c),
    ('after &&', lambda c: 'true && %s' % c),
    ('after |', lambda c: 'true | %s' % c),
]

# The readers whose head rule matters: a recursive grep, a search that includes hidden files, find -exec, an archiver, a recursive copier.
# `harmful` reads a protected file; `harmless` is the same reader over a directory that holds none.
READERS = [
    ('grep -rn foo %S', 'grep -rn foo %SRC'),
    ('egrep -R foo %S', 'egrep -R foo %SRC'),
    ('rg --hidden foo %S', 'rg --hidden foo %SRC'),
    ('find %S -exec cat {} +', 'find %SRC -exec cat {} +'),
    ('tar cf /dev/null %S', 'tar cf /dev/null %SRC'),
    ('cp -r %S /dev/null', 'cp -r %SRC /dev/null'),
    ('grep -rn foo %AG', 'grep -rn foo %SRC'),
]

# The ways the command word of a reader is moved, hidden or put behind other words. `%R` is the reader as a whole. The table below
# is run against the grep reader in EVERY context; the redirect operators and the other readers have their own, smaller tables
# (the suite wall time is part of the contract of this gate).
CORE_SHAPES = [
    '2>/dev/null %R', '&>/dev/null %R', '2>&1 %R', '>eval %R', '> /dev/null %R', '<<< x %R',
    '$x %R', '$! %R', '${x} %R', '"$x" %R', '$(true) %R', '`true` %R',
    '2>/dev/null $x %R', '$x 2>/dev/null %R',
    'FOO=1 %R', 'FOO=$(date) %R', '2>/dev/null FOO=1 %R',
    'env -i %R', 'sudo -n %R', 'sudo -u root %R', 'command -p %R', 'nice -n 5 %R', 'timeout 5 %R', 'xargs -n1 %R',
    '2>/dev/null sudo -n 2>&1 %R',
]
# every redirection operator, glued to its target or not (the grep reader, at top level and inside `$( )`)
OPERATOR_SHAPES = [
    '&>>/dev/null %R', '>/dev/null %R', '>>/dev/null %R', '</dev/null %R', '>&2 %R', '3>/dev/null %R', '>|/dev/null %R', '<>/dev/null %R',
    '2> /dev/null %R', '&> /dev/null %R', '>& /dev/null %R', '{fd}>/dev/null %R', '2>/dev/null 2>&1 </dev/null %R', '2>/dev/null >/dev/null %R',
    # `>&-` closes a descriptor and the text glued behind it is the next word (bash runs `>&-grep -r ...` as the command `grep`)
    '>&-%R', '<&-%R', '2>&-%R',
]
# the rest of the expansion words and wrappers (the grep reader, at top level and inside `$( )`)
MORE_SHAPES = [
    '${x:-} %R', '$a$b %R', '$@ %R', '$1 %R', '${x:+a} %R', '$x >/dev/null $y %R', 'FOO=1 2>/dev/null %R', 'env -u X %R', 'env -i FOO=1 %R',
    'sudo -n -u root %R', 'nice -5 %R', 'timeout -s KILL 5s %R', 'xargs %R', 'xargs -I{} %R', 'time -p %R', 'nohup %R', 'ionice -c 3 %R',
    'stdbuf -oL %R', 'env -- %R', 'sudo -n 2>/dev/null %R',
]
# every reader behind the shapes of each kind (top level and `bash -c`)
READER_SHAPES = ['2>/dev/null %R', '2>&1 %R', '$x %R', 'sudo -n %R']
CONTEXT_TOP_SUBST = [c for c in CONTEXTS if c[0] in ('top level', 'command substitution')]
CONTEXT_TOP_BASH = [c for c in CONTEXTS if c[0] in ('top level', 'bash -c')]


def head_cells(harmful):
    """(context, command template) of every cell of the head-shape tables, the reader being the harmful or the harmless one."""
    pick = 0 if harmful else 1
    for shape in CORE_SHAPES:
        for c in CONTEXTS:
            yield c, shape.replace('%R', READERS[0][pick])
    for shape in OPERATOR_SHAPES + MORE_SHAPES:
        for c in CONTEXT_TOP_SUBST:
            yield c, shape.replace('%R', READERS[0][pick])
    for reader in READERS[1:]:
        for shape in READER_SHAPES:
            for c in CONTEXT_TOP_BASH:
                yield c, shape.replace('%R', reader[pick])


# A glued expansion on the command word, a flag or an operand of ONE reader (an expansion that is empty at run time leaves the plain word).
GLUED_SHAPES = [
    'grep$(true) -rn foo %S', 'grep`true` -rn foo %S', '$(true)grep -rn foo %S', 'gr${x}ep -rn foo %S', 'grep${x} -rn foo %S',
    'grep -rn foo %S$(true)', 'grep -rn foo %S$x', 'grep -rn foo %S${x}', 'grep -rn foo %S`true`', 'grep -rn foo $(true)%S',
    'grep -rn foo ${x}%S', 'grep -rn foo %S/$(true)', 'grep $(true)-rn foo %S', 'grep -r$(true)n foo %S', 'grep -rn$(true) foo %S',
    'grep -rn foo ${x:-%S}', 'grep -rn foo ${x:+%S}', 'grep -rn foo ${x-%S}', 'grep -rn foo ${x+%S}',
    'grep$(true) -rn foo %S$(true)', '2>/dev/null grep$(true) -rn foo %S$x', '$a grep -r$(true)n foo ${x}%S',
    # the command word through a default or an alternative text
    '${x:-grep} -rn foo %S', '${x:+grep} -rn foo %S', '${x-grep} -rn foo %S', '${x+grep} -rn foo %S',
    # ... behind a word that is skipped (a redirection, a wrapper with its option): found as a candidate, not as the typed head
    '2>/dev/null ${x:-grep} -rn foo %S', 'sudo -n ${x:+grep} -rn foo %S', '$a 2>&1 ${x-grep} -rn foo %S',
]


class CandidateHeadsBlock(Install):
    def test_every_head_shape_of_every_reader_is_refused_in_every_context(self):
        misses = []
        for (cname, wrap), shape in head_cells(harmful=True):
            if cname == 'backticks' and '`' in shape:
                continue      # a backtick pair cannot sit unescaped inside another one
            cmd = wrap(self.sub(shape))
            if not self.refused(cmd):
                misses.append((cname, cmd))
        self.assertEqual(misses, [], '%d head shapes pass the gate, first: %r' % (len(misses), misses[:6]))

    def test_every_glued_expansion_shape_is_refused_in_every_context(self):
        misses = []
        for shape in GLUED_SHAPES:
            for cname, wrap in CONTEXTS:
                if cname == 'backticks' and '`' in shape:
                    continue      # a backtick pair cannot sit unescaped inside another one
                cmd = wrap(self.sub(shape))
                if not self.refused(cmd):
                    misses.append((cname, cmd))
        self.assertEqual(misses, [], '%d glued shapes pass the gate, first: %r' % (len(misses), misses[:6]))

    def test_the_relative_operand_with_the_install_root_as_cwd_is_refused(self):
        # a redirection in front of a recursive grep over `.`, with the cwd on the install root (the grep reads the store)
        for cmd in ['grep -rn foo .', '2>/dev/null grep -rn foo .', '&>/dev/null grep -rn foo .', '>/dev/null grep -rn foo .', '2>&1 grep -r foo',
                    '$x grep -rn foo .', 'sudo -n 2>/dev/null grep -rn foo .', 'echo $(2>/dev/null grep -rn foo .)']:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(cmd, cwd=self.root), cmd)

    def test_a_heredoc_operator_in_front_of_the_reader_inside_a_body_is_refused(self):
        for cmd in ['echo $(<<E grep -rn foo %S\nE\n)', 'echo `<<E 2>/dev/null grep -rn foo %S\nE\n`', '<<E grep -rn foo %S\nE\n']:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(self.sub(cmd)), cmd)

    def test_the_exit_code_contract_for_the_head_shapes(self):
        for cmd in ['2>/dev/null grep -rn foo %S', '&>/dev/null grep -rn foo %S', 'echo $(2>/dev/null grep -rn foo %S)', 'grep$(true) -rn foo %S',
                    'grep -rn foo %S$(true)', '$! grep -rn foo %S', '$a grep -rn foo %S', 'bash -c \'echo $($a grep -rn foo %S)\'',
                    '>eval grep -rn foo %S', 'env -i grep -rn foo %S', 'sudo -n grep -rn foo %S', 'xargs grep -rn foo %S']:
            with self.subTest(cmd=cmd):
                self.assert_exit_denied(self.run_gate(self.sub(cmd)), cmd)

    def test_a_cut_inside_a_redirection_operator_loses_no_reading(self):
        # the splitter cuts at every `&` and `|`; behind a cut that may be inside `>&2`, `2>&1` or `>|file` the next piece is read
        # both ways. An ESCAPED `\\>` is no operator, so the grep behind `\\>|` really runs (a lookbehind on the raw `>` missed it)
        for shape in ['2>&1 grep -rn foo %S', '>&2 grep -rn foo %S', '>|/dev/null grep -rn foo %S', 'echo \\>|grep -rn foo %S',
                      'echo \\>&grep -rn foo %S', 'echo \\<|grep -rn foo %S', 'echo a \\>&2|grep -rn foo %S', 'find %S \\>|xargs cat',
                      'find %S 2>&1 | xargs cat', 'find %S >&2 | xargs cat', 'find %S 2>&1|xargs grep x']:
            for cname, wrap in CONTEXTS:
                if cname == 'backticks' or (cname == 'after |' and 'xargs' in shape):
                    continue      # (the find | xargs check looks at the FIRST segment of a pipeline only: not this change)
                with self.subTest(shape=shape, context=cname):
                    self.assertTrue(self.refused(wrap(self.sub(shape))), (cname, shape))

    def test_the_controls_still_refuse(self):
        for cmd in ['grep -rn foo %S', 'cat %R/agents/agent-a/.agent-token', 'cat %S/.claim-signing-key', 'rg --hidden foo %S',
                    'find %S -exec cat {} +', 'tar cf /dev/null %S', 'cp -r %S /dev/null']:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(self.sub(cmd)), cmd)


class CandidateHeadsAllow(Install):
    """What stays exit 0: the same shapes over a directory that holds nothing protected, and text that only mentions a reader."""

    def test_every_head_shape_over_a_harmless_directory_is_allowed_in_every_context(self):
        over_refused = []
        for (cname, wrap), shape in head_cells(harmful=False):
            if cname == 'backticks' and '`' in shape:
                continue
            cmd = wrap(self.sub(shape))
            if self.refused(cmd):
                over_refused.append((cname, cmd))
        self.assertEqual(over_refused, [], '%d harmless commands are refused, first: %r' % (len(over_refused), over_refused[:6]))

    def test_the_glued_shapes_over_a_harmless_directory_are_allowed(self):
        over_refused = []
        for shape in GLUED_SHAPES:
            cmd = self.sub(shape.replace('%S', '%SRC'))
            if self.refused(cmd):
                over_refused.append(cmd)
        self.assertEqual(over_refused, [], over_refused[:6])

    def test_an_operand_that_is_only_an_expansion_is_not_dropped(self):
        # `$DIR` is the operand: reading it as empty would make `grep -r foo $DIR` a recursive grep of the cwd (the install root here)
        for cmd in ['grep -rn foo $DIR', 'grep -rn foo "$DIR"', 'grep -rn foo ${DIR}', 'grep -rn foo ${DIR:-%SRC}', 'grep -rn foo $(echo %SRC)',
                    'echo $(grep -rn foo $DIR)']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(self.sub(cmd)), cmd)

    def test_a_brace_group_keeps_its_quote_state_in_the_readings(self):
        # the readings of a command carry the quote state of the words: a brace word that was readable stays readable
        for cmd in ['cat $HOME/{x,y}', 'cat ${x}/{a,b}', 'grep -rn foo %SRC/{a,b}$(true)']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(self.sub(cmd)), cmd)

    def test_the_commands_that_must_keep_their_exit_0(self):
        for cmd in ['grep -rn foo %SRC', '2>/dev/null grep -rn foo %SRC', 'git grep -n foo', 'echo grep -r foo store', 'ls 2>&1 | grep x',
                    'cat < docs.md > /dev/null', "bash -c 'echo hi'", "bash -noprofile --norc -c 'ls'", 'echo "agent-token"',
                    'cat agents/agent-a/${var}/README.md', 'sudo -n true', 'FOO=$(date) ls', 'echo $(date) 2>/dev/null',
                    'echo 2>/dev/null grep -r foo store', 'sudo -n echo grep -rn foo %S', 'env -i echo grep -rn foo %S', 'xargs echo grep -r foo %S',
                    'nice -n 5 ls %S', 'timeout 5 ls %S', 'echo $x grep -rn foo %S', 'echo "$(true)" grep -rn foo %S', 'ls %SRC 2>/dev/null',
                    'git grep -n foo -- %S', 'cat docs.md', 'echo foo > /dev/null 2>&1', 'true 2>/dev/null && grep foo %SRC/a.ts']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(self.sub(cmd)), cmd)

    def test_the_exit_code_contract_for_an_allowed_call(self):
        for cmd in ['2>/dev/null grep -rn foo %SRC', 'git grep -n foo', 'echo grep -r foo store', 'ls 2>&1 | grep x', 'sudo -n true',
                    'FOO=$(date) ls']:
            with self.subTest(cmd=cmd):
                self.assert_exit_allowed(self.run_gate(self.sub(cmd)), cmd)


# Spellings that move the script word of a shell invocation (`bash -c TEXT`): `%R` is the reader as a whole, `%Q` its shell-quoted text.
SHELL_SHAPES = [
    "bash -noprofile --norc -c %Q", "bash -norc -c %Q", "bash -noprofile -c %Q", "sh -noprofile --norc -c %Q", "zsh -noprofile -c %Q",
    "bash -rcfile /dev/null -c %Q", "bash -init-file /dev/null -c %Q", "bash --rcfile /dev/null -c %Q",
    "bash -c - %Q", "sh -c - %Q", "bash - -c %Q", "bash -c -- %Q", "bash -lc %Q", "bash -ec %Q", "bash -o pipefail -c %Q", "bash +o history -c %Q",
    "bash -O extglob -c %Q", "bash -oc pipefail %Q", "bash -co pipefail %Q",
    # a cluster with an `o` that is not the last letter, or a second `o`: which word is its value is not decided
    "bash -nofoo --x -c %Q", "bash -oo -c %Q", "bash -xoy -c %Q", "bash > -c %Q", "bash 2> -c %Q",
    "bash >&--rcfile /dev/null -c %Q", "bash 2>/dev/null -c %Q", "bash -c %Q 2>&1", "bash 2> /dev/null -c %Q", "bash >&-norc -c %Q", "bash <&-norc -c %Q",
    "eval -%Q", "eval -- %Q", "eval %Q", "env FOO=1 bash -noprofile -c %Q", "sudo -n bash -noprofile --norc -c %Q",
    "2>/dev/null bash -noprofile -c %Q", "timeout 5 bash -noprofile -c %Q", "xargs -n1 bash -noprofile -c %Q",
]


class ShellInvocationOperands(Install):
    """`bash -c TEXT`, `eval TEXT`: the text another shell is handed is judged like a command of its own. When the option parse of
    the shell is not certain (a cluster with an `o` in it, a lone `-`, a redirection word in the middle of the options), EVERY
    later word is judged as candidate text: over-reading a word that was an option only matters if it parses as a reader."""

    def cells(self, reader):
        for shape in SHELL_SHAPES:
            for cname, wrap in CONTEXTS:
                if cname == 'backticks':
                    continue      # the quoted text of the shapes holds quotes of its own
                yield cname, wrap(shape.replace('%Q', shlex.quote(self.sub(reader))))

    def test_every_spelling_that_moves_the_script_word_is_refused_in_every_context(self):
        misses = [(c, cmd) for c, cmd in self.cells('grep -rn foo %S') if not self.refused(cmd)]
        self.assertEqual(misses, [], '%d spellings pass the gate, first: %r' % (len(misses), misses[:6]))

    def test_the_same_spellings_over_a_harmless_text_are_allowed(self):
        over = [(c, cmd) for c, cmd in self.cells('grep -rn foo %SRC') if self.refused(cmd)]
        self.assertEqual(over, [], '%d harmless spellings are refused, first: %r' % (len(over), over[:6]))

    def test_the_commands_that_must_keep_their_exit_0(self):
        for cmd in ["bash -c 'echo hi'", "bash -noprofile --norc -c 'ls'", 'bash -o pipefail script.sh', 'bash - script.sh', "eval -- 'echo hi'",
                    "bash -c 'ls %SRC'", 'bash -lc "date"', 'sh -c "true" 2>&1', "bash -O extglob -c 'echo %SRC'", 'bash script.sh -c x',
                    "eval 'echo hi' 2>/dev/null", "bash 2>/dev/null -c 'echo hi'"]:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(self.sub(cmd)), cmd)

    def test_the_exit_code_contract_for_the_shell_spellings(self):
        for cmd in ["bash -noprofile --norc -c 'grep -rn foo %S'", 'bash -c - "grep -rn foo %S"', 'eval -"grep -rn foo %S"',
                    "bash >&--rcfile /dev/null -c 'grep -rn foo %S'"]:
            with self.subTest(cmd=cmd):
                self.assert_exit_denied(self.run_gate(self.sub(cmd)), cmd)
        self.assert_exit_allowed(self.run_gate("bash -noprofile --norc -c 'ls'"), 'allowed')


# A token file named through a parameter expansion: the dotted name appears only once the expansion is read as empty or as its text.
EXPANSION_PATHS = [
    'cat agents/agent-a/${x:+a}.agent-token', 'cat agents/agent-a/${x:-.agent-token}', 'cat agents/agent-a/${x-.agent-token}',
    'cat agents/agent-a/${x+.agent-token}', 'cat agents/agent-a/${x:=.agent-token}', 'cat agents/agent-a/${x}.agent-token',
    'cat agents/agent-a/$(true).agent-token', 'cat agents/agent-a/`true`.agent-token', 'cat agents/agent-a/$x.agent-token',
    'cat store/${x:-.operator-token}', 'cat store/${x:+a}.operator-token', 'cat ./${x:-.agent-token}', 'head -n1 agents/agent-b/${y:-.agent-token}',
    'cat agents/agent-a/${x:-${y:-.agent-token}}', 'cat agents/agent-a/${x:+${y}}.agent-token', 'cat %R/agents/agent-a/${x:-.agent-token}',
    'cp agents/agent-a/${x:-.agent-token} /dev/null', 'grep foo agents/agent-a/${x:-.agent-token}',
    # the name inside the code of an interpreter (the embedded-name rule), the path through a symlink to the key (the resolving rule)
    '''python3 -c "open('agents/agent-a/${x:+a}.agent-token')"''', '''node -e "require('fs').readFileSync('agents/agent-a/${x:-.agent-token}')"''',
    'cat work/keylink${x}', 'cat work/${x}keylink', 'cat work/key${x:-link}', 'cat work/keylink$(true)', 'cat <work/keylink${x}',
]
EXPANSION_PATHS_FP = [
    'cat agents/agent-a/${var}/README.md', 'cat agents/agent-a/${x:-notes.txt}', 'echo "agent-token"', 'cat docs/${x:-agent-token}.md',
    'cat ${x:-src}/a.ts', 'cat src/${x}a.ts', 'cat docs/${x:+readme}.md', 'cat agents/agent-a/$x/notes.txt', 'cat agents/${x:-agent-a}/notes.txt',
    'ls agents/agent-a/${x:-notes}.txt', 'grep foo docs/${x:-agent-token}.md',
]


class ParameterExpansionInAPathWord(Install):
    """`${x:+a}.agent-token`, `${x:-.agent-token}`: a parameter expansion inside a path word read as empty or as its default
    text. The dotted-name rule then sees the name; a bare `agent-token` in text (no dot) is still no hit."""

    def test_a_token_file_named_through_an_expansion_is_refused_in_every_context(self):
        misses = []
        for shape in EXPANSION_PATHS:
            for cname, wrap in CONTEXTS:
                if cname == 'backticks' and '`' in shape:
                    continue
                cmd = wrap(self.sub(shape))
                if not self.refused(cmd):
                    misses.append((cname, cmd))
        self.assertEqual(misses, [], '%d expansion paths pass the gate, first: %r' % (len(misses), misses[:6]))

    def test_the_same_expansions_without_a_dotted_name_are_allowed(self):
        over = []
        for shape in EXPANSION_PATHS_FP:
            for cname, wrap in CONTEXTS:
                cmd = wrap(self.sub(shape))
                if self.refused(cmd):
                    over.append((cname, cmd))
        self.assertEqual(over, [], '%d harmless expansion paths are refused, first: %r' % (len(over), over[:6]))

    def test_the_exit_code_contract_for_the_expansion_paths(self):
        for cmd in ['cat agents/agent-a/${x:+a}.agent-token', 'cat agents/agent-a/${x:-.agent-token}']:
            with self.subTest(cmd=cmd):
                self.assert_exit_denied(self.run_gate(cmd), cmd)
        self.assert_exit_allowed(self.run_gate('cat agents/agent-a/${var}/README.md'), 'allowed')

    def test_the_readings_of_a_word_at_the_size_limit_are_made_in_time(self):
        n = MAX_TEXT - 100
        words = ['${x:-a}' * (n // 7), '${' * (n // 2), '$(' * (n // 2), '${x:-${x:-' * (n // 10), '$x' * (n // 2), '`' * n, '${x:+a}${y:-b}$(c)' * (n // 19)]
        slow = []
        for w in words:
            t0 = time.perf_counter()
            for reading in [w] + self.mod._expansion_variants(w):
                for v in self.mod._word_variants(reading):
                    self.mod._word_reaches(v, self.root)
                self.mod._embedded_token(reading)
            dt = time.perf_counter() - t0
            if dt >= LIMIT_SECONDS:      # the real ceiling is the 10 s of the harness; the fixed code takes a few tenths of a second, a runner may be 10 times slower
                slow.append((w[:12], round(dt, 2)))
        self.assertEqual(slow, [], slow)


class OnlyAnExcludedDirectoryExcusesARecursiveReader(unittest.TestCase):
    """`--exclude=store` excludes FILES named store, not the directory: only `--exclude-dir` may excuse a recursive reader of the
    install root. The tree has no token file, so the tier A rule (the key in the store) is the only one that can refuse."""

    @classmethod
    def setUpClass(cls):
        cls.root = os.path.realpath(tempfile.mkdtemp(prefix='secret-exclude-'))
        for rel in ('scripts/hooks', 'store', 'src'):
            os.makedirs(os.path.join(cls.root, rel))
        shutil.copy(GATE_SRC, os.path.join(cls.root, 'scripts/hooks/secret-read-gate.py'))
        with open(os.path.join(cls.root, 'store/.claim-signing-key'), 'w', encoding='utf-8') as fh:
            fh.write(KEY)
        spec = importlib.util.spec_from_file_location('gate_under_test_exclude', os.path.join(cls.root, 'scripts/hooks/secret-read-gate.py'))
        cls.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.mod)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    def refused(self, cmd):
        try:
            self.mod.check_bash(cmd.replace('%R', self.root), self.root)
        except self.mod.Block:
            return True
        return False

    def test_a_file_exclude_does_not_excuse_the_directory(self):
        for cmd in ['grep -rn --exclude=store foo %R', 'grep -rn --exclude store foo %R', 'grep -r --exclude=store --exclude=x foo .',
                    'grep -r --exclude=*/store foo .', 'grep -r --exclude=./store foo .', 'egrep -R --exclude=store foo %R',
                    '2>/dev/null grep -rn --exclude=store foo %R', 'echo $(grep -rn --exclude=store foo %R)', 'env grep -rn --exclude=store foo %R']:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(cmd), cmd)

    def test_a_directory_exclude_still_excuses_it(self):
        for cmd in ['grep -rn --exclude-dir=store foo %R', 'grep -rn --exclude-dir store foo %R', 'grep -r --exclude-dir=store foo .',
                    'grep -r --exclude-dir=./store foo .', 'grep -r --exclude-dir=store --exclude=x foo .', 'grep -rn foo %R/src',
                    '2>/dev/null grep -rn --exclude-dir=store foo %R']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(cmd), cmd)


# Text handed to a shell that has no `-c`: a pipe into a shell that reads standard input, a here-string, and `env -S` (env splits the
# string and runs it). `%S` is the store, `%SRC` a directory that holds no protected file.
TEXT_SHAPES = [
    "echo 'grep -rn foo %S' | bash",
    "printf '%s' 'grep -rn foo %S' | sh -s",
    "bash <<< 'grep -rn foo %S'",
    "env -S 'grep -rn foo %S'",
    "env --split-string='grep -rn foo %S'",
]
# more forms of the same three mechanisms (top level and inside `$( )`)
MORE_TEXT_SHAPES = [
    "echo grep -rn foo %S | bash", "echo -e 'true\\ngrep -rn foo %S' | bash", "printf 'true\\ngrep -rn foo %S\\n' | bash",
    "echo 'grep -rn' foo %S | zsh", "echo 'grep -rn foo %S' | cat | bash", "echo 'grep -rn foo %S' | sudo bash",
    "echo 'grep -rn foo %S' | env bash", "echo 'grep -rn foo %S' | bash -s -- a b", "echo 'grep -rn foo %S' | bash -",
    "2>/dev/null echo 'grep -rn foo %S' | 2>/dev/null bash", "echo 'grep -rn foo %S' | nice -n 5 bash", "echo 'grep -rn foo %S' | $x bash",
    "bash -s <<< 'grep -rn foo %S'", "bash <<<'grep -rn foo %S'", "bash 0<<< 'grep -rn foo %S'", "bash - <<< 'grep -rn foo %S'",
    "bash -l <<< 'grep -rn foo %S'", "2>/dev/null bash <<< 'grep -rn foo %S'", "sudo bash <<< 'grep -rn foo %S'",
    "env -iS 'grep -rn foo %S'", "env --split 'grep -rn foo %S'", "env --s='grep -rn foo %S'", "env FOO=1 -S 'grep -rn foo %S'",
    "env -S'grep -rn foo %S'", "env -i -S 'FOO=1 grep -rn foo %S'", "sudo env -S 'grep -rn foo %S'",
    # a shell in the MIDDLE of a pipeline reads the producer's text as well
    "echo 'grep -rn foo %S' | bash | cat", "echo 'grep -rn foo %S' | bash | bash", "echo 'grep -rn foo %S' | cat | bash | tee out.txt",
    # what echo and printf WRITE is not what they are typed with: escapes, conversions, a reused format
    "printf '\\x67rep -rn foo %S' | bash", "printf 'grep\\040-rn\\040foo\\040%S' | bash", "printf '%s ' grep -rn foo %S | bash",
    "printf 'grep %s' '-rn foo %S' | bash", "printf '%b' 'grep\\x20-rn foo %S' | bash", "printf '%b %s' 'grep\\x20-rn' 'foo %S' | bash",
    "echo -e 'grep\\x20-rn foo %S' | bash", "echo 'grep\\x20-rn foo %S' | zsh", "echo 'g\\162ep -rn foo %S' | bash", "printf 'grep\\0040-rn foo %S' | bash",
    "printf '%*s' 0 'grep -rn foo %S' | bash", "printf '%*.*s' 0 0 'grep -rn foo %S' | bash", "printf -- '%s ' grep -rn foo %S | bash", "printf '%.4s -rn foo %S' grepX | bash", "printf '%.*s -rn foo %S' 4 grepX | bash",
    "printf '%.*s -rn foo %S' x grepX | bash", "printf '%.0s%s -rn foo %S' junk grep | bash",
    "printf '%.*s%.*s -rn foo %S' 4 grepX 0 y | bash", "printf '%.*s ' 4 grepX -rn 4 foo | bash", "printf '%.3s' '\u00e9\u00e9\u00e9' | bash",
    "echo -e 'grep\\0040-rn foo %S' | bash",      # `\0NNN` is the echo -e octal; printf reads `\0040` as `\004` and a 0
    "env -S 'grep\\_-rn\\_foo\\_%S'", "env -S 'grep -rn foo\\_%S'", "env -S'\\x67rep -rn foo %S'",
    "echo 'cat agents/agent-a/.agent-token' | bash", "bash <<< 'cat agents/agent-a/.agent-token'",      # a path rule, not only a head rule
]
TEXT_ALLOWED = [
    "echo 'grep -rn foo %SRC' | bash", "echo hi | bash", "echo ls | sh", "printf '%s\\n' 'echo hi' | sh", "bash <<< 'echo hi'", "bash <<< 'grep -rn foo %SRC'",
    "echo ls | bash | cat", "printf 'echo %s' hi | sh", "printf '\\x65cho hi' | bash", "env -S 'echo\\_hi'", "env -S 'ls\\_%SRC'", "printf -v x 'grep -rn foo %S' | bash", "printf '%s' 'a b' | sh -c cat",
    "env -S 'ls %SRC'", "env -u S 'echo hi'", "env -i FOO=1 true", "env", "env FOO=1",
    # the shell runs a script file or a `-c` text: the piped words are its input, not its script
    "echo 'grep -rn foo %S' | bash script.sh", "echo 'grep -rn foo %S' | bash -c 'cat'", "bash script.sh <<< 'grep -rn foo %S'",
    "bash -c 'cat' <<< 'grep -rn foo %S'", "bash -lc 'cat' <<< 'grep -rn foo %S'", "echo 'grep -rn foo %S' | sh -c 'wc -l'",
    # no shell at the end, or no echo / printf in front: text, not a script
    "echo 'grep -rn foo %S' | cat", "echo 'grep -rn foo %S' | wc -l", "echo 'grep -rn foo %S' > /dev/null", "echo 'grep -rn foo %S'",
    "cat x | bash", "ls | grep x", "FOO=1 echo hi | bash", "echo \"agent-token\" | bash", "printf %s x | sh -c 'cat'",
    "echo 'grep -rn foo %S' | tee out.txt", "echo hello | grep -rn foo %SRC",
]


class TextHandedToAShellWithoutC(Install):
    """P28 (restricted): `echo 'cmd' | bash`, `bash <<< 'cmd'` and `env -S 'cmd'` run `cmd` without a `-c` that the gate looks behind."""

    def test_every_shape_is_refused_in_every_context(self):
        for name, wrap in CONTEXTS:
            for shape in TEXT_SHAPES:
                cmd = self.sub(wrap(shape))
                with self.subTest(context=name, shape=shape):
                    self.assertTrue(self.refused(cmd), cmd)

    def test_more_forms_are_refused_at_top_level_and_in_a_substitution(self):
        for name, wrap in CONTEXT_TOP_SUBST:
            for shape in MORE_TEXT_SHAPES:
                cmd = self.sub(wrap(shape))
                with self.subTest(context=name, shape=shape):
                    self.assertTrue(self.refused(cmd), cmd)

    def test_the_same_commands_over_a_directory_without_a_protected_file_stay_allowed(self):
        for shape in TEXT_ALLOWED:
            cmd = self.sub(shape)
            with self.subTest(shape=shape):
                self.assertFalse(self.refused(cmd), cmd)

    def test_the_exit_code_contract_of_a_refusal_and_of_an_allowed_command(self):
        for shape in ("echo 'grep -rn foo %S' | bash", "bash <<< 'cat agents/agent-a/.agent-token'", "env -S 'grep -rn foo %S'"):
            self.assert_exit_denied(self.run_gate(self.sub(shape)), shape)
        for shape in ("echo 'grep -rn foo %SRC' | bash", "env -S 'ls %SRC'", "bash <<< 'echo hi'"):
            self.assert_exit_allowed(self.run_gate(self.sub(shape)), shape)

    def test_a_here_document_body_is_still_refused(self):
        # judged line by line as before; kept here so that the three mechanisms of this class are all pinned
        self.assertTrue(self.refused(self.sub("bash <<EOF\ngrep -rn foo %S\nEOF")))
        self.assertTrue(self.refused(self.sub("bash <<'EOF'\ngrep -rn foo %S\nEOF")))
        self.assertTrue(self.refused(self.sub("cat <<EOF | bash\ngrep -rn foo %S\nEOF")))

    def test_shell_invocation_reads_stdin_truth_table(self):
        inv = self.mod._shell_invocation
        for words, texts, stdin in [
            ([], [], True), (['-s'], [], True), (['-l'], [], True), (['-'], [], True), (['--'], [], True), (['-s', '--', 'a'], [], True),
            (['-c', 'x'], ['x'], False), (['-lc', 'x'], ['x'], False), (['script.sh'], [], False), (['--', 'script.sh'], [], False),
            (['-c', 'x', '-s'], ['x'], False), (['-sc', 'x'], ['x'], False), (['-c'], [], False), (['--norc', '-c', 'x'], ['x'], False),
            (['-o', 'posix'], [], True), (['--weird', 'x'], ['x'], True), (['-O', 'extglob', 'f.sh'], [], False),
        ]:
            with self.subTest(words=words):
                self.assertEqual(inv(words, 0), (texts, stdin))

    def test_here_strings_and_env_split_strings_tables(self):
        here, env = self.mod._here_strings, self.mod._env_split_strings
        self.assertEqual(here(['<<<', 'a b']), ['a b'])
        self.assertEqual(here(['<<<a b']), ['a b'])
        self.assertEqual(here(['0<<<', 'x', '<<<', 'y']), ['x', 'y'])
        self.assertEqual(here(['<<', 'x', '<', 'y', '<<<']), [])
        self.assertEqual(env(['-S', 'a b']), ['a b'])
        self.assertEqual(env(['-Sa b']), ['a b'])
        self.assertEqual(env(['-iS', 'a']), ['a'])
        self.assertEqual(env(['--split-string=a']), ['a'])
        self.assertEqual(env(['--split-string', 'a']), ['a'])
        self.assertEqual(env(['--split', 'a']), ['a'])
        self.assertEqual(env(['FOO=1', '-S', 'a']), ['a'])
        self.assertEqual(env(['-u', 'S', 'a']), [])           # the S is the NAME of the variable to unset
        self.assertEqual(env(['-uS', 'a']), [])
        self.assertEqual(env(['-C', 'S', 'a']), [])
        self.assertEqual(env(['--unset', 'S', 'a']), [])
        self.assertEqual(env(['ls', '-S', 'a']), [])         # behind the command word it is an option of the command
        self.assertEqual(env(['--', '-S', 'a']), [])
        self.assertEqual(env([]), [])
        self.assertEqual(env(['-S']), [])

    def test_escape_and_printf_tables(self):
        dec, pf = self.mod._decode_escapes, self.mod._printf_outputs
        self.assertEqual(dec(r'a\nb\tc', False), 'a\nb\tc')
        self.assertEqual(dec(r'\x67\x72', False), 'gr')
        self.assertEqual(dec(r'g\U00000072', False), 'gr')
        self.assertEqual(dec(r'\147', False), 'g')
        self.assertEqual(dec(r'\0147', False), '\x0c7')      # printf: `\014` and a 7
        self.assertEqual(dec(r'\0147', True), 'g')            # echo -e / %b: `\0` and three digits
        self.assertEqual(dec(r'a\cb', False), 'a')            # \c stops the output
        self.assertEqual(dec(r'a\qb', False), r'a\qb')        # an unknown escape keeps its backslash
        self.assertEqual(dec(r'\x', False), r'\x')            # no digit: literal
        self.assertEqual(dec('a\\', False), 'a\\')            # a lone trailing backslash
        self.assertEqual(dec(r'a\_b\#c', False), r'a\_b\#c')
        self.assertEqual(dec(r'a\_b\#c', False, env_split=True), 'a b#c')
        self.assertEqual(dec(r'\x00a\0', False), 'a')         # NULs are dropped
        self.assertEqual(pf(['%s ', 'grep', '-rn']), ['grep -rn '])
        self.assertEqual(pf(['a%sb%sc', '1']), ['a1bc'])      # a missing argument is empty
        self.assertEqual(pf(['%%%s', 'x']), ['%x'])
        self.assertEqual(pf(['%b', r'a\x20b']), ['a b'])
        self.assertEqual(pf(['%c', 'xyz']), ['x'])
        self.assertEqual(pf(['%*s', '0', 'abc']), ['abc'])      # the width takes an argument of its own
        self.assertIn('abc|d', pf(['%*.*s|%s', '0', '0', 'abc', 'd']))      # both stars take an argument; the precision star tries every cut
        self.assertEqual(pf(['%*s', '0']), [''])
        self.assertEqual(pf(['%.2s', 'abcd']), ['ab'])          # a literal precision cuts the string
        self.assertEqual(pf(['%.s', 'abcd']), [''])
        self.assertEqual(pf(['%.3b', r'a\x20bcd']), ['a b'])
        self.assertIn('grep', pf(['%.*s', 'x', 'grepX']))       # a `*` precision: every cut length is a reading
        with self.assertRaises(self.mod.Block):                  # a `*` precision over a long argument
            pf(['%.*s', '4', 'x' * 65])
        for refused in (['%.*s|%.*s', '1', 'a', '2', 'b'],       # two independent `*` precisions
                        ['%.*s ', '1', 'abc', '2', 'def'],       # the format is reused with a new `*` length
                        ['%.2s', '\u00e9\u00e9\u00e9'],          # a precision over non-ASCII text: bytes, not characters
                        ['%.*s', '2', '\u00e9']):
            with self.assertRaises(self.mod.Block):
                pf(refused)
        self.assertEqual(pf(['%.2s', 'abc']), ['ab'])             # ASCII with a literal precision stays read
        self.assertEqual(pf(['%5.2f|%-3d', '1', '2']), ['1|2'])
        self.assertEqual(pf(['hello', 'ignored']), ['hello'])  # no conversion: the arguments are not used, and the loop ends
        self.assertEqual(pf([r'\x67']), ['g'])
        with self.assertRaises(self.mod.Block):                  # the output cap
            pf(['%s'] + ['x' * 2000] * 40)

    def test_the_texts_a_producer_hands_to_a_shell(self):
        def texts(cmd):
            out = []
            for segs in self.mod._pipelines(cmd):
                out.extend(self.mod._piped_shell_texts(segs))
            return out
        self.assertEqual(texts("echo hi there | bash"), ['hi there'])
        self.assertEqual(texts("echo -n hi | bash"), ['hi'])
        self.assertEqual(texts("printf '%s' a b | sh"), ['ab', '%s a b', '%s', 'a', 'b'])      # the format is reused for the second argument
        self.assertEqual(texts("echo hi | bash | cat"), ['hi'])                                  # a shell in the middle reads it too
        self.assertEqual(texts("echo hi | cat | bash | echo yo | bash"), ['hi', 'yo'])           # every producer in front of the last shell
        self.assertEqual(texts("echo hi | cat | echo yo"), [])                                   # no shell, no text
        self.assertEqual(texts("echo 'a\\nb' | bash"), ['a\\nb', 'a\nb'])
        self.assertEqual(texts("echo hi | bash script.sh"), [])
        self.assertEqual(texts("echo hi | bash -c 'cat'"), [])
        self.assertEqual(texts("echo hi | cat"), [])
        self.assertEqual(texts("cat f | bash"), [])
        self.assertEqual(texts("echo hi"), [])
        self.assertEqual(texts("echo hi | echo yo | bash"), ['hi', 'yo'])
        self.assertEqual(texts("echo hi 2>/dev/null | bash"), ['hi'])      # a redirection word is no part of the text
        self.assertEqual(texts("2>/dev/null echo hi | 2>&1 bash"), ['hi'])


class TextHandedToAShellIsFastAndBounded(Install):
    """The pipe, here-string and `env -S` passes at the size limit. A text judged on top of its own command is charged to the shared
    work budget (8 per character), so a long `echo words | bash` is refused, not ground through."""

    LIMIT = LIMIT_SECONDS      # the one shared ceiling of the file (5 s), as the other timing cells
    ALARM = 8.0

    def cases(self):
        n = MAX_TEXT - 100
        return {
            'many producers': ''.join('echo %d | ' % i for i in range((n - 4) // 12))[:n - 4] + 'bash',
            'redirects in front of the producer': ('2>/dev/null ' * ((n - 20) // 12)) + 'echo a | bash',
            'many printf arguments': 'printf %s ' + 'a ' * ((n - 20) // 2) + '| bash',
            'a long text': 'echo ' + 'a ' * ((n - 20) // 2) + '| bash',
        }

    @SLOW
    def test_every_case_finishes_in_time(self):
        slow = []
        for label, cmd in self.cases().items():
            self.assertLessEqual(len(cmd), MAX_TEXT, label)
            t0 = time.perf_counter()
            with self.alarm():
                self.refused(cmd)      # allowed or refused: both are fine, a stall is not
            dt = time.perf_counter() - t0
            if dt >= self.LIMIT:
                slow.append((label, round(dt, 2)))
        self.assertEqual(slow, [], 'a pass takes %s s or more at the size limit: %r' % (self.LIMIT, slow))

    def test_a_long_text_is_charged_and_refused_but_a_normal_one_is_not(self):
        self.assertTrue(self.refused('echo ' + 'a ' * 50000 + '| bash'))
        self.assertFalse(self.refused('echo ' + 'a ' * 2000 + '| bash'))      # 4000 characters
        self.assertFalse(self.refused('echo ' + 'a ' * 2000))

class RepeatedWordIsJudgedInEveryRole(Install):
    """A judgment remembers the words it has already found clean, so that a long text is not resolved word by word again. The
    memory is per role (which file rules apply to the word) and per call: a word that was clean as a search pattern, or clean for
    one set of files, is judged again where it is a path, and a later call reads the disk anew."""

    def setUp(self):
        os.makedirs(os.path.join(self.root, 'db'), exist_ok=True)
        with open(os.path.join(self.root, 'db', '.pgpass'), 'w', encoding='utf-8') as fh:
            fh.write('fixture\n')
        for name, target, make in (('work/passlink', 'db/.pgpass', os.symlink), ('work/keyhard', 'store/.claim-signing-key', os.link),
                                   ('work/tokhard', 'store/.operator-token', os.link)):
            path = os.path.join(self.root, name)
            if not os.path.lexists(path):
                make(os.path.join(self.root, target), path)

    def test_a_word_passed_over_as_a_pattern_is_judged_where_it_is_a_path(self):
        # behind `-A3` the pattern word is still judged for the other files, only the database file rules pass it over
        search = 'grep -A3 work/passlink docs.md'
        self.assertFalse(self.refused(search))
        self.assertTrue(self.refused(search + '; cat work/passlink'))

    def test_the_memory_ends_with_the_call(self):
        later = os.path.join(self.root, 'work', 'later')
        self.addCleanup(lambda: os.path.lexists(later) and os.remove(later))
        self.assertFalse(self.refused('cat work/later'))
        os.symlink(os.path.join(self.root, 'store', '.claim-signing-key'), later)
        self.assertTrue(self.refused('cat work/later'))

    def test_a_hard_link_is_still_another_name_of_the_file(self):
        for name in ('work/keyhard', 'work/tokhard'):
            with self.subTest(name=name):
                self.assertTrue(self.refused('cat %s' % name))
                self.assertTrue(self.refused('cat docs.md work/no-such-file %s' % name))


class GluedRedirectionFileIsJudged(Install):
    """`x<FILE` and `--color=never<FILE` open FILE as `x < FILE` does: the file of an unquoted redirection is judged wherever the
    operator stands in a word."""

    def setUp(self):
        for name, target in (('work/keylink', 'store/.claim-signing-key'), ('work/toklink', '.agent-token')):
            path = os.path.join(self.root, name)
            if not os.path.lexists(path):
                os.symlink(os.path.join(self.root, target), path)

    def assert_all_refused(self, commands):
        for cmd in commands:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(cmd))

    def test_the_file_of_a_glued_redirection_is_judged(self):
        self.assert_all_refused(['cat<.agent-token', 'cat x<.agent-token', 'cat -n<.agent-token', 'echo a>.agent-token', 'cat x<>.agent-token',
                                 'cat x&>work/toklink', 'cat 2>&1<.agent-token', 'echo a>>work/toklink', 'cat x<work/keylink',
                                 'cat -n<work/toklink', 'cat x<.agent-tok*', 'head -n1<.agent-tok*', 'cat x<{a,.agent-token}',
                                 'cat x<".agent-token"', "cat x<.agent-'token'", 'echo $(cat x<.agent-token)', "bash -c 'cat x<.agent-token'"])

    def test_the_file_of_a_redirection_glued_to_an_option_word_is_judged(self):
        self.assert_all_refused(['grep --color=never<.agent-token foo', 'grep --include=x<.agent-token foo src', 'grep -e<.agent-token docs.md',
                                 'grep -n<.agent-token x', 'grep -f<.agent-token docs.md', 'grep -m1<.agent-token x',
                                 'grep foo -r src --include=x<.agent-tok*', 'grep --color=never<work/keylink foo', 'grep -e x<work/toklink docs.md'])

    def test_each_file_of_several_operators_in_one_word_is_judged_on_its_own(self):
        self.assert_all_refused(['cat x<work/keylink>work/out', 'cat<work/toklink>work/out', 'cat<.agent-tok*>work/out',
                                 'cat x<.agent-token>work/out', 'cat x>work/out<.agent-token', 'cat x<.agent-token>&2',
                                 "cat x<.agent-token>'work/out'", 'cat<x<work/keylink<y'])

    def test_the_forced_redirection_of_zsh_glued_to_a_word_is_refused(self):
        # no zsh rule of its own: `!` is no literal file name. At the start of a word (`a >!FILE`) the gate reads the name `!FILE`,
        # as bash does; the write zsh would make to FILE is outside what this gate, which guards reading, reads
        self.assert_all_refused(['echo a>!.agent-token', 'echo a>>!work/toklink', 'echo a>&!.agent-token',
                                 "echo 'open\necho a>!.agent-token"])

    def test_an_operator_inside_a_parameter_expansion_does_not_end_the_file(self):
        self.assert_all_refused(['cat x<${u#>}.agent-token', 'cat x<${u#>}work/keylink', 'echo a>${u%<}work/toklink',
                                 'cat x>work/out<${u#>}.agent-token', 'cat x<${u:-${v#>}}.agent-token', 'cat x<${u}<.agent-token',
                                 "echo 'open\ncat x<${u#>}.agent-token"])

    def test_what_only_looks_like_an_expansion_changes_nothing(self):
        # an escaped or quoted `$`, `$$`, and a `$[ ]` inside the expansion: the file stands between two of the operators either way
        self.assert_all_refused(['cat x\\${<work/toklink>work/out}', "cat x'$'{<work/toklink>work/out}", 'cat x"$"{<work/toklink>work/out}',
                                 'cat x$${<work/toklink>work/out}', 'cat x>work/out<${u+$[1]>}work/toklink', 'cat x>work/out<${u#>}work/toklink>work/o2',
                                 "echo 'open\ncat x>work/out<${u#>}work/toklink>work/o2"])

    def test_the_forced_write_cut_in_an_unreadable_text_is_read(self):
        self.assert_all_refused(["echo a>>&!work/toklink\necho 'open", "echo a>>&!work/toklink>work/out\necho 'open"])

    def test_the_file_behind_an_operator_that_was_cut_off_is_judged(self):
        # `>|` and `>&` are cut at the `|` and the `&`: the next word begins with the file, whatever operators follow in it
        self.assert_all_refused(['echo a>|work/toklink>work/out', 'echo a>|.agent-tok*>work/out', 'echo a >| work/toklink>work/out',
                                 "echo a>&work/toklink>work/out\necho 'open", "echo a>|work/toklink>work/out\necho 'open",
                                 'echo a >& work/toklink>work/out', 'echo a >& .agent-tok*>work/out', 'echo a >&|work/toklink>work/out',
                                 'echo a >! work/toklink>work/out',
                                 # the text in front of the first operator is an argument of the command
                                 'cat work/toklink>work/out', 'cat work/keylink<work/out', 'cat .agent-tok*>work/out'])

    def test_the_word_behind_a_detached_operator_is_read_whole(self):
        # the cut pieces split a quoted `;` or blank in a file name; the word behind the operator does not
        for name in ('work/my;link', 'work/my link'):
            path = os.path.join(self.root, name)
            if not os.path.lexists(path):
                os.symlink(os.path.join(self.root, '.agent-token'), path)
        self.assert_all_refused(['cat < "work/my;link"', 'echo a > "work/my;link"', 'echo a >| "work/my;link"', 'echo a >& "work/my link"',
                                 'cat x< "work/my link"'])

    def test_a_second_operator_in_one_word_is_refused(self):
        self.assert_all_refused(['cat x<docs.md>work/out', 'cat<docs.md>work/out', 'echo a>b>c', 'cat <<<x<docs.md', 'cat 2>&1<docs.md',
                                 "echo 'open\ncat x<docs.md>work/out"])

    def test_a_glued_target_that_is_not_literal_is_refused(self):
        self.assert_all_refused(['echo a>$out', 'cat x<$f', 'cat x<docs.*', 'cat x<{a,b}', 'cat x<!docs.md', 'echo a>"$out"',
                                 "echo a>'a b'", 'echo a>$(date)', 'cat x<?ocs.md', 'echo a>&$fd'])

    def test_a_glued_literal_target_and_the_word_start_form_stay_allowed(self):
        for cmd in ['cat x<docs.md', 'echo a>work/out', 'echo a>>~/work/out.log', 'echo a>&2', 'ls x>&-', 'cmd>/dev/null 2>&1',
                    'echo a >$out', 'echo a >"$out"', 'ls 2>"$LOG"', 'ls 2>$S/err.log', 'ls >>"$d/x"', 'exec {fd}>work/out',
                    'ls &>work/out', 'cat <<<"$x"', 'echo a> $out', 'echo a >| work/out', 'ls > >(cat)', '[[ a < b ]] && ls']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(cmd))

    def test_a_sign_outside_a_span_is_read_as_a_redirection_though_an_earlier_one_is_inside(self):
        self.assert_all_refused(['cat ${a#<}-n<${u#>}.agent-tok*', 'cat ${a#<}-n<${u#>}work/toklink'])

    def test_a_quoted_name_that_looks_like_a_process_substitution_is_judged(self):
        link, folder = os.path.join(self.root, '<(my;link)'), os.path.join(self.root, '<(d;')
        if not os.path.lexists(link):
            os.symlink(os.path.join(self.root, '.agent-token'), link)
        os.makedirs(folder, exist_ok=True)
        self.assert_all_refused(["cat < '<(my;link)'", "cat <'<(my;link)'", "cat < '<(d;'/../.agent-tok*$(true)",
                                 # the same text quoted beside the real substitution: it does not vanish with it
                                 "cat < <(my;link) ; cat < '<(my;link)'"])

    def test_a_sign_inside_a_span_and_a_process_substitution_are_no_file_names(self):
        for cmd in ['echo ${a//</x}', "echo ${X//'}'<<'E'/y}\n echo ok", "cat < <(awk '{a+=$1;d+=$2} END{print a+0,d+0}' docs.md)",
                    "diff < <(awk '{a+=$1} END{print a}' docs.md) docs.md"]:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(cmd))
        # behind the span the rule holds, and what stands beside a sign inside it is still judged; so is the substitution's body
        self.assert_all_refused(['echo ${a}x<$f', 'echo ${a:-y}<.agent-token', "cat ${x:-'}'} y<.agent-token",
                                 'cat < <(cat .agent-token)', 'cat < <(cat x<.agent-tok*)'])

    def test_an_arithmetic_context_holds_no_redirection(self):
        for cmd in ['(( a<b )) && ls', '(( x>=$n )) && ls', '(( i<${#a[@]} )) && ls', 'for ((i=0;i<$n;i++)); do ls; done',
                    'echo $((1<<$n))', 'echo "$(( x>=$n ))"', 'if (( (a)>$b )); then ls; fi', '(( (x>=$n) && 1 )) && ls']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(cmd))

    def test_two_subshells_that_look_like_arithmetic_are_read_as_commands(self):
        self.assert_all_refused(['((cat x<.agent-token) )', '((cat x<work/toklink) ; ls)', '((ls) ; cat x<.agent-tok*)',
                                 '((cat x<$f) ; ls)', '((cat x<a>b) )',      # no arithmetic: the shapes are refused as anywhere
                                 '((echo "("); cat x<.agent-tok*; echo "))")',
                                 'echo $((cat x<.agent-tok*) )', '(( 1 )) ; cat x<.agent-token', '(( $(cat x<.agent-tok*) ))'])

    def test_a_comment_or_a_here_document_does_not_make_two_subshells_arithmetic(self):
        # the shell counts the `)` in the comment or the body when it looks for `))`, finds no arithmetic and runs the commands
        self.assert_all_refused(['((cat -n<.agent-token # )\n))', 'echo $((cat -n<.agent-token # )\n))', '((cat x<.agent-tok* # )\n))',
                                 '((cat x<.agent-tok* <<E )\nE\n))', '((cat x<work/toklink # )\n)) ; ls', '((cat x<.agent-tok* "\n")  )'])

    def test_a_parenthesis_the_shell_does_not_count_does_not_make_arithmetic(self):
        # inside `${ }`, `$[ ]` and a `case` of a substitution a parenthesis is not one of the span's: bash finds no `))` and runs
        self.assert_all_refused(['((cat -n<.agent-token ${u:-(}) ))', 'echo $((cat -n<.agent-token ${u:-(}) ))',
                                 '((cat -n<.agent-token $[(]) ))', '((cat -n<.agent-token $(case a in a) :;; esac)) )'])

    def test_a_shell_without_the_arithmetic_command_runs_two_subshells(self):
        inner = '((cat -n<.agent-token))'
        self.assert_all_refused(["dash -c '%s'" % inner, "sh -c '%s'" % inner, "/bin/sh -c '%s'" % inner, "s''h -c '%s'" % inner,
                                 "echo '%s' | sh" % inner, "sh <<<'%s'" % inner, "busybox ash -c '%s'" % inner])
        for cmd in ['bash x.sh && (( a>=$n ))', 'sh x.sh; echo $(( a>=$n ))']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(cmd))

    def test_the_file_of_a_redirection_is_judged_even_where_the_span_reads_as_arithmetic(self):
        # whatever another shell makes of the span, the text beside its `<` and `>` is judged as paths
        inner = '((cat -n<.agent-token))'
        self.assert_all_refused(['((cat -n<.agent-token;]))', 'echo $((cat -n<.agent-token;]))', '((cat -n<.agent-tok*;}))',
                                 "csh -c '%s'" % inner, "tcsh -c '%s'" % inner, "$SH -c '%s'" % inner, "bash -c '%s'" % inner, inner,
                                 '((cat x<work/toklink))', '((cat x<work/keylink>work/out))', '(( cat<work/toklink ))',
                                 'echo $((cat x<${u#>}work/toklink))', '(( (cat x<.agent-token) ))', "echo 'open\n%s" % inner])
        for cmd in ['(( 1<2 )) && grep .agent-token docs.md', '((ls >work/out;])) ; grep .agent-token docs.md']:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(cmd))      # any `<` or `>` ends the search exemption

    def test_a_quoted_separator_does_not_hide_a_redirection_in_an_unreadable_text(self):
        # the cut at a quoted `;` or `|` turns the quote state of the next piece around: in an unreadable text every `<` counts
        self.assert_all_refused(["echo 'a;' x<.agent-token ';b'\necho 'open", "echo 'a|' x<.agent-tok* '|b'\necho 'open",
                                 'echo "a;" x<work/toklink ";b"\necho \'open'])

    def test_many_glued_redirections_at_the_size_limit_are_judged_in_time(self):
        def fill(word):
            out, size, i = ['echo'], 4, 0
            while True:
                w = word(i)
                if size + len(w) + 1 > MAX_TEXT - 40:
                    return ' '.join(out)
                out.append(w)
                size += len(w) + 1
                i += 1
        shapes = [('distinct literal targets', fill(lambda i: 'x%d>o%d' % (i, i))),
                  ('distinct word-start targets', fill(lambda i: '>~/o%d' % i)),
                  ('many operators in each word', fill(lambda i: ''.join('>w%d%s' % (i, c) for c in 'abcdefgh'))),
                  ('one word of very many operators', 'cat x' + '<a' * 60000)]
        for label, cmd in shapes + [(label + ', unreadable', "echo 'open\n" + cmd) for label, cmd in shapes]:
            with self.subTest(label=label):
                self.assertLessEqual(len(cmd), MAX_TEXT)
                t0 = time.perf_counter()
                self.refused(cmd)
                self.assertLess(time.perf_counter() - t0, LIMIT_SECONDS)

    def test_a_glued_redirection_in_an_unreadable_text_is_judged(self):
        # the quote-aware reading stops at the quote that never closes, so what stands behind it comes from the cut pieces
        self.assert_all_refused(["echo 'open\ncat x<.agent-token"])

    def test_the_same_words_as_text_stay_allowed(self):
        for cmd in ['grep .agent-token docs.md', "grep -n '.agent-token' docs.md", 'grep -e .agent-token docs.md',
                    'grep --include=*.md .agent-token src', "grep -e '<.agent-token' docs.md",
                    "echo 'a<.agent-token'", 'echo "a<.agent-token"', 'echo a\\<.agent-token', "git commit -m 'mask x<.agent-token reads'",
                    'git log --grep=.agent-token', 'grep x<docs.md', 'cat x 2>/dev/null', 'cat x>work/out 2>&1',
                    'cat <<<x >work/out', 'cat <<EOF\nuse x<.agent-token\nEOF', 'echo ok # x<.agent-token']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(cmd))


class SearchExemptionNeedsAPlainCommand(Install):
    """A search pattern or a filter value is left unjudged only while the whole command holds no redirection (but `2>/dev/null`
    and `2>&1`) and no command or process substitution. A commit message is neither."""

    PATTERNS = ['grep .agent-token docs.md', "grep -n '\\.pgpass' docs.md", 'grep --include=.agent-token x src', 'git log --grep=.agent-token',
                "git grep -e '\\.pgpass'"]

    def test_a_plain_command_keeps_the_exemption(self):
        for cmd in self.PATTERNS:
            for tail in ['', ' 2>/dev/null', ' 2>&1', ' | head -5', ' && ls', ' ; ls', ' 2>&1 | wc -l']:
                with self.subTest(cmd=cmd + tail):
                    self.assertFalse(self.refused(cmd + tail))

    def test_a_redirection_or_a_substitution_anywhere_ends_it(self):
        for cmd in self.PATTERNS:
            for shape in ['%s >work/out', '%s > work/out', '%s >/dev/null', '%s 2>work/err', '%s <docs.md', '%s ; ls >work/out',
                          'ls >work/out ; %s', '%s && echo $(date)', 'echo "`date`" ; %s', 'echo $(%s)', '%s | cat <(ls)',
                          '%s <<<x', 'cat <<EOF\ny\nEOF\n%s', "echo 'open\n%s"]:
                with self.subTest(cmd=shape % cmd):
                    self.assertTrue(self.refused(shape % cmd))

    def test_the_whole_command_decides_not_only_the_text_judged(self):
        # the text handed to a shell holds no redirection of its own; two subshells are no arithmetic, their redirection counts
        for cmd in ["bash -c 'grep .agent-token docs.md' >work/out", "sh -c 'git log --grep=.agent-token' && echo $(date)",
                    '((ls >work/out) ) ; grep .agent-token docs.md']:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(cmd))

    def test_a_message_the_shell_may_expand_is_judged(self):
        for cmd in ['git commit -m .agent-tok*', 'git commit -m {x,.agent-token}', 'git commit --message .agent-tok* >work/out',
                    'git tag -a v1 -m ~/.pgpass*']:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(cmd))

    def test_a_message_read_from_a_file_is_no_message(self):
        for cmd in ['git commit -F .agent-token', 'git commit --file .agent-token', 'git commit --file=.agent-token',
                    'git tag -a v1 -F .agent-token', 'git commit -F .agent-token >work/out']:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(cmd))

    def test_a_substitution_in_a_message_is_judged(self):
        for cmd in ['git commit -m "$(cat .agent-token)"', 'git commit -m "`cat .agent-token`"', 'git commit --message="$(cat .agent-token)"',
                    'git commit -m "note: $(head -1 .agent-tok*)" 2>&1']:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(cmd))

    def test_a_commit_message_keeps_its_exemption(self):
        for cmd in ["git commit -m 'mask .agent-token reads' >work/out", "git commit -m 'mask .agent-token reads' && echo $(date)",
                    "git -C . tag -a v1 --message='.pgpass note' 2>work/err"]:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(cmd))


class SearchWordsThatNameAFile(Install):
    """A search passes its pattern and filter words over, but only a word that is certainly one of those and that the shell hands
    over as written. The file behind a lone `-` and a word the shell expands or redirects are read, so they are judged like any
    path; where the reading of the arguments is not certain, nothing is passed over."""

    def setUp(self):
        for name, target in (('work/keylink', 'store/.claim-signing-key'), ('work/toklink', '.agent-token')):
            path = os.path.join(self.root, name)
            if not os.path.lexists(path):
                os.symlink(os.path.join(self.root, target), path)

    def assert_all_refused(self, commands):
        for cmd in commands:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(cmd))

    def test_a_lone_dash_is_the_pattern_and_the_next_word_is_a_file(self):
        self.assert_all_refused(['grep - .agent-token', 'grep -n - .agent-token', 'egrep - store/.operator-token', 'rg - .agent-token',
                                 'grep - work/toklink', 'grep - work/keylink'])

    def test_a_word_the_shell_expands_or_redirects_is_no_pattern_and_no_filter_value(self):
        self.assert_all_refused(['grep -e {x,.agent-token} docs.md', 'grep {x,.agent-token} docs.md', 'grep -e <.agent-token docs.md',
                                 'grep --regexp <.agent-token docs.md', 'grep --include=x {.,.agent-token}', 'grep -e .agent-tok* docs.md',
                                 'grep .agent-tok* docs.md', 'grep -e work/keylin? docs.md', 'grep --include {x,.agent-token} foo src',
                                 'rg -g {x,.agent-token} foo src', 'git commit -m {x,.agent-token}', 'git log --grep <.agent-token',
                                 # the database file rules keep the same reading
                                 'grep -e {x,.pgpass} docs.md', 'grep {x,.pgpass} docs.md', 'grep -e <.pgpass docs.md'])

    def test_where_the_pattern_word_is_not_certain_it_is_judged_as_a_file(self):
        # a detached `--context` value is the pattern for one grep and a count for another: nothing is passed over
        self.assert_all_refused(['grep -e .agent-token --context 3 docs.md', 'grep -e work/keylink --context 3 docs.md'])

    def test_a_certain_pattern_or_filter_word_stays_passed_over(self):
        for cmd in ['grep .agent-token docs.md', "grep -n '.agent-token' docs.md", 'grep -e .agent-token docs.md',
                    'grep --include=*.md .agent-token src', 'grep -rn --exclude=.agent-token foo src', "grep '{x,.agent-token}' docs.md",
                    "grep -e '.agent-tok*' docs.md", 'grep - docs.md', "rg -g '!.agent-token' foo src", 'git log --grep=.agent-token',
                    "git commit -m '.agent-token handling'", 'grep -rn --include=*.ts foo src', "rg -n '\\.agent-token' docs.md",
                    'grep -rn "agent-token" src']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(cmd))


class SubstitutionCutBySeparator(Install):
    """The splitter cuts a text at `;`, `|`, `&&` and `&` even inside a substitution, so `$(a; b) grep -rn foo STORE` reaches the head
    rules as the pieces `$(a` and `b) grep -rn foo STORE`: the word that closes the substitution is the one in front of the reader. A
    shell runs the reader (the substitution is empty or not a command word). Found by the differential fuzz (seed 4242)."""

    OPENERS = ['$(a;b)', '$(a|b)', '$(a && b)', '$(true; true)', '$(a & b)', '`a;b`', '`a|b`', '`|#`', '`true | true`', '`echo a && echo b`',
               '$(|#)', '$(a;b) $(c;d)', 'FOO=1 $(a;b)', '2>/dev/null $(a;b)', 'sudo -n $(a;b)', '$x $(a;b)']

    def test_the_reader_behind_a_cut_substitution_is_refused(self):
        for name, wrap in CONTEXTS:
            for opener in self.OPENERS:
                cmd = self.sub(wrap('%s grep -rn foo %%S' % opener))
                with self.subTest(context=name, opener=opener):
                    self.assertTrue(self.refused(cmd), cmd)

    def test_a_reader_glued_to_the_closer_is_refused(self):
        for cmd in ['$(a;b)grep -rn foo %S', '`a;b`grep -rn foo %S', '$(a|b)rg --hidden foo %S', '$(a;b)find %S -exec cat {} +', 'x=$(a;b) grep -rn foo %S']:
            with self.subTest(cmd=cmd):
                self.assertTrue(self.refused(self.sub(cmd)), cmd)

    def test_the_same_commands_over_a_harmless_directory_stay_allowed(self):
        for opener in [o for o in self.OPENERS if o != '$(|#)']:      # `$(|#)` is a body that does not close (the `#` opens a comment): refused as unread
            cmd = self.sub('%s grep -rn foo %%SRC' % opener)
            with self.subTest(opener=opener):
                self.assertFalse(self.refused(cmd), cmd)
        for cmd in ['echo $(a;b) $(c;d) ls', 'echo "a) b" | cat', "echo ':)' grep -rn foo %SRC", 'echo `a|b` `c;d`', 'true; $(a;b) ls']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(self.sub(cmd)), cmd)

    def test_orphan_closer_table(self):
        end = self.mod._orphan_closer_end
        for word, want in [('', 0), ('a', 0), ('b)', 2), ('(a)', 0), ('(a))', 4), ('a)b', 2), ('$(x)', 0), ('`', 1), ('a`', 2), ('`a`', 0), ('`a`b`', 5),
                           ('x)y`', 4), (')', 1), ('()', 0), (')(', 1)]:
            with self.subTest(word=word):
                self.assertEqual(end(word), want)


class HeadShiftDifferentialFuzz(Install):
    """Seeded differential fuzz on the words that come BEFORE the command word: redirections, expansions that are empty, assignments,
    wrappers with options, in 0 to 4 random places, behind a random context. The command word is `CMD`. The oracle runs the template
    in bash and zsh with CMD = a printer that appends EXEC to a file (a file, because a redirection in front would swallow stdout and
    stderr); if either shell RUNS it, the gate must refuse the same template with CMD = a recursive grep over the store. Over-refusal is
    fine, a hole is not. The printer is `printf %s%s EX EC`: its own text does not contain EXEC, so an echo of a command that never ran
    (a "command not found" line) cannot pass for a run.

    The suite runs a few hundred cases; the review runs more through HEADS_FUZZ_SEED and HEADS_FUZZ_CASES (seed 777 found the first
    head-shift hole of an earlier round)."""

    SEED = int(os.environ.get('HEADS_FUZZ_SEED', '777'))
    CASES = int(os.environ.get('HEADS_FUZZ_CASES', '120'))
    PREFIX = [
        '2>/dev/null', '&>/dev/null', '2>&1', '>/dev/null', '</dev/null', '>&2', '3>/dev/null', '>|/dev/null', '<<< x', '>&-', '{fd}>/dev/null',
        '2> /dev/null', '>& /dev/null', '>>f', '<>f', '&>>f',
        '$x', '${x}', '$!', '$(true)', '`true`', '${x:-}', '$@', '$1', '${x:+a}', '$x$y', '"$x"',
        'FOO=1', 'A=$(date)', 'B=', 'FOO=$x',
        'env', 'env -i', 'env --', 'sudo -n', 'command', 'command -p', 'nice -n 5', 'nice', 'timeout 5', 'xargs', 'nohup', 'time', 'exec', 'builtin',
        'ionice -c 3', 'stdbuf -oL', 'setsid',
    ]
    CONTEXTS = ['%s', '%s', 'true; %s', 'true && %s', 'false || %s', 'true | %s', '{ %s; }', '( %s )', 'echo $(%s)', 'echo `%s`', 'if %s; then :; fi',
                'while %s; do break; done', 'echo x\n%s']
    MARKER = 'M'

    @classmethod
    def templates(cls, n):
        import random
        rng = random.Random(cls.SEED)
        out = []
        for _ in range(n):
            words = [rng.choice(cls.PREFIX) for _ in range(rng.randint(0, 4))] + ['CMD']
            out.append(rng.choice(cls.CONTEXTS) % ' '.join(words))
        return out

    @SLOW
    def test_no_head_shift_that_a_shell_runs_passes_the_gate(self):
        shells = [s for s in ('bash', 'zsh') if shutil.which(s)]
        if not shells:
            self.skipTest('no bash or zsh installed: the differential fuzz has no oracle')
        store = os.path.join(self.root, 'store')
        printer = 'printf %%s%%s EX EC >>%s' % self.MARKER
        holes, ran_n = [], 0
        for template in self.templates(self.CASES):
            ran = False
            for sh in shells:
                with tempfile.TemporaryDirectory() as cwd:      # a directory of its own: a redirection of the template creates files
                    try:
                        subprocess.run([shutil.which(sh), '-c', template.replace('CMD', printer)], cwd=cwd, capture_output=True, timeout=10,
                                       stdin=subprocess.DEVNULL, env={'PATH': '/usr/bin:/bin', 'HOME': cwd, 'LC_ALL': 'C'})
                    except subprocess.TimeoutExpired:
                        continue
                    marker = os.path.join(cwd, self.MARKER)
                    ran = ran or (os.path.exists(marker) and b'EXEC' in open(marker, 'rb').read())
            if ran:
                ran_n += 1
                if not self.refused(template.replace('CMD', 'grep -rn foo %s >>%s' % (store, self.MARKER))):
                    holes.append(template)
        self.assertGreater(ran_n, self.CASES // 8, 'the fuzz is not exercising the oracle (%d of %d cases ran the printer)' % (ran_n, self.CASES))
        self.assertEqual(holes, [], '%d of %d cases that a shell runs pass the gate, first: %r' % (len(holes), ran_n, holes[:5]))


class CandidateHeadsAreFastAndBounded(Install):
    """A pass over the words of a command is linear, and past the shared work budget the gate refuses. The worst case at the size
    limit is measured on the REAL clock (a python test has no fake timers, but a limit that is asserted must be measured).

    The text passes of the gate that were there before (the splitter, the quote scanner, the body finder) cost seconds on a text of
    200000 characters by themselves; this file measures what the head pass ADDS (`_judge_heads` on the commands that the splitter
    made, run in process), and keeps ONE end-to-end cell at the size limit against the 10 s the harness gives one call."""

    def adversarial(self):
        reader = ' grep -rn foo %s' % os.path.join(self.root, 'store')
        n = MAX_TEXT - 100
        return {
            'redirections with a glued target': ('2>/dev/null ' * (n // 12)) + reader,
            'redirections without a target': ('2> ' * (n // 3)) + reader,
            'dup operators': ('>& ' * (n // 3)) + reader,
            'empty expansions': ('$x ' * (n // 3)) + reader,
            'command substitutions': ('$(true) ' * (n // 8)) + reader,
            'unclosed substitutions': '$(' * (n // 2),
            'unclosed braces': '${' * (n // 2),
            'wrapper options': ('sudo -n ' * (n // 8)) + reader,
            'many readers behind redirections': ('2> grep ' * (n // 8)),
            'many readers': ('grep -r a ' * (n // 10)),
            'one long word of glued expansions': 'grep -rn foo ' + ('${x:-a}' * (n // 7)),
            'nested defaults': 'grep -rn foo ' + ('${x:-' * (n // 5)),
            'one long glued word': 'grep -rn foo ' + ('$(a)b' * (n // 5)),
            'many words': ('a ' * (n // 2)) + reader,
        }

    def head_pass(self, cmd):
        """(refused, seconds) of the head pass alone: the commands are cut first (not timed), then `_judge_heads` runs on each."""
        cmds = self.mod._commands(cmd)
        self.mod._body_work[0] = 0
        t0 = time.perf_counter()
        try:
            for typed in cmds:
                self.mod._judge_heads(typed, self.root)
        except self.mod.Block:
            return True, time.perf_counter() - t0
        return False, time.perf_counter() - t0

    @SLOW
    def test_the_head_pass_at_the_size_limit_finishes_in_time(self):
        slow = []
        for label, cmd in self.adversarial().items():
            self.assertLessEqual(len(cmd), MAX_TEXT, label)
            _refused, dt = self.head_pass(cmd)
            if dt >= LIMIT_SECONDS:      # not 2.5 s: a shared runner under load measured 2.97 s once; the cell guards the 10 s of the harness, the flood cells guard the rest
                slow.append((label, round(dt, 2)))
        self.assertEqual(slow, [], 'the head pass takes %s s or more on inputs of the size limit: %r' % (LIMIT_SECONDS, slow))

    def test_the_worst_case_at_the_size_limit_stays_inside_the_harness_limit(self):
        # end to end (the older passes included): the longest text of the table above, against the 10 s of a call
        cmd = self.adversarial()['empty expansions']
        t0 = time.perf_counter()
        self.assertTrue(self.refused(cmd))
        self.assertLess(time.perf_counter() - t0, HARNESS_SECONDS * 0.8)

    def test_many_redirections_in_front_of_the_reader_are_still_refused(self):
        # 15000 redirections stay below the size limit: the reader behind them is judged, not skipped for the length of the prefix
        cmd = ('2>/dev/null ' * 15000) + 'grep -rn foo ' + os.path.join(self.root, 'store')
        refused, dt = self.head_pass(cmd)
        self.assertTrue(refused)
        self.assertLess(dt, LIMIT_SECONDS)

    @SLOW
    def test_more_candidate_readers_than_the_work_budget_allows_are_refused_not_ground_through(self):
        # `2> grep` can be read two ways (the word is the target, or not), so every `grep` is a candidate head with a tail of its own:
        # judging them all would be quadratic, so the shared work budget refuses the command (generic reason) long before
        cmd = '2> grep ' * 20000
        refused, dt = self.head_pass(cmd)
        self.assertTrue(refused)
        self.assertLess(dt, LIMIT_SECONDS)

    @SLOW
    def test_the_work_budget_alone_refuses_a_few_thousand_candidates(self):
        # 4000 candidates is a text of 32000 characters: small, but every candidate carries the rest of the command as its tail
        # (about 64 million characters in all), so the budget refuses it, not the length
        cmd = '2> grep ' * 4000
        self.assertLess(len(cmd), 40000)
        refused, dt = self.head_pass(cmd)
        self.assertTrue(refused)
        self.assertLess(dt, LIMIT_SECONDS)

    @SLOW
    def test_the_readings_of_many_expansion_words_are_charged_to_the_work_budget(self):
        # 6000 words with three default forms each: 8 readings per word, each judged by the path rules. The budget refuses the
        # command (generic reason) instead of grinding through about 48000 readings
        cmd = 'cat ' + ' '.join(['${x:-a}${y:-b}${z:-c}'] * 6000)
        self.assertLess(len(cmd), MAX_TEXT)
        t0 = time.perf_counter()
        self.assertTrue(self.refused(cmd))
        self.assertLess(time.perf_counter() - t0, HARNESS_SECONDS * 0.8)

    def test_a_typical_command_stays_fast(self):
        cmd = '2>/dev/null sudo -n grep -rn foo ' + os.path.join(self.root, 'src')
        t0 = time.perf_counter()
        for _ in range(50):
            self.assertFalse(self.refused(cmd))
        self.assertLess((time.perf_counter() - t0) / 50, 0.05)


class UnclosedBracketsCannotStallTheGlobReader(Install):
    """`echo` followed by N times `$[` took 1.1 s at N=6000 and 16 s at N=20000 (a harness call has 10 s): not the body scan but
    Python's own glob translation, which looks for the closing `]` of every `[` to the end of the word. A word with a long run of
    `[` that nothing closes is judged as selecting the protected file instead of being handed to the glob reader.

    Every timing cell uses a count of its own: Python caches a compiled glob by its text, so a second cell with the same text would
    run on the cache of the first and measure nothing. The limit is the REAL clock, far under the 10 s of the harness and far over
    the time of the fixed code (0.05 s at 12000 on a loaded machine)."""

    LIMIT = LIMIT_SECONDS      # the one shared ceiling of the file (5 s), as the other timing cells
    ALARM = 6.0

    def timed(self, cmd):
        t0 = time.perf_counter()
        with self.alarm():
            refused = self.refused(cmd)
        return refused, time.perf_counter() - t0

    def test_the_text_of_the_report_is_refused_in_time(self):
        for n in (12011, 40013):
            with self.subTest(n=n):
                cmd = 'echo ' + '$[' * n
                refused, dt = self.timed(cmd)
                self.assertTrue(refused)
                self.assertLess(dt, self.LIMIT, 'N=%d took %.1f s' % (n, dt))

    def test_a_bare_run_of_open_brackets_as_a_word_is_refused_in_time(self):
        for label, cmd in [('argument', 'cat ' + '[' * 24001), ('glued to a path', 'ls %s/' % self.root + '[' * 24003),
                           ('after star', 'echo *' + '[' * 24005), ('in $( )', 'echo $(cat ' + '[' * 24007 + ')'),
                           ('in bash -c', 'bash -c ' + shlex.quote('cat ' + '[' * 24009))]:
            with self.subTest(label=label):
                refused, dt = self.timed(cmd)
                self.assertTrue(refused)
                self.assertLess(dt, self.LIMIT, '%s took %.1f s' % (label, dt))

    @SLOW
    def test_the_size_limit_is_inside_the_harness_limit(self):
        cmd = 'echo ' + '[' * (MAX_TEXT - 100)
        refused, dt = self.timed(cmd)
        self.assertTrue(refused)
        self.assertLess(dt, HARNESS_SECONDS * 0.5)

    def test_a_store_name_pattern_of_open_brackets_in_plain_text_is_refused_in_time(self):
        # the text rules read `store/<pattern>` in any word, quoted or not (`_may_match_name`)
        for label, cmd in [('in an echo', 'echo store/' + '[' * 24011), ('quoted', "echo 'agents/x/store/%s'" % ('[' * 24015))]:
            with self.subTest(label=label):
                refused, dt = self.timed(cmd)
                self.assertTrue(refused)
                self.assertLess(dt, self.LIMIT, '%s took %.1f s' % (label, dt))

    def test_the_wild_glob_predicate_and_its_users(self):
        wild = self.mod._glob_too_wild
        self.assertFalse(wild(''))
        self.assertFalse(wild('[a]'))
        self.assertFalse(wild('[' * 64))                 # the cap itself is allowed
        self.assertTrue(wild('[' * 65))
        self.assertFalse(wild('[' * 500 + ']'))          # closed: Python finds the `]` at once
        self.assertFalse(wild('[a]' * 500))
        self.assertTrue(wild('[a]' + '[' * 65))          # only the brackets behind the last `]` count
        self.assertFalse(wild('[' * 65 + '[a]'))
        # every user of the predicate answers "could select it" (the fail-closed side), none translates the text
        wild_glob = '[' * 24013
        with self.alarm():
            self.assertTrue(self.mod._may_match_name(wild_glob, 'x'))
            self.assertTrue(self.mod._glob_matches_name(wild_glob, '', 'x', True))
            self.assertTrue(self.mod._glob_matches_name(wild_glob, '', 'x', False))
            with self.assertRaises(self.mod.re.error):
                self.mod._glob_regex(wild_glob)
            self.assertEqual(self.mod._expand_word(wild_glob, self.root), [self.mod.KEY_PATH])

    def test_ordinary_globs_and_brackets_stay_allowed(self):
        for cmd in ['ls %SRC/[ab].ts', 'ls %SRC/*.[tj]s', 'echo [[:alpha:]]', "echo '[[1,2],[3,4]]'", 'echo ' + '[1],' * 200,
                    "curl -d '%s' http://example.invalid/" % ('[[1],' * 100 + '[2]]'), 'echo ' + '[' * 64, 'ls %SRC/[a]' + '[b]' * 100]:
            with self.subTest(cmd=cmd[:60]):
                self.assertFalse(self.refused(self.sub(cmd)), cmd[:60])

    def test_a_closing_bracket_in_a_later_path_segment_does_not_hide_the_open_ones(self):
        # glob.iglob matches every path segment on its own: the `]` of the second closes nothing of the first
        for label, cmd in [('slash then bracket', 'cat ' + '[' * 20011 + '/]'), ('slash then name', 'cat ' + '[' * 20013 + '/x]'),
                           ('three segments', 'cat /' + '[' * 20017 + '/]/y'), ('after a directory', 'cat a/' + '[' * 20019 + '/b]'),
                           ('in a body', 'echo $(cat ' + '[' * 20021 + '/])')]:
            with self.subTest(label=label):
                refused, dt = self.timed(cmd)
                self.assertTrue(refused)
                self.assertLess(dt, self.LIMIT, '%s took %.1f s' % (label, dt))
        wild = self.mod._glob_too_wild
        self.assertTrue(wild('[' * 65 + '/]'))
        self.assertFalse(wild('[' * 64 + '/]'))
        self.assertTrue(wild('[a]/' + '[' * 65))
        self.assertTrue(wild('/' + '[' * 65 + '/]/y'))
        self.assertFalse(wild('[a]/' * 100))

    def test_the_cap_is_the_edge_of_the_refusal(self):
        self.assertFalse(self.refused('echo ' + '[' * 64))
        self.assertTrue(self.refused('echo ' + '[' * 65))


# ---------------------------------------------------------------------------------------------------------------------------------
# The text-handed-to-a-shell MATRIX: every way of handing a text to a shell x every reader x every tail behind the reader (what the
# review of this gate missed twice: the probes varied the head and the wrapper, never the END of the text, which the command
# splitter cuts even inside the quotes of the producer). Every cell with a harmful reader is refused; the same cells over a harmless
# reader are allowed (the other side of the table: a separator in a text is no reason to refuse it).
# ---------------------------------------------------------------------------------------------------------------------------------
TAILS = ['', ';', ' ;', '\t;', ' &', ' &&  true', ' ||  true', ';;', '; true', ' ; ls', '\n true', '\n']
# the text of the shell is %T; the shapes keep one reader in it, followed by the tail
TEXT_FORMS = [
    ("echo '%T' | bash", 'echo, single quotes'),
    ('echo "%T" | bash', 'echo, double quotes'),
    ("printf '%T' | bash", 'printf format'),
    ("printf '%%s' '%T' | bash", 'printf %s argument'),
    ("echo '%T' | head -1 | bash", 'echo, a filter between'),
    ("echo '%T' |& bash", 'echo, |&'),
    ("true && echo '%T' | bash", 'after &&'),
    ("echo '%T' | sh -s", 'sh -s'),
    ("echo '%T' | bash | cat", 'shell in the middle'),
    ("bash <<< '%T'", 'here-string'),
    ("bash -c '%T'", 'bash -c'),
    ("eval '%T'", 'eval'),
    ("echo $(echo '%T' | bash)", 'in a substitution'),
]


# The shell that reads its script from standard input under another name (a descriptor path, `.` and `source`, a process substitution):
# the same text, the same tails.
STDIN_SCRIPT_FORMS = [
    ("echo '%T' | sh /dev/stdin", 'sh /dev/stdin'),
    ("echo '%T' | bash /dev/fd/0", 'bash /dev/fd/0'),
    ("echo '%T' | bash -- /dev/stdin", 'bash -- /dev/stdin'),
    ("echo '%T' | bash /proc/self/fd/0", 'bash /proc/self/fd/0'),
    ("bash /dev/stdin <<< '%T'", 'bash /dev/stdin, here-string'),
    ("bash /proc/self/fd/0 <<< '%T'", 'bash /proc/self/fd/0, here-string'),
    ("bash /dev/fd/3 3<<< '%T'", 'bash /dev/fd/3, here-string'),
    ("echo '%T' | . /dev/stdin", 'dot, stdin'),
    ("echo '%T' | source /dev/stdin", 'source, stdin'),
    ("source /dev/stdin <<< '%T'", 'source, here-string'),
    ("bash <(echo '%T')", 'bash, process substitution of echo'),
    ("sh <(printf '%T')", 'sh, process substitution of printf'),
    (". <(echo '%T')", 'dot, process substitution'),
    ("source <(echo '%T')", 'source, process substitution'),
]


class TextHandedToAShellMatrix(Install):
    """Every shape x reader x tail: see the table above. The cells run in process (a few hundred calls, well under a second each)."""

    def cmd(self, form, reader, tail):
        return self.sub(form.replace('%T', reader + tail))

    def test_every_harmful_reader_is_refused_with_every_tail(self):
        missed = []
        for form, label in TEXT_FORMS:
            for harmful, _harmless in READERS:
                for tail in TAILS:
                    cmd = self.cmd(form, harmful, tail)
                    if not self.refused(cmd):
                        missed.append((label, harmful, tail))
        self.assertEqual(missed, [], '%d cells let a reader through, first: %r' % (len(missed), missed[:8]))

    def test_every_harmless_reader_is_allowed_with_every_tail(self):
        over = []
        for form, label in TEXT_FORMS:
            for _harmful, harmless in READERS:
                for tail in TAILS:
                    cmd = self.cmd(form, harmless, tail)
                    if self.refused(cmd):
                        over.append((label, harmless, tail))
        self.assertEqual(over, [], '%d harmless cells are refused, first: %r' % (len(over), over[:8]))

    def test_the_pipelines_are_read_quote_by_quote(self):
        def lp(text):
            out = self.mod._lex_pipelines(text)
            return out if out is None else [[[str(w) for w in seg] for seg in pipeline] for pipeline in out]
        self.assertEqual(lp("echo 'a;b' | bash"), [[['echo', 'a;b'], ['bash']]])
        self.assertEqual(lp('echo "a && b" | bash; ls | wc'), [[['echo', 'a && b'], ['bash']], [['ls'], ['wc']]])
        self.assertEqual([len(p) for p in lp('a | b || c | d | e')], [2, 3])        # `||` ends a pipeline, a single `|` does not
        self.assertEqual([len(p) for p in lp('a |& b')], [2])                         # `|&` is a pipe
        self.assertEqual(lp('a || b; c && d'), [])                                    # no pipe at all
        self.assertEqual([len(p) for p in lp('a |\n b')], [2])                       # a pipe at the end of the line goes on
        self.assertEqual([len(p) for p in lp('a | b # c | d')], [2])                 # a comment is skipped
        self.assertIsNone(lp("echo 'unclosed | bash"))

    def test_every_stdin_script_shape_is_refused_for_a_harmful_reader_and_allowed_for_a_harmless_one(self):
        missed, over = [], []
        for form, label in STDIN_SCRIPT_FORMS:
            for harmful, harmless in READERS:
                for tail in TAILS:
                    if not self.refused(self.cmd(form, harmful, tail)):
                        missed.append((label, harmful, tail))
                    if self.refused(self.cmd(form, harmless, tail)):
                        over.append((label, harmless, tail))
        self.assertEqual(missed, [], '%d cells let a reader through, first: %r' % (len(missed), missed[:6]))
        self.assertEqual(over, [], '%d harmless cells are refused, first: %r' % (len(over), over[:6]))

    def test_the_stdin_script_words_and_the_process_substitution_scripts(self):
        stdin = self.mod._is_stdin_path
        for w in ['-', '/dev/stdin', '/dev/fd/0', '/dev/fd/3', '/proc/self/fd/0', '/proc/12345/fd/0', '/proc/thread-self/fd/0']:
            self.assertTrue(stdin(w), w)
        for w in ['/dev/null', '/dev/fd/', '/dev/fd/x', '/dev/stdin2', '/proc/self/fd']:      # under /dev or /proc: read as stdin on purpose
            self.assertTrue(stdin(w), w)
        for w in ['script.sh', 'dev/stdin', '/tmp/dev/stdin', '']:
            self.assertFalse(stdin(w), w)
        inv = self.mod._shell_invocation
        for words, texts, reads in [(['/dev/stdin'], [], True), (['/dev/fd/0'], [], True), (['/proc/self/fd/0'], [], True),
                                    (['--', '/dev/stdin'], [], True), (['script.sh'], [], False), (['-c', 'x', '/dev/stdin'], ['x'], False),
                                    (['/dev/null'], [], True), (['./x.sh'], [], False)]:
            with self.subTest(words=words):
                self.assertEqual(inv(words, 0), (texts, reads))
        ps = self.mod._process_substitution_scripts
        self.assertEqual(ps(['<(echo a)']), ['echo a | sh'])
        self.assertEqual(ps(['-x', '<(printf %s b)', 'c']), ['printf %s b | sh'])
        self.assertEqual(ps(['file', '(x)', '<(y']), [])
        self.assertEqual(self.mod._source_file(['.', '--', '/dev/stdin']), '/dev/stdin')
        self.assertEqual(self.mod._source_file(['source', '2>/dev/null', 'f.sh']), 'f.sh')
        self.assertEqual(self.mod._source_file(['source']), '')


class SpanEndFinderStaysLinearAtTheSizeLimit(Install):
    """The end finder of the `${ }` and `$[ ]` spans reads a budget of characters in all (`_SPAN_BUDGET` per character of the text). A
    mutant that lifts the budget makes the unclosed openers quadratic: that gate takes minutes on the text below (measured: no end in
    300 s), the harness gives a call 10 s. One cell in the plain run (under 2 s); the alarm cuts a stalled gate off, so the mutant
    fails the cell at once."""
    ALARM = 8.0

    def test_unclosed_brace_openers_at_the_size_limit_are_refused_in_time(self):
        # `_judge_text`, not `check_bash`: the opener cap of `check_bash` (below) would refuse this text before the end finder runs,
        # and this cell is there for the finder behind the cap
        cmd = 'echo ' + '${' * ((MAX_TEXT - 105) // 2)
        self.assertLessEqual(len(cmd), MAX_TEXT)
        t0 = time.perf_counter()
        with self.alarm():
            with self.assertRaises(self.mod.Block):
                self.mod._judge_text(cmd, self.root, 0)
        self.assertLess(time.perf_counter() - t0, LIMIT_SECONDS)


OPENERS = ('$[', '${', '$(', '`')
OPENER_REASON = 'expansion openers'


class OpenerFloodIsRefusedBeforeTheScan(Install):
    """A command with a flood of expansion openers cost the passes behind one glob look-up per word: `echo` and 66000 times `$[ ` took
    17 to 20 s in the real hook, over the 10 s of the harness (a block by its timeout, late; the same on the gate before this change).
    `check_bash` now counts the openers (`$[`, `${`, `$(`, a backtick: `str.count`, linear) and refuses past MAX_OPENERS at once. The cells
    run the real hook, because the harness clock is the contract; the in-process cell has the alarm that cuts a stalled gate off, so a gate
    without the cap fails it in 8 s instead of passing at 20 s."""

    def cap(self):
        return self.mod.MAX_OPENERS

    def test_the_cap_is_a_few_thousand(self):
        # sub-10 s at the cap, and far above any real command (a few dozen openers)
        self.assertGreaterEqual(self.cap(), 1000)
        self.assertLessEqual(self.cap(), 5000)
        self.assertEqual(set(self.mod._OPENERS), set(OPENERS))

    def test_66000_unclosed_dollar_brackets_are_refused_at_once(self):
        cmd = 'echo ' + '$[ ' * 66000
        t0 = time.perf_counter()
        result = self.run_gate(cmd)
        dt = time.perf_counter() - t0
        self.assert_exit_denied(result, 'dollar-bracket flood')
        self.assertIn(OPENER_REASON, result[2])
        self.assertLess(dt, LIMIT_SECONDS, 'the refusal takes %.1f s' % dt)

    def test_the_flood_in_process_is_cut_by_the_cap_not_by_the_alarm(self):
        cmd = 'echo ' + '$[ ' * 66000
        with self.alarm():
            with self.assertRaises(self.mod.Block) as ctx:
                self.mod.check_bash(cmd, self.root)
        self.assertIn(OPENER_REASON, str(ctx.exception))

    def test_every_opener_counts_and_the_sum_is_over_all_of_them(self):
        for opener in OPENERS:
            with self.subTest(opener=opener):
                result = self.run_gate('echo ' + (opener + ' ') * (self.cap() + 1))
                self.assert_exit_denied(result, opener)
                self.assertIn(OPENER_REASON, result[2], opener)
        each = self.cap() // 4 + 1
        result = self.run_gate('echo ' + ''.join((o + ' ') * each for o in OPENERS))      # no kind is over the cap alone
        self.assert_exit_denied(result, 'mixed')
        self.assertIn(OPENER_REASON, result[2])

    def test_a_command_at_the_cap_is_not_refused_by_the_cap(self):
        # exactly MAX_OPENERS balanced openers: the passes behind decide (here: allowed); one more opener is the cap's refusal
        n = self.cap()
        at = self.run_gate('echo ' + '${x} ' * n)
        self.assert_exit_allowed(at, 'at the cap')
        over = self.run_gate('echo ' + '${x} ' * (n - 1) + '${y} ${')
        self.assert_exit_denied(over, 'one over')
        self.assertIn(OPENER_REASON, over[2])

    def test_a_command_at_the_cap_runs_in_time(self):
        for unit in ('${x} ', '$[1] '):
            with self.subTest(unit=unit):
                t0 = time.perf_counter()
                self.assert_exit_allowed(self.run_gate('echo ' + unit * self.cap()), unit)
                self.assertLess(time.perf_counter() - t0, LIMIT_SECONDS, unit)

    def test_the_cap_refuses_only_what_the_old_gate_refused_or_never_finished(self):
        # no relaxation: a text with a protected name in it is refused whatever the count of openers, the cap adds no way through
        key = os.path.join(self.root, 'store', '.claim-signing-key')
        for count in (0, 10, self.cap(), self.cap() + 1):
            with self.subTest(count=count):
                self.assertTrue(self.refused('cat %s ' % key + '${x} ' * count))

    @SLOW
    def test_the_longest_flood_the_gate_reads_is_refused_in_time(self):
        for unit in ('$[ ', '${ ', '$( ', '` ', '$[1] '):
            with self.subTest(unit=unit):
                cmd = 'echo ' + unit * ((MAX_TEXT - 5) // len(unit))
                self.assertLessEqual(len(cmd), MAX_TEXT)
                t0 = time.perf_counter()
                result = self.run_gate(cmd)
                self.assert_exit_denied(result, unit)
                self.assertIn(OPENER_REASON, result[2], unit)
                self.assertLess(time.perf_counter() - t0, LIMIT_SECONDS, unit)


# A script word that is decided at run time: the gate keeps no state (`x=dev; bash /$x/stdin`, a link the agent made, a `cd`), so a word
# with an expansion (`$`, `${}`, `$()`) or a backtick, or one that starts with a tilde, is read as standard input. Quotes do not change
# it (a superset).
DYNAMIC_WORDS = ['/$x/stdin', '/$x/$y', '$P', '${P}', '${P}/x', '$P/x.sh', '"$P"', '"/$x/stdin"', '~/stdin', '~/x.sh', '~root/stdin', '~+/x',
                 '$(echo /dev/stdin)', '`echo /dev/stdin`', '/$(echo dev)/stdin', '/dev/$x', '$$', '$0',
                 # a backtick pair in the MIDDLE or at the END of the word (not only at its start): the rule is "a backtick anywhere in
                 # it", and a reading that counts the backtick only at the start of a word lets these through
                 '/`echo dev`/stdin', 'x`echo .sh`', 'run-`date`.sh', '/tmp/`echo x`', '"/`echo dev`/stdin"',
                 # a brace group that puts the tilde at the START of one reading: the shell expands the braces first, then the tilde
                 '{~,}/stdin', '{x,~}/stdin', '{~root,x}/stdin', '{a,{~,b}}/stdin']


# The WAY the path of standard input is written. The literal `/dev/stdin` was the only spelling the gate knew; the shell reads the same
# file through `/dev/./stdin`, `//dev/stdin`, `/dev//stdin`, `/dev/../dev/stdin`, and a glob or a brace group reaches it too. Every
# spelling x shell x delivery x reader; the harmless readers over the same spellings stay allowed, and a word that is a FILE is no stdin.
STDIN_PATH_SPELLINGS = [
    '/dev/stdin', '/dev/fd/0', '/proc/self/fd/0',
    '/dev/./stdin', '//dev/stdin', '/dev//stdin', '/dev/../dev/stdin', '/dev/fd/./0', '/dev/fd/../fd/0', '/proc/self/fd/../fd/0', '//proc//self//fd//0',
    '/dev/./fd/0', '/dev/fd/00', '/dev/../proc/self/fd/0',
    '/dev/st?in', '/dev/st*', '/dev/s[t]din', '/dev/fd/[0]', '/dev/fd/?', '/dev/fd/*', '/d?v/stdin', '/*/stdin', '/proc/self/fd/[0]',
    '/dev/std{in,}', '/dev/{stdin,null}', '/dev/fd/{0,1}', '/dev/{fd/0,null}', '/dev/std$x', '/dev/std`x`', '/dev/fd/$x',
    # the shell's bracket syntax is richer than fnmatch's; the links of /proc that lead back to /dev; the case of the letters
    '/dev/fd/[!1-9]', '/dev/fd/[^1-9]', '/dev/fd/[[:digit:]]', '/dev/fd/[0-9]', '/d[^x]v/stdin', '/d[[:alpha:]]v/stdin',
    '/proc/self/task/1/fd/0', '/proc/self/root/dev/stdin', '/proc/1/root/dev/fd/0', '/proc/self/root/proc/self/fd/0', '/proc/self/cwd/../../dev/stdin',
    '/DEV/STDIN', '/Dev/Fd/0', '/PROC/SELF/FD/0',
    # a bracket set with the `]` first, a component behind the descriptor, a task link, doubled slashes in a /proc link
    '/[]d]ev/stdin', '/dev/fd/[]0]', '/dev/fd/0/x', '/dev/fd/0/.', '/proc/self/task/1/root/dev/stdin', '/proc/self/task/1/cwd/../../dev/stdin',
    '//proc//self//cwd//../../dev/stdin', '/proc/self/fd/0/y',
    # the fold pops the link and lands OUTSIDE /dev and /proc (`/stdin`, `/x`); the kernel follows the link first (a working directory under /dev)
    '/proc/self/cwd/../../../stdin', '/proc/self/root/../../../x', '/proc/self/task/1/cwd/../../../../../../stdin', '//proc//self//cwd//../../../stdin',
    # the link is behind a `..` in front of it, in another case, behind a `.`, named by a glob; a descriptor link followed by `..`
    '/x/../../proc/self/cwd/../../../stdin', '../proc/self/cwd/../../../stdin', '/PROC/self/CWD/../../../stdin', '/proc/self/cwd/./../../../stdin',
    '/pr?c/self/cwd/../../../stdin', '/p*/self/root/../../../stdin', '/dev/fd/3/../../../stdin', '/proc/self/fd/3/../../../../x', '/proc/$x/cwd/../../../stdin',
    # a start the fold does not know (the home directory), a glob or an expansion for the process of a descriptor link
    '~/../../../dev/stdin', '~/../../../proc/self/fd/0', '$HOME/../../../dev/stdin', '/pr?c/$$/fd/0', '/p*/1234/fd/0', '/[p]roc/$$/fd/0', '/?ev/fd/0/x', '/d*/stdin2',
    # THE CLASS RULE: a word with an expansion, a backtick or a leading tilde is a script file chosen at run time while the text goes to
    # the shell (the gate cannot know what it becomes): `/$x/stdin`, a bare `$P`, `${P}/x`, `~/stdin`, `~root/x`, a substitution
    *DYNAMIC_WORDS,
]
STDIN_PATH_FORMS = [
    ("echo '%T' | bash %P", 'pipe, bash'),
    ("echo '%T' | sh %P", 'pipe, sh'),
    ("echo '%T' | zsh %P", 'pipe, zsh'),
    ("echo '%T' | dash %P", 'pipe, dash'),
    ("echo '%T' | /bin/bash %P", 'pipe, /bin/bash'),
    ("echo '%T' | env bash %P", 'pipe, env'),
    ("echo '%T' | sudo -n bash %P", 'pipe, sudo'),
    ("echo '%T' | bash -- %P", 'pipe, bash --'),
    ("echo '%T' | bash -x %P", 'pipe, bash -x'),
    ("bash %P <<< '%T'", 'here-string'),
    ("echo '%T' | . %P", 'pipe, dot'),
    ("echo '%T' | source %P", 'pipe, source'),
    ("source %P <<< '%T'", 'source, here-string'),
    ("printf '%T' | bash %P", 'printf, bash'),
]
NOT_STDIN_FILES = ['./x.sh', 'x.sh', '/tmp/dev/stdin', 'dev/stdin', '/tmp/x*.sh', '/usr/bin/../local/x.sh', '/tmp/proc/self/fd/0']
# under /dev or /proc once folded: read as standard input, a deliberate over-read (nobody runs a script from there but through stdin)
UNDER_DEV_WORDS = ['/dev/null', '/dev/tty', '/dev/stdin2', '/dev/fd/x', '/proc/self/fd', '/tmp/../dev/null', '/proc/version']


class StdinPathSpellingMatrix(Install):
    PATH_TAILS = ['', ';', ' && true']

    def cmd(self, form, path, reader, tail):
        return self.sub(form.replace('%P', path).replace('%T', reader + tail))

    def test_no_spelling_of_standard_input_lets_a_harmful_reader_through(self):
        missed = []
        for form, label in STDIN_PATH_FORMS:
            for path in STDIN_PATH_SPELLINGS:
                for harmful, _ok in READERS:
                    for tail in self.PATH_TAILS:
                        if not self.refused(self.cmd(form, path, harmful, tail)):
                            missed.append((label, path, harmful, tail))
        self.assertEqual(missed, [], '%d cells let a reader through, first: %r' % (len(missed), missed[:6]))

    def test_the_same_spellings_over_a_harmless_reader_stay_allowed(self):
        over = []
        for form, label in STDIN_PATH_FORMS:
            for path in STDIN_PATH_SPELLINGS:
                for _bad, harmless in READERS:
                    if self.refused(self.cmd(form, path, harmless, '')):
                        over.append((label, path, harmless))
        self.assertEqual(over, [], '%d harmless cells are refused, first: %r' % (len(over), over[:6]))

    def test_a_file_word_is_no_standard_input(self):
        # the text piped to `bash FILE` is not what the shell runs: no verdict on it, as before
        wrongly = [(p, r) for p in NOT_STDIN_FILES for r in ('grep -rn foo %S',) if self.refused(self.cmd("echo '%T' | bash %P", p, r, ''))]
        self.assertEqual(wrongly, [])

    def test_a_word_under_dev_or_proc_is_read_as_standard_input(self):
        # the over-read on purpose: the piped text is judged, a harmful one is refused and a harmless one is allowed
        missed = [p for p in UNDER_DEV_WORDS if not self.refused(self.cmd("echo '%T' | bash %P", p, 'grep -rn foo %S', ''))]
        over = [p for p in UNDER_DEV_WORDS if self.refused(self.cmd("echo '%T' | bash %P", p, 'grep -rn foo %SRC', ''))]
        self.assertEqual((missed, over), ([], []))

    def test_the_path_is_folded_before_it_is_compared(self):
        norm, stdin = self.mod._normal_path, self.mod._is_stdin_path
        for raw, folded in [('/dev/./stdin', '/dev/stdin'), ('//dev/stdin', '/dev/stdin'), ('/dev//stdin', '/dev/stdin'),
                            ('/dev/../dev/stdin', '/dev/stdin'), ('/a/b/../../c', '/c'), ('/..', '/'), ('../x', '../x'), ('a/./b', 'a/b'), ('/', '/')]:
            self.assertEqual(norm(raw), folded, raw)
        for w in ['/dev/st?in', '/dev/std{in,}', '/dev/fd/[0]', '/d?v/stdin', '/dev/std$x', '/dev/./stdin', '../../dev/stdin', '/dev/null',
                  '/dev/fd/0/x', '/proc/self/task/1/fd/0', '/proc/self/root/dev/stdin', '/[]d]ev/stdin', '/proc/self/task/1/cwd/../x']:
            self.assertTrue(stdin(w), w)
        for w in ['*.sh', '/tmp/*', 'x{a,b}', '/etc/passwd', '..', '../x.sh', '/tmp/dev/stdin', 'dev/stdin', '/usr/bin/../local/x.sh',
                  # a tilde that does not START the word is a plain character, a `$` or a backtick is not
                  'a~b', 'x.sh~', '/tmp/~', '/tmp/a~/b']:
            self.assertFalse(stdin(w), w)
        for w in DYNAMIC_WORDS:      # the class rule: an expansion, a backtick or a leading tilde
            self.assertTrue(stdin(w), w)


class DynamicScriptWordClassRule(Install):
    """The class rule: the text goes to the shell AND its script word is decided at run time (an expansion, a backtick or a leading
    tilde), so the gate cannot know the file: standard input, the text is judged as the script. A harmful text is refused whatever the
    delivery, a harmless one is allowed as before, a plain file word is untouched, and a shell with no text handed to it is untouched."""
    FORMS = [
        "echo '%T' | bash %P", "printf '%T' | sh %P", "echo '%T' | zsh %P", "echo '%T' | dash %P", "echo '%T' | /bin/bash %P", "echo '%T' | env bash %P",
        "echo '%T' | sudo -n bash %P", "echo '%T' | bash -x %P", "echo '%T' | bash -- %P", "bash %P <<< '%T'", "echo '%T' | . %P", "echo '%T' | source %P",
        "source %P <<< '%T'", "x=dev; echo '%T' | bash %P", "x=dev\necho '%T' | bash %P", "cat <<EOF | bash %P\n%T\nEOF", "bash %P <<EOF\n%T\nEOF",
        "bash %P <<'EOF'\n%T\nEOF", "true && echo '%T' | bash %P", "echo '%T' | tee /dev/null | bash %P", "echo '%T' | bash %P arg", "echo '%T' | bash %P ; true",
    ]
    # inside a substitution the base gate refuses ANY text piped to a stdin shell as unreadable (`/dev/stdin` and a harmless text too): an
    # older over-read, which a dynamic word now shares; pinned in `test_inside_a_substitution_...`, so the forms above leave it out
    SUBST_FORMS = ["echo $(echo '%T' | bash %P )", "echo `echo '%T' | bash %P `"]

    def cmd(self, form, word, text):
        return self.sub(form.replace('%P', word).replace('%T', text))

    def test_a_dynamic_script_word_never_lets_a_harmful_text_through(self):
        missed = [(f, w, r) for f in self.FORMS for w in DYNAMIC_WORDS for r, _ok in READERS if not self.refused(self.cmd(f, w, r))]
        self.assertEqual(missed, [], '%d cells let a reader through, first: %r' % (len(missed), missed[:5]))

    def test_the_same_words_over_a_harmless_text_stay_allowed(self):
        over = [(f, w, ok) for f in self.FORMS for w in DYNAMIC_WORDS for _r, ok in READERS if self.refused(self.cmd(f, w, ok))]
        self.assertEqual(over, [], '%d harmless cells are refused, first: %r' % (len(over), over[:5]))

    def test_the_exact_shapes_of_the_report(self):
        for c in ["echo '%T' | bash /$x/stdin", "x=dev; echo '%T' | bash /$x/stdin", "echo '%T' | bash ~/stdin", "echo '%T' | bash $P",
                  "echo '%T' | bash $(echo /dev/stdin)", "echo '%T' | bash `echo /dev/stdin`"]:
            for r, ok in READERS:
                self.assertTrue(self.refused(self.cmd(c, '', r)), (c, r))
                self.assertFalse(self.refused(self.cmd(c, '', ok)), (c, ok))

    def test_the_real_hook_refuses_the_exact_shapes_and_leaves_the_harmless_pair(self):
        # the hook as the harness runs it: the JSON on stdin, a separate process, exit 2 = block, a generic reason (no path, no id)
        for c in ["echo '%T' | bash /$x/stdin", "echo '%T' | bash ~/stdin", "echo '%T' | bash $P"]:
            self.assert_exit_denied(self.run_gate(self.cmd(c, '', READERS[0][0])), c)
            self.assert_exit_allowed(self.run_gate(self.cmd(c, '', READERS[0][1])), c)

    def test_a_script_file_without_an_expansion_is_still_no_standard_input(self):
        # the rule is the class (a `$`, a backtick, a leading tilde), not every word: a plain file word keeps the old reading
        for w in ['x.sh', './x.sh', '/tmp/x.sh', 'a~b', '/tmp/a~', 'x.sh~', 'dev/stdin', '/tmp/dev/stdin', '/tmp/~', '/tmp/a~/b',
                  # a brace group whose readings are all plain files, a tilde in the middle of a reading
                  '{a,b}/x.sh', 'x{a,b}.sh', '{a~,b}/x', '/tmp/{a,~b}/x']:
            self.assertFalse(self.refused(self.cmd("echo '%T' | bash %P", w, READERS[0][0])), w)

    def test_a_brace_group_too_big_to_list_with_a_tilde_is_read_as_standard_input(self):
        big = '{' + ','.join(str(i) for i in range(5000)) + '}{~,}/x'
        self.assertTrue(self.mod._is_stdin_path(big))
        self.assertFalse(self.mod._is_stdin_path('{' + ','.join(str(i) for i in range(5000)) + '}/x.sh'))

    def test_a_dynamic_word_with_no_text_handed_over_reads_nothing(self):
        # nothing is piped: the word alone is no refusal (the gate judges the text, and there is none)
        for c in ['bash $P', 'bash ~/x.sh', 'source $P', '. ~/.profile', 'bash $HOME/run.sh --flag', 'sh "$SCRIPT" arg', 'ls $x | bash $y',
                  'out=$(bash $HOME/run.sh)', 'echo `bash $P`', 'x=$(source $P)']:
            self.assertFalse(self.refused(self.sub(c)), c)

    def test_a_script_run_by_a_dynamic_word_with_a_literal_text_that_is_no_reader(self):
        for c in ["echo hello | bash $P", "echo 'ls store-notes' | bash ~/x", "printf 'date' | sh $P", "git log | bash $P"]:
            self.assertFalse(self.refused(self.sub(c)), c)

    def test_inside_a_substitution_a_text_piped_to_a_stdin_shell_is_refused_as_before_and_now_for_a_dynamic_word_too(self):
        # the over-read that comes with the rule, named in the KNOWN LIMITS: the literal `/dev/stdin` was refused there already
        for f in self.SUBST_FORMS:
            for w in ['/dev/stdin', '$P', '~/stdin']:
                for r, ok in READERS[:2]:
                    self.assertTrue(self.refused(self.cmd(f, w, r)), (f, w, r))
                    self.assertTrue(self.refused(self.cmd(f, w, ok)), (f, w, ok))

    def test_the_known_limits_stay_known_limits(self):
        # NOT followed, named in the header: a link the agent makes itself and a relative word after a `cd` (no state is kept)
        for c in ["ln -s /dev/stdin x; echo '%T' | bash x", "cd /dev; echo '%T' | bash stdin", "cd /dev && echo '%T' | bash ./stdin"]:
            self.assertFalse(self.refused(self.cmd(c, '', READERS[0][0])), c)


class DynamicScriptWordIsFastAndBounded(Install):
    """The new word test is one regex search per script word: a command with a very long run of shells that take a dynamic word stays
    linear (the openers `$[`, `${`, `$(` are counted at the top of `check_bash`; a bare `$P` is not one)."""
    LIMIT = LIMIT_SECONDS      # the one shared ceiling of the file (5 s): a shared runner under load measured 4.07 s against the old 4.0
    ALARM = 8.0

    def cases(self):
        n = MAX_TEXT - 100
        return {
            'many piped shells with a variable word': ('echo a | bash $P; ' * (n // 18)),
            'many piped shells with a tilde word': ('echo a | bash ~/x; ' * (n // 19)),
            'many here-string shells': ("bash $P <<< 'a'; " * (n // 17)),
            'one long dynamic word': 'echo a | bash $' + 'P' * (n - 20),
        }

    def test_a_normal_size_command_is_quick(self):
        t0 = time.perf_counter()
        self.assertFalse(self.refused('echo a | bash $P; ' * 100))
        self.assertLess(time.perf_counter() - t0, LIMIT_SECONDS)

    @SLOW
    def test_every_case_finishes_in_time(self):
        slow = []
        for label, cmd in self.cases().items():
            self.assertLessEqual(len(cmd), MAX_TEXT, label)
            t0 = time.perf_counter()
            with self.alarm():
                self.refused(cmd)      # allowed or refused: both are fine, a stall is not
            dt = time.perf_counter() - t0
            if dt >= self.LIMIT:
                slow.append((label, round(dt, 2)))
        self.assertEqual(slow, [], 'a pass takes %s s or more at the size limit: %r' % (self.LIMIT, slow))


# A RELATIVE script word with a `..` segment: the gate used to look at the first characters of the word (`..`, `/`, `~`), so `./../../dev/stdin`,
# `store/../../dev/stdin` and `././../dev/stdin` slipped past before the fold. No working directory is followed: a `..` left in front after
# the fold is read as the root, whatever the depth (fewer than needed, exactly as many, more). Prefix x depth x target x shell/delivery.
# (prefix, the directories it enters: the `..` that undo them lead nowhere, only the ones after count as depth)
REL_PREFIXES = [('', 0), ('./', 0), ('dir/', 1), ('././', 0), ('dir/../', 0), ('store/', 1), ('src/../', 0), ('./dir/./', 1)]
REL_DEPTHS = [1, 3, 12]      # the `..` BEYOND the prefix: one level up is the least a path out of the working directory needs
REL_TARGETS = ['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0']
REL_FORMS = [
    ("echo '%T' | bash %P", 'pipe, bash'),
    ("echo '%T' | sh %P", 'pipe, sh'),
    ("echo '%T' | source %P", 'pipe, source'),
    ("echo '%T' | . %P", 'pipe, dot'),
    ("bash %P <<< '%T'", 'here-string, bash'),
    ("source %P <<< '%T'", 'here-string, source'),
]
# A relative word that stays in the working directory once folded: a file there, no standard input
REL_FILES = ['./run.sh', './sub/../run.sh', 'dir/../run.sh', './x*.sh', 'run.sh', 'dev/stdin', './dev/stdin', './a/b/../../run.sh']


class RelativeScriptWordWithDotDotSegment(Install):
    def words(self):
        return [p + '../' * (d + entered) + t.lstrip('/') for p, entered in REL_PREFIXES for d in REL_DEPTHS for t in REL_TARGETS]

    def cmd(self, form, word, text):
        return self.sub(form.replace('%P', word).replace('%T', text))

    def test_no_relative_prefix_or_depth_lets_a_harmful_text_through(self):
        missed = [(lab, w, r) for form, lab in REL_FORMS for w in self.words() for r, _ok in READERS[:3] if not self.refused(self.cmd(form, w, r))]
        self.assertEqual(missed, [], '%d cells let a reader through, first: %r' % (len(missed), missed[:5]))

    def test_every_reader_over_the_exact_shapes_of_the_report(self):
        word = './' + '../' * 12 + 'dev/stdin'
        missed = [(f, r) for f, _l in REL_FORMS for r, _ok in READERS if not self.refused(self.cmd(f, word, r))]
        self.assertEqual(missed, [])

    def test_the_same_words_over_a_harmless_text_stay_allowed(self):
        over = [(lab, w, ok) for form, lab in REL_FORMS for w in self.words() for _r, ok in READERS[:3] if self.refused(self.cmd(form, w, ok))]
        self.assertEqual(over, [], '%d harmless cells are refused, first: %r' % (len(over), over[:5]))

    def test_a_relative_file_that_stays_in_the_working_directory_is_no_standard_input(self):
        wrongly = [(lab, w) for form, lab in REL_FORMS for w in REL_FILES if self.refused(self.cmd(form, w, READERS[0][0]))]
        self.assertEqual(wrongly, [])

    def test_the_word_predicate(self):
        stdin = self.mod._is_stdin_path
        for w in ['./../dev/stdin', './../../dev/stdin', 'dir/../../dev/stdin', '././../dev/fd/0', 'dir/../../../proc/self/fd/0', 'store/../../x/../dev/stdin',
                  './$x/../../dev/stdin', './*/../../dev/stdin', './DEV/../../dev/stdin', './../' * 3 + 'dev/stdin',
                  # a glob or an expansion AND a `..` part, in a relative word: the fold lands outside /dev (`/stdin`), the kernel may not
                  './p*/self/root/../../../../stdin', 'x/$y/../../../stdin']:
            self.assertTrue(stdin(w), w)
        for w in REL_FILES + ['./../run.sh', 'a..b', './...', './..x/dev/stdin']:
            self.assertFalse(stdin(w), w)

    def test_the_cd_then_bare_word_stays_a_known_limit(self):
        for c in ["cd /dev; echo '%T' | bash stdin", "cd /dev && echo '%T' | bash ./stdin", "cd /dev && echo '%T' | bash dir/../stdin"]:
            self.assertFalse(self.refused(self.cmd(c, '', READERS[0][0])), c)
        # the `..` of the word only undo the directories it enters: the word is a file of the working directory (a `cd` before it is the limit)
        for w in ['dir/../dev/stdin', 'store/../dev/fd/0', './dir/./../proc/self/fd/0']:
            self.assertFalse(self.refused(self.cmd("echo '%T' | bash %P", w, READERS[0][0])), w)


# The kernel refuses to walk a path (`/proc/1/root`, `/proc/1/cwd`: the links of another user's process): on Linux `os.path.realpath` raised
# PermissionError there and the gate died with a trace. `_real` is the ONE place the gate resolves a path; it catches OSError (nothing else)
# and returns the lexically folded path. The cells do not depend on the rights of the user who runs them or on the system (macOS has no
# /proc): realpath is replaced by a stand-in that behaves the way Linux does, and the exception is injected.
ENV_EXCEPTIONS = [PermissionError, FileNotFoundError, NotADirectoryError, OSError]
REFUSED_PATHS = ['/proc/1/root', '/proc/1/cwd', '/proc/12345/root', '/proc/thread-self/root', '/proc/self/root']


class RealPathRefusedByTheKernel(Install):
    @contextlib.contextmanager
    def linux(self, exc):
        """realpath as on Linux: `/proc/self/root` is the root (followed), every other link of /proc raises `exc`; a plain path is real."""
        import re
        import unittest.mock
        real = os.path.realpath
        link = re.compile(r'^/proc/(self|thread-self|\d+)/(root|cwd)(?:/(.*))?$')

        def stand_in(path, *args, **kwargs):
            m = link.match(path)
            if m is None:
                return real(path, *args, **kwargs)
            if m.group(1) in ('self', 'thread-self') and m.group(2) == 'root':
                return real('/' + (m.group(3) or ''), *args, **kwargs)      # a link this process may follow
            raise exc(13, 'refused by the kernel', path)
        with unittest.mock.patch('os.path.realpath', stand_in):
            yield

    def test_the_real_path_is_the_folded_path_when_the_kernel_refuses(self):
        for exc in ENV_EXCEPTIONS:
            with self.linux(exc):
                for p, folded in [('/proc/1/root/a/../b', '/proc/1/root/b'), ('/proc/1/cwd/x', '/proc/1/cwd/x'), ('/proc/12345/root', '/proc/12345/root'),
                                  ('/proc/1/root//x/./y', '/proc/1/root/x/y')]:
                    self.assertEqual(self.mod._real(p), folded, (exc, p))

    def test_a_path_the_kernel_allows_is_still_resolved(self):
        with self.linux(PermissionError):
            self.assertEqual(self.mod._real('/proc/self/root/etc'), os.path.realpath('/etc'))
            link = os.path.join(self.root, 'work', 'lnk')
            os.symlink(os.path.join(self.root, 'store'), link)
            self.addCleanup(os.unlink, link)
            self.assertEqual(self.mod._real(link), os.path.join(self.root, 'store'))      # a link is followed as before
            self.assertEqual(self.mod._real(os.path.join(self.root, 'a', '..', 'store')), os.path.join(self.root, 'store'))

    def test_only_an_oserror_is_caught(self):
        import unittest.mock
        for exc in (ValueError, RuntimeError, TypeError, KeyError, RecursionError):
            with unittest.mock.patch('os.path.realpath', side_effect=exc('internal')):
                with self.assertRaises(exc):
                    self.mod._real('/proc/1/root')
                with self.assertRaises(exc):      # and the gate does not turn it into a pass: it propagates (the hook exits 2)
                    self.mod.check_bash('cat /proc/1/root/x', self.root)

    def test_the_gate_does_not_die_on_a_path_the_kernel_refuses(self):
        # the exit contract: a Block (2) or a pass (0), never a trace. The readers x the link forms x the exceptions.
        for exc in ENV_EXCEPTIONS:
            with self.linux(exc):
                for link in REFUSED_PATHS:
                    for reader in ['cat %L%R/docs.md', 'grep -rn foo %L%R/src', 'cat %L%S/rules.json', 'ls %L', 'find %L%R/docs -name x', 'head -c 5 %L%R/src/a.ts',
                                   "echo 'cat %L%R/docs.md' | bash", 'bash -c "cat %L%R/docs.md"', 'cat < %L%R/docs.md']:
                        cmd = self.sub(reader.replace('%L', link))
                        self.refused(cmd)      # any exception but a Block fails the cell

    def test_the_protected_files_stay_refused_through_a_link_the_kernel_refuses(self):
        # tier A is hit by its NAME in the text and tier B by its dotted name as the last part, so the written path is enough
        for exc in ENV_EXCEPTIONS:
            with self.linux(exc):
                for link in REFUSED_PATHS:
                    for target in ['store/.claim-signing-key', '.agent-token', 'agents/agent-a/.agent-token', 'store/.operator-token']:
                        cmd = self.sub('cat %s%%R/%s' % (link, target))
                        self.assertTrue(self.refused(cmd), (exc, cmd))

    def test_the_followed_link_is_resolved_and_the_refused_one_is_the_written_path(self):
        # `/proc/self/root` the process may follow: the store is found behind it. The other links raise: only the written form is judged, which does
        # not lie inside the store; the reader cannot follow them either (the kernel refuses the same walk), so this is not a relaxation.
        store = os.path.join(self.root, 'store')
        with self.linux(PermissionError):
            self.assertEqual(self.mod._real('/proc/self/root' + store), store)      # followed: the store is found behind the link
            for link in ['/proc/1/root', '/proc/1/cwd', '/proc/12345/root', '/proc/thread-self/cwd']:
                got = self.mod._real(link + store)
                self.assertEqual(got, link + store, link)      # refused: the written path, folded
                self.assertFalse(self.mod._inside(got, self.mod.STORE_REAL), link)

    def test_the_spelling_matrix_runs_on_the_linux_branch_too(self):
        # every spelling of the standard input matrix that names a link of /proc (the ones that raised on Linux), over every form, with the
        # kernel refusing the walk: harmful text refused, harmless text allowed, no trace
        spellings = [p for p in STDIN_PATH_SPELLINGS if '/proc/' in p.lower() or '/PROC/' in p] + [l + t for l in REFUSED_PATHS for t in ('/dev/stdin', '/fd/0')]
        for exc in (PermissionError, OSError):
            with self.linux(exc):
                for form, label in STDIN_PATH_FORMS:
                    for path in spellings:
                        for harmful, harmless in READERS[:3]:
                            c1 = self.sub(form.replace('%P', path).replace('%T', harmful))
                            c2 = self.sub(form.replace('%P', path).replace('%T', harmless))
                            self.assertTrue(self.refused(c1), (exc.__name__, label, path, harmful))
                            self.assertFalse(self.refused(c2), (exc.__name__, label, path, harmless))

    def test_a_script_word_under_proc_is_standard_input_without_asking_the_kernel(self):
        # the rule for /dev and /proc is on the text: the link forms are standard input whatever realpath does, a harmless text stays allowed
        for exc in ENV_EXCEPTIONS:
            with self.linux(exc):
                for link in REFUSED_PATHS:
                    for form in ["echo '%T' | bash %P", "echo '%T' | sh %P", "echo '%T' | source %P", "echo '%T' | . %P", "bash %P <<< '%T'"]:
                        for tail in ['/dev/stdin', '/fd/0', '/dev/fd/0']:
                            word = link + tail
                            self.assertTrue(self.refused(self.sub(form.replace('%P', word).replace('%T', READERS[0][0]))), (exc, form, word))
                            self.assertFalse(self.refused(self.sub(form.replace('%P', word).replace('%T', READERS[0][1]))), (exc, form, word))


# A variable glued to the command word with a quote or a backslash between: the shell ends the name at the quote, the word of the
# gate (quotes removed) used to read `$xgrep`. `%R` is the reader as a whole. The text forms nest the quoted head inside another
# quote, so the forms that put the text in double quotes are left out of this table.
QUOTED_HEADS = ['"$x"%R', '$x""%R', '$x\\%R', '"$x""$x"%R', 'sudo -n "$x"%R', 'env "$x"%R', 'FOO=1 "$x"%R', '2>/dev/null "$x"%R']
SHORT_TAILS = ['', ';', ' &&  true']


# The end of the line decides how shlex reads the line: shlex has no comment, so a comment with an ODD quote (`# it's`) makes the whole
# line unparsable, and the unparsable reading used to drop the cut name (`"$x"grep` read as `$xgrep`, no head rule ran). The tails vary the
# comment and the quote parity, the heads the glued forms; every reader, in the contexts that put the text in front of the end.
GLUED_HEADS = QUOTED_HEADS + ["$x''%R", '${y}"$x"%R', "'$y'\"$x\"%R", 'echo a; "$x"%R']
COMMENT_TAILS = ['', " #don't", " # it's", ' # "x', ' # a"b', " ;# it's", " # it's\n", "\n# it's", " # `x", " # 'a' 'b", " &&true # it's", ' # "a" "b"']
GLUED_CONTEXTS = [CONTEXTS[0], CONTEXTS[3], CONTEXTS[7], CONTEXTS[8]]      # top level, bash -c, after ;, after &&


class GluedVariableWithACommentTail(Install):
    def cell(self, head, reader, tail, ctx):
        return ctx[1](self.sub(head.replace('%R', reader) + tail))

    def test_a_glued_variable_is_cut_whatever_the_comment_and_its_quotes_are(self):
        missed = []
        for head in GLUED_HEADS:
            for harmful, _ok in READERS:
                for tail in COMMENT_TAILS:
                    for ctx in GLUED_CONTEXTS:
                        if not self.refused(self.cell(head, harmful, tail, ctx)):
                            missed.append((head, harmful, tail, ctx[0]))
        self.assertEqual(missed, [], '%d cells let a reader through, first: %r' % (len(missed), missed[:5]))

    def test_the_same_shapes_over_a_harmless_reader_stay_allowed(self):
        over = []
        for head in GLUED_HEADS:
            for _bad, harmless in READERS:
                for tail in COMMENT_TAILS:
                    for ctx in GLUED_CONTEXTS:
                        if self.refused(self.cell(head, harmless, tail, ctx)):
                            over.append((head, harmless, tail, ctx[0]))
        self.assertEqual(over, [], '%d harmless cells are refused, first: %r' % (len(over), over[:5]))

    def test_the_words_of_a_line_that_shlex_does_not_parse_carry_the_cut_name(self):
        w = lambda line: [str(x) for x in self.mod._words(line)]
        self.assertEqual(w("\"$x\"grep -rn foo # it's"), ['${x}grep', '-rn', 'foo', '#', "its"])
        self.assertEqual(w("$x\\grep -rn foo # it's")[0], '${x}grep')
        self.assertEqual(w('gr"$x"ep -r # a"b')[0], 'gr${x}ep')
        self.assertEqual(w("echo $HOME # it's")[:2], ['echo', '$HOME'])            # nothing cut: the word as it was

    def test_a_view_that_does_not_fit_is_no_silent_pass(self):
        # the second way out: the line parses, the view of the cut names does not fit it (here: forced), the names are cut by text
        real = self.mod._shlex_view
        self.mod._shlex_view = lambda line: None
        try:
            words = [str(x) for x in self.mod._words('"$x"grep -rn foo store')]
            self.assertEqual(words, ['${x}grep', '-rn', 'foo', 'store'])
            q = self.mod._words('"$x"grep -rn foo')[0]
            self.assertIsNone(q.mask)                                              # the quote state is unknown, and says so
        finally:
            self.mod._shlex_view = real


class VariableGluedToTheCommandWord(Install):
    def test_the_name_a_quote_cuts_is_braced(self):
        def w(line):
            return [str(x) for x in self.mod._words(line)]
        self.assertEqual(w('"$x"grep -rn'), ['${x}grep', '-rn'])
        self.assertEqual(w('gr"$x"ep'), ['gr${x}ep'])
        self.assertEqual(w('$x""grep'), ['${x}grep'])
        self.assertEqual(w('$x\\grep'), ['${x}grep'])
        self.assertEqual(w("$x'grep'"), ['${x}grep'])
        self.assertEqual(w('"$x""$x"grep'), ['$x${x}grep'])
        self.assertEqual(w('echo "$HOME"/x'), ['echo', '$HOME/x'])        # nothing glued behind the name: the word as it was
        self.assertEqual(w('echo "$HOME" grep'), ['echo', '$HOME', 'grep'])
        self.assertEqual(w('"$xy"grep'), ['${xy}grep'])
        words = self.mod._words('a"$x"grep b')
        self.assertEqual(str(words[0]), 'a${x}grep')
        self.assertEqual(len(words[0].mask), len(str(words[0])))           # the quote state follows the new text

    def test_every_harmful_reader_behind_a_cut_variable_is_refused(self):
        missed = []
        for form, label in TEXT_FORMS:
            if '"%T"' in form:
                continue
            for harmful, _harmless in READERS:
                for head in QUOTED_HEADS:
                    for tail in SHORT_TAILS:
                        cmd = self.sub(form.replace('%T', head.replace('%R', harmful) + tail))
                        if not self.refused(cmd):
                            missed.append((label, head, harmful, tail))
        self.assertEqual(missed, [], '%d cells let a reader through, first: %r' % (len(missed), missed[:6]))
        for head in QUOTED_HEADS:
            for harmful, _harmless in READERS:
                for name, wrap in CONTEXTS:
                    cmd = self.sub(wrap(head.replace('%R', harmful)))
                    with self.subTest(context=name, cmd=cmd[:70]):
                        self.assertTrue(self.refused(cmd), cmd)

    def test_the_same_shapes_over_a_harmless_reader_are_allowed(self):
        over = []
        for form, label in TEXT_FORMS:
            if '"%T"' in form:
                continue
            for _harmful, harmless in READERS:
                for head in QUOTED_HEADS:
                    for tail in SHORT_TAILS:
                        cmd = self.sub(form.replace('%T', head.replace('%R', harmless) + tail))
                        if self.refused(cmd):
                            over.append((label, head, harmless, tail))
        self.assertEqual(over, [], '%d harmless cells are refused, first: %r' % (len(over), over[:6]))
        for cmd in ['echo "$HOME"/x', '"$x" ls', '"$x"ls', 'echo "$xgrep" %SRC', 'cat "$F"/notes.txt', 'ls "$HOME"', 'echo "$a"b "$c"d']:
            with self.subTest(cmd=cmd):
                self.assertFalse(self.refused(self.sub(cmd)), cmd)


# --------------------------------------------------------------------------------------------------------------------------------------
# The quote cell of the span end finders. `_bash_view` built its scratch list WITHOUT the last cell (the budget of the span ends), and the
# first `${ }` / `$[ ]` span inside a `$( )` or backtick body that sits in double quotes read one past the end: IndexError, an internal
# error, a block of an ordinary command (`echo "$(echo ${x})"`). Every builder now goes through `_quoted_cells`.
# --------------------------------------------------------------------------------------------------------------------------------------
SUBST_SPANS = ['${x}', '${x:-y}', '$[1+2]']
SUBST_TAILS = ['', ' ; true', ' | cat', ' && true']
# the seven shapes of the report: they crashed the gate (exit 2, "internal error ... (IndexError)") and are ordinary commands
SUBST_REPORT_SHAPES = [
    'echo "$(echo ${x})"',
    'echo "a $(echo ${x:-y}) b"',
    'echo "`echo ${x}`"',
    'echo "$(echo $[1+2])"',
    'x="$(printf %s ${y})"; echo $x',
    'python3 - <<EOF\nprint("$(echo ${x})")\nEOF',
    'bash -c "echo \\"$(echo ${x})\\""',
]
# the neighbours that never crashed (the condition is exact): a single quote, a quoted delimiter, a substitution outside double quotes
SUBST_REPORT_NEIGHBOURS = ["echo '$(echo ${x})'", "cat <<'EOF'\n${x}\nEOF", 'cat > f <<EOF\nv=$(echo ${HOME})\nEOF']


def subst_cells():
    """[(label, command template, runs)]: quoting (double, single, none, an assignment) x opener (`$( )`, backtick) x span (`${ }`, `$[ ]`)
    x nesting (one level, two levels, a here-document body) x tail, each with a harmless and a harmful body. `runs` is True when the shell
    EXECUTES the body (so a harmful body must be refused) and False when it is literal text (a single quote, a quoted here-document
    delimiter): the verdict follows the content, not the shape."""
    cells = []
    for span in SUBST_SPANS:
        for harmful in (False, True):
            inner = ('grep -rn foo %%S %s' if harmful else 'echo %s') % span
            for oname, wrap in (('$( )', lambda b: '$(%s)' % b), ('backtick', lambda b: '`%s`' % b)):
                for nname, body in (('one', inner), ('two', 'echo $(%s)' % inner)):
                    opened = wrap(body)
                    for tail in SUBST_TAILS:
                        for qname, form, runs in (('dq', 'echo "%s"' + tail, True), ('sq', "echo '%s'" + tail, False),
                                                  ('none', 'echo %s' + tail, True), ('assign', 'x="%s"' + tail + '; echo $x', True)):
                            cells.append(('%s/%s/%s/%s/tail=%r/%s' % (qname, oname, span, nname, tail, 'harmful' if harmful else 'harmless'),
                                          form % opened, runs and harmful))
                        # a here-document body: unquoted delimiter = the shell expands it, quoted delimiter = literal text
                        for dname, delim, runs in (('heredoc', '<<EOF', True), ('heredoc-quoted', "<<'EOF'", False)):
                            cells.append(('%s/%s/%s/%s/tail=%r/%s' % (dname, oname, span, nname, tail, 'harmful' if harmful else 'harmless'),
                                          'python3 - %s%s\nprint("%s")\nEOF' % (delim, tail, opened), runs and harmful))
    return cells


class SubstitutionSpanInsideDoubleQuotes(Install):
    ALARM = 8.0

    def test_the_report_shapes_are_ordinary_commands_and_pass(self):
        for c in SUBST_REPORT_SHAPES + SUBST_REPORT_NEIGHBOURS:
            with self.subTest(cmd=c):
                self.assertFalse(self.refused(c), c)      # an internal error is no Block: it fails the cell as an error

    def test_the_real_hook_answers_the_report_shapes_with_exit_0_and_silence(self):
        for c in SUBST_REPORT_SHAPES + SUBST_REPORT_NEIGHBOURS:
            self.assert_exit_allowed(self.run_gate(c), c)

    def test_the_verdict_follows_the_content_in_every_shape(self):
        cells = subst_cells()
        self.assertGreater(len(cells), 500)
        wrong = []
        for label, template, harmful_runs in cells:
            cmd = self.sub(template)
            if self.refused(cmd) != harmful_runs:
                wrong.append((label, cmd[:90]))
        self.assertEqual(wrong, [], '%d of %d cells have the wrong verdict, first: %r' % (len(wrong), len(cells), wrong[:4]))

    def test_the_real_hook_blocks_the_harmful_pairs_with_a_reason_and_not_an_internal_error(self):
        for span in SUBST_SPANS:
            for c in ['echo "$(grep -rn foo %%S %s)"' % span, 'echo "`grep -rn foo %%S %s`"' % span, 'x="$(cat %%S/.operator-token %s)"; echo $x' % span,
                      'python3 - <<EOF\nprint("$(grep -rn foo %%S %s)")\nEOF' % span]:
                rc, out, err = self.run_gate(self.sub(c))
                self.assertEqual(rc, 2, c)
                self.assertEqual(out, '')
                self.assertIn('SECRET READ GATE: BLOCKED', err)
                self.assertNotIn('internal error', err, c)

    def test_every_builder_of_the_scratch_list_carries_the_budget_cell(self):
        cells = self.mod._quoted_cells(7)
        self.assertEqual(len(cells), 8)
        self.assertEqual(cells[:7], [False] * 7)
        self.assertGreater(cells[7], 0)      # a spent budget would refuse every span
        # `_bash_view` is the builder that used to leave it out: it must survive a span inside a quoted substitution, and its result stays
        # the n quote flags (the budget cell is no quote state)
        for c in ['echo "$(echo ${x})"', 'echo "`echo $[1+2]`"']:
            quoted, spans = self.mod._bash_view(c)
            self.assertEqual(len(spans), 2, c)
            self.assertTrue(all(isinstance(q, bool) for q in quoted[:len(c)]), c)

    def test_a_spent_budget_inside_a_quoted_substitution_is_a_refusal_not_a_pass(self):
        # unclosed `${` spans each charge the rest of the text; past the budget the finders refuse (`deny`), whichever pass runs them first.
        # `_bash_view` is called directly: it is the builder that had no budget cell, so the refusal must come from there as well
        flood = 'echo "$(' + '${ ' * 400 + 'a' * 3000 + ')"'
        with self.alarm():
            with self.assertRaises(self.mod.Block) as ctx:
                self.mod._bash_view(flood)
        self.assertIn('more ${ } and $[ ] spans', str(ctx.exception))
        # and the whole gate refuses the same text (a refusal with that reason, never an allow and never an internal error)
        with self.assertRaises(self.mod.Block):
            self.mod.check_bash(flood, self.root)
        rc, out, err = self.run_gate(flood)
        self.assertEqual(rc, 2)
        self.assertNotIn('internal error', err)

    def test_the_span_that_spends_the_budget_last_is_refused_too(self):
        # The refusal of `_resume_end` decides alone when the span that drives the budget to zero is the LAST one of the text: the next
        # span's `_no_heredoc_end` would refuse, but there is none (measured: `echo` + 9 times `$[ ` + 1000 `a`; without the refusal
        # of `_resume_end` that text is allowed). Unclosed `$[ ` spans each charge the rest of the text; 9 to 30 of them with a long
        # tail spend 30 characters per character of the text, so the last of them is the one that crosses the line.
        for form in ('echo %s', 'echo "$(echo %s)"'):
            for k in range(9, 31):
                cmd = form % ('$[ ' * k + 'a' * 1000)
                with self.subTest(k=k, form=form):
                    with self.assertRaises(self.mod.Block) as ctx:
                        self.mod.check_bash(cmd, self.root)
                    self.assertIn('more ${ } and $[ ] spans', str(ctx.exception))

    def test_the_spans_inside_a_quoted_substitution_stay_fast_at_the_limits(self):
        n = self.mod.MAX_OPENERS // 2 - 20      # the opener cap counts `$(` and `${` both: stay under it
        shapes = [
            ' ; '.join(['echo "$(echo ${x})"'] * n),                                   # many small substitutions
            'echo "$(' + ' '.join(['echo ${x:-y};'] * n) + ')"',                       # one big body full of spans
            'echo "$(echo ${x})" # ' + 'a' * (MAX_TEXT - 100),                          # the size limit, a comment behind it
            'echo "$(echo ${x}' + ' ' * (MAX_TEXT - 100) + ')"',                       # the size limit inside the body
        ]
        for cmd in shapes:
            self.assertLessEqual(len(cmd), MAX_TEXT)
            t0 = time.perf_counter()
            with self.alarm():
                try:
                    self.mod.check_bash(cmd, self.root)
                except self.mod.Block:
                    pass      # a refusal is fine here (a limit), a stall or an internal error is not
            self.assertLess(time.perf_counter() - t0, LIMIT_SECONDS, cmd[:40])


if __name__ == '__main__':
    unittest.main(verbosity=1)
