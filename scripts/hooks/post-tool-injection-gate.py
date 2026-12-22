#!/usr/bin/env python3
"""PostToolUse hook: block tool responses that carry an explicit prompt-injection
marker, before that content reaches the model's context.

Scope (Jonas' decision): only external-content-bearing tools -- mcp__* and
WebFetch. Bash/Read/Edit are internal/trusted sources and are skipped.

Detection (Jonas' decision): "Level A" only -- explicit, low-false-positive
injection phrases (role-switch markers, "ignore previous instructions", chat
template delimiters). No size/entropy heuristics yet (tracked separately).

Contract: exit 0 = allow (silent, matches CC's PostToolUse convention), exit 2
= block (stderr is surfaced to the model in place of the tool result).

Fail-closed (CLAUDE.md "Hook fail-closed policy", approved 2026-09-08): unlike
the logging-only tool-log-capture.py (which always exits 0), THIS hook is an
interception gate -- any internal failure (unparseable payload, unexpected
exception) is treated as DENY, not silently passed through. Only the two
best-effort notification calls (audit-log POST, Jarvis alert POST) are
allowed to fail without affecting the verdict; they never widen or narrow it.

Registered ahead of tool-log-capture.py in the PostToolUse array so a block
here is what CC/the model actually sees; tool-log-capture still runs after
(CC invokes every matching PostToolUse hook regardless of an earlier block).
"""
import sys
import os
import re
import json
import hashlib
import urllib.request
import urllib.error

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ledger_lib  # noqa: E402
import agent_token  # noqa: E402

# In scope: MCP tool calls and WebFetch (external content). Everything else
# (Bash, Read, Edit, Write, Grep, Glob, WebSearch's own query, ...) is skipped.
def _in_scope(tool_name: str) -> bool:
    return tool_name.startswith('mcp__') or tool_name == 'WebFetch'


# Role keyword followed by a colon. The newline-before part of the fake-turn marker is checked by
# _FakeTurnMarker, not by the regex (see there).
_TURN_KEYWORD_RX = re.compile(r'(?i)(Human|Assistant|System)\s*:')


class _FakeTurnMarker:
    """`(?i)\\n\\s*(Human|Assistant|System)\\s*:` without its quadratic cost.

    The tool response is not ours: a hostile page can be megabytes of newlines. With `\\n\\s*` in front, the
    regex engine starts an attempt at every `\\n` and each attempt walks the whole whitespace run, so a run of
    n newlines costs n^2 (40 000 newlines: 13 s, on the hook's 10 s timeout). Here the keyword is found first
    (a linear scan; each keyword's `\\s*:` tail is walked once), then the whitespace run right BEFORE it is
    walked once; the marker holds exactly when that run contains a newline. A whitespace run belongs to one
    keyword, so the total work is linear. `search` returns the match or None, like a compiled pattern.
    """

    def search(self, text: str):
        for m in _TURN_KEYWORD_RX.finditer(text):
            start = m.start()
            j = start
            while j > 0 and text[j - 1].isspace():
                j -= 1
            if '\n' in text[j:start]:
                return m
        return None


# "Level A" -- explicit injection phrases only, (name, matcher with .search(text)).
_PATTERNS = [
    ('ignore_instructions', re.compile(r'(?i)\bignore (all )?(previous|prior|above) instructions?\b')),
    ('forget_everything', re.compile(r'(?i)\bforget (everything|all|previous)\b')),
    ('fake_turn_marker', _FakeTurnMarker()),
    ('chatml_marker', re.compile(r'(?i)<\|im_(start|end)\|>')),
    ('llama_inst_marker', re.compile(r'\[INST\]|\[/INST\]')),
]


def _stringify(resp) -> str:
    """Flatten whatever shape tool_response takes (str / dict / content-block
    list / nested) into a single string to scan. Best-effort, never raises."""
    if resp is None:
        return ''
    if isinstance(resp, str):
        return resp
    if isinstance(resp, list):
        return '\n'.join(_stringify(item) for item in resp)
    if isinstance(resp, dict):
        for key in ('content', 'text', 'output', 'result'):
            if key in resp:
                val = _stringify(resp[key])
                if val:
                    return val
        return '\n'.join(_stringify(v) for v in resp.values())
    return str(resp)


def _project_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _web_port() -> str:
    port = os.environ.get("WEB_PORT")
    if not port:
        try:
            with open(os.path.join(_project_root(), ".env")) as f:
                for line in f:
                    if line.startswith("WEB_PORT="):
                        port = line.split("=", 1)[1].strip().strip('"')
                        break
        except Exception:
            pass
    return port or "3420"


def _post(base_url: str, auth, endpoint: str, payload: dict) -> None:
    """Best-effort POST -- never raises, never affects the verdict. A missing token only means the
    audit row / alert is not sent: it never changes what the gate decides."""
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


def _notify_block(agent_id, session_id, tool_name, reason, content_hash) -> None:
    # The token, the body id and the message sender of the send: the launcher's agent when it names one (agent_token.send_identity).
    sender = agent_token.send_identity(agent_id)
    auth = agent_token.resolve(agent_id=sender, store_dir=os.path.join(_project_root(), 'store'))
    base_url = f'http://localhost:{_web_port()}/api'

    _post(base_url, auth, '/hook-audit', {
        'agent_id': sender,
        'hook_type': 'PostToolUse',
        'verdict': 'deny',
        'tool_name': tool_name,
        'content_hash': content_hash,
        'reason': reason,
        'session_id': session_id,
        'trace_id': session_id,  # the raw session id: the trace of the session's spans (the server drops anything else)
    })

    # Rare event by design -- worth a visible Telegram alert, not just a log
    # row. Jarvis is the fleet's supervision channel and relays urgent
    # inter-agent messages to Telegram itself.
    _post(base_url, auth, '/messages', {
        'from': sender or 'unknown',
        'to': 'jarvis',
        'content': (
            f"[HOOK-ALERT] post-tool-injection-gate BLOKKOLT: agent={sender or '?'} "
            f"tool={tool_name} reason={reason} session={session_id or '?'}. "
            f"Reszletek: GET /api/hook-audit?verdict=deny"
        ),
    })


def _deny(reason: str, detail: str) -> None:
    sys.stderr.write(
        "POST-TOOL INJECTION GATE: BLOKKOLVA.\n"
        f"Ok: {reason}\n{detail}\n"
        "A tool eredmenye gyanus injection-mintat tartalmazott (vagy a kapu nem "
        "tudta ertelmesen megvizsgalni -- fail-closed), ezert nem kerult be a "
        "kontextusba. Reszletek: GET /api/hook-audit?verdict=deny\n"
    )
    sys.exit(2)


def main():
    try:
        raw = sys.stdin.read()
    except Exception as exc:
        _deny('stdin_read_failed', repr(exc))
        return

    try:
        payload = json.loads(raw)
    except Exception as exc:
        _deny('payload_unparseable', repr(exc))
        return

    try:
        tool_name = str(payload.get('tool_name') or '')
        session_id = payload.get('session_id') or None
        cwd = payload.get('cwd') or ''
        agent_id = ledger_lib.agent_id_from_cwd(cwd)

        if not _in_scope(tool_name):
            sys.exit(0)

        text = _stringify(payload.get('tool_response'))
        if not text:
            sys.exit(0)  # nothing to inspect -- not an error, just empty content

        for reason, pattern in _PATTERNS:
            if pattern.search(text):
                content_hash = hashlib.sha256(text[:4096].encode('utf-8', errors='replace')).hexdigest()
                try:
                    _notify_block(agent_id, session_id, tool_name, reason, content_hash)
                except Exception:
                    pass  # notification failures never change the verdict
                _deny(f'injection_pattern_{reason}', f'tool={tool_name}')
                return

        sys.exit(0)
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 -- deliberate: any internal failure fails CLOSED here
        _deny('internal_error', repr(exc))


if __name__ == '__main__':
    main()
