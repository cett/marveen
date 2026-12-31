#!/usr/bin/env python3
"""Gate-file watcher (card 1365). It reports a change to the gate files and to the settings and rc
files that register or feed them. It never blocks anything and never sends file content.

Commands: check (run by launchd), status, approve (interactive, outside tmux), show, install and
uninstall (root, run once by the operator). Stdlib only, Python 3.9 compatible.

Privacy: no personal path, chat id or token is in this file. The installer writes those to root-only
files in INSTALL_DIR; this file holds only constants and the fixed watch lists.
"""
import argparse
import base64
import contextlib
import errno
import getpass
import glob
import hashlib
import json
import os
import plistlib
import pwd
import re
import shutil
import ssl
import stat
import subprocess
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

VERSION = 1
INSTALL_DIR = '/Library/Application Support/Marveen/gatewatch'
PLIST_PATH = '/Library/LaunchDaemons/com.marveen.gatewatch.plist'
PLIST_LABEL = 'com.marveen.gatewatch'
LOG_PATH = '/var/log/marveen-gatewatch.log'
CA_FILE = '/etc/ssl/cert.pem'
CONFIG_FILE = 'config.json'
SECRET_FILE = 'secret.json'
BASELINE_FILE = 'baseline.json'
STATE_FILE = 'state.json'
STATUS_FILE = 'status.json'
MAX_FILE_BYTES = 2 * 1024 * 1024
MAX_FILES = 500
MIN_GAP_S = 5 * 60
REPEAT_S = 6 * 3600
DAILY_HOUR = 8
STALE_RUN_S = 5 * 60
STALE_SEND_S = 30 * 60
MAX_ALERT_LINES = 20
SKIP_NAMES = ('__pycache__', '.DS_Store')
SETTINGS_KEYS = ('hooks', 'disableAllHooks', 'env')
HOOK_PATH_RE = re.compile(r'[^\s"\'`;|&()<>]*\.(?:py|mjs|cjs|js|sh)\b')

# Repo files watched in full (content plus ctime and inode), repo-relative.
REPO_FULL = (
    'scripts/self-pace-gate.mjs',
    'scripts/email-send-gate.mjs',
    'scripts/shell-subst.mjs',
    'scripts/agent-api.sh',
    'scripts/sync-hooks.sh',
    'scripts/doctor.sh',
    'scripts/gate-onfailure-check.py',
    'src/security/secret-gate.ts',
    'src/web/hook-registration-guard.ts',
    'src/web/atomic-write.ts',
    'store/egress-vendor-hosts.json',
)
# Whole trees: every file below them is watched in full.
REPO_TREES = ('scripts/hooks', 'scripts/lib')
# Build output: content only, the build rewrites it.
REPO_CONTENT_ONLY = (
    'dist/security/secret-gate.js',
    'dist/web/hook-registration-guard.js',
    'dist/web/atomic-write.js',
)
# Settings files: only the keys that register hooks and env are watched.
REPO_SETTINGS = (
    '.claude/settings.json',
    '.claude/settings.local.json',
    'agents/*/.claude/settings.json',
    'agents/*/.claude/settings.local.json',
    'agents/*/.claude-config/settings.json',
    '.channels-config/settings.json',
)
HOME_SETTINGS = ('.claude/settings.json', '.claude/settings.local.json')
HOME_FULL = ('.zshenv', '.zprofile', '.zshrc', '.profile', '.bash_profile')
# Runners: metadata only, reported in the daily message, never an immediate alert.
RUNNERS = (
    '/opt/homebrew/bin/node',
    '/opt/homebrew/bin/python3',
    '/opt/homebrew/bin/claude',
    '~/.local/bin/claude',
)

DEV_LABELS = {
    'symlink': 'symlink',
    'unreadable': 'nem olvasható',
    'not_regular': 'nem sima fájl',
    'bad_json': 'hibás JSON',
    'too_big': 'túl nagy',
    'too_many': 'túl sok fájl',
}


class SendError(Exception):
    pass


class Config(object):
    def __init__(self, install_dir, repo, home, uid, gid, log_path, send, now=time.time):
        self.install_dir = install_dir
        self.repo = repo
        self.home = home
        self.uid = uid
        self.gid = gid
        self.log_path = log_path
        self.send = send
        self.now = now

    def path(self, name):
        return os.path.join(self.install_dir, name)


# ---------------------------------------------------------------- small helpers

def clean(text):
    """Escape control and format characters, so terminal output cannot hide or rewrite a line."""
    out = []
    for ch in str(text):
        if unicodedata.category(ch) in ('Cc', 'Cf'):
            o = ord(ch)
            out.append('\\x%02x' % o if o < 256 else '\\u%04x' % o)
        else:
            out.append(ch)
    return ''.join(out)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canon(obj):
    return json.dumps(obj, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')


def b64(data):
    return base64.b64encode(data).decode('ascii')


def display(key):
    if key.startswith('repo:'):
        return key[len('repo:'):]
    if key.startswith('home:'):
        return '~/' + key[len('home:'):]
    return key


def load_json(path, default):
    try:
        with open(path, 'rb') as f:
            return json.loads(f.read().decode('utf-8'))
    except (OSError, ValueError):
        return default


def write_private(path, obj, mode=0o600):
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, 'wb') as f:
        f.write(json.dumps(obj, sort_keys=True, indent=1, ensure_ascii=False).encode('utf-8'))
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def log(cfg, msg):
    try:
        with open(cfg.log_path, 'a') as f:
            f.write('%s %s\n' % (time.strftime('%Y-%m-%dT%H:%M:%S', time.localtime(cfg.now())), clean(msg)))
    except OSError:
        pass


@contextlib.contextmanager
def as_user(cfg):
    """Read the user's files with the user's identity when running as root."""
    if os.geteuid() != 0:
        yield
        return
    saved_groups = os.getgroups()
    saved_egid = os.getegid()
    os.setgroups([cfg.gid])
    os.setegid(cfg.gid)
    os.seteuid(cfg.uid)
    try:
        yield
    finally:
        os.seteuid(0)
        os.setegid(saved_egid)
        os.setgroups(saved_groups)


# ---------------------------------------------------------------- reading files

def _chain(root, rel):
    """None, or 'missing' / 'symlink' / 'unreadable': every element of rel below root is lstat-ed."""
    cur = root
    for part in rel.split('/'):
        cur = os.path.join(cur, part)
        try:
            st = os.lstat(cur)
        except (FileNotFoundError, NotADirectoryError):
            return 'missing'
        except OSError:
            return 'unreadable'
        if stat.S_ISLNK(st.st_mode):
            return 'symlink'
    return None


def read_file(root, rel, between=None):
    """('ok', data, stat) | ('missing', None, None) | ('dev', label, None). Never follows a symlink."""
    chain = _chain(root, rel)
    if chain == 'missing':
        return ('missing', None, None)
    if chain is not None:
        return ('dev', DEV_LABELS[chain], None)
    path = os.path.join(root, rel)
    if between is not None:
        between()
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return ('missing', None, None)
    except OSError as e:
        if e.errno == errno.ELOOP:
            return ('dev', DEV_LABELS['symlink'], None)
        return ('dev', DEV_LABELS['unreadable'], None)
    with os.fdopen(fd, 'rb') as f:
        fst = os.fstat(f.fileno())
        if not stat.S_ISREG(fst.st_mode):
            return ('dev', DEV_LABELS['not_regular'], None)
        if fst.st_size > MAX_FILE_BYTES:
            return ('dev', DEV_LABELS['too_big'], None)
        try:
            data = f.read(MAX_FILE_BYTES + 1)
        except OSError:
            return ('dev', DEV_LABELS['unreadable'], None)
    if len(data) > MAX_FILE_BYTES:
        return ('dev', DEV_LABELS['too_big'], None)
    return ('ok', data, fst)


def _add_full(root, prefix, rel, entries, devs, ctime, between=None):
    key = prefix + ':' + rel
    status, payload, st = read_file(root, rel, between)
    if status == 'missing':
        return
    if status == 'dev':
        devs[key] = payload
        return
    entry = {'sha256': sha(payload), 'b64': b64(payload)}
    if ctime:
        entry['ctime'] = str(st.st_ctime_ns)
        entry['ino'] = st.st_ino
    entries[key] = entry


def _collect_hook_paths(obj, out):
    stack = [obj]
    while stack:
        v = stack.pop()
        if isinstance(v, dict):
            stack.extend(v.values())
        elif isinstance(v, list):
            stack.extend(v)
        elif isinstance(v, str):
            out.update(HOOK_PATH_RE.findall(v))


def _add_settings(root, prefix, rel, entries, devs, hook_paths):
    key = prefix + ':' + rel
    status, payload, _ = read_file(root, rel)
    if status == 'missing':
        return
    if status == 'dev':
        devs[key] = payload
        return
    try:
        obj = json.loads(payload.decode('utf-8'))
        if not isinstance(obj, dict):
            raise ValueError('settings is not an object')
        _collect_hook_paths(obj.get('hooks'), hook_paths)
        for k in SETTINGS_KEYS:
            if k not in obj:
                continue
            v = obj[k]
            if k == 'env' and isinstance(v, dict):
                for name in sorted(v):
                    entries['%s#env.%s' % (key, name)] = {'sha256': sha(canon(v[name]))}
            elif k == 'env':
                entries[key + '#env'] = {'sha256': sha(canon(v))}
            else:
                text = canon(v)
                entries['%s#%s' % (key, k)] = {'sha256': sha(text), 'b64': b64(text)}
    except (ValueError, RecursionError):
        devs[key] = DEV_LABELS['bad_json']


def _walk_tree(repo, tree, devs):
    """Repo-relative file paths under one tree. A symlink, or a symlinked tree root, is a deviation."""
    chain = _chain(repo, tree)
    if chain == 'missing':
        return []
    if chain is not None:
        devs['repo:' + tree] = DEV_LABELS[chain]
        return []
    found = []
    stack = [tree]
    while stack:
        rel_dir = stack.pop()
        try:
            children = sorted(os.scandir(os.path.join(repo, rel_dir)), key=lambda e: e.name)
        except OSError:
            devs['repo:' + rel_dir] = DEV_LABELS['unreadable']
            continue
        for e in children:
            if e.name in SKIP_NAMES:
                continue
            rel = rel_dir + '/' + e.name
            if e.is_symlink():
                devs['repo:' + rel] = DEV_LABELS['symlink']
            elif e.is_dir(follow_symlinks=False):
                stack.append(rel)
            else:
                found.append(rel)
    return sorted(found)


def _guard(key, devs, fn, *args):
    """One file's failure is that file's deviation, never a failure of the whole run."""
    try:
        fn(*args)
    except Exception:
        devs[key] = DEV_LABELS['unreadable']


def build_snapshot(cfg, between=None):
    """(entries, deviations, hook_paths). entries is what the baseline stores; deviations are reported
    on every run until a person approves a state without them."""
    entries, devs, hook_paths = {}, {}, set()
    with as_user(cfg):
        for rel in REPO_FULL:
            _guard('repo:' + rel, devs, _add_full, cfg.repo, 'repo', rel, entries, devs, True, between)
        for rel in REPO_CONTENT_ONLY:
            _guard('repo:' + rel, devs, _add_full, cfg.repo, 'repo', rel, entries, devs, False, between)
        for tree in REPO_TREES:
            for rel in _walk_tree(cfg.repo, tree, devs):
                _guard('repo:' + rel, devs, _add_full, cfg.repo, 'repo', rel, entries, devs, True, between)
        for pattern in REPO_SETTINGS:
            for path in sorted(glob.glob(os.path.join(cfg.repo, pattern))):
                rel = os.path.relpath(path, cfg.repo)
                _guard('repo:' + rel, devs, _add_settings, cfg.repo, 'repo', rel, entries, devs, hook_paths)
        for rel in HOME_FULL:
            _guard('home:' + rel, devs, _add_full, cfg.home, 'home', rel, entries, devs, True, between)
        for rel in HOME_SETTINGS:
            _guard('home:' + rel, devs, _add_settings, cfg.home, 'home', rel, entries, devs, hook_paths)
    if len(entries) > MAX_FILES:
        devs['limit:files'] = DEV_LABELS['too_many']
    return entries, devs, hook_paths


def runner_snapshot(cfg):
    out = {}
    for raw in RUNNERS:
        path = os.path.join(cfg.home, raw[2:]) if raw.startswith('~/') else raw
        try:
            st = os.lstat(path)
        except OSError:
            out[raw] = {'missing': True}
            continue
        out[raw] = {
            'real': os.path.realpath(path),
            'size': st.st_size,
            'mtime': int(st.st_mtime),
            'link': stat.S_ISLNK(st.st_mode),
        }
    return out


def runner_changes(base, now_snap):
    base = base or {}
    return [name for name in sorted(set(base) | set(now_snap)) if base.get(name) != now_snap.get(name)]


# ---------------------------------------------------------------- comparison

def compare(base_entries, snap_entries, devs):
    out = [(key, label) for key, label in devs.items()]
    for key in sorted(set(base_entries) | set(snap_entries)):
        if key in devs or key.split('#', 1)[0] in devs:
            continue
        before = base_entries.get(key)
        after = snap_entries.get(key)
        if before is None:
            out.append((key, 'új'))
        elif after is None:
            out.append((key, 'eltűnt'))
        elif before['sha256'] != after['sha256']:
            out.append((key, 'megváltozott'))
        elif (before.get('ctime'), before.get('ino')) != (after.get('ctime'), after.get('ino')):
            out.append((key, 'érintve'))
    return sorted(out)


def digest_of(diffs, entries):
    items = []
    for key, kind in diffs:
        new_hash = entries.get(key, {}).get('sha256') if kind in ('új', 'megváltozott', 'érintve') else None
        items.append([key, kind, new_hash])
    return sha(canon(items))


def _is_watched(rel):
    return rel in REPO_FULL or any(rel.startswith(t + '/') for t in REPO_TREES)


def coverage_warnings(diffs, hook_paths):
    warnings = []
    changed = set(key for key, _ in diffs)
    for key in sorted(changed):
        if key.startswith('repo:dist/') and key.endswith('.js'):
            src = 'repo:src/' + key[len('repo:dist/'):-len('.js')] + '.ts'
            if src not in changed:
                warnings.append('build-kimenet változott, a forrása nem: %s' % display(key))
    for path in sorted(hook_paths):
        idx = path.find('scripts/')
        if idx < 0:
            continue
        rel = path[idx:]
        if not _is_watched(rel):
            warnings.append('hook-parancs nincs a figyelt halmazban: %s' % rel)
    return warnings


# ---------------------------------------------------------------- messages and sending

def alert_text(diffs):
    lines = ['Kapu-figyelő: változás, %d tétel:' % len(diffs)]
    for key, kind in diffs[:MAX_ALERT_LINES]:
        lines.append('%s: %s' % (clean(display(key)), kind))
    if len(diffs) > MAX_ALERT_LINES:
        lines.append('+%d' % (len(diffs) - MAX_ALERT_LINES))
    return '\n'.join(lines)


def daily_text(files, deviations, rchg):
    text = 'Kapu-figyelő: él, %d fájl egyezik, %d eltér.' % (files, deviations)
    if rchg:
        text += '\nFuttató-változás (csak jelzés): ' + ', '.join(clean(x) for x in rchg)
    return text


def default_state():
    return {
        'last_digest': None,
        'last_alert_ts': 0,
        'last_send_ts': 0,
        'last_daily_day': None,
        'send_failing_since': None,
        'last_send_ok': True,
    }


def load_state(cfg):
    state = default_state()
    saved = load_json(cfg.path(STATE_FILE), {})
    if isinstance(saved, dict):
        state.update(saved)
    return state


def _gap_ok(state, now):
    return now - state.get('last_send_ts', 0) >= MIN_GAP_S


def _send(cfg, text, state, now):
    try:
        cfg.send(text)
    except SendError as e:
        log(cfg, 'küldés hiba: %s' % e)
        state['last_send_ok'] = False
        if state.get('send_failing_since') is None:
            state['send_failing_since'] = now
        return False
    state['last_send_ok'] = True
    state['send_failing_since'] = None
    state['last_send_ts'] = now
    return True


def _open(req):
    try:
        return urllib.request.urlopen(req, timeout=10)
    except urllib.error.URLError as e:
        if isinstance(getattr(e, 'reason', None), ssl.SSLCertVerificationError) and os.path.exists(CA_FILE):
            ctx = ssl.create_default_context(cafile=CA_FILE)
            return urllib.request.urlopen(req, timeout=10, context=ctx)
        raise


def telegram_send(token, chat_id, text, opener=None):
    """Raises SendError with a generic reason only: the token sits in the URL and never leaves this function."""
    url = 'https://api.telegram.org/bot%s/sendMessage' % token
    data = urllib.parse.urlencode({'chat_id': chat_id, 'text': text[:4000]}).encode('utf-8')
    req = urllib.request.Request(url, data=data, method='POST')
    try:
        with (opener or _open)(req) as resp:
            body = resp.read()
    except urllib.error.HTTPError as e:
        raise SendError('HTTP %d' % e.code)
    except urllib.error.URLError as e:
        raise SendError('hálózati hiba: %s' % type(e.reason).__name__)
    except OSError as e:
        raise SendError('hiba: %s' % type(e).__name__)
    try:
        ok = json.loads(body.decode('utf-8')).get('ok') is True
    except (ValueError, AttributeError):
        ok = False
    if not ok:
        raise SendError('a küldés nem sikerült')


def make_sender(install_dir):
    secret = load_json(os.path.join(install_dir, SECRET_FILE), None) or {}
    token = secret.get('token')
    chat_id = secret.get('chat_id')
    if not token or not chat_id:
        def unset(text):
            raise SendError('nincs küldési beállítás')
        return unset

    def send(text):
        telegram_send(token, chat_id, text)
    return send


# ---------------------------------------------------------------- check

def write_status(cfg, now, state, files, deviations, approved):
    write_private(cfg.path(STATUS_FILE), {
        'version': VERSION,
        'last_run': now,
        'approved': approved,
        'files': files,
        'deviations': deviations,
        'last_send_ok': state.get('last_send_ok'),
        'send_failing_since': state.get('send_failing_since'),
    }, mode=0o644)


def run_check(cfg):
    now = cfg.now()
    baseline = load_json(cfg.path(BASELINE_FILE), None)
    state = load_state(cfg)
    if not isinstance(baseline, dict):
        write_status(cfg, now, state, files=0, deviations=0, approved=False)
        return 0
    entries, devs, _ = build_snapshot(cfg)
    diffs = compare(baseline.get('entries', {}), entries, devs)
    rchg = runner_changes(baseline.get('runners', {}), runner_snapshot(cfg))
    if diffs:
        digest = digest_of(diffs, entries)
        due = digest != state['last_digest'] or now - state['last_alert_ts'] >= REPEAT_S
        if due and _gap_ok(state, now) and _send(cfg, alert_text(diffs), state, now):
            state['last_digest'] = digest
            state['last_alert_ts'] = now
    else:
        state['last_digest'] = None
    local = time.localtime(now)
    day = time.strftime('%Y-%m-%d', local)
    if state['last_daily_day'] != day and local.tm_hour >= DAILY_HOUR and _gap_ok(state, now):
        if _send(cfg, daily_text(len(entries), len(diffs), rchg), state, now):
            state['last_daily_day'] = day
    write_private(cfg.path(STATE_FILE), state)
    write_status(cfg, now, state, files=len(entries), deviations=len(diffs), approved=True)
    return 0


def check_command(cfg):
    try:
        return run_check(cfg)
    except Exception as e:
        name = type(e).__name__
        log(cfg, 'futás hiba: %s' % name)
        now = cfg.now()
        state = load_state(cfg)
        digest = 'error:' + name
        if (digest != state['last_digest'] or now - state['last_alert_ts'] >= REPEAT_S) and _gap_ok(state, now):
            if _send(cfg, 'Kapu-figyelő: a figyelő hibára futott (%s).' % name, state, now):
                state['last_digest'] = digest
                state['last_alert_ts'] = now
        write_private(cfg.path(STATE_FILE), state)
        return 1


# ---------------------------------------------------------------- approve, show, status

def _is_tmux(ancestors):
    return 'unknown' in ancestors or any('tmux' in name for name in ancestors)


def approve(cfg, isatty, ancestors, input_fn=input, out=print, after_snapshot=None):
    """The snapshot taken here, in memory, becomes the baseline. A file rewritten after it is a change
    the next check reports; it never ends up in the baseline."""
    if not isatty:
        out('Csak terminálból hagyható jóvá.')
        return 1
    if _is_tmux(ancestors):
        out('tmux alatt nem hagyható jóvá, terminálból futtasd.')
        return 1
    entries, devs, hook_paths = build_snapshot(cfg)
    runners = runner_snapshot(cfg)
    if after_snapshot is not None:
        after_snapshot()
    baseline = load_json(cfg.path(BASELINE_FILE), None)
    baseline = baseline if isinstance(baseline, dict) else {}
    diffs = compare(baseline.get('entries', {}), entries, devs)
    rchg = runner_changes(baseline.get('runners', {}), runners)
    for key, kind in diffs:
        out('%s: %s' % (clean(display(key)), kind))
    for name in rchg:
        out('Futtató (csak jelzés): %s' % clean(name))
    for warn in coverage_warnings(diffs, hook_paths):
        out('FIGYELEM: %s' % clean(warn))
    if not diffs and not rchg and baseline:
        out('Nincs eltérés a jóváhagyotthoz képest.')
        return 0
    if input_fn('Jóváhagyás? Írd be: igen > ').strip() != 'igen':
        out('Nem jóváhagyva.')
        return 1
    write_private(cfg.path(BASELINE_FILE), {
        'version': VERSION,
        'approved_at': cfg.now(),
        'entries': entries,
        'runners': runners,
    })
    state = load_state(cfg)
    state['last_digest'] = None
    state['last_alert_ts'] = 0
    _send(cfg, 'Kapu-figyelő: jóváhagyva, %d változás.' % (len(diffs) + len(rchg)), state, cfg.now())
    write_private(cfg.path(STATE_FILE), state)
    out('Jóváhagyva.')
    return 0


def show_command(cfg, arg, out):
    baseline = load_json(cfg.path(BASELINE_FILE), None)
    entries = baseline.get('entries', {}) if isinstance(baseline, dict) else {}
    for key in (arg, 'repo:' + arg, 'home:' + arg):
        entry = entries.get(key)
        if entry and 'b64' in entry:
            text = base64.b64decode(entry['b64']).decode('utf-8', 'backslashreplace')
            for line in text.split('\n'):
                out(clean(line))
            return 0
    out('Nincs ilyen jóváhagyott fájl.')
    return 1


def status_command(install_dir, now, out):
    st = load_json(os.path.join(install_dir, STATUS_FILE), None)
    if not isinstance(st, dict):
        out('Nincs státusz.')
        return 1
    if now - st.get('last_run', 0) > STALE_RUN_S:
        out('Régi a futás.')
        return 1
    since = st.get('send_failing_since')
    if since and now - since > STALE_SEND_S:
        out('A küldés 30 perce hibás.')
        return 1
    out('Rendben: %d fájl, %d eltérés.' % (st.get('files', 0), st.get('deviations', 0)))
    return 0


# ---------------------------------------------------------------- install, uninstall (root)

def _check_parents(path):
    parent = os.path.dirname(path)
    while parent not in ('', '/'):
        if os.path.lexists(parent):
            st = os.lstat(parent)
            if stat.S_ISLNK(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
                raise SystemExit('Nem root-tulajdonú vagy írható szülőkönyvtár: %s' % parent)
        parent = os.path.dirname(parent)


def _launchctl(*args):
    subprocess.run(['/bin/launchctl'] + list(args), check=False,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def load_config(install_dir=INSTALL_DIR, log_path=LOG_PATH, now=time.time):
    conf = load_json(os.path.join(install_dir, CONFIG_FILE), None)
    if not isinstance(conf, dict):
        raise SystemExit('Nincs telepítve (a config hiányzik).')
    return Config(install_dir=install_dir, repo=conf['repo'], home=conf['home'], uid=int(conf['uid']),
                  gid=int(conf['gid']), log_path=log_path, send=make_sender(install_dir), now=now)


def install(repo, uid, input_fn, getpass_fn, out, isatty, ancestors):
    if os.geteuid() != 0:
        out('Csak rootként telepíthető (sudo).')
        return 1
    if uid == 0 or not isatty or _is_tmux(ancestors):
        out('Telepítés csak a sudo-t kiadó felhasználó terminálján, tmux nélkül.')
        return 1
    pw = pwd.getpwuid(uid)
    _check_parents(INSTALL_DIR)
    _check_parents(PLIST_PATH)
    os.makedirs(INSTALL_DIR, mode=0o755, exist_ok=True)
    os.chown(INSTALL_DIR, 0, 0)
    os.chmod(INSTALL_DIR, 0o755)
    dst = os.path.join(INSTALL_DIR, 'gatewatch.py')
    shutil.copyfile(os.path.abspath(__file__), dst)
    os.chown(dst, 0, 0)
    os.chmod(dst, 0o755)
    secret_path = os.path.join(INSTALL_DIR, SECRET_FILE)
    keep = os.path.exists(secret_path) and input_fn('Meglévő secret.json megtartása? (igen/nem) > ').strip() == 'igen'
    if not keep:
        token = getpass_fn('Telegram bot token: ').strip()
        chat_id = input_fn('Chat id: ').strip()
        write_private(secret_path, {'token': token, 'chat_id': chat_id})
    write_private(os.path.join(INSTALL_DIR, CONFIG_FILE),
                  {'repo': repo, 'home': pw.pw_dir, 'uid': uid, 'gid': pw.pw_gid})
    cfg = load_config()
    try:
        cfg.send('Kapu-figyelő: telepítés. Megérkezett ez az üzenet? Írd be a terminálba: igen')
    except SendError as e:
        out('A próbaüzenet nem ment ki: %s' % e)
        return 1
    if input_fn('Megérkezett? (igen/nem) > ').strip() != 'igen':
        out('Nincs megerősítés, a telepítés megáll.')
        return 1
    rc = approve(cfg, isatty, ancestors, input_fn, out)
    if rc != 0:
        return rc
    _check_parents(PLIST_PATH)
    tmp = PLIST_PATH + '.tmp'
    with open(tmp, 'wb') as f:
        plistlib.dump({
            'Label': PLIST_LABEL,
            'ProgramArguments': ['/usr/bin/python3', '-I', os.path.join(INSTALL_DIR, 'gatewatch.py'), 'check'],
            'StartInterval': 30,
            'RunAtLoad': True,
            'StandardOutPath': LOG_PATH,
            'StandardErrorPath': LOG_PATH,
        }, f)
    os.chown(tmp, 0, 0)
    os.chmod(tmp, 0o644)
    os.replace(tmp, PLIST_PATH)
    _launchctl('bootout', 'system', PLIST_PATH)
    subprocess.run(['/bin/launchctl', 'bootstrap', 'system', PLIST_PATH], check=True)
    out('Telepítve.')
    return 0


def uninstall(cfg, isatty, ancestors, input_fn, out):
    if os.geteuid() != 0:
        out('Csak rootként törölhető (sudo).')
        return 1
    if not isatty or _is_tmux(ancestors):
        out('Csak a sudo-t kiadó terminálból, tmux nélkül.')
        return 1
    if input_fn('Eltávolítod a figyelőt? Írd be: igen > ').strip() != 'igen':
        out('Nem történt változás.')
        return 1
    try:
        cfg.send('Kapu-figyelő: a figyelő eltávolítva.')
    except SendError:
        pass
    _launchctl('bootout', 'system', PLIST_PATH)
    for path in (PLIST_PATH, cfg.log_path):
        try:
            os.remove(path)
        except OSError:
            pass
    shutil.rmtree(cfg.install_dir, ignore_errors=True)
    out('Eltávolítva.')
    return 0


# ---------------------------------------------------------------- CLI

def process_ancestors():
    names = []
    pid = os.getpid()
    for _ in range(64):
        try:
            res = subprocess.run(['/bin/ps', '-o', 'ppid=,comm=', '-p', str(pid)],
                                 capture_output=True, text=True, timeout=5)
        except (OSError, subprocess.SubprocessError):
            return ['unknown']
        parts = res.stdout.strip().split(None, 1)
        if res.returncode != 0 or len(parts) < 2:
            return ['unknown']
        names.append(os.path.basename(parts[1]))
        ppid = int(parts[0]) if parts[0].isdigit() else 0
        if ppid <= 1:
            break
        pid = ppid
    return names


def main(argv=None):
    parser = argparse.ArgumentParser(prog='gatewatch')
    sub = parser.add_subparsers(dest='cmd')
    sub.required = True
    sub.add_parser('check')
    sub.add_parser('status')
    sub.add_parser('approve')
    p_show = sub.add_parser('show')
    p_show.add_argument('path')
    p_install = sub.add_parser('install')
    p_install.add_argument('--repo', required=True)
    sub.add_parser('uninstall')
    args = parser.parse_args(argv)
    if args.cmd == 'status':
        return status_command(INSTALL_DIR, time.time(), print)
    if args.cmd == 'install':
        uid = int(os.environ.get('SUDO_UID', '0') or 0)
        return install(args.repo, uid, input, getpass.getpass, print, sys.stdin.isatty(), process_ancestors())
    cfg = load_config()
    if args.cmd == 'check':
        return check_command(cfg)
    if args.cmd == 'approve':
        return approve(cfg, sys.stdin.isatty(), process_ancestors())
    if args.cmd == 'show':
        return show_command(cfg, args.path, print)
    if args.cmd == 'uninstall':
        return uninstall(cfg, sys.stdin.isatty(), process_ancestors(), input, print)
    return 1


if __name__ == '__main__':
    sys.exit(main())
