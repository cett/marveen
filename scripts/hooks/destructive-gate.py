#!/usr/bin/env python3
"""destructive-gate.py -- PreToolUse gate for genuinely irreversible operations.

Adapted from upstream code, credited in ATTRIBUTIONS.md (scaffold decision D1: a new,
separate file mirroring upstream's own structure, NOT merged into
post-tool-injection-gate.py -- that hook scans tool OUTPUT for injection
markers; this one scans tool INPUT before it runs, for a short, deliberately
narrow list of operations no agent should decide on its own).

WHY IT'S A SEPARATE GATE FROM settings.json's deny list: a deny list is
disabled entirely under `--dangerously-skip-permissions`, which several fleet
agents run under for day-to-day work (the fleet moved to permissive mode
because an allowlist can never be complete, and false permission-prompts on
trivial commands were costing more than they protected). A HOOK runs
regardless of permission mode. So what is genuinely non-negotiable belongs
here, not on the deny list -- the deny list is decoration in permissive mode,
this hook is not.

CONTEXT-SENSITIVE SCANNING (ported from upstream's own measured fix): a naive
full-text pattern match on the raw command string measured 28.4% false
positives among upstream's blocks (heredoc bodies, quoted string literals,
and shell comments containing a banned word without ever executing it) --
three of those false positives hit upstream's own measurement work while
documenting the problem. The fix here is NOT to relax the rules (a "warn
instead of block" direction was explicitly rejected upstream), only to
change WHERE the scanner looks:
  1. shell/code comment lines never run -> excluded from the scan;
  2. a heredoc body written to a FILE (`cat > f <<EOF`) never runs -> excluded;
  3. a heredoc body handed to an INTERPRETER (`python3 - <<PY`) DOES run ->
     stays in scope (two real credential-file reads in upstream's own corpus
     lived in exactly this shape; a naive "skip all heredocs" rule would have
     let both through);
  4. a quoted string containing whitespace is prose/data (a message body, a
     JSON payload, a regex, a test case), not a path -> excluded. A quoted
     string WITHOUT whitespace can still be a path -> stays in scope;
  5. segment-splitting and command-name detection are quote-aware, so a `|`
     or `;` inside a quoted grep pattern never opens a fake new segment.

KNOWN, ACCEPTED LIMIT: a path containing a space inside quotes is not caught
by the Bash branch (the file-tool branch -- Read/Edit/Write/NotebookEdit --
has none of this ambiguity and catches it directly).

QUOTED SPANS (how the text is read): the gate reads quotes the way the shell does, so what a quote hides is
exactly what the shell does not run. An ANSI-C string `$'...'` ends at the first quote no backslash escapes
(`\'` does not close it; a plain single quote has no escapes), `$$` is the process id and opens nothing, and a
`${ ... }` word ends at its closing brace, not at the first `)` in it (shell_subst.py reads the word as a frame
of its own). A string with no closing quote is refused by the shell; the gate reads the text after it as code,
never as data. Every reader is one pass over the text, so a hostile command costs time linear in its length.
KNOWN LIMITS that stay (same parked class, now named): a command NAME the shell only builds at run time is not
read, because the gate judges text, not values (`n=rm; $n x`, `$(printf r%s m) x`, a shell whose name is a
variable `$S -c ...`). The names that need an EXPANSION of the word pass the same way, on develop and here (nothing
of it is new): `r${x}m x` (an empty parameter in the middle of the name), `rm${IFS}x` (the shell splits the word at the
IFS), `$e rm x` (an empty expansion in front of the name), and a name built from variables (`a=r; b=m; $a$b x`). Every one
runs the banned command; the gate would have to expand the word the way the shell does, which is a separate decision (the
text-level reading stays).
QUOTED command names are read: an ANSI-C string `$'rm'`, `$'\\x72m'`, `$'\\162m'`, `$'\\u0072m'`, `$'rm\\0zz'` (a NUL ends it)
and a locale string `$"rm"` are WORDS the shell builds from text alone, so `_tokens` decodes them (`_ansi_c_decode`, bash's
own rules, the brace form `$'\\x{72}m'` included, compared with bash byte for byte in the tests) and the name is compared as
the shell reads it. The text of such
a string handed to a shell (`bash -c $'...'`, `bash <<< $'...'`) is the script, as it is for plain quotes. A command name is also read
differently by the e-mail gate: its own JS tokenizer (`scripts/email-send-gate.mjs`, the send classifier) reads a
`$'..'` string as a plain single quote, so `echo $'a\'b'; sendmail x` shows the classifier a quote that never closes
where the shell runs the `sendmail`. That class (P1) was left out of the quoted-span fix for the shared reader and is
parked, not closed here.

The command string of a shell is read by ONE function (_shell_invocation), the way the shell reads its options: `bash -lc 'X'`,
`sh -ec 'X'`, `bash -x -c 'X'`, `bash --norc -c 'X'`, `bash -c -- 'X'`, `bash -o pipefail -c 'X'`, `bash 2>/dev/null -c 'X'`
(measured on bash 5.3, bash 3.2, zsh, sh, dash and ksh93; the rules are in the comment above the function). A script FILE
(`bash script.sh`, `bash -- -c`) is not a command string and stays unread, so does the standard input (`echo X | bash`, parked).
macOS ksh runs its first operand as a command line, `-c` or not, and is read that way. The older plain `-c` reading stays next
to it and only adds.

REDIRECTIONS IN FRONT OF THE COMMAND NAME are skipped (_skip_redirects, in command_index): the shell takes `2>/dev/null rm x`,
`>f rm x`, `<<< a rm x`, `3>&1 rm x`, `A=1 2>f rm x`, `env 2>f rm x` out before it looks for the command, and the command
is `rm`. The clobbering `>|f rm x` is no pipe: the segment cutter leaves a `|` that follows a `>` alone (`>||` is cut at the
`||`). Same operator reading as the options of a shell (_SHELL_REDIRECT); a word that STARTS inside a quote (_QWord) is text and
no redirection.

THE WORDS IN FRONT OF THE NAME ARE READ AS ONE WORD EACH: a blank inside a quote, after a backslash (`>f\\ g`), inside a `${ }` word
(`x=${y:-a b}`, _param_spans) or inside a `$( )` does not end the word. `>'f g' rm x`, `>f\\ g rm x`, `{v}>"f g" rm x`, `x=a\\ b >f rm x`
and `x=${y:-a b} rm x` all run `rm`. A top-level `$( )` is cut out and read as the one word `S` (_flat_text, _flat_extra_segments,
and the same for eval's arguments and a here-string): `x=$(echo 1) rm x` and `>$(echo f) rm x` run `rm`, but the segment cutter
leaves the text after the substitution's `)` in the tail of the BODY's segment, where `rm` was an argument. The word splits of
_tokens and _word_ends agree on all of these (a test counts them).

Wrapper-transparency (xargs, timeout, bash -c, find -exec, ...) is included:
a banned command passed as an ARGUMENT to a wrapper is still a banned
command. This only follows one level of nesting deep by design -- it guards
against accidental wrapping, not a determined attempt to hide a command
behind several layers of quoting.

Contract: exit 0 = allow (silent), exit 2 = block (stderr surfaced to the
model). Fail-closed on the gate's OWN failure too (an exception here blocks,
it does not silently pass through) -- the one failure mode a gate must never
have is becoming permissive when broken.

NOT wired into any settings.json PreToolUse array by this change -- see the
adaptation note in the commit/PR description for why registering a NEW,
UNTESTED-IN-PRODUCTION blocking gate fleet-wide is a policy call for the
coordinator/owner, not something to flip on silently as a side effect of
porting the file.
"""
import bisect
import functools
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ledger_lib  # noqa: E402
import agent_token  # noqa: E402
import shell_subst  # noqa: E402

# Commands no agent decides on its own -- each destroys data or state
# irreversibly, not a style preference.
BANNED_CMDS = {'rm', 'mv', 'shred', 'sudo', 'mkfs', 'dd'}
# Path prefixes that hold credential material.
PROTECTED_RE = re.compile(r'/\.(ssh|aws|gnupg|gmail-mcp)(?=/|\s|$|["\'])')
# The deny spool of the PreToolUse gate audit (store/.gate-audit-spool/<agent>.jsonl, the counts file lives in the same
# directory): a spooled deny row is evidence waiting for delivery, and the agent whose deny it is can reach the file.
# A command that NAMES the directory AND writes (a redirect, tee, truncate, rm/mv/cp/dd/shred/ln, sed -i) is refused; a
# READ (cat, grep, wc, ls) is not. A speed bump, not a wall: this gate matches command text, every agent shell runs as
# the same OS user, and a path built at run time passes a text match (the spool stays delayed delivery, not evidence of
# record). Cost, accepted: any such command whose text contains the name and one of these words is refused.
# stderr redirected to /dev/null or a dup (`2>/dev/null`, `2>&1`) writes no file: a read with it is no write (the X2/B b2 trap)
SPOOL_NOISE_RE = re.compile(r'\d*>>?\s*/dev/null(?![\w/.-])|\d*>&\d(?![\w/.~$-])')   # a dup is a lone digit: `>&1/../x` writes a file
SPOOL_DIR_RE = re.compile(r'\.(?:gate-audit|ledger)-spool', re.I)  # the ledger spool (X2/B b2) is protected the same way; case-insensitive: the macOS file system is
SPOOL_WRITE_RE = re.compile(
    r'>|(?<![\w.-])(?:rm|mv|cp|tee|truncate|shred|dd|ln|unlink|install|rsync|chmod)(?![\w.-])|(?<![\w.-])sed\s+(?:-[a-zA-Z]*i|--in-place)'
    # X2/B b3: `find ... -delete`, and `perl -i` / `perl -pi` (an in-place edit), are writers too
    r'|(?<![\w.-])find(?![\w.-])[^\n]*\s-delete(?![\w-])'
    # `perl -i` / `-pi` / `-0777pi` / `-l0pi` / `-i.bak`: the switch letters of perl, never past a pipe or a separator, so
    # `perl -MList::Util=sum -ne print SPOOL | grep -i x` is a read
    r'|(?<![\w.-])perl(?![\w.-])[^\n|;&]*\s-[0-9nplawsWctTuUSf]*i')
# Accepted residual, named: `find ... -fprint FILE`, `-fprint0`, `-fls FILE` write a listing into FILE. Not in the brief, so not blocked.
# A `.env` file name: `.env` at the start of a word or after `=`/`:`, or at the end of a path
# (`/x/y/.env`), followed by the end of the text, whitespace or a closing character. The
# regex this replaces, `(?:^|[\s=:])(?:[^\s"\']*/)?\.env(?=$|[\s"\'`,;)\]}])`, was
# QUADRATIC (`a=a=a=...`: every `=` starts a scan to the end of the word and backs off for
# the `/`): 250 KB of it ran longer than a minute, far past the 10 s hook timeout. The pass
# below is one scan of the text with the same verdicts (the tests compare both on random text).
_ENV_AFTER = set(' \t\n\r\f\v"\'`,;)]}')


def _env_file_mentioned(text):
    n = len(text)
    run_begin = 0      # start of the current run of non-space, non-quote characters
    sep_seen = False   # a `=` or `:` inside the current run
    i = 0
    while i < n:
        ch = text[i]
        if ch.isspace() or ch in '"\'':
            run_begin = i + 1
            sep_seen = False
            i += 1
            continue
        if ch == '.' and text.startswith('.env', i) and (i + 4 >= n or text[i + 4] in _ENV_AFTER
                                                           or text[i + 4].isspace()):
            if i == 0:
                return True
            prev = text[i - 1]
            if prev.isspace() or prev in '=:':
                return True
            if prev == '/' and (run_begin == 0 or text[run_begin - 1].isspace() or sep_seen):
                return True
        if ch in '=:':
            sep_seen = True
        i += 1
    return False

# Commands whose heredoc body is EXECUTED, not written to a file. Only these
# keep their heredoc body in the scanned text.
INTERPRETERS = {'python', 'python3', 'bash', 'sh', 'zsh', 'node', 'perl', 'ruby', 'php'}
SCRIPT_FLAGS = {'-c', '-e', '--command', '--eval'}

DELIMS = ('&&', '||', '$(', ';', '|', '\n', '`')


def _project_root():
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _web_port():
    port = os.environ.get('WEB_PORT')
    if not port:
        try:
            with open(os.path.join(_project_root(), '.env')) as f:
                for line in f:
                    if line.startswith('WEB_PORT='):
                        port = line.split('=', 1)[1].strip().strip('"')
                        break
        except Exception:
            pass
    return port or '3420'


def _post(base_url, auth, endpoint, payload):
    """Best-effort POST -- never raises, never affects the verdict. A missing token only means the
    audit row is not written: it never changes what the gate decides."""
    if not auth.token:
        return
    try:
        urllib.request.urlopen(
            urllib.request.Request(
                f'{base_url}{endpoint}',
                data=json.dumps(payload).encode(),
                headers=auth.headers({'Content-Type': 'application/json'}),
                method='POST',
            ),
            timeout=3,
        )
    except Exception:
        pass


# The session of the event being judged, set by main() once the event is parsed and read by _notify_block: block() is
# called from a dozen helpers that have no event, and threading the id through each of them would touch every call.
_EVENT = {'session_id': None}


def _notify_block(agent_id, tool_name, reason):
    # The token and the body id of the send: the launcher's agent when it names one (see agent_token.send_identity).
    sender = agent_token.send_identity(agent_id)
    auth = agent_token.resolve(agent_id=sender, store_dir=os.path.join(_project_root(), 'store'))
    base_url = f'http://localhost:{_web_port()}/api'
    _post(base_url, auth, '/hook-audit', {
        'agent_id': sender,
        'hook_type': 'PreToolUse',
        'verdict': 'deny',
        'tool_name': tool_name,
        'reason': reason,
        # The raw session id as the trace of the row (the server drops anything that is not a plain id).
        'trace_id': _EVENT['session_id'] if isinstance(_EVENT['session_id'], str) else None,
    })


def block(msg, agent_id=None, tool_name=''):
    try:
        _notify_block(agent_id, tool_name, hashlib.sha256(msg.encode('utf-8', errors='replace')).hexdigest()[:16])
    except Exception:
        pass  # notification failure never changes the verdict
    sys.stderr.write(
        'DESTRUKTIV-KAPU: BLOKKOLVA.\n' + msg +
        '\n\nEz nem jogosultsagi hiba, es nem is kell hozza jovahagyast kerned: '
        'ez a fejlesztesi koordinator dontese volt. Ha tenyleg szukseges, ird meg '
        'NEKI, hogy MIT es MIERT akarsz, es o elvegzi vagy engedelyezi.\n'
    )
    sys.exit(2)


def _ansi_c_end(text, i):
    r"""`text[i:i+2]` is `$'`, the opener of an ANSI-C string. Returns the index just past its closing quote,
    or None when it has none (an unterminated string: the shell refuses the whole command).

    Inside `$'...'` a backslash escapes the next character, whatever it is, so `\'` does NOT close the
    string (a plain single quote has no escapes at all, which is where the two readings part). `\x27`,
    `\047` and `\e` are single escapes too: the shell finds the end of the string textually, before it
    turns any escape into a character. One pass, no backtracking; a caller that gets None reads the
    opener flat (the text after it is NOT quoted), which exposes more text, never less."""
    n = len(text)
    j = i + 2
    while j < n:
        c = text[j]
        if c == '\\':
            j += 2
        elif c == "'":
            return j + 1
        else:
            j += 1
    return None


_ANSI_C_SIMPLE = {'a': '\a', 'b': '\b', 'e': '\x1b', 'E': '\x1b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t',
                  'v': '\v', '\\': '\\', "'": "'", '"': '"', '?': '?'}
_ANSI_C_DIGITS = {'x': ('0123456789abcdefABCDEF', 2), 'u': ('0123456789abcdefABCDEF', 4),
                  'U': ('0123456789abcdefABCDEF', 8)}


def _ansi_c_decode(body):
    r"""The characters the shell makes of the text BETWEEN the quotes of an ANSI-C string `$'...'`: `\x72m` and
    `\162m` and `rm` are all `rm`. One pass, no backtracking. The rules are bash's: a backslash and a
    simple letter is that control character (`\n`, `\t`, `\e`, `\\`, `\'` ...), `\NNN` is up to three octal
    digits (the low byte), `\xHH` up to two hex digits, `\uHHHH` up to four, `\UHHHHHHHH` up to eight, `\cX` is
    the control character of X (`\c?` is DEL), an escape with no digits or an unknown one stays as written
    (`\x` + `g` is the two characters `\x`, `g`), `\x{72}` is the brace form (every hex digit inside counts, the value is
    cut to its low byte, a closing brace right after the digits belongs to the escape, no digit is a NUL), and a NUL
    ends the string: `$'rm\0zz'` is `rm` (the rest of the WORD goes on after the closing quote). Only ever used to be
    COMPARED with a command name.

    `\u` and `\U` are escapes of bash 4 and later: bash 3.2 (the macOS `/bin/bash`) keeps them as written, so there the gate
    reads a name the shell does not build, which refuses more, never less. Everything else, the brace form included, reads
    the same in 3.2 and 5.3 (compared in the tests)."""
    out = []
    i, n = 0, len(body)
    while i < n:
        c = body[i]
        if c != '\\' or i + 1 >= n:
            out.append(c)
            i += 1
            continue
        e = body[i + 1]
        if e in _ANSI_C_SIMPLE:
            out.append(_ANSI_C_SIMPLE[e])
            i += 2
        elif e in '01234567':
            j = i + 1
            while j < n and j < i + 4 and body[j] in '01234567':
                j += 1
            out.append(chr(int(body[i + 1:j], 8) & 0xff))
            i = j
        elif e == 'x' and body[i + 2:i + 3] == '{':
            # The brace form `\x{72}` (bash 3.2 and 5.3 alike): every hex digit after the brace counts, the value is cut to
            # its low byte, no digit at all is a NUL, and a closing brace right after the digits belongs to the escape.
            j = i + 3
            while j < n and body[j] in '0123456789abcdefABCDEF':
                j += 1
            out.append(chr(int(body[i + 3:j], 16) & 0xff if j > i + 3 else 0))
            i = j + 1 if body[j:j + 1] == '}' else j
        elif e in _ANSI_C_DIGITS:
            digits, most = _ANSI_C_DIGITS[e]
            j = i + 2
            while j < n and j < i + 2 + most and body[j] in digits:
                j += 1
            if j == i + 2:
                out.append('\\' + e)        # no digit after it: written as it stands
                i += 2
            else:
                v = int(body[i + 2:j], 16)
                out.append(chr(v) if v < 0x110000 else '\\' + e)
                i = j
        elif e == 'c' and i + 2 < n:
            x = body[i + 2]
            out.append('\x7f' if x == '?' else chr(ord(x) & 0x1f))
            # `\c\\` is the control character of ONE backslash: the shell takes the escaped pair as the character.
            i += 4 if x == '\\' and body[i + 3:i + 4] == '\\' else 3
        else:
            out.append('\\' + e)
            i += 2
    return ''.join(out).split('\0', 1)[0]


_ZSH_SIMPLE = {'a': '\a', 'b': '\b', 'e': '\x1b', 'E': '\x1b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t',
               'v': '\v', '\\': '\\', "'": "'", '"': '"'}
_HEX = '0123456789abcdefABCDEF'


def _zsh_step(body, i):
    r"""One unit of a zsh ANSI-C string from `body[i]`: (the text it makes, the index after it). A NUL in the text means
    the string ends there (see _ansi_c_decode_zsh)."""
    n = len(body)
    c = body[i]
    if c != '\\' or i + 1 >= n:
        return c, i + 1
    e = body[i + 1]
    if e in _ZSH_SIMPLE:
        return _ZSH_SIMPLE[e], i + 2
    if e in '01234567':
        j = i + 1
        while j < n and j < i + 4 and body[j] in '01234567':
            j += 1
        return chr(int(body[i + 1:j], 8) & 0xff), j
    if e == 'x':
        # the next two characters are read like strtol(.., 16): white space, a sign, hex digits. No digit at all is a NUL
        j = i + 2
        end = min(n, i + 4)
        while j < end and body[j] in ' \t\n\v\f\r':
            j += 1
        neg = j < end and body[j] == '-'
        if j < end and body[j] in '+-':
            j += 1
        k = j
        while k < end and body[k] in _HEX:
            k += 1
        if k == j:
            return '\0', k
        v = int(body[j:k], 16)
        return chr((-v if neg else v) & 0xff), k
    if e in 'uU':
        j = i + 2
        end = min(n, j + (4 if e == 'u' else 8))
        while j < end and body[j] in _HEX:
            j += 1
        if j == i + 2:
            return '\0', j
        v = int(body[i + 2:j], 16)
        return (chr(v) if v < 0x110000 else '\0'), j
    if e in 'CM':
        pre, ch, j = _zsh_ctl(body, i)
        return pre + (ch or ''), j
    return e, i + 2        # an escape zsh does not know loses its backslash (`\c`, `\8`, `\q`, `\$`)


def _zsh_ctl(body, i):
    r"""`\C-x` / `\M-x` at `body[i]` (the hyphen is optional): they take the NEXT unit and make a control or a meta character
    of it. Returns (text written before the operand, the character made or None, the index after it). Nothing to take,
    nothing is made: `rm\C` is `rm`. zsh does not make a control character of a `\u` / `\U` escape: it writes that escape as
    it stands and the `\C` waits for the next unit."""
    n = len(body)
    e = body[i + 1]
    j = i + 2
    if body[j:j + 1] == '-':
        j += 1
    pre = ''
    while body[j:j + 1] == '\\' and body[j + 1:j + 2] in ('u', 'U'):
        s, j = _zsh_step(body, j)
        pre += s
        if '\0' in s:
            return pre, None, j
    if j >= n:
        return pre, None, j
    if body[j] == '\\' and body[j + 1:j + 2] in ('C', 'M'):
        more, s, j = _zsh_ctl(body, j)
        pre += more
        if s is None:
            return pre, None, j
    else:
        s, j = _zsh_step(body, j)
        if not s:
            return pre, None, j
    v = ord(s[0])      # (a NUL taken as the operand is the value 0, not the end of the string: `\M-\0` is one 0x80)
    if e == 'C':
        return pre, chr(0x7f if s[0] in '?\x7f' else v & 0x9f), j
    return pre, chr(v | 0x80), j


def _ansi_c_decode_zsh(body):
    r"""The characters ZSH makes of the text between the quotes of `$'...'`, the part the command name is built from: zsh's
    escapes differ from bash's where it matters for a name. `\x`, `\u` and `\U` with no hex digit after them are a NUL (bash
    keeps them as written), an unknown escape (`\q`, `\8`, `\c`) loses its backslash, `\x` reads two characters like
    strtol(.., 16) (a sign or a space in front of the digits counts), and `\C-x` / `\M-x` make a control / meta character of
    the next unit. A NUL ends the string (the name the shell hands to exec is a C string), so everything after one is cut.
    Compared with zsh in the tests, an exec-visible oracle (the text cut at the first NUL)."""
    return _zsh_decode(body)[0]


def _zsh_decode(body):
    """(the text, whether a NUL cut it). In zsh a NUL cuts the whole WORD the string sits in, not only the string: what
    follows the closing quote is gone too (`$'rm\\x'zz` and `$'rm\\x'$(echo x)` run `rm`), so the caller drops the rest."""
    out = []
    i, n = 0, len(body)
    while i < n:
        s, i = _zsh_step(body, i)
        if '\0' in s:
            out.append(s.split('\0', 1)[0])
            return ''.join(out), True
        out.append(s)
    return ''.join(out), False


def _dq_subst_end(text, i):
    """`text[i]` opens a command substitution inside a double quote: `$(` (kind '(') or a backtick (kind '`').
    Returns the index just past its end, or None when the end cannot be found (no region). Inside it the
    shell reads QUOTES AFRESH, so a nested pair of double quotes is a pair of its own and does not close the
    outer string: `echo "$(grep "a b" f)"`. A flat quote state machine pairs them the other way round (the
    nested pattern ends up outside every quote, the path after it inside one). The body is judged on its own
    through shell_subst.top_bodies (see check_bash), so the outer reading only has to treat the whole region
    as one quoted piece.

    One pass with an explicit stack (each character is visited once), the same reading as shell_subst's:
    `\\` skips a character, single quotes and $'..' run to their closing quote, `(` / `)` count inside
    a `$( )` frame, a comment runs to its newline, `${ ... }` is a frame of its own that runs to its
    matching `}` (a paren inside a parameter-expansion word, `${x:-(}`, is NOT a paren of the substitution).

    When this reader is unsure where the region ends it must EXPOSE text, never hide it: a frame still open
    at the end of the text (an unterminated substitution, quote or `${`) returns None, and the caller then
    reads that spot flat, which is what the gate did before regions existed (the old deny stays).
    """
    n = len(text)
    if text[i] == '`':
        j = i + 1
        while j < n and text[j] != '`':
            j += 2 if text[j] == '\\' else 1
        return j + 1 if j < n else None
    frames = [['sub', 1]]  # ['sub', open parens] | ['dq'] | ['bt'] | ['par']
    j = i + 2
    while j < n and frames:
        c = text[j]
        kind = frames[-1][0]
        if kind == 'bt':
            if c == '\\':
                j += 2
                continue
            if c == '`':
                frames.pop()
            j += 1
        elif kind == 'dq':
            if c == '\\':
                j += 2
            elif c == '"':
                frames.pop()
                j += 1
            elif c == '$' and text.startswith('(', j + 1):
                frames.append(['sub', 1])
                j += 2
            elif c == '$' and text.startswith('{', j + 1):
                frames.append(['par'])
                j += 2
            elif c == '`':
                frames.append(['bt'])
                j += 1
            else:
                j += 1
        else:
            # 'sub' (parens are counted) or 'par' (a `${ }` word: the closing brace ends it, parens are plain text)
            if c == '\\':
                j += 2
            elif c == "'":
                e = text.find("'", j + 1)
                j = n if e < 0 else e + 1
            elif c == '"':
                frames.append(['dq'])
                j += 1
            elif c == '$' and text.startswith('$', j + 1):
                j += 2      # `$$` is the process id: its second `$` opens nothing (`$$'` is a plain quote)
            elif c == '$' and text.startswith("'", j + 1):
                end = _ansi_c_end(text, j)
                if end is None:
                    return None
                j = end
            elif c == '$' and text.startswith('(', j + 1):
                frames.append(['sub', 1])
                j += 2
            elif c == '$' and text.startswith('{', j + 1):
                frames.append(['par'])
                j += 2
            elif c == '`':
                frames.append(['bt'])
                j += 1
            elif kind == 'par':
                if c == '}':
                    frames.pop()
                j += 1
            elif c == '#' and (text[j - 1] in ' \t\n;&|(' if j > 0 else True):
                e = text.find('\n', j)
                j = n if e < 0 else e
            elif c == '(':
                frames[-1][1] += 1
                j += 1
            elif c == ')':
                frames[-1][1] -= 1
                j += 1
                if frames[-1][1] == 0:
                    frames.pop()
            else:
                j += 1
    # a frame still open, or a skip that ran past the end (a trailing backslash, an unclosed quote): no region
    return j if not frames and j <= n else None


# the characters after which a `#` opens a comment: the start of a word (white space) or after an operator that ends a word
_COMMENT_AFTER = ' \t\n;|&()<>'


def _backtick_end(text, i):
    """`text[i]` is a backtick that opens a command substitution outside every quote. Returns the index just past the closing
    backtick, or None when there is none (the shell refuses such a command). The body ends at the NEXT backtick no backslash
    escapes, whatever quotes it holds: `echo `echo 'a`; rm x` runs the `rm` (the single quote belongs to the body, whose own
    syntax error does not stop the command around it)."""
    n = len(text)
    j = i + 1
    while j < n and text[j] != '`':
        j += 2 if text[j] == '\\' else 1
    return j + 1 if j < n else None


def _comment_opens(text, i, escaped):
    """`text[i]` is an unquoted `#`: does it open a comment? Only at the START of a word, so the character before it must
    end a word: white space or an operator, and it must do so for the shell. An ESCAPED character (`a\\ #x`, `\\;#x`) does
    not (the escape makes it part of the word). A backslash-newline is no character at all: the text before it decides.
    `escaped` holds the indexes of the characters a backslash escaped; the caller keeps it while it walks the text. Read as a
    comment where the shell reads a word, the quote in it would open nothing here and the quote that closes it in the shell
    would open a phantom one: the code after it would be read as data.

    A `)` right before the `#` is not decided here: it ends a word when it closes a plain group (`(a)#x` is a comment) and does
    not when it closes a substitution (`$(a)#x` is one word) or a `case` pattern inside one (`$(case x in a) b;; esac)#x`), and
    telling them apart takes a parser. check_bash refuses such a command (see _paren_hash)."""
    p = i - 1
    while p >= 1 and p in escaped and text[p] == '\n':
        p -= 2
    if p < 0:
        return True
    if p in escaped:
        return False
    return text[p] in _COMMENT_AFTER


def _paren_hash(text):
    """True when an unquoted `)` stands right before a `#` that no backslash escapes. The shell reads that `#` as a comment
    or as a part of a word by what the `)` closes, which only a parser of the whole shell grammar knows (a group, a `$( )`,
    a `$(( ))`, a `<( )`, a `case` pattern). The reading of everything behind it depends on the answer, so the command is
    refused instead of guessed. The first such `)` decides: everything before it was read without this doubt."""
    k = text.find(')#')
    if k < 0:
        return False
    state = _quote_map(text)
    while k >= 0:
        slashes = 0
        while k - 1 - slashes >= 0 and text[k - 1 - slashes] == '\\':
            slashes += 1
        if state[k] == 0 and state[k + 1] == 0 and slashes % 2 == 0:
            return True
        k = text.find(')#', k + 1)
    return False


@functools.lru_cache(maxsize=4)
def _quote_map(text):
    """For each character: inside a quote or not (0=no, 1=single, 2=double).

    Tolerant of an unbalanced quote -- never raises, just flips state. Cached (the last few texts): every
    reading of one command asks for the same map, and the result is only ever READ.

    A command substitution inside a double quote is one quoted region, nested quotes and all (see
    _dq_subst_end): its body is judged separately, by the caller, as a command of its own.
    """
    state = [0] * len(text)
    q = 0
    i = 0
    regions = True      # cleared by the first substitution whose end is not found: the rest is read flat (see below)
    ansi = True         # cleared by the first `$'` without a closing quote: the rest is read flat (see below)
    escaped = set()     # for _comment_opens: the indexes of the characters a backslash escaped
    while i < len(text):
        ch = text[i]
        if ch == '\\' and q != 1 and i + 1 < len(text):
            state[i] = q
            state[i + 1] = q
            escaped.add(i + 1)
            i += 2
            continue
        if q == 0 and ch == '$' and text.startswith('$', i + 1):
            i += 2      # `$$` is the process id: its second `$` must not open an ANSI-C string (`$$'a'` is `$$` + `'a'`)
            continue
        if q == 0 and ch == '$' and text.startswith("'", i + 1) and ansi:
            # An ANSI-C string `$'...'`: a backslash escapes ANY next character, a quote included, so `\'` does not
            # close it. Read as a plain single quote it would end at the escaped quote and the next quote would open
            # a "string" over the real code after it (`echo $'\''; rm x` hid the `rm`). Like a plain quote the opener
            # and the closer are state 0, the text between them 1.
            end = _ansi_c_end(text, i)
            if end is not None:
                for k in range(i + 2, end - 1):
                    state[k] = 1
                i = end
                continue
            # No closing quote: the shell refuses the command. Read the opener as plain text and the rest flat, which
            # exposes the text after it to every check instead of hiding it in a quote.
            ansi = False
            i += 2
            continue
        if q == 0 and ch == '#' and _comment_opens(text, i, escaped):
            # A COMMENT: it runs to the newline and opens no quote (`echo hi # it's` + newline + `rm x` runs the `rm`). Its characters
            # keep state 0 on purpose: a banned word in a trailing comment is still judged (the conservative reading the module
            # header names), only the quote characters in it no longer flip the state of the lines after it.
            e = text.find('\n', i)
            i = len(text) if e < 0 else e
            continue
        if q == 0 and ch == '`':
            # A backtick substitution OUTSIDE quotes is a scope of its own: the quotes of its body are read inside it and end with it
            # (the same reading as the one inside a double quote, `_dq_subst_end`). An unclosed quote in the body must not run on
            # past the closing backtick and hide `; rm x` behind it. No closing backtick: read flat, as before (the shell refuses it).
            end = _backtick_end(text, i)
            if end is not None:
                if '\\' not in text[i + 1:end - 1]:
                    state[i + 1:end - 1] = _quote_map(text[i + 1:end - 1])
                # A body with a backslash is NOT read here: the shell unescapes it (`\\`, `\$`, `\``) BEFORE it reads the body's
                # quotes (`\\'` is an escaped backslash to this reader and an escaped quote to the shell), so a quote state read
                # from the raw text could hide code the shell runs. Its characters keep state 0: every one is judged as command
                # text, the fail-closed reading (the caller judges the body as a command of its own as well).
                i = end
                continue
        if regions and q == 2 and (ch == '`' or (ch == '$' and text.startswith('(', i + 1))):
            end = _dq_subst_end(text, i)
            if end is not None:
                for k in range(i, end):
                    state[k] = 2
                i = end
                continue
            # No region (the end is not found): read this spot flat, as before regions existed, and the rest of the
            # text too. A failed search ran to the end of the text, so trying again at every later `$(` would be
            # quadratic; flat is the direction that exposes more, never less.
            regions = False
        if q == 0 and ch in ("'", '"'):
            q = 1 if ch == "'" else 2
            state[i] = 0
            i += 1
            continue
        if (q == 1 and ch == "'") or (q == 2 and ch == '"'):
            state[i] = 0
            q = 0
            i += 1
            continue
        state[i] = q
        i += 1
    return state


def _blank_ranges(text, ranges):
    """Blank the given ranges to spaces, preserving newlines so offsets stay
    stable (which also keeps error messages readable)."""
    if not ranges:
        return text
    out = list(text)
    for a, b in ranges:
        for i in range(max(0, a), min(len(out), b)):
            if out[i] != '\n':
                out[i] = ' '
    return ''.join(out)


_HEREDOC_OPEN = re.compile(r'<<-?[ \t]*([\'"]?)([A-Za-z_][A-Za-z0-9_]*)\1')


def _heredoc_body_ranges(cmd):
    """(data-body ranges, interpreter-body ranges).

    The difference is whether the opening line's command EXECUTES the body:
      cat > file <<EOF   -> data      (goes to a file, nothing runs it)
      python3 - <<PY     -> code      (python runs it)

    A heredoc opener is a `<<` the SHELL reads as one: outside quotes and comments, not part of a `<<<`
    here-string, not inside `$(( ))` arithmetic. The scan walks the whole command once with the quote state
    carried across lines, so text that only LOOKS like an opener (`cat <<< x`, `echo "a <<EOF b"`,
    `ls # see <<EOF`) cannot open a phantom heredoc whose body would swallow the destructive command on
    the next lines. Missing a real opener is the safe error (its body is scanned as commands: a possible
    false alarm); reading a phantom one is not (a command is blanked as data). `$(cat <<'EOF'` inside double
    quotes IS an opener (a command substitution runs), so a commit-message heredoc keeps working.
    KNOWN LIMIT (older than this scan): a `<<` the shell does not read as a heredoc but this scan does still
    opens one: `(( a = 1<<b ))`, `$[1<<b]`, `${x//<<EOF/y}`, `[[ a == b<<EOF ]]`;
    a destructive command on the NEXT line is then read as heredoc data. `$(( ))` is handled.
    The body starts after the newline that ends the opener's command line, and ends at the first line that,
    stripped, equals the delimiter; without such a line it runs to the end of the command."""
    n = len(cmd)
    data, code = [], []
    # contexts: [kind, depth]; 'c' command (the top level, or a `$(` body), 'd' double quote,
    # 's' single quote, 'a' arithmetic `$(( ))`. depth counts plain parentheses in 'c' / 'a'.
    stack = [['c', 0]]
    pending = []  # (delimiter, offset of the `<<`) of the openers on the command line being read
    escaped = set()     # for _comment_opens: the indexes of the characters a backslash escaped
    i = 0
    while i < n:
        ch = cmd[i]
        kind = stack[-1][0]
        if kind == 's':
            if ch == "'":
                stack.pop()
            i += 1
            continue
        if kind == 'd':
            if ch == '\\':
                i += 2
            elif ch == '"':
                stack.pop()
                i += 1
            elif ch == '$' and cmd.startswith('$((', i):
                stack.append(['a', 0])
                i += 3
            elif ch == '$' and cmd.startswith('$(', i):
                stack.append(['c', 0])
                i += 2
            else:
                i += 1
            continue
        if kind == 'a':
            if ch == '(':
                stack[-1][1] += 1
            elif ch == ')':
                if stack[-1][1] > 0:
                    stack[-1][1] -= 1
                else:
                    stack.pop()
                    if cmd.startswith('))', i):
                        i += 1
            i += 1
            continue
        # kind == 'c'
        if ch == '\\':
            escaped.add(i + 1)
            i += 2
        elif ch == '$' and cmd.startswith('$$', i):
            i += 2      # the process id: its second `$` must not open an ANSI-C string (`$$'a'`)
        elif ch == '$' and cmd.startswith("$'", i):
            # An ANSI-C string: it ends at the first quote no backslash escapes (a plain single quote reading
            # ended it at `\'`, and a `<<EOF` after that read as an opener whose body blanked the real code
            # on the next lines). Without a closing quote the shell refuses the command: read it flat.
            end = _ansi_c_end(cmd, i)
            i = i + 2 if end is None else end
        elif ch == "'":
            stack.append(['s', 0])
            i += 1
        elif ch == '"':
            stack.append(['d', 0])
            i += 1
        elif ch == '#' and _comment_opens(cmd, i, escaped):
            nl = cmd.find('\n', i)
            i = n if nl == -1 else nl  # the newline itself is still read below
        elif ch == '`' and _backtick_end(cmd, i) is not None:
            # a backtick body is a scope of its own: a quote in it ends with it (see _backtick_end). Its text is skipped whole: an
            # opener inside it is missed, which is the safe error (the body is scanned as commands)
            i = _backtick_end(cmd, i)
        elif ch == '$' and cmd.startswith('$((', i):
            stack.append(['a', 0])
            i += 3
        elif ch == '$' and cmd.startswith('$(', i):
            stack.append(['c', 0])
            i += 2
        elif ch == '(':
            stack[-1][1] += 1
            i += 1
        elif ch == ')':
            if stack[-1][1] > 0:
                stack[-1][1] -= 1
            elif len(stack) > 1:
                stack.pop()
            i += 1
        elif ch == '<' and cmd.startswith('<<<', i):
            i += 3
        elif ch == '<' and cmd.startswith('<<', i):
            m = _HEREDOC_OPEN.match(cmd, i)
            if m:
                pending.append((m.group(2), i))
                i = m.end()
            else:
                i += 2
        elif ch == '\n' and pending:
            # the command line is over: the bodies of its openers follow, one after the other
            line_start = cmd.rfind('\n', 0, pending[0][1]) + 1
            words = [w for w in re.split(r'[\s|;&]+', cmd[line_start:i]) if w]
            is_code = any(os.path.basename(w.strip('"\'')) in INTERPRETERS for w in words)
            pos = i + 1
            for delim, _at in pending:
                body_end, resume = n, n
                scan = pos
                while scan < n:
                    e = cmd.find('\n', scan)
                    if e == -1:
                        e = n
                    if cmd[scan:e].strip() == delim:
                        body_end, resume = scan, e
                        break
                    scan = e + 1
                (code if is_code else data).append((pos, body_end))
                pos = resume + 1
            pending = []
            i = max(i + 1, min(n, pos))
        else:
            i += 1
    return data, code


def _comment_ranges(text):
    """Lines whose first non-whitespace character is `#` -- a comment in
    shell and in embedded Python/Ruby alike, so it never executes. A
    trailing end-of-line comment is deliberately NOT stripped -- the `#`
    there can be inside a quote.

    The same holds for a line that starts with `#`: it is a comment only where the shell reads one. Inside a quote that
    runs over lines it is data, and blanking it would blank the quote character that CLOSES the quote (`echo 'a` + newline +
    `#'` + newline + `rm x` runs the `rm`: the closing quote was gone, the quote ran on, the `rm` sat in it). Nor is it a
    comment right after a backslash-newline: that line continues the one before."""
    state = _quote_map(text)
    out, pos, continued = [], 0, False
    for ln in text.split('\n'):
        stripped = ln.lstrip()
        if stripped.startswith('#') and not continued and state[pos + len(ln) - len(stripped)] == 0:
            out.append((pos, pos + len(ln)))
        continued = (len(ln) - len(ln.rstrip('\\'))) % 2 == 1
        pos += len(ln) + 1
    return out


def _merge_ranges(ranges):
    """Sorted, overlap-free union of the ranges (nested or overlapping ones join)."""
    out = []
    for a, b in sorted(ranges):
        if out and a <= out[-1][1]:
            if b > out[-1][1]:
                out[-1] = (out[-1][0], b)
        else:
            out.append((a, b))
    return out


def _in_ranges(pos, ranges, starts):
    """True when `pos` lies in one of `ranges` (sorted by start, disjoint; `starts` is
    their start offsets). A bisect, not a scan: the scan per quoted span made the
    whole pass quadratic on a command with many quoted spans and many ranges."""
    k = bisect.bisect_right(starts, pos) - 1
    return k >= 0 and pos < ranges[k][1]


def _ansi_c_name_candidate(text, i, span):
    """`span` (text[i:...]) is the inside of an ANSI-C string `$'...'` that holds a backslash and that a shell reads, with
    ONE of its two readings, as a text with no whitespace: a NUL cuts it before the space (`$'rm\\x '` is `rm` for zsh,
    `$'rm\\0 zz'` is `rm` for bash), so it can be a command name and is not prose. Prose with an escape in it (`$'a\\tb c'`)
    has whitespace in both readings and stays blanked."""
    if '\\' not in span or text[i - 2:i] != "$'":
        return False
    return (not re.search(r'\s', _ansi_c_decode(span))) or (not re.search(r'\s', _ansi_c_decode_zsh(span)))


def _prose_quote_ranges(text, keep_ranges, code_ranges=()):
    """Ranges of quoted text that contains whitespace -- prose or data (a
    message body, a JSON payload, a regex, a test case), not a path.

    A quoted string WITHOUT whitespace can still be a path, so it stays.
    `keep_ranges` is the interpreter's own script argument: its content
    RUNS, it is not prose.
    """
    state = _quote_map(text)
    out = []
    keep_ranges = _merge_ranges(keep_ranges)
    code_ranges = _merge_ranges(code_ranges)
    keep_starts = [a for a, _b in keep_ranges]
    code_starts = [a for a, _b in code_ranges]
    i = 0
    while i < len(text):
        if state[i]:
            j = i
            while j < len(text) and state[j] == state[i]:
                j += 1
            span = text[i:j]
            inside_keep = _in_ranges(i, keep_ranges, keep_starts)
            # Command substitution inside a quote EXECUTES -- the shell steps
            # back into command context there. Never treated as prose, or a
            # PORT="$(sed ...)" shape would lose a real block. The exception
            # only applies in shell context: inside an interpreter heredoc
            # body, a backtick or $( is just a character in Python/Node text.
            in_code_body = _in_ranges(i, code_ranges, code_starts)
            runs_code = (not in_code_body) and ('$(' in span or chr(96) in span)
            if not inside_keep and not runs_code and re.search(r'\s', span) and not _ansi_c_name_candidate(text, i, span):
                out.append((i, j))
            i = j
        else:
            i += 1
    return out


def _logical_spans(text, state=None):
    r"""The REAL shell segments: _segment_spans() cut again at an escaped delimiter on purpose (the fail
    closed direction for the banned-name check), and joined back here for the readings that need the whole
    command, eval's arguments and a here-string next to its shell (`bash -s a\; <<< 'X'` is ONE bash)."""
    spans = _segment_spans(text, state)
    out = []
    for a, b in spans:
        if out and out[-1][1] < len(text):
            end = out[-1][1]
            k = end - 1
            while k >= 0 and text[k] == '\\':
                k -= 1
            # an odd run of backslashes in front of the delimiter escapes it: the cut was not a real one
            if (end - 1 - k) % 2 == 1:
                out[-1] = (out[-1][0], b)
                continue
        out.append((a, b))
    return out


def _param_spans(seg, state):
    """{start: end} of every unquoted `${ ... }` word of `seg`: the shell reads it as ONE word, a blank inside it
    (`x=${y:-a b} rm`) does not end the word. It ends at the first `}` that no quote, backslash or nested `${ }` holds.
    Not listed: a `${` an odd number of backslashes or `$` in front of it makes literal (`\\${`, `$${` is the process id and
    a brace), one inside a quote, and one that is never closed (a syntax error: the shell runs nothing). Linear: the
    scan of one word is never repeated for a `${` inside it. _tokens and _word_ends both read this table, so the two
    word splits agree."""
    out = {}
    if '${' not in seg:
        return out
    n, k = len(seg), 0
    while True:
        k = seg.find('${', k)
        if k < 0:
            break
        run = 0
        while k - 1 - run >= 0 and seg[k - 1 - run] in '\\$':
            run += 1
        if state[k] or run % 2:
            k += 2
            continue
        depth, j = 1, k + 2
        while j < n and depth:
            if seg[j] == '\\':
                j += 2
                continue
            if not state[j]:
                if seg.startswith('${', j):
                    depth += 1
                    j += 2
                    continue
                if seg[j] == '}':
                    depth -= 1
            j += 1
        if depth == 0:
            out[k] = j
            k = j
        else:
            break
    return out


def _word_ends(seg):
    """End offset (in `seg`) of every word, split the way _bare_tokens() splits (same length, so offsets
    carry over: `(` becomes a space, quotes are tracked, empty words are dropped; an escaped blank and a
    `${ }` word are part of the word, as in _tokens)."""
    sp = seg.replace('(', ' ')
    state = _quote_map(sp)
    pspans = _param_spans(sp, state)
    ends, cur, i, n, esc = [], False, 0, len(sp), -1
    while i < n:
        ch = sp[i]
        if i in pspans:
            cur = True
            i = pspans[i]
            continue
        if ch == '\\' and i != esc and state[i] != 1 and i + 1 < n:
            esc = i + 1
            if state[i] == 0 and sp[i + 1] in ' \t':
                cur = True
                i += 2
                continue
        if not state[i] and ch in ' \t':
            if cur:
                ends.append(i)
                cur = False
        elif not state[i] and ch in ('"', "'"):
            pass
        else:
            cur = True
        i += 1
    if cur:
        ends.append(n)
    return ends


def _has_shell_word(toks):
    return any(os.path.basename(_plain(t)) in _SHELLS or os.path.basename(_plain(t)) in ('source', '.')
               for t, _sp in toks)


def _eval_spans(text, state, spans):
    r"""For every logical segment whose COMMAND is `eval`: ((start, end) of its arguments, up to the REAL end
    of the segment, the quoted ranges inside). The command is found from the normalised tokens, so
    `ev''al 'X'` and `\eval 'X'` count; the arguments start after that word. The real end skips an escaped
    delimiter and everything inside `$( )`, `<( )`, `>( )`, `( )` and backticks (a substitution's `)` or `;`
    is not the end of eval's arguments: `eval true ';' $(b) 'X'` runs X). KNOWN LIMIT, same as shell_subst:
    the `)` of a `case` pattern inside such a substitution ends the scan early. Linear: a segment that
    starts inside an earlier span is skipped."""
    n = len(text)
    found, quoted, scanned_to = [], [], 0
    for a, b in spans:
        if a < scanned_to or b - a < 4:
            continue
        seg = text[a:b]
        # Obfuscating the name needs a quote or a backslash; skip the tokenizer for plain segments.
        if 'eval' not in seg and '"' not in seg and "'" not in seg and '\\' not in seg:
            continue
        toks = _bare_tokens_plain(seg)
        idx = command_index(toks)
        if idx is None or os.path.basename(_plain(toks[idx][0])) != 'eval':
            continue
        ends = _word_ends(seg)
        # The arguments start after the eval word; if the two word splits ever disagree, start at the
        # segment's beginning (over-reading: the script then holds the prefix too, which only nests).
        start = j = a + (ends[idx] if len(ends) == len(toks) and idx < len(ends) else 0)
        depth, bt = 0, False
        while j < n:
            if state[j]:
                k = j
                while k < n and state[k]:
                    k += 1
                quoted.append((j, k))
                j = k
                continue
            ch = text[j]
            if ch == '\\':
                j += 2
                continue
            if ch == '`':
                bt = not bt
            elif text.startswith(('$(', '<(', '>('), j):
                depth += 1
                j += 2
                continue
            elif ch == '(':
                depth += 1
            elif ch == ')':
                if depth == 0:
                    break
                depth -= 1
            elif depth == 0 and not bt and (
                    ch in ';|\n'
                    or (ch == '&' and not (j + 1 < n and text[j + 1] == '>')
                        and not (j > 0 and text[j - 1] in '<>'))):
                break
            j += 1
        found.append((start, j))
        scanned_to = j
    return found, quoted


def _bare_tokens_plain(seg):
    """_bare_tokens() without the here-string spacing: the same words _word_ends() counts."""
    return [(t, sp) for t, sp in _tokens(seg.replace('(', ' ')) if t]


def _eval_scripts(text):
    r"""The scripts eval would run: its arguments after the outer shell's unescaping, joined with spaces
    (`eval true\; 'X'` receives `true;` and `X`, so the script has a real `;` in it)."""
    state = _quote_map(text)
    found, _quoted = _eval_spans(text, state, _logical_spans(text, state))
    out = []
    for a, b in found:
        words = [t for t, _sp in _tokens(_space_herestrings(text[a:b]), unescape=True)]
        if words and words[0] == '--':
            words = words[1:]
        script = ' '.join(words)
        if script.strip():
            out.append(script)
    return out


_HERESTRING_OP = re.compile(r'(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})?<<<')     # `<<<`, `0<<<`, `{v}<<<`


def _herestring_scripts(text):
    """The words after every unquoted `<<<` of a logical segment that holds a shell, `source` or `.` word
    ANYWHERE (fail closed, the command position is not worked out; `cat <<< 'X'` stays data). The last
    here-string is the shell's stdin, the others cost nothing to read."""
    if '<<<' not in text:
        return []
    state = _quote_map(text)
    out = []
    for a, b in _logical_spans(text, state):
        seg = text[a:b]
        if '<<<' not in seg or not _has_shell_word(_bare_tokens(seg)):
            continue
        toks = _tokens(_space_herestrings(seg), unescape=True)
        for k in range(len(toks) - 1):
            if _HERESTRING_OP.fullmatch(toks[k][0]) and toks[k + 1][0] not in out:
                out.append(toks[k + 1][0])
    return out


def _herestring_ranges(text, state, spans):
    """Ranges of the quoted word after an unquoted `<<<` in a logical segment that holds a shell, `source`
    or `.` word ANYWHERE: script text, kept out of the prose blanking."""
    if '<<<' not in text:
        return []
    out, n = [], len(text)
    for a, b in spans:
        if b - a < 4 or '<<<' not in text[a:b]:
            continue
        if not _has_shell_word(_bare_tokens(text[a:b])):
            continue
        i = a
        while True:
            q = text.find('<<<', i, b)
            if q < 0:
                break
            if state[q]:
                i = q + 3
                continue
            j = q + 3
            while j < n and text[j] in ' \t':
                j += 1
            j = _past_string_dollar(text, j)
            if j < n and text[j] in ('"', "'"):
                k = e = j + 1
                while e < n and state[e]:
                    e += 1
                out.append((k, e))
                i = e
            else:
                i = q + 3
    return out


def _past_string_dollar(text, k):
    """`k` is where a script word starts. `$'...'` and `$"..."` are strings of that script word (the `$` is not part of
    it): the index of their opening quote, `k` itself for any other word."""
    if k + 1 < len(text) and text[k] == '$' and text[k + 1] in ('"', "'"):
        return k + 1
    return k


# --- How a shell is invoked ----------------------------------------------
# ONE reader of the words after a shell's name: which one of them is the command string (`-c`), the script file,
# or is there none and the shell reads its standard input. Everything that has to know where the script of
# `bash -lc 'X'` is (the text scan that must keep it, the word scan that judges it, and the pipe into a shell
# later) asks this function, so they cannot disagree.
#
# What it reads, measured on bash 5.3, bash 3.2, zsh 5.9, macOS sh, dash and ksh93 (the real shells decide, not the man pages):
#   * options come first, and go on after `-c`: `-x -c`, `-c -x`, `-c -l`, `-c +x` all run the script
#   * a CLUSTER holds `c` anywhere: `-lc`, `-ec`, `-xc`, `-cl`, `-euc`, `-lec`; `+c` sets it just the same (all six shells run
#     `sh +c 'X'`: a `+c` never switches the command string off)
#   * `o` and `O` in a cluster take the NEXT word as their value, however many of them there are and wherever `c` is:
#     `-o errexit -c`, `-eo errexit -c`, `-co errexit`, `-oc errexit` (bash, dash, sh), `-O extglob -c`, `+O extglob -c`;
#     bash's `--rcfile F` and `--init-file F` take one too, every other `--word` takes none (`--norc`, `--login`, zsh's `--no-rcs`)
#   * `--` (and a lone `-`) ends the options: `-c -- 'X'` runs X, `-c -- -x 'X'` runs `-x`, `-- -c 'X'` runs a file called `-c`
#   * the first operand after that is the command string when `c` was seen, else the script file, whatever follows it
#     is $0 and the arguments; no operand and no `c` means the shell reads standard input (`-s` too: its operands are arguments)
#   * a redirection is no word of the shell's own (`bash 2>/dev/null -c 'X'`, `bash -c 2>&1 'X'`, `-c > f 'X'`): the outer
#     shell takes it out. `<<< x` and `> f` carry their target in the next word.
# `words` is [(plain word, quoted)]: quoted is True / False when the text is at hand, None when only tokens are (the quotes
# are gone from them): then a word that LOOKS like a redirection after `c` could be the script (`bash -c '>f; rm x'`), so it is
# offered as a candidate too. `shell` is the shell's own name when it is known: macOS's ksh93 (/bin/ksh) runs its first operand as a
# command line whether `-c` is there or not (`ksh 'echo a'` prints a, `ksh nofile` says "not found", exit 127), so for ksh that
# operand is a command string, never a file. Returns (kind, candidates): kind is 'command', 'file' or 'stdin', candidates are the indexes
# (into `words`) of the words that can be the command string. `words` may be an iterator, it is read only as far as needed.
_SHELL_LONG_VALUE = ('--rcfile', '--init-file')
# The file descriptor in front of the operator is a number or, in bash 4.1+ and ksh93, a name in braces (`{v}>f` allocates a descriptor
# into $v). Measured: bash 5.3 and ksh93 run `bash {v}>f -c X` as `bash -c X`; bash 3.2, dash and zsh -c do not know the form (a plain word or
# a parse error), so reading it there too is the fail-closed side.
_SHELL_REDIRECT = re.compile(r'^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:&>>?|<<<|<<-?|>>|>&|<&|>\||<>|>|<)(.*)$', re.S)


# Measured (zsh 5.9, ksh93u+): `zsh -oerrexit -c X` and `ksh -oerrexit -c X` run X; bash 3.2/5.3 and dash take `o` of the cluster for an option that
# wants the NEXT word and fail, so the letter scan stays for them.
_ATTACHED_VALUE_SHELLS = ('zsh', 'ksh')


def _shell_invocation(words, shell=''):
    c_set = s_set = ended = False
    skip = rtarget = 0
    cands = []
    for i, (w, q) in enumerate(words):
        if rtarget:
            rtarget -= 1
            continue
        if not q:
            # A redirection is taken out by the outer shell BEFORE the options are read, so it never is the value
            # of `-o` and never ends `--`: `bash -o 2>/dev/null pipefail -lc 'X'` is `bash -o pipefail -lc 'X'`.
            m = _SHELL_REDIRECT.match(w)
            if m:
                if not skip and (c_set or shell == 'ksh') and q is None:
                    cands.append(i)
                rtarget = 0 if m.group(1) else 1
                continue
        if skip:
            skip -= 1
            continue
        if not ended:
            if w in ('--', '-'):
                ended = True
                continue
            if w.startswith('--'):
                skip = 1 if w in _SHELL_LONG_VALUE else 0
                continue
            if len(w) > 1 and w[0] in '-+':
                body = w[1:]
                c_set = c_set or 'c' in body
                s_set = s_set or 's' in body
                # zsh and ksh93 know `-o` only (their `-O` is a plain letter or an error: `zsh -Oo errexit -c X` is -O, then -o errexit, -c)
                letters = 'o' if shell in _ATTACHED_VALUE_SHELLS else 'oO'
                k = min((body.find(ch) for ch in letters if ch in body), default=-1)
                if shell in _ATTACHED_VALUE_SHELLS and 0 <= k < len(body) - 1:
                    # zsh and ksh93 read the rest of the word as the VALUE of the option (`-oerrexit`, `-eoerrexit`, `-ocomplete_aliases`):
                    # the next word is no value. `c` stays set when it is in the value, as zsh reads `-Oc X` as a command (over-reading is
                    # the fail-closed side: the word after is judged as a command string).
                    skip = 0
                else:
                    skip = sum(body.count(ch) for ch in letters)
                continue
        if c_set:
            cands.append(i)
            return 'command', cands
        if shell == 'ksh' and not s_set:
            return 'command', [i]
        return ('stdin', []) if s_set else ('file', [i])
    return ('command' if c_set or cands else 'stdin'), cands


def _shell_words_after(text, state, p):
    """The words of `text` from `p` to the end of the segment, as _shell_invocation reads them, lazily:
    (plain word, quoted, start, end). Plain is the word with its quotes and escaping backslashes taken off;
    quoted is whether it opens with a quote. The segment ends at an unquoted `;`, `|`, `&` (not the one of
    `2>&1` or `&>`), `)` or newline."""
    n = len(text)
    i = p
    while i < n:
        while i < n and text[i] in ' \t':
            i += 1
        if i >= n:
            return
        s = i
        quoted = (text[i] in '"\'' and not state[i]) or (text[i] == '$' and text[i + 1:i + 2] in ('"', "'") and not state[i])
        plain = []
        while i < n:
            ch = text[i]
            if state[i]:
                plain.append(ch)
                i += 1
                continue
            if ch == '|' and _is_clobber_bar(text, i):
                plain.append(ch)        # `>|f`: the bar belongs to the redirection word
                i += 1
                continue
            if ch in ' \t\n;|)':
                break
            if ch == '&' and text[i + 1:i + 2] != '>' and (i == s or text[i - 1] not in '<>'):
                break
            if ch == '\\' and i + 1 < n:
                plain.append(text[i + 1])
                i += 2
                continue
            if ch not in '"\'':
                plain.append(ch)
            i += 1
        if i == s:
            return
        yield ''.join(plain), quoted, s, i


_WORD_RE = re.compile(r'[^\s;|&()<>]+')


def _quoted_shell_names(text, state):
    """(start, end, name) of every WORD that holds a quote or a backslash and reads, with its quotes taken off, as a shell name
    (`"bash"`, `'/bin/bash'`, `/bin/'sh'`, `\\zsh`): the shell matches the unquoted word, whatever way it was written. The word must start
    outside any quote and end outside it (`'bash` of `echo 'bash -c x'` has no closing quote in its word). One pass over the words."""
    out = []
    for m in _WORD_RE.finditer(text):
        w = m.group(0)
        if not ("'" in w or '"' in w or '\\' in w) or state[m.start()] or state[m.end() - 1]:
            continue
        # the word as the tokenizer reads it: quotes and backslashes off, and an ANSI-C `$'..'` / locale `$".."` string decoded
        toks = _tokens(w, unescape=True)
        if len(toks) != 1:
            continue
        name = toks[0][0].rsplit('/', 1)[-1]
        if name in ('bash', 'sh', 'zsh', 'dash', 'ksh'):
            out.append((m.start(), m.end(), name))
    return out


def _shell_script_ranges(text, state):
    """Ranges of the quoted command strings of every shell in `text` (what `bash -lc "X"` runs): kept as
    code, not blanked as prose. The WHOLE word is kept (`bash -lc "a"'; b'` holds two quoted pieces, `$'..'` is one), and a
    shell named inside a string or among the words an earlier one has read (`bash -o bash -o bash ...`) is not read again:
    that keeps the scan linear."""
    out = []
    resume = 0
    found = [(m.start(), m.end(), m.group(0)) for m in re.finditer(r'(?<![\w.-])(?:bash|sh|zsh|dash|ksh)(?![\w-])', text)
             if not state[m.start()]]
    found += _quoted_shell_names(text, state)
    found.sort()
    for start, end, name in found:
        if start < resume:
            continue
        seen = []

        def feed():
            for item in _shell_words_after(text, state, end):
                seen.append(item)
                yield item[0], item[1]
        kind, cands = _shell_invocation(feed(), name)
        # the last word read may be the operand: it stays open for a shell that starts there
        resume = seen[-2][3] if len(seen) > 1 else end
        for c in cands if kind == 'command' else ():
            if seen[c][1]:
                out.append((seen[c][2], seen[c][3]))
    return out


def _script_arg_ranges(text):
    """Ranges of a quoted script passed to an interpreter via -c/-e: this is
    RUNNING CODE."""
    out = []
    state = _quote_map(text)
    out.extend(_shell_script_ranges(text, state))
    for m in re.finditer(r'(?<![\w-])(python3?|bash|sh|zsh|node|perl|ruby|php)\s+(-\w|--\w+)', text):
        if m.group(2) not in SCRIPT_FLAGS:
            continue
        k = m.end()
        while k < len(text) and text[k] in ' \t':
            k += 1
        k = _past_string_dollar(text, k)
        if k < len(text) and text[k] in ('"', "'"):
            k += 1
            j = k
            while j < len(text) and state[j]:
                j += 1
            out.append((k, j))
    # More running code, same reading: the quoted LITERAL handed to a shell that runs it again.
    #   eval 'X'                    eval joins ALL its arguments with spaces and runs the result, so every
    #                               quoted argument up to the end of the segment is script text
    #                               (`eval true ';' 'rm -rf x'`, `eval -- 'X'`, `eval a "rm -rf x"`)
    spans = _logical_spans(text, state)
    out.extend(_eval_spans(text, state, spans)[1])
    #   bash <<< 'X'  /  bash<<<'X'  /  bash -x <<< 'X'    a shell's here-string is its script, wherever the
    #                               `<<<` sits in the segment of a shell (or of source / `.`)
    out.extend(_herestring_ranges(text, state, spans))
    #   The same two readings on the text with its top-level `$( )` cut out (_flat_view): `x=$(echo 1) eval 'X'` has eval for its
    #   command, but the segment cut at the `$(` leaves it in the tail of the substitution's own segment. The ranges are mapped back.
    view = _flat_view(text)
    if view is not None:
        flat, cuts = view
        fstate = _quote_map(flat)
        fspans = _logical_spans(flat, fstate)
        for a, b in _eval_spans(flat, fstate, fspans)[1] + _herestring_ranges(flat, fstate, fspans):
            out.append((_unflat(a, cuts), _unflat(b, cuts)))
    #   source <(echo 'X')  /  . <(printf 'X')    the quoted text inside the process substitution
    for m in re.finditer(r'(?<![\w-])(?:source|\.)\s+<\(', text):
        j = m.end()
        while j < len(text) and (state[j] or text[j] != ')'):
            if state[j] and (j == 0 or not state[j - 1]):
                k = j
                while k < len(text) and state[k]:
                    k += 1
                out.append((j, k))
                j = k
                continue
            j += 1
    return out


def scannable(cmd):
    """The part of the command that ACTUALLY runs. See the module header."""
    data, code = _heredoc_body_ranges(cmd)
    text = _blank_ranges(cmd, data)
    text = _blank_ranges(text, _comment_ranges(text))
    keep = _script_arg_ranges(text)
    text = _blank_ranges(text, _prose_quote_ranges(text, keep, code))
    # LAST, on purpose: every range above is an offset into the ORIGINAL text, and a continuation joined
    # earlier would shift them. It also has to come after the heredoc and comment blanking: a data heredoc
    # whose line ends in a backslash would otherwise swallow its own terminator line (and everything after
    # it would read as heredoc data), and a comment ending in a backslash would swallow the next line.
    return _join_continuations(text)


def _join_continuations(text):
    """Remove every backslash-newline that the shell removes: outside single quotes (in double quotes
    and unquoted alike). `r\\<newline>m -rf x` runs `rm -rf x`; the gate has to read it as one word.

    Walks the text once (linear). An escaped backslash (`\\\\`) consumes its pair, so `\\\\<newline>` is
    a literal backslash and a real line break, not a continuation.
    """
    if '\\\n' not in text:
        return text
    out, i, q = [], 0, 0  # q: 0 unquoted, 1 single quote, 2 double quote
    n = len(text)
    escaped = set()     # for _comment_opens: the indexes of the characters a backslash escaped
    while i < n:
        ch = text[i]
        if q == 1:
            out.append(ch)
            if ch == "'":
                q = 0
            i += 1
            continue
        if ch == '\\' and i + 1 < n:
            escaped.add(i + 1)
            if text[i + 1] == '\n':
                i += 2
                continue
            out.append(ch)
            out.append(text[i + 1])
            i += 2
            continue
        if q == 0 and ch == '`':
            # a backtick substitution is a scope of its own: a quote in its body ends with it, and a backslash-newline in it
            # is removed like anywhere else. The body is NOT read for its own quotes (the shell unescapes it first, so the raw
            # text may read them differently): every backslash-newline in it goes, quoted or not, the direction that exposes more
            end = _backtick_end(text, i)
            if end is not None:
                out.append('`' + text[i + 1:end - 1].replace('\\\n', '') + '`')
                i = end
                continue
        if q == 0 and ch == '#' and _comment_opens(text, i, escaped):
            # An unquoted `#` at the start of a word opens a comment that ends at the newline; a backslash
            # in front of that newline is just a character of the comment, NOT a continuation. Joining it
            # would swallow the next line (a command that really runs) into the comment's line.
            j = text.find('\n', i)
            j = n if j < 0 else j
            out.append(text[i:j])
            i = j
            continue
        if q == 0 and ch == '$' and text.startswith('$', i + 1):
            out.append('$$')    # the process id: its second `$` must not open an ANSI-C string
            i += 2
            continue
        if q == 0 and ch == '$' and text.startswith("'", i + 1):
            # `$'...'` ends at the first quote no backslash escapes, and a backslash-newline inside it is kept (as in
            # single quotes). An unterminated one is read flat: its `'` opens nothing, the rest stays visible.
            end = _ansi_c_end(text, i)
            if end is None:
                out.append("$'")
                i += 2
            else:
                out.append(text[i:end])
                i = end
            continue
        if ch == "'" and q == 0:
            q = 1
        elif ch == '"':
            q = 2 if q == 0 else 0
        out.append(ch)
        i += 1
    return ''.join(out)


def _is_clobber_bar(text, i):
    """Is the `|` at `i` (an unquoted one) the second character of a clobbering redirection `>|`? Fail closed: only when the `>` before
    it is itself an operator (a quoted one is followed by its closing quote, not by the bar; an escaped one is caught here by an odd run
    of backslashes) and is not the end of `>>`, `&>` or `<>` (`>>|`, `&>|` are syntax errors and a pipe after them is cut). `>||` is cut at
    the `||` (DELIMS lists it first). In doubt the bar is a pipe."""
    if i < 1 or text[i - 1] != '>':
        return False
    k = i - 2
    while k >= 0 and text[k] == '\\':
        k -= 1
    if (i - 2 - k) % 2:
        return False                # `\>|`: the `>` is a literal, the bar is a pipe
    return k < 0 or text[k] not in '>&<'


def _segment_spans(text, state=None):
    r"""(start, end) of every logical segment: the boundaries segments() cuts at. An ESCAPED delimiter
    (`\;`) still cuts, on purpose: over-splitting is the fail-closed direction for every command that
    re-parses its joined arguments through a shell (watch, parallel, ...), and the text after the cut is
    judged as a command of its own."""
    if state is None:
        state = _quote_map(text)
    n = len(text)
    spans, start, i = [], 0, 0
    while i < n:
        if state[i]:
            i += 1
            continue
        hit = next((d for d in DELIMS if text.startswith(d, i)), None)
        if hit == '|' and _is_clobber_bar(text, i):
            i += 1      # `>|f` is the clobbering redirection, not a pipe: the command goes on after its target
            continue
        if hit:
            spans.append((start, i))
            i += len(hit)
            start = i
            continue
        if text[i] == '&' and not (i + 1 < n and text[i + 1] == '>') \
                and not (i > 0 and text[i - 1] in '<>'):
            spans.append((start, i))
            i += 1
            start = i
            continue
        i += 1
    spans.append((start, n))
    return spans


def segments(text):
    """Logical segments (&&, ||, ;, |, &, newline, $(, backtick) -- quote-aware.

    A naive split lets a '|' inside a quoted grep pattern open a fake new
    segment, making the pattern's next word look like a command name.

    A single `&` (run in the background) ends a segment too: `true & rm x` runs both. It is NOT a
    delimiter inside `&&`, `&>` / `&>>` (redirect both streams) or `>&` / `<&` / `2>&1` (file
    descriptor duplication): cutting those apart would make the word after them a fake command.
    """
    return [p for p in (text[a:b].strip() for a, b in _segment_spans(text)) if p]


class _QWord(str):
    """A word the tokenizer read that STARTS inside a quote (`'>a b'`, `"> f"`, `$'>f'`): an operator character at its start is
    text, not a redirection. An ordinary str otherwise; only _skip_redirects looks at the type."""
    __slots__ = ()


def _tokens(seg, unescape=False):
    """Quote-aware word splitting. Items: (text without quotes, had a
    whitespace inside a quote).

    unescape=True also removes the shell's own backslashes (unquoted `\\;` -> `;`; in double quotes only
    before `$` `` ` `` `"` `\\`; none in single quotes): the words the command RECEIVES. eval needs them,
    it parses its joined arguments as a script again."""
    state = _quote_map(seg)
    pspans = _param_spans(seg, state)
    toks, cur, had_space, i = [], [], False, 0
    lead_quoted = False  # the word being read started inside a quote (or an ANSI-C string): see _QWord
    dollars = 0         # the unquoted, unescaped `$` characters right before i: an odd count ends in the `$` of a `$$`
    escaped_at = -1     # the index a backslash just escaped
    cut = False         # a NUL of the zsh reading cut the word: the rest of the word is not part of the name
    while i < len(seg):
        ch = seg[i]
        if cut:
            if state[i] == 0 and ch in ' \t':
                cut = False
            else:
                i += 1
                continue
        if i in pspans:
            # `${ ... }` is ONE word, a blank inside it does not end the word (`x=${y:-a b} rm`): kept as written.
            chunk = seg[i:pspans[i]]
            cur.append(chunk)
            if any(c in ' \t\n' for c in chunk):
                had_space = True
            dollars = 0
            i = pspans[i]
            continue
        if ch == '$' and state[i] == 0 and i != escaped_at and i + 1 < len(seg) and dollars % 2 == 0:
            # `$'...'` and `$"..."` are WORDS the shell builds, not a `$` and a quote: `$'rm'`, `$'\x72m'` and `$"rm"` run `rm`.
            # The ANSI-C string is decoded (`_ansi_c_decode`), the locale string is a double quote with its `$` dropped. An
            # ANSI-C string with no closing quote is refused by the shell and read flat here (as _quote_map reads it).
            if seg[i + 1] == "'":
                end = _ansi_c_end(seg, i)
                if end is not None:
                    if _reading['zsh']:
                        dec, cut = _zsh_decode(seg[i + 2:end - 1])
                    else:
                        dec = _ansi_c_decode(seg[i + 2:end - 1])
                    if not cur:
                        lead_quoted = True
                    cur.append(dec)
                    if any(c in ' \t\n' for c in dec):
                        had_space = True
                    i = end
                    dollars = 0
                    continue
            elif seg[i + 1] == '"':
                i += 1
                dollars = 0
                continue
        if ch == '$' and state[i] == 0 and i != escaped_at:
            dollars += 1
        else:
            dollars = 0
        if ch == '\\' and i != escaped_at and state[i] == 0 and not unescape and i + 1 < len(seg) and seg[i + 1] in ' \t':
            # An escaped blank is a character of the word, not its end: `>f\ g` is ONE word (a redirection with the target
            # `f g`), `x=a\ b` one assignment, `my\ cmd` one command name. The backslash is dropped, as the shell drops it, and
            # the word counts as one that held a blank (like a quoted one). Only unquoted: inside quotes a blank never ends a
            # word. (unescape=True does the same below, for every escaped character.)
            cur.append(seg[i + 1])
            had_space = True
            dollars = 0
            i += 2
            continue
        if ch == '\\' and i != escaped_at and state[i] != 1 and i + 1 < len(seg):
            escaped_at = i + 1      # (a backslash an earlier backslash escaped escapes nothing: `\\$'rm'`)
        if unescape and ch == '\\' and i + 1 < len(seg) and state[i] != 1:
            nxt = seg[i + 1]
            if state[i] == 0 or nxt in '$`"\\':
                cur.append(nxt)
            else:
                cur.append(ch)
                cur.append(nxt)
            i += 2
            continue
        if not state[i] and ch in ' \t':
            if cur:
                toks.append((_QWord(''.join(cur)) if lead_quoted else ''.join(cur), had_space))
                cur, had_space = [], False
            lead_quoted = False
            i += 1
            continue
        if not state[i] and ch in ('"', "'"):
            if not cur:
                lead_quoted = True
            i += 1
            continue
        if state[i] and ch in ' \t':
            had_space = True
        cur.append(ch)
        i += 1
    if cur:
        toks.append((_QWord(''.join(cur)) if lead_quoted else ''.join(cur), had_space))
    return toks


# --- Wrapper commands ---------------------------------------------------
# The gate looks at the FIRST word of a segment as the command name. Without
# this, any wrapper that takes a command as an ARGUMENT would carry a banned
# command past it: `ls /tmp | xargs rm`, `find . -exec rm {} ;`,
# `timeout 5 rm /tmp/x`, `bash -c "rm ..."`.
#
# The LIMIT that must be stated: nested-script inspection only goes ONE
# level deep -- the token extraction does not unwind backslash-escaped
# quoting recursively:
#     bash -c "rm -rf /tmp/x"              -> BLOCKED
#     bash -c "bash -c \"rm -rf /tmp/x\""  -> PASSES
# This guards against accidental wrapping, not a determined bypass -- which
# fits the gate's purpose (governing cooperating agents), but nobody should
# assume it's complete. Also still open: `ssh host rm ...` -- that runs on a
# remote machine and would need its own rule, not wrapper detection.
_TRANSPARENT = ('exec', 'command', 'time', 'nohup', 'env', 'builtin', 'noglob', 'nocorrect')
_PREFIX_WRAPPERS = ('xargs', 'timeout', 'nice', 'ionice', 'stdbuf', 'watch', 'parallel',
                    'flock', 'chroot', 'setsid', 'unbuffer')
_FIND_EXEC = ('-exec', '-execdir', '-ok', '-okdir')
_SHELLS = ('sh', 'bash', 'zsh', 'dash', 'ksh')
# Flags that take their value as a SEPARATE word (xargs -I {} / -n 1 / -P 4).
_VALUE_FLAGS = ('-I', '-i', '-n', '-P', '-L', '-s', '-d', '-E', '-a',
                '--max-args', '--max-procs', '--delimiter', '--replace', '--arg-file')
_NUMERIC = re.compile(r'^[0-9]+(\.[0-9]+)?[smhd]?$')
# Explicit depth limit alongside the loop guard (sub != cmd): so a future
# change can never recurse without bound. Exceeding it BLOCKS, it does not
# pass through -- what the gate cannot follow, it does not allow.
_MAX_NEST = 8
# Limits of the command-substitution inspection (see shell_subst.py). Past any of
# them the gate DENIES: what it cannot finish reading inside the hook timeout it
# does not wave through. 256 KiB and 256 bodies are far above anything a real call
# carries; 4 s leaves the 10 s hook timeout a wide margin.
MAX_CMD_CHARS = 262144
MAX_SUBST_BODIES = 256
# Total text of all bodies judged (a body nested k deep is read k times): half the call cap, so a body
# that is most of the command is refused before it is read again (the cost of a hostile one).
MAX_SUBST_CHARS = 131072
INSPECT_SECONDS = 4.0
_budget = {'bodies': 0, 'chars': 0, 'deadline': None}
# Which reading of an ANSI-C string the tokenizer uses in the pass that runs: bash's (False) or zsh's (True), see check_bash.
_reading = {'zsh': False}


def _blank_parens(seg):
    """`(` -> space, so `(rm x)` finds its command. A `(` inside a double-quoted command substitution stays:
    blanking the `$(` there would break the region _quote_map reads as one quoted piece, and the nested
    quotes would pair the wrong way round again (`x="$(grep "a" f)"`). The text of such a region is judged
    through its body (shell_subst), not as words of this segment."""
    if '(' not in seg:
        return seg
    state = _quote_map(seg)
    out = list(seg)
    for i, ch in enumerate(seg):
        if ch == '(' and not (state[i] == 2 and i > 0 and seg[i - 1] == '$'):
            out[i] = ' '
    return ''.join(out)


def _bare_tokens(seg):
    return [(t, sp) for t, sp in _tokens(_blank_parens(_space_herestrings(seg))) if t]


def _fd_prefix_start(seg, j):
    """Where the descriptor word in front of the operator at `j` starts (`0<<<x`, `{v}<<<x`), or `j` when there is none. The prefix is
    a whole word: a number or a `{name}` that follows a blank or a command delimiter (or the start), within 80 characters."""
    k = j
    if k and seg[k - 1] == '}':
        o = seg.rfind('{', max(0, k - 80), k)
        if o >= 0 and re.fullmatch(r'\{[A-Za-z_][A-Za-z0-9_]*\}', seg[o:k]) and (o == 0 or seg[o - 1] in ' \t\n;|&('):
            return o
        return j
    while k and seg[k - 1] in '0123456789' and k > j - 80:
        k -= 1
    if k < j and (k == 0 or seg[k - 1] in ' \t\n;|&('):
        return k
    return j


def _space_herestrings(seg):
    """`bash<<<'X'` is one word to the tokenizer; the shell reads `bash` and a here-string. Put spaces
    around every UNQUOTED `<<<`; a descriptor in front of it (`0<<<x`, `{v}<<<x`) stays one word with the operator."""
    if '<<<' not in seg:
        return seg
    state = _quote_map(seg)
    out, last = [], 0
    for m in re.finditer('<<<', seg):
        if state[m.start()]:
            continue
        start = max(_fd_prefix_start(seg, m.start()), last)
        out.append(seg[last:start])
        out.append(' ' + seg[start:m.end()] + ' ')
        last = m.end()
    out.append(seg[last:])
    return ''.join(out)


def _after_wrapper(toks, i):
    """Index of the first command-name candidate after the wrapper (past
    its flags and any leading number)."""
    j = i + 1
    while j < len(toks):
        t = toks[j][0]
        if t.startswith('-'):
            j += 2 if t in _VALUE_FLAGS else 1
            continue
        if _NUMERIC.match(t):  # timeout 5 CMD, nice 10 CMD
            j += 1
            continue
        return j
    return None


def _plain(word):
    """A command word the way the shell reads it: unquoted backslashes dropped (`\\rm` and `r\\m` run
    `rm`). Quotes are already gone (_tokens). The word is only ever used to be COMPARED."""
    return word.replace('\\', '')


# Words that open or continue a compound command: the real command name is the NEXT word. Only ever
# looked at in FIRST position of a segment -- `git commit -m "... then rm ..."` and `man rm` start with
# another word, so a word of this list inside an argument is never read as one.
_SHELL_KEYWORDS = frozenset(('if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', '}'))


def _skip_shell_syntax(toks, i):
    """Index past the shell syntax that can stand in front of a segment's command name:
    compound-command keywords (`then rm`, `do rm`, `else rm`), `{` / `}`, `!`, a `case` header
    (`case x in`) or a case pattern (`a) rm`, `a|b)` is cut at the `|` first), and a function
    definition (`f() { rm x; }` reads `f) {`, `function f {`, `function f() {`). No iteration cap: every
    branch moves `i` forward by at least one word, so the walk is linear in the words and ends. A cap would
    stop in front of a keyword and read IT as the command name, which fails open."""
    while i < len(toks):
        w = _plain(toks[i][0])
        if w in _SHELL_KEYWORDS:
            i += 1
            continue
        if w in (')', '){'):
            # What is left of `function f() {` / `function f(){` after the name was skipped.
            i += 1
            continue
        if w == 'case':
            # `case WORD in`: skip through the `in`.
            j = i + 1
            while j < len(toks) and _plain(toks[j][0]) != 'in' and j < i + 4:
                j += 1
            i = j + 1 if j < len(toks) and _plain(toks[j][0]) == 'in' else i + 1
            continue
        if w == 'function':
            i += 2
            continue
        # `f() {` / `f () {` / `f(){`: _bare_tokens blanked the `(`, leaving `f` then `)` (then `{`), or
        # `f` then `){`. A lone `(rm)` has no `{` after its `)`, so a subshell is not mistaken for this.
        if i + 1 < len(toks) and not toks[i][1]:
            nxt = toks[i + 1][0]
            if nxt == '){':
                i += 2
                continue
            if nxt == ')' and i + 2 < len(toks) and toks[i + 2][0] == '{':
                i += 3
                continue
        # A case pattern ending in `)` (the `(` was blanked by _bare_tokens): `a) rm`, or `b) rm` after `a|`.
        # Only when more words follow: a lone `rm)` is `(rm)`, a subshell, and its name must stay readable.
        if len(w) > 1 and w.endswith(')') and '(' not in w and not toks[i][1] and i + 1 < len(toks):
            i += 1
            continue
        return i
    return i


def _skip_redirects(toks, i):
    """The shell takes a redirection out before it looks for the command: `2>/dev/null rm x`, `>f rm x`, `<<< a rm x`,
    `3>&1 rm x` all run `rm`. Skip the redirection words (and the target word of one that has it separate) at `i`.
    A word that holds whitespace is still a redirection when it STARTS with an unquoted operator: `>'f g' rm`, `>"f g" rm`,
    `>$'f g' rm`, `>f\\ g rm`, `{v}>'f g' rm` take a target with a blank in it, and the quote or the escape belongs to ONE word with
    the operator (a blank inside the word does not end it). A word that STARTS inside a quote (_QWord: `'>a b' rm`) is text, no
    redirection. Same operator reading as a shell's own options (_SHELL_REDIRECT)."""
    while i < len(toks) and not isinstance(toks[i][0], _QWord):
        m = _SHELL_REDIRECT.match(toks[i][0])
        if not m:
            break
        i += 1 if m.group(1) else 2
    return i


def command_index(toks):
    """Index of the segment's ACTUAL command name, seeing through wrappers.

    Environment assignments (FOO=bar), redirections (`2>/dev/null rm`), transparent prefixes (exec, env, ...)
    and wrappers (xargs, timeout, ...) are skipped. None if there is no
    command name.
    """
    i = _skip_shell_syntax(toks, 0)
    for _ in range(12):  # bounded chain length -- never loop forever
        while True:
            before = i
            while i < len(toks) and re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', toks[i][0]):
                i += 1
            i = _skip_redirects(toks, i)
            if i == before:
                break
        if i >= len(toks):
            return None
        base = os.path.basename(_plain(toks[i][0]))
        if base in _TRANSPARENT:
            i += 1
            continue
        if base in _PREFIX_WRAPPERS:
            nxt = _after_wrapper(toks, i)
            if nxt is None:
                return None
            i = nxt
            continue
        return i
    return None


def _sub_scripts(toks, idx):
    """The script a segment's command hands to a shell to RUN again: a shell's -c script, `bash -c 'X'`.
    eval's arguments and a here-string are read at TEXT level (_eval_scripts, _herestring_scripts): their
    real segment can span an escaped `;`.
    KNOWN LIMIT (stated in the CHANGELOG): only text that is LITERAL in the command is read. A script
    built from a variable (`eval "$A$B"`, `source "$f"`) is not followed; the gate governs cooperating
    agents and does not claim to be a sandbox (see the wrapper note above).
    """
    if idx is None:
        return []
    if os.path.basename(_plain(toks[idx][0])) not in _SHELLS:
        return []
    out = []
    for k in range(idx + 1, len(toks)):
        if toks[k][0] in ('-c', '--command') and k + 1 < len(toks):
            out.append(toks[k + 1][0])
            break
    # The same words read the way a shell reads its options (_shell_invocation): `-lc`, `-x -c`, `--norc -c`,
    # `-c --`, `-o pipefail -c`, a redirection between them. The plain `-c` reading above stays: it only adds.
    rest = toks[idx + 1:]
    kind, cands = _shell_invocation(((t, None) for t, _sp in rest), os.path.basename(_plain(toks[idx][0])))
    for c in cands if kind == 'command' else ():
        if rest[c][0] not in out:
            out.append(rest[c][0])
    return out


_ECHO_UNREADABLE = object()


def _literal_echo_script(body):
    """The text `echo` / `printf` would print, when `body` is exactly such a command: the script a
    `source <(echo 'X')` reads. None for any other body (its own bodies are judged on their own).

    FAIL CLOSED where the printed text is not the text written: a backslash (escapes under `echo -e`, zsh's
    echo, `xpg_echo`, printf's `\\x72m`), a `%` in a printf format (`%b`), `echo -e` / `-E`, or a printf
    option. Those return _ECHO_UNREADABLE and the caller denies; modelling them would be a second shell.
    """
    toks = _tokens(body.strip())
    idx = command_index(toks)
    base = os.path.basename(_plain(toks[idx][0])) if idx is not None else ''
    if base not in ('echo', 'printf'):
        return None
    if '\\' in body or (base == 'printf' and '%' in body):
        return _ECHO_UNREADABLE
    args = [t for t, _sp in toks[idx + 1:]]
    k = 0
    if base == 'echo':
        # Only the LEADING option words are options: `echo rm -rf x` prints "rm -rf x", dash words and all.
        while k < len(args) and re.fullmatch(r'-[neE]+', args[k]):
            if re.search('[eE]', args[k]):
                return _ECHO_UNREADABLE
            k += 1
        words = args[k:]
    else:
        if args and args[0] == '--':
            k = 1
        if k < len(args) and args[k].startswith('-'):
            return _ECHO_UNREADABLE  # printf -v prints nothing, and other options are not modelled
        # No `%` in the format: the format alone is printed, extra arguments are ignored.
        words = args[k:k + 1]
    return ' '.join(words) if words else None


def _is_coordinator_push_allowed():
    """True only when THIS process is running inside one of the main agent's
    OWN tmux sessions, never a sub-agent's ("agent-<name>"). Deliberately NOT
    cwd-based: agent_id_from_cwd() falls back to the last path component for
    any cwd outside <install> and <install>/agents/<id> (e.g. a shared
    worktree under ~/worktrees/, which the coordinator AND sub-agents both
    operate in for delegated dev work), so cwd cannot tell the two apart
    there. The tmux session name is set once at process launch and is
    invariant to `cd`, including into a worktree.

    Two independent checks, either one grants:
      1. FLEET_COORDINATOR_PUSH_ALLOWED=1 -- exported only by channels.sh
         at coordinator-session startup, never by the sub-agent spawn path
         (agent-process-spawn.ts). An env var survives `cd` and a tmux
         rename, so this is the stronger of the two signals.
      2. The live tmux session name matches one of the coordinator's own
         session templates: "<main_id>-channels" (the long-lived channels
         session, main-agent.ts channelsSessionName()), "<main_id>-worker"
         and "<main_id>-worker-fast" (the background task workers,
         agent-worker.ts ctxSlow/ctxFast), or "agent-<main_id>" (the generic
         agentSessionName() template in agent-process-session.ts, which is
         reserved for sub-agents everywhere ELSE in the codebase -- but this
         install has run its actual coordinator under exactly that session
         since 2026-09-15, independently confirmed live via tmux
         list-sessions + capture-pane). The security cost of including it is
         zero: "agent-<main_id>" is a single specific string only the main
         agent's own id can produce, so it grants no additional session --
         "agent-<sub-agent-name>" for any other name is untouched and still
         blocked below.

    Both checks are spoofable by a sub-agent that renames its own tmux
    session or forges the env var into its own process -- this governs
    cooperating agents, not a determined attempt to bypass. Fails closed
    (False) on any error -- no positive proof, no exemption.
    """
    if os.environ.get('FLEET_COORDINATOR_PUSH_ALLOWED') == '1':
        return True
    try:
        main_id = ledger_lib.main_agent_id()
        allowed = {
            '%s-channels' % main_id,
            '%s-worker' % main_id,
            '%s-worker-fast' % main_id,
            'agent-%s' % main_id,
        }
        out = subprocess.run(
            ['tmux', 'display-message', '-p', '#S'],
            capture_output=True, text=True, timeout=3,
        )
        if out.returncode != 0:
            return False
        return out.stdout.strip() in allowed
    except Exception:
        return False


def _flat_extra_segments(flat, known):
    """The segments of `flat` (_flat_text of the command text, or None), the text read the way the OUTER shell sees it, with every
    top-level unquoted `$( )` substitution cut out and replaced by one word (`S`), that `segments` did not already give
    (`known`): `x=$(echo 1) rm y` is the assignment `x=S` in
    front of the command `rm`, but `segments` cuts at the `$(` and the text after the closing `)` becomes the tail of the
    BODY's segment (`echo 1) rm y`), where `rm` is an argument of echo. The same for a substitution as the target of a
    redirection in front of the name (`>$(echo f) rm y`). Only the segments that differ are returned (the body of each
    substitution is judged on its own by check_bash, and a segment without one is already read), so the work stays one
    more linear pass. A word `S` is never a banned name, so a segment read this way can only add a refusal where a banned
    name stands in command position after the substitution."""
    return [] if flat is None else [s for s in segments(flat) if s not in known]


def _flat_text(text):
    """`text` with every top-level `$( )` substitution replaced by the one word `S` (the outer shell's view of the command line),
    or None when there is none. The readings that work on the text and not on a segment (eval's arguments, a here-string next to a
    shell) take this text too: `x=$(echo 1) eval 'X'` is the assignment, then eval, but the segment cut at the `$(` leaves
    eval in the tail of the BODY's segment."""
    view = _flat_view(text)
    return None if view is None else view[0]


def _flat_view(text):
    """(`text` with every top-level `$( )` replaced by the one word `S`, the (start, end) spans that were cut out), or None when there
    is no `$( )` to cut. The spans map a position of the flat text back to `text` (_unflat)."""
    if '$(' not in text:
        return None
    spans = []
    shell_subst.top_bodies(text, False, MAX_SUBST_BODIES + 1, None, spans)
    if not spans or len(spans) > MAX_SUBST_BODIES:
        # past the cap the substitution loop of _check_bash refuses the whole command: nothing to read in a flat copy of it
        return None
    out, last = [], 0
    for a, b in spans:
        out.append(text[last:a])
        out.append('S')
        last = b
    out.append(text[last:])
    return ''.join(out), spans


def _unflat(pos, spans):
    """The position in the original text of position `pos` of the flat text of _flat_view: a position at or before a cut-out `S`
    is shifted by the cuts in front of it, one past it by that cut too (the end of a range that ends right after the `S` is the
    end of the substitution)."""
    delta = 0
    for a, b in spans:
        if pos <= a - delta:
            break
        delta += b - a - 1
    return pos + delta


def check_bash(cmd, agent_id=None, _depth=0):
    """Judge a command. The fleet's Bash tool runs zsh and scripts run bash, and the two read an ANSI-C string `$'...'`
    differently (`$'rm\\x'` is `rm` for zsh and not for bash), so a command that holds one is judged TWICE, once with each
    reading of the strings: it is refused when either reading names a banned command. The over-refusal on the other shell is
    the price (the same direction as the unicode escapes on bash 3.2). A nested script or body is judged under the reading of
    the pass that found it."""
    if _depth > 0:
        return _check_bash(cmd, agent_id, _depth)
    if len(cmd) > MAX_CMD_CHARS:
        block('A parancs tul nagy (%d karakter, a hatar %d): a kapu nem tudja '
              'atvizsgalni, ezert nem engedi at. Nagy szoveget fajlba ird a Write '
              'tool-lal.' % (len(cmd), MAX_CMD_CHARS), agent_id, 'Bash')
    _budget['bodies'] = 0
    _budget['chars'] = 0
    _budget['deadline'] = time.monotonic() + INSPECT_SECONDS
    # only a `$` and a quote in the text can make an ANSI-C string (a backslash-newline between them is joined later)
    passes = (False, True) if '$' in cmd and "'" in cmd else (False,)
    try:
        for zsh in passes:
            _reading['zsh'] = zsh
            _check_bash(cmd, agent_id, 0)
    finally:
        _reading['zsh'] = False


def _check_bash(cmd, agent_id=None, _depth=0):
    text = scannable(cmd)
    if _paren_hash(text):
        block('A parancsban egy `)` kozvetlenul egy `#` elott all: a shell ezt attol fuggoen olvassa szokent vagy kommentkent, '
              'hogy a `)` mit zar (csoport, $( ), $(( )), <( ), case-minta), es a mogotte allo szoveg olvasata ezen mulik. '
              'A kapu ezt nem tudja egyertelmuen eldonteni, ezert nem engedi at. Irj szokozt a `)` es a `#` koze.',
              agent_id, 'Bash')
    segs = segments(text)
    flat = _flat_text(text)         # ONE reading of the substitutions of the text, for the segments below and for eval and here-strings
    for seg in segs + _flat_extra_segments(flat, set(segs)):
        toks = _bare_tokens(seg)
        idx = command_index(toks)

        names = []
        # A quoted word containing whitespace is not a command name, it's a
        # string (a test-case list, a message body, a regex pattern).
        if idx is not None and not toks[idx][1]:
            nxt = toks[idx + 1][0] if idx + 1 < len(toks) and not toks[idx + 1][1] else None
            names.append((toks[idx][0], nxt))
        for j, (t, _sp) in enumerate(toks):
            if t in _FIND_EXEC and j + 1 < len(toks) and not toks[j + 1][1]:
                names.append((toks[j + 1][0], None))

        for name, second in names:
            # A trailing `)` is the end of a subshell the `(` of which _bare_tokens blanked: `(rm)`.
            base = os.path.basename(_plain(name)).rstrip(')')
            if base in BANNED_CMDS:
                block('A tiltott parancs: "%s" (a teljes szegmens: %s)' % (base, seg[:160]),
                      agent_id, 'Bash')
            if base == 'git' and second is not None and _plain(second) == 'push' \
                    and not _is_coordinator_push_allowed():
                block('git push: a kozos repoba valo iras kifele mutato, visszafordithatatlan '
                      'muvelet. Commitolni szabad, pusholni nem.', agent_id, 'Bash')

        # The -c script is read from the UNMODIFIED tokens too: _bare_tokens() turns every `(`
        # into a space (so `(rm x)` finds its command), which also cut the `$(` out of a script
        # like `bash -c 'echo "$(rm x)"'` before its body could be read.
        raw_toks = _tokens(_space_herestrings(seg))
        subs = _sub_scripts(toks, idx)
        for extra in _sub_scripts(raw_toks, command_index(raw_toks)):
            if extra not in subs:
                subs.append(extra)
        # `source <(echo 'X')` / `. <(printf 'X')`: the process substitution only PRINTS the script, the
        # sourcing shell runs it. The body itself (`echo ...`) is harmless to the loop below, so read the
        # printed text as a script here. A body that is anything else is judged as a command of its own.
        if idx is not None and os.path.basename(_plain(toks[idx][0])) in ('source', '.'):
            for body in shell_subst.top_bodies(seg, False, 8):
                printed = _literal_echo_script(body)
                if printed is _ECHO_UNREADABLE:
                    block('source/. <(echo|printf ...): a kiirt szoveg backslash-escape, printf formatum vagy '
                          'echo -e miatt mas lehet, mint amit a kapu olvas, ezert nem engedi at.',
                          agent_id, 'Bash')
                if printed and printed not in subs:
                    subs.append(printed)
        for sub in subs:
            if not sub or sub == cmd:
                continue
            if _depth >= _MAX_NEST:
                block('Tul melyen agyazott parancs (%d szint): a kapu nem tudja '
                      'vegigkovetni, ezert nem engedi at.' % _depth, agent_id, 'Bash')
            check_bash(sub, agent_id, _depth + 1)

    # eval re-parses its arguments AFTER the outer shell's unescaping and joins ALL of them: judged here, on the
    # text, because a segment cut at an escaped `;` would hold only the first words of them.
    # The same reading on the text with its top-level `$( )` cut out (_flat_text): `x=$(echo 1) eval 'X'` is the assignment, then eval.
    subs = _eval_scripts(text) + _herestring_scripts(text)
    if flat is not None:
        subs += [s for s in _eval_scripts(flat) + _herestring_scripts(flat) if s not in subs]
    for sub in subs:
        if sub == cmd:
            continue
        if time.monotonic() > _budget['deadline']:
            block('A parancs atvizsgalasa tul sokaig tart: a kapu nem tudja befejezni, '
                  'ezert nem engedi at.', agent_id, 'Bash')
        if _depth >= _MAX_NEST:
            block('Tul melyen agyazott parancs (%d szint): a kapu nem tudja '
                  'vegigkovetni, ezert nem engedi at.' % _depth, agent_id, 'Bash')
        check_bash(sub, agent_id, _depth + 1)

    m = PROTECTED_RE.search(text)
    if m:
        block('Hitelesito adatokat tartalmazo konyvtar: .%s' % m.group(1), agent_id, 'Bash')
    if _env_file_mentioned(text):
        block('.env fajl: hitelesito adatokat tartalmaz.', agent_id, 'Bash')
    if SPOOL_DIR_RE.search(text) and SPOOL_WRITE_RE.search(SPOOL_NOISE_RE.sub(' ', text)):
        block('A gate-audit spool vedett ut: irni, torolni, mozgatni nem szabad (olvasni igen).', agent_id, 'Bash')

    # A command substitution RUNS, also inside double quotes, where the segment
    # splitter above keeps it as text. Each body is judged as a command of its
    # own, one level deeper (the same depth bound as a wrapped -c script).
    for body in shell_subst.top_bodies(cmd, False, MAX_SUBST_BODIES + 1):
        # Every body counts, a blank one too: the reader stops after MAX + 1 bodies, so a gate that
        # skipped blank ones before counting could be filled with them and never see the real one.
        _budget['bodies'] += 1
        if not body.strip():
            if _budget['bodies'] > MAX_SUBST_BODIES:
                block('Tul sok parancs-behelyettesites (tobb mint %d): a kapu nem tudja '
                      'vegigkovetni, ezert nem engedi at.' % MAX_SUBST_BODIES, agent_id, 'Bash')
            continue
        if _budget['bodies'] > MAX_SUBST_BODIES:
            block('Tul sok parancs-behelyettesites (tobb mint %d): a kapu nem tudja '
                  'vegigkovetni, ezert nem engedi at.' % MAX_SUBST_BODIES, agent_id, 'Bash')
        _budget['chars'] += len(body)
        if _budget['chars'] > MAX_SUBST_CHARS:
            block('A parancs-behelyettesitesek szovege egyutt tul nagy (%d karakter felett): '
                  'a kapu nem tudja vegigkovetni, ezert nem engedi at.' % MAX_SUBST_CHARS,
                  agent_id, 'Bash')
        if time.monotonic() > _budget['deadline']:
            block('A parancs atvizsgalasa tul sokaig tart: a kapu nem tudja befejezni, '
                  'ezert nem engedi at.', agent_id, 'Bash')
        if _depth >= _MAX_NEST:
            block('Tul melyen agyazott parancs-behelyettesites (%d szint): a kapu nem '
                  'tudja vegigkovetni, ezert nem engedi at.' % _depth, agent_id, 'Bash')
        check_bash(body, agent_id, _depth + 1)


def check_read(path, agent_id=None, tool_name=''):
    m = PROTECTED_RE.search(path if path.endswith('/') else path + '/')
    if m:
        block('Hitelesito adatokat tartalmazo konyvtar: .%s' % m.group(1), agent_id, tool_name)
    if os.path.basename(path) == '.env':
        block('.env fajl: hitelesito adatokat tartalmaz.', agent_id, tool_name)


def main():
    raw = sys.stdin.read()
    try:
        ev = json.loads(raw)
    except Exception:
        sys.stderr.write('DESTRUKTIV-KAPU: a bemenet nem olvashato, ezert BLOKKOL.\n')
        sys.exit(2)
    tool = ev.get('tool_name') or ''
    inp = ev.get('tool_input') or {}
    cwd = ev.get('cwd') or ''
    _EVENT['session_id'] = ev.get('session_id')
    try:
        agent_id = ledger_lib.agent_id_from_cwd(cwd)
    except Exception:
        agent_id = None
    # Fail-closed on the gate's OWN failure too. block() exits via SystemExit,
    # which "except Exception" does not catch, so a real block still goes
    # through. Every OTHER exception (a future edit's typo, a regex bug) must
    # not silently pass the operation -- a broken gate must never become a
    # permissive one.
    try:
        if tool == 'Bash':
            check_bash(str(inp.get('command') or ''), agent_id)
        elif tool in ('Read', 'Edit', 'Write', 'NotebookEdit'):
            check_read(str(inp.get('file_path') or ''), agent_id, tool)
    except Exception as exc:
        sys.stderr.write('DESTRUKTIV-KAPU: a kapu maga hibara futott (%s: %s), ezert '
                          'BLOKKOL. Ez a kapu hibaja, nem a tied.\n' % (type(exc).__name__, exc))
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
        audited('destructive-gate', main)
