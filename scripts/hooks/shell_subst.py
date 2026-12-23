"""shell_subst.py -- the command-substitution bodies of a shell command line.

WHY: a Bash gate that matches on the text BEFORE the shell expands it does not see
what a command substitution runs. `echo "$(rm -rf x)"` reads as one `echo` with a
quoted string to a segment splitter that (rightly) keeps quoted text together, but
the shell runs `rm -rf x` there. This module reads the command line the way the
shell does and hands back the text of every substitution, so a gate can judge the
body as a command of its own, exactly like the outer one.

What counts as a substitution body (the text between the markers):
  $( ... )      also $(( ... )), whose inner text is then judged like a command
  ` ... `       backquote form (\\` \\$ \\\\ are unescaped first, as the shell does)
  <( ... ) >( ... )   process substitution (command position only)
  an UNQUOTED heredoc body (`<<EOF`): the shell expands it, so a $( ) in it runs.
A `${ ... }` word is a frame of its own: it ends at the first `}` that no quote or nested `${ }` / `$( )`
holds, so a `)` inside it (`${x:-)}`) does NOT close the `$( )` body around it.
Where the shell expands: unquoted text and double quotes. Where it does not:
single quotes, $'...' (ANSI-C), a heredoc with a quoted or backslashed delimiter
(`<<'EOF'`), a comment, a backslash-escaped marker (`\\$(`).

Contract (same as the gates that use it):
  * LINEAR: one pass over the text, an explicit stack, no regex backtracking. Each
    character belongs to at most one top-level body, so recursing on the bodies
    costs at most (nesting depth) x (text length). The caller bounds the depth.
  * top_bodies() returns only the OUTERMOST bodies of `text`, not bodies nested in
    them; the caller recurses on each body (which finds the next level), so it can
    count depth and fail closed past a limit.
  * Unbalanced input never raises: an unterminated substitution takes the rest of
    the text as its body (judge more, never less).

KNOWN, ACCEPTED LIMIT: the closing `)` of a `case` pattern inside a `$( )` ends that
body early (`$(case x in a) rm y;; esac)`): the part after it is read in the outer
context. A determined construction, not an accident; same class as the gates'
other stated limits.
"""
import re

# Delimiter word after `<<` / `<<-`: plain characters, a backslash-escaped one, or a
# quoted run. The alternatives start with disjoint characters, so there is no
# backtracking.
_HEREDOC_WORD = re.compile(r'(-?)[ \t]*((?:[^\s;&|<>()\'"\\]|\\[\s\S]|\'[^\']*\'|"[^"]*")+)')
_BT_UNESCAPE = re.compile(r'\\([\\$`])')
# ${v@P} (prompt-string expansion applied to the VALUE of v). Bounded on every side, and only tried at a `${`,
# so it is linear in the text however hostile the text is.
_PROMPT_EXPAND = re.compile(
    r'\$\{!?(?:[A-Za-z_][A-Za-z0-9_]{0,63}(?:\[[^\]]{0,63}\])?|[0-9]{1,6}|[*@#?$!-])@P\}')
_COMMENT_AFTER = ' \t\n;&|('
# Frames that are text, not command context: a double quote, the word of a `${ }` and a quote run in it.
_TEXT_FRAMES = ('dq', 'par', 'sqd', 'sqa')


def _delim(word):
    """(delimiter text, quoted?) of a heredoc delimiter word."""
    quoted = ("'" in word) or ('"' in word) or ('\\' in word)
    plain = re.sub(r'\\([\s\S])|[\'"]', lambda m: m.group(1) or '', word)
    return plain, quoted


def _heredoc_bodies(text, start, pending):
    """Read the bodies of the heredocs waiting for the newline just before `start`.

    Returns (expanding bodies, index after the last closing line). An unterminated
    heredoc runs to the end of the text, as it does in the shell.
    """
    n = len(text)
    out = []
    pos = start
    for delim, quoted, strip in pending:
        body_start = pos
        while True:
            if pos >= n:
                body_end, pos = n, n
                break
            e = text.find('\n', pos)
            line_end = n if e < 0 else e
            line = text[pos:line_end]
            if (line.lstrip('\t') if strip else line) == delim:
                body_end = pos
                pos = line_end + 1
                break
            pos = line_end + 1
        if not quoted:
            out.append(text[body_start:body_end])
    return out, pos


def _note_prompt_expand(text, i, events):
    """`text[i:]` starts with `${`: record a ${v@P} there. The window keeps the regex's work per `${`
    constant."""
    if events is not None and _PROMPT_EXPAND.match(text, i, i + 160):
        events.append(('D_PROMPT_EXPAND', i))


def top_bodies(text, heredoc_body=False, limit=None, events=None, spans=None):
    """The outermost substitution bodies of `text`, in order of appearance.

    `heredoc_body=True` reads `text` as an unquoted heredoc body: only `$( )`,
    backticks and backslashes mean anything there; quotes are literal.
    `limit`: stop reading once MORE than `limit` bodies were found (the caller denies
    past its own limit, so the rest of a hostile text is not worth reading).
    `events`: an optional list. Each construct the shell RE-SCANS gets a (rule, position) appended:
      E_BACKTICK_IN_DQ    a backtick inside a double-quoted string
      B_UNQUOTED_HEREDOC  a backtick in the body of an unquoted heredoc
      D_PROMPT_EXPAND     ${v@P}
    Only constructs OUTSIDE every substitution of `text` are events: text inside a `$( )` / backquote body
    is read by the caller's recursion as a command of its own, where a heredoc is recognised. Reading it
    here as well mistook the body of `$(cat <<'EOF' ... EOF)` for shell text (a measured false positive).
    NOT events: a backtick in a backquote body, `$( )` in an unquoted heredoc and `$( )` in a double-quoted
    string (the last two are everyday idioms). Positions are relative to `text`.
    `spans`: an optional list. The (start, end) of every OUTERMOST `$( )` substitution of `text` that stands in command text, not
    inside a double quote (a quoted `"$(..)"` is one word already, there is nothing to cut out of it) (the `$(` included, end
    just past the closing `)`, or the end of the text when it is not closed) is appended: the places a caller can cut out
    to read what the outer shell sees around them. Not for a heredoc body (its positions are not those of `text`); a
    backquote or process substitution is not listed (a backquote is a command delimiter for the gates, a `)` is not).
    """
    n = len(text)
    out = []
    stack = []       # frames: [kind, body_start, parens, record, context]
    cmd_frames = 0   # frames that are command context (everything but a double quote and a `${ }` word)
    pending = []     # heredocs opened on the current line, bodies start after its newline
    base = 'hd' if heredoc_body else 'cmd'
    full = False
    i = 0

    def push(kind, body_start, context='cmd'):
        # `context` is only read for a `${ }` frame and its quote runs: the kind of text the `${` stood in
        # ('cmd', 'dq' or 'hd')
        nonlocal cmd_frames
        # last item: the frame stands in quoted text (a double quote, a quote run, a heredoc body, a `${ }` word of such text, or
        # anything inside one): only `spans` reads it
        quoted = bool(stack and stack[-1][5]) or kind in ('dq', 'hd', 'sqd', 'sqa') or (kind == 'par' and context != 'cmd')
        stack.append([kind, body_start, 1, cmd_frames == 0, context, quoted])
        if kind not in _TEXT_FRAMES:
            cmd_frames += 1

    def close(end):
        nonlocal cmd_frames, full
        kind, body_start, _parens, record, _context, quoted = stack.pop()
        if kind not in _TEXT_FRAMES:
            cmd_frames -= 1
        if record and not quoted and spans is not None and not heredoc_body and kind == 'sub':
            spans.append((body_start - 2, min(end + 1, n)))
        if record and kind not in _TEXT_FRAMES:
            body = text[body_start:end]
            out.append(_BT_UNESCAPE.sub(r'\1', body) if kind == 'bt' else body)
            if limit is not None and len(out) > limit:
                full = True

    while i < n and not full:
        c = text[i]
        kind = stack[-1][0] if stack else base

        if kind == 'bt':
            # Closes at the first unescaped backtick, whatever quotes are inside;
            # the recursion on the body reads those.
            if c == '\\':
                i += 2
            elif c == '`':
                close(i)
                i += 1
            else:
                i += 1
            continue

        if kind == 'par':
            # The word of a `${ ... }`: it ends at the first `}` that nothing quotes or nests, NOT at a `)` (a
            # `${x:-)}` inside a `$( )` body is a plain parenthesis of the word). Quotes, substitutions and
            # nested `${ }` are read as the shell reads them there: a single quote and `$'..'` quote also when
            # the `${` stands inside a double quote (measured: bash 5.3 finds the end of `"${x:-'}'}"` after
            # the quoted `}`), and a double quote opens a string of its own.
            # The two readings of a quote run part where the `${` stands: in command text a quote run is text
            # nothing expands (skipped whole); in a double quote or a heredoc body it only hides a `}` from the
            # search for the end of the word, while a `$( )`, backtick or `${ }` in it still RUNS (measured:
            # `"${x:-'$(echo a)'}"` prints 'a'). That run is a frame of its own, so what it holds is still read.
            context = stack[-1][4]
            if c == '\\':
                i += 2
            elif c == '}':
                stack.pop()
                i += 1
            elif c == '"':
                push('dq', i + 1)
                i += 1
            elif c == "'" and context != 'cmd':
                push('sqd', i + 1, context)
                i += 1
            elif c == "'":
                j = text.find("'", i + 1)
                i = n if j < 0 else j + 1
            elif c == '$' and text.startswith('$', i + 1) and not text.startswith('(', i + 2):
                i += 2   # the process id: its second `$` must not open `$'..'` (`$$'a'` is `$$` and a plain quote)
            elif c == '$' and text.startswith("'", i + 1) and context != 'cmd':
                push('sqa', i + 2, context)
                i += 2
            elif c == '$' and text.startswith("'", i + 1):
                j = i + 2
                while j < n and text[j] != "'":
                    j += 2 if text[j] == '\\' else 1
                i = j + 1
            elif c == '$' and text.startswith('(', i + 1):
                push('sub', i + 2)
                i += 2
            elif c == '$' and text.startswith('{', i + 1):
                _note_prompt_expand(text, i, events if cmd_frames == 0 else None)
                push('par', i + 2, context)
                i += 2
            elif c == '`':
                if events is not None and cmd_frames == 0 and context != 'cmd':
                    events.append(('E_BACKTICK_IN_DQ' if context == 'dq' else 'B_UNQUOTED_HEREDOC', i))
                push('bt', i + 1)
                i += 1
            else:
                i += 1
            continue

        if kind == 'sqd' or kind == 'sqa':
            # A quote run inside a `${ }` word that stands in a double quote or a heredoc body (see above): it ends
            # at the next single quote, a `}` and a `"` in it are plain text, and the substitutions in it run. A
            # backslash protects `$`, a backtick and a backslash from expansion, but never a plain run's closing
            # quote (a plain quote has no escapes); in an ANSI-C run it escapes any character.
            if c == "'":
                stack.pop()
                i += 1
            elif c == '\\':
                i += 2 if kind == 'sqa' or text[i + 1:i + 2] in ('$', '`', '\\') else 1
            elif c == '$' and text.startswith('(', i + 1):
                push('sub', i + 2)
                i += 2
            elif c == '$' and text.startswith('{', i + 1):
                _note_prompt_expand(text, i, events if cmd_frames == 0 else None)
                push('par', i + 2, stack[-1][4])
                i += 2
            elif c == '`':
                if events is not None and cmd_frames == 0:
                    events.append(('E_BACKTICK_IN_DQ' if stack[-1][4] == 'dq' else 'B_UNQUOTED_HEREDOC', i))
                push('bt', i + 1)
                i += 1
            else:
                i += 1
            continue

        if kind == 'dq' or kind == 'hd':
            if c == '\\':
                i += 2
            elif c == '"' and kind == 'dq':
                stack.pop()
                i += 1
            elif c == '$' and text.startswith('(', i + 1):
                push('sub', i + 2)
                i += 2
            elif c == '$' and text.startswith('{', i + 1):
                _note_prompt_expand(text, i, events if cmd_frames == 0 else None)
                push('par', i + 2, kind)
                i += 2
            elif c == '`':
                if events is not None and cmd_frames == 0:
                    events.append(('E_BACKTICK_IN_DQ' if kind == 'dq' else 'B_UNQUOTED_HEREDOC', i))
                push('bt', i + 1)
                i += 1
            else:
                i += 1
            continue

        # command context: top level, $( ), <( ), >( )
        if c == '\\':
            i += 2
        elif c == "'":
            j = text.find("'", i + 1)
            i = n if j < 0 else j + 1
        elif c == '"':
            push('dq', i + 1)
            i += 1
        elif c == '$':
            nxt = text[i + 1:i + 2]
            if nxt == '(':
                push('sub', i + 2)
                i += 2
            elif nxt == '{':
                _note_prompt_expand(text, i, events if cmd_frames == 0 else None)
                push('par', i + 2, 'cmd')
                i += 2
            elif nxt == '$' and not text.startswith('(', i + 2):
                # The process id: its second `$` must not open `$'...'` (`$$'a'` is `$$` and a plain quote). `$$(`
                # is left to the next turn of the loop, which reads the `$(` (a syntax error for the shell, but
                # reading more is the safe direction).
                i += 2
            elif nxt == "'":
                j = i + 2
                while j < n and text[j] != "'":
                    j += 2 if text[j] == '\\' else 1
                i = j + 1
            else:
                i += 1
        elif c == '`':
            push('bt', i + 1)
            i += 1
        elif c in '<>' and text.startswith('(', i + 1):
            push('proc', i + 2)
            i += 2
        elif c == '#' and (i == 0 or text[i - 1] in _COMMENT_AFTER):
            j = text.find('\n', i)
            i = n if j < 0 else j
        elif c == '(' and stack:
            stack[-1][2] += 1
            i += 1
        elif c == ')' and stack:
            stack[-1][2] -= 1
            if stack[-1][2] == 0:
                close(i)
            i += 1
        elif c == '<' and text.startswith('<<<', i):
            i += 3  # a here-string, not a heredoc: its word is read as ordinary text
        elif c == '<' and not stack and base == 'cmd' and text.startswith('<<', i):
            m = _HEREDOC_WORD.match(text, i + 2)
            if m:
                delim, quoted = _delim(m.group(2))
                pending.append((delim, quoted, bool(m.group(1))))
                i = m.end()
            else:
                i += 2
        elif c == '\n' and pending and not stack:
            bodies, i = _heredoc_bodies(text, i + 1, pending)
            pending = []
            # The expanding heredoc body is text, not a command: only the
            # substitutions inside it run.
            for b in bodies:
                out.extend(top_bodies(b, True, limit, events))
            if limit is not None and len(out) > limit:
                full = True
        else:
            i += 1

    # An unterminated substitution takes the rest of the text.
    while stack and not full:
        close(n)
    return out
