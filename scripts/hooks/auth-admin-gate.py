#!/usr/bin/env python3
"""auth-admin-gate.py -- PreToolUse hard gate: an agent's Bash call may not mint or
destroy a login, a session or a bearer, and may not approve its own request.

WHY A HOOK: the dashboard routes that create users, tokens, device keys and browser
enrolment codes are session-only (403 `human_session_required` for a bearer caller), but
the machine's own break-glass paths do the same work with NO HTTP and NO auth gate:
  (1) the dashboard-user CLI (`npm run dashboard-user`, tsx/node on scripts/dashboard-user.*,
      scripts/security-reset*), which writes the database directly,
  (2) the per-agent token CLI (`npm run agent-tokens`, scripts/agent-tokens.*), which mints, rotates and revokes
      the bearer tokens of the live store with no HTTP and no auth gate, and
  (3) a direct write to the auth tables of the live database (a SQL client such as psql or sqlite3, python, node).
An agent that can run either can give itself a human session, and then a human-only
approval (email_send, ...) is no longer a human decision. A hook runs regardless of the
permission mode (see destructive-gate.py for why a settings.json deny list is not enough).

WHAT IS BLOCKED (exit 2):
  1. The CLI: any invocation of dashboard-user / security-reset except the read-only
     `list`. Shapes followed (for what is not, see the limits further down): npm/pnpm/yarn run, npx/bunx/pnpm dlx,
     tsx/ts-node/node/bun/deno/vite-node (compiled dist/ too), a direct ./scripts/ path,
     shell globs and brace expansions of the name, bash/sh/zsh -c, eval, env -S, xargs, find
     -exec, timeout/nice/nohup/... wrappers, heredocs and here-strings, `echo ... | bash`,
     $(...) and backticks, `ssh host ...`, tmux send-keys / run-shell, osascript,
     shell variables assigned in the same command line, and a shell script file that
     contains such a call (bash x.sh, source x.sh, ./x.sh).
     The token CLI follows the same shapes by a VERB rule: the first argument must be `check` or
     `archive-shared-age` (none of them writes a token); `issue` (also with --rotate / --dry-run),
     `issue-operator`, `rotate-shared`, `revoke`, any other verb, a flag in the verb's place and a missing verb are
     denied (default-deny). The config runner form `tsx scripts/with-config.ts agent-tokens <verb>` is followed
     (the name is the word after the runner; a name built at run time is denied). Interpreter code that names the CLI
     module (scripts/agent-tokens, src/agent-tokens) or one of its token writers (issueAgentToken, ...) is denied.
  2. `--password-stdin` on any command (except docker/podman/buildah/skopeo/helm/crane
     login), also when the command is hidden behind a wrapper.
  3. A write (INSERT/UPDATE/DELETE/REPLACE/DROP/ALTER/RENAME TO/.import/.restore) on an
     auth table: dashboard_users, auth_sessions, api_tokens, device_keys (+ their _old
     and _seq shadows), approvals / approval_events (an agent must not approve its
     own request by writing the row) and system_config (the runtime config; it holds the
     RBAC gate mode, so an agent must not switch its own gate off by writing the row: it
     goes through the dashboard settings route, where loosening needs a human session).
     sqlite3 / sqlite / litecli / sqlite-utils /
     duckdb / psql ...: only when the database is the live store (path-aware: a copy in
     /tmp is the QA instances' own business) or cannot be resolved. python / node / perl /
     ruby / php code (-c / -e / heredoc / here-string / pipe) has no visible path, so a
     write to those tables there is blocked wherever it points. The app's own mutators
     (createDashboardUser, securityReset, insertApiToken, ...) in interpreter code are
     blocked too, and so is interpreter code that starts the CLI by a call the gate knows (not every call: see OPEN COMMAND
     FORMS further down).
  4. Base64/xxd/openssl-decoded text handed to a shell or eval (the decoded text cannot be
     inspected, so it is not let through).
READS ARE ALLOWED: SELECT, `.dump`, `.schema`, `.tables`, `npm run dashboard-user -- list`,
`npm run agent-tokens -- check|archive-shared-age` (`list` is not: it prints every tenant's token ids and names).
The throw-away-store exemption: a MARVEEN_STORE_DIR that points away from the live store exempts the login CLI, and
the token CLI for `issue-operator`, `rotate-shared` and `revoke`, only while no PostgreSQL configuration is seen. It does
NOT exempt `issue`: that verb writes each agent's token file into the agent's own directory, outside the store dir. A
PostgreSQL URL in any layer (command, environment, .env, secret mount, mode marker) voids the exemption for both CLIs.
Neither CLI keeps a database in the store dir: both take it from MARVEEN_PG_URL and refuse to start without one, so what
the exemption lets through finds no database to write.

BOUNDED AND FAIL-CLOSED (same rules as outgoing-copy-gate.py, #650): one linear lexer
pass, hard limits (command size, heredoc openers, opener line length, nesting depth, a
total work budget), and over a limit the gate DENIES ("too large to inspect"), because a
hook still running at its timeout is NOT a deny. A wall-clock alarm (8 s, under the
10 s hook timeout) turns a hang into an explicit exit 2. Bad input, an internal error,
an unreadable event: exit 2. Exit 0 only after a complete inspection found nothing.

HONEST LIMITS (good-faith protection against the same OS user, like the docs say):
  - psql: an inline write to the auth tables (`-c`, `-d`, the URL form, `PGDATABASE=`, `-h -U`, a here-string) is refused; a read
    passes. A SQL file the gate can read (`psql -f FILE`, `psql < FILE`, `cat FILE | psql`) is read and refused when its text
    writes the auth tables. The accepted class: a file the gate cannot read (it does not exist, or is not readable) passes, and so
    does a file that the same command creates; the gate does not follow those.
  - RESIDUAL RISK, the denylist class: a script the agent CONSTRUCTS first is not seen. A copy of the CLI script made in
    the same command by anything but `ln` / `link` / `cp` / `mv` / `install` / `rsync` / `ditto` (those ARE seen: the new name
    does not exist yet when the gate looks, so it is remembered: `cat x > y`, `tee`, `dd of=`, a heredoc or a docstring written
    out are NOT), a HARD link that already exists (the same file under a
    new name: the stem of its path is the new name; a hard link made by an `ln` in the same text IS seen), a one-off .ts
    written with the Write tool, a module
    path or a function name built from strings, `npm --script-shell`, NODE_OPTIONS (`--import X` / `--require X` in it); likewise a COMMAND word that is itself
    built at run time (`$V run agent-tokens issue`, `{npm,yarn} run agent-tokens issue`: the package manager is not named). The
    gate is not a sandbox. Forms it does see: package-manager wrappers
    (corepack, also with a pinned version, npx, pnpm, yarn, yarnpkg, bun), their workspace selectors (`pnpm --filter x`,
    `yarn workspace x`; a word after a flag is read both as the flag's value and as the command, and so it is on a node / tsx / bun
    line: `tsx --any-flag value scripts/x.ts`), their run shorthands (`pnpm tsx scripts/x.ts`,
    also a package manager or a path to a binary handed to them, `npm explore pkg -- cmd`, `npm exec --call=cmd`), runner binaries (also
    by the path of their binary or package: `node node_modules/.bin/tsx`), a preload that names the CLI (`tsx --import
    scripts/x.ts`), the CLI source fed to an interpreter that reads its script from stdin (`cat scripts/x.ts | tsx - issue`, `tsx - <
    scripts/x.ts`, `tsx /dev/stdin`, `tsx <(cat scripts/x.ts)`), a command line started by detached `screen -dm` / `tmux new-session
    -d`, what a process substitution prints when it is sourced or run (`source <(echo "npm run x")`), a link that already exists or that an
    `ln` of the same command makes (the stem of its real path counts, for the CLI scripts and for the config runner, by a
    bare name too), the config runner form, shells and shell script files.
  - The credential minters with NO allowed verb (`dashboard-url`, `remote-access-enroll` and its npm alias `remote-enroll`,
    DENY_CLI_NAMES) are denied, with an argument and with none, in the shapes the test derives from the login CLI's rows and
    from its own matrix, whatever the arguments and whatever MARVEEN_STORE_DIR says (`remote-access-enroll` writes the
    caller's authorized_keys, outside the store dir, so a throw-away store exempts nothing). A command embedded in another
    language is read without what closes it in the forms the test lists (awk, sed's `e` flag after `/`, `screen -X stuff`,
    an editor's `!command`), for all five CLI names. That is not every form: see OPEN COMMAND FORMS below, and SECOND LAYER
    for what still refuses some of them. The alias `remote-enroll` is denied wherever the gate reads it as part of a command (an npm script, a
    command word, a path such as `./scripts/remote-enroll.ts`, which is no file of the repo): stricter than the table above says, on purpose. In interpreter code
    (node, tsx: `-e`, `-p`, `--eval`, the clusters `-pe` / `-ep` / `-pe=...`, code glued to the flag as `-e"..."`, behind a preload
    `-r X`) the two entry scripts named by a PATH (`import('../scripts/dashboard-url.ts')`, `require`, `new URL(...)`, an absolute path)
    are denied like the writers' names (`mintDeviceToken`, `enrollAuthorizedKey`, `removeEnrolledKey`, `removeBridgeSshAccess`,
    `issueEnrollCode`, `issueAgentToken`, `createDashboardUser`). NAMED LIMITS, documented and not closed here (the same class is
    open for the login and token CLIs, so none of it is new):
      a) from interpreter code only known call forms of an exec are followed (item o lists ones that are not), and a followed
         one (python os.system / subprocess with shell=True, node execSync / spawnSync, perl or ruby with parentheses) still
         misses a script named by a non-canonical path (a double slash, `./scripts/./`, upper case, a brace group, an
         empty-quote gap);
      b) an unknown wrapper (`watch`, `script -q /dev/null`) with a quoted or escaped name;
      c) a name built at run time (string concatenation, join, a unicode escape, base64 + eval, a loop variable, a name computed with
         `$( )`, `which npm`);
      d) the script file copied elsewhere by a command of an earlier call and run from there;
      e) a name fed by `find -exec` or `xargs`;
      f) a node program started from python code that holds a writer's name;
      g) `NODE_OPTIONS` with `--import` / `--require` (for every CLI);
      h) a one-line node program that imports scripts/lib/agent-api.mjs and calls the dashboard with the OPERATOR token: it passes
         this gate and the secret-read gate (the two gates share that root: the operator token is readable by the same OS user; a
         separate decision, not covered here);
      i) a script FILE on disk (node, python) that imports the module or an entry script: not read, like every script file of another
         language (its test fixtures legitimately name the CLIs);
      j) a `data:` URL preload whose path is base64 or percent-encoded (a plain `data:` URL preload is read as code);
      k) an interpreter binary named in a way the gate does not know (`node-18`, a custom build name; `node` / `nodejs` with digits and
         the ts-node entry points are known);
      l) a version manager in front of the interpreter (`volta run node ...`, `n exec 18 node ...`): an unknown wrapper, as item b.
    OPEN COMMAND FORMS (the gate passes them; m, n and p measured with the login CLI too, o and q with the two credential
    minters):
      m) sed with another delimiter (such as `:`, `~`, `+`, `=`), with `e` written as a command of its own (`;e`), or with `e`
         next to another flag as in `/ew`, when the CLI name is the last word;
      n) an editor's ex command that names the entry script by a path (`:!./scripts/...`, `+!./scripts/...`) as the last word;
      o) an `npm run` command started from interpreter code by perl or ruby `system` without parentheses, perl `exec` without
         parentheses, perl, ruby or php backticks, ruby `spawn` / `PTY.spawn`, python `pty.spawn`, perl's pipe `open`, php's
         `popen` / `proc_open` or lua's `io.popen` (ruby `IO.popen(...)`, python `os.popen(...)` and node `spawn` are followed);
      p) a command handed to `at`, `batch` or `crontab -` through a pipe;
      q) a git alias given on the command line that runs the script by its path (`git -c alias.x='!./scripts/...'`); the two
         scripts are not executable files, so this starts nothing today.
    The gate judges NAMES, not use: node code that only PRINTS a string naming a writer or an entry script is denied too (strict
    on purpose, the same price the dashboard-user rows pay).
    In node code every `-e`, `--eval`, `-p`, `--print`, `-pe` and `-ep` is read, not the first one: `node -p -e "code"` carries its code
    after the SECOND flag (the print flag only looks as if it took `-e` as its value). Standard input is judged next to the flag code.
    SECOND LAYER: the CLIs refuse at their own entry (src/agent-session-guard.ts: the agent-session environment marker, or
    the pane process of an agent session among the ancestors; exit 77, one audit row). `dashboard-url` and
    `remote-access-enroll` refuse every call, `dashboard-user` and `agent-tokens` their mutating verbs only. It acts on a
    process started from an agent session (measured through sh -c, vim, perl and ruby for the two credential minters). It does
    NOT protect a command that `crontab` runs later (measured: no agent session around it), nor one started by an agent that
    scrubs its environment and detaches the process. `at` and `batch` are not measured: their jobs inherit the environment, so
    by the code the refusal applies there. Not part of this gate: the npm aliases read the config snapshot
    before the guard of the script runs (read only).
  - A script FILE of another language (python/node) that an agent wrote and then runs is
    not read: test fixtures in the repo legitimately contain INSERT INTO api_tokens ...
    and would be blocked. Shell script files ARE read (nothing in the repo calls the CLI).
  - A table name built at run time (f"UPDATE {t} SET ...") is not seen.
  - Anything the owner types in their own terminal is not under a hook at all.
  - Only the Bash tool is inspected here.

Contract: exit 0 = allow (silent), exit 2 = block (stderr surfaced to the model).
NOT wired into any settings.json by this file; the coordinator wires it (Bash matcher,
timeout 10, the same `command -v python3 || exit 2` guard as destructive-gate).
"""
import fnmatch
import glob
import hashlib
import json
import os
import re
import signal
import stat
import sys

HARD_TIMEOUT_S = 8
MAX_EVENT_CHARS = 524288
MAX_CMD_CHARS = 131072
MAX_HEREDOC_OPENERS = 32
MAX_OPENER_LINE_CHARS = 4096
MAX_NEST = 6
MAX_WORK_CHARS = 1048576      # total characters lexed over the whole inspection
MAX_CALLS = 400               # total check_command invocations
MAX_WORDS_PER_COMMAND = 20000
MAX_SUBS = 128
MAX_SCRIPT_BYTES = 262144
MAX_BRACE_ALTS = 64
MAX_GLOB_HITS = 50
MAX_STORE_SCAN = 1024         # directory entries looked at when hunting for the live DB files
MAX_LIVE_INODES = 64          # live-store inodes kept
MAX_TRIGGER_HEADS = 64        # `CREATE TRIGGER` headers looked at per text; more is "unknown"
TRIGGER_WINDOW = 4000         # characters after `CREATE TRIGGER` searched for `ON <auth table>`
MAX_LINK_DESTS = 16           # `ln` link names followed exactly; more is "unknown"
MAX_CD_TARGETS = 16           # absolute `cd` targets followed exactly; more is "unknown"
MAX_GENERIC_MARKERS = 8      # marker hits followed per argument text in the generic fallback

CLI_NAMES = ('dashboard-user',)
CLI_PREFIXES = ('security-reset',)
# A third CLI kind: the credential minters that have NO verb an agent may run (every call is denied, a throw-away store does not
# change it). `dashboard-url` asks the running dashboard for a browser enrollment code signed with the OPERATOR token (the code
# trades for an admin token). `remote-access-enroll` (npm alias `remote-enroll`) writes an SSH key into the calling user's
# authorized_keys and mints a device admin token: it writes OUTSIDE the store dir, so an isolated store exempts nothing. One
# name table, one place: a CLI added here is denied in every shape the gate already follows (runners, wrappers, links, stdin).
DENY_CLI_NAMES = ('dashboard-url', 'remote-access-enroll', 'remote-enroll')
# A second CLI kind: the per-agent token admin (`npm run agent-tokens`). It mints and revokes bearers of the live
# store on both backends, so it is gated like the login CLI, but by a VERB rule (a read verb passes, anything else
# is denied) instead of the login CLI's single `list` form.
TOKEN_CLI_NAME = 'agent-tokens'
# The verbs an agent may run: none of them writes an auth row (`check` reads, `archive-shared-age` compares
# an extracted archive with the live row). Every other verb, an unknown verb and a missing verb is denied (default-deny).
TOKEN_CLI_READ_VERBS = ('check', 'archive-shared-age')
# The write verbs a throw-away MARVEEN_STORE_DIR exempts: their files are UNDER the store dir (store/.operator-token,
# store/.dashboard-token). The database is not: it comes from MARVEEN_PG_URL, and a configuration that names one voids
# the exemption (without one the CLI refuses to start). `issue` is
# NOT here: it writes the token file of each agent into the agent's own directory (agents/<name>/.agent-token, the
# project root for the main agent), which is outside the store dir, so a throw-away store would still replace the file
# of a live agent with a token the live database does not know (that agent would be locked out).
TOKEN_CLI_STORE_ONLY_VERBS = ('issue-operator', 'rotate-shared', 'revoke')
# the tag `_is_cli_name` returns: which rule `_cli_decision` applies
KIND_LOGIN = 'login'
KIND_TOKENS = 'tokens'
KIND_DENY = 'deny'
# `tsx scripts/with-config.ts <name> ...` runs the named script: the CLI name is the positional after the runner script
CLI_RUNNER_STEM = 'with-config'
AUTH_TABLES = (
    'dashboard_users', 'auth_sessions', 'api_tokens', 'device_keys',
    'api_tokens_old', 'api_tokens_seq', 'device_keys_old', 'device_keys_seq',
    'approvals', 'approvals_old', 'approval_events',
    # the runtime config the server reads while it runs: a row of it can switch a protection off (the RBAC
    # gate mode), and the only legitimate writer is the dashboard settings route (human-session rule for a
    # loosening, journal row). Matched by TABLE, not by key: a key name can be spelled around (hex, concat,
    # a bound parameter), the table name cannot.
    'system_config',
    # the schema table: rewriting a row of it (PRAGMA writable_schema) edits or drops an auth table's
    # definition and can leave the whole database unreadable
    'sqlite_master', 'sqlite_schema', 'sqlite_temp_master', 'sqlite_temp_schema',
    # raw page access: a write here edits the database file directly
    'sqlite_dbpage',
)


class InspectionLimit(Exception):
    """The command is too large / too deep to inspect inside the hook timeout (DENY)."""


class Deny(Exception):
    def __init__(self, reason):
        Exception.__init__(self, reason)
        self.reason = reason


class Opaque(Exception):
    """The text a shell / interpreter / SQL client reads comes out of a decoder (base64 -d, xxd -r,
    openssl, gunzip ...): it cannot be inspected. A shell or interpreter DENIES; a SQL client only
    when the database is the live store."""


# --------------------------------------------------------------------------------------
# audit (best effort, never changes the verdict; absent helpers just mean no audit row)
# --------------------------------------------------------------------------------------

def _hooks_dir():
    return os.path.dirname(os.path.abspath(__file__))


def _install_root():
    env = os.environ.get('CLAUDE_PROJECT_DIR')
    if env and os.path.isdir(env):
        return os.path.realpath(env)
    return os.path.dirname(os.path.dirname(_hooks_dir()))


# The session of the event being judged, set by main() once the event is parsed and read by _audit.
_EVENT = {'session_id': None}


def _audit(agent_id, reason_hash):
    try:
        sys.path.insert(0, _hooks_dir())
        import agent_token  # noqa: E402
        import urllib.request  # noqa: E402
        root = _install_root()
        # The token and the body id of the send: the launcher's agent when it names one (see agent_token.send_identity).
        sender = agent_token.send_identity(agent_id)
        auth = agent_token.resolve(agent_id=sender, store_dir=os.path.join(root, 'store'))
        if not auth.token:
            return
        import dashboard_api  # noqa: E402  the shared resolver: DASHBOARD_BASE_URL, WEB_PORT, the install's .env
        base = dashboard_api.base_url()
        urllib.request.urlopen(
            urllib.request.Request(
                base + '/api/hook-audit',
                data=json.dumps({'agent_id': sender, 'hook_type': 'PreToolUse', 'verdict': 'deny',
                                 'tool_name': 'Bash', 'reason': reason_hash,
                                 # The raw session id as the trace of the row (the server drops anything else).
                                 'trace_id': _EVENT['session_id'] if isinstance(_EVENT['session_id'], str) else None,
                                 }).encode(),
                headers=auth.headers({'Content-Type': 'application/json'}),
                method='POST'),
            timeout=2)
    except Exception:
        pass


def _agent_id(cwd):
    try:
        sys.path.insert(0, _hooks_dir())
        import ledger_lib  # noqa: E402
        return ledger_lib.agent_id_from_cwd(cwd)
    except Exception:
        return None


def block(reason, cwd=''):
    h = hashlib.sha256(reason.encode('utf-8', errors='replace')).hexdigest()[:16]
    if not os.environ.get('AUTH_ADMIN_GATE_NO_AUDIT'):
        _audit(_agent_id(cwd), h)
    sys.stderr.write(
        'AUTH-ADMIN-KAPU: BLOKKOLVA.\n' + reason +
        '\n\nEz a kapu azt vedi, hogy egy agens ne tudjon bejelentkezest, sessiont vagy tokent '
        'letrehozni/torolni, es sajat kerest jovahagyni. A dontes a tulajdone: a dashboardon, '
        'bejelentkezve. Ne probald mas uton megkerulni; ha ez tevedes vagy tenyleg kell, ird meg '
        'Jarvisnak, hogy MIT es MIERT, es o elvegzi vagy tovabbitja.\n')
    sys.exit(2)


# --------------------------------------------------------------------------------------
# lexer: one linear pass; words keep the info the rules need
# --------------------------------------------------------------------------------------

# stands in Word.shape where a variable with an unknown value was (Word.text simply leaves it out)
_UNKNOWN = '\ue000'


class Word(object):
    __slots__ = ('text', 'dyn', 'alts', 'quoted', 'assign', 'shape', 'stale')

    def __init__(self, text, dyn=False, alts=None, quoted=False, assign=False, shape=None, stale=False):
        self.text = text
        # the text holds what is known, but something else may run: read by the runner-target and command-string
        # checks only, so every other rule sees the word as before
        self.stale = stale
        self.shape = text if shape is None else shape
        self.dyn = dyn
        self.alts = alts if alts else [text]
        self.quoted = quoted
        self.assign = assign   # NAME=value with the NAME= part unquoted (a quoted value is fine)


class Seg(object):
    __slots__ = ('words', 'assigns', 'unread', 'heredocs', 'herestr', 'stdin_files', 'prev', 'subs', 'out_files')

    def __init__(self):
        self.words = []
        self.assigns = []
        self.unread = []       # names of `assigns` whose value has a part built at run time
        self.heredocs = []     # (body, quoted_delimiter)
        self.herestr = []
        self.stdin_files = []
        self.out_files = []    # Word objects: the targets of > >> >| &> redirections
        self.prev = None       # previous segment of the same pipeline
        self.subs = []         # $(...) / `...` / <(...) bodies seen in this segment


_ASSIGN = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*=')
_NAME = re.compile(r'[A-Za-z_][A-Za-z0-9_]*')
_SAFE_ENV = ('HOME', 'PWD', 'OLDPWD', 'USER', 'TMPDIR', 'LOGNAME')
_KEYWORDS = ('if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '}', '!', 'time', 'coproc')


class Budget(object):
    def __init__(self):
        self.chars = 0
        self.calls = 0
        self.subs = 0


def _match_paren(s, i):
    """Index of the ')' that closes the '(' just before s[i]; -1 if none. Quote-aware, bounded
    by the string; one pass."""
    depth = 1
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == '\\':
            i += 2
            continue
        if ch == "'":
            j = s.find("'", i + 1)
            if j == -1:
                return -1
            i = j + 1
            continue
        if ch == '"':
            i += 1
            while i < n and s[i] != '"':
                i += 2 if s[i] == '\\' else 1
            i += 1
            continue
        if ch == '(':
            depth += 1
        elif ch == ')':
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _find_backtick(s, i):
    n = len(s)
    while i < n:
        if s[i] == '\\':
            i += 2
            continue
        if s[i] == '`':
            return i
        i += 1
    return -1


def _ansi_c(body):
    """Decode the body of $'...' (\\xHH, \\NNN, \\n, \\t, \\\\, \\', \\")."""
    out = []
    i = 0
    n = len(body)
    simple = {'n': '\n', 't': '\t', 'r': '\r', 'a': '\a', 'b': '\b', 'f': '\f', 'v': '\v',
              '\\': '\\', "'": "'", '"': '"', 'e': '\x1b', 'E': '\x1b'}
    while i < n:
        c = body[i]
        if c != '\\' or i + 1 >= n:
            out.append(c)
            i += 1
            continue
        d = body[i + 1]
        if d in simple:
            out.append(simple[d])
            i += 2
        elif d == 'x':
            m = re.match(r'[0-9A-Fa-f]{1,2}', body[i + 2:i + 4])
            if m:
                out.append(chr(int(m.group(), 16)))
                i += 2 + len(m.group())
            else:
                out.append('\\x')
                i += 2
        elif d in '01234567':
            m = re.match(r'[0-7]{1,3}', body[i + 1:i + 4])
            out.append(chr(int(m.group(), 8) & 0xFF))
            i += 1 + len(m.group())
        elif d in 'uU':
            m = re.match(r'[0-9A-Fa-f]{1,8}', body[i + 2:i + 10])
            if m:
                try:
                    out.append(chr(int(m.group(), 16)))
                except (ValueError, OverflowError):
                    pass
                i += 2 + len(m.group())
            else:
                out.append('\\' + d)
                i += 2
        else:
            out.append('\\' + d)
            i += 2
    return ''.join(out)


def _brace_alts(text):
    """Brace expansion of an unquoted word: a{b,c}d, {a,b}, x{1..3}. Bounded; None = leave."""
    if '{' not in text or '}' not in text:
        return None
    results = [text]
    for _ in range(4):  # nesting / repeated groups, bounded
        nxt = []
        changed = False
        for r in results:
            m = re.search(r'\{([^{}]*)\}', r)
            if not m or (',' not in m.group(1) and '..' not in m.group(1)):
                nxt.append(r)
                continue
            changed = True
            inner = m.group(1)
            if ',' in inner:
                parts = inner.split(',')
            else:
                a, _, b = inner.partition('..')
                if a.lstrip('-').isdigit() and b.lstrip('-').isdigit() and abs(int(b) - int(a)) < 50:
                    lo, hi = sorted((int(a), int(b)))
                    parts = [str(x) for x in range(lo, hi + 1)]
                elif len(a) == 1 and len(b) == 1 and a.isalpha() and b.isalpha():
                    lo, hi = sorted((ord(a), ord(b)))
                    parts = [chr(x) for x in range(lo, hi + 1)]
                else:
                    nxt.append(r)
                    continue
            for p in parts:
                nxt.append(r[:m.start()] + p + r[m.end():])
            if len(nxt) > MAX_BRACE_ALTS:
                raise InspectionLimit('brace expansion above %d alternatives' % MAX_BRACE_ALTS)
        results = nxt
        if not changed:
            break
    return results if len(results) > 1 or results[0] != text else None


def lex(cmd, state):
    """Split a command string into segments of words. Linear; heredoc bodies are consumed at
    the newline that ends their opener line. Raises InspectionLimit over a limit."""
    state.budget.chars += len(cmd)
    if state.budget.chars > MAX_WORK_CHARS:
        raise InspectionLimit('the total text to inspect is above %d characters' % MAX_WORK_CHARS)
    n = len(cmd)
    i = 0
    segs = []
    cur = Seg()
    parts = []
    has_word = False
    wdyn = False
    wstale = False    # the word holds a value a loop or a `read` may have replaced (Word.stale)
    wsplit = False
    plain = True      # no quote / escape in the current word
    wquoted = False   # any quote / escape in the current word
    qstart = None     # text length at the first quote of the current word
    pending_here = []   # (seg, delim, quoted)
    redir = None        # 'skip' | 'in' | 'here' | ('heredoc', strip) -- the next word is a target
    nwords = [0]
    openers = [0]

    def vars_get(name):
        if name in state.vars:
            return state.vars[name]
        if name in _SAFE_ENV and name in os.environ:
            return os.environ[name]
        return None

    def add_sub(body):
        state.budget.subs += 1
        if state.budget.subs > MAX_SUBS:
            raise InspectionLimit('more than %d command substitutions' % MAX_SUBS)
        cur.subs.append(body)

    def mark_quote():
        nonlocal qstart
        if qstart is None:
            qstart = sum(len(p) for p in parts if p != _UNKNOWN)

    def end_word():
        nonlocal parts, has_word, wdyn, wstale, wsplit, plain, wquoted, redir, qstart
        if not has_word:
            return
        shape = ''.join(parts)
        text = shape.replace(_UNKNOWN, '') if wdyn or wstale else shape
        stale = wstale
        quoted_any = wquoted
        was_plain = plain
        dyn = wdyn
        split = wsplit
        qs = qstart
        parts, has_word, wdyn, wstale, wsplit, plain, wquoted, qstart = [], False, False, False, False, True, False, None
        if was_plain and text.startswith('~') and (len(text) == 1 or text[1] == '/'):
            home = os.environ.get('HOME')
            if home:
                text = home + text[1:]
        words = [text]
        if split and re.search(r'\s', text):
            words = text.split()
            if not words:
                return
        for w in words:
            alts = None
            if was_plain:
                alts = _brace_alts(w)
            is_assign = bool(_ASSIGN.match(w)) and len(words) == 1 and (qs is None or qs > w.index('='))
            word = Word(w, dyn, alts, quoted_any, is_assign, shape if w == text else None, stale)
            nwords[0] += 1
            if nwords[0] > MAX_WORDS_PER_COMMAND:
                raise InspectionLimit('more than %d words' % MAX_WORDS_PER_COMMAND)
            handle_word(word)

    def handle_word(word):
        nonlocal redir
        if redir is not None:
            r = redir
            redir = None
            if r == 'in':
                cur.stdin_files.append(word.text)
            elif r == 'here':
                cur.herestr.append(word.text)
            elif r == 'out':
                cur.out_files.append(word)
            elif isinstance(r, tuple) and r[0] == 'heredoc':
                openers[0] += 1
                if openers[0] > MAX_HEREDOC_OPENERS:
                    raise InspectionLimit('more than %d heredoc openers' % MAX_HEREDOC_OPENERS)
                pending_here.append((cur, word.text, word.quoted))
            return
        if not cur.words and word.assign:
            name, _, val = word.text.partition('=')
            cur.assigns.append((name, val))
            if word.dyn or word.stale:
                cur.unread.append(name)
            return
        cur.words.append(word)

    def end_seg(pipe_next=False):
        nonlocal cur
        end_word()
        if (cur.words or cur.assigns or cur.heredocs or cur.herestr or cur.stdin_files or cur.subs
                or cur.out_files):
            _apply_assigns(cur, state)
            segs.append(cur)
            prev = cur
        else:
            prev = None
        cur = Seg()
        if pipe_next and prev is not None:
            cur.prev = prev

    while i < n:
        ch = cur_ch = cmd[i]
        # ---- line break: ends the segment and carries pending heredoc bodies ----
        if ch == '\n':
            end_seg()
            i += 1
            if pending_here:
                for (hseg, delim, quoted) in pending_here:
                    lines = []
                    closed = False
                    while i <= n:
                        j = cmd.find('\n', i)
                        line = cmd[i:] if j == -1 else cmd[i:j]
                        i = n + 1 if j == -1 else j + 1
                        if line.strip() == delim:
                            closed = True
                            break
                        lines.append(line)
                        if j == -1:
                            break
                    hseg.heredocs.append(('\n'.join(lines), quoted))
                    if not closed:
                        i = n
                pending_here = []
            continue
        if ch in ' \t\r':
            end_word()
            i += 1
            continue
        if ch == '\\':
            if i + 1 < n and cmd[i + 1] == '\n':   # line continuation
                i += 2
                continue
            if i + 1 < n:
                mark_quote()
                parts.append(cmd[i + 1])
                has_word = True
                plain = False
                wquoted = True
                i += 2
                continue
            parts.append('\\')
            has_word = True
            i += 1
            continue
        if ch == '#' and not has_word:
            j = cmd.find('\n', i)
            i = n if j == -1 else j
            continue
        if ch == "'":
            mark_quote()
            j = cmd.find("'", i + 1)
            if j == -1:
                parts.append(cmd[i + 1:])
                i = n
            else:
                parts.append(cmd[i + 1:j])
                i = j + 1
            has_word = True
            plain = False
            wquoted = True
            continue
        if ch == '$' and i + 1 < n and cmd[i + 1] == "'":
            mark_quote()
            j = i + 2
            while j < n and cmd[j] != "'":
                j += 2 if cmd[j] == '\\' else 1
            parts.append(_ansi_c(cmd[i + 2:j]))
            i = min(j + 1, n)
            has_word = True
            plain = False
            wquoted = True
            continue
        if ch == '"' or (ch == '$' and i + 1 < n and cmd[i + 1] == '"'):
            mark_quote()
            i += 2 if ch == '$' else 1
            has_word = True
            plain = False
            wquoted = True
            while i < n and cmd[i] != '"':
                c = cmd[i]
                if c == '\\' and i + 1 < n:
                    d = cmd[i + 1]
                    parts.append(d if d in '$`"\\' else c + d)
                    i += 2
                    continue
                if c == '$' and cmd.startswith('$(', i) and not cmd.startswith('$((', i):
                    k = _match_paren(cmd, i + 2)
                    if k == -1:
                        add_sub(cmd[i + 2:])
                        i = n
                        wdyn = True
                        continue
                    add_sub(cmd[i + 2:k])
                    parts.append('$(...)')
                    wdyn = True
                    i = k + 1
                    continue
                if c == '`':
                    k = _find_backtick(cmd, i + 1)
                    if k == -1:
                        add_sub(cmd[i + 1:])
                        i = n
                    else:
                        add_sub(cmd[i + 1:k])
                        i = k + 1
                    parts.append('`...`')
                    wdyn = True
                    continue
                if c == '$':
                    i = _expand_var(cmd, i, parts, vars_get, False, state.stale)
                    if parts and parts[-1] is None:
                        parts[-1] = _UNKNOWN
                        wdyn = True
                    elif parts and parts[-1] == _UNKNOWN:
                        wstale = True
                    continue
                parts.append(c)
                i += 1
            i += 1
            continue
        if ch == '$' and cmd.startswith('$((', i):
            k = cmd.find('))', i + 3)
            parts.append('$((...))')
            wdyn = True
            has_word = True
            i = n if k == -1 else k + 2
            continue
        if ch == '$' and cmd.startswith('$(', i):
            k = _match_paren(cmd, i + 2)
            if k == -1:
                add_sub(cmd[i + 2:])
                i = n
            else:
                add_sub(cmd[i + 2:k])
                i = k + 1
            parts.append('$(...)')
            wdyn = True
            has_word = True
            continue
        if ch == '`':
            k = _find_backtick(cmd, i + 1)
            if k == -1:
                add_sub(cmd[i + 1:])
                i = n
            else:
                add_sub(cmd[i + 1:k])
                i = k + 1
            parts.append('`...`')
            wdyn = True
            has_word = True
            continue
        if ch == '$':
            before = len(parts)
            i = _expand_var(cmd, i, parts, vars_get, True, state.stale)
            has_word = True
            if len(parts) > before and parts[-1] is None:
                parts[-1] = _UNKNOWN
                wdyn = True
            elif len(parts) > before:
                wstale = wstale or parts[-1] == _UNKNOWN
                wsplit = True
            continue
        if ch in '<>' and cmd.startswith('<(', i) or ch == '>' and cmd.startswith('>(', i):
            k = _match_paren(cmd, i + 2)
            if k == -1:
                add_sub(cmd[i + 2:])
                i = n
            else:
                add_sub(cmd[i + 2:k])
                i = k + 1
            parts.append('<(...)')
            wdyn = True
            has_word = True
            continue
        if ch in '<>':
            # an fd prefix (2>file) is not an argument
            if has_word and not wquoted and ''.join(parts).isdigit():
                parts, has_word, wdyn, wstale, wsplit, plain, wquoted, qstart = [], False, False, False, False, True, False, None
            else:
                end_word()
            if cmd.startswith('<<<', i):
                redir = 'here'
                i += 3
            elif cmd.startswith('<<', i):
                i += 2
                if i < n and cmd[i] == '-':
                    i += 1
                redir = ('heredoc', False)
                # an opener line that is absurdly long is not inspected
                ls = cmd.rfind('\n', 0, i) + 1
                le = cmd.find('\n', i)
                if (n if le == -1 else le) - ls > MAX_OPENER_LINE_CHARS:
                    raise InspectionLimit('a heredoc opener line is longer than %d characters'
                                          % MAX_OPENER_LINE_CHARS)
            elif ch == '<':
                i += 1
                if i < n and cmd[i] == '&':
                    i += 1
                    redir = 'skip'
                else:
                    redir = 'in'
            else:
                i += 1
                if i < n and cmd[i] == '>':
                    i += 1
                if i < n and cmd[i] in '&|':
                    i += 1
                    # >&2 / >&- : the target is part of the operator
                    j = i
                    while j < n and (cmd[j].isdigit() or cmd[j] == '-'):
                        j += 1
                    if j > i:
                        i = j
                        redir = None
                        continue
                redir = 'out'
            continue
        if ch == '&':
            if cmd.startswith('&>', i):
                end_word()
                i += 2
                if i < n and cmd[i] == '>':
                    i += 1
                redir = 'out'
                continue
            end_seg()
            i += 2 if cmd.startswith('&&', i) else 1
            continue
        if ch == '|':
            pipe = not cmd.startswith('||', i)
            end_seg(pipe_next=pipe)
            i += 2 if (cmd.startswith('||', i) or cmd.startswith('|&', i)) else 1
            continue
        if ch == ';':
            end_seg()
            i += 2 if cmd.startswith(';;', i) or cmd.startswith(';&', i) else 1
            continue
        if ch in '()':
            end_seg()
            i += 1
            continue
        parts.append(ch)
        has_word = True
        i += 1
    end_seg()
    if len(pending_here) > 0:
        # opener on the very last line with no newline: an empty body
        for (hseg, _d, quoted) in pending_here:
            hseg.heredocs.append(('', quoted))
    return segs


def _expand_var(cmd, i, parts, vars_get, unquoted, stale):
    """Expand the $... at cmd[i]. Appends the value to parts, or None when unknown.
    A value whose name is in `stale` is followed by _UNKNOWN. Returns the new index."""
    n = len(cmd)
    j = i + 1
    if j >= n:
        parts.append('$')
        return j
    if cmd[j] == '{':
        k = cmd.find('}', j + 1)
        if k == -1:
            parts.append(None)
            return n
        name = cmd[j + 1:k]
        val = vars_get(name) if _NAME.fullmatch(name) else None
        parts.append(val if val is not None else None)
        if val is not None and name in stale:
            parts.append(_UNKNOWN)
        return k + 1
    # zsh flags in front of the name (`$=x`, `$^x`, `$~x`): what they build from the value is not followed
    k = j
    while k < n and k - j < 4 and cmd[k] in '=^~':
        k += 1
    if k > j and _NAME.match(cmd, k):
        parts.append('$')       # read on as literal text, and mark the word as one that may run something else
        parts.append(_UNKNOWN)
        return j
    m = _NAME.match(cmd, j)
    if m:
        val = vars_get(m.group())
        parts.append(val if val is not None else None)
        if val is not None and m.group() in stale:
            parts.append(_UNKNOWN)
        return m.end()
    if cmd[j] in '0123456789@*#?$!-':
        parts.append(None)
        return j + 1
    parts.append('$')
    return j


def _apply_assigns(seg, state):
    """A segment of only NAME=value assignments sets shell variables for the later segments;
    `export`/`declare`/`readonly`/`local` NAME=value do too. A prefix assignment before a
    command (X=1 cmd) is only that command's environment."""
    head = _strip_head(seg.words)
    # a loop or a `read` may replace an earlier literal value with one the gate does not follow. The literal is KEPT (it
    # may still be what runs, and the name rules read it); the word built from it only counts as run-time as well.
    if head and head[0].text in ('for', 'select', 'read'):
        names = head[1:2] if head[0].text != 'read' else head[1:]
        state.stale.update(w.text for w in names if _NAME.fullmatch(w.text))
    if seg.assigns and not seg.words:
        # a value built at run time: what is read of it is kept, and the variable counts as run-time from here on
        state.stale.update(seg.unread)
        for name, val in seg.assigns:
            if len(state.vars) < 256:
                state.vars[name] = val
    elif seg.words and seg.words[0].text in ('export', 'declare', 'readonly', 'local', 'typeset'):
        for w in seg.words[1:]:
            if _ASSIGN.match(w.text) and len(state.vars) < 256:
                name, _, val = w.text.partition('=')
                state.vars[name] = val
                if w.dyn or w.stale:
                    state.stale.add(name)


# --------------------------------------------------------------------------------------
# rules
# --------------------------------------------------------------------------------------

class State(object):
    def __init__(self, cwd):
        self.budget = Budget()
        self.vars = {}
        self.stale = set()          # variables a loop or a `read` may have replaced (see _apply_assigns)
        self.cwd = cwd or os.getcwd()
        self.seen_files = set()
        self.isolated_cli = False
        self.dir_changed = False    # a directory change the gate cannot follow (relative / dynamic cd, pushd, env -C ...)
        self.cd_targets = []        # real paths of the ABSOLUTE `cd /x` targets in the inspected text
        self.link_made = False      # an `ln` in the inspected text: a link may not exist yet when we look
        self.link_global = False    # an `ln` whose link name the gate cannot tell: any path may be that link
        self.link_dests = []        # the link names (or link dirs) of the `ln` commands in the text
        self.link_srcs = {}         # absolute link name -> script stem of what an `ln` in the text points it at (CLI / runner only)
        self.funcs = set()          # names of shell functions defined in the inspected texts
        self.store_dirs = None      # cache of _store_dirs
        self.live_inodes = None     # cache of _live_inodes
        self.inherited_stdin = []   # the standard input of the shell that runs the text now checked (`bash -c 'X' <<< Y`: Y)


_SHELLS = ('sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish')
_PY = re.compile(r'^python[0-9.]*$')
_URL_TAB_NL = re.compile(r'[\t\n\r]')      # a URL parser drops these anywhere in the text
# a node binary with a version in its name (`node18`, `node22.3`, `nodejs18`) and the ts-node entry points (`ts-node-script`, `ts-node-cwd`,
# `ts-node-transpile-only`): the same interpreters as their plain names. Other spellings (`n exec 18 node`, `volta run node`) are no name here.
_NODE_VERSIONED = re.compile(r'^(?:node|nodejs)[0-9][0-9.]*$|^ts-node-(?:script|cwd|transpile-only|esm)$')
_NODEISH = ('node', 'nodejs', 'tsx', 'ts-node', 'ts-node-esm', 'bun', 'deno', 'esno', 'swc-node',
            'babel-node', 'jiti', 'vite-node')
_SCRIPT_LANGS = ('perl', 'ruby', 'php', 'lua', 'osascript')
_SQL_CLIENTS = ('sqlite3', 'sqlite', 'litecli', 'sqlite-utils', 'duckdb', 'psql', 'pgcli', 'usql',
                'mysql', 'sqlcmd', 'clickhouse-client')
_DECODERS = ('base64', 'xxd', 'openssl', 'uudecode', 'gunzip', 'zcat', 'gzcat', 'bunzip2', 'unxz')
_LOGIN_OK = ('docker', 'podman', 'buildah', 'skopeo', 'helm', 'crane', 'oras', 'nerdctl')

# name -> (flags that take a SEPARATE value word, positional words before the command)
_WRAPPERS = {
    'command': ((), 0), 'exec': (('-a',), 0), 'builtin': ((), 0), 'nohup': ((), 0),
    'time': (('-f', '-o', '--format', '--output'), 0), 'nice': (('-n', '--adjustment'), 0),
    'ionice': (('-c', '-n', '-p', '-P', '-u', '--class', '--classdata'), 0),
    'stdbuf': (('-i', '-o', '-e'), 0), 'setsid': ((), 0), 'caffeinate': (('-t', '-w'), 0),
    'unbuffer': ((), 0), 'timeout': (('-k', '-s', '--kill-after', '--signal'), 1),
    'xargs': (('-I', '-i', '-n', '-P', '-L', '-s', '-d', '-E', '-a', '--max-args', '--max-procs',
               '--delimiter', '--replace', '--arg-file', '--eof', '--max-lines'), 0),
    'parallel': (('-j', '-n', '-N', '-a', '--jobs', '--max-args'), 0),
    'flock': (('-w', '-E', '--timeout', '--conflict-exit-code'), 1),
    'sudo': (('-u', '-g', '-h', '-p', '-C', '-r', '-t', '-U', '-D', '-R', '-T'), 0),
    'doas': (('-u', '-C'), 0), 'arch': (('-arch',), 0), 'chroot': ((), 1),
    'script': ((), 0), 'watch': (('-n', '-d', '-w', '--interval'), 0),
}
_CODE_WRAPPER_FLAGS = ('-c', '--command')   # su -c / script -c / runuser -c  (a command STRING)


# programs whose command line is checked as a command of its own when a package manager is told to run them
_COMMAND_RUNNERS = frozenset(_NODEISH + _SCRIPT_LANGS + _SHELLS + tuple(_WRAPPERS) + (
    'npm', 'pnpm', 'yarn', 'yarnpkg', 'npx', 'pnpx', 'bunx', 'corepack', 'env', 'eval', 'xargs', 'parallel',
    'tmux', 'screen', 'ssh', 'mosh'))


def _base(w):
    return os.path.basename(w.text).lower()


def _strip_head(words):
    i = 0
    while i < len(words) and words[i].text in _KEYWORDS and not words[i].quoted:
        i += 1
    return words[i:]


def _word_from(word, n):
    """The word without its first n characters (the flag glued in front of a value), keeping what is unknown in it."""
    return Word(word.text[n:], word.dyn, None, word.quoted, False, word.shape[n:], word.stale)


def resolve_call(words):
    """(name, args, via) after stepping over keywords, wrappers, env assignments.
    `via` is the set of wrapper names crossed. name None = nothing to run."""
    words = _strip_head(words)
    via = set()
    for _ in range(12):
        if not words:
            return None, None, [], via
        name = _base(words[0])
        if name == 'env':
            i = 1
            while i < len(words):
                t = words[i].text
                if t in ('-u', '--unset', '-C', '--chdir', '-P'):
                    i += 2
                elif t in ('-S', '--split-string'):
                    return 'env-S', words[0], words[i + 1:i + 2], via
                elif t.startswith('--split-string='):
                    return 'env-S', words[0], [_word_from(words[i], len('--split-string='))], via
                elif t.startswith('-S') and len(t) > 2:
                    return 'env-S', words[0], [_word_from(words[i], 2)], via
                elif t.startswith('-') or _ASSIGN.match(t):
                    i += 1
                else:
                    break
            via.add('env')
            words = words[i:]
            continue
        if name in _WRAPPERS:
            flags, npos = _WRAPPERS[name]
            via.add(name)
            i = 1
            while i < len(words) and words[i].text.startswith('-') and words[i].text != '--':
                t = words[i].text
                if name in ('su', 'script') and t in _CODE_WRAPPER_FLAGS:
                    return name + '-c', words[0], words[i + 1:i + 2], via
                i += 2 if t in flags else 1
            if i < len(words) and words[i].text == '--':
                i += 1
            i += npos
            if name in ('time',) and i < len(words) and re.fullmatch(r'[0-9.]+[smhd]?', words[i].text):
                i += 1
            words = words[i:]
            continue
        if name in ('su', 'runuser'):
            for k in range(1, len(words) - 1):
                if words[k].text in _CODE_WRAPPER_FLAGS:
                    return 'su-c', words[0], [words[k + 1]], via
            return None, None, [], via
        return name, words[0], words[1:], via
    raise InspectionLimit('a chain of more than 12 wrappers')


def _dequote_flag_args(args):
    return [a for a in args]


def _is_cli_name(base_no_ext):
    """The CLI kind a script stem names (KIND_LOGIN / KIND_TOKENS / KIND_DENY), or None."""
    if base_no_ext in DENY_CLI_NAMES:
        return KIND_DENY
    if base_no_ext in CLI_NAMES or any(base_no_ext.startswith(p) for p in CLI_PREFIXES):
        return KIND_LOGIN
    if base_no_ext == TOKEN_CLI_NAME:
        return KIND_TOKENS
    return None


_EXTS = ('.ts', '.js', '.mjs', '.cjs', '.mts', '.cts', '.tsx', '.jsx', '.sh', '.bash', '.py')


def _script_stem(text):
    b = os.path.basename(text)
    low = b.lower()
    for e in _EXTS:
        if low.endswith(e):
            return low[:-len(e)]
    return low


def _cwds(state):
    """The directories a relative script word may be read from: the working directory and the absolute `cd` targets."""
    return [state.cwd] + list(state.cd_targets)


def _link_stem(alt, state):
    """The script stem of what a script-position word points to when the word is a link, else None. ONE helper for every
    rule that reads a script name (the CLIs AND the config runner). The link EXISTS when the command is looked at (made in an
    earlier command: `ln -s scripts/agent-tokens.ts /tmp/x.ts` or `ln -s scripts/with-config.ts /tmp/w.ts`, then
    `tsx /tmp/x.ts issue`, `tsx /tmp/w.ts agent-tokens issue`: the same file as the real path), or an `ln` in the SAME text
    makes it (state.link_srcs: it does not exist yet, but it will have by the time the command runs). A bare name counts too
    (`tsx w.ts agent-tokens issue` with the link in the working directory: an interpreter reads it relative to there), from the
    working directory and from every absolute `cd` target of the text."""
    if alt and not any(c in alt for c in '*?['):
        for c in _cwds(state):
            try:
                full = alt if os.path.isabs(alt) else os.path.join(c, alt)
                if os.path.islink(full):
                    return _script_stem(os.path.realpath(full))
                pending = state.link_srcs.get(_canon_path(full))
                if pending is not None:
                    return pending
            except (OSError, ValueError):
                pass
    elif alt:
        # a glob word (`tsx /tmp/x.t* issue`): a name this text made (cp / mv / ln) that the pattern matches names the script too
        for c in _cwds(state):
            pat = _canon_path(alt if os.path.isabs(alt) else os.path.join(c, alt))
            for key, stem in state.link_srcs.items():
                if fnmatch.fnmatchcase(key, pat):
                    return stem
    return None


def _word_hits_cli(word, state):
    """The CLI kinds a script-position word names, also through shell globs and brace alternatives: a tuple, empty
    (falsy) when it names none. One word can name both kinds (`{dashboard-user,agent-tokens}`): every kind's rule applies."""
    kinds = []
    for alt in word.alts:
        k = _is_cli_name(_script_stem(alt))
        if k and k not in kinds:
            kinds.append(k)
        # a link or a copy-by-link that EXISTS when the command is looked at: the stem of what it points to counts too
        linked = _link_stem(alt, state)
        if linked is not None:
            k = _is_cli_name(linked)
            if k and k not in kinds:
                kinds.append(k)
        if any(c in alt for c in '*?['):
            try:
                hits = glob.glob(alt if os.path.isabs(alt) else os.path.join(state.cwd, alt))
            except Exception:
                hits = []
            for h in hits[:MAX_GLOB_HITS]:
                k = _is_cli_name(_script_stem(h))
                if k and k not in kinds:
                    kinds.append(k)
    if kinds and len(word.alts) > 1:
        # `pnpm run {agent-tokens,issue} check`: the shell expands the word into several arguments, so the verb is not the word the
        # gate reads after it (`check`) but a later alternative (`issue`). The gate cannot tell: denied.
        raise Deny('a CLI neve egy tobb alternativas (kapcsos zarojeles) szoban: a shell tobb argumentumga bontja, a kapu nem tudja '
                   'eldonteni, melyik az alparancs, ezert nem engedi at.')
    return tuple(kinds)


def _word_is_runner_script(word, state):
    """True when a script-position word is scripts/with-config.ts (any extension, any path), or an existing link to it:
    the CLI name follows it."""
    return any(_script_stem(alt) == CLI_RUNNER_STEM or _link_stem(alt, state) == CLI_RUNNER_STEM for alt in word.alts)


def _after_cli(args):
    """The arguments after the CLI name (the `--` separator dropped); the kind's rule reads the first one."""
    rest = [a.text for a in args if a.text != '--']
    return rest


def _cli_decision(rest, state, kinds=(KIND_LOGIN,)):
    """Apply the rule of every kind the CLI word names. Login CLI: `list` alone is the one read-only form. Token CLI:
    the first argument must be one of TOKEN_CLI_READ_VERBS (a flag first, an unknown verb or no verb is denied). A
    throw-away store (MARVEEN_STORE_DIR away from the live one, no PostgreSQL URL anywhere) exempts the login CLI
    entirely, but the token CLI only for the verbs that write under the store dir (TOKEN_CLI_STORE_ONLY_VERBS), never
    for `issue`, which writes into the agents' own directories."""
    sub = rest[0] if rest else '(nincs alparancs)'
    for kind in kinds:
        if kind == KIND_DENY:
            # no verb passes, no flag passes, a throw-away store exempts nothing (the SSH key goes into the caller's home)
            raise Deny('dashboard-url / remote-access-enroll (remote-enroll) hivas (alparancs: %s). A parancs beiratkozasi kodot kerne az '
                       'operator tokennel, illetve SSH-kulcsot ir a hivo authorized_keys-ebe es eszkoz-admin tokent mintel, ezert '
                       'agensnek nem engedett, egyetlen alakja sem (store-tol fuggetlenul). A tulajdonos futtatja a gepen.' % sub[:40])
        if kind == KIND_TOKENS:
            if rest and rest[0] in TOKEN_CLI_READ_VERBS:
                continue
            if state.isolated_cli and rest and rest[0] in TOKEN_CLI_STORE_ONLY_VERBS:
                continue      # MARVEEN_STORE_DIR points at a throw-away store, no PostgreSQL configuration seen
            raise Deny('agent-tokens hivas (alparancs: %s). A parancs a futo telepites bearer-tokenjeit hozza letre, '
                       'forgatja es vonja vissza kozvetlenul az adatbazisban, HTTP es hitelesites nelkul, ezert '
                       'agensnek nem engedett. Csak a `check` es `archive-shared-age` engedett (a `list` nem: minden tenant token-azonositojat es nevet kiirja), minden mas '
                       'alparancs (es az alparancs hianya) tiltott; az issue / issue-operator / rotate-shared / '
                       'revoke a tulajdonos dolga a gepen. Az `issue` eldobhato store-on is tiltott: az agensek '
                       'sajat konyvtarukba (nem a store-ba) irjak a token-fajlt.' % sub[:40])
        if len(rest) == 1 and rest[0] == 'list':
            continue
        if state.isolated_cli:      # MARVEEN_STORE_DIR points at a throw-away store: not the live logins
            continue
        raise Deny('dashboard-user / security-reset hivas (alparancs: %s). Ez a gep break-glass belepoje: '
                   'kozvetlenul az adatbazisba ir, HTTP es hitelesites nelkul, ezert agensnek nem engedett. '
                   'Egyedul a csak olvaso `list` engedett.' % sub[:40])


# ---- SQL / code ---------------------------------------------------------------------

_T = '(?:' + '|'.join(sorted(AUTH_TABLES, key=len, reverse=True)) + ')'
# Block comments are cut out first by _strip_block_comments (one linear pass), so the separator
# between a verb and the table name is whitespace or a `--` line comment: no lazy `.*?` scan.
_SQL_SEP = r'(?:\s|--[^\n]*\n)+'
# SQLite also takes a 'single-quoted' string as an identifier, and allows comments around the dot.
_TBL = (r'(?:(?:"(?:[^"]|"")*"|\'(?:[^\']|\'\')*\'|`(?:[^`]|``)*`|\[[^\]]*\]|[\w$\u0080-\U0010ffff]+)(?:\s|--[^\n]*\n)*\.(?:\s|--[^\n]*\n)*)?'
        r'["\'`\[]?' + _T + r'["\'`\]]?(?![\w$])')
SQL_WRITE = re.compile(
    r'(?<![\w$])(?:insert' + _SQL_SEP + r'(?:or' + _SQL_SEP + r'\w+' + _SQL_SEP + r')?into'
    r'|replace' + _SQL_SEP + r'into'
    r'|update(?:' + _SQL_SEP + r'or' + _SQL_SEP + r'\w+)?'
    r'|delete' + _SQL_SEP + r'from'
    r'|drop' + _SQL_SEP + r'(?:table|view|trigger|index)(?:' + _SQL_SEP + r'if' + _SQL_SEP + r'exists)?'
    r'|alter' + _SQL_SEP + r'table'
    r'|truncate(?:' + _SQL_SEP + r'table)?'
    r'|rename' + _SQL_SEP + r'to'
    r')' + _SQL_SEP + _TBL,
    re.I | re.S)
# PRAGMA writable_schema turns the schema table into ordinary rows: refused on the live DB in any form.
# The schema can also be made writable from code (DBCONFIG_WRITABLE_SCHEMA through setconfig, opcode 1011),
# any mention of these on the live DB is refused (sqlite_dbpage is a protected table: reads pass, writes do not).
SQL_SCHEMA_TAMPER = re.compile(r'writable_schema|\bset_?config\b|db_config\b|dbconfig_|sqlite_dbpage["\'`\]]?\s*\(|using(?:\s|--[^\n]*\n)+["\'`\[]?sqlite_dbpage', re.I)
SQL_DOT_WRITE = re.compile(r'(?m)^\s*\.(?:im(?:p(?:o(?:r(?:t)?)?)?)?|res(?:t(?:o(?:r(?:e)?)?)?)?)\b.*$', re.I)
SQL_DOT_SHELL = re.compile(r'(?m)^\s*\.(?:sh(?:e(?:l(?:l)?)?)?|sy(?:s(?:t(?:e(?:m)?)?)?)?)\b', re.I)
SQL_ATTACH = re.compile(r"attach(?:\s+database)?\s+(?:'([^']*)'|\"([^\"]*)\"|(\S+))", re.I)
SQL_DOT_OPEN = re.compile(r'(?m)^\s*\.op(?:e(?:n)?)?\s+(?:--\w+\s+)*(\S+)', re.I)
SQL_DOT_READ = re.compile(r'(?m)^\s*\.rea(?:d)?\s+(\S+)', re.I)

APP_MUTATORS = re.compile(
    r'\b(?:createDashboardUser|updateDashboardUserPassword|updateDashboardUser|deleteDashboardUser'
    r'|securityReset|insertDeviceKey|deleteDeviceKeyByHash|deleteDeviceKeyById|deleteAllDeviceKeys'
    r'|setDeviceKeyTenant|enrollDashboardApiToken|insertApiToken|revokeApiTokensForAgent'
    r'|revokeApiToken|rotateApiToken|revokeAllForUser|revokeAllSessions|issueEnrollCode'
    r'|consumeEnrollCode|runDashboardUserCli'
    # the per-agent token admin: its module exports and the db writers it calls (the same functions the CLI verbs run)
    r'|issueAgentToken|issueOperatorToken|rotateSharedToken|replaceActiveApiToken|rotateSharedDashboardToken'
    r'|runAgentTokensCli'
    # the remote-access enrollment: the writers of the SSH authorized_keys file and the device admin token (the functions the
    # `remote-enroll` script runs, and the two that take an enrolled key or the bridge access out again)
    r'|mintDeviceToken|enrollAuthorizedKey|removeEnrolledKey|removeBridgeSshAccess)\b|password-hash(?:\.js)?[\'"]')
# the CLI module itself: its exported entry runs every write verb, so naming its path in interpreter code is the same call.
# Any case, repeated separators and `./` segments count (a file system may fold case, and `//` or `/./` name the same file).
CLI_MODULE_PATH = re.compile(r'dashboard-user(?:[/\\]+(?:\.[/\\]+)*)cli(?:\.[jt]s)?(?![\w-])', re.I)
# The token CLI: its entry script (scripts/agent-tokens), its body (src/agent-tokens/cli) and the module of the token
# functions (src/agent-tokens). Named after a separator or a quote, so `agent-tokens.test.ts` and `x-agent-tokens` are not hits.
TOKEN_MODULE_PATH = re.compile(
    r"(?<=[/\\'\"`])agent-tokens(?:(?:[/\\]+(?:\.[/\\]+)*)cli)?(?:\.[cm]?[jt]s)?(?![\w.-])", re.I)
# The two modules of the remote-access enrollment that hold the writers (src/remote-enroll-fs, src/remote-enroll-device-key), named in
# interpreter code the way an import names them. `remote-enroll-core` (the pure key and bundle helpers) writes nothing: no hit.
REMOTE_ENROLL_MODULE_PATH = re.compile(
    r"(?<=[/\\'\"`])remote-enroll-(?:fs|device-key)(?:\.[cm]?[jt]s)?(?![\w.-])", re.I)
# A node / tsx option cluster that holds the eval or print flag: `-pe`, `-ep`, `-pe=code`, `-e"code"` (glued: the shell hands node the one word
# `-ecode`). A single dash, then letters up to an `e` or a `p`; a long option (`--eval`) is judged by its own rule.
NODE_SHORT_CLUSTER = re.compile(r'-(?!-)[A-Za-z]*[ep]')
# The entry scripts of the two CLIs with no allowed verb, named by a PATH in interpreter code (`import('../scripts/dashboard-url.ts')`,
# `new URL('./remote-access-enroll.ts', import.meta.url)`, an absolute path): the separator before the name is what makes it a path, so
# `'dashboard-url'` as a plain string and `docs/remote-access-enroll.md` are no hit. The alias `remote-enroll` is no file and is not listed.
DENY_SCRIPT_PATH = re.compile(r"(?<=[/\\])(?:dashboard-url|remote-access-enroll)(?:\.[cm]?[jt]s)?(?![\w.-])", re.I)
EXEC_API = re.compile(
    r'subprocess|os\.(?:system|popen|exec\w*|spawn\w*)|child_process|execSync|spawnSync|execFileSync'
    r'|\bPopen\b|\bexecFile|Deno\.(?:run|Command)|Bun\.(?:spawn|\$)|\bsystem\s*\(|\bexec\s*\('
    r'|shell_exec|passthru|%x[\{\(\[]|IO\.popen')
# The CLI named the way it is RUN (a runner word in front, a path under scripts/, or the name as a
# whole quoted argv element), not as prose: a status message that mentions it is not an invocation.
CLI_MARKER = re.compile(
    r'(?:npm|pnpm|yarn|npx|tsx|ts-node|node|bun|bunx|deno)\b[^\n]{0,80}?dashboard[-_]user(?![\w-])'
    r'|scripts/dashboard-user(?![\w-])|[\'"]dashboard-user(?:\.[jt]s)?[\'"]'
    r'|(?:npm|pnpm|yarn|npx|tsx|ts-node|node|bun|bunx|deno)\b[^\n]{0,80}?agent[-_]tokens(?![\w-])'
    r'|scripts/agent-tokens(?![\w-])|[\'"]agent-tokens(?:\.[jt]s)?[\'"]'
    r'|security[-_:]reset|sessions:clear|--password-stdin'
    # the credential minters with no allowed verb (DENY_CLI_NAMES): run through a runner word, a path under scripts/, or the whole
    # quoted argv element (`remote-enroll-core` and `remote-access-enroll.test` are other names: no hit)
    r'|(?:npm|pnpm|yarn|npx|tsx|ts-node|node|bun|bunx|deno)\b[^\n]{0,80}?(?:dashboard[-_]url|remote[-_]access[-_]enroll|remote[-_]enroll)(?![\w-])'
    r'|scripts/(?:dashboard-url|remote-access-enroll)(?![\w-])|[\'"](?:dashboard-url|remote-access-enroll|remote-enroll)(?:\.[jt]s)?[\'"]')


def _strip_block_comments(text):
    """`/* ... */` replaced by one space, in ONE linear pass (an unclosed `/*` is left alone: once
    a `*/` is missing, none after it can close either, so the search is not repeated)."""
    if '/*' not in text:
        return text
    out = []
    i = 0
    while True:
        j = text.find('/*', i)
        if j == -1:
            out.append(text[i:])
            break
        k = text.find('*/', j + 2)
        if k == -1:
            out.append(text[i:])
            break
        out.append(text[i:j])
        out.append(' ')
        i = k + 2
    return ''.join(out)


# `CREATE TRIGGER name ... ON <table>`: the header is searched in a bounded window after the verb, on
# its own (a `;` can sit in a quoted trigger name, so the window does not stop there).
TRIGGER_HEAD = re.compile(r'(?<![\w$])create' + _SQL_SEP + r'(?:(?:temp|temporary)' + _SQL_SEP + r')?trigger(?![\w$])', re.I)
TRIGGER_ON = re.compile(r'(?<![\w$])on' + _SQL_SEP + _TBL, re.I)
TRIGGER_ANY_ON = re.compile(r'(?<![\w$])on(?![\w$])', re.I)


def _trigger_write(text):
    n = 0
    for m in TRIGGER_HEAD.finditer(text):
        n += 1
        if n > MAX_TRIGGER_HEADS:
            raise InspectionLimit('more than %d CREATE TRIGGER in one text' % MAX_TRIGGER_HEADS)
        window = text[m.end():m.end() + TRIGGER_WINDOW]
        mo = TRIGGER_ON.search(window)
        if mo:
            return 'create trigger ... ' + re.sub(r'\s+', ' ', mo.group())[:40]
        # No ON within the window although the text goes on: a header too long to read is not let through.
        if len(text) - m.end() > TRIGGER_WINDOW and not TRIGGER_ANY_ON.search(window):
            return 'create trigger (a fejlec nem er veget a vizsgalt tartomanyon belul)'
    return None


def _sql_write_summary(text):
    """What in `text` writes an auth table (a short description), or None. The text is looked at as it
    stands AND with its `/* */` comments cut out: a `/*` inside a string literal can make the cutting
    swallow a real write, and a comment between the verb and the table name hides it from the raw view."""
    stripped = _strip_block_comments(text)
    views = (text,) if stripped is text else (text, stripped)
    for t in views:
        m = SQL_WRITE.search(t)
        if m:
            return re.sub(r'\s+', ' ', m.group())[:60]
        if SQL_SCHEMA_TAMPER.search(t):
            return 'writable schema (writable_schema / setconfig)'
        r = _trigger_write(t)
        if r:
            return r
    return None


def inspect_sql(text, live):
    if SQL_DOT_SHELL.search(text):
        raise Deny('sqlite3 .shell / .system: tetszoleges parancs a kapu mogott, nem engedett.')
    hit = _sql_write_summary(text) if live else None
    if live and (hit or SQL_DOT_WRITE.search(text)):
        raise Deny('iras a hitelesito tablakra (%s) az elo store DB-n. A bejelentkezes, session, token '
                   'es jovahagyas allapotat csak a dashboard allitja.' % (hit or '.import / .restore'))


# The gate-audit DENY SPOOL (store/.gate-audit-spool/, written by scripts/hooks/gate_audit_lib.py) is evidence waiting for
# delivery, and the agent whose deny it is can reach the file. Interpreter code that NAMES the directory and carries a write
# word is refused; a read (open(...).read(), readFileSync, a listing) is not. One entry, the same text-match level as the
# rest of this gate: a SPEED BUMP, NOT A WALL (every agent shell runs as the same OS user, and a path built at run time
# passes a text match), so the spool stays delayed delivery, never tamper-proof evidence. The whole-command text rule
# (`sh -c`, redirects, rm/mv/tee...) is destructive-gate.py's. Cost, accepted: such code that merely names the directory
# next to a write word is refused too.
# Case-INSENSITIVE: the macOS file system is, so `.GATE-AUDIT-SPOOL` names the same directory.
SPOOL_DIR_RE = re.compile(r'\.(?:gate-audit|ledger)-spool', re.I)   # the ledger spool (X2/B b2) too
PATHLIB_NAME_RE = re.compile(r'\bpathlib\b|\bPath\b')                # the code names pathlib (X2/B b3)
PATHLIB_REPLACE_RE = re.compile(r'\.replace\s{0,8}\(')                # Path.replace(target) and str.replace(a, b): both looked at
SPOOL_CODE_WRITE_RE = re.compile(
    # every repeat below is BOUNDED: the hook has a 10 s harness timeout and the text is caller-sized (no quadratic backtracking)
    r"""['"][rbtU]{0,3}[wax+][bt+]{0,3}['"]"""                      # a python / ruby open mode: 'w' 'a' 'x' 'wb' 'r+' 'a+' (a read mode 'r' 'rb' has none of w/a/x/+)
    r"""|['"]\s{0,8}(?:\+?>>?|\+<)"""                               # perl open(F, ">path") / ">>path" / '>' / '+<' (a '<' read is not here)
    r"""|O_(?:WRONLY|RDWR|APPEND|TRUNC|CREAT)"""                    # os.open flags
    r"""|\.(?:write\w*|unlink\w*|rename\w*|truncate\w*|touch|rmdir|rmtree|rm\w*|remove\w*|copy\w*|move\w*|symlink\w*|link)\s{0,8}\("""
    r"""|\.ftruncate\s{0,8}\("""                                   # X2/B b3: os.ftruncate(fd, n)
    # ruby, also without parentheses (File.rename a, b); `.replace(` stays out of the list: str.replace is everywhere in a read
    r"""|File\.(?:unlink|rename|truncate|delete|write)\w*\s{0,8}[^\s(]"""
    r"""|(?<![\w.])(?:unlink|rename)\s+[^\s=]"""                      # perl / ruby bare call: unlink "path"
    r"""|(?<![\w.])(?:unlink\w*|rename\w*|rmtree|rmdir|rmSync|rm|truncate|ftruncate|writeFile\w*|appendFile\w*|"""
    r"""createWriteStream|copyFile\w*|symlink\w*|system|popen|exec\w*|spawn\w*|Popen|subprocess|child_process|File\.(?:write|delete)|FileUtils|IO\.write)(?![\w])"""
    r"""|os\.(?:replace|link|rename|remove|unlink|truncate|system|popen)""")


def inspect_code(text, state, python=False):
    """Interpreter code (python -c, node -e, a heredoc to python/node, ...). The path of a
    database is not visible here, so a write to an auth table is blocked wherever it points.
    The app's own mutators are TypeScript names: python cannot call them, so in python code they
    are only text (a source edit with s.replace(...)) and are not looked for."""
    hit = _sql_write_summary(text)
    if hit:
        raise Deny('iras a hitelesito tablakra interpreter-kodbol (%s).' % hit)
    # X2/B b3: pathlib's Path.replace(target) writes. A regex cannot tell it from str.replace(a, b) by the argument count (a
    # nested paren hides it), so the code that NAMES pathlib (Path or pathlib) and the spool is refused on any `.replace(`.
    # Cost, accepted: a Path-using script that also names the spool and calls str.replace is refused too.
    pathlib_replace = bool(PATHLIB_NAME_RE.search(text)) and bool(PATHLIB_REPLACE_RE.search(text))
    if SPOOL_DIR_RE.search(text) and (SPOOL_CODE_WRITE_RE.search(text) or pathlib_replace):
        raise Deny('interpreter-kod, ami a gate-audit spool vedett utat nevezi meg es irast/torlest/mozgatast vegez '
                   '(olvasni szabad).')
    if not python and CLI_MODULE_PATH.search(text):
        raise Deny('interpreter-kod, ami a dashboard-user CLI modulja (src/dashboard-user/cli) betoltesevel hiv meg.')
    if not python and TOKEN_MODULE_PATH.search(text):
        raise Deny('interpreter-kod, ami az agent-tokens CLI vagy token-modulja (scripts/agent-tokens, '
                   'src/agent-tokens) betoltesevel hiv meg.')
    if not python and REMOTE_ENROLL_MODULE_PATH.search(text):
        raise Deny('interpreter-kod, ami a tavoli hozzaferes beiratkozas modulja (src/remote-enroll-fs, src/remote-enroll-device-key: '
                   'authorized_keys iras, eszkoz-token mintelese) betoltesevel hiv meg.')
    if not python and DENY_SCRIPT_PATH.search(text):
        raise Deny('interpreter-kod, ami a dashboard-url vagy a remote-access-enroll script utjat nevezi meg (import / require / new URL): '
                   'a ket script agensnek egyetlen alakban sem engedett.')
    m = None if python else APP_MUTATORS.search(text)
    if m:
        raise Deny('az alkalmazas hitelesitest modosito fuggvenye interpreter-kodbol (%s).'
                   % m.group()[:40])
    if CLI_MARKER.search(text) and EXEC_API.search(text):
        raise Deny('interpreter-kod, ami a dashboard-user / security-reset / agent-tokens parancsot inditja.')
    # the code may also hold a plain shell line (osascript, perl system(...)): look at it as a command
    for mm in re.finditer(r'(?:do shell script|do script|keystroke)\s+"((?:\\.|[^"\\])*)"', text):
        check_command(mm.group(1).replace('\\"', '"').replace('\\\\', '\\'), state, 1)


def _db_is_live(path_word, state):
    """True = the live store (or cannot be resolved). A copy elsewhere = False."""
    if path_word is None or path_word.dyn:
        return True
    p = path_word.text
    if p in ('', ':memory:') or p.startswith('file::memory:'):
        return False
    if p.startswith('file:'):
        p = p[5:].split('?', 1)[0]
    if _has_placeholder(p):
        return True          # part of the path comes out of a $(...) / `...`: not knowable
    reals = _candidate_paths(p, state)
    if reals is None:
        return True          # a cd / pushd / env -C ... or an ln in the command: the directory is unknown
    for real in reals:
        if _in_store_dir(real, state) or _is_live_inode(real, state, True):
            return True
    return False


def _has_placeholder(text):
    """The lexer leaves '$(...)' / '`...`' / '<(...)' in a word whose text came out of a substitution."""
    return '$(...)' in text or '`...`' in text or '<(...)' in text or '$((...))' in text


def _candidate_paths(p, state, links=True):
    """The real paths the path text `p` can name when the command line runs. A relative path is
    resolved against the event cwd and against every ABSOLUTE `cd` target in the command line (the
    union over-approximates: it can only block more). None = cannot be told: another kind of
    directory change (cd to a relative / dynamic target, pushd, env -C, ...), or an `ln` in the same
    command line whose link name is, or lies above, the path (a link made there does not exist yet when
    the gate looks; an `ln` elsewhere does not matter)."""
    if links and state.link_global:
        return None
    try:
        if os.path.isabs(p):
            reals = [os.path.realpath(p)]
        elif state.dir_changed:
            return None
        else:
            reals = [os.path.realpath(os.path.join(c, p)) for c in [state.cwd] + state.cd_targets]
    except Exception:
        return None
    if links and state.link_dests and any(_link_hits(r, state) for r in reals):
        return None
    return reals


def _link_hits(real, state, below=False):
    """True when the (resolved) path `real` is, or lies under, a link name an `ln` of this command line
    creates: the link is not there yet, so realpath cannot follow it. With `below` a link name that lies
    INSIDE the directory `real` counts too (a link dropped into a store dir)."""
    if state.link_global:
        return True
    for d in state.link_dests:
        if os.path.isabs(d):
            bases = [d]
        elif state.dir_changed:
            return True
        else:
            bases = [os.path.join(c, d) for c in [state.cwd] + state.cd_targets]
        for b in bases:
            b = b.rstrip('/') or '/'
            try:
                named = os.path.join(os.path.realpath(os.path.dirname(b)), os.path.basename(b))
                there = os.path.realpath(b)
            except Exception:
                return True
            for x in (named, there):
                if real == x or real.startswith(x.rstrip('/') + os.sep):
                    return True
                if below and x.startswith(real.rstrip('/') + os.sep):
                    return True
    return False


# Database file names and their sidecars. The app reads no such file any more; the pattern is kept on purpose: it
# guards legacy files in the live store dir (by path and by inode) and the paths that point at them.
_DB_FILE_RE = re.compile(r'(?:\.db|\.sqlite3?)(?:-wal|-shm|-journal)?$|^claudeclaw', re.I)


def _looks_db(text):
    return bool(_DB_FILE_RE.search(os.path.basename(text.rstrip('/'))))


def _live_inodes(state):
    """(st_dev, st_ino) of claudeclaw.db, its -wal / -shm and every *.db / *.db-wal / *.db-shm
    directly inside a live store dir (bounded: MAX_STORE_SCAN entries scanned, MAX_LIVE_INODES kept).
    A hard link elsewhere is the SAME file under another name; realpath cannot see that."""
    if state.live_inodes is not None:
        return state.live_inodes
    out = set()
    for d in _store_dirs(state):
        for nm in ('claudeclaw.db', 'claudeclaw.db-wal', 'claudeclaw.db-shm'):
            try:
                st = os.stat(os.path.join(d, nm))
                out.add((st.st_dev, st.st_ino))
            except OSError:
                pass
        try:
            with os.scandir(d) as it:
                seen = 0
                for e in it:
                    seen += 1
                    if seen > MAX_STORE_SCAN or len(out) >= MAX_LIVE_INODES:
                        break
                    if _DB_FILE_RE.search(e.name):
                        try:
                            st = e.stat()
                            out.add((st.st_dev, st.st_ino))
                        except OSError:
                            pass
        except OSError:
            pass
    state.live_inodes = out
    return out


def _is_live_inode(real, state, nlink_rule):
    """True when the existing regular file at `real` (already resolved) is one of the live store's
    database files under another name (same device + inode), or - nlink_rule - has more than one
    hard link at all: a database file with a second name somewhere is treated as live."""
    try:
        st = os.stat(real)
    except (OSError, ValueError):
        return False
    if not stat.S_ISREG(st.st_mode):
        return False
    if (st.st_dev, st.st_ino) in _live_inodes(state):
        return True
    return bool(nlink_rule and st.st_nlink > 1)


def _dir_shares_live_files(real, state):
    """A throw-away store dir that holds a database file which is really the live one (a hard link, or
    a symlink to it) or any database file with more than one name is NOT a throw-away store. A dir too
    big to list within MAX_STORE_SCAN entries cannot be vouched for either."""
    try:
        with os.scandir(real) as it:
            seen = 0
            for e in it:
                seen += 1
                if seen > MAX_STORE_SCAN:
                    return True
                if _DB_FILE_RE.search(e.name) and _is_live_inode(os.path.realpath(e.path), state, True):
                    return True
    except OSError:
        return False        # the dir does not exist (yet): the app creates a fresh store there
    return False


def _store_dirs(state):
    if state.store_dirs is not None:
        return state.store_dirs
    # A dict used as an ordered set: _live_inodes() keeps a bounded number of inodes, so the directories found through
    # the marker are added LAST and cannot push the files of the others out of that bound.
    dirs = {}
    for root in (_install_root(), os.environ.get('CLAUDE_PROJECT_DIR'), os.path.dirname(os.path.dirname(_hooks_dir()))):
        if root:
            dirs[os.path.realpath(os.path.join(root, 'store'))] = None
    sd = os.environ.get('MARVEEN_STORE_DIR')
    if sd:
        dirs[os.path.realpath(sd)] = None
    cur = os.path.realpath(state.cwd)
    marked = []
    for _ in range(12):
        # A PostgreSQL install has no database file, only the marker its boot writes (lexists: a dangling link counts,
        # as in hook_pg_mode). The marker does NOT end the walk: an install further up that still has its database file
        # must stay protected.
        if os.path.lexists(os.path.join(cur, 'store', '.pg-installed')):
            marked.append(os.path.realpath(os.path.join(cur, 'store')))
        if os.path.exists(os.path.join(cur, 'store', 'claudeclaw.db')):
            dirs[os.path.join(cur, 'store')] = None
            break
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    for d in marked:
        dirs[d] = None
    state.store_dirs = dirs
    return dirs


def _in_store_dir(real, state):
    for d in _store_dirs(state):
        if real == d or real.startswith(d + os.sep):
            return True
    return False


def _read_text_file(path, state, max_bytes=MAX_SCRIPT_BYTES):
    p = path if os.path.isabs(path) else os.path.join(state.cwd, path)
    try:
        real = os.path.realpath(p)
        if real in state.seen_files or not os.path.isfile(real):
            return None
        if os.path.getsize(real) > max_bytes:
            return None
        state.seen_files.add(real)
        with open(real, 'r', encoding='utf-8', errors='replace') as f:
            return f.read(max_bytes)
    except Exception:
        return None


def _seg_output_texts(prod, state):
    """What ONE command (a pipeline stage, the body of a process substitution) literally prints, when we can tell (echo / printf /
    cat FILE and its here-documents). A decoder is refused outright."""
    texts = []
    name, _cw, args, _via = resolve_call(prod.words)
    if name in ('echo', 'printf', 'print'):
        words = [a.text for a in args if not a.text.startswith('-') or len(a.text) > 2]
        # printf prints its arguments on separate lines (format string aside): one line each
        texts.append('\n'.join(words) if name == 'printf' else ' '.join(words))
    elif name == 'cat':
        for a in args:
            if a.text == _PROCSUB:                  # cat <(echo "npm run x") | sh: the printed text is what cat prints
                texts.extend(_procsub_texts(prod, state))
                continue
            if not a.text.startswith('-'):
                t = _read_text_file(a.text, state)
                if t:
                    texts.append(t)
        for body, _q in prod.heredocs:
            texts.append(body)
        texts.extend(prod.herestr)              # cat <<< "text": the here-string is what cat prints
    elif name in _DECODERS:
        raise Opaque()
    return texts


def _producer_text(seg, state):
    """What the previous pipeline stage literally prints, when we can tell (echo / printf /
    cat FILE). A decoder in front of the consumer is refused outright."""
    prev = seg.prev
    if prev is None:
        return []
    texts = _seg_output_texts(prev, state)
    # a decoder further up the same pipeline
    p = prev.prev
    hops = 0
    while p is not None and hops < 8:
        n2, _c2, _a, _v = resolve_call(p.words)
        if n2 in _DECODERS:
            raise Opaque()
        p = p.prev
        hops += 1
    return texts


def _stdin_texts(seg, state):
    texts = [b for b, _q in seg.heredocs] + list(seg.herestr)
    for f in seg.stdin_files:
        if f == _PROCSUB:           # `bash < <(echo "...")`: what the process prints is the script
            texts.extend(_procsub_texts(seg, state))
            continue
        t = _read_text_file(f, state)
        if t:
            texts.append(t)
    texts.extend(_producer_text(seg, state))
    return texts


# the lexer's word for a process substitution `<(...)` (its body is in seg.subs)
_PROCSUB = '<(...)'
# a script word that means "read the script from standard input": `-`, or a path to descriptor 0 (/dev/stdin, /dev/fd/0, /proc/self/fd/0,
# /proc/<pid>/fd/0), also written with `//`, `/./`, `..` or leading zeros
_STDIN_SCRIPT_WORDS = ('-',)
_STDIN_PATH = re.compile(r'^/(?:dev/(?:stdin|fd/0+)|proc/(?:self|thread-self|[0-9]+)/fd/0+)$')


def _is_stdin_word(text):
    # POSIX keeps exactly two leading slashes in normpath (`//dev/stdin`): collapse any run of them first
    return text in _STDIN_SCRIPT_WORDS or bool(_STDIN_PATH.match(os.path.normpath(re.sub(r'^/+', '/', text))))


def _procsub_bodies(seg):
    """The bodies of the process substitutions of a segment (the lexer keeps them with the $(...) bodies; all are looked at)."""
    if seg is not None and (any(w.text == _PROCSUB for w in seg.words) or _PROCSUB in seg.stdin_files):
        return list(seg.subs)
    return []


def _procsub_texts(seg, state):
    """What the process substitutions of a segment literally print (`source <(echo "npm run x")`: the printed text IS the script)."""
    texts = []
    for body in _procsub_bodies(seg):
        _charge(state, len(body) + 1)
        for s in lex(body, state):
            if s.words:
                texts.extend(_seg_output_texts(s, state))
    return texts


def _file_words_kinds(words, state):
    """The CLI kinds a list of file words names (by name, link, glob)."""
    kinds = []
    for w in words:
        for k in _word_hits_cli(w, state):
            if k not in kinds:
                kinds.append(k)
    return kinds


def _feeder_files(prod):
    """The file words a pipeline stage that passes a file on (cat, head ...) reads, and the files it has on its own stdin."""
    # Not a list of programs that pass a file on (`cat`, `head` ... , and `dd if=FILE`, `git show HEAD:FILE`, `xxd -r FILE` are others):
    # EVERY word of the stage counts, also the value of a `key=value` word.
    words = []
    for x in prod.words:
        if not x.text:
            continue
        words.append(x)
        _h, eq, val = x.text.partition('=')
        if eq and val:
            words.append(Word(val, x.dyn, [a.partition('=')[2] or a for a in x.alts]))
    return words + [Word(f) for f in prod.stdin_files if f != _PROCSUB]


def _procsub_cli_kinds(seg, state):
    """The CLI kinds named by the files a process substitution of the segment passes on (`tsx <(cat scripts/agent-tokens.ts)`)."""
    kinds = []
    for body in _procsub_bodies(seg):
        _charge(state, len(body) + 1)
        for s in lex(body, state):
            for k in _file_words_kinds(_feeder_files(s), state):
                if k not in kinds:
                    kinds.append(k)
    return tuple(kinds)


def _stdin_cli_kinds(seg, state):
    """The CLI kinds named by the files that feed the standard input of a segment: its own `< FILE`, the stages of the pipeline in
    front of it (`cat scripts/agent-tokens.ts | tsx - issue`), a process substitution as stdin. An interpreter that reads its script
    from stdin runs that file."""
    kinds = []
    cur, hops = seg, 0
    while cur is not None and hops < 16:
        words = _feeder_files(cur) if cur is not seg else [Word(f) for f in cur.stdin_files if f != _PROCSUB]
        for k in _file_words_kinds(words, state):
            if k not in kinds:
                kinds.append(k)
        cur, hops = cur.prev, hops + 1
    if _PROCSUB in seg.stdin_files:
        for k in _procsub_cli_kinds(seg, state):
            if k not in kinds:
                kinds.append(k)
    return tuple(kinds)


def check_shell_script(text, state, depth):
    check_command(text, state, depth + 1)


def _shell_stdin_texts(seg, state):
    """What a shell that reads its standard input is given: its own input (here-string, pipe, file) and the input of the shell
    that ran it (`bash -c 'bash -s' <<< "npm run x"`: the inner shell reads the here-string)."""
    return list(_stdin_texts(seg, state)) + list(state.inherited_stdin)


def _handle_shell(name, args, seg, state, depth):
    i = 0
    script = None
    stdin_flag = False          # `-s`: the commands come from the standard input, whatever arguments follow
    while i < len(args):
        t = args[i].text
        if t == '--':
            i += 1
            break
        if t.startswith('--'):
            if t == '--command' and i + 1 < len(args):
                script = args[i + 1]
                i += 2
                break
            i += 2 if t in ('--rcfile', '--init-file') else 1
            continue
        if t.startswith('-') and len(t) > 1:
            if 's' in t[1:]:
                stdin_flag = True
            if 'c' in t[1:] and not t.startswith('-o'):
                if i + 1 < len(args):
                    script = args[i + 1]
                i += 2
                break
            i += 2 if t[-1] in 'oO' else 1
            continue
        break
    if script is not None:
        # the text of `bash -c 'X'` runs with this command's standard input: a shell inside X that reads its input gets it
        outer = state.inherited_stdin
        state.inherited_stdin = _shell_stdin_texts(seg, state)
        try:
            for alt in script.alts:
                check_command(alt, state, depth + 1)
        finally:
            state.inherited_stdin = outer
        return
    if stdin_flag or (i < len(args) and _is_stdin_word(args[i].text)):   # bash /dev/stdin <<< "npm run x", `bash -`, `sh -s -- a`
        for t in _shell_stdin_texts(seg, state):
            check_command(t, state, depth + 1)
        return
    if i < len(args) and args[i].text == _PROCSUB:      # bash <(echo "npm run x"): the printed text is the script
        for t in _procsub_texts(seg, state):
            check_shell_script(t, state, depth)
        return
    if i < len(args):                       # bash FILE
        kinds = _word_hits_cli(args[i], state)      # bash scripts/security-reset.sh
        if kinds:
            _cli_decision(_after_cli(args[i + 1:]), state, kinds)
        txt = _read_text_file(args[i].text, state)
        if txt is not None:
            check_shell_script(txt, state, depth)
        return
    for t in _shell_stdin_texts(seg, state):       # script on stdin
        check_command(t, state, depth + 1)


def _handle_interp(name, args, seg, state, depth, kind):
    code = []
    i = 0
    flagset = {'python': ('-c',), 'node': ('-e', '--eval', '-p', '--print'),
               'perl': ('-e', '-E'), 'ruby': ('-e',), 'php': ('-r',), 'lua': ('-e',),
               'osascript': ('-e',)}[kind]
    while i < len(args):
        t = args[i].text
        if t in flagset or (kind == 'python' and re.fullmatch(r'-[A-Za-z]*c', t)):
            if i + 1 < len(args):
                code.append(args[i + 1].text)
            # node: the value word is judged as code AND read again as a flag. `node -p -e "code"` hands the interpreter the real code
            # after the SECOND flag (the first one only looks like it takes `-e` as its value), so a reader that jumped over the value
            # word skipped the code. A word that is no flag costs nothing here (it is not a cluster), the others are judged twice.
            i += 1 if kind == 'node' else 2
            continue
        if t.startswith('--eval=') or t.startswith('--print='):
            code.append(t.split('=', 1)[1])
        elif kind == 'node' and NODE_SHORT_CLUSTER.match(t):
            # a CLUSTER of short flags that holds the eval or print flag (`-pe`, `-ep`, `-pe=...`) or code glued to the flag
            # (`-e"..."` reads as `-e...`): the code is the next word AND the rest of this word, from every cut of the cluster
            # (the table of value flags is a guess, so both readings are judged: a superset)
            # (the cuts reach past an `=`: `-pe=code` is cut to `code` too)
            code.extend(t[k:] for k in range(1, min(len(t), 8)))
            if i + 1 < len(args):
                code.append(args[i + 1].text)
            i += 1      # the next word is read again as a flag too (`node -pe -e "code"`: see the single flag above)
            continue
        i += 1
    for c in code:
        inspect_code(c, state, kind == 'python')
    # the text on standard input is judged WHETHER OR NOT an eval flag was found: `node -e 1 - <<EOF` and `node -pe 1 - <<EOF` hand the
    # interpreter code a second way (a reader that recognised the eval flag used to skip the stdin text: a superset costs nothing)
    for t in _stdin_texts(seg, state):
        inspect_code(t, state, kind == 'python')


def _positional(args, value_flags):
    """Positional (non-flag) words of an argument list; flags in value_flags eat the next word."""
    out = []
    i = 0
    while i < len(args):
        t = args[i].text
        if t == '--':
            out.extend(args[i + 1:])
            break
        if t.startswith('-') and len(t) > 1:
            i += 2 if t in value_flags else 1
            continue
        out.append(args[i])
        i += 1
    return out


_NODE_VALUE_FLAGS = ('-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions',
                     '-C', '--input-type', '--env-file', '--title', '--stack-size', '--inspect-port',
                     '--tsconfig', '--cwd', '--project', '-P', '--eval', '-e', '-p', '--print',
                     '--allow-read', '--allow-write', '--config', '-c')


# a preload flag ALWAYS takes a value (the next word, or `--flag=value`): the module it names is loaded before the main script
_PRELOAD_FLAGS = ('-r', '--require', '--import', '--loader', '--experimental-loader', '--preload')
# runner sub-commands that put the script one word later (bun run X, deno run X, tsx watch X, vite-node X)
_RUN_SUBS = ('run', 'watch', 'exec', 'task', 'x', 'serve')
# the runners that are started by a path to their binary or to their package (`node node_modules/.bin/tsx`, `node node_modules/tsx/dist/cli.mjs`)
_RUNNER_PKGS = ('tsx', 'ts-node', 'ts-node-esm', 'esno', 'swc-node', 'babel-node', 'jiti', 'vite-node')


def _split_preloads(args):
    """(the preload values, the other words): `--import X`, `--require=X`, `-r X`, `--loader X` ... A preload names a module that
    node / tsx / bun runs BEFORE the main script, so a preload that names the CLI runs the CLI (`tsx --import scripts/agent-tokens.ts
    /dev/null issue`): the value is read as a script name, and it is not a candidate for the main script."""
    values, rest = [], []
    i = 0
    while i < len(args):
        a = args[i]
        head, eq, _val = a.text.partition('=')
        if a.text in _PRELOAD_FLAGS and i + 1 < len(args):
            values.append(args[i + 1])
            i += 2
            continue
        if eq and head in _PRELOAD_FLAGS:
            values.append(Word(a.text.partition('=')[2], a.dyn, [x.partition('=')[2] for x in a.alts]))
            i += 1
            continue
        if a.text.startswith('-r') and len(a.text) > 2:
            # the value glued to the short flag (`-r./scripts/dashboard-url.ts`, `-r=./x`): the module after the `-r` is the preload
            values.append(Word(a.text[2:].lstrip('='), a.dyn, [x[2:].lstrip('=') for x in a.alts]))
            i += 1
            continue
        rest.append(a)
        i += 1
    return values, rest


def _script_words(args, state):
    """Every (word, the arguments after it) that can be the main script of a node/tsx/bun/deno line, whatever its flags take. The
    table _NODE_VALUE_FLAGS is only a guess (nobody lists every flag of every version: `tsx --disable-warning X script.ts`), so a
    non-flag word after a flag is read both as that flag's value and as the script, as the package-manager line is (see
    _command_candidates). After a runner sub-command (`tsx watch`, `bun run`) the script is looked for again, one word later."""
    out = []

    def walk(a, level):
        for c in _command_candidates(a):
            _charge(state, len(a) + 1)      # every candidate costs a pass over the line: a line of thousands of flag pairs ends at the work budget
            after = _args_after(a, c)
            out.append((c, after))
            if level < 2 and c.text in _RUN_SUBS:
                walk(after, level + 1)
    walk(args, 0)
    return out


# the entry script of a package manager, by its file name (`node .../npm/bin/npm-cli.js run x`): the command it runs is the
# package manager's own command line, as if the manager had been called by its name
_PKG_ENTRY_NAMES = {'npm-cli': 'npm', 'npx-cli': 'npx', 'pnpm': 'pnpm', 'pnpm-cli': 'pnpm', 'yarn': 'yarn', 'yarn-cli': 'yarn',
                    'corepack': 'corepack'}


def _runner_binary(word):
    """The runner a word names by a path to its binary or its package (`node_modules/.bin/tsx`, `node_modules/tsx/dist/cli.mjs`,
    `../.bin/tsx`), or None. The last path word counts when it is an interpreter / runner name, and any path word counts when it is
    the name of a runner package (the entry file of the package is called cli.mjs, bin.js ...)."""
    for alt in word.alts:
        parts = [p for p in re.split(r'[\\/]+', alt.lower()) if p]
        if not parts:
            continue
        last = _unversioned(Word(_script_stem(parts[-1]))).text
        if last in _NODEISH:
            return last
        if last in _PKG_ENTRY_NAMES:
            return _PKG_ENTRY_NAMES[last]
        for p in parts:
            p = _unversioned(Word(p)).text
            if p in _RUNNER_PKGS:
                return p
    return None


def _runner_target_hits(target, after, state):
    """The script the config runner is given as its first argument: [(kinds, the positionals after it)] when it names a CLI."""
    if target.dyn or target.stale:
        raise Deny('with-config.ts futasidoben kepzett script-nevvel: a kapu nem tudja eldonteni, hogy '
                   'az agent-tokens / dashboard-user-e, ezert nem engedi at.')
    kinds = _word_hits_cli(target, state)
    if not kinds:
        return []
    return [(kinds, _positional(_args_after(after, target), _NODE_VALUE_FLAGS))]


def _runner_hits(preloads, scripts, state):
    """[(kinds, the positionals after the CLI name)] for every reading of a node/tsx/bun/deno line that runs one of the CLIs: the
    script word names it, or it names the config runner and the word after it names it (`tsx scripts/with-config.ts agent-tokens
    ...`: with-config is the runner of the config-loading scripts and its first argument is the script it runs), or a preload
    names it (a preload runs before the main script, which is then any script: the verb is read after it)."""
    hits = []
    for w, after in scripts:
        kinds = _word_hits_cli(w, state)
        if kinds:
            hits.append((kinds, _positional(after, _NODE_VALUE_FLAGS)))
        elif _word_is_runner_script(w, state):
            for t in _command_candidates(after)[:1]:
                hits.extend(_runner_target_hits(t, after, state))
    for p in preloads:
        kinds = _word_hits_cli(p, state)
        if kinds:
            # the main script may be any of the candidates: the verb is read after each, and with no main script there is no verb
            for _w, after in (scripts or [(None, [])]):
                hits.append((kinds, _positional(after, _NODE_VALUE_FLAGS)))
        elif _word_is_runner_script(p, state):
            # with-config as a preload reads its script name from the first argument of the main script
            for _w, after in scripts:
                tail = _positional(after, _NODE_VALUE_FLAGS)
                if tail:
                    hits.extend(_runner_target_hits(tail[0], after, state))
    return hits


def _redispatch(words, seg, state, depth):
    """Run a command line the gate found INSIDE another one (a runner started by the path of its binary) as a command of its own.
    Every such step counts as an inspection and as a nesting level, so a line that only nests runners ends at the limits."""
    state.budget.calls += 1
    if state.budget.calls > MAX_CALLS:
        raise InspectionLimit('more than %d nested inspections' % MAX_CALLS)
    if depth + 1 > MAX_NEST:
        raise InspectionLimit('nesting deeper than %d levels' % MAX_NEST)
    check_words(words, seg, state, depth + 1)


def _handle_node(name, args, seg, state, depth):
    preloads, rest_args = _split_preloads(args)
    for p in preloads:
        # a `data:` URL preload IS code (`--import 'data:text/javascript,import("./scripts/dashboard-url.ts")'`): judged like `-e` code.
        # The scheme is read the way the URL parser reads it: tab and line breaks inside the text are dropped (`da<TAB>ta:...` is the same
        # URL), the scheme has no case, and it is looked for ANYWHERE in the value (so spaces or control characters in front change
        # nothing), not only at its start: the lexer keeps a brace group that follows `--import=` as one word
        # (`--import={./x.js,data:...}` is two preloads for the shell), so a start-only check would miss the second one. Every
        # alternative of the word is judged. The code checks are a superset and cost nothing on a path that holds no `data:`.
        for text in [p.text] + list(p.alts):
            url = _URL_TAB_NL.sub('', text)      # the text as the URL parser sees it (tab / line break dropped in a path too)
            if 'data:' in url.lower():
                inspect_code(url, state, False)
    scripts = _script_words(rest_args, state)
    # node's own -c / --check is no command, unless the script is a runner or a package manager's entry (`node npx-cli.js -c "..."`)
    if (any(a.text in ('--check', '-c') for a in args) and name in ('node', 'nodejs')
            and not any(_runner_binary(w) is not None for w, _a in scripts)):
        return
    for kinds, tail in _runner_hits(preloads, scripts, state):
        _cli_decision(_after_cli(tail), state, kinds)
    # the script on standard input (`cat scripts/agent-tokens.ts | tsx - issue`, `tsx - issue < scripts/agent-tokens.ts`, `tsx
    # /dev/stdin`, no script word at all) or as a process substitution (`tsx <(cat scripts/agent-tokens.ts) issue`): the files that
    # feed it are the script, so their names are the CLI's
    stdin_kinds = _stdin_cli_kinds(seg, state)
    proc_kinds = _procsub_cli_kinds(seg, state)
    if stdin_kinds and not scripts:
        _cli_decision([], state, stdin_kinds)
    for w, after in scripts:
        if stdin_kinds and _is_stdin_word(w.text):
            _cli_decision(_after_cli(_positional(after, _NODE_VALUE_FLAGS)), state, stdin_kinds)
        elif proc_kinds and w.text == _PROCSUB:
            _cli_decision(_after_cli(_positional(after, _NODE_VALUE_FLAGS)), state, proc_kinds)
    for w, after in scripts:
        # `node node_modules/.bin/tsx scripts/agent-tokens.ts issue`: the word is a runner, the words after it are its command line
        runner = _runner_binary(w)
        if runner is not None:
            _redispatch([Word(runner)] + after, seg, state, depth)
    if name == 'deno':          # deno eval "code": the code is the positional after the sub-command
        pos = _positional(args, ('--ext', '-c', '--config', '--import-map', '--tsconfig', '--location',
                                 '--seed', '--v8-flags', '--cert', '--env-file'))
        if len(pos) > 1 and pos[0].text == 'eval':
            inspect_code(pos[1].text, state, False)
    _handle_interp(name, args, seg, state, depth, 'node')


# Whether a flag takes a value differs by manager and by version: `-w` is a value for npm and a boolean for pnpm; `--filter` /
# `-F` / `--filter-prod` / `--dir` are values for pnpm (`pnpm --filter foo tsx ...`: a package selector, not the command) and
# booleans for npm (`npm run --filter agent-tokens issue` runs the script agent-tokens). So no table is trusted alone:
# _handle_npm_like reads every line once with this table and once more for each word that can be the command whatever the flags
# take (_command_candidates), and denies when any reading finds the CLI.
_NPM_VALUE_FLAGS = ('--prefix', '-C', '-w', '--workspace', '--cwd', '--registry', '--userconfig',
                    '--loglevel', '--cache', '--script-shell', '-p', '--package', '-c', '--call',
                    '--filter', '-F', '--filter-prod', '--dir')
# yarn workspace(s) / pnpm recursive: the command is looked for at every positional up to this many; past it the gate denies
_WORKSPACE_SCAN_MAX = 12
# The word that names WHAT a package runner runs (`npx X`, `npm exec X`, `pnpm dlx X`, `bunx X`, `pnpm X`) has to be readable:
# built at run time (a loop variable, a substitution, an unset variable) it may be any of the protected CLIs. To find that
# word the flags are read STRICTLY here: only the flags below are known to take a value or none; after any other flag the
# next word may be its value, so it is checked and the search goes on.
_RUNNER_VALUE_FLAGS = ('--prefix', '--cache', '--registry', '--userconfig', '--loglevel', '--dir', '--cwd', '--filter',
                       '--filter-prod', '-F', '-C', '--script-shell', '--package', '--workspace', '-c', '--call')
_RUNNER_BOOL_FLAGS = ('-y', '--yes', '--no', '--no-install', '-q', '--quiet', '-s', '--silent', '--offline', '--prefer-offline',
                      '--ignore-existing', '--ws', '--if-present', '-r', '--recursive', '--shell-mode', '--bun')
# `npm explore` and the prefixes of it npm accepts as the one command (`explo`: `expl` is also `explain`)
_EXPLORE_NAMES = ('explore', 'explor', 'explo')


def _unversioned(word):
    """The word with an `@version` / `@tag` suffix cut off (`npm@10.2.0` -> `npm`): corepack runs `corepack pnpm@9 ...` as
    pnpm. A leading `@` (a scoped package) stays; the cut word keeps its other fields."""
    def cut(t):
        i = t.find('@', 1)
        return t[:i] if i > 0 else t
    return Word(cut(word.text), word.dyn, [cut(a) for a in word.alts], word.quoted, word.assign)


def _word_runs_command(word):
    """True when a word handed to a package manager (`pnpm X ...`, `yarn run X ...`) is itself a program that runs a command:
    a runner / interpreter (also by a path like node_modules/.bin/tsx, and with a pinned `@version`), a shell, a wrapper, or
    another package manager (`pnpm npm run agent-tokens -- issue`). pnpm and yarn run any binary when the word is no command of
    theirs and no script, so the words after it are that program's command line and are checked as one."""
    n = _base(_unversioned(word))
    return n in _COMMAND_RUNNERS or bool(_PY.match(n))


def _runner_words(name, args):
    """The words that can be the target of a runner line, strictly read: every positional up to and including the first
    one that cannot be the value of a flag. Returns (words, rest of the arguments behind the last one, whether that last
    one is certainly no flag value)."""
    out = []
    k = 0
    maybe_value = False
    definite = False
    while k < len(args):
        t = args[k].text
        if t == '--':
            maybe_value = False
        elif t.startswith('-') and len(t) > 1 and not (args[k].dyn or args[k].stale):
            # (`--c`, `--ca`, `--cal` are the prefixes npm takes for --call / --cache: both have a value)
            if t in _RUNNER_VALUE_FLAGS or (name == 'npx' and t == '-p') or (len(t) >= 3 and '--call'.startswith(t)):
                k += 1
                maybe_value = False
            else:
                maybe_value = not (t in _RUNNER_BOOL_FLAGS or '=' in t)
        else:
            out.append(args[k])
            if not maybe_value:
                definite = True
                break
            maybe_value = False
        k += 1
    return out, args[k + 1:], definite


_PKG_RUNNERS = ('npm', 'pnpm', 'yarn', 'yarnpkg', 'npx', 'pnpx', 'bunx', 'bun')


def _runner_target(name, args):
    """(every word that can be the target, whether the line certainly names one itself)"""
    words, rest, definite = _runner_words(name, args)
    if name in ('npm', 'pnpm', 'yarn', 'bun') and words and words[-1].text in ('exec', 'x', 'dlx') and not (words[-1].dyn or words[-1].stale):
        more, _rest, definite = _runner_words(name, rest)
        words = words + more
    return words, definite


def _dynamic_token(token):
    return _UNKNOWN in token or '$(' in token or '`' in token or '<(' in token


def _unreadable_command(word):
    """True when a command STRING (`env -S X`, `npx -c X`) has its program, or the package a runner in it is told to
    run, built at run time."""
    if word.stale:
        return True
    if not word.dyn:
        return False
    tokens = word.shape.split()
    if not tokens or _dynamic_token(tokens[0]):
        return True
    name = os.path.basename(tokens[0]).lower()
    if name not in _PKG_RUNNERS:
        # `bash -c 'npx $T'` inside the string: a shell that is told to run a runner, with a part built at run time
        return (name in _SHELLS and any(_dynamic_token(t) for t in tokens[1:])
                and any(os.path.basename(t.strip('\'"')) in _PKG_RUNNERS for t in tokens[1:]))
    words, definite = _runner_target(name, [Word(t, _dynamic_token(t)) for t in tokens[1:]])
    return not definite or any(w.dyn for w in words)


def _input_names_target(name, args, words):
    """True when a runner behind xargs / parallel has no literal target of its own, so the input supplies it."""
    tokens = {'{}'}
    for k, w in enumerate(words):
        if w.text in ('-I', '-J') and k + 1 < len(words):
            tokens.add(words[k + 1].text)
        elif w.text[:2] in ('-I', '-J') and len(w.text) > 2:
            tokens.add(w.text[2:])
    found, definite = _runner_target(name, args)
    if definite and name in ('npm', 'pnpm', 'yarn', 'bun') and found[-1].text in ('run', 'run-script', 'rum', 'urn'):
        # `run` is not the target: the script name behind it is
        more, _rest, definite = _runner_words(name, args[args.index(found[-1]) + 1:])
        found = found + more
    return not definite or any(t and t in found[-1].text for t in tokens)


def _check_runner_target(name, args, state):
    words = _runner_target(name, args)[0]
    if any((w.dyn or w.stale) and w is not getattr(state, 'workspace_name', None) for w in words):
        raise Deny('%s egy futasidoben kepzett celnevvel: a kapu nem tudja eldonteni, mit futtat (dashboard-user / '
                   'agent-tokens is lehet), ezert nem engedi at. Ird ki a csomag / parancs nevet szo szerint.' % name)


def _handle_npm_like(name, args, seg, state, depth):
    """npm / pnpm / yarn / bun run SCRIPT, npx / bunx / pnpm dlx|exec / npm exec|x PACKAGE ...
    The line is read once with the value-flag table and once more for every word that can be the command (see the table)."""
    if name == 'yarnpkg':       # the other name of yarn
        name = 'yarn'
    if name != 'corepack':
        _check_runner_target(name, args, state)
    # npx -c "command string" / npm exec -c "..."
    for k, a in enumerate(args):
        head, eq, _val = a.text.partition('=')
        # npm reads `--flag=value` like `--flag value` for every flag, and takes any unique prefix of a long flag (`--c`, `--ca`, `--cal`)
        if head == '-c' or (head.startswith('--') and len(head) >= 3 and '--call'.startswith(head)):
            value = _word_from(a, len(head) + 1) if eq else (args[k + 1] if k + 1 < len(args) else None)
            # a command string whose program is built at run time: readable only when a substitution prints a literal text
            # (`--ca` is npm's --cache, not --call: its value is a directory)
            if (head != '--ca' and value is not None and _unreadable_command(value)
                    and not (seg is not None and any(_seg_output_texts(s, state)
                                                     for body in seg.subs for s in lex(body, state)))):
                raise Deny('%s -c futasidoben kepzett parancssal: a kapu nem tudja eldonteni, mit futtat, ezert nem '
                           'engedi at. Ird ki a parancsot szo szerint.' % name)
            if eq:                                  # `npm exec --call='tsx scripts/x.ts issue'`, `npx -c='...'`
                for alt in a.alts:
                    check_command(alt.partition('=')[2], state, depth + 1)
                if not _val.strip():                # `npx --c= <<< "..."`: an empty (or blank) value is no command, the standard input is
                    for t in _shell_stdin_texts(seg, state):
                        check_command(t, state, depth + 1)
            elif k + 1 < len(args) and not args[k + 1].text.startswith('-'):
                for alt in args[k + 1].alts:
                    check_command(alt, state, depth + 1)
                if args[k + 1].dyn and seg is not None:      # npm exec --c "$(cat <<'EOF' ... EOF)": the output of the substitution is the command
                    for body in seg.subs:
                        for s in lex(body, state):
                            for t in _seg_output_texts(s, state):
                                check_command(t, state, depth + 1)
            else:                                            # npm exec --c / npx -c with no value: the command is read from the standard input
                for t in _shell_stdin_texts(seg, state):
                    check_command(t, state, depth + 1)
    # npx / npm exec / npm x with NO command after them (and no -c / --call): npx runs the standard input as a script
    # (`npx <<< "..."`, a pipe, `npx --yes <<< ...`, `npm x --ca=x <<< ...`). The same handling as `bash /dev/stdin`.
    pos0 = _positional(args, _NPM_VALUE_FLAGS)
    if name == 'npx' or (name == 'npm' and pos0 and pos0[0].text in ('exec', 'x')):
        cmd_words = pos0[1:] if name == 'npm' else pos0
        # `--ca` is npm's --cache, not --call: it gives no command (measured in review). `--c` and `--cal` are prefixes of --call (see above)
        has_call = any(a.text.partition('=')[0] in ('-c', '--c', '--call', '--cal') for a in args)
        if not cmd_words and not has_call:
            for t in _shell_stdin_texts(seg, state):
                check_command(t, state, depth + 1)
    seen = set()
    for pos in [_positional(args, _NPM_VALUE_FLAGS)] + list(_pos_readings(args, state, 3)):
        key = tuple(id(w) for w in pos)
        if key in seen:
            continue
        seen.add(key)
        _npm_like_once(name, args, pos, seg, state, depth)


def _pos_readings(args, state, levels):
    """Every positional list a line can have, whatever its flags take: the first `levels` positional words (the command, its
    sub-command, its script) are each any word _command_candidates allows, the rest is read with the flag table. Each reading is
    charged to the work budget (the count multiplies with the flag/value pairs on the line)."""
    if levels == 0 or not args:
        yield _positional(args, _NPM_VALUE_FLAGS)
        return
    cands = _command_candidates(args)
    if not cands:
        yield []
    for c in cands:
        for tail in _pos_readings(_args_after(args, c), state, levels - 1):
            _charge(state, len(args) + 1)
            yield [c] + tail


def _command_candidates(args):
    """Every word that can be the command of a package-manager line, whatever its flags take. A flag may or may not have a value,
    and the table of flags that do is only a guess (it differs by manager and version, and nobody lists every flag), so a
    non-flag word that follows a flag is either that flag's value or the command: both are tried. The first non-flag word that does
    NOT follow a flag (or follows `--`, or a flag written `--x=y`) is the command, and ends the list."""
    out = []
    after_flag = False
    for a in args:
        t = a.text
        if t == '--':
            after_flag = False
        elif t.startswith('-') and len(t) > 1:
            after_flag = '=' not in t
        else:
            out.append(a)
            if not after_flag:
                break
            after_flag = False
    return out


def _npm_like_once(name, args, pos, seg, state, depth):
    """One reading of an npm / pnpm / yarn / bun / npx command line: `pos` is its positional words under that reading."""
    if name == 'corepack':
        # `corepack npm run X`, `corepack pnpm X`, `corepack yarn X`: the package manager runs as if it led the command
        if pos:
            # `corepack npm@10.2.0 run X`, `corepack pnpm@9 X`: a pinned version rides on the word, the manager is the same
            check_words([_unversioned(pos[0])] + _args_after(args, pos[0]), seg, state, depth)
        return
    if name in ('npx', 'pnpx', 'bunx'):
        sub, rest = None, pos
    elif pos and pos[0].text in ('run', 'run-script', 'rum', 'urn'):
        scr = pos[1:2]
        if scr:
            w = scr[0]
            if (w.dyn or w.stale) and not name == 'bun':
                raise Deny('npm run egy futasidoben kepzett script-nevvel: a kapu nem tudja eldonteni, '
                           'hogy a dashboard-user / agent-tokens-e, ezert nem engedi at.')
            kinds = _word_hits_cli(w, state)        # the CLI by name, glob, brace or link first (`pnpm run scripts/agent-tok*.ts issue`)
            if kinds:
                _cli_decision(_after_cli(_args_after(args, w)), state, kinds)
                return
            if name in ('pnpm', 'yarn') or _word_runs_command(w):   # pnpm run tsx scripts/agent-tokens.ts ... / pnpm run npx tsx ...: the program, then its command line
                check_words([_unversioned(w)] + _args_after(args, w), seg, state, depth)
                return
            kinds = _word_hits_cli(w, state)
            if kinds:
                _cli_decision(_after_cli(_args_after(args, w)), state, kinds)
        return
    elif pos and name == 'npm' and pos[0].text in _EXPLORE_NAMES:
        # `npm explore <pkg> -- <cmd>` / `npm explore <pkg> <cmd>`: npm joins the words after the package into ONE shell command and
        # runs it in the package folder, so they are checked as the text of a command of their own
        if len(pos) > 1:
            words = [a.text for a in _args_after(args, pos[1]) if a.text != '--']
            if words:
                _charge(state, sum(len(w) + 1 for w in words))
                check_command(' '.join(words), state, depth + 1)
        return
    elif pos and pos[0].text in ('exec', 'x', 'dlx'):
        sub, rest = pos[0].text, pos[1:]
    elif pos and ((name == 'yarn' and pos[0].text in ('workspace', 'workspaces'))
                  or (name == 'pnpm' and pos[0].text in ('recursive', 'multi', 'm'))):
        # yarn workspace NAME <command> / yarn workspaces foreach [flags] <command> / pnpm recursive <command>: the command runs
        # as if `yarn` / `pnpm` led it. A flag's value or the workspace name is a plain word here, so the command is looked for at
        # every positional: `yarn <the rest from there>` is checked each time, and the one that is the command hits its rule;
        # the others (`yarn foo tsx ...` with foo as the "command") find nothing. More than _WORKSPACE_SCAN_MAX words is
        # denied rather than scanned in part (a cap that stops looking would let the command hide behind enough selectors).
        if len(pos) > _WORKSPACE_SCAN_MAX:
            raise Deny('yarn workspace / pnpm recursive tul sok szoval (%d felett): a kapu nem tudja eldonteni, melyik a '
                       'parancs, ezert nem engedi at.' % _WORKSPACE_SCAN_MAX)
        for k in range(1, len(pos)):
            tail = _args_after(args, pos[k - 1])
            # `yarn workspace "$NAME" build`: that word is a workspace name, not the command (the target rule skips this one
            # word; everything else still reads it as before)
            state.workspace_name = tail[0] if k == 1 and pos[0].text == 'workspace' and tail else None
            check_words([Word(name)] + tail, seg, state, depth)
            state.workspace_name = None
        return
    elif name in ('yarn', 'pnpm') and pos:
        # yarn dashboard-user / pnpm dashboard-user  (they run package scripts without "run")
        kinds = _word_hits_cli(pos[0], state)
        if kinds:
            _cli_decision(_after_cli(_args_after(args, pos[0])), state, kinds)
            return
        # pnpm tsx scripts/agent-tokens.ts ... / yarn node scripts/x.js / pnpm npm run X / pnpm bash -c "...": ANY word that is no CLI
        # name is dispatched as a command of its own (a general rule, as for npx, not a list of programs): pnpm and yarn run a binary
        # when the word is no command of theirs and no script, and the words after it are that program's command line
        check_words([_unversioned(pos[0])] + _args_after(args, pos[0]), seg, state, depth)
        return
    elif name == 'bun' and pos:
        kinds = _word_hits_cli(pos[0], state)
        if kinds:
            _cli_decision(_after_cli(_args_after(args, pos[0])), state, kinds)
            return
        sub, rest = None, []
    else:
        return
    if not rest:
        return
    pkg = rest[0]
    kinds = _word_hits_cli(pkg, state)
    if kinds:
        _cli_decision(_after_cli(_args_after(args, pkg)), state, kinds)
        return
    # npx tsx scripts/dashboard-user.ts ...  -> the package is itself a runner / interpreter
    # the package's own arguments with their flags: `npx tsx -e "code"` must reach the interpreter check with its `-e` (the
    # positional list above drops the flag and keeps its value as a plain word, so the code was never looked at)
    inner = [_unversioned(pkg)] + _args_after(args, pkg)      # `npx pnpm@9 agent-tokens issue`: the pinned version is not part of the name
    check_words(inner, seg, state, depth)


def _args_after(args, word):
    for k, a in enumerate(args):
        if a is word:
            return args[k + 1:]
    return []


def _handle_sql_client(name, args, seg, state, depth):
    value_flags = ('-cmd', '-init', '-separator', '-newline', '-nullvalue', '-vfs', '-mmap', '-column',
                   '-d', '--dbname', '-c', '--command', '-f', '--file', '-h', '-p', '-U', '-W')
    pos = _positional(args, value_flags)
    dbword = pos[0] if pos else None
    texts = [w.text for w in pos[1:]]
    for k, a in enumerate(args):
        if a.text in ('-cmd', '-c', '--command', '-e', '-s') and k + 1 < len(args):
            texts.append(args[k + 1].text)
        if a.text in ('-f', '--file') and k + 1 < len(args):
            t = _read_text_file(args[k + 1].text, state)
            if t:
                texts.append(t)
    # the single positional of psql/mysql can be a database name, not a path: treat it as unresolvable
    if name in ('psql', 'pgcli', 'usql', 'mysql', 'sqlcmd', 'clickhouse-client', 'duckdb'):
        live = True
    elif name == 'sqlite-utils':
        live = _db_is_live(pos[1] if len(pos) > 1 else None, state)
        texts = [w.text for w in args]
    else:
        live = _db_is_live(dbword, state) if dbword is not None else False   # no file = a transient DB
    try:
        texts.extend(_stdin_texts(seg, state))
    except Opaque:
        if live:
            raise Deny('dekodolt (base64/xxd/gunzip/...) tartalom az elo store DB-t kezelo SQL kliensbe: a '
                       'dekodolt SQL nem ellenorizheto.')
    k = 0
    while k < len(texts) and k < 64:       # .read FILE adds that file's text (nested, bounded)
        for m in SQL_DOT_READ.finditer(texts[k]):
            tt = _read_text_file(m.group(1), state)
            if tt:
                texts.append(tt)
        k += 1
    # one session: a .open / ATTACH of the live store in ANY of the texts makes the whole session live
    eff = live
    for t in texts:
        for m in SQL_DOT_OPEN.finditer(t):
            if _db_is_live(Word(m.group(1).strip('\'"')), state):
                eff = True
        for m in SQL_ATTACH.finditer(t):
            target = m.group(1) or m.group(2) or m.group(3) or ''
            if target and (target.startswith('$') or _db_is_live(Word(target), state)):
                eff = True
    for t in texts:
        inspect_sql(t, eff)
        if name in ('sqlite3', 'sqlite', 'litecli', 'sqlite-utils'):
            _inspect_sql_targets(t, state)


def _handle_find(args, seg, state, depth):
    k = 0
    while k < len(args):
        if args[k].text in ('-execdir', '-okdir'):
            state.dir_changed = True       # find runs the command inside the directory of each hit
        if args[k].text in ('-fprint', '-fprint0', '-fprintf', '-fls') and k + 1 < len(args):
            if _live_path(args[k + 1], state):
                _deny_live_write('find %s %s' % (args[k].text, args[k + 1].text))
        if args[k].text in ('-exec', '-execdir', '-ok', '-okdir'):
            j = k + 1
            while j < len(args) and args[j].text not in (';', '+', '\\;'):
                j += 1
            check_words(args[k + 1:j], seg, state, depth)
            k = j
        k += 1


_TMUX_CMDS = ('send-keys', 'send', 'run-shell', 'run', 'new-session', 'new', 'new-window', 'neww',
              'split-window', 'splitw', 'respawn-pane', 'respawnp', 'respawn-window', 'respawnw',
              'pipe-pane', 'pipep', 'if-shell', 'if', 'display-popup', 'popup')


# tmux flags that take a value. `-d` is NOT one (`new-session -d`, `split-window -d` are "detached" / "do not select"): listed as one it
# swallowed the command word of `tmux new-session -d "cmd"`. The few commands where it is a value (`display-popup -d dir`) leave the
# directory in the command text, where the command is found by its markers all the same.
_TMUX_VALUE_FLAGS = ('-t', '-c', '-F', '-n', '-x', '-y', '-e', '-s', '-N', '-f', '-L')

# tmux expands `#(command)` in every format it is given (status-right, display-message -p, list-sessions -F, bind, set-hook ...) and
# runs the body in a shell. Every argument of every tmux command is read for it, not only the arguments of a known subcommand.
MAX_TMUX_FORMATS = 16         # `#(` bodies in one tmux command; more is "unknown"


def _naive_paren_end(s, i):
    """Index of the ')' that closes the '(' just before s[i] by plain counting, quotes ignored (how tmux finds the end of a format);
    -1 if none."""
    depth = 1
    for j in range(i, len(s)):
        if s[j] == '(':
            depth += 1
        elif s[j] == ')':
            depth -= 1
            if depth == 0:
                return j
    return -1


def _tmux_format_bodies(text, out):
    """Append the bodies of the `#(...)` formats in one tmux argument to `out`. Every `#(` in the text is a format, also one inside
    the body of another (tmux expands the outer body first), and the end of a format is taken both ways: quote-aware and plain
    counting (the two can differ, and a body that is not read here is the part that runs)."""
    i = text.find('#(')
    while i != -1:
        k = _match_paren(text, i + 2)
        k2 = _naive_paren_end(text, i + 2)
        if k == -1 and k2 == -1:
            raise Deny('tmux: a #( ... ) format nincs lezarva, ezert nem ellenorizheto.')
        for end in sorted({e for e in (k, k2) if e != -1}):
            out.append(text[i + 2:end])
        if len(out) > MAX_TMUX_FORMATS:
            raise InspectionLimit('more than %d #( ) formats in one tmux command' % MAX_TMUX_FORMATS)
        i = text.find('#(', i + 2)


def _tmux_format_scan(args, state, depth):
    bodies = []
    for a in args:
        _tmux_format_bodies(a.text, bodies)
    for body in bodies:
        _charge(state, len(body) + 1)
        check_command(body, state, depth + 1)


def _handle_tmux(args, state, depth):
    _tmux_format_scan(args, state, depth)
    # `a \; b`: the tmux command separator (`;` once the shell has taken the backslash or the quotes off) starts another command
    # of its own, so every part is read, not only the first
    parts = [[]]
    for a in args:
        t = a.text
        if t == ';':
            parts.append([])
        elif t.endswith(';') and len(t) > 1:
            parts[-1].append(Word(t[:-1], a.dyn, None, a.quoted, a.assign))
            parts.append([])
        else:
            parts[-1].append(a)
    if len(parts) > 1:
        _charge(state, sum(len(a.text) + 1 for a in args))
    for part in parts:
        _handle_tmux_part(part, state, depth)
    for a in args:           # a word with spaces may itself be a tmux command line (`set-hook -g x 'run-shell "..."'`)
        first = a.text.split(None, 1)
        if len(first) > 1 and _tmux_is_run_cmd(first[0]):
            _charge(state, len(a.text) + 1)
            check_command('tmux ' + a.text, state, depth + 1)


def _tmux_split_line(line):
    """The tmux commands of one input line: tmux splits it at `;` (a separator of its own, also `\\;`) outside quotes. A piece that
    the shell would read as its own command (`a ; b` in a shell) is not a tmux command, so each piece is read on its own."""
    parts = []
    cur = []
    quote = None
    i = 0
    n = len(line)
    while i < n:
        c = line[i]
        if quote:
            cur.append(c)
            if c == quote:
                quote = None
            elif c == '\\' and quote == '"' and i + 1 < n:
                cur.append(line[i + 1])
                i += 1
        elif c in '\'"':
            quote = c
            cur.append(c)
        elif c == '\\' and i + 1 < n and line[i + 1] == ';':
            parts.append(''.join(cur))
            cur = []
            i += 1
        elif c == ';':
            parts.append(''.join(cur))
            cur = []
        else:
            cur.append(c)
        i += 1
    parts.append(''.join(cur))
    return [p for p in parts if p.strip()]


def _tmux_stdin_scan(args, seg, state, depth):
    """tmux reads command lines from its standard input: `tmux -C` (control mode) and `tmux source-file -` (or /dev/stdin). Each line
    the input holds is tmux commands, split at the tmux separators; each piece is read as `tmux <piece>`."""
    if not (any(a.text == '-C' for a in args) or any(_is_stdin_word(a.text) for a in args)):
        return
    for t in _stdin_texts(seg or Seg(), state):
        for line in t.splitlines():
            for piece in _tmux_split_line(line):
                _charge(state, len(piece) + 1)
                check_command('tmux ' + piece, state, depth + 1)


# the commands that run, or keep to run later, a command text; the others are no concern. tmux accepts the unique prefix of a
# command name, so a word counts when it is the start (3 characters or more) of one of the long names
_TMUX_RUN_CMDS = _TMUX_CMDS + ('set-hook', 'bind-key', 'bind', 'command-prompt', 'confirm-before', 'confirm', 'display-menu', 'menu',
                               'set-option', 'set', 'set-window-option', 'setw', 'set-buffer', 'setb', 'paste-buffer', 'pasteb',
                               'source-file', 'source')


def _tmux_is_run_cmd(text):
    return text in _TMUX_RUN_CMDS or (len(text) >= 3 and any(c.startswith(text) for c in _TMUX_RUN_CMDS if len(c) > 5))


def _handle_tmux_part(args, state, depth):
    # the global flags of tmux itself (`-L sock`, `-f file`) take a value: the command word is read both ways
    for sub in _command_candidates(args):
        if not _tmux_is_run_cmd(sub.text):
            continue
        _charge(state, len(args) + 1)
        after = _args_after(args, sub)
        rest = [w.text for w in _positional(after, _TMUX_VALUE_FLAGS)]
        # The table is a guess: a flag is a value for one tmux command and a boolean for another (`send-keys -l`, `new-window -S`,
        # `split-window -l 20`), so the words are ALSO read with no value flag at all, as one text (and a quoted command by itself).
        flat = [w.text for w in _positional(after, ())]
        if rest or flat:
            state.dir_changed = True           # the pane / window has its own working directory
        if rest:
            check_command(' '.join(rest), state, depth + 1)
            for r in rest:
                check_command(r, state, depth + 1)
        if flat and flat != rest:
            _charge(state, sum(len(w) + 1 for w in flat))
            check_command(' '.join(flat), state, depth + 1)
            for r in flat:
                if re.search(r'\s', r):
                    check_command(r, state, depth + 1)


def _handle_screen(args, seg, state, depth):
    """screen [-opts] CMD [ARGS]: the words after the options are a command line that screen starts (`screen -dm npx tsx x.ts`), also
    in one quoted word. A word after an option is read both as its value (`-S name`) and as the command word."""
    for c in _command_candidates(args):
        words = [c.text] + [a.text for a in _args_after(args, c)]
        _charge(state, sum(len(w) + 1 for w in words))
        check_command(' '.join(words), state, depth + 1)


def _handle_ssh(args, seg, state, depth):
    pos = _positional(args, ('-p', '-i', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-b', '-c', '-e', '-E',
                             '-I', '-m', '-O', '-Q', '-S', '-W', '-w'))
    if len(pos) >= 2:
        state.dir_changed = True           # the remote shell starts in its own home directory
        check_command(' '.join(w.text for w in pos[1:]), state, depth + 1)
    elif seg is not None:                      # ssh host <<EOF ... EOF : the body is the remote shell
        state.dir_changed = True
        for t in _stdin_texts(seg, state):
            check_command(t, state, depth + 1)


# The PostgreSQL URL variable names. A command that sets or names one is not a throw-away run, whatever MARVEEN_STORE_DIR says.
_PG_URL_NAME = re.compile(r'MARVEEN_PG_(?:MIGRATE_)?URL')


def _pg_voids_isolation(seg, words, state):
    """True when the isolated-store exemption must NOT apply. On a PostgreSQL install the CLI reads its database through the
    install's URL (secret mount, environment or .env), never through the store dir, so a throw-away store dir protects
    nothing there. A command that sets or names a PostgreSQL URL variable is not a throw-away run either. Fail closed:
    a PostgreSQL answer that cannot be given counts as PostgreSQL."""
    texts = [w.text for w in words]
    if seg is not None:
        texts.extend(n for n, _v in seg.assigns)
        texts.extend(v for _n, v in seg.assigns)
    # a variable set earlier in the same command line (export X=..., X=... ;) that names the URL, either as its name or as its value
    texts.extend(str(k) for k in state.vars)
    texts.extend(str(v) for v in state.vars.values())
    if any(_PG_URL_NAME.search(t) for t in texts):
        return True
    try:
        import hook_pg_mode
        return bool(hook_pg_mode.pg_mode())
    except Exception:
        return True   # fail closed: the mode could not be read, so it is PostgreSQL


def _isolated_store(seg, words, cmdword, state):
    """True when THIS command runs with MARVEEN_STORE_DIR set (inline `VAR=x cmd`, `env VAR=x cmd`, or
    an earlier `export`/assignment in the same command line) to a directory that is not the live
    store. No database is read from that directory (the CLIs take it from MARVEEN_PG_URL); it only holds store files
    such as the token files. A value the gate cannot resolve (an unset variable, a substitution) is NOT isolated."""
    val = None
    if seg is not None:
        for name, v in seg.assigns:
            if name == 'MARVEEN_STORE_DIR':
                val = v
    for w in words:
        if w is cmdword:
            break
        if w.text.startswith('MARVEEN_STORE_DIR='):
            val = w.text.split('=', 1)[1]
    if val is None:
        val = state.vars.get('MARVEEN_STORE_DIR')
    if not val or '$' in val or '`' in val:
        return False
    if state.link_global:
        return False           # a link made in this very command, and we cannot tell where
    if not os.path.isabs(val):
        if state.dir_changed or state.cd_targets:
            return False       # relative, and a cd / env -C ... is in the command: not isolated (fail closed)
        val = os.path.join(state.cwd, val)
    try:
        real = os.path.realpath(val)
    except Exception:
        return False
    if state.link_dests and _link_hits(real, state, True):
        return False           # the dir is, lies under, or receives a link made in this very command
    for d in _store_dirs(state):
        if real == d or real.startswith(d + os.sep) or d.startswith(real + os.sep):
            return False       # the live store, inside it, or a parent that contains it
    if _dir_shares_live_files(real, state):
        return False           # a database file in there is the live one under another name
    return True


# ---- directory changes: a relative path is only meaningful while the cwd is the event cwd ----

def _note_link(args, state):
    """Remember where an `ln` makes its link (the last word, the -t directory, or - with one word - that
    name in the cwd). A link name the gate cannot tell makes every path suspect (link_global)."""
    pos = _positional(args, _FW_VALUE_FLAGS['ln'])
    dest = None
    for k, a in enumerate(args):
        if a.text in ('-t', '--target-directory') and k + 1 < len(args):
            dest = args[k + 1]
        elif a.text.startswith('--target-directory='):
            dest = Word(a.text.split('=', 1)[1])
    if dest is None:
        if len(pos) >= 2:
            dest = pos[-1]
        elif len(pos) == 1:
            dest = Word(os.path.basename(pos[0].text.rstrip('/')), pos[0].dyn)
    if (dest is None or dest.dyn or not dest.text or _has_placeholder(dest.text)
            or len(state.link_dests) >= MAX_LINK_DESTS):
        state.link_global = True
        return
    state.link_dests.append(dest.text)


# `ln` makes a link and these make a COPY: in both the new name does not exist yet when a later command of the same text is looked at
_COPY_NAMES = ('ln', 'link', 'cp', 'mv', 'install', 'rsync', 'ditto')
MAX_LINK_SRCS = 64            # names (link names, copy names) of a CLI script / the config runner followed exactly; more is denied


def _copy_source_stems(word, state):
    """[(script stem, file name)] of what a link / copy source stands for when it is a CLI script or the config runner: the stem of
    the word itself, of the real path of a link that exists or was made earlier in the text (a chain of links is followed), or of
    every match of a glob. Empty for anything else (and for a word built at run time: the gate cannot read it)."""
    out = []
    if word.dyn or _has_placeholder(word.text):
        return out
    for alt in word.alts[:MAX_BRACE_ALTS]:
        if not alt:
            continue
        stem = _link_stem(alt, state)
        if stem is None:
            stem = _script_stem(alt)
        if _is_cli_name(stem) or stem == CLI_RUNNER_STEM:
            out.append((stem, os.path.basename(alt)))
        elif any(c in alt for c in '*?['):
            try:
                hits = glob.glob(alt if os.path.isabs(alt) else os.path.join(state.cwd, alt))
            except Exception:
                hits = []
            for h in hits[:MAX_GLOB_HITS]:
                st = _script_stem(h)
                if os.path.islink(h):
                    st = _script_stem(os.path.realpath(h)) if not (_is_cli_name(st) or st == CLI_RUNNER_STEM) else st
                if _is_cli_name(st) or st == CLI_RUNNER_STEM:
                    out.append((st, os.path.basename(h)))
    return out


def _canon_path(p):
    """A path as the file system names it for the link and copy names: the directory part resolved (on macOS /tmp is a link to
    /private/tmp, so `/tmp/x.ts` and `/private/tmp/x.ts` are one name), the file name as it is."""
    p = os.path.normpath(p)
    d, b = os.path.split(p)
    try:
        if d:
            d = os.path.realpath(d)
    except (OSError, ValueError):
        pass
    return os.path.join(d, b)


def _record_link_src(name_text, stem, state):
    """From now on `name_text` (read from the working directory and from every absolute `cd` target) names the script `stem`. More
    names than MAX_LINK_SRCS are denied: a cap that only stopped looking would let the command hide behind enough other names."""
    for c in _cwds(state):
        key = _canon_path(name_text if os.path.isabs(name_text) else os.path.join(c, name_text))
        if key not in state.link_srcs and len(state.link_srcs) >= MAX_LINK_SRCS:
            raise InspectionLimit('more than %d link or copy names of a CLI script' % MAX_LINK_SRCS)
        # the stricter script is not replaced by another: a name that points at a CLI with no allowed verb (DENY_CLI_NAMES) or at the
        # token CLI keeps that, a later `ln` / `cp` of a laxer script over it does not make it laxer
        if state.link_srcs.get(key) not in (TOKEN_CLI_NAME,) + DENY_CLI_NAMES:
            state.link_srcs[key] = stem


def _note_stream_copy(name, args, seg, state):
    """`cat SRC > DST`, `cat SRC | tee DST`, `dd if=SRC of=DST`: the destination becomes a name of what SRC is when SRC is a CLI
    script or the config runner (the same rule as `cp SRC DST`). The source of `tee` is what the `cat` before it reads."""
    srcs, dsts = [], []
    if name == 'cat':
        srcs = [a for a in args if not a.text.startswith('-')]
        dsts = list(seg.out_files or [])
    elif name == 'tee':
        dsts = [a for a in args if not a.text.startswith('-')]
        prev = seg.prev
        if prev is not None:
            pn, _c, pa, _v = resolve_call(prev.words)
            if pn == 'cat':
                srcs = [a for a in pa if not a.text.startswith('-')]
    else:                                                      # dd
        for a in args:
            if a.text.startswith('if='):
                srcs.append(Word(a.text[3:], a.dyn, [t[3:] for t in a.alts if t.startswith('if=')] or None))
            elif a.text.startswith('of='):
                dsts.append(Word(a.text[3:], a.dyn, [t[3:] for t in a.alts if t.startswith('of=')] or None))
    for s in srcs:
        stems = _copy_source_stems(s, state)
        if not stems:
            continue
        for d in dsts:
            if d.dyn or _has_placeholder(d.text):
                continue
            for stem, _f in stems:
                _record_link_src(d.text, stem, state)


def _note_copy(name, args, state):
    """`ln [-s] SRC LINK`, `cp SRC COPY`, `mv`, `install`, `rsync`, `ditto` in the same text: when SRC is a CLI script or the config
    runner, the new name will name it by the time a later command of the text runs (`ln -s scripts/agent-tokens.ts /tmp/x.ts && npx
    tsx /tmp/x.ts issue`, `cp scripts/agent-tokens.ts scripts/zz.ts && tsx scripts/zz.ts issue`), although it does not exist yet now.
    The stem is read through links that exist or were made earlier in the text, so a chain of links or copies is followed. When the
    last word may be a directory (`cp SRC DIR`) the name inside it counts too, and so does the name under `-t DIR`."""
    pos = _positional(args, _FW_VALUE_FLAGS.get(name, ()))
    explicit = None
    for k, a in enumerate(args):
        if a.text in ('-t', '--target-directory') and k + 1 < len(args):
            explicit = args[k + 1]
        elif a.text.startswith('--target-directory='):
            explicit = Word(a.text.split('=', 1)[1])
    if explicit is not None:
        sources, dests = pos, [explicit]
    elif len(pos) >= 2:
        sources, dests = pos[:-1], [pos[-1]]
    else:
        return
    for d in dests:
        if d.dyn or not d.text or _has_placeholder(d.text):
            continue
        for src in sources:
            for stem, base in _copy_source_stems(src, state):
                if explicit is None:
                    _record_link_src(d.text, stem, state)
                _record_link_src(os.path.join(d.text, base), stem, state)


_CD_COMMANDS = ('cd', 'pushd', 'popd', 'chdir', 'chroot')
_DIR_FLAGS = ('-C', '--chdir', '--cwd', '--prefix', '--dir', '--directory', '-D', '-w', '--workspace',
              '--workspaces', '-F', '--filter')


def _note_dir_changes(segs, state):
    """Look at every command of this text BEFORE any is judged (a cd in a later segment, a subshell, a
    loop or a function body still changes what a relative path means). `cd /absolute/target` is
    recorded and followed exactly (state.cd_targets). Everything else that may change the directory
    (a relative or dynamic cd, pushd, popd, chdir, chroot, a command word the gate cannot read, a
    -C / --chdir / --cwd / --prefix / --directory / -D / -w flag on ANY command: env -C, sudo -D,
    git -C, make -C, npm --prefix ...) sets state.dir_changed: every relative path is then unknown.
    An `ln` sets state.link_made: a link created in the same command line is not there to resolve.
    The names of shell functions defined here (`f() {`, `function f {`) go to state.funcs."""
    for k, seg in enumerate(segs):
        ws = seg.words
        if len(ws) > 1 and ws[0].text == 'function':
            state.funcs.add(ws[1].text)
        elif (len(ws) == 1 and k + 1 < len(segs) and segs[k + 1].words
              and segs[k + 1].words[0].text == '{' and not ws[0].dyn):
            state.funcs.add(ws[0].text)
    for seg in segs:
        if not seg.words:
            continue
        name, cmdword, args, _via = resolve_call(seg.words)
        if name is None:
            continue
        if name in ('ln', 'link'):
            state.link_made = True
            _note_link(args, state)
        if name in _COPY_NAMES:
            _note_copy(name, args, state)
        if name == 'git' and args and args[0].text == 'mv':     # git mv is a move, like mv
            _note_copy('mv', args[1:], state)
        if name in ('cat', 'tee', 'dd'):                       # a stream copy: cat F > x, cat F | tee x, dd if=F of=x
            _note_stream_copy(name, args, seg, state)
        if name in ('cd', 'pushd'):
            pos = [a for a in args if a.text not in ('-P', '-L', '-e', '-@', '--')]
            tgt = pos[0] if len(pos) == 1 else None
            if (tgt is not None and not tgt.dyn and not _has_placeholder(tgt.text) and os.path.isabs(tgt.text)
                    and len(state.cd_targets) < MAX_CD_TARGETS):
                try:
                    state.cd_targets.append(os.path.realpath(tgt.text))
                except Exception:
                    state.dir_changed = True
            else:
                state.dir_changed = True
            continue
        if name in _CD_COMMANDS or (cmdword is not None and cmdword.dyn):
            state.dir_changed = True
            continue
        for w in seg.words:
            t = w.text
            if (t in _DIR_FLAGS or (t.startswith('--') and t.split('=', 1)[0] in _DIR_FLAGS)
                    or (len(t) > 2 and t[:2] in ('-C', '-D'))):      # -Cdir / -D/dir attached
                state.dir_changed = True
                break


# ---- writing the live database file as a file --------------------------------------------

_FILE_WRITERS = ('cp', 'mv', 'ln', 'link', 'install', 'rsync', 'scp', 'ditto', 'dd', 'tee', 'sponge')
_FW_VALUE_FLAGS = {
    'cp': ('-t', '--target-directory', '-S', '--suffix'),
    'mv': ('-t', '--target-directory', '-S', '--suffix'),
    'ln': ('-t', '--target-directory', '-S', '--suffix'),
    'install': ('-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group'),
    'rsync': ('-e', '--rsh', '--exclude', '--include', '-f', '--filter', '--exclude-from', '--include-from',
              '--files-from', '--link-dest', '--copy-dest', '--compare-dest', '--backup-dir', '--partial-dir',
              '--log-file', '--bwlimit', '-B', '--port', '--rsync-path', '--chmod', '--chown', '--temp-dir',
              '-T', '--timeout', '--suffix', '-M'),
    'scp': ('-P', '-i', '-o', '-F', '-J', '-S', '-c', '-l'),
}
# The legacy database file names, guarded by NAME whether or not they exist: the app reads no such file.
_LIVE_DB_NAMES = ('claudeclaw.db', 'claudeclaw.db-wal', 'claudeclaw.db-shm', 'claudeclaw.db-journal')
# A dynamic (unresolved) target only counts when the text that IS known says "the store": the app and
# the scheduled tasks keep state files in the same directory, and a QA script's `$S/claudeclaw.db` is
# its own copy, so a bare variable in front is not enough.
_DYN_LIVE_HINT = re.compile(
    r'(?:^|/)store(?:/(?:claudeclaw[^/]*|[^/]*\.db(?:-wal|-shm|-journal)?)?)?/?$', re.I)


def _live_path(word, state, hint=False, rel_live=False, source=False):
    """True when writing `word` as a file would write the live database: one of the live DB files by
    name (claudeclaw.db, -wal, -shm, -journal directly in a live store dir), by inode (a hard link, a
    symlink, any other *.db there), or the store dir itself when `hint` says the operation involves a
    database file (cp into it, mv of it). Other files in the store dir (state json, logs) are the
    app's and the scheduled tasks' own business. When the path cannot be resolved (see
    _candidate_paths) it counts as live when it looks like a database file, when `hint` says the
    operation involves one and the path names a directory, or always with `rel_live`."""
    p = word.text
    if not p:
        return False
    if word.dyn or _has_placeholder(p):
        return bool(_DYN_LIVE_HINT.search(p))
    reals = _candidate_paths(p, state, False)
    if reals is None:
        dirish = os.path.basename(p.rstrip('/')) in ('', '.', '..', 'store')
        return rel_live or (hint and dirish) or _looks_db(p)
    dirs = _store_dirs(state)
    for real in reals:
        if _is_live_inode(real, state, _looks_db(real)):
            return True
        if real in dirs and hint:
            return True
        if source and os.path.isfile(real):
            continue           # an existing file that is not a live inode is a copy, whatever its name
        if os.path.basename(real) in _LIVE_DB_NAMES and (os.path.dirname(real) in dirs or _link_hits(real, state)):
            return True        # with an `ln` in the command a link may lead into the store: go by the name
    return False


def _deny_live_write(what):
    raise Deny('iras az elo store-ba (%s). Egy agens nem irhatja, nem cserelheti es nem linkelheti fajlkent '
               'az elo adatbazist (claudeclaw.db, -wal, -shm) vagy a store konyvtarat. Masolni INNEN valahova '
               '(QA masolat) szabad.' % what[-70:])


def _handle_filewrite(name, args, state):
    """cp / mv / ln / install / rsync / scp / ditto / dd / tee: the TARGET must not be the live store. A
    source in the live store is fine (a QA instance starts from a copy), except for mv (it moves the
    live file away under a running app) and for the hard-link makers (ln, cp -l, rsync --link-dest)."""
    if name == 'dd':
        for a in args:
            if a.text.startswith('of='):
                if _live_path(Word(a.text[3:], a.dyn), state):
                    _deny_live_write('dd of=' + a.text[3:])
        return
    pos = _positional(args, _FW_VALUE_FLAGS.get(name, ()))
    if name in ('tee', 'sponge'):
        for w in pos:
            if _live_path(w, state):
                _deny_live_write(name + ' ' + w.text)
        return
    targets, sources = [], pos
    explicit = None
    if name not in ('rsync', 'scp'):
        for k, a in enumerate(args):
            if a.text in ('-t', '--target-directory') and k + 1 < len(args):
                explicit = args[k + 1]
            elif a.text.startswith('--target-directory='):
                explicit = Word(a.text.split('=', 1)[1])
    if explicit is not None:
        targets = [explicit]
    elif len(pos) >= 2:
        targets, sources = [pos[-1]], pos[:-1]
    # a source that is (or may expand to) a database file, or a whole directory merged into the target
    src_hint = any(_looks_db(w.text) or w.text.endswith('/') or any(c in w.text for c in '*?[')
                   for w in sources)
    for t in targets:
        if _live_path(t, state, src_hint):
            _deny_live_write('%s -> %s' % (name, t.text))
    flags = [a.text for a in args if a.text.startswith('-') and not a.text.startswith('--')]
    if name == 'mv':
        for s in sources:
            if _live_path(s, state, True):
                _deny_live_write('mv av az elo adatbazist: ' + s.text)
    elif name in ('ln', 'link'):
        symbolic = any('s' in f[1:] for f in flags) or any(a.text == '--symbolic' for a in args)
        if not symbolic:
            for s in sources:
                if _live_path(s, state, True, True, source=True):
                    _deny_live_write('hardlink az elo store fajljara: ' + s.text)
    elif name == 'cp':
        if any('l' in f[1:] for f in flags) or any(a.text == '--link' for a in args):
            for s in sources:
                if _live_path(s, state, True, True, source=True):
                    _deny_live_write('cp -l (hardlink) az elo store fajljara: ' + s.text)
    elif name == 'rsync':
        for k, a in enumerate(args):
            val = None
            if a.text == '--link-dest' and k + 1 < len(args):
                val = args[k + 1]
            elif a.text.startswith('--link-dest='):
                val = Word(a.text.split('=', 1)[1])
            if val is not None and _live_path(val, state, True, True, source=True):
                _deny_live_write('rsync --link-dest az elo store-ra: ' + val.text)


_TARGET_WRITERS = frozenset(('rm', 'rmdir', 'unlink', 'shred', 'truncate', 'chmod', 'chown', 'chgrp', 'touch',
                            'sed', 'sort', 'tree', 'curl', 'wget', 'less', 'more'))
_TW_VALUE_FLAGS = {
    'truncate': ('-s', '--size', '-r', '--reference'), 'touch': ('-d', '-t', '-r', '--date', '--reference'),
    'shred': ('-n', '-s', '--iterations', '--size'),
}
# options that name an OUTPUT file: (short letters, long names)
_OUT_OPTS = {
    'sort': ('o', ('--output',)), 'tree': ('o', ()), 'less': ('oO', ('--log-file', '--LOG-FILE')), 'more': ('', ()),
    'curl': ('Dc', ('--output', '--dump-header', '--cookie-jar')) , 'wget': ('Hoa', ('--output-document', '--output-file', '--append-output')),
}
_SED_WRITE = re.compile(r'(?:^|[\s;{}/])[wW]\s*([^\s;}]+)')


def _out_values(name, args):
    """The words that name an output file in the arguments of sort -o, curl -o, wget -O, ..."""
    shorts, longs = _OUT_OPTS[name]
    out = []
    if name == 'curl':
        shorts += 'o'
    if name == 'wget':
        shorts += 'O'
    for k, a in enumerate(args):
        t = a.text
        if t == '--':
            break
        if t.startswith('--'):
            nm = t.split('=', 1)[0]
            if any(_long_abbrev(nm, f) for f in longs):
                if '=' in t:
                    out.append(Word(t.split('=', 1)[1], a.dyn))
                elif k + 1 < len(args):
                    out.append(args[k + 1])
        elif t.startswith('-') and len(t) > 1:
            for idx, ch in enumerate(t[1:], 1):
                if ch in shorts:
                    rest = t[idx + 1:]
                    if rest:
                        out.append(Word(rest, a.dyn))
                    elif k + 1 < len(args):
                        out.append(args[k + 1])
                    break
    return out


def _handle_target_writers(name, args, state):
    """rm / truncate / chmod / chown / touch, sed -i and `w FILE`, sort -o, curl -o, wget -O ...: the file
    they change must not be the live database (or, for rm / chmod / chown, its store directory)."""
    if name in ('rm', 'rmdir', 'unlink', 'shred', 'touch', 'chmod', 'chown', 'chgrp', 'truncate'):
        for w in _positional(args, _TW_VALUE_FLAGS.get(name, ())):
            if _live_path(w, state, name not in ('touch', 'truncate')):
                _deny_live_write('%s %s' % (name, w.text))
        return
    if name == 'sed':
        inplace = any((t.startswith('-') and not t.startswith('--') and 'i' in t[1:]) or
                      (t.startswith('--') and len(t) >= 4 and '--in-place'.startswith(t.split('=', 1)[0]))
                      for t in (a.text for a in args))
        if inplace:
            for w in _positional(args, ('-e', '-f', '-l', '--expression', '--file', '--line-length')):
                if _live_path(w, state):
                    _deny_live_write('sed -i ' + w.text)
        for a in args:
            for m in _SED_WRITE.finditer(a.text):
                if _live_path(Word(m.group(1)), state):
                    _deny_live_write('sed w ' + m.group(1))
        return
    for w in _out_values(name, args):
        if _live_path(w, state):
            _deny_live_write('%s -> %s' % (name, w.text))


SQL_DOT_ANY = re.compile(r'(?m)^[ \t]*\.([A-Za-z]+)([^\n]*)$')
# sqlite3 dot-commands that write a FILE; the shell takes any unambiguous prefix (`.outp`, `.bac`)
_SQL_DOT_FILE_OUT = ('backup', 'save', 'clone', 'output', 'once', 'excel', 'log', 'trace')
_SQL_DOT_TOKEN = re.compile(r"""'(?:[^']|'')*'|"[^"]*"|\S+""")
_SQL_WORD_VACUUM = re.compile(r'(?<![\w$])vacuum(?![\w$])', re.I)
_SQL_WORD_INTO = re.compile(r'into(?![\w$])', re.I)
_SQL_WORD_WRITEFILE = re.compile(r'(?<![\w$])["`\[\']?writefile["`\]\']?(?![\w$])', re.I)
_SQL_WORD_EDIT = re.compile(r'(?<![\w$])edit\s*\(', re.I)
MAX_SQL_FILE_FUNCS = 64


def _sql_skip(text, i):
    """Index of the first character at or after `i` that is neither blank nor inside a comment."""
    n = len(text)
    while i < n:
        if text[i].isspace():
            i += 1
        elif text.startswith('--', i):
            j = text.find('\n', i)
            i = n if j == -1 else j + 1
        elif text.startswith('/*', i):
            j = text.find('*/', i + 2)
            i = n if j == -1 else j + 2
        else:
            break
    return i


def _sql_ident_end(text, i):
    """End of the one SQL name at `i` (bare, "x", [x], `x` or 'x'), -1 when there is none."""
    if i >= len(text):
        return -1
    c = text[i]
    if c in '"`\'' or c == '[':
        j = text.find(']' if c == '[' else c, i + 1)
        return -1 if j == -1 else j + 1
    m = re.compile(r'[A-Za-z_][\w$]*').match(text, i)
    return m.end() if m else -1


def _sql_single_literal(text, i, closers):
    """The value of ONE string literal at `i` that is followed (after blanks and comments) by one of
    `closers` ('' = end of the text), else None: an expression, a `||` join, a parameter, a function
    call, ... is not a path the gate can read."""
    if i >= len(text) or text[i] not in '\'"':
        return None
    q = text[i]
    j = i + 1
    parts = []
    while True:
        k = text.find(q, j)
        if k == -1:
            return None
        parts.append(text[j:k])
        if text.startswith(q, k + 1):          # '' inside the literal
            parts.append(q)
            j = k + 2
            continue
        break
    e = _sql_skip(text, k + 1)
    nxt = text[e:e + 1]
    if nxt not in closers:
        return None
    return ''.join(parts)


_SQL_DOT_LINE = re.compile(r'[ \t]*\.[A-Za-z]')


def _sql_inert_spans(text):
    """(start, end) of every string literal, quoted name and comment in the SQL part of `text` (dot-command
    lines are not SQL and are skipped): a keyword inside one is not a statement. The scan follows the SQLite
    lexer; it is only used to let a NON-literal VACUUM INTO / writefile() / edit() pass when it sits in a
    string, never to hide a literal path."""
    spans = []
    i, n, line_start = 0, len(text), True
    while i < n:
        c = text[i]
        if c == '\n':
            line_start = True
            i += 1
            continue
        if c in ' \t\r':
            i += 1
            continue
        if line_start and _SQL_DOT_LINE.match(text, i):
            j = text.find('\n', i)
            i = n if j == -1 else j
            continue
        line_start = False
        if text.startswith('--', i):
            j = text.find('\n', i)
            j = n if j == -1 else j
            spans.append((i, j))
            i = j
        elif text.startswith('/*', i):
            j = text.find('*/', i + 2)
            j = n if j == -1 else j + 2
            spans.append((i, j))
            i = j
        elif c in '\'"`' or c == '[':
            q = ']' if c == '[' else c
            j = i + 1
            while True:
                k = text.find(q, j)
                if k == -1:
                    j = n
                    break
                if q != ']' and text.startswith(q, k + 1):
                    j = k + 2
                    continue
                j = k + 1
                break
            spans.append((i, j))
            i = j
        else:
            i += 1
    return spans


def _sql_inert(spans, pos):
    for s, e in spans:
        if s <= pos < e:
            return True
    return False


def _sql_file_target(what, target, state, inert=False):
    if target is None:
        if inert:
            return
        raise Deny('sqlite3 %s: a cel nem egyetlen szoveg-literal (kifejezes, osszefuzes, parameter, fuggveny), ezert a '
                   'kapu nem tudja, hova ir: nem engedett.' % what)
    if _live_path(Word(target, '$' in target or '`' in target), state):
        _deny_live_write('sqlite3 %s -> %s' % (what, target))


def _sql_dot_unquote(tok):
    if len(tok) >= 2 and tok[0] == tok[-1] and tok[0] in '\'"':
        return tok[1:-1].replace(tok[0] * 2, tok[0]) if tok[0] == "'" else tok[1:-1]
    return tok


def _inspect_sql_targets(text, state):
    """sqlite3 writes a FILE through `.backup` / `.save` / `.clone`, `.output` / `.once` / `.excel` / `.log` /
    `.trace`, `VACUUM INTO` and the writefile() SQL function: never into the live store, never to a target
    the gate cannot read, and `.output |cmd` / `edit()` run a program."""
    n = 0
    for m in SQL_DOT_ANY.finditer(text):
        nm = m.group(1).lower()
        full = next((f for f in _SQL_DOT_FILE_OUT if f.startswith(nm)), None)
        if full is None:
            continue
        n += 1
        if n > MAX_SQL_FILE_FUNCS:
            raise InspectionLimit('more than %d sqlite3 file dot-commands in one text' % MAX_SQL_FILE_FUNCS)
        toks = _SQL_DOT_TOKEN.findall(m.group(2))
        opts = [t for t in toks if t.startswith('-')]
        names = [_sql_dot_unquote(t) for t in toks if not t.startswith('-')]
        if full in ('backup', 'save', 'clone'):
            targets = names[-1:]                    # .backup ?DB? FILE
        else:
            if any(t.startswith('|') for t in names) or '-e' in opts:
                raise Deny('sqlite3 .%s |parancs / -e: a kimenetet egy program kapja, nem engedett.' % full)
            targets = names[:1]
        for t in targets:
            if _live_path(Word(t, '$' in t or '`' in t), state):
                _deny_live_write('sqlite3 .%s -> %s' % (full, t))
    spans = None
    for m in _SQL_WORD_EDIT.finditer(text):
        spans = _sql_inert_spans(text) if spans is None else spans
        if not _sql_inert(spans, m.start()):
            raise Deny('sqlite3 edit(): egy szerkeszto programot futtat, nem engedett.')
    n = 0
    for m in _SQL_WORD_VACUUM.finditer(text):
        n += 1
        if n > MAX_SQL_FILE_FUNCS:
            raise InspectionLimit('more than %d VACUUM in one text' % MAX_SQL_FILE_FUNCS)
        i = _sql_skip(text, m.end())
        w = _SQL_WORD_INTO.match(text, i)
        if w is None:                               # VACUUM <schema> INTO ...
            e = _sql_ident_end(text, i)
            if e < 0:
                continue
            w = _SQL_WORD_INTO.match(text, _sql_skip(text, e))
            if w is None:
                continue
        lit = _sql_single_literal(text, _sql_skip(text, w.end()), (';', ''))
        if lit is None:
            spans = _sql_inert_spans(text) if spans is None else spans
        _sql_file_target('VACUUM INTO', lit, state, lit is None and _sql_inert(spans, m.start()))
    n = 0
    for m in _SQL_WORD_WRITEFILE.finditer(text):
        i = _sql_skip(text, m.end())
        if text[i:i + 1] != '(':
            continue
        n += 1
        if n > MAX_SQL_FILE_FUNCS:
            raise InspectionLimit('more than %d writefile() in one text' % MAX_SQL_FILE_FUNCS)
        lit = _sql_single_literal(text, _sql_skip(text, i + 1), (',',))
        if lit is None:
            spans = _sql_inert_spans(text) if spans is None else spans
        _sql_file_target('writefile()', lit, state, lit is None and _sql_inert(spans, m.start()))


# ---- any argument that names the live database file ----

# Commands that only READ their file arguments (or print them as text). Everything else that is handed the
# live database file as an argument is refused: that one rule covers tar -x, unzip, gzip, zip -m, xz, open, ...
_LIVE_READONLY = frozenset((
    'cat', 'head', 'tail', 'wc', 'stat', 'ls', 'file', 'du', 'df', 'strings', 'xxd', 'hexdump', 'od', 'nl',
    'cut', 'tr', 'uniq', 'column', 'fold', 'rev', 'jq', 'yq',
    'sha256sum', 'sha1sum', 'sha512sum', 'shasum', 'md5', 'md5sum', 'b2sum', 'cksum', 'sum',
    'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'diff', 'cmp',
    'echo', 'printf', 'test', '[', '[[', 'readlink', 'realpath', 'basename', 'dirname', 'type', 'which', 'whereis',
    'lsof', 'fuser', 'ps', 'pgrep', 'pkill', 'kill', 'mdls', 'bat', 'cd', 'pushd',
))
# handled by their own rules: the file writers, the target writers, git
_LIVE_ARG_SKIP = frozenset(_FILE_WRITERS) | _TARGET_WRITERS | frozenset(('git',))


_DYN_LIVE_FILE_HINT = re.compile(r'(?:^|/)store/(?:claudeclaw[^/]*|[^/]*\.db(?:-wal|-shm|-journal)?)$', re.I)


def _arg_candidates(word):
    """The path texts one argument word can carry: the word, the value of `--opt=VALUE` / `of=VALUE`, the
    text glued to a short option (`-oPATH`)."""
    t = word.text
    if not t or t == '-' or len(t) > 4096:
        return []
    out = []
    if t.startswith('-'):
        if '=' in t:
            out.append(t.split('=', 1)[1])
        elif not t.startswith('--') and len(t) > 2:
            out.append(t[2:])
    else:
        out.append(t)
        if '=' in t:
            out.append(t.split('=', 1)[1])
    return out


def _arg_is_live(cand, dyn, state):
    if not cand:
        return False
    if dyn or _has_placeholder(cand):
        return bool(_DYN_LIVE_FILE_HINT.search(cand))   # only a path that ENDS in store/<db file>; a dir is no file
    if _candidate_paths(cand, state, False) is None:
        # the directory is not knowable: only the unmistakable live file NAME counts
        return os.path.basename(cand.rstrip('/')) in _LIVE_DB_NAMES
    return _live_path(Word(cand), state)


def _join_word(base, member):
    """`member` (an archive member name) as extracted under the directory word `base` (None = the cwd)."""
    if base is None:
        return member
    if base.dyn or _has_placeholder(base.text):
        return None
    return Word(os.path.join(base.text, member.text), member.dyn)


_TAR_MODES = (('--create', 'c'), ('--extract', 'x'), ('--get', 'x'), ('--list', 't'), ('--append', 'r'),
              ('--update', 'u'), ('--diff', 'd'), ('--compare', 'd'))


def _live_tar(args, state):
    """tar: the archive it WRITES (-c / -r / -u), the directory it extracts into (-C) and the members it
    extracts by name must not be the live database. -t / --list and reading files into an archive are fine."""
    modes, files, dirs, members, skip = set(), [], [], [], set()
    n = len(args)
    for idx, a in enumerate(args):
        if idx in skip:
            continue
        t = a.text
        if t == '--':
            members.extend(args[idx + 1:])
            break
        if t.startswith('--'):
            nm, eq, val = t.partition('=')
            for full, md in _TAR_MODES:
                if len(nm) >= 4 and full.startswith(nm):
                    modes.add(md)
            for full, bag in (('--file', files), ('--directory', dirs)):
                if len(nm) >= 4 and full.startswith(nm):
                    if eq:
                        bag.append(Word(val, a.dyn))
                    elif idx + 1 < n:
                        bag.append(args[idx + 1])
                        skip.add(idx + 1)
            continue
        old = idx == 0 and re.fullmatch(r'[A-Za-z]+', t) is not None
        if (t.startswith('-') and len(t) > 1) or old:
            pending = []
            bundle = t.lstrip('-')
            for j, ch in enumerate(bundle):
                if ch in 'cxtruAd':
                    modes.add(ch)
                if ch in 'fC':
                    bag = files if ch == 'f' else dirs
                    rest = bundle[j + 1:]
                    if rest and t.startswith('-'):      # -fFILE / -CDIR
                        bag.append(Word(rest, a.dyn))
                        break
                    pending.append(bag)
            for k, bag in enumerate(pending):
                if idx + 1 + k < n:
                    bag.append(args[idx + 1 + k])
                    skip.add(idx + 1 + k)
            continue
        members.append(a)
    if modes & set('cru'):
        for f in files:
            if _live_path(f, state):
                _deny_live_write('tar archive -> ' + f.text)
    if 'x' in modes:
        for d in dirs:
            if _live_path(d, state, True):
                _deny_live_write('tar -x -C ' + d.text)
        for m in members:
            w = _join_word(dirs[-1] if dirs else None, m)
            if w is not None and _live_path(w, state):
                _deny_live_write('tar -x ' + m.text)


def _live_unzip(args, state):
    """unzip: the -d directory and the members named on the command line must not be the live database."""
    dirs, listing, skip = [], False, set()
    for idx, a in enumerate(args):
        t = a.text
        if idx in skip or t == '--' or not t.startswith('-') or t.startswith('--') or len(t) < 2:
            continue
        for j, ch in enumerate(t[1:], 1):
            if ch == 'd':
                rest = t[j + 1:]
                if rest:
                    dirs.append(Word(rest, a.dyn))
                elif idx + 1 < len(args):
                    dirs.append(args[idx + 1])
                    skip.add(idx + 1)
                break
            if ch in 'xPn':
                break
            if ch in 'ltvzZpc':
                listing = True
    if listing:
        return
    for d in dirs:
        if _live_path(d, state, True):
            _deny_live_write('unzip -d ' + d.text)
    pos = _positional(args, ('-d', '-x', '-P', '-n'))
    for m in pos[1:]:
        w = _join_word(dirs[-1] if dirs else None, m)
        if w is not None and _live_path(w, state):
            _deny_live_write('unzip ' + m.text)


def _live_cpio_pax(name, args, seg, state):
    """cpio -p / pax -rw copy files (with -l: as HARD LINKS) and cpio -o / pax -w write an archive: the
    destination, the archive file and the linked sources must not be the live database."""
    values = 'FIOHRCED' if name == 'cpio' else 'fsxbopTUGE'
    letters, filevals, skip = set(), [], set()
    n = len(args)
    for idx, a in enumerate(args):
        if idx in skip:
            continue
        t = a.text
        if t.startswith('--'):
            nm, eq, val = t.partition('=')
            if nm == '--link':
                letters.add('l')
            elif nm == '--file' and eq:
                filevals.append(Word(val, a.dyn))
            continue
        if t.startswith('-') and len(t) > 1:
            for j, ch in enumerate(t[1:], 1):
                if ch in values:
                    v = t[j + 1:]
                    if not v and idx + 1 < n:
                        v = args[idx + 1].text
                        skip.add(idx + 1)
                    if ch in 'fFOI' and v:
                        filevals.append(Word(v, a.dyn))
                    break
                letters.add(ch)
    pos = _positional(args, tuple('-' + c for c in values))
    link = 'l' in letters
    if name == 'pax':
        copy = 'r' in letters and 'w' in letters
        if 'w' in letters and 'r' not in letters:
            for f in filevals:
                if _live_path(f, state):
                    _deny_live_write('pax -w -f ' + f.text)
        if copy and pos:
            if _live_path(pos[-1], state, True):
                _deny_live_write('pax -rw -> ' + pos[-1].text)
            if link:
                for s in pos[:-1]:
                    if _live_path(s, state, True, True, source=True):
                        _deny_live_write('pax -rw -l (hardlink) az elo store fajljara: ' + s.text)
        return
    if 'o' in letters:
        for f in filevals:
            if _live_path(f, state):
                _deny_live_write('cpio -o -> ' + f.text)
    if 'p' in letters:
        if pos and _live_path(pos[-1], state, True):
            _deny_live_write('cpio -p -> ' + pos[-1].text)
        if link:
            prev = seg.prev if seg is not None else None
            pn, _c, pa, _v = resolve_call(prev.words) if prev is not None and prev.words else (None, None, [], set())
            if pn not in ('echo', 'printf', 'ls', 'find'):
                raise Deny('cpio -p -l (hardlink): a linkelt fajlok listajat a kapu nem latja, ezert nem engedett.')
            for s in pa:
                if _live_path(s, state, True, True, source=True):
                    _deny_live_write('cpio -p -l (hardlink) az elo store fajljara: ' + s.text)


def _handle_live_args(name, args, seg, state):
    """One rule for every command not handled above: an argument word that names a live database file
    (claudeclaw.db, -wal, -shm, -journal, or the same inode under another name) is refused unless the
    command only reads it (_LIVE_READONLY). The store DIRECTORY alone is not a file and passes."""
    if name in _LIVE_ARG_SKIP or name in _LIVE_READONLY or name in state.funcs:
        return                  # (a function of the script itself: its body is in the text and was looked at)
    if name in ('tar', 'bsdtar', 'gtar', 'gnutar'):
        _live_tar(args, state)
        return
    if name == 'unzip':
        _live_unzip(args, state)
        return
    if name in ('cpio', 'pax'):
        _live_cpio_pax(name, args, seg, state)
        return
    for w in args:
        for cand in _arg_candidates(w):
            _charge(state, len(cand))
            if _arg_is_live(cand, w.dyn, state):
                _deny_live_write('%s %s' % (name[:20], w.text))


# ---- generic fallback: a command the gate has no handler for may still carry the payload ----

_GENERIC_EXEMPT = frozenset((
    # print / search / compare text; they never run their arguments
    'echo', 'printf', 'cat', 'head', 'tail', 'wc', 'uniq', 'cut', 'tr',
    'grep', 'egrep', 'fgrep', 'diff', 'cmp', 'jq', 'yq', 'column', 'fold', 'nl', 'rev',
    'test', '[', '[[', 'true', 'false', ':', 'ls', 'tree', 'stat', 'file', 'du', 'df', 'basename', 'dirname',
    'realpath', 'readlink', 'date', 'pwd', 'which', 'type', 'whereis', 'sleep', 'hostname', 'uname',
    'whoami', 'id', 'printenv', 'wait', 'exit', 'return', 'read', 'set', 'unset', 'export', 'declare',
    'readonly', 'local', 'typeset', 'cd', 'pushd', 'popd', 'alias', 'history', 'help',
    # shell constructs whose word list is data for the loop / case, not a command
    'for', 'case', 'select', 'in', 'function',
    # file writers that never execute their arguments (their targets were already looked at:
    # _handle_filewrite for cp / mv / ln / ..., _handle_target_writers for rm / truncate / chmod / ...)
    'cp', 'mv', 'ln', 'link', 'install', 'dd', 'tee', 'ditto', 'scp', 'sponge', 'mkdir', 'touch', 'rm', 'rmdir',
    'chmod', 'chown', 'truncate',
    # their DATA payload is prose or JSON, not a command
    'curl', 'http', 'https',
    # test / lint / format runners (reached through npx too)
    'vitest', 'jest', 'tsc', 'eslint', 'prettier', 'shellcheck', 'mocha', 'playwright',
    'pbcopy', 'pbpaste', 'say', 'shasum', 'sha256sum', 'md5', 'md5sum',
    'kill', 'pkill', 'pgrep', 'ps', 'lsof',
))
# Tools that can run a command through one of their options (a pager, a pre-processor, a compressor,
# an alias, an extension) and so are exempt from the generic scan ONLY when no such option is there.
# sed (the `e` command, `s///e`) and open are not exempt at all.
_GH_DATA_SUBS = frozenset(('pr', 'issue', 'release', 'run', 'search', 'label', 'repo', 'workflow', 'status',
                           'mr', 'ci', 'pipeline'))


def _cond_exempt(name, args):
    texts = [a.text for a in args]
    if name == 'rg':
        return not any(re.match(r'--(?:pre|hostname-bin)', t) for t in texts)
    if name in ('ag', 'ack'):
        return not any(t.startswith('--pag') for t in texts)
    if name == 'sort':
        return not any(t.startswith('--co') for t in texts)
    if name in ('less', 'more'):
        for t in texts:
            if t[:1] in ('+', '!'):
                return False
            if t.startswith('-') and not re.fullmatch(r'-[NRSiIFXrnqsEMmw0-9]+', t):
                return False
        return True
    if name == 'man':
        for t in texts:
            if t.startswith('-') and not re.fullmatch(r'-(?:[akfwWhV]+|-(?:all|apropos|whatis|where|help|version))', t):
                return False
        return True
    if name in ('gh', 'glab'):
        sub = next((t for t in texts if not t.startswith('-')), '')
        return sub in _GH_DATA_SUBS
    if name == 'wget':
        return not any(re.match(r'-[A-Za-z]*e|--ex|--use-a', t) for t in texts)
    return False


# git sub-commands whose arguments are messages, refs and paths. The options BEFORE the sub-command
# (`git -c alias.x=!cmd`, `-c core.pager=cmd`, `-c core.sshCommand=cmd`) are always looked at.
_GIT_SAFE_SUBS = frozenset((
    'log', 'grep', 'show', 'diff', 'blame', 'commit', 'add', 'status', 'stash', 'tag', 'branch', 'merge',
    'revert', 'cherry-pick', 'notes', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'cat-file',
    'show-ref', 'describe', 'shortlog', 'reflog', 'checkout', 'switch', 'restore', 'reset', 'apply',
    'diff-tree', 'diff-index', 'name-rev', 'for-each-ref', 'check-ignore', 'clean', 'rm', 'mv',
))
_GIT_GLOBAL_VALUE_FLAGS = ('-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix',
                           '--config-env', '--exec-path')

_RUNNERS = r'(?:npm|pnpm|yarnpkg|yarn|npx|pnpx|tsx|ts-node|node|nodejs|bun|bunx|deno|vite-node|corepack)'
# The CLI named the way it is RUN, inside an argument that is itself a command string.
GENERIC_RUNNER_MARKER = re.compile(
    _RUNNERS + r'\b[^\n]{0,80}?(?:dashboard[-_]user|security[-_]reset|agent[-_]tokens|dashboard[-_]url|remote[-_]access[-_]enroll|remote[-_]enroll)(?![\w-])')
GENERIC_PATH_MARKER = re.compile(
    r'(?<![\w./-])(?:\./|/)[\w./-]*(?:dashboard-user|security-reset|agent-tokens|dashboard-url|remote-access-enroll|remote-enroll)(?![\w-])')


# A CLI name can be the last word of a command that stands inside another language: what closes the wrapper then sticks to
# it (`system("npm run x")`, `stuff "npm run x\n"`, the sed `s/^/npm run x/e`). After the name (and its extension): a quote,
# bracket, escape or comma, or a sed delimiter with flags that execute.
_NAME_CLOSED = re.compile(
    r'(?:\.[cm]?[jt]sx?|\.sh)?(?:(?=["\'`\\)\]},])|(?=[/#@!%][0-9gpiImM]{0,4}e[0-9gpiImM]{0,4}(?![\w./-])))')
_SCREEN_ENTER = re.compile(r'\\(?:n|r|012|015)|\^M|\^J')
# an argument without whitespace can still hold code: a quoted or parenthesized string, or an editor's `!command`
_HOLDS_CODE = re.compile(r'["\'`()]|^!')


def _git_args_to_scan(args):
    """git: all arguments, except the ones after a message/ref/path sub-command."""
    i = 0
    while i < len(args):
        t = args[i].text
        if t == '--':
            return list(args)
        if t.startswith('-'):
            i += 2 if t in _GIT_GLOBAL_VALUE_FLAGS else 1
            continue
        if t in _GIT_SAFE_SUBS:
            return list(args[:i])
        return list(args)
    return list(args)


_GIT_EXEC_LONG = ('--open-files-in-pager', '--ext-diff', '--exec')


def _long_abbrev(name, full):
    """git takes an unambiguous prefix of a long option: `--ext`, `--open-files`, `--out=...`."""
    return len(name) >= 4 and full.startswith(name)


def _git_post_sub_checks(args, state):
    """The arguments after a message/ref/path sub-command are not text-scanned, but a few options of
    those sub-commands run a program (a pager, an external diff) or write a file (--output)."""
    i = 0
    while i < len(args):
        t = args[i].text
        if t == '--':
            return
        if t.startswith('-'):
            i += 2 if t in _GIT_GLOBAL_VALUE_FLAGS else 1
            continue
        break
    else:
        return
    sub = args[i].text
    if sub not in _GIT_SAFE_SUBS:
        return
    rest = args[i + 1:]
    for k, a in enumerate(rest):
        t = a.text
        if t == '--':
            break
        if t.startswith('--'):
            name = t.split('=', 1)[0]
            if any(_long_abbrev(name, f) for f in _GIT_EXEC_LONG):
                raise Deny('git %s %s: az opcio kulso parancsot (pager, kulso diff, exec) futtat, ezert nem engedett.'
                           % (sub[:20], name[:30]))
            if _long_abbrev(name, '--output'):
                val = Word(t.split('=', 1)[1], a.dyn) if '=' in t else (rest[k + 1] if k + 1 < len(rest) else None)
                if val is not None and _live_path(val, state):
                    _deny_live_write('git --output ' + val.text)
        elif sub == 'grep' and t.startswith('-O'):
            raise Deny('git grep -O: a talalatokat egy megadott paranccsal nyitja meg, ezert nem engedett.')


def _charge(state, n):
    state.budget.chars += n
    if state.budget.chars > MAX_WORK_CHARS:
        raise InspectionLimit('the total text to inspect is above %d characters' % MAX_WORK_CHARS)


def _follow_markers(text, markers, state, depth):
    """Run the part of `text` that starts at a CLI invocation shape as a command of its own."""
    n = 0
    for rx in markers:
        for m in rx.finditer(text):
            n += 1
            if n > MAX_GENERIC_MARKERS:
                raise InspectionLimit('more than %d command shapes in one argument' % MAX_GENERIC_MARKERS)
            check_command(text[m.start():], state, depth + 1)
            closed = _NAME_CLOSED.match(text, m.end())
            if closed:      # the same command cut where the wrapper closes it: every CLI's own rule reads it, no argument
                check_command(text[m.start():closed.end()], state, depth + 1)


def _generic_fallback(name, args, seg, state, depth):
    if name in _GENERIC_EXEMPT or _cond_exempt(name, args):
        return
    scan = list(args)
    if name == 'git':
        _git_post_sub_checks(args, state)
        scan = _git_args_to_scan(args)
    for w in scan:
        for alt in w.alts:
            if re.search(r'\s', alt) or _HOLDS_CODE.search(alt):   # a command string handed over as one argument
                _charge(state, len(alt))
                _follow_markers(alt, (GENERIC_RUNNER_MARKER, GENERIC_PATH_MARKER), state, depth)
    texts = [' '.join(w.text for w in scan)]
    if seg is not None:
        texts.extend(b for b, _q in seg.heredocs)
        texts.extend(seg.herestr)
    for t in texts:
        _charge(state, len(t))
        if '--password-stdin' in t and name not in _LOGIN_OK and not state.isolated_cli:
            raise Deny('--password-stdin egy olyan parancs argumentumaban, amit a kapu nem ismer: jelszot csak a '
                       'tulajdonos ad meg, agens nem.')
        hit = _sql_write_summary(t)
        if hit:
            raise Deny('iras a hitelesito tablakra (%s) egy olyan parancs argumentumaban vagy bemenetebol, amit a '
                       'kapu nem ismer (%s). Ha csak szoveg, echo/cat/grep-pel jelenitsd meg.' % (hit, name[:30]))
        _follow_markers(t, (GENERIC_RUNNER_MARKER,), state, depth)


def check_words(words, seg, state, depth):
    """Apply every rule to ONE command given as words (already past keywords)."""
    name, cmdword, args, via = resolve_call(words)
    if name is None:
        return
    state.isolated_cli = _isolated_store(seg, words, cmdword, state) and not _pg_voids_isolation(seg, words, state)
    # --password-stdin anywhere (rule 2), whatever the command and wrapper
    if (any(a.text == '--password-stdin' for a in args) and name not in _LOGIN_OK
            and not state.isolated_cli):
        raise Deny('--password-stdin: jelszot csak a tulajdonos ad meg, agens nem.')
    if name == 'env-S':
        if args and _unreadable_command(args[0]):
            raise Deny('env -S futasidoben kepzett parancssal: a kapu nem tudja eldonteni, mit futtat, ezert nem '
                       'engedi at. Ird ki a parancsot szo szerint.')
        for alt in (args[0].alts if args else []):
            check_command(alt, state, depth + 1)
        return
    if name in ('su-c', 'script-c'):
        for alt in (args[0].alts if args else []):
            check_command(alt, state, depth + 1)
        return
    if name in ('eval',):
        joined = ' '.join(a.text for a in args)
        if seg is not None and any(re.search(r'\b(?:%s)\b' % '|'.join(_DECODERS), s) for s in seg.subs):
            raise Deny('eval egy dekodolt (base64/xxd/openssl/...) kimenettel: nem ellenorizheto.')
        check_command(joined, state, depth + 1)
        return
    if name in ('source', '.'):
        if args and args[0].text == '--':         # `source -- FILE`: the option separator is no script word
            args = args[1:]
        if args and args[0].text == _PROCSUB:       # source <(echo "npm run x"): the printed text is the script
            for t in _procsub_texts(seg or Seg(), state):
                check_shell_script(t, state, depth)
            return
        if args and _is_stdin_word(args[0].text):   # source /dev/stdin <<< "npm run x": the standard input is the script
            for t in _stdin_texts(seg or Seg(), state):
                check_shell_script(t, state, depth)
            return
        if args:
            txt = _read_text_file(args[0].text, state)
            if txt is not None:
                check_shell_script(txt, state, depth)
        return
    if name in ('xargs', 'parallel') or 'xargs' in via:
        # `echo dashboard-user | xargs npm run`: the producer's words become arguments of the command
        if seg is not None and seg.prev is not None:
            pn, _pc, pa, _pv = resolve_call(seg.prev.words)
            if pn in ('echo', 'printf'):
                fed = [a for a in pa if not a.text.startswith('-')]
                if any('{}' in a.text for a in args):          # xargs -I{} : the producer replaces {}
                    joined = ' '.join(a.text for a in fed)
                    args = [Word(a.text.replace('{}', joined), a.dyn) if '{}' in a.text else a for a in args]
                else:
                    args = list(args) + fed
    if name in _PKG_RUNNERS and via & {'xargs', 'parallel'} and _input_names_target(name, args, words):
        raise Deny('%s az xargs / parallel bemenetebol kapna a celnevet: a kapu nem tudja eldonteni, mit futtat '
                   '(dashboard-user / agent-tokens is lehet), ezert nem engedi at. Ird a parancsba szo szerint.' % name)
    if name in _SHELLS:
        if seg is not None and any(re.search(r'\b(?:%s)\b' % '|'.join(_DECODERS), s) for s in seg.subs):
            raise Deny('shell -c dekodolt (base64/xxd/openssl/...) kimenettel: nem ellenorizheto.')
        _handle_shell(name, args, seg or Seg(), state, depth)
        return
    if _PY.match(name):
        _handle_interp(name, args, seg or Seg(), state, depth, 'python')
        return
    if name in _NODEISH or _NODE_VERSIONED.match(name):
        _handle_node(name, args, seg or Seg(), state, depth)
        if name in ('bun',):
            _handle_npm_like(name, args, seg or Seg(), state, depth)
        return
    if name in _SCRIPT_LANGS:
        _handle_interp(name, args, seg or Seg(), state, depth,
                       'osascript' if name == 'osascript' else name)
        return
    if name in ('npm', 'pnpm', 'yarn', 'yarnpkg', 'npx', 'pnpx', 'bunx', 'corepack'):
        _handle_npm_like(name, args, seg or Seg(), state, depth)
        return
    if name in _SQL_CLIENTS:
        _handle_sql_client(name, args, seg or Seg(), state, depth)
        return
    if name == 'find':
        _handle_find(args, seg, state, depth)
        return
    if name in ('tmux', 'screen'):
        if name == 'tmux':
            _handle_tmux(args, state, depth)
            _tmux_stdin_scan(args, seg, state, depth)
        if name == 'screen':
            _handle_screen(args, seg or Seg(), state, depth)
            for k, a in enumerate(args):
                if a.text == 'stuff' and k + 1 < len(args):
                    typed = args[k + 1].text
                    check_command(typed, state, depth + 1)
                    # screen reads these spellings as the Enter key: left in, they stick to the last word of the command
                    entered = _SCREEN_ENTER.sub('\n', typed)
                    if entered != typed:
                        check_command(entered, state, depth + 1)
        return
    if name in ('ssh', 'mosh'):
        _handle_ssh(args, seg, state, depth)
        return
    if name in _FILE_WRITERS:
        _handle_filewrite(name, args, state)
    if name in _TARGET_WRITERS:
        _handle_target_writers(name, args, state)
    _handle_live_args(name, args, seg, state)
    # a direct execution of the CLI or of a shell script by path: ./scripts/dashboard-user.ts, x.sh
    for alt in cmdword.alts:
        # the name as typed, and the name of what an existing link points to (`./w.ts` made by `ln -s scripts/... w.ts`)
        linked = _link_stem(alt, state)
        kind = _is_cli_name(_script_stem(alt)) or (_is_cli_name(linked) if linked is not None else None)
        if kind:
            _cli_decision(_after_cli(args), state, (kind,))
            return
        if (_script_stem(alt) == CLI_RUNNER_STEM or linked == CLI_RUNNER_STEM) and args:      # ./scripts/with-config.ts agent-tokens issue
            target = args[0]
            if target.dyn or target.stale:
                raise Deny('with-config.ts futasidoben kepzett script-nevvel: a kapu nem tudja eldonteni, hogy '
                           'az agent-tokens / dashboard-user-e, ezert nem engedi at.')
            kinds = _word_hits_cli(target, state)
            if kinds:
                _cli_decision(_after_cli(args[1:]), state, kinds)
                return
        if '/' in alt and alt.lower().endswith(('.sh', '.bash')):
            txt = _read_text_file(alt, state)
            if txt is not None:
                check_shell_script(txt, state, depth)
            return
    _generic_fallback(name, args, seg, state, depth)


def check_command(cmd, state, depth=0):
    if depth > MAX_NEST:
        raise InspectionLimit('nesting deeper than %d levels' % MAX_NEST)
    state.budget.calls += 1
    if state.budget.calls > MAX_CALLS:
        raise InspectionLimit('more than %d nested inspections' % MAX_CALLS)
    if len(cmd) > MAX_CMD_CHARS:
        raise InspectionLimit('the text is %d characters, the limit is %d' % (len(cmd), MAX_CMD_CHARS))
    segs = lex(cmd, state)
    _note_dir_changes(segs, state)       # a directory change ANYWHERE in the text matters for every path
    for seg in segs:
        for w in seg.out_files:
            if _live_path(w, state):
                _deny_live_write('atiranyitas: ' + w.text)
        for body in seg.subs:
            check_command(body, state, depth + 1)
        for body, quoted in seg.heredocs:
            if not quoted:       # an unquoted heredoc expands $(...) and backticks even into a data file
                for m in re.finditer(r'\$\(([^()]*)\)|`([^`]*)`', body):
                    check_command(m.group(1) or m.group(2) or '', state, depth + 1)
        if seg.words:
            check_words(seg.words, seg, state, depth)


# --------------------------------------------------------------------------------------
# entry point
# --------------------------------------------------------------------------------------

def _timeout(_signum, _frame):
    sys.stderr.write('AUTH-ADMIN-KAPU: a vizsgalat nem fert bele az idokeretbe, ezert BLOKKOL.\n')
    os._exit(2)


def inspect(cmd, cwd=''):
    """Raises Deny / InspectionLimit; returns None when the command is clean."""
    state = State(cwd)
    check_command(cmd, state, 0)


def main():
    limit = HARD_TIMEOUT_S
    try:   # the env override can only make the alarm SHORTER (tests); never longer
        limit = max(1, min(HARD_TIMEOUT_S, int(os.environ.get('AUTH_ADMIN_GATE_TIMEOUT_S', HARD_TIMEOUT_S))))
    except ValueError:
        pass
    try:
        signal.signal(signal.SIGALRM, _timeout)
        signal.alarm(limit)
    except Exception:
        pass
    raw = sys.stdin.read(MAX_EVENT_CHARS + 1)
    if len(raw) > MAX_EVENT_CHARS:
        sys.stderr.write('AUTH-ADMIN-KAPU: a bemenet tul nagy a vizsgalathoz, ezert BLOKKOL.\n')
        sys.exit(2)
    try:
        ev = json.loads(raw)
        if not isinstance(ev, dict):
            raise ValueError('not an object')
    except Exception:
        sys.stderr.write('AUTH-ADMIN-KAPU: a bemenet nem olvashato, ezert BLOKKOL.\n')
        sys.exit(2)
    tool = ev.get('tool_name') or ''
    if tool != 'Bash':
        sys.exit(0)
    _EVENT['session_id'] = ev.get('session_id')   # only a Bash call can reach block(), so only it needs the session
    inp = ev.get('tool_input') or {}
    cwd = str(ev.get('cwd') or '')
    cmd = inp.get('command') if isinstance(inp, dict) else None
    if not isinstance(cmd, str):
        sys.stderr.write('AUTH-ADMIN-KAPU: a Bash parancs nem olvashato, ezert BLOKKOL.\n')
        sys.exit(2)
    try:
        inspect(cmd, cwd)
    except Deny as d:
        block(d.reason, cwd)
    except Opaque:
        block('Dekodolt (base64/xxd/openssl/gunzip/...) tartalom shellbe vagy interpreterbe: a dekodolt szoveg '
              'nem ellenorizheto, ezert nem engedett.', cwd)
    except InspectionLimit as exc:
        block('Tul nagy / tul melyen agyazott parancs, nem vizsgalhato az idokereten belul (%s), ezert '
              'nem engedi at a kapu.' % exc, cwd)
    except RecursionError:
        block('Tul melyen agyazott parancs, nem vizsgalhato, ezert nem engedi at a kapu.', cwd)
    except SystemExit:
        raise
    except BaseException as exc:  # a broken gate must never become a permissive one
        sys.stderr.write('AUTH-ADMIN-KAPU: a kapu maga hibara futott (%s: %s), ezert BLOKKOL. Ez a '
                         'kapu hibaja, nem a tied.\n' % (type(exc).__name__, exc))
        sys.exit(2)
    sys.exit(0)


if __name__ == '__main__':
    # OTel H5b: count this run's outcome after the verdict (best effort, never changes it; see
    # gate_audit_lib.py). A missing or broken audit module leaves the gate exactly as it was.
    try:
        from gate_audit_lib import audited
    except Exception:  # noqa: BLE001
        audited = None
    if audited is None:
        main()
    else:
        audited('auth-admin-gate', main)
