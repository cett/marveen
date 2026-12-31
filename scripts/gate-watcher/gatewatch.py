#!/usr/bin/env python3
"""Gate-file watcher (card 1365). It reports a change to the gate files and to the settings and rc
files that register or feed them. It never blocks anything and never sends file content.

The watched list is the fixed base set plus the files the hook commands in the settings reach through
their imports. The list is built at install and at approve, and the check reads only the approved list.

Commands: check (run by launchd), status, approve (interactive, outside tmux), show, install and
uninstall (root, run once by the operator). Stdlib only, Python 3.9 compatible.

Privacy: no personal path, chat id or token is in this file. The installer writes those to root-only
files in INSTALL_DIR; this file holds only constants and the fixed watch lists.
"""
import argparse
import base64
import contextlib
import difflib
import errno
import fcntl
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

VERSION = 2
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
LOCK_FILE = 'state.lock'
MAX_FILE_BYTES = 2 * 1024 * 1024
MAX_FILES = 500
MAX_TREE_BYTES = 64 * 1024 * 1024
MAX_DISCOVERED = 200
MIN_GAP_S = 5 * 60
REPEAT_S = 6 * 3600
DAILY_HOUR = 8
STALE_RUN_S = 5 * 60
STALE_SEND_S = 30 * 60
MAX_ALERT_LINES = 20
SKIP_NAMES = ('__pycache__', '.DS_Store')
SETTINGS_KEYS = ('hooks', 'disableAllHooks', 'env')
HOOK_PATH_RE = re.compile(r'[^\s"\'`;|&()<>]*\.(?:py|mjs|cjs|js|sh)\b')
# Import syntax, scanned line by line with plain regexes (no parser, no code is run).
PY_IMPORT_RE = re.compile(r'^\s*(?:from\s+([A-Za-z_]\w*)\s+import\b|import\s+([A-Za-z_][\w, ]*))', re.M)
JS_REL_RE = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"](\.{1,2}/[^'"]+)['"]""")
SH_SOURCE_RE = re.compile(r'^\s*(?:source|\.)\s+(\S+)', re.M)
JS_SUFFIXES = ('', '.mjs', '.js', '.cjs', '.ts', '/index.js')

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
    'store/outgoing-copy-gate-rules.json',
)
# A secret: only its sha256 is stored, never the content, so it has no diff and no show.
REPO_HASH_ONLY = (
    'store/.claim-signing-key',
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

    def root(self, prefix):
        return self.repo if prefix == 'repo' else self.home


# ---------------------------------------------------------------- small helpers

def clean(text):
    """Escape control, format and surrogate characters, so output cannot hide or rewrite a line."""
    out = []
    for ch in str(text):
        if unicodedata.category(ch) in ('Cc', 'Cf', 'Cs'):
            o = ord(ch)
            out.append('\\x%02x' % o if o < 256 else '\\u%04x' % o)
        else:
            out.append(ch)
    return ''.join(out)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canon(obj):
    # ensure_ascii keeps the result ASCII, so a lone surrogate in a key cannot break the encoding.
    return json.dumps(obj, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')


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
        f.write(json.dumps(obj, sort_keys=True, indent=1, ensure_ascii=True).encode('ascii'))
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
    try:
        os.setgroups([cfg.gid])
        os.setegid(cfg.gid)
        os.seteuid(cfg.uid)
        yield
    finally:
        os.seteuid(0)
        os.setegid(saved_egid)
        try:
            os.setgroups(saved_groups)
        except (OSError, ValueError):
            # Root's file access does not depend on its supplementary groups, so a failed restore is not fatal.
            pass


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


def _add_full(root, prefix, rel, entries, devs, ctime, between=None, with_content=True):
    key = prefix + ':' + rel
    status, payload, st = read_file(root, rel, between)
    if status == 'missing':
        return
    if status == 'dev':
        devs[key] = payload
        return
    entry = {'sha256': sha(payload)}
    if with_content:
        entry['b64'] = b64(payload)
    if ctime:
        entry['ctime'] = str(st.st_ctime_ns)
        entry['ino'] = st.st_ino
    entries[key] = entry


def _add_hash(root, prefix, rel, entries, devs):
    key = prefix + ':' + rel
    status, payload, _ = read_file(root, rel)
    if status == 'missing':
        return
    if status == 'dev':
        devs[key] = payload
        return
    entries[key] = {'sha256': sha(payload)}


def _collect_commands(obj, project, out):
    """Every hook 'command' string under the hooks value, with the project dir it runs in."""
    stack = [obj]
    while stack:
        v = stack.pop()
        if isinstance(v, dict):
            for k, child in v.items():
                if k == 'command' and isinstance(child, str):
                    out.append((project, child))
                else:
                    stack.append(child)
        elif isinstance(v, list):
            stack.extend(v)


def _add_settings(root, prefix, rel, entries, devs, commands, with_content=True):
    key = prefix + ':' + rel
    status, payload, _ = read_file(root, rel)
    if status == 'missing':
        return
    if status == 'dev':
        devs[key] = payload
        return
    # The project dir of a settings file is the parent of the directory that holds it.
    project = os.path.dirname(os.path.dirname(os.path.join(root, rel)))
    try:
        obj = json.loads(payload.decode('utf-8'))
        if not isinstance(obj, dict):
            raise ValueError('settings is not an object')
        _collect_commands(obj.get('hooks'), project, commands)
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
                entry = {'sha256': sha(text)}
                if with_content:
                    entry['b64'] = b64(text)
                entries['%s#%s' % (key, k)] = entry
    except (ValueError, RecursionError):
        devs[key] = DEV_LABELS['bad_json']


def _walk_tree(repo, tree, devs):
    """Repo-relative file paths under one tree, capped at MAX_FILES and MAX_TREE_BYTES as they are
    enumerated. A symlink, or a symlinked tree root, is a deviation. The cap is a deviation too."""
    chain = _chain(repo, tree)
    if chain == 'missing':
        return []
    if chain is not None:
        devs['repo:' + tree] = DEV_LABELS[chain]
        return []
    found = []
    total = 0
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
            try:
                # On filesystems without a stored entry type these calls stat the entry, and that can fail.
                if e.is_symlink():
                    kind, size = 'symlink', 0
                elif e.is_dir(follow_symlinks=False):
                    kind, size = 'dir', 0
                else:
                    kind, size = 'file', e.stat(follow_symlinks=False).st_size
            except OSError:
                devs['repo:' + rel] = DEV_LABELS['unreadable']
                continue
            if kind == 'symlink':
                devs['repo:' + rel] = DEV_LABELS['symlink']
            elif kind == 'dir':
                stack.append(rel)
            else:
                if len(found) >= MAX_FILES:
                    devs['limit:files'] = DEV_LABELS['too_many']
                    return sorted(found)
                total += size
                if total > MAX_TREE_BYTES:
                    devs['limit:bytes'] = DEV_LABELS['too_big']
                    return sorted(found)
                found.append(rel)
    return sorted(found)


def _guard(key, devs, fn, *args):
    """One file's failure is that file's deviation, never a failure of the whole run."""
    try:
        fn(*args)
    except Exception:
        devs[key] = DEV_LABELS['unreadable']


def build_snapshot(cfg, with_content=True, between=None):
    """(entries, deviations, commands) for the base set. The check uses with_content=False: it compares
    hashes and ctime/inode only. entries is what the baseline stores; deviations are reported on every
    run until a person approves a state without them."""
    entries, devs, commands = {}, {}, []
    with as_user(cfg):
        for rel in REPO_FULL:
            _guard('repo:' + rel, devs, _add_full, cfg.repo, 'repo', rel, entries, devs, True, between,
                   with_content)
        for rel in REPO_CONTENT_ONLY:
            _guard('repo:' + rel, devs, _add_full, cfg.repo, 'repo', rel, entries, devs, False, between,
                   with_content)
        for rel in REPO_HASH_ONLY:
            _guard('repo:' + rel, devs, _add_hash, cfg.repo, 'repo', rel, entries, devs)
        for tree in REPO_TREES:
            for rel in _walk_tree(cfg.repo, tree, devs):
                _guard('repo:' + rel, devs, _add_full, cfg.repo, 'repo', rel, entries, devs, True, between,
                       with_content)
        for pattern in REPO_SETTINGS:
            for path in sorted(glob.glob(os.path.join(cfg.repo, pattern))):
                rel = os.path.relpath(path, cfg.repo)
                _guard('repo:' + rel, devs, _add_settings, cfg.repo, 'repo', rel, entries, devs, commands,
                       with_content)
        for rel in HOME_FULL:
            _guard('home:' + rel, devs, _add_full, cfg.home, 'home', rel, entries, devs, True, between,
                   with_content)
        for rel in HOME_SETTINGS:
            _guard('home:' + rel, devs, _add_settings, cfg.home, 'home', rel, entries, devs, commands,
                   with_content)
    return entries, devs, commands


def snapshot_extras(cfg, extras, with_content=True):
    """The discovered files (approved list) read like base files."""
    entries, devs = {}, {}
    with as_user(cfg):
        for prefix, rel in extras:
            _guard(prefix + ':' + rel, devs, _add_full, cfg.root(prefix), prefix, rel, entries, devs, True,
                   None, with_content)
    return entries, devs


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


# ---------------------------------------------------------------- discovery (install and approve only)

def _is_base(prefix, rel):
    if prefix == 'home':
        return rel in HOME_FULL
    return (rel in REPO_FULL or rel in REPO_CONTENT_ONLY or rel in REPO_HASH_ONLY
            or any(rel.startswith(t + '/') for t in REPO_TREES))


def _key_for_abs(cfg, path):
    ap = os.path.normpath(path)
    for prefix in ('repo', 'home'):
        r = os.path.normpath(cfg.root(prefix))
        if ap == r or ap.startswith(r + os.sep):
            return (prefix, os.path.relpath(ap, r))
    return None


def _resolve_token(cfg, project, token, warnings):
    path = token.replace('${CLAUDE_PROJECT_DIR}', project).replace('$CLAUDE_PROJECT_DIR', project)
    path = re.sub(r'\$\{HOME\}|\$HOME(?![A-Za-z0-9_])', lambda _m: cfg.home, path)
    if path.startswith('~/'):
        path = os.path.join(cfg.home, path[2:])
    if '$' in path or '`' in path:
        warnings.append('számított útvonal, nem oldható fel: %s' % clean(token))
        return None
    if not os.path.isabs(path):
        path = os.path.join(project, path)
    found = _key_for_abs(cfg, path)
    if found is None:
        warnings.append('a repón és a home-on kívüli útvonal: %s' % clean(token))
    return found


def _import_targets(cfg, prefix, rel, text):
    """(absolute path or None, note) pairs. Only sibling and relative references are followed."""
    base_dir = os.path.dirname(os.path.join(cfg.root(prefix), rel))
    ext = os.path.splitext(rel)[1]
    out = []
    if ext == '.py':
        for m in PY_IMPORT_RE.finditer(text):
            if m.group(1):
                names = [m.group(1)]
            else:
                names = [p.strip().split(' ')[0] for p in m.group(2).split(',') if p.strip()]
            for name in names:
                cand = os.path.join(base_dir, name + '.py')
                # A package of the same name shadows the module, so it is warned about even when both exist.
                if os.path.isdir(os.path.join(base_dir, name)):
                    out.append((None, 'csomag, nem követjük: %s' % clean(name)))
                if os.path.isfile(cand):
                    out.append((cand, None))
    elif ext in ('.mjs', '.cjs', '.js', '.ts'):
        for spec in JS_REL_RE.findall(text):
            hit = None
            for suffix in JS_SUFFIXES:
                cand = os.path.normpath(os.path.join(base_dir, spec + suffix))
                if os.path.isfile(cand):
                    hit = cand
                    break
            out.append((hit, None if hit else 'nem oldható fel: import %s' % clean(spec)))
    elif ext == '.sh':
        for tok in SH_SOURCE_RE.findall(text):
            if '$' in tok or '`' in tok:
                out.append((None, 'számított útvonal a source-ban'))
                continue
            cand = os.path.normpath(os.path.join(base_dir, tok))
            if os.path.isfile(cand):
                out.append((cand, None))
            else:
                out.append((None, 'nem oldható fel: source %s' % clean(tok)))
    return out


def discover(cfg, commands):
    """(extras, warnings): the files the hook commands reach, and what could not be resolved."""
    warnings = []
    extras = set()
    queue = []
    for project, cmd in sorted(set(commands)):
        # Quotes are dropped first, so "$CLAUDE_PROJECT_DIR"/x.py is one path, not /x.py.
        toks = HOOK_PATH_RE.findall(cmd.replace('"', '').replace("'", ''))
        for tok in toks:
            found = _resolve_token(cfg, project, tok, warnings)
            if found is not None:
                queue.append(found)
    seen = set()
    with as_user(cfg):
        while queue:
            key = queue.pop(0)
            if key in seen:
                continue
            seen.add(key)
            if len(seen) > MAX_DISCOVERED:
                warnings.append('túl sok felfedezett fájl, a többi nem kerül a listára')
                break
            prefix, rel = key
            label = clean(display(prefix + ':' + rel))
            if not os.path.isfile(os.path.join(cfg.root(prefix), rel)):
                warnings.append('hiányzó fájl a hook-láncban: %s' % label)
                continue
            if not _is_base(prefix, rel):
                extras.add(key)
            status, payload, _ = read_file(cfg.root(prefix), rel)
            if status != 'ok':
                warnings.append('%s: %s' % (label, clean(payload)))
                continue
            for cand, note in _import_targets(cfg, prefix, rel, payload.decode('utf-8', 'replace')):
                if note is not None:
                    warnings.append('%s: %s' % (label, note))
                    continue
                found = _key_for_abs(cfg, cand)
                if found is None:
                    warnings.append('%s: import a repón és a home-on kívül' % label)
                    continue
                queue.append(found)
    return sorted(extras), warnings


def watch_from(baseline):
    return [(p, r) for p, r in baseline.get('watch', [])]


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


def dist_warnings(diffs):
    warnings = []
    changed = set(key for key, _ in diffs)
    for key in sorted(changed):
        if key.startswith('repo:dist/') and key.endswith('.js'):
            src = 'repo:src/' + key[len('repo:dist/'):-len('.js')] + '.ts'
            if src not in changed:
                warnings.append('build-kimenet változott, a forrása nem: %s' % display(key))
    return warnings


# ---------------------------------------------------------------- messages and sending

def alert_text(items, restored=False):
    head = 'Kapu-figyelő: változás volt, azóta visszaállt, %d tétel:' if restored else 'Kapu-figyelő: változás, %d tétel:'
    lines = [head % len(items)]
    for item in items[:MAX_ALERT_LINES]:
        lines.append('%s: %s' % (clean(display(item[0])), item[1]))
    if len(items) > MAX_ALERT_LINES:
        lines.append('+%d' % (len(items) - MAX_ALERT_LINES))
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
        'pending': [],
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
    try:
        req = urllib.request.Request(url, data=data, method='POST')
        with (opener or _open)(req) as resp:
            body = resp.read()
    except urllib.error.HTTPError as e:
        raise SendError('HTTP %d' % e.code) from None
    except urllib.error.URLError as e:
        raise SendError('hálózati hiba: %s' % type(e.reason).__name__) from None
    except Exception as e:
        # Any other failure, such as an InvalidURL whose text holds the URL and so the token: class name only.
        raise SendError('hiba: %s' % type(e).__name__) from None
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


def _pending_item(item):
    return tuple((list(item) + [None, None, None])[:3])


def _merge_pending(pending, fresh):
    """One item per key: [key, kind, content hash]. The newest kind and hash win."""
    by_key = {}
    for item in list(pending):
        by_key[item[0]] = (list(item) + [None, None, None])[:3]
    for item in fresh:
        # A touch (same content, new ctime) must not hide a content change that is still pending.
        if item[1] == 'érintve' and item[0] in by_key:
            continue
        by_key[item[0]] = (list(item) + [None, None, None])[:3]
    return [by_key[k] for k in sorted(by_key)]


@contextlib.contextmanager
def state_lock(cfg):
    """Serializes the check and the approval on the state and the baseline: a check that runs while an
    approval writes never sees the new baseline with the old pending list."""
    fd = os.open(cfg.path(LOCK_FILE), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def run_check(cfg):
    with state_lock(cfg):
        return _run_check(cfg)


def _run_check(cfg):
    """Compares the base set and the approved list with the baseline. It never discovers anything."""
    now = cfg.now()
    baseline = load_json(cfg.path(BASELINE_FILE), None)
    state = load_state(cfg)
    if not isinstance(baseline, dict):
        write_status(cfg, now, state, files=0, deviations=0, approved=False)
        return 0
    entries, devs, _ = build_snapshot(cfg, with_content=False)
    x_entries, x_devs = snapshot_extras(cfg, watch_from(baseline), with_content=False)
    entries.update(x_entries)
    devs.update(x_devs)
    diffs = compare(baseline.get('entries', {}), entries, devs)
    rchg = runner_changes(baseline.get('runners', {}), runner_snapshot(cfg))
    if diffs:
        fresh = [[key, kind, entries.get(key, {}).get('sha256')] for key, kind in diffs]
        state['pending'] = _merge_pending(state.get('pending', []), fresh)
    pending = state.get('pending', [])
    if pending:
        # The digest covers everything still unsent, so any new item makes the state due.
        digest = sha(canon(pending))
        if digest != state['last_digest']:
            log(cfg, 'új állapot, %d tétel' % len(pending))
        due = digest != state['last_digest'] or now - state['last_alert_ts'] >= REPEAT_S
        if due and _gap_ok(state, now) and _send(cfg, alert_text(pending, restored=not diffs), state, now):
            state['pending'] = []
            state['last_digest'] = digest
            state['last_alert_ts'] = now
    else:
        state['last_digest'] = None
    # Counts are files, not settings keys: a settings file with two changed keys is one deviation.
    entry_files = set(k.split('#', 1)[0] for k in entries)
    dev_files = set(k.split('#', 1)[0] for k, _ in diffs)
    matched, deviating = len(entry_files - dev_files), len(dev_files)
    local = time.localtime(now)
    day = time.strftime('%Y-%m-%d', local)
    if state['last_daily_day'] != day and local.tm_hour >= DAILY_HOUR and _gap_ok(state, now):
        if _send(cfg, daily_text(matched, deviating, rchg), state, now):
            state['last_daily_day'] = day
    write_private(cfg.path(STATE_FILE), state)
    write_status(cfg, now, state, files=matched, deviations=deviating, approved=True)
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


CONTENT_KINDS = ('megváltozott', 'új', 'eltűnt')


def _text_lines(key, data):
    text = data.decode('utf-8', 'backslashreplace')
    if '#' in key and key.rsplit('#', 1)[1] in ('hooks', 'disableAllHooks'):
        try:
            text = json.dumps(json.loads(text), indent=2, sort_keys=True, ensure_ascii=True)
        except ValueError:
            pass
    return text.split('\n')


def content_diff(key, kind, before, after):
    """Unified diff of the approved content against the snapshot, every line cleaned. The decision is made
    by the stored data, never by the name: an entry without content (hash-only secret, env value) and dist
    build output show a note instead of content."""
    if kind not in CONTENT_KINDS:
        return []
    if key.startswith('repo:dist/'):
        return ['  (build-kimenet, csak a név)']
    old = base64.b64decode(before['b64']) if isinstance(before, dict) and 'b64' in before else None
    new = base64.b64decode(after['b64']) if isinstance(after, dict) and 'b64' in after else None
    if old is None and new is None:
        return ['  (tartalom nincs megjelenítve)']
    label = display(key)
    lines = difflib.unified_diff(
        _text_lines(key, old) if old is not None else [],
        _text_lines(key, new) if new is not None else [],
        fromfile=label + ' (jóváhagyott)', tofile=label + ' (most)', lineterm='')
    return [clean(line) for line in lines]


def approve(cfg, isatty, ancestors, input_fn=input, out=print, after_snapshot=None):
    """The snapshot taken here, in memory, becomes the baseline. A file rewritten after it is a change
    the next check reports; it never ends up in the baseline."""
    if not isatty:
        out('Csak terminálból hagyható jóvá.')
        return 1
    if _is_tmux(ancestors):
        out('tmux alatt nem hagyható jóvá, terminálból futtasd.')
        return 1
    entries, devs, commands = build_snapshot(cfg, with_content=True)
    extras, warnings = discover(cfg, commands)
    x_entries, x_devs = snapshot_extras(cfg, extras, with_content=True)
    entries.update(x_entries)
    devs.update(x_devs)
    runners = runner_snapshot(cfg)
    if after_snapshot is not None:
        after_snapshot()
    baseline = load_json(cfg.path(BASELINE_FILE), None)
    baseline = baseline if isinstance(baseline, dict) else {}
    diffs = compare(baseline.get('entries', {}), entries, devs)
    rchg = runner_changes(baseline.get('runners', {}), runners)
    old_watch = set(tuple(x) for x in baseline.get('watch', []))
    new_watch = set(extras)
    for prefix, rel in sorted(new_watch - old_watch):
        out('Figyelt lista: bekerül: %s' % clean(display(prefix + ':' + rel)))
    for prefix, rel in sorted(old_watch - new_watch):
        out('Figyelt lista: kikerül: %s' % clean(display(prefix + ':' + rel)))
    if any(key.endswith('#hooks') for key, _ in diffs):
        for project, cmd in sorted(set(commands)):
            out('Hook-parancs: %s' % clean(cmd))
    for key, kind in diffs:
        if not baseline:
            # The first approval shows names and hashes only, never content.
            out('%s: %s, sha256 %s' % (clean(display(key)), kind, (entries.get(key) or {}).get('sha256')))
            continue
        out('%s: %s' % (clean(display(key)), kind))
        for line in content_diff(key, kind, baseline.get('entries', {}).get(key), entries.get(key)):
            out(line)
    for name in rchg:
        out('Futtató (csak jelzés): %s' % clean(name))
    list_changed = bool(new_watch ^ old_watch)
    pending = load_state(cfg).get('pending', [])
    shown = set(_pending_item(item) for item in pending)
    # Pending items are re-added on every run while the deviation lasts. They count as unsent only when
    # the digest of the list differs from the digest of the last alert that went out.
    saved = load_state(cfg)
    unsent = [] if pending and sha(canon(pending)) == saved.get('last_digest') else pending
    for item in unsent:
        out('Függő (még nem küldött): %s: %s' % (clean(display(item[0])), clean(item[1])))
    # Warnings come last, right before the question.
    absent = [rel for rel in OPTIONAL_REPO if ('repo:' + rel) not in entries]
    for warn in warnings + dist_warnings(diffs):
        out('FIGYELEM: %s' % clean(warn))
    for rel in absent:
        out('Hiányzó opcionális fájl, a baseline hiányzóként rögzíti: %s' % clean(rel))
    if not diffs and not rchg and not list_changed and not pending and baseline:
        out('Nincs eltérés a jóváhagyotthoz képest.')
        return 0
    if input_fn('Jóváhagyás? Írd be: igen > ').strip() != 'igen':
        out('Nem jóváhagyva.')
        return 1
    with state_lock(cfg):
        write_private(cfg.path(BASELINE_FILE), {
            'version': VERSION,
            'approved_at': cfg.now(),
            'absent': absent,
            'watch': [[prefix, rel] for prefix, rel in extras],
            'entries': entries,
            'runners': runners,
        })
        state = load_state(cfg)
        state['last_digest'] = None
        state['last_alert_ts'] = 0
        # The approved snapshot is the new baseline. A pending item whose content is in it is approved, so
        # it goes, whether it was shown or a check added it during the prompt. An item whose content is not
        # in the snapshot changed after it, and stays for the next check.
        old_entries = baseline.get('entries', {})

        def approved_by_snapshot(x):
            key, kind, h = _pending_item(x)
            if h is None:
                # Only a removal is approved, and only when the old baseline had the entry and the snapshot
                # neither has it nor reports a deviation for it. A deviation (symlink, unreadable) stays.
                return (kind == 'eltűnt' and key in old_entries and key not in entries
                        and key.split('#', 1)[0] not in devs)
            return key in entries and entries[key].get('sha256') == h

        shown |= set(_pending_item((key, kind, (entries.get(key) or {}).get('sha256'))) for key, kind in diffs)
        state['pending'] = [x for x in state.get('pending', [])
                            if _pending_item(x) not in shown and not approved_by_snapshot(x)]
        _send(cfg, 'Kapu-figyelő: jóváhagyva, %d változás.' % (len(diffs) + len(rchg)), state, cfg.now())
        write_private(cfg.path(STATE_FILE), state)
    out('Jóváhagyva.')
    return 0


def show_command(cfg, arg, out):
    baseline = load_json(cfg.path(BASELINE_FILE), None)
    entries = baseline.get('entries', {}) if isinstance(baseline, dict) else {}
    for key in (arg, 'repo:' + arg, 'home:' + arg):
        entry = entries.get(key)
        if entry is None:
            continue
        if 'b64' not in entry:
            out('Nincs megjelenítve: ez csak hash (titok vagy beállítás-kulcs).')
            return 1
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


# Base files that may be missing on a machine: their absence is recorded, and their later appearance is new.
OPTIONAL_REPO = ('store/egress-vendor-hosts.json', 'store/outgoing-copy-gate-rules.json')


def repo_problems(repo):
    """Refuses a typo or a relative path before anything is written: the repo must be an absolute
    directory that holds every base file."""
    if not os.path.isabs(repo):
        return ['a repó útvonalának abszolútnak kell lennie']
    if not os.path.isdir(repo):
        return ['nincs ilyen könyvtár: a repó útvonala']
    missing = [rel for rel in REPO_FULL if rel not in OPTIONAL_REPO and not os.path.isfile(os.path.join(repo, rel))]
    if missing:
        return ['a repóban hiányzó alapfájlok: %s' % ', '.join(missing[:5])]
    return []


def install(repo, uid, input_fn, getpass_fn, out, isatty, ancestors):
    if os.geteuid() != 0:
        out('Csak rootként telepíthető (sudo).')
        return 1
    if uid == 0 or not isatty or _is_tmux(ancestors):
        out('Telepítés csak a sudo-t kiadó felhasználó terminálján, tmux nélkül.')
        return 1
    problems = repo_problems(repo)
    if problems:
        for problem in problems:
            out('Hiba: %s' % clean(problem))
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
