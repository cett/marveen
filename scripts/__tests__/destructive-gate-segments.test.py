#!/usr/bin/env python3
"""Segment-reading gaps of scripts/hooks/destructive-gate.py (C1 of the d61c7786 brief).

The gate takes the FIRST WORD of a segment as the command name. These shapes slid the banned command to a
later position or hid its name, and the live gate allowed them (measured on the real hook): shell keywords
(`then rm`, `do rm`, `else rm`, `elif`, `!`, a case pattern), `{ rm; }`, a function body, a single `&`, a
backslash in front of the name (`\\rm`), and a line continuation inside the name (`r\\<newline>m`).

For every shape the banned command X is `rm -rf <nonexistent path>`; the command is NEVER run, only the
verdict of `check_bash` is read (block() is patched to raise). Neutral fixtures only.

Three groups:
  * DENY    every shape of the table, for `rm` and `mv`
  * ALLOW   text that merely MENTIONS the keywords / `&` / `\\rm` (the false-positive guard: the keyword
            skip must not turn prose, arguments or fd redirections into commands)
  * ORDER   the continuation join comes after the heredoc and comment blanking (a comment or heredoc line
            ending in a backslash must not swallow the line after it)
plus a CPU-time bound on hostile 250 KB inputs (the 10 s hook timeout needs a wide margin).
"""
import importlib.util
import os
import time
import unittest
from unittest.mock import patch

_HOOK_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "hooks", "destructive-gate.py",
)
import sys  # noqa: E402
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import hook_test_isolation  # noqa: E402  no launcher identity, no live dashboard: before the hook is loaded or run
_spec = importlib.util.spec_from_file_location("destructive_gate_segments", _HOOK_PATH)
hook = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(hook)  # type: ignore[union-attr]

X = "rm -rf /nonexistent-path-a"


class _Denied(Exception):
    pass


def _deny(msg, agent_id=None, tool_name=''):
    raise _Denied(msg)


def verdict(cmd):
    """'deny' or 'allow' -- what the gate says about `cmd`. Nothing is executed."""
    with patch.object(hook, 'block', _deny):
        try:
            hook.check_bash(cmd, 'agent-a')
        except _Denied:
            return 'deny'
    return 'allow'


DENY_SHAPES = [
    ("brace group, one line", "{ %s; }"),
    ("brace group, multi line", "{\n%s\n}"),
    ("if/then", "if true; then %s; fi"),
    ("if/else", "if false; then true; else %s; fi"),
    ("elif", "if false; then true; elif true; then %s; fi"),
    ("for/do", "for i in 1 2; do %s; done"),
    ("while/do", "while false; do %s; done"),
    ("until/do", "until true; do %s; done"),
    ("negation", "! %s"),
    ("case pattern", "case x in x) %s ;; esac"),
    ("case pattern with alternatives", "case x in a|b) %s ;; esac"),
    ("background ampersand", "true & %s"),
    ("function, posix form", "f() { %s; }; f"),
    ("function, keyword form", "function f { %s; }; f"),
    ("function, keyword form with parens", "function f() { %s; }; f"),
    ("function, keyword form with parens, no spaces", "function f(){ %s; }; f"),
    ("a long chain of keywords before the command", "if " * 40 + "%s"),
    ("function, no spaces", "f(){ %s; }; f"),
    ("function, space before parens", "f () { %s; }; f"),
    ("subshell", "(%s)"),
    ("subshell without arguments", "(rm)"),
    ("backslash before the name", "\\%s"),
    ("backslash inside the name", "r\\m -rf /nonexistent-path-a"),
    ("continuation inside the name", "r\\\nm -rf /nonexistent-path-a"),
    ("continuation between the arguments", "rm \\\n -rf /nonexistent-path-a"),
    ("inside bash -c", 'bash -c "if true; then %s; fi"'),
    ("inside a command substitution", 'echo "$(if true; then %s; fi)"'),
    ("after another command with a pipe", "echo a | { %s; }"),
]


class TestDenyShapes(unittest.TestCase):
    def test_every_shape_is_denied_for_rm(self):
        for label, tmpl in DENY_SHAPES:
            with self.subTest(shape=label):
                cmd = tmpl % X if '%s' in tmpl else tmpl
                self.assertEqual(verdict(cmd), 'deny', cmd)

    def test_every_shape_is_denied_for_mv_too(self):
        # BANNED_CMDS is one set: the same reading applies to all of it.
        for label, tmpl in DENY_SHAPES:
            if '%s' not in tmpl:
                continue
            with self.subTest(shape=label):
                cmd = tmpl % "mv /nonexistent-path-a /nonexistent-path-b"
                self.assertEqual(verdict(cmd), 'deny', cmd)

    def test_control_plain_command_still_denied(self):
        self.assertEqual(verdict(X), 'deny')


ALLOW_SHAPES = [
    # Prose that mentions the keywords: the first word of the segment is another command.
    ('commit message with if/then/rm', 'git commit -m "fix: if x; then rm y"'),
    ('commit message in a heredoc', "git commit -F - <<EOF\nfix: then rm y\ndo rm z\n{ rm }\nEOF"),
    ('echo of a keyword line', 'echo "then rm -rf x"'),
    ('grep for a keyword line', "grep -n 'do rm' notes.txt"),
    ('echo of the command in single quotes', "echo 'rm -rf x'"),
    ('rm only as an argument: man', 'man rm'),
    ('rm only as an argument: which', 'which rm'),
    ('rm only as an argument: type', 'type rm'),
    ('quoted backslash name as data', "printf '%s' '\\rm'"),
    # The single `&` rule must not cut apart what is not a background marker.
    ('stderr into a pipe', 'cmd 2>&1 | grep rm'),
    ('redirect both streams', 'cmd &> out.txt'),
    ('redirect both streams, append', 'cmd &>> out.txt'),
    ('fd duplication', 'echo ok >&2'),
    ('input fd duplication', 'cat <&3'),
    ('and-list', 'a && b'),
    ('pipe both', 'cmd |& grep x'),
    ('ampersand in a quoted url', 'curl "http://example.invalid/?a=1&b=2"'),
    ('trailing background marker', 'sleep 1 &'),
    ('harmless compound command', 'if true; then echo ok; fi'),
    ('harmless loop', 'for i in 1 2; do echo $i; done'),
    ('harmless case', 'case x in x) echo ok ;; esac'),
    ('harmless function', 'f() { echo ok; }; f'),
    ('harmless continuation', 'echo a \\\n b'),
    ('harmless control', 'ls -la'),
]


class TestAllowShapes(unittest.TestCase):
    def test_text_and_redirections_are_not_commands(self):
        for label, cmd in ALLOW_SHAPES:
            with self.subTest(shape=label):
                self.assertEqual(verdict(cmd), 'allow', cmd)

    def test_ninety_legit_commands_have_no_new_deny(self):
        # A differential corpus: ordinary commands an agent writes all day. Not one may turn into a deny.
        corpus = [
            'ls', 'ls -la /tmp', 'cat README.md', 'git status', 'git log --oneline -5', 'git diff HEAD~1',
            'git add -A', 'git commit -m "msg"', 'git checkout -b feature/x', 'npm test', 'npm run build',
            'npx vitest run src/a.test.ts', 'node script.mjs', 'python3 -I script.py', 'grep -rn foo src',
            'grep -c "a|b" f', 'sed -n 1,10p f', 'awk "{print $1}" f', 'head -5 f', 'tail -f log',
            'wc -l f', 'sort f | uniq -c', 'echo a && echo b', 'echo a || echo b', 'echo a; echo b',
            'cd src && ls', 'mkdir -p /tmp/x', 'cp a b', 'touch f', 'chmod 644 f', 'find . -name "*.ts"',
            'find . -name x -print', 'xargs echo < list', 'sleep 1', 'date', 'uname -a', 'pwd', 'whoami',
            'env | sort', 'which node', 'node --version', 'curl -s http://example.invalid/', 'jq . f.json',
            'diff a b', 'diff <(echo a) <(echo b)', 'tar tf a.tar', 'unzip -l a.zip', 'ps aux | grep node',
            'tmux list-sessions', 'tmux display-message -p "#S"', 'test -f f && echo yes', '[ -d d ]',
            'if [ -f f ]; then cat f; fi', 'for f in a b; do cat $f; done', 'while read l; do echo $l; done < f',
            'x=1; echo $x', 'export A=1', 'cmd > out 2>&1', 'cmd 2>/dev/null', 'cmd >/dev/null 2>&1 &',
            'tee out < in', 'basename /a/b', 'dirname /a/b', 'realpath .', 'stat f', 'du -sh .', 'df -h',
            'printf "%s\\n" a', 'echo "a  b"', "echo 'a  b'", 'echo $(date)', 'echo `date`',
            'bash -c "echo hi"', 'sh -c "ls"', 'timeout 5 ls', 'nice -n 5 ls', 'time ls', 'exec ls',
            'true', 'false', ':', 'exit 0', 'return 0', 'trap "" INT', 'wait', 'jobs', 'kill -0 1',
            'git push origin main' if False else 'git fetch origin', 'git stash list', 'git worktree list',
        ]
        self.assertGreaterEqual(len(corpus), 90)
        for cmd in corpus:
            with self.subTest(cmd=cmd):
                self.assertEqual(verdict(cmd), 'allow', cmd)


class TestJoinOrder(unittest.TestCase):
    """The continuation join runs LAST in scannable(): after heredoc and comment blanking."""

    def test_comment_ending_in_backslash_does_not_swallow_the_next_line(self):
        # In the shell a comment ends at the newline, a backslash there does not continue it: X runs.
        self.assertEqual(verdict('echo hi # note \\\n%s' % X), 'deny')

    def test_comment_after_every_shell_metacharacter_is_a_comment(self):
        # `#` starts a comment after any word boundary, not only after a space: `(true)# c \` + newline.
        for head in ('(true)', 'true;', 'true|', 'true&', 'true>', 'true<', '(true)'):
            with self.subTest(head=head):
                self.assertEqual(verdict('%s# c \\\n%s' % (head, X)), 'deny', head)

    def test_data_heredoc_line_ending_in_backslash_does_not_hide_a_later_command(self):
        # Quoted delimiter: the body is literal, `EOF` on its own line ends it, X after it runs.
        cmd = "cat <<'EOF'\nline \\\nEOF\n%s" % X
        self.assertEqual(verdict(cmd), 'deny')

    def test_data_heredoc_body_is_still_data(self):
        self.assertEqual(verdict("cat <<'EOF'\n%s\nEOF\nls" % X), 'allow')

    def test_continuation_inside_single_quotes_is_literal(self):
        # `echo 'r\<newline>m -rf x'` prints text; nothing is joined into a command.
        self.assertEqual(verdict("echo 'r\\\nm -rf /nonexistent-path-a'"), 'allow')

    def test_escaped_backslash_before_newline_is_not_a_continuation(self):
        joined = hook._join_continuations('a\\\\\nb')
        self.assertEqual(joined, 'a\\\\\nb')

    def test_join_leaves_a_comment_line_alone(self):
        # A `#` at the start of a word opens a comment: its trailing backslash is not a continuation.
        self.assertEqual(hook._join_continuations('a # c \\\nrm x'), 'a # c \\\nrm x')
        # ...but a `#` that is not at the start of a word (or is quoted) is no comment.
        self.assertEqual(hook._join_continuations('a#b \\\nc'), 'a#b c')
        self.assertEqual(hook._join_continuations('echo "a # b \\\nc"'), 'echo "a # b c"')

    def test_join_removes_only_continuations(self):
        self.assertEqual(hook._join_continuations('r\\\nm -rf x'), 'rm -rf x')
        self.assertEqual(hook._join_continuations('no continuation here'), 'no continuation here')
        self.assertEqual(hook._join_continuations("'a\\\nb'"), "'a\\\nb'")
        self.assertEqual(hook._join_continuations('"a\\\nb"'), '"ab"')


class TestSegmentsAmpersand(unittest.TestCase):
    def test_single_ampersand_splits(self):
        self.assertEqual(hook.segments('a & b'), ['a', 'b'])

    def test_not_split(self):
        for text in ('a && b', 'a &> f', 'a &>> f', 'a >&2', 'a 2>&1', 'a <&3'):
            with self.subTest(text=text):
                self.assertEqual(len([s for s in hook.segments(text) if s.strip() == '&']), 0)
        self.assertEqual(hook.segments('a && b'), ['a', 'b'])
        self.assertEqual(hook.segments('a 2>&1'), ['a 2>&1'])
        self.assertEqual(hook.segments('a &> f'), ['a &> f'])

    def test_ampersand_in_quotes_is_text(self):
        self.assertEqual(hook.segments('echo "a & b"'), ['echo "a & b"'])


class TestHostileInputIsLinear(unittest.TestCase):
    """CPU time, not wall clock (the machine may be loaded). Two checks per hostile shape, both on the best measurement
    seen so far on each side:

    - the ceiling: the best time for the 250 KB input is under LIMIT, a CATASTROPHE guard and not the measure: a
      quadratic gate is minutes of CPU at this size. It used to be 3.0 s and a loaded CI runner measured 3.08 s for a
      linear run (ratio 2.03), so an absolute CPU ceiling near the linear time is a flake; the doubling below is what
      decides, and the later branches (every new reading adds a constant to the linear cost) would only move the time
      closer to a tight ceiling.
    - the doubling: the best time for 2n input is at most DOUBLING_FACTOR times the best time for n, plus SLACK for
      timer noise. Linear gives about 2x, a quadratic pattern about 4x; the factor 3.0 sits between them.

    The measurements are adaptive: each round times the big and the small input once, and the shape passes as soon as
    both checks hold on the best times so far. A quiet machine passes in one round. A shape fails only after MAX_ROUNDS
    rounds, so a noisy runner cannot fail a shape on one unlucky sample, while a real regression stays over the line
    in every round.
    """

    LIMIT = 20.0
    DOUBLING_FACTOR = 3.0
    SLACK = 0.05
    MAX_ROUNDS = 5

    # shape name -> (builder of an input of n units, n for the 2n check)
    SHAPES = {
        'continuations': (lambda n: 'r\\\n' * n, 40000),
        'ampersands': (lambda n: 'a & ' * n, 30000),
        'keyword_segments': (lambda n: '; then ' * n, 17500),
        'case_patterns': (lambda n: 'case x in a) ' * n, 9000),
    }

    def _cpu(self, cmd):
        self.assertLessEqual(len(cmd), hook.MAX_CMD_CHARS)
        t0 = time.process_time()
        verdict(cmd)
        return time.process_time() - t0

    def _check_shape(self, name):
        build, n = self.SHAPES[name]
        big_input = build(2 * n)
        small_input = build(n)
        self.assertLessEqual(len(big_input), hook.MAX_CMD_CHARS)
        best_big = float('inf')
        best_small = float('inf')
        for _ in range(self.MAX_ROUNDS):
            best_big = min(best_big, self._cpu(big_input))
            best_small = min(best_small, self._cpu(small_input))
            if best_big < self.LIMIT and best_big <= self.DOUBLING_FACTOR * best_small + self.SLACK:
                return
            if best_big >= self.LIMIT:
                break       # over the catastrophe guard: more rounds would only cost minutes of a quadratic gate
        self.fail(f'{name} after at most {self.MAX_ROUNDS} rounds: 2n best {best_big:.3f}s (ceiling {self.LIMIT}s), '
                  f'n best {best_small:.3f}s, ratio {best_big / best_small:.2f} '
                  f'(limit {self.DOUBLING_FACTOR}x + {self.SLACK}s)')

    def test_many_continuations(self):
        self._check_shape('continuations')

    def test_many_ampersands(self):
        self._check_shape('ampersands')

    def test_many_keyword_segments(self):
        self._check_shape('keyword_segments')

    def test_many_case_patterns(self):
        self._check_shape('case_patterns')


if __name__ == '__main__':
    unittest.main(verbosity=2)
