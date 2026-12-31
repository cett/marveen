#!/usr/bin/env python3
"""Tests for scripts/gdocs.py, the optional Google Docs connector.

No Google library and no network are used: the libraries are stand-ins (or made unimportable), urlopen is
replaced, and every credential path points into a throw-away directory.

  1. Switched off (no credential file): every command says so, imports nothing, calls nothing.
  2. Switched on: the key or token is used; a missing library is a one-line message.
  3. auth-exchange: no response content reaches the output, the token file is owner-only.

Run: python3 <thisfile>
"""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import types
import unittest
import urllib.error
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SOURCE = os.path.join(os.path.dirname(HERE), 'gdocs.py')
GOOGLE_MODULES = ('google', 'google.oauth2', 'google.oauth2.service_account', 'google.oauth2.credentials',
                  'googleapiclient', 'googleapiclient.discovery')
SECRET = 'ya29.access-token-fixture'
NOT_SET_UP = r'not set up \(.*\)\. See docs/google-docs\.md\.'


def no_google():
    """The libraries cannot be imported (a None entry makes `import` raise ImportError)."""
    return {name: None for name in GOOGLE_MODULES}


def fake_google(seen):
    """Stand-in libraries. `seen` records what the script hands to them."""
    mods = {name: types.ModuleType(name) for name in GOOGLE_MODULES}

    class ServiceAccount:
        @staticmethod
        def from_service_account_file(path, scopes):
            seen['sa_file'] = path
            seen['scopes'] = list(scopes)
            return 'sa-creds'

    def user_credentials(**kwargs):
        seen['user'] = kwargs
        seen['scopes'] = list(kwargs['scopes'])
        return 'user-creds'

    class Documents:
        def documents(self):
            return self

        def get(self, documentId):
            seen['doc'] = documentId
            body = {'body': {'content': [{'paragraph': {'elements': [{'textRun': {'content': 'hello\n'}}]}}]}}
            return types.SimpleNamespace(execute=lambda: body)

    mods['google.oauth2.service_account'].Credentials = ServiceAccount
    mods['google.oauth2'].service_account = mods['google.oauth2.service_account']
    mods['google.oauth2.credentials'].Credentials = user_credentials
    mods['googleapiclient.discovery'].build = lambda *a, **k: Documents()
    return mods


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp)
        env = mock.patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop('GDOCS_SA', None)
        os.environ.pop('GDOCS_SUBJECT', None)
        net = mock.patch('urllib.request.urlopen', side_effect=AssertionError('unexpected network call'))
        self.urlopen = net.start()
        self.addCleanup(net.stop)

    def load(self):
        spec = importlib.util.spec_from_file_location('gdocs_under_test', SOURCE)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        mod.STORE = self.tmp
        mod.OAUTH_CLIENT = os.path.join(self.tmp, '.gdocs-oauth-client.json')
        mod.OAUTH_TOKEN = os.path.join(self.tmp, '.gdocs-oauth.json')
        return mod

    def put(self, name, data):
        path = os.path.join(self.tmp, name)
        with open(path, 'w') as f:
            json.dump(data, f)
        return path

    def run_cli(self, mod, *argv):
        """(exit message or None, stdout)."""
        out = io.StringIO()
        with mock.patch.object(sys, 'argv', ['gdocs.py', *argv]), contextlib.redirect_stdout(out):
            try:
                mod.main()
            except SystemExit as e:
                return str(e.code), out.getvalue()
        return None, out.getvalue()


class SwitchedOff(Case):
    def test_import_needs_no_google_library(self):
        with mock.patch.dict(sys.modules, no_google()):
            self.load()

    def test_every_command_says_it_is_not_set_up(self):
        source = os.path.join(self.tmp, 'in.json')
        with open(source, 'w') as f:
            f.write('[]')
        commands = [('whoami',), ('read', 'doc'), ('replace', 'doc', 'a', 'b'), ('replace-batch', 'doc', source),
                    ('set-content', 'doc', source), ('auth-url',), ('auth-exchange', 'code')]
        with mock.patch.dict(sys.modules, no_google()):
            mod = self.load()
            for argv in commands:
                with self.subTest(argv[0]):
                    message, out = self.run_cli(mod, *argv)
                    self.assertRegex(message or '', NOT_SET_UP)
                    self.assertEqual(out, '')
        self.urlopen.assert_not_called()

    def test_the_real_script_prints_one_line_and_no_traceback(self):
        # A copy in a throw-away tree: its store/ is empty, whatever the installation that runs the test holds.
        scripts = os.path.join(self.tmp, 'scripts')
        os.mkdir(scripts)
        shutil.copy(SOURCE, scripts)
        r = subprocess.run([sys.executable, os.path.join(scripts, 'gdocs.py'), 'read', 'doc'],
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stdout, '')
        self.assertEqual(len(r.stderr.strip().splitlines()), 1, r.stderr)
        self.assertRegex(r.stderr, NOT_SET_UP)


class SwitchedOn(Case):
    def test_a_service_account_key_switches_it_on(self):
        key = self.put('.gdocs-sa.json', {'client_email': 'robot@example.test'})
        seen = {}
        with mock.patch.dict(sys.modules, fake_google(seen)):
            message, out = self.run_cli(self.load(), 'read', 'https://docs.google.com/document/d/abc123/edit')
        self.assertIsNone(message)
        self.assertEqual(out, 'hello\n')
        self.assertEqual((seen['sa_file'], seen['doc']), (key, 'abc123'))

    def test_the_oauth_token_comes_first(self):
        self.put('.gdocs-sa.json', {})
        self.put('.gdocs-oauth.json', {'refresh_token': 'r', 'client_id': 'i', 'client_secret': 's'})
        seen = {}
        with mock.patch.dict(sys.modules, fake_google(seen)):
            message, _ = self.run_cli(self.load(), 'read', 'doc')
        self.assertIsNone(message)
        self.assertEqual(seen['user']['refresh_token'], 'r')
        self.assertNotIn('sa_file', seen)

    def test_a_missing_library_is_a_message(self):
        self.put('.gdocs-sa.json', {})
        with mock.patch.dict(sys.modules, no_google()):
            message, _ = self.run_cli(self.load(), 'read', 'doc')
        self.assertRegex(message, r'dependency is missing .*gdocs-requirements\.txt')


class CodeExchange(Case):
    def setUp(self):
        super().setUp()
        self.put('.gdocs-oauth-client.json', {'installed': {'client_id': 'i', 'client_secret': 's'}})
        self.token_file = os.path.join(self.tmp, '.gdocs-oauth.json')

    def respond(self, body):
        self.urlopen.side_effect = None
        self.urlopen.return_value = io.BytesIO(json.dumps(body).encode())

    def test_a_response_without_refresh_token_is_not_echoed(self):
        self.respond({'access_token': SECRET, 'expires_in': 3599})
        message, out = self.run_cli(self.load(), 'auth-exchange', 'code')
        self.assertIn('no refresh_token', message)
        self.assertNotIn(SECRET, message + out)
        self.assertFalse(os.path.exists(self.token_file))

    def test_an_http_error_is_a_status_without_the_body(self):
        body = io.BytesIO(json.dumps({'error': 'invalid_grant', 'detail': SECRET}).encode())
        self.urlopen.side_effect = urllib.error.HTTPError('https://token.invalid', 400, 'Bad Request', {}, body)
        message, out = self.run_cli(self.load(), 'auth-exchange', 'code')
        self.assertIn('HTTP 400', message)
        self.assertNotIn(SECRET, message + out)

    def test_the_token_file_is_created_owner_only(self):
        # The mode of the creation itself: with every later chmod switched off and no umask to help.
        self.respond({'refresh_token': 'r'})
        mod = self.load()
        old = os.umask(0)
        try:
            with mock.patch('os.chmod'), mock.patch('os.fchmod'):
                message, _ = self.run_cli(mod, 'auth-exchange', 'code')
        finally:
            os.umask(old)
        self.assertIsNone(message)
        self.assertEqual(stat.S_IMODE(os.stat(self.token_file).st_mode), 0o600)

    def test_an_older_wider_token_file_is_narrowed_and_replaced(self):
        with open(self.token_file, 'w') as f:
            f.write('x' * 500)
        os.chmod(self.token_file, 0o644)
        self.respond({'refresh_token': 'r'})
        message, _ = self.run_cli(self.load(), 'auth-exchange', 'code')
        self.assertIsNone(message)
        self.assertEqual(stat.S_IMODE(os.stat(self.token_file).st_mode), 0o600)
        with open(self.token_file) as f:
            self.assertEqual(json.load(f), {'refresh_token': 'r', 'client_id': 'i', 'client_secret': 's'})


if __name__ == '__main__':
    unittest.main()
