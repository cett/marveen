#!/usr/bin/env python3
"""The cutover window driver against a real PostgreSQL 16 cluster and the real window scripts.

What is real: window-driver.sh, window-units.sh, window-backup.sh, window-files.sh, cutover.sh, rehearsal.sh, the old and
the new application (both built with `npm run build` and started with node), PostgreSQL with password logins, the
installers of step 11. What is replaced: launchctl, tmux, crontab (stubs below) and the dashboard port (a free one).
`claude` on PATH is a placeholder as well: it exits 1, and the sandbox refuses to execute any file of that name.
`ps` is a stand-in that answers through pgrep, because a sandboxed process cannot start the setuid /bin/ps.
Everything lives in one throw-away directory with invented data and invented passwords. The driver runs under
sandbox-exec, which refuses every outbound connection except this run's two ports and its own unix sockets, writes under
the real home, reads of the live secrets and the Keychain tool.

Opt-in (it builds the application twice and runs the rehearsal, several minutes per scenario):
  FLEET_WINDOW_PG=1 python3 scripts/__tests__/window-driver-pg.test.py [-k name]
FLEET_WINDOW_PG_NODE_MODULES names the node_modules to link into the throw-away trees (default: the checkout's).
FLEET_WINDOW_PG_KEEP=1 keeps the directory for reading.
"""
import glob
import hashlib
import os
import pathlib
import plistlib
import pty
import re
import secrets
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
DRIVER = os.path.join(REPO, 'scripts', 'cutover', 'window-driver.sh')
PGBIN = os.environ.get('CUTOVER_PG_BIN', '/opt/homebrew/opt/postgresql@16/bin')
NODE_MODULES = os.path.realpath(os.environ.get('FLEET_WINDOW_PG_NODE_MODULES', os.path.join(REPO, 'node_modules')))
REAL_HOME = os.path.realpath(os.path.expanduser('~'))
OLD_SHA = '6bd60cd1da03f956a467965d02f427abf2a86a6d'
NEW_SHA = '458b6168542b172a043568e4d5f1458670adf9d9'
UNITS = ('dashboard', 'channels', 'channel-watchdog', 'channel-keepalive-probe', 'telegram-progress-watchdog')
PFX = 'com.fixture'
MAIN = 'agent-a'
SU = 'window_admin'
# The owner's user-level hook copies. The step 11 installer refreshes the ones it finds, so `back` has to return them.
HOOKS = ('telegram_progress.py', 'telegram_progress_clear.py', 'telegram_progress_reply_clear.py',
         'telegram_progress_watchdog.py')
# A mistyped condition in a driver script does not stop it: it only leaves this on the output and skips the branch.
BASH_ERROR = re.compile(r'missing .?\]|syntax error|command not found|unbound variable')
LIVE_PG_SOCKET = '/private/tmp/.s.PGSQL.5432'
# Tries one connection and closes it. Nothing is ever sent: two of the targets are the live installation.
PROBE = r'''
import socket, sys
kind, target = sys.argv[1], sys.argv[2]
s = socket.socket(socket.AF_UNIX if kind == 'unix' else socket.AF_INET)
s.settimeout(2)
try:
    s.connect(target if kind == 'unix' else ('127.0.0.1', int(target)))
    print('connected')
except PermissionError:
    print('refused')
except OSError as e:
    print(type(e).__name__)
'''

ENABLED = (os.environ.get('FLEET_WINDOW_PG') == '1' and sys.platform == 'darwin'
           and os.path.exists(os.path.join(PGBIN, 'initdb')) and os.path.isdir(NODE_MODULES))


def free_port():
    while True:
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            port = s.getsockname()[1]
        if port not in (5432, 3420):
            return port


def sh(args, env=None, cwd=None, check=True, timeout=900):
    p = subprocess.run(args, env=env, cwd=cwd, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
    if check and p.returncode != 0:
        raise AssertionError('%s: exit %d\n%s\n%s' % (' '.join(args[:4]), p.returncode, p.stdout[-4000:], p.stderr[-4000:]))
    return p


# ---------------------------------------------------------------------------------------------------------------- stubs

# One python file behind the three stub names. State: <base>/stub/. The `dashboard` unit runs the real application of the
# live folder, as launchd would. When it is stopped, and again before it is started, the database is photographed.
STUB = r'''#!/usr/bin/env python3
import json, os, plistlib, signal, subprocess, sys, time
BASE = os.environ['WDPG_BASE']
STUB = os.path.join(BASE, 'stub')
STATE = os.path.join(STUB, 'state.json')
name = os.path.basename(sys.argv[0])
args = sys.argv[1:]

def load():
    try:
        return json.load(open(STATE))
    except FileNotFoundError:
        return {'loaded': [], 'disabled': [], 'tmux': False, 'app': None}

def save(s):
    json.dump(s, open(STATE + '.new', 'w'))
    os.replace(STATE + '.new', STATE)

def note(text):
    with open(os.path.join(STUB, 'calls.log'), 'a') as fh:
        fh.write(name + ' ' + text + '\n')

def snapshot(when):
    n = len([f for f in os.listdir(STUB) if f.startswith('snap-')])
    subprocess.run([sys.executable, os.path.join(STUB, 'snapshot.py'), os.path.join(STUB, 'snap-%02d-%s' % (n, when))],
                   check=False)

def start_app(s, plist):
    env = {k: os.environ[k] for k in ('PATH', 'HOME', 'TMPDIR', 'WDPG_BASE') if k in os.environ}
    env.update(plist.get('EnvironmentVariables', {}))
    env['WEB_ONLY'] = 'true'
    with open(os.path.join(STUB, 'app.log'), 'ab') as log:
        p = subprocess.Popen(['node', 'dist/index.js'], cwd=os.path.join(BASE, 'work', 'live'), env=env,
                             stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    s['app'] = p.pid

def stop_app(s):
    pid = s.get('app')
    if not pid:
        return
    try:
        os.kill(pid, signal.SIGTERM)
        for _ in range(100):  # whoever started it has exited, so it is reaped and the signal 0 raises once it is gone
            os.kill(pid, 0)
            time.sleep(0.1)
        else:
            os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    s['app'] = None

def label_of(target):
    return target.split('/', 2)[-1]

def bootstrap(s, path):
    with open(path, 'rb') as fh:
        plist = plistlib.load(fh)
    label = plist['Label']
    if label in s['disabled']:
        print('stub launchctl: service is disabled', file=sys.stderr)
        sys.exit(5)
    if label in s['loaded']:
        return
    if label.endswith('.dashboard'):
        snapshot('before-app-start')
        start_app(s, plist)
    if label.endswith('.channels'):
        s['tmux'] = True
    s['loaded'].append(label)

def launchctl():
    s = load()
    verb = args[0]
    if verb != 'print':
        note(' '.join(args))
    if verb == 'print':
        sys.exit(0 if label_of(args[1]) in s['loaded'] else 113)
    if verb == 'bootout':
        label = label_of(args[1])
        if label not in s['loaded']:
            sys.exit(3)
        s['loaded'].remove(label)
        if label.endswith('.dashboard'):
            stop_app(s)
            snapshot('after-app-stop')
    elif verb == 'bootstrap':
        bootstrap(s, args[2])
    elif verb == 'load':
        bootstrap(s, args[1])
    elif verb == 'unload':
        label = os.path.basename(args[1])[:-len('.plist')]
        if label in s['loaded']:
            s['loaded'].remove(label)
    elif verb == 'disable':
        s['disabled'] = sorted(set(s['disabled']) | {label_of(args[1])})
    elif verb == 'enable':
        s['disabled'] = [x for x in s['disabled'] if x != label_of(args[1])]
    elif verb == 'print-disabled':
        for label in s['disabled']:
            print('\t"%s" => disabled' % label)
    elif verb == 'getenv':
        pass
    elif verb == 'list':
        for label in s['loaded']:
            print('%s\t0\t%s' % (s['app'] if label.endswith('.dashboard') and s['app'] else 1, label))
    else:
        print('stub launchctl: unknown verb', verb, file=sys.stderr)
        sys.exit(64)
    save(s)

def tmux():
    s = load()
    if args[:1] in (['ls'], ['list-sessions']):
        if not s['tmux']:
            sys.exit(1)
        print('%s-channels: 1 windows' % os.environ.get('WDPG_MAIN', 'agent-a'))
    elif args[:1] == ['has-session']:
        sys.exit(0 if s['tmux'] and args[-1].lstrip('=').endswith('-channels') else 1)
    elif args[:1] == ['kill-server']:
        note('kill-server')
        s['tmux'] = False
        save(s)
    else:
        sys.exit(1)

def ps():
    """/bin/ps is setuid, which the sandbox cannot start, and the driver asks it for the command line of its trial
    server before it signals it. That one question is answered through pgrep; everything else goes to the real ps."""
    if args[:3] == ['-o', 'command=', '-p']:
        for line in subprocess.run(['/usr/bin/pgrep', '-fl', '.'], capture_output=True, text=True).stdout.splitlines():
            pid, _, command = line.partition(' ')
            if pid == args[3]:
                print(command)
                return
        sys.exit(1)
    os.execv('/bin/ps', ['ps'] + args)

if name == 'ps':
    ps()
elif name == 'launchctl':
    launchctl()
elif name == 'tmux':
    tmux()
elif name == 'crontab':
    sys.exit(1 if args == ['-l'] else 64)
elif name == 'claude':
    sys.exit(1)
'''

# One text of the whole database: schema, rows, owners, grants, the roles with their verifiers, the databases, and the
# sequence positions. The database is `marveen` or `fleet`, whichever exists.
SNAPSHOT = r'''
import os, subprocess, sys
base = os.environ['WDPG_BASE']
port = open(os.path.join(base, 'stub', 'pgport')).read().strip()
env = {'PATH': os.environ['PATH'], 'PGPASSFILE': os.path.join(base, 'stub', 'pgpass'), 'LC_ALL': 'C'}
target = ['-h', '127.0.0.1', '-p', port, '-U', 'window_admin', '-w']

def run(args):
    return subprocess.run(args, env=env, capture_output=True, text=True, check=True).stdout

def sql(db, text):
    return run(['psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'] + target + ['-d', db, '-c', text])

names = sql('postgres', "select datname from pg_database where datname in ('marveen','fleet') order by 1").split()
out = ['database-names: ' + ','.join(names)]
dump = run(['pg_dump'] + target + ['-d', names[0]])
out += [l for l in dump.splitlines() if not l.startswith(('\\restrict', '\\unrestrict'))]
out.append(sql('postgres', "select rolname, rolsuper, rolcreatedb, rolbypassrls, rolcanlogin, md5(coalesce(rolpassword,'')) from pg_authid order by 1"))
out.append(sql('postgres', "select datname, datistemplate, pg_get_userbyid(datdba), datacl from pg_database order by 1"))
out.append(sql(names[0], "select schemaname || '.' || sequencename || '=' || coalesce(last_value::text,'unused') from pg_sequences order by 1"))
open(sys.argv[1], 'w').write('\n'.join(out) + '\n')
'''


def bash_errors(terminal, driver_dir):
    """The lines that carry a shell error, from the terminal and from every step output the driver wrote."""
    found = [('terminal', line) for line in terminal.splitlines() if BASH_ERROR.search(line)]
    for folder, _, files in os.walk(driver_dir):
        if os.path.basename(folder) != 'out':
            continue
        for name in files:
            with open(os.path.join(folder, name), errors='replace') as fh:
                found += [(name, line.rstrip('\n')) for line in fh if BASH_ERROR.search(line)]
    return found


def snapshot_parts(path):
    """The snapshot as (rows of each table, sorted; everything else). Row order in a dump moves with updates, content
    does not."""
    tables, rest, current = {}, [], None
    with open(path) as fh:
        lines = fh.readlines()
    for line in lines:
        if current is None and line.startswith('COPY ') and line.rstrip().endswith('FROM stdin;'):
            current = line.split()[1]
            tables[current] = []
        elif current is not None:
            if line == '\\.\n':
                tables[current].sort()
                current = None
            else:
                tables[current].append(line.rstrip('\n'))
        else:
            rest.append(line.rstrip('\n'))
    return tables, rest


def unexplained_by_a_boot(a, b):
    """The differences between two photographs that a boot of the new application (the step 9 trial, or `start`) does not
    account for. A boot adds audit rows, writes its two boot markers, decays the salience of memories, and uses up ids
    of two sequences. `back` reverts the names in place and keeps what was written, so these stay; anything else is
    reported."""
    ta, ra = snapshot_parts(a)
    tb, rb = snapshot_parts(b)
    out = []
    for name in sorted(set(ta) | set(tb)):
        left, right = ta.get(name), tb.get(name)
        if left == right:
            continue
        if left is not None and right is not None:
            if name == 'public.agent_audit_log' and set(left) <= set(right):
                continue
            markers = ('last_boot\t', 'clean_shutdown\t')
            if name == 'public.system_config' and ([r for r in left if not r.startswith(markers)] ==
                                                   [r for r in right if not r.startswith(markers)]):
                continue
            decayed = lambda rows: sorted(r.split('\t')[:5] + r.split('\t')[6:] for r in rows)
            if name == 'public.memories' and decayed(left) == decayed(right):
                continue
        out.append('table %s' % name)
    moved = re.compile(r'(agent_audit_log_id_seq|api_tokens_id_seq)')
    gone = [l for l in ra if l not in set(rb) and not moved.search(l)]
    new = [l for l in rb if l not in set(ra) and not moved.search(l)]
    if gone or new:
        out.append('outside the rows: before only %r, after only %r' % (gone[:8], new[:8]))
    return out


def snapshot_diff(a, b):
    ta, ra = snapshot_parts(a)
    tb, rb = snapshot_parts(b)
    out = []
    for name in sorted(set(ta) | set(tb)):
        left, right = ta.get(name), tb.get(name)
        if left != right:
            out.append('table %s: %s rows before, %s after' % (name, None if left is None else len(left),
                                                              None if right is None else len(right)))
    if ra != rb:
        gone = [l for l in ra if l not in set(rb)][:8]
        new = [l for l in rb if l not in set(ra)][:8]
        out.append('outside the rows: before only %r, after only %r' % (gone, new))
    return out


# ---------------------------------------------------------------------------------------------------------------- setup

class World:
    """One throw-away installation. `golden` is built once; every scenario starts from a fresh copy of it in `work`."""

    def __init__(self):
        self.base = os.path.realpath(tempfile.mkdtemp(prefix='wdpg-'))
        self.port, self.app_port = free_port(), free_port()
        self.work = os.path.join(self.base, 'work')
        self.golden = os.path.join(self.base, 'golden')
        self.live = os.path.join(self.work, 'live')
        self.home = os.path.join(self.work, 'home')
        self.bk = os.path.join(self.work, 'bk')
        self.data = os.path.join(self.work, 'pgdata')
        self.tree = os.path.join(self.base, 'tree')
        self.stub = os.path.join(self.base, 'stub')
        self.tmp = os.path.join(self.base, 'tmp')
        token = secrets.token_hex(6)
        # the superuser password has the two characters a passfile has to escape; the others sit in URLs
        self.pw = {'su': 'Su:pw\\' + token, 'owner': 'Ow-pw-' + token, 'app': 'Ap-pw-' + token,
                   'backup': 'Bk-pw-' + token, 'drill': 'Dr-pw-' + token}
        for d in (self.work, self.stub, self.tmp):
            os.makedirs(d)
        self._stubs()

    # -- environment

    def env(self, home=None):
        return {'PATH': '%s:%s:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin' % (os.path.join(self.stub, 'bin'), PGBIN),
                'HOME': home or self.home, 'TMPDIR': self.tmp, 'WDPG_BASE': self.base, 'LANG': 'en_US.UTF-8',
                'DASHBOARD_BASE_URL': 'http://127.0.0.1:%d' % self.app_port,
                'npm_config_cache': os.path.join(self.base, 'npm-cache'), 'npm_config_update_notifier': 'false'}

    def driver_env(self):
        env = self.env()
        env.update({'WINDRV_TEST': '1', 'WINDRV_LIVE': self.live, 'WINDRV_TREE': self.tree, 'WINDRV_BK': self.bk,
                    'WINDRV_HOME': self.home, 'WINDRV_PORT': str(self.port), 'WINDRV_APP_PORT': str(self.app_port),
                    'WINDRV_PFX': PFX, 'WINDRV_SU': SU, 'WINDRV_HOST': '127.0.0.1', 'WINDRV_NEW_SHA': NEW_SHA,
                    'WIN_LABEL_PREFIX': PFX, 'CUTOVER_PG_BIN': PGBIN})
        return env

    def profile(self):
        deny_read = [os.path.join(REAL_HOME, p) for p in (
            'marveen/.env', 'marveen/store', 'marveen/agents', 'marveen/.agent-token', 'fleet-cutover', 'fleet-cutover-tree',
            'Library/Keychains', 'Library/LaunchAgents', '.claude', '.claude.json', '.ssh')]
        # An allow list, not "localhost except the live ports": a named denial next to an allow of localhost:* does not
        # take effect. The second socket rule is for `rehearsal.sh --from-dump`, which listens under /tmp only.
        rules = ['(version 1)', '(allow default)',
                 '(deny network-outbound)',
                 '(allow network-outbound (remote ip "localhost:%d") (remote ip "localhost:%d")'
                 ' (remote unix-socket (subpath "%s"))'
                 ' (remote unix-socket (regex #"^/private/tmp/cutover-rehearsal-[^/]*/sock/")))'
                 % (self.port, self.app_port, self.base),
                 '(deny file-write* (subpath "%s"))' % REAL_HOME,
                 '(deny file-read-data (regex #"^%s/\\.pgpass"))' % REAL_HOME,
                 '(deny process-exec (literal "/usr/bin/security"))',
                 '(deny process-exec (regex #"/claude$"))']
        rules += ['(deny file-read-data (subpath "%s"))' % p for p in deny_read]
        return ''.join(rules)

    def assert_sandbox(self):
        """The negative control, run inside the sandbox. setUpClass runs it before any window script is started, so a
        sandbox that lets a live port through stops the whole round."""
        def listener(family, address):
            s = socket.socket(family)
            try:
                s.bind(address)
                s.listen(8)
            except OSError:  # something of this world already listens there
                s.close()
                return None
            return s

        own = os.path.join(self.tmp, 'p.s')
        unlisted = listener(socket.AF_INET, ('127.0.0.1', 0))
        servers = [unlisted, listener(socket.AF_INET, ('127.0.0.1', self.port)),
                   listener(socket.AF_INET, ('127.0.0.1', self.app_port)), listener(socket.AF_UNIX, own)]
        try:
            expected = (('tcp', 5432, 'refused'), ('unix', LIVE_PG_SOCKET, 'refused'), ('tcp', 3420, 'refused'),
                        ('tcp', unlisted.getsockname()[1], 'refused'), ('tcp', self.port, 'connected'),
                        ('tcp', self.app_port, 'connected'), ('unix', own, 'connected'))
            for kind, target, want in expected:
                got = sh(['/usr/bin/sandbox-exec', '-p', self.profile(), sys.executable, '-c', PROBE, kind,
                          str(target)]).stdout.strip()
                if got != want:
                    raise AssertionError('sandbox control: %s %s is %r, expected %r' % (kind, target, got, want))
        finally:
            for s in servers:
                if s:
                    s.close()
            if os.path.exists(own):
                os.remove(own)

    def _stubs(self):
        bindir = os.path.join(self.stub, 'bin')
        os.makedirs(bindir)
        for name in ('launchctl', 'tmux', 'crontab', 'claude', 'ps'):
            path = os.path.join(bindir, name)
            with open(path, 'w') as fh:
                fh.write(STUB)
            os.chmod(path, 0o755)
        with open(os.path.join(self.stub, 'snapshot.py'), 'w') as fh:
            fh.write(SNAPSHOT)
        with open(os.path.join(self.stub, 'pgport'), 'w') as fh:
            fh.write(str(self.port))
        esc = self.pw['su'].replace('\\', '\\\\').replace(':', '\\:')
        self.write(os.path.join(self.stub, 'pgpass'), '127.0.0.1:%d:*:%s:%s\n' % (self.port, SU, esc), 0o600)

    @staticmethod
    def write(path, text, mode=0o644):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w') as fh:
            fh.write(text)
        os.chmod(path, mode)

    # -- database

    def pg(self, verb):
        if verb == 'start':
            sh([os.path.join(PGBIN, 'pg_ctl'), '-D', self.data, '-l', os.path.join(self.work, 'pg.log'), '-w', '-t', '60', '-o',
                "-p %d -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" % self.port, 'start'], env=self.env())
        elif os.path.exists(os.path.join(self.data, 'postmaster.pid')):
            sh([os.path.join(PGBIN, 'pg_ctl'), '-D', self.data, '-m', 'immediate', '-w', 'stop'], env=self.env(), check=False)

    def sql(self, text, db='postgres', role=SU, password=None):
        env = self.env()
        if password is None:  # from the passfile: these calls run while a driver's process list is being watched
            env['PGPASSFILE'] = os.path.join(self.stub, 'pgpass')
        else:
            env['PGPASSWORD'] = password
        return sh(['psql', '-X', '-q', '-A', '-t', '-w', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', str(self.port),
                   '-U', role, '-d', db, '-c', text], env=env).stdout.strip()

    def databases(self):
        return self.sql("select string_agg(datname, ',' order by datname) from pg_database where not datistemplate "
                        "or datname like '%drill%'")

    def _cluster(self):
        pwfile = os.path.join(self.base, 'stub', 'initpw')
        self.write(pwfile, self.pw['su'] + '\n', 0o600)
        sh([os.path.join(PGBIN, 'initdb'), '-D', self.data, '-U', SU, '--auth=scram-sha-256', '--pwfile=' + pwfile,
            '--encoding=UTF8', '--locale=en_US.UTF-8'], env=self.env())
        os.remove(pwfile)
        self.pg('start')
        pw = self.pw
        # roles, template and database as rehearsal.sh makes the old installation
        for text in ("CREATE ROLE marveen_owner LOGIN PASSWORD '%s' NOSUPERUSER NOBYPASSRLS" % pw['owner'],
                     "CREATE ROLE marveen_app LOGIN PASSWORD '%s' NOSUPERUSER NOBYPASSRLS" % pw['app'],
                     "CREATE ROLE marveen_backup LOGIN PASSWORD '%s' NOSUPERUSER BYPASSRLS" % pw['backup'],
                     "CREATE ROLE marveen_drill LOGIN CREATEDB NOSUPERUSER NOBYPASSRLS PASSWORD '%s'" % pw['drill'],
                     'CREATE DATABASE marveen_drill_tpl', 'CREATE DATABASE marveen OWNER marveen_owner'):
            self.sql(text)
        for db in ('marveen_drill_tpl', 'marveen'):
            self.sql('CREATE EXTENSION vector; CREATE EXTENSION unaccent', db=db)
        self.sql('ALTER DATABASE marveen_drill_tpl IS_TEMPLATE true')
        env = self.env()
        env['PGPASSWORD'] = pw['owner']
        sh([os.path.join(NODE_MODULES, '.bin', 'tsx'), os.path.join(self.tree, 'scripts/cutover/rehearsal-chain.ts'),
            os.path.join(self.live, 'src/migrations-pg'), '127.0.0.1', str(self.port), 'marveen', 'marveen_owner'],
           env=env, cwd=self.tree)
        self.sql("GRANT USAGE ON SCHEMA public, app TO marveen_backup;"
                 "GRANT SELECT ON ALL TABLES IN SCHEMA public TO marveen_backup;"
                 "GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO marveen_backup;"
                 "ALTER DEFAULT PRIVILEGES FOR ROLE marveen_owner IN SCHEMA public GRANT SELECT ON TABLES TO marveen_backup;"
                 "ALTER DEFAULT PRIVILEGES FOR ROLE marveen_owner IN SCHEMA public GRANT SELECT ON SEQUENCES TO marveen_backup;"
                 "INSERT INTO egress_allowlist (value, type) VALUES ('invented.invalid', 'domain');"
                 "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at) "
                 "VALUES ('invented', 'invented row', 'semantic', 1, 1);"
                 "INSERT INTO idea_box (id, title, created_at, updated_at) VALUES ('invented', 'invented idea', 1, 1)",
                 db='marveen')
        # Step 1 also requires these two scheduled tasks. Their commands do nothing here.
        for name in ('nightly-backup', 'weekly-restore-drill'):
            self.sql("INSERT INTO schedules (id, schedule, agent, type, command) VALUES ('%s', '0 3 * * 0', '%s', "
                     "'command', '/usr/bin/true')" % (name, MAIN), db='marveen')
        # Step 1 asks the running installation's API as the main agent, so the installation has that agent's token. It is
        # fixture data like the rows above: an invented value in the file, its hash in the throw-away database.
        raw = secrets.token_hex(32)
        self.write(os.path.join(self.live, '.agent-token'), raw + '\n', 0o600)
        self.sql("INSERT INTO api_tokens (token_hash, name, role, agent_id, created_at) VALUES ('%s', 'main-agent:%s', "
                 "'admin', '%s', 1)" % (hashlib.sha256(raw.encode()).hexdigest(), MAIN, MAIN), db='marveen')

    # -- files

    def _trees(self):
        for path, ref, branch in ((self.tree, NEW_SHA, None), (self.live, OLD_SHA, 'develop')):
            sh(['git', 'clone', '--quiet', '--no-hardlinks', '--no-checkout', REPO, path])
            sh(['git', '-C', path, 'config', 'core.hooksPath', os.path.join(path, '.git', 'hooks')])
            sh(['git', '-C', path, 'config', '--unset', 'core.hooksPath'])
            if branch:
                sh(['git', '-C', path, 'checkout', '--quiet', '-B', branch, ref])
            else:
                sh(['git', '-C', path, 'checkout', '--quiet', '--detach', ref])
            os.symlink(NODE_MODULES, os.path.join(path, 'node_modules'))
            with open(os.path.join(path, '.git', 'info', 'exclude'), 'a') as fh:
                fh.write('node_modules\n')
        common = sh(['git', '-C', self.live, 'rev-parse', '--git-common-dir']).stdout.strip()
        if common != '.git':
            raise AssertionError('the live folder is not its own repository: the hook installers would write elsewhere')

    def _env_files(self):
        url = 'postgres://%s:%s@127.0.0.1:%d/marveen'
        self.write(os.path.join(self.live, '.env'), ''.join(line + '\n' for line in (
            'MAIN_AGENT_ID=' + MAIN, 'SERVICE_ID=' + PFX[len('com.'):], 'BOT_NAME=Fixture', 'OWNER_NAME=Owner',
            'WEB_PORT=%d' % self.app_port, 'MARVEEN_DASHBOARD_ORIGIN=http://127.0.0.1:%d' % self.app_port,
            'MARVEEN_PG_URL=' + url % ('marveen_app', self.pw['app'], self.port),
            'MARVEEN_PG_MIGRATE_URL=' + url % ('marveen_owner', self.pw['owner'], self.port))), 0o600)
        self.write(os.path.join(self.live, 'agents', 'agent-b', '.env'), 'MARVEEN_PG_URL=' +
                   url % ('marveen_app', self.pw['app'], self.port) + '\n', 0o600)
        agents = os.path.join(self.home, 'Library', 'LaunchAgents')
        os.makedirs(agents)
        for unit in UNITS:
            with open(os.path.join(agents, '%s.%s.plist' % (PFX, unit)), 'wb') as fh:
                plistlib.dump({'Label': '%s.%s' % (PFX, unit), 'ProgramArguments': ['/usr/bin/true'],
                               'EnvironmentVariables': {'MARVEEN_FIXTURE_UNIT': unit}}, fh)
        for name, user, database, password in (('backup', 'marveen_backup', 'marveen', 'backup'),
                                               ('drill', 'marveen_drill', '*', 'drill')):
            self.write(os.path.join(self.home, '.pgpass-marveen-' + name),
                       '127.0.0.1:%d:%s:%s:%s\n' % (self.port, database, user, self.pw[password]), 0o600)
        sh(['/bin/bash', os.path.join(self.tree, 'scripts/cutover/window-files.sh'), 'passfiles', '--home', self.home,
            '--apply'], env=self.env())
        # The application wants a `claude` to exist. The sandbox refuses to execute any, which also hides the stub from
        # `which`; its fallback only asks whether the file is there under ~/.local/bin.
        self.write(os.path.join(self.home, '.local', 'bin', 'claude'), '#!/bin/sh\nexit 1\n', 0o755)
        for hook in HOOKS:  # invented old copies: they differ from the repository's, so the installer rewrites them
            self.write(os.path.join(self.home, '.claude', 'hooks', hook), '# fixture: old copy of %s\n' % hook, 0o755)
        os.makedirs(self.bk)
        os.makedirs(os.path.join(self.live, 'store'), exist_ok=True)

    def build(self):
        started = time.time()
        self._trees()
        sh(['npm', 'run', 'build'], env=self.env(), cwd=self.live)
        self._env_files()
        self._cluster()
        self.units_up()
        self.wait_http()
        self.units_down()
        self.pg('stop')
        sh(['/bin/cp', '-Rpc', self.work, self.golden])
        print('fixture built in %.0f s, old app booted once' % (time.time() - started), flush=True)

    def kept_files(self):
        """Mode and bytes of every file `back` has to return: the env files, the plists, the old hook copies."""
        paths = [os.path.join(self.live, '.env')]
        paths += glob.glob(os.path.join(self.live, 'agents', '*', '.env'))
        paths += glob.glob(os.path.join(self.home, 'Library', 'LaunchAgents', '*.plist'))
        paths += [os.path.join(self.home, '.claude', 'hooks', hook) for hook in HOOKS]
        kept = {}
        for path in paths:
            if os.path.exists(path):
                with open(path, 'rb') as fh:
                    kept[os.path.relpath(path, self.work)] = (os.stat(path).st_mode & 0o777, fh.read())
        return kept

    @staticmethod
    def changed_files(before, after):
        """Names only: the contents hold passwords."""
        return sorted(name for name in set(before) | set(after) if before.get(name) != after.get(name))

    # -- life cycle of a scenario

    def units_up(self):
        """The running old installation: all five units loaded, the old dashboard serving."""
        agents = os.path.join(self.home, 'Library', 'LaunchAgents')
        for unit in UNITS:
            sh([os.path.join(self.stub, 'bin', 'launchctl'), 'bootstrap', 'gui/0',
                os.path.join(agents, '%s.%s.plist' % (PFX, unit))], env=self.env())

    def units_down(self):
        for unit in UNITS:
            sh([os.path.join(self.stub, 'bin', 'launchctl'), 'bootout', 'gui/0/%s.%s' % (PFX, unit)], env=self.env(),
               check=False)
        self.clear_stub_records()

    def clear_stub_records(self):
        for name in os.listdir(self.stub):
            if name.startswith('snap-') or name in ('state.json', 'calls.log'):
                os.remove(os.path.join(self.stub, name))

    def wait_http(self, seconds=90):
        end = time.time() + seconds
        while time.time() < end:
            with socket.socket() as s:
                if s.connect_ex(('127.0.0.1', self.app_port)) == 0:
                    return
            time.sleep(0.5)
        raise AssertionError('the application did not open its port:\n' + self.read(os.path.join(self.stub, 'app.log'))[-4000:])

    @staticmethod
    def read(path):
        try:
            with open(path, errors='replace') as fh:
                return fh.read()
        except FileNotFoundError:
            return ''

    def reset(self):
        self.stop_processes()
        shutil.rmtree(self.work)
        sh(['/bin/cp', '-Rpc', self.golden, self.work])
        shutil.rmtree(self.tmp)
        os.makedirs(self.tmp)
        self.clear_stub_records()
        self.pg('start')
        self.units_up()
        self.wait_http()
        self.clear_stub_records_keep_state()
        self.new_dump()

    def clear_stub_records_keep_state(self):
        for name in os.listdir(self.stub):
            if name.startswith('snap-') or name == 'calls.log':
                os.remove(os.path.join(self.stub, name))

    def new_dump(self):
        """The nightly dump the check rehearses on."""
        backups = os.path.join(self.live, 'backups')
        os.makedirs(backups, exist_ok=True)
        path = os.path.join(backups, 'marveen-%s.dump' % time.strftime('%Y%m%d-%H%M%S'))
        env = self.env()
        env['PGPASSWORD'] = self.pw['backup']
        sh(['pg_dump', '-w', '-Fc', '-h', '127.0.0.1', '-p', str(self.port), '-U', 'marveen_backup', '-d', 'marveen', '-f', path], env=env)
        digest = sh(['shasum', '-a', '256', path]).stdout.split()[0]
        self.write(path + '.sha256', '%s  %s\n' % (digest, os.path.basename(path)))

    def stop_processes(self):
        # everything this world started carries its directory on the command line, or is the recorded application
        try:
            state = self.read(os.path.join(self.stub, 'state.json'))
            pid = re.search(r'"app": (\d+)', state)
            if pid:
                try:
                    os.kill(int(pid.group(1)), signal.SIGKILL)
                except ProcessLookupError:
                    pass
            holder = subprocess.run(['/usr/sbin/lsof', '-nP', '-iTCP:%d' % self.app_port, '-sTCP:LISTEN', '-t'],
                                    capture_output=True, text=True)
            for line in holder.stdout.split():
                os.kill(int(line), signal.SIGKILL)
        finally:
            self.pg('stop')  # the throw-away cluster stops whatever happened above

    def destroy(self):
        self.stop_processes()
        if os.environ.get('FLEET_WINDOW_PG_KEEP') == '1':
            print('kept', self.base)
        else:
            shutil.rmtree(self.base, ignore_errors=True)


class Driver:
    """One run of window-driver.sh in its own terminal, as the owner types it."""

    def __init__(self, world, command):
        self.world, self.out = world, b''
        args = ['/usr/bin/sandbox-exec', '-p', world.profile(), '/bin/bash', DRIVER, command]
        env = world.driver_env()
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            # The signals as the owner's Terminal leaves them. A shell that started this test with `&` leaves SIGINT
            # ignored, bash cannot trap a signal ignored on entry, and the interrupt scenarios would then test nothing.
            # Python itself ignores SIGPIPE, which execve would hand on to the driver.
            for sig in (signal.SIGINT, signal.SIGQUIT, signal.SIGPIPE):
                signal.signal(sig, signal.SIG_DFL)
            os.chdir(world.base)
            os.execve(args[0], args, env)
        self.status = None
        self.seen_in_ps = []
        self._stop = threading.Event()
        self._sampler = threading.Thread(target=self._sample_ps, daemon=True)
        self._sampler.start()

    def _sample_ps(self):
        while not self._stop.is_set():
            # command line and environment of every process of this user
            listing = subprocess.run(['ps', '-axwwE', '-o', 'command='], capture_output=True, text=True, errors='replace').stdout
            for role in ('su', 'owner', 'app'):
                for line in listing.splitlines():
                    if self.world.pw[role] in line:
                        self.seen_in_ps.append((role, line.split()[0]))
            time.sleep(0.1)

    def _pump(self, timeout):
        ready, _, _ = select.select([self.fd], [], [], timeout)
        if not ready:
            return True
        try:
            chunk = os.read(self.fd, 65536)
        except OSError:
            return False
        self.out += chunk
        return bool(chunk)

    @property
    def text(self):
        return self.out.decode('utf-8', 'replace').replace('\r\n', '\n')

    def wait_for(self, needle, timeout=600):
        end = time.time() + timeout
        while needle not in self.text:
            if time.time() > end or not self._pump(0.05):
                if needle in self.text:
                    return
                raise AssertionError('no %r in the output:\n%s' % (needle, self.text[-5000:]))

    def answer(self, prompt, reply, timeout=600):
        self.wait_for(prompt, timeout)
        time.sleep(0.3)  # read -s switches the echo off after the prompt is out
        os.write(self.fd, reply.encode() + b'\n')

    def passwords(self, all_three=True):
        self.answer('superuser password: ', self.world.pw['su'])
        if all_three:
            self.answer('owner password (marveen_owner and fleet_owner): ', self.world.pw['owner'])
            self.answer('app password (marveen_app and fleet_app): ', self.world.pw['app'])

    def abandon(self):
        """Cleanup of a run a failed scenario left behind. macOS answers EPERM for a group that holds only unreaped
        processes: that is reported, with what is left, so it does not hide why the scenario failed."""
        self._stop.set()
        try:
            os.killpg(self.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            rows = subprocess.run(['ps', '-ax', '-o', 'pid=,pgid=,stat=,comm='], capture_output=True, text=True).stdout
            left = [r.strip() for r in rows.splitlines() if r.split()[1:2] == [str(self.pid)]]
            print('\n  cleanup: not permitted to signal process group %d, left behind: %s' % (self.pid, left))

    def finish(self, timeout=900):
        end = time.time() + timeout
        while self.status is None:
            alive = self._pump(0.1)
            pid, status = os.waitpid(self.pid, os.WNOHANG)
            if pid:
                while self._pump(0.2) and select.select([self.fd], [], [], 0)[0]:
                    pass
                self.status = os.waitstatus_to_exitcode(status)
            elif time.time() > end:
                os.killpg(self.pid, signal.SIGKILL)
                raise AssertionError('the driver did not end:\n' + self.text[-5000:])
            elif not alive:
                time.sleep(0.1)
        self._stop.set()
        self._sampler.join()
        os.close(self.fd)
        errors = bash_errors(self.text, os.path.join(self.world.bk, 'window', 'driver'))
        if errors:
            raise AssertionError('shell errors in the driver output: %r' % errors[:10])
        return self.status


# ------------------------------------------------------------------------------------------------------------ scenarios

@unittest.skipUnless(ENABLED, 'opt-in: FLEET_WINDOW_PG=1 on macOS with PostgreSQL 16 and node_modules')
class WindowDriverRealPg(unittest.TestCase):
    world = None

    @classmethod
    def setUpClass(cls):
        cls.world = World()
        try:
            cls.world.assert_sandbox()
            cls.world.build()
        except BaseException:
            cls.world.destroy()
            raise

    @classmethod
    def tearDownClass(cls):
        cls.world.destroy()

    def setUp(self):
        self.w = self.world
        self.w.reset()
        self.runs = []

    def tearDown(self):
        try:
            for d in self.runs:
                if d.status is None:
                    d.abandon()
        finally:
            self.w.stop_processes()

    # -- steps the owner types

    def drive(self, command):
        d = Driver(self.w, command)
        self.runs.append(d)
        return d

    def check(self):
        d = self.drive('check')
        d.passwords(all_three=False)
        d.answer('Type igen to go on: ', 'igen')
        self.assertEqual(d.finish(), 0, d.text[-6000:])
        self.assertIn('MEHET: check-', d.text)
        return d

    def start_cutover(self):
        self.before_cutover = self.w.kept_files()
        hooks = [name for name in self.before_cutover if os.path.basename(name) in HOOKS]
        self.assertEqual(len(hooks), len(HOOKS), 'the fixture lost its old hook copies: %s' % hooks)
        d = self.drive('cutover')
        d.passwords()
        d.answer('Type cutover to stop the services', 'cutover')
        return d

    def cutover(self):
        d = self.start_cutover()
        d.answer('Type rendben when all four are fine: ', 'rendben')
        self.assertEqual(d.finish(), 0, d.text[-6000:])
        self.assertIn('GO: the steps 0-9 passed', d.text)
        return d

    def start(self):
        d = self.drive('start')
        d.answer("Type 'dashboard ok' once", 'dashboard ok')
        self.assertEqual(d.finish(), 0, d.text[-6000:])
        self.assertIn('OK step=st11', d.text)
        return d

    def back(self, after_start=False):
        d = self.drive('back')
        d.passwords(all_three=False)
        if after_start:
            d.answer('Type back after start to go on: ', 'back after start')
        self.assertEqual(d.finish(), 0, d.text[-6000:])
        self.assertIn('OK back: the run is closed', d.text)
        return d

    # -- assertions

    def snapshots(self, kind):
        return sorted(os.path.join(self.w.stub, f) for f in os.listdir(self.w.stub) if f.startswith('snap-') and f.endswith(kind))

    def git_head(self):
        return sh(['git', '-C', self.w.live, 'rev-parse', 'HEAD']).stdout.strip()

    def assert_old_installation(self, booted):
        """After back: old names, old code, old files, and the database as it was when the old dashboard stopped. `booted`
        says the new application ran in between (the step 9 trial or `start`). The files and the database are judged
        separately, so one finding does not hide the other."""
        self.assertEqual(self.git_head(), OLD_SHA)
        self.assertEqual(sh(['git', '-C', self.w.live, 'branch', '--show-current']).stdout.strip(), 'develop')
        self.assertEqual(self.w.databases(), 'marveen,marveen_drill_tpl,postgres')
        with self.subTest('files after back'):
            self.assertEqual(self.w.changed_files(self.before_cutover, self.w.kept_files()), [],
                             'not the same bytes or mode as before the cutover')
        self.w.wait_http()
        before, after = self.snapshots('after-app-stop'), self.snapshots('before-app-start')
        self.assertTrue(before and after, 'no photograph of the database: %s' % os.listdir(self.w.stub))
        changed = snapshot_diff(before[0], after[-1])
        if changed:
            print('\n  differs from the state at the stop: %s' % changed)
        with self.subTest('database after back'):
            self.assertEqual(unexplained_by_a_boot(before[0], after[-1]) if booted else changed, [],
                             'schema, sequences or rows differ after back')
        self.assertEqual(self.w.sql('select current_user', db='marveen', role='marveen_app', password=self.w.pw['app']), 'marveen_app')

    def assert_no_password_left(self):
        """No password in the terminal, in a process list, or in a file that is not one of the secret files themselves."""
        secret_files = re.compile(r'(/\.env$|/env\.old$|/passfiles/|/\.pgpass-|/pgdata/|\.env\.restore\.)')
        for d in self.runs:
            for role in ('su', 'owner', 'app'):
                self.assertNotIn(self.w.pw[role], d.text, 'password of %s in the terminal' % role)
            self.assertEqual(d.seen_in_ps, [], 'password in a process list')
        found, loose = [], []
        for root in (self.w.work, self.w.tmp):
            for folder, dirs, files in os.walk(root):
                dirs[:] = [x for x in dirs if x not in ('node_modules', '.git', 'src', 'dist', 'web')]
                for name in files:
                    path = os.path.join(folder, name)
                    if os.path.islink(path) or '/pgdata/' in path:
                        continue
                    with open(path, 'rb') as fh:
                        data = fh.read()
                    hits = [r for r, p in self.w.pw.items() if p.encode() in data or p.replace('\\', '\\\\').replace(':', '\\:').encode() in data]
                    if not hits:
                        continue
                    if not secret_files.search(path):
                        found.append((os.path.relpath(path, self.w.base), hits))
                    elif os.stat(path).st_mode & 0o077:
                        loose.append((os.path.relpath(path, self.w.base), oct(os.stat(path).st_mode & 0o777)))
        self.assertEqual(found, [], 'password in a file')
        self.assertEqual(loose, [], 'a file with a password is readable by others')
        self.assertFalse(os.path.exists(os.path.join(self.w.bk, 'window.pgpass')), 'the window passfile is left')

    # -- the paths

    def test_0_the_sandbox_refuses_what_it_must(self):
        self.w.assert_sandbox()
        box = ['/usr/bin/sandbox-exec', '-p']
        for args in ([sys.executable, '-c', 'open(%r, "a")' % os.path.join(REAL_HOME, '.wdpg-probe')],
                     ['/usr/bin/security', 'help']):
            self.assertNotEqual(sh(box + [self.w.profile()] + args, check=False).returncode, 0, args[0])
        self.assertFalse(os.path.exists(os.path.join(REAL_HOME, '.wdpg-probe')))

    def test_1_check_cutover_start(self):
        self.check()
        self.cutover()
        self.start()
        self.assertEqual(self.git_head(), NEW_SHA)
        self.assertEqual(self.w.databases(), 'fleet,fleet_drill_tpl,postgres')
        state = self.w.read(os.path.join(self.w.stub, 'state.json'))
        for unit in UNITS:
            self.assertIn('%s.%s' % (PFX, unit), state)
        self.assertIn('"disabled": []', state)
        self.w.wait_http()
        self.assert_no_password_left()

    def test_2_cutover_back_cutover(self):
        self.check()
        self.cutover()
        self.back()
        self.assert_old_installation(booted=True)
        self.assert_no_password_left()
        time.sleep(1)
        self.w.new_dump()
        self.check()
        self.cutover()
        self.assertEqual(self.w.databases(), 'fleet,fleet_drill_tpl,postgres')
        self.assert_no_password_left()

    def test_3_back_after_start(self):
        self.check()
        self.cutover()
        self.start()
        # the comparison after back means something only if start has rewritten these
        rewritten = self.w.changed_files(self.before_cutover, self.w.kept_files())
        for name in ['live/.env', 'live/agents/agent-b/.env'] + ['home/.claude/hooks/' + hook for hook in HOOKS]:
            self.assertIn(name, rewritten)
        self.back(after_start=True)
        self.assert_old_installation(booted=True)
        self.assert_no_password_left()

    def _kill_after_commit(self, sig):
        self.check()
        d = self.start_cutover()
        d.wait_for('convert: COMMITTED')
        os.killpg(d.pid, signal.SIGSTOP)
        self.assertEqual(self.w.databases(), 'marveen,marveen_drill_tpl,postgres', 'missed the point: the rename already ran')
        self.assertEqual(self.w.sql("select max(version) from schema_version", db='marveen'), '1', 'missed the point: not converted')
        self._signal_stopped(d, sig)
        self.assertNotEqual(d.finish(), 0)
        return d

    @staticmethod
    def _signal_stopped(d, sig):
        os.killpg(d.pid, sig)
        if sig != signal.SIGKILL:  # SIGKILL ends a stopped group by itself, and what is left cannot be signalled
            os.killpg(d.pid, signal.SIGCONT)

    def _kill_between_renames(self, sig):
        self.check()
        d = self.start_cutover()
        d.wait_for('== step s5')
        # a session on the drill template makes the second ALTER DATABASE wait (PostgreSQL gives it 5 s)
        env = self.w.env()
        env['PGPASSFILE'] = os.path.join(self.w.stub, 'pgpass')
        holder =subprocess.Popen(['psql', '-X', '-w', '-h', '127.0.0.1', '-p', str(self.w.port), '-U', SU, '-d',
                                   'marveen_drill_tpl', '-c', 'select pg_sleep(60)'], env=env,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            end = time.time() + 120
            while 'fleet,' not in self.w.databases() + ',':
                d._pump(0.02)
                self.assertLess(time.time(), end, d.text[-3000:])
            os.killpg(d.pid, signal.SIGSTOP)
            self.assertEqual(self.w.databases(), 'fleet,marveen_drill_tpl,postgres', 'missed the point between the two renames')
            self._signal_stopped(d, sig)
            self.assertNotEqual(d.finish(), 0)
        finally:
            holder.kill()
            holder.wait()
            self.w.sql("select pg_terminate_backend(pid) from pg_stat_activity where datname = 'marveen_drill_tpl'")
        return d

    def _after_kill(self, sig):
        leftover = os.path.exists(os.path.join(self.w.bk, 'window.pgpass'))
        print('\n  passfile right after signal %d: %s' % (sig, 'LEFT' if leftover else 'removed'))
        if sig != signal.SIGKILL:
            self.assertFalse(leftover, 'the passfile survived a signal the driver traps')
        time.sleep(6)  # an ALTER DATABASE the server still holds gives up within 5 s
        self.back()
        self.assert_old_installation(booted=False)  # interrupted before step 9: nothing of the new application ran
        self.assert_no_password_left()

    def test_4_interrupt_after_commit_ctrl_c(self):
        self._kill_after_commit(signal.SIGINT)
        self._after_kill(signal.SIGINT)

    def test_5_interrupt_after_commit_kill9(self):
        self._kill_after_commit(signal.SIGKILL)
        self._after_kill(signal.SIGKILL)

    def test_6_interrupt_between_renames_hangup(self):
        self._kill_between_renames(signal.SIGHUP)
        self._after_kill(signal.SIGHUP)

    def test_7_interrupt_between_renames_kill9(self):
        self._kill_between_renames(signal.SIGKILL)
        self._after_kill(signal.SIGKILL)

    def test_8_hangup_at_the_trial_prompt(self):
        """The driver ends by a signal while the step 9 trial server is up: `back` still returns the old installation."""
        self.check()
        d = self.start_cutover()
        d.wait_for('Type rendben when all four are fine: ')
        os.killpg(d.pid, signal.SIGHUP)
        self.assertEqual(d.finish(), 130, d.text[-3000:])
        named = [pathlib.Path(r, 'signal.txt').read_text() for r, _, fs in os.walk(self.w.bk) if 'signal.txt' in fs]
        self.assertEqual([n.split(' 2')[0] for n in named], ['stopped by SIGHUP'])
        self.back()
        self.assert_old_installation(booted=True)  # the trial server had booted
        self.assert_no_password_left()

    def test_9_back_with_a_mistyped_password(self):
        """A wrong superuser password in `back` is asked again and changes nothing; the right one then finishes."""
        self.check()
        self.cutover()
        names = self.w.databases()
        d = self.drive('back')
        for _ in range(3):
            d.answer('superuser password: ', 'mistyped')
        self.assertNotEqual(d.finish(), 0)
        self.assertIn('no superuser login after 3 tries: nothing was changed', d.text)
        self.assertNotIn('R-B', d.text)
        self.assertEqual(self.w.databases(), names)
        self.back()
        self.assert_old_installation(booted=True)
        self.assert_no_password_left()


if __name__ == '__main__':
    unittest.main(verbosity=2)
