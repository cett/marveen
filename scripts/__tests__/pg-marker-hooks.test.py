#!/usr/bin/env python3
"""The PostgreSQL install marker (store/.pg-installed, P-E): hook_pg_mode itself.

  1. hook_pg_mode: the marker alone is PostgreSQL; the marker is read from the install root's store, never from the
     LEDGER_DB_PATH test override; an absent marker with no layer is SQLite; a stat that fails is doubt = PostgreSQL.
  2. decision 4: the marker counts from either place, the install root's store or $FLEET_STORE_DIR.

The "rule drift" cells this file used to carry (gate_audit_lib, tenant-context, tenant-skill-gate: the marker says
PostgreSQL while the copy of the rule says SQLite) no longer apply: those three hooks have no SQLite arm left to
drift into (hooks-sqlite-removal). hook_pg_mode itself stays in use elsewhere, so its own marker/pg_mode cells stay.

Run: python3 scripts/__tests__/pg-marker-hooks.test.py  (neutral fixtures, throwaway install roots)
"""
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
# the hooks come from an isolated install root (a copy with an empty store): a real marker in this checkout's store must not
# change what these cells expect (pg_install_isolation.py, PR 959 test-only isolation)
from pg_install_isolation import isolated_hooks_dir  # noqa: E402
HOOKS = isolated_hooks_dir()
sys.path.insert(0, HOOKS)

import hook_pg_mode  # noqa: E402

FOR_ENV = ('FLEET_PG_URL', 'FLEET_PG_CONFIGURED', 'LEDGER_DB_PATH', 'SECRET_MOUNT_DIR', 'CLAUDECLAW_ENV_DIR',
           'FLEET_STORE_DIR')


def make_root():
    root = tempfile.mkdtemp(prefix='pg-marker-')
    os.makedirs(os.path.join(root, 'store'))
    secrets = os.path.join(root, 'no-secrets')
    os.environ['SECRET_MOUNT_DIR'] = secrets
    os.environ['CLAUDECLAW_ENV_DIR'] = root
    return root


def put_marker(root):
    with open(os.path.join(root, 'store', '.pg-installed'), 'w') as f:
        f.write('pg-installed 2026-11-28T00:00:00.000Z\n')


class Env(unittest.TestCase):
    def setUp(self):
        self.saved = {k: os.environ.get(k) for k in FOR_ENV}
        for k in FOR_ENV:
            os.environ.pop(k, None)

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


class TestPgModeMarker(Env):
    def test_marker_alone_is_postgresql(self):
        root = make_root()
        put_marker(root)
        self.assertTrue(hook_pg_mode.pg_mode(root))
        self.assertTrue(hook_pg_mode.store_marker_present(root))

    def test_no_marker_and_no_layer_is_sqlite(self):
        root = make_root()
        self.assertFalse(hook_pg_mode.pg_mode(root))
        self.assertFalse(hook_pg_mode.store_marker_present(root))

    def test_marker_is_read_from_the_install_store_not_from_the_test_override(self):
        root = make_root()
        put_marker(root)
        os.environ['LEDGER_DB_PATH'] = os.path.join(tempfile.mkdtemp(prefix='pg-marker-other-'), 'x.db')
        self.assertEqual(hook_pg_mode.store_marker_path(root), os.path.join(root, 'store', '.pg-installed'))
        self.assertTrue(hook_pg_mode.pg_mode(root))

    def test_a_marker_in_another_store_does_not_count(self):
        root = make_root()
        other = make_root()
        put_marker(other)
        self.assertFalse(hook_pg_mode.pg_mode(root))

    def test_a_stat_that_fails_for_another_reason_is_doubt_and_counts_as_postgresql(self):
        # a path whose parent is a regular file: stat fails with NotADirectoryError (not "absent")
        blocker = os.path.join(tempfile.mkdtemp(prefix='pg-marker-file-'), 'plain')
        with open(blocker, 'w') as f:
            f.write('x')
        self.assertTrue(hook_pg_mode._marker_present(os.path.join(blocker, 'store', '.pg-installed')))

    def test_the_result_is_a_boolean_and_no_marker_content_leaks(self):
        root = make_root()
        put_marker(root)
        self.assertIs(hook_pg_mode.pg_mode(root), True)


class TestStoreMarkerEitherPlace(Env):
    """P-E, decision 4: the hooks look for the store marker in <install>/store AND in $FLEET_STORE_DIR when it is set.
    The three cells: the marker only in the environment store, only in the install store, and neither."""

    def test_marker_only_in_the_environment_store_counts(self):
        root = make_root()           # install store: no marker
        env_root = make_root()
        put_marker(env_root)         # the marker lives in the store the variable names
        os.environ['FLEET_STORE_DIR'] = os.path.join(env_root, 'store')
        self.assertTrue(hook_pg_mode.store_marker_present(root))
        self.assertTrue(hook_pg_mode.pg_mode(root))

    def test_marker_only_in_the_install_store_counts_with_the_variable_set(self):
        root = make_root()
        put_marker(root)
        env_root = make_root()       # the variable names an empty store
        os.environ['FLEET_STORE_DIR'] = os.path.join(env_root, 'store')
        self.assertTrue(hook_pg_mode.store_marker_present(root))
        self.assertTrue(hook_pg_mode.pg_mode(root))

    def test_neither_place_has_the_marker_is_sqlite(self):
        root = make_root()
        env_root = make_root()
        os.environ['FLEET_STORE_DIR'] = os.path.join(env_root, 'store')
        self.assertFalse(hook_pg_mode.store_marker_present(root))
        self.assertFalse(hook_pg_mode.pg_mode(root))


class TestOldVariableNamesAreDead(Env):
    """The pre-rename names say nothing. Each cell runs the old name and then the new one on the same root, so it shows
    the layer is really read."""

    OLD = ('MARVEEN_PG_URL', 'MARVEEN_PG_CONFIGURED', 'MARVEEN_STORE_DIR')
    URL = 'postgres://app@127.0.0.1:5432/db'

    def setUp(self):
        super().setUp()
        saved = {k: os.environ.pop(k, None) for k in self.OLD}

        def restore():
            for k, v in saved.items():
                os.environ.pop(k, None)
                if v is not None:
                    os.environ[k] = v
        self.addCleanup(restore)

    def test_secret_mount_file(self):
        root = make_root()
        mount = os.environ['SECRET_MOUNT_DIR']
        os.makedirs(mount)
        with open(os.path.join(mount, 'MARVEEN_PG_URL'), 'w') as f:
            f.write(self.URL)
        self.assertFalse(hook_pg_mode.pg_mode(root))
        os.rename(os.path.join(mount, 'MARVEEN_PG_URL'), os.path.join(mount, 'FLEET_PG_URL'))
        self.assertTrue(hook_pg_mode.pg_mode(root))

    def test_environment_url(self):
        root = make_root()
        os.environ['MARVEEN_PG_URL'] = self.URL
        self.assertFalse(hook_pg_mode.pg_mode(root))
        os.environ['FLEET_PG_URL'] = self.URL
        self.assertTrue(hook_pg_mode.pg_mode(root))

    def test_dotenv_line(self):
        root = make_root()
        with open(os.path.join(root, '.env'), 'w') as f:
            f.write('MARVEEN_PG_URL=%s\n' % self.URL)
        self.assertFalse(hook_pg_mode.pg_mode(root))
        with open(os.path.join(root, '.env'), 'a') as f:
            f.write('FLEET_PG_URL=%s\n' % self.URL)
        self.assertTrue(hook_pg_mode.pg_mode(root))

    def test_configured_marker_variable(self):
        root = make_root()
        os.environ['MARVEEN_PG_CONFIGURED'] = '1'
        self.assertFalse(hook_pg_mode.pg_mode(root))
        os.environ['FLEET_PG_CONFIGURED'] = '1'
        self.assertTrue(hook_pg_mode.pg_mode(root))

    def test_store_dir(self):
        root = make_root()
        other = make_root()
        put_marker(other)
        os.environ['CLAUDECLAW_ENV_DIR'] = root
        os.environ['MARVEEN_STORE_DIR'] = os.path.join(other, 'store')
        self.assertFalse(hook_pg_mode.pg_mode(root))
        os.environ['FLEET_STORE_DIR'] = os.path.join(other, 'store')
        self.assertTrue(hook_pg_mode.pg_mode(root))


if __name__ == '__main__':
    unittest.main(verbosity=1)
