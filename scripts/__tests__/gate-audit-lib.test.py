#!/usr/bin/env python3
"""Tests for scripts/hooks/gate_audit_lib.py (OTel H5b): the decision counters and deny rows of the
PreToolUse gates, and the one rule that matters about them -- a failed or slow audit write NEVER changes a
gate's verdict.

The library opens NO database. PostgreSQL through the dashboard route (POST /api/v1/hooks/gate-audit) is the only data path:
on an install that is not on PostgreSQL record() returns False and writes nothing anywhere. A stub HTTP server
(gate_audit_stub.py) plays the dashboard; the spool and the aggregation of the PostgreSQL mode have their own cells in
gate-audit-lib-pg.test.py, and the route itself is tested against the real TypeScript code in
src/__tests__/hooks-gate-audit-route.test.ts.

  1. The library on PostgreSQL: what the posted body may carry, the fixed enums, the alarm, and that a reason outside the
     enum is replaced, never stored.
  2. NOT on PostgreSQL (the removal of the SQLite writer): record() and audited() return the gate's own verdict, print
     nothing, make no network call and write nothing anywhere (a checksum of the whole isolated install root before and
     after, with a real SQLite audit file planted in its store so a restored SQLite writer changes it, and no
     .gate-audit-spool directory). Run in-process and as a real process.
  3. audited(): the exit status of the wrapped main() comes out unchanged (0, 2, 1, None, a string, a return, an
     exception), even when the recording blows up with anything, an interrupt included; the agent is the launcher's.
  4. Each of the seven gates, run as a real process in a throw-away install tree, on a deny and on an allow: the
     (exit status, stdout, stderr) is identical with the audit module absent (the gate as it was before H5b), with the
     install not on PostgreSQL, and with every state of the dashboard (healthy, refused, 5xx, not JSON, slow). A healthy
     run also has to post the count, or the comparison would prove nothing.
  5. Privacy: nothing of the event (command, path, recipient) reaches the dashboard or the spool.

Neutral fixture data only (agent-a, tenant-a): no real names, ids or tokens.

Run: python3 <thisfile>
"""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
REPO = os.path.dirname(SCRIPTS)
REAL_HOOKS = os.path.join(SCRIPTS, 'hooks')
MIGRATIONS = os.path.join(HERE, 'fixtures', 'sqlite-ddl')

sys.path.insert(0, HERE)
# The library under test comes from an isolated install root (a copy with an empty store): a real PostgreSQL marker in this
# checkout's store must not turn the "not on PostgreSQL" cells red (pg_install_isolation.py, test-only isolation).
from pg_install_isolation import isolated_hooks_dir, isolated_install_root  # noqa: E402
from gate_audit_stub import (Dashboard, ENV_KEYS, PgEnv, ROUTE, TOKEN, ack, agent_a_config,  # noqa: E402,F401
                             closed_port_url)

HOOKS = isolated_hooks_dir()
sys.path.insert(0, HOOKS)
_spec = importlib.util.spec_from_file_location('gate_audit_lib', os.path.join(HOOKS, 'gate_audit_lib.py'))
lib = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(lib)

SENTINEL_CMD = 'SENTINEL-COMMAND-should-never-be-stored'
SENTINEL_PATH = '/SENTINEL/path/should/never/be/stored'
SENTINEL_RECIPIENT = 'sentinel-recipient@example.invalid'


def sql(name):
    with open(os.path.join(MIGRATIONS, name), encoding='utf-8') as fh:
        return fh.read()


def make_audit_db(path):
    """The audit tables of the old SQLite writer as the real migrations build them (0037, 0038, tenant_id of 0077, 0083).
    The library never opens such a file any more; the "not on PostgreSQL" cells plant one so that a SQLite writer that came
    back would have something to write to and would change its bytes."""
    con = sqlite3.connect(path)
    con.executescript(sql('0037_hook_audit_log.sql'))
    con.executescript(sql('0038_hook_audit_trigger_source.sql'))
    con.execute('ALTER TABLE hook_audit_log ADD COLUMN tenant_id TEXT')
    con.executescript(sql('0083_gate_decision_counts.sql'))
    con.commit()
    con.close()


def tree_digest(root):
    """A checksum of a whole directory tree: every directory and file name (recursive listing) and every file's bytes.
    `__pycache__` is skipped (the interpreter writes it while importing a hook, which is not the library's doing)."""
    h = hashlib.sha256()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d != '__pycache__')
        rel = os.path.relpath(dirpath, root)
        h.update(('D:%s\0' % rel).encode())
        for name in sorted(filenames):
            path = os.path.join(dirpath, name)
            h.update(('F:%s\0' % os.path.join(rel, name)).encode())
            try:
                with open(path, 'rb') as fh:
                    h.update(fh.read())
            except OSError as exc:
                h.update(('E:%s\0' % exc.errno).encode())
    return h.hexdigest()


class LibCase(PgEnv):
    # --- what is posted --------------------------------------------------------------------------------

    def test_input_too_large_is_a_known_reason_and_denyexit_carries_it(self):
        self.assertIn('input_too_large', lib.REASONS)
        d = self.serve()
        self.assertTrue(lib.record('outgoing-copy-gate', 'deny', 'input_too_large', agent_id='agent-a', deny_row=True))
        self.assertEqual(d.log[0]['body']['counts'],
                         [{'gate': 'outgoing-copy-gate', 'decision': 'deny', 'reason': 'input_too_large', 'n': 1}])
        self.assertEqual([(r['gate'], r['reason']) for r in d.log[0]['body']['denies']], [('outgoing-copy-gate', 'input_too_large')])
        e = lib.DenyExit(2, 'input_too_large')
        self.assertIsInstance(e, SystemExit)
        self.assertEqual((e.code, e.reason), (2, 'input_too_large'))

    def test_audited_records_the_reason_of_a_denyexit_and_still_exits_2(self):
        from unittest import mock
        seen = []

        def rec(gate, decision, reason, **kw):
            seen.append((gate, decision, reason))
            return True

        def main():
            raise lib.DenyExit(2, 'input_too_large')

        def plain():
            sys.exit(2)

        with mock.patch.object(lib, 'record', rec), mock.patch.object(lib, '_trusted_agent_id', lambda: None):
            with self.assertRaises(SystemExit) as cm:
                lib.audited('g', main)
            self.assertEqual(cm.exception.code, 2)
            with self.assertRaises(SystemExit) as cm2:
                lib.audited('g', plain)
            self.assertEqual(cm2.exception.code, 2)
        self.assertEqual(seen, [('g', 'deny', 'input_too_large'), ('g', 'deny', 'denied')])

    def test_an_allow_and_an_error_carry_no_deny_row_even_for_a_gate_that_files_deny_rows(self):
        d = self.serve()
        self.assertTrue(lib.record('email-approval-gate', 'allow', '', agent_id='agent-a', deny_row=True))
        self.drop_stamp()
        self.assertTrue(lib.record('outgoing-copy-gate', 'error', 'gate_error', agent_id='agent-a', deny_row=True))
        self.assertEqual(len(d.audit_calls()), 2)
        self.assertEqual(self.deny_rows(), [])
        self.assertEqual(self.total_counts(), {('email-approval-gate', 'allow', ''): 1, ('outgoing-copy-gate', 'error', 'gate_error'): 1})

    def test_an_unknown_gate_or_decision_is_not_sent_and_leaves_nothing(self):
        d = self.serve()
        self.assertFalse(lib.record('some-other-hook', 'deny', 'denied', agent_id='agent-a'))
        self.assertFalse(lib.record('destructive-gate', 'maybe', 'denied', agent_id='agent-a'))
        self.assertEqual(d.log, [])
        self.assertFalse(os.path.exists(self.spool_dir))

    def test_a_reason_outside_the_enum_is_replaced_never_sent_or_spooled(self):
        d = self.serve()
        for decision, reason in (('deny', SENTINEL_CMD), ('error', SENTINEL_PATH), ('allow', SENTINEL_RECIPIENT)):
            self.drop_stamp()  # every call flushes at once, so each one is inspected on the wire
            lib.record('destructive-gate', decision, reason, agent_id='agent-a', deny_row=True)
        dump = json.dumps(d.log)
        for s in (SENTINEL_CMD, SENTINEL_PATH, SENTINEL_RECIPIENT):
            self.assertNotIn(s, dump)
        got = self.total_counts()
        self.assertEqual(sorted((dec, rea) for (_g, dec, rea) in got), [('allow', ''), ('deny', 'denied'), ('error', 'exit_code')])
        self.assertEqual([(r['gate'], r['reason']) for r in self.deny_rows()], [('destructive-gate', 'denied')])

    def test_every_gate_name_in_the_library_is_one_the_tests_below_cover(self):
        self.assertEqual(set(lib.GATES), set(GATE_CASES))

    # --- the alarm -------------------------------------------------------------------------------------

    def test_the_gates_own_alarm_is_replaced_for_the_write_and_nothing_stays_armed(self):
        self.serve()
        fired = []
        previous = signal.signal(signal.SIGALRM, lambda *a: fired.append(1))
        try:
            signal.alarm(1)
            lib.record('destructive-gate', 'allow', '', agent_id='agent-a')
            self.assertEqual(signal.alarm(0), 0)  # nothing left pending
            time.sleep(1.2)
            self.assertEqual(fired, [])  # the gate's handler is not called later either
        finally:
            signal.signal(signal.SIGALRM, previous)


class NotOnPostgresCase(unittest.TestCase):
    """The removal of the SQLite writer. This install is not on PostgreSQL (no MARVEEN_PG_URL, no MARVEEN_PG_CONFIGURED, the
    secret mount and the env directory are empty, the isolated store has no marker). A reachable dashboard and a trusted
    agent are present, so a library that still delivered (or wrote) would have everything it needs. The calls must return the
    gate's own verdict, print NOTHING, make no network call and write nothing anywhere: a checksum of the whole isolated
    install root is the same before and after, a real SQLite audit file planted in its store keeps its bytes, and no
    .gate-audit-spool directory appears. The mutants that turn these cells red: a SQLite write branch brought back (the
    planted file changes), a spool or counts write on the not-PostgreSQL branch (the tree changes), a delivery or a stderr
    line there (the stub is hit, stderr is not empty)."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='gate-audit-notpg-')
        self.saved = {k: os.environ.get(k) for k in ENV_KEYS}
        for k in ENV_KEYS:
            os.environ.pop(k, None)
        self.empty = os.path.join(self.tmp, 'empty')
        os.mkdir(self.empty)
        self.token = os.path.join(self.tmp, 'token')
        with open(self.token, 'w') as fh:
            fh.write(TOKEN)
        self.install = isolated_install_root()
        self.store = os.path.join(self.install, 'store')
        self.dash = Dashboard()
        # not on PostgreSQL: nothing configures it. LEDGER_DB_PATH stays unset, so the store the library would use is the
        # isolated store, which the checksum covers.
        os.environ.update({
            'SECRET_MOUNT_DIR': self.empty,
            'CLAUDECLAW_ENV_DIR': self.empty,
            'DASHBOARD_BASE_URL': self.dash.url,
            'CLAUDE_CONFIG_DIR': agent_a_config(self.install),
            'MARVEEN_AGENT_TOKEN_FILE': self.token,
        })
        self.planted = os.path.join(self.store, 'claudeclaw.db')
        make_audit_db(self.planted)
        self.assertEqual(sorted(os.listdir(self.store)), ['claudeclaw.db'], 'precondition: the isolated store holds only the planted file')
        self.assertFalse(lib._pg_mode(), 'precondition: this install must not be on PostgreSQL')
        self.before = tree_digest(self.install)
        with open(self.planted, 'rb') as fh:
            self.planted_bytes = fh.read()

    def tearDown(self):
        self.dash.close()
        for name in os.listdir(self.store):
            path = os.path.join(self.store, name)
            shutil.rmtree(path, ignore_errors=True) if os.path.isdir(path) else os.remove(path)
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def assert_nothing_happened(self, label=''):
        self.assertEqual(self.dash.log, [], 'a request reached the dashboard %s' % label)
        self.assertFalse(os.path.exists(os.path.join(self.store, '.gate-audit-spool')), 'a spool directory appeared %s' % label)
        with open(self.planted, 'rb') as fh:
            self.assertEqual(fh.read(), self.planted_bytes, 'the SQLite file was written %s' % label)
        self.assertEqual(tree_digest(self.install), self.before, 'something was written under the install root %s' % label)

    def test_record_returns_false_and_does_nothing_anywhere(self):
        cases = [('destructive-gate', 'deny', 'denied', True), ('secret-read-gate', 'deny', 'denied', False),
                 ('email-approval-gate', 'allow', '', True), ('outgoing-copy-gate', 'error', 'gate_error', True),
                 ('outgoing-copy-gate', 'deny', 'input_too_large', True)]
        for gate, decision, reason, deny_row in cases:
            for agent in ('agent-a', None):
                err = io.StringIO()
                with contextlib.redirect_stderr(err):
                    result = lib.record(gate, decision, reason, agent_id=agent, deny_row=deny_row, session_id='sess-1234')
                label = '(%s %s %s agent=%s)' % (gate, decision, reason, agent)
                self.assertIs(result, False, label)
                self.assertEqual(err.getvalue(), '', 'record() wrote to stderr %s' % label)
                self.assert_nothing_happened(label)

    def test_record_does_nothing_for_many_calls_in_a_row(self):
        # the aggregation (counts file) and the deny spool of the PostgreSQL mode must not be reachable here either, however
        # often the gate runs
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            for _ in range(25):
                lib.record('destructive-gate', 'allow', '', agent_id='agent-a')
                lib.record('destructive-gate', 'deny', 'denied', agent_id='agent-a', deny_row=True)
        self.assertEqual(err.getvalue(), '')
        self.assert_nothing_happened()

    def run_audited(self, main):
        """('exit', code) | ('raise', type) | ('return', None), plus what was written to stderr."""
        err = io.StringIO()
        try:
            with contextlib.redirect_stderr(err):
                lib.audited('destructive-gate', main, deny_row=True)
        except SystemExit as exc:
            return ('exit', exc.code), err.getvalue()
        except BaseException as exc:  # noqa: BLE001
            return ('raise', type(exc)), err.getvalue()
        return ('return', None), err.getvalue()

    def test_audited_returns_the_gates_own_verdict_and_prints_nothing_of_its_own(self):
        def gate(code):
            def main():
                sys.stderr.write('the gate itself says so\n')
                sys.exit(code)
            return main

        def boom():
            sys.stderr.write('the gate itself says so\n')
            raise KeyError('boom')

        def returns():
            sys.stderr.write('the gate itself says so\n')

        cases = [(gate(0), ('exit', 0)), (gate(2), ('exit', 2)), (gate(1), ('exit', 1)), (gate(None), ('exit', None)),
                 (gate('a message'), ('exit', 'a message')), (boom, ('raise', KeyError)), (returns, ('return', None))]
        for main, want in cases:
            got, err = self.run_audited(main)
            self.assertEqual(got, want)
            self.assertEqual(err, 'the gate itself says so\n', 'audited() added or dropped a stderr line (%r)' % (want,))
            self.assert_nothing_happened('(%r)' % (want,))

    def test_a_real_gate_process_returns_its_verdict_prints_nothing_and_writes_nothing(self):
        driver = ("import sys\nsys.path.insert(0, %r)\nimport gate_audit_lib\n"
                  "def main():\n    sys.stderr.write('the gate itself says so\\n')\n    sys.exit(int(sys.argv[1]))\n"
                  "gate_audit_lib.audited('destructive-gate', main, deny_row=True)\n") % HOOKS
        for code in (0, 2, 1):
            p = subprocess.run([sys.executable, '-c', driver, str(code)], capture_output=True, text=True, cwd=self.tmp,
                               env=dict(os.environ), timeout=60)
            self.assertEqual(p.returncode, code)
            self.assertEqual(p.stdout, '')
            self.assertEqual(p.stderr, 'the gate itself says so\n', 'the process printed something of its own (exit %d)' % code)
            self.assert_nothing_happened('(process exit %d)' % code)

    def test_the_gates_alarm_is_restored_here_too(self):
        fired = []
        previous = signal.signal(signal.SIGALRM, lambda *a: fired.append(1))
        try:
            signal.alarm(1)
            lib.record('destructive-gate', 'allow', '', agent_id='agent-a')
            self.assertEqual(signal.alarm(0), 0)
            time.sleep(1.2)
            self.assertEqual(fired, [])
        finally:
            signal.signal(signal.SIGALRM, previous)

    def test_control_the_same_setup_on_postgresql_does_deliver(self):
        # Without this, "no request reached the dashboard" could be true only because the setup (token, agent, URL) cannot
        # deliver. The one difference: the install is now on PostgreSQL (and the store is a throw-away one, not the isolated one).
        os.environ['MARVEEN_PG_CONFIGURED'] = '1'
        os.environ['LEDGER_DB_PATH'] = os.path.join(self.tmp, 'store', 'claudeclaw.db')
        self.assertTrue(lib._pg_mode())
        self.assertTrue(lib.record('destructive-gate', 'deny', 'denied', agent_id='agent-a', deny_row=True))
        self.assertEqual(len(self.dash.audit_calls()), 1)
        self.assertEqual(self.dash.audit_calls()[0]['auth'], 'Bearer ' + TOKEN)


class StampModeCase(unittest.TestCase):
    def test_a_new_stamp_is_created_0600(self):
        import stat
        d = tempfile.mkdtemp(prefix='gate-stamp-')
        try:
            path = os.path.join(d, 'stamp')
            lib._touch(path)
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_a_failed_chmod_still_refreshes_the_stamp(self):
        # X2/B b4 (review): the utime must run even when the chmod is refused (a stamp of another owner, writable). Otherwise the
        # stamp's mtime never moves and _flush_due() is True on every hook call.
        import unittest.mock as mock
        d = tempfile.mkdtemp(prefix='gate-stamp-')
        try:
            path = os.path.join(d, 'stamp')
            with open(path, 'w'):
                pass
            os.utime(path, (0, 0))                      # an old stamp: due
            self.assertTrue(lib._flush_due(path))
            with mock.patch('os.chmod', side_effect=PermissionError('not ours')):
                lib._touch(path)
            self.assertFalse(lib._flush_due(path))      # the mtime moved although the chmod failed
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_an_existing_looser_stamp_is_set_back_to_0600(self):
        # X2/B b4: O_CREAT sets the mode only when the file is new. A stamp that already exists with 0644 (an older install, a copy)
        # is set back to 0600 on every touch, so the mode is 0600 whatever the file was before.
        import stat
        d = tempfile.mkdtemp(prefix='gate-stamp-')
        try:
            path = os.path.join(d, 'stamp')
            with open(path, 'w'):
                pass
            os.chmod(path, 0o644)
            lib._touch(path)
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        finally:
            shutil.rmtree(d, ignore_errors=True)


class AuditedCase(PgEnv):
    def setUp(self):
        super().setUp()
        self.stdin = sys.stdin
        self.serve()

    def tearDown(self):
        sys.stdin = self.stdin
        super().tearDown()

    def run_audited(self, main, **kw):
        """Returns ('exit', code) or ('raise', type) or ('return', None) exactly as audited() ended."""
        try:
            lib.audited('secret-read-gate', main, **kw)
        except SystemExit as exc:
            return ('exit', exc.code)
        except BaseException as exc:  # noqa: BLE001
            return ('raise', type(exc))
        return ('return', None)

    def test_the_exit_status_comes_out_unchanged_and_is_classified(self):
        cases = [(0, ('allow', '')), (None, ('allow', '')), (2, ('deny', 'denied')), (1, ('error', 'exit_code')),
                 (3, ('error', 'exit_code')), ('a message', ('error', 'exit_code'))]
        for code, (decision, reason) in cases:
            def main(code=code):
                sys.exit(code)
            self.drop_stamp()  # this call flushes at once: its classification is on the wire before the next one
            before = len(self.dash.audit_calls())
            self.assertEqual(self.run_audited(main), ('exit', code))
            sent = [c for call in self.dash.audit_calls()[before:] for c in call['body']['counts']]
            self.assertEqual(sent, [{'gate': 'secret-read-gate', 'decision': decision, 'reason': reason, 'n': 1}], code)

    def test_a_main_that_returns_is_an_allow(self):
        self.assertEqual(self.run_audited(lambda: None), ('return', None))
        self.assertEqual(self.total_counts(), {('secret-read-gate', 'allow', ''): 1})

    def test_an_exception_of_the_gate_is_counted_and_raised_again_as_it_was(self):
        def main():
            raise KeyError('boom')
        self.assertEqual(self.run_audited(main), ('raise', KeyError))
        self.assertEqual(self.total_counts(), {('secret-read-gate', 'error', 'gate_error'): 1})

    def test_the_verdict_survives_a_recording_that_blows_up_with_anything(self):
        for boom in (RuntimeError('x'), OSError('x'), KeyboardInterrupt(), SystemExit(0), MemoryError()):
            orig = lib._record_pg

            def bad(*a, boom=boom, **k):
                raise boom
            lib._record_pg = bad
            try:
                for code in (0, 2):
                    def main(code=code):
                        sys.exit(code)
                    self.assertEqual(self.run_audited(main), ('exit', code), repr(boom))
            finally:
                lib._record_pg = orig

    def test_the_verdict_survives_a_broken_agent_lookup_and_a_broken_record(self):
        orig_agent, orig_record = lib._trusted_agent_id, lib.record
        lib._trusted_agent_id = lambda *a: (_ for _ in ()).throw(KeyboardInterrupt())
        try:
            def main():
                sys.exit(2)
            self.assertEqual(self.run_audited(main), ('exit', 2))
        finally:
            lib._trusted_agent_id = orig_agent
        lib.record = lambda *a, **k: (_ for _ in ()).throw(KeyboardInterrupt())
        try:
            self.assertEqual(self.run_audited(main), ('exit', 2))
        finally:
            lib.record = orig_record

    def with_env(self, **env):
        """Set (value) or clear (None) environment variables for one test, restored by addCleanup."""
        for key, value in env.items():
            old = os.environ.get(key)
            self.addCleanup(lambda k=key, o=old: os.environ.pop(k, None) if o is None else os.environ.__setitem__(k, o))
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def deny_and_get_agent(self):
        """The agent the denial was filed under (the X-Agent-Id of the one request), None when nothing was sent at all."""
        self.dash.log.clear()

        def main():
            sys.exit(2)
        self.assertEqual(self.run_audited(main, deny_row=True), ('exit', 2))
        calls = self.dash.audit_calls()
        self.assertLessEqual(len(calls), 1)
        if not calls:
            return None
        self.assertEqual(calls[0]['auth'], 'Bearer ' + TOKEN)
        return calls[0]['agent']

    def test_the_agent_comes_from_the_launchers_environment_and_nothing_of_the_event_is_kept(self):
        install = os.path.dirname(os.path.dirname(HOOKS))
        self.with_env(CLAUDE_CONFIG_DIR=os.path.join(install, 'agents', 'agent-a', '.claude-config'), CLAUDE_PROJECT_DIR=None)
        event = {'tool_name': 'Bash', 'cwd': os.path.join(install, 'agents', 'agent-b'),
                 'tool_input': {'command': SENTINEL_CMD, 'file_path': SENTINEL_PATH, 'to': SENTINEL_RECIPIENT}}
        sys.stdin = io.StringIO(json.dumps(event))
        self.assertEqual(self.deny_and_get_agent(), 'agent-a')  # NOT agent-b, whose directory the event's cwd names
        self.assertEqual([r['gate'] for r in self.deny_rows()], ['secret-read-gate'])
        dump = json.dumps(self.dash.log)
        spooled = ''
        if os.path.isdir(self.spool_dir):
            for name in os.listdir(self.spool_dir):
                with open(os.path.join(self.spool_dir, name)) as fh:
                    spooled += fh.read()
        for s in (SENTINEL_CMD, SENTINEL_PATH, SENTINEL_RECIPIENT, 'agent-b'):
            self.assertNotIn(s, dump)
            self.assertNotIn(s, spooled)

    def test_an_agent_cannot_have_its_denials_filed_under_another_by_changing_directory(self):
        install = os.path.dirname(os.path.dirname(HOOKS))
        self.with_env(CLAUDE_CONFIG_DIR=None, CLAUDE_PROJECT_DIR=os.path.join(install, 'agents', 'agent-a'))
        sys.stdin = io.StringIO(json.dumps({'cwd': os.path.join(install, 'agents', 'agent-b')}))
        self.assertEqual(self.deny_and_get_agent(), 'agent-a')

    def test_the_project_directory_alone_names_the_agent_and_the_install_itself_is_the_main_agent(self):
        install = os.path.dirname(os.path.dirname(HOOKS))
        self.with_env(CLAUDE_CONFIG_DIR=None, CLAUDE_PROJECT_DIR=os.path.join(install, 'agents', 'agent-c', 'sub', 'dir'))
        self.assertEqual(self.deny_and_get_agent(), 'agent-c')
        self.with_env(CLAUDE_PROJECT_DIR=install, MAIN_AGENT_ID='agent-main')
        self.assertEqual(self.deny_and_get_agent(), 'agent-main')

    def test_no_trusted_environment_means_no_agent_id_never_a_guess(self):
        # no trusted agent: no token to present, so NOTHING is sent (and nothing is spooled either)
        install = os.path.dirname(os.path.dirname(HOOKS))
        self.with_env(CLAUDE_CONFIG_DIR=None, CLAUDE_PROJECT_DIR=None, MAIN_AGENT_ID='agent-main')
        self.assertIsNone(self.deny_and_get_agent())
        self.with_env(CLAUDE_CONFIG_DIR='/somewhere/else/.claude', CLAUDE_PROJECT_DIR='/some/scratch/dir')
        self.assertIsNone(self.deny_and_get_agent())
        # a path that only looks like the agents directory
        self.with_env(CLAUDE_PROJECT_DIR=os.path.join(install, 'agentsX', 'agent-a'))
        self.assertIsNone(self.deny_and_get_agent())
        self.with_env(CLAUDE_PROJECT_DIR=os.path.join(install, 'agents-evil', 'x'))
        self.assertIsNone(self.deny_and_get_agent())
        self.with_env(CLAUDE_PROJECT_DIR=os.path.join(install, 'agents'))
        self.assertIsNone(self.deny_and_get_agent())
        self.assertFalse(os.path.exists(self.spool_dir))

    def test_stdin_is_left_alone(self):
        stream = io.StringIO('line one\nline two\n')
        sys.stdin = stream
        seen = []

        def main():
            seen.append(sys.stdin is stream)
            seen.append(sys.stdin.readline())
            seen.append(sys.stdin.read())
        self.run_audited(main)
        self.assertEqual(seen, [True, 'line one\n', 'line two\n'])
        self.assertIs(sys.stdin, stream)

    def test_a_gate_name_outside_the_list_just_runs_the_gate(self):
        def main():
            sys.exit(2)
        try:
            lib.audited('not-a-gate', main)
        except SystemExit as exc:
            self.assertEqual(exc.code, 2)
        self.assertEqual(self.dash.log, [])


# --- the seven gates as real processes ------------------------------------------------------------------

# gate file -> (deny_row, deny payload, allow payload); a payload is a dict (JSON-encoded) or a raw string.
# The deny of the gates with a heavy policy setup is the fail-closed refusal of an unreadable event, a real
# exit-2 path of the real gate; the gates with a cheap policy deny a real call.
GATE_CASES = {
    'destructive-gate': (False, {'tool_name': 'Read', 'tool_input': {'file_path': '/home/user-a/.ssh/id_rsa'}}, {'tool_name': 'Bash', 'tool_input': {'command': 'echo ok'}}),
    'secret-read-gate': (True, {'tool_name': 'Read', 'tool_input': {'file_path': '@ROOT@/store/.claim-signing-key'}}, {'tool_name': 'Read', 'tool_input': {'file_path': '@ROOT@/src/a.ts'}}),
    'email-approval-gate': (True, '{', {'tool_name': 'Bash', 'tool_input': {'command': 'echo ok'}}),
    'outgoing-copy-gate': (True, {'tool_name': 'Bash', 'tool_input': {'command': 'echo ' + 'x' * 400000}}, {'tool_name': 'Bash', 'tool_input': {'command': 'echo ok'}}),
    'auth-admin-gate': (False, {'tool_name': 'Bash', 'tool_input': {'command': 'npm run dashboard-user add user-b'}}, {'tool_name': 'Bash', 'tool_input': {'command': 'echo ok'}}),
    'tenant-skill-gate': (True, '{', {'tool_name': 'Bash', 'tool_input': {'command': 'echo ok'}}),
    'shell-rescan-guard': (True, {'tool_name': 'Bash', 'tool_input': {'command': 'echo "a ' + chr(96) + 'id' + chr(96) + ' b"'}}, {'tool_name': 'Bash', 'tool_input': {'command': 'echo ok'}}),
}


class GateProcessCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = os.path.realpath(tempfile.mkdtemp(prefix='gate-audit-install-'))
        os.makedirs(os.path.join(cls.root, 'scripts'))
        os.makedirs(os.path.join(cls.root, 'store'))
        os.makedirs(os.path.join(cls.root, 'src'))
        shutil.copytree(REAL_HOOKS, os.path.join(cls.root, 'scripts', 'hooks'), ignore=shutil.ignore_patterns('__pycache__', 'node_modules'))
        shutil.copytree(os.path.join(SCRIPTS, 'lib'), os.path.join(cls.root, 'scripts', 'lib'), ignore=shutil.ignore_patterns('__pycache__'))
        # The same install without the audit module: the gate exactly as it was before H5b.
        cls.bare = os.path.realpath(tempfile.mkdtemp(prefix='gate-audit-bare-'))
        shutil.copytree(cls.root, cls.bare, dirs_exist_ok=True)
        os.remove(os.path.join(cls.bare, 'scripts', 'hooks', 'gate_audit_lib.py'))
        for r in (cls.root, cls.bare):
            with open(os.path.join(r, 'store', '.claim-signing-key'), 'w') as fh:
                fh.write('a1' * 32)
            with open(os.path.join(r, 'src', 'a.ts'), 'w') as fh:
                fh.write('export const a = 1\n')
            with open(os.path.join(r, '.env'), 'w') as fh:
                fh.write('WEB_PORT=1\nMAIN_AGENT_ID=agent-main\n')  # a closed port: nothing is listening
        cls.work = tempfile.mkdtemp(prefix='gate-audit-work-')
        cls.empty = os.path.join(cls.work, 'empty')
        os.makedirs(cls.empty)
        cls.token = os.path.join(cls.work, 'token')
        with open(cls.token, 'w') as fh:
            fh.write(TOKEN)

    @classmethod
    def tearDownClass(cls):
        for d in (cls.root, cls.bare, cls.work):
            shutil.rmtree(d, ignore_errors=True)

    def setUp(self):
        self.dashes = []

    def tearDown(self):
        for d in self.dashes:
            d.close()

    def stub(self, script=None):
        d = Dashboard(script)
        self.dashes.append(d)
        return d

    def payload(self, spec, root):
        if isinstance(spec, str):
            return spec
        return json.dumps(dict(spec, cwd=root)).replace('@ROOT@', root)

    def pg_env(self, root, url, store, pg=True):
        """The environment of a gate process: PostgreSQL (or not), the trusted agent-a and its token, a dashboard at `url`, and a
        throw-away store directory (where the spool would live)."""
        env = {'SECRET_MOUNT_DIR': self.empty, 'CLAUDECLAW_ENV_DIR': self.empty, 'DASHBOARD_BASE_URL': url,
               'MARVEEN_AGENT_TOKEN_FILE': self.token, 'CLAUDE_CONFIG_DIR': agent_a_config(root),
               'LEDGER_DB_PATH': os.path.join(store, 'claudeclaw.db')}
        if pg:
            env['MARVEEN_PG_CONFIGURED'] = '1'
        return env

    def run_gate(self, gate, spec, env_extra, root=None):
        root = root or self.root
        env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': root,
               'AUTH_ADMIN_GATE_NO_AUDIT': '1', 'OUTGOING_COPY_GATE_RULES': os.path.join(root, 'store', 'rules.json')}
        env.update(env_extra)
        t0 = time.monotonic()
        p = subprocess.run([sys.executable, os.path.join(root, 'scripts', 'hooks', gate + '.py')],
                           input=self.payload(spec, root).encode(), capture_output=True, env=env, timeout=60)
        self.elapsed = time.monotonic() - t0
        norm = lambda b: b.decode('utf-8', 'replace').replace(self.root, '@ROOT@').replace(self.bare, '@ROOT@')
        return p.returncode, norm(p.stdout), norm(p.stderr)

    def fresh_store(self, tag):
        return tempfile.mkdtemp(prefix='store-%s-' % tag, dir=self.work)

    def variants(self):
        """name -> (on PostgreSQL, dashboard script or None for a closed port). The states of the audit write a gate may meet."""
        return {
            'not on PostgreSQL': (False, None),
            'healthy dashboard': (True, lambda n, body: (200, ack(body), 0)),
            'refused': (True, 'down'),
            '5xx': (True, lambda n, body: (503, {'error': 'x'}, 0)),
            'not JSON': (True, lambda n, body: (200, b'<html>not json</html>', 0)),
            'slow': (True, lambda n, body: (200, ack(body), 2)),  # past the route deadline (0.8 s) and the write budget (1 s)
        }

    def url_for(self, script):
        return closed_port_url() if script == 'down' else self.stub(script).url

    def test_every_gate_decides_the_same_with_the_audit_absent_not_on_postgres_or_with_any_dashboard(self):
        self.assertEqual(set(GATE_CASES), set(lib.GATES))
        for gate, (deny_row, deny_spec, allow_spec) in GATE_CASES.items():
            for label, spec, want_rc in (('deny', deny_spec, 2), ('allow', allow_spec, 0)):
                # the baseline: the gate with no audit module, once as a PostgreSQL install and once as a plain one
                baselines = {}
                for pg in (False, True):
                    env = self.pg_env(self.bare, self.stub().url, self.fresh_store('base'), pg=pg)
                    baselines[pg] = self.run_gate(gate, spec, env, root=self.bare)
                    self.assertEqual(baselines[pg][0], want_rc, '%s %s baseline (pg=%s): %r' % (gate, label, pg, baselines[pg]))
                for name, (pg, script) in self.variants().items():
                    env = self.pg_env(self.root, self.url_for(script) if pg else self.stub().url, self.fresh_store('v'), pg=pg)
                    got = self.run_gate(gate, spec, env)
                    self.assertEqual(got, baselines[pg], '%s %s with the dashboard state "%s"' % (gate, label, name))
                    self.assertLess(self.elapsed, 20, '%s %s %s' % (gate, label, name))

    def test_a_gate_not_on_postgres_posts_nothing_and_leaves_no_spool(self):
        for gate, (deny_row, deny_spec, allow_spec) in GATE_CASES.items():
            d = self.stub()
            store = self.fresh_store('notpg')
            for spec in (deny_spec, allow_spec):
                self.run_gate(gate, spec, self.pg_env(self.root, d.url, store, pg=False))
            self.assertEqual(d.log, [], gate)
            self.assertEqual(os.listdir(store), [], gate)

    def test_a_gate_files_its_denial_under_the_agent_the_launcher_started_it_for(self):
        for gate, (deny_row, deny_spec, allow_spec) in GATE_CASES.items():
            if not deny_row:
                continue
            d = self.stub()
            env = self.pg_env(self.root, d.url, self.fresh_store('agent-' + gate))
            self.assertEqual(self.run_gate(gate, deny_spec, env)[0], 2, gate)
            calls = d.audit_calls()
            self.assertEqual(len(calls), 1, gate)
            self.assertEqual((calls[0]['agent'], calls[0]['auth']), ('agent-a', 'Bearer ' + TOKEN), gate)
            self.assertEqual([(r['gate'], r['reason']) for r in calls[0]['body']['denies']], [(gate, 'denied')], gate)

    def test_a_healthy_run_leaves_the_count_and_the_deny_row_behind(self):
        for gate, (deny_row, deny_spec, allow_spec) in GATE_CASES.items():
            d = self.stub()
            store = self.fresh_store('count-' + gate)
            env = self.pg_env(self.root, d.url, store)
            self.assertEqual(self.run_gate(gate, deny_spec, env)[0], 2, gate)
            self.assertEqual(self.run_gate(gate, allow_spec, env)[0], 0, gate)
            self.assertEqual(self.run_gate(gate, allow_spec, env)[0], 0, gate)
            # what went out plus what still waits in the counts file (an allow is aggregated, sent at most once a minute)
            got = {}
            sent = [c for call in d.audit_calls() for c in call['body']['counts']]
            waiting = []
            counts_path = os.path.join(store, '.gate-audit-spool', 'agent-a.counts')
            if os.path.exists(counts_path):
                with open(counts_path) as fh:
                    waiting = [json.loads(ln) for ln in fh.read().split('\n') if ln.strip()]
            for c in sent + waiting:
                got[(c['decision'], c['reason'])] = got.get((c['decision'], c['reason']), 0) + c['n']
            self.assertEqual(got, {('deny', 'denied'): 1, ('allow', ''): 2}, gate)
            rows = [(r['gate'], r['reason']) for call in d.audit_calls() for r in call['body']['denies']]
            if deny_row:
                self.assertEqual(rows, [(gate, 'denied')], gate)
            else:
                self.assertEqual(rows, [], gate)  # that gate posts its own deny row through the API
            raw = json.dumps(d.log)
            for name in (os.listdir(os.path.join(store, '.gate-audit-spool')) if os.path.isdir(os.path.join(store, '.gate-audit-spool')) else []):
                with open(os.path.join(store, '.gate-audit-spool', name)) as fh:
                    raw += fh.read()
            for s in ('.ssh/id_rsa', 'dashboard-user', 'claim-signing-key', 'xxxxxxxx'):
                self.assertNotIn(s, raw, gate)


if __name__ == '__main__':
    unittest.main()
