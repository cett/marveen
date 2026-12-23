#!/usr/bin/env python3
"""Logging hook, never a gate (always exit 0).

PostToolUse, PostToolUseFailure: log every finished tool call to /api/tool-log for the activity dashboard.
PreToolUse (registered "async"): announce the call to /api/tool-log/start for the fleet live view.
"""
import sys
import os
import json
import re
import urllib.request
import urllib.error

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ledger_lib  # noqa: E402
import agent_token  # noqa: E402


def _project_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _web_port() -> str:
    # Config-driven: WEB_PORT env, else .env file, default 3420.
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


# Patterns that could reveal secrets if stored verbatim.
_SECRET_PATTERNS = [
    # Bearer / Authorization headers
    re.compile(r'(?i)(bearer\s+)[A-Za-z0-9+/=_\-\.]{8,}'),
    # Generic key=value / key: value pairs
    re.compile(r'(?i)((?:token|secret|password|api[_\-]?key|apikey|auth|credential)\s*[=:]\s*)[^\s,\'";&|]{6,}'),
    # GitHub/Anthropic/OpenAI style tokens
    re.compile(r'\b(ghp_|sk-|sk-ant-|xoxb-|xoxp-)[A-Za-z0-9_\-]{10,}'),
    # Raw hex blobs ≥ 32 chars (likely hashed secrets) -- no capture group, full match replaced
    re.compile(r'\b[0-9a-fA-F]{32,}\b'),
]


def _redact(text: str) -> str:
    """Replace potential secret values with [REDACTED]."""
    for pat in _SECRET_PATTERNS:
        # Keep any leading label group (group 1), replace the secret part
        if pat.groups:
            text = pat.sub(lambda m: (m.group(1) if m.lastindex and m.lastindex >= 1 else '') + '[REDACTED]', text)
        else:
            text = pat.sub('[REDACTED]', text)
    return text


def _input_summary(tool_input: dict, tool_name: str) -> str:
    """Build a short human-readable summary of the tool input, secrets redacted."""
    if not tool_input:
        return ''
    if tool_name in ('Bash', 'bash'):
        return _redact(str(tool_input.get('command', ''))[:400])[:200]
    if tool_name in ('Read', 'Write', 'Edit'):
        return str(tool_input.get('file_path', ''))[:200]
    if tool_name in ('WebFetch', 'WebSearch'):
        return _redact(str(tool_input.get('url', tool_input.get('query', '')))[:400])[:200]
    # Generic fallback: first string value found
    for v in tool_input.values():
        if isinstance(v, str):
            return _redact(v[:400])[:200]
    return ''


def report_start(payload: dict) -> None:
    tool_name = payload.get('tool_name') or ''
    tool_use_id = payload.get('tool_use_id') or ''
    if not tool_name or not tool_use_id:
        return
    cwd = payload.get('cwd') or ''
    auth = agent_token.resolve(cwd=cwd, store_dir=os.path.join(_project_root(), 'store'))
    if not auth.token:
        return
    body = json.dumps({
        'agent_id': ledger_lib.agent_id_from_cwd(cwd),
        'tool_use_id': tool_use_id,
        'tool_name': tool_name,
        'input_summary': _input_summary(payload.get('tool_input') or {}, tool_name),
    }).encode()
    urllib.request.urlopen(
        urllib.request.Request(f'http://localhost:{_web_port()}/api/tool-log/start', data=body,
                               headers=auth.headers({'Content-Type': 'application/json'}), method='POST'),
        timeout=2,
    )


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)

    # Before the logging below: a PreToolUse payload must never write a tool call.
    if isinstance(payload, dict) and payload.get('hook_event_name') == 'PreToolUse':
        try:
            report_start(payload)
        except Exception:
            pass
        sys.exit(0)

    session_id = payload.get('session_id') or ''
    tool_name = payload.get('tool_name') or ''
    tool_input = payload.get('tool_input') or {}
    cwd = payload.get('cwd') or ''
    # CC provides tool_use_id (stable per-call ID shared with PreToolUse) and
    # duration_ms (native wall-clock measurement, more accurate than hook-side
    # timestamps because it excludes hook overhead).
    tool_use_id = payload.get('tool_use_id') or None
    duration_ms = payload.get('duration_ms')
    if not isinstance(duration_ms, int):
        duration_ms = None
    # A failed call raises PostToolUseFailure INSTEAD of PostToolUse, and that payload has no tool_response: the event
    # name is what says it failed.
    success = not bool(payload.get('tool_response', {}).get('is_error') if isinstance(payload.get('tool_response'), dict) else False)
    if payload.get('hook_event_name') == 'PostToolUseFailure':
        success = False

    if not session_id or not tool_name:
        sys.exit(0)

    agent_id = ledger_lib.agent_id_from_cwd(cwd)
    store = os.path.join(_project_root(), "store")
    auth = agent_token.resolve(cwd=cwd, store_dir=store)
    if not auth.token:
        sys.exit(0)

    port = _web_port()
    base_url = f'http://localhost:{port}/api'

    body = json.dumps({
        'session_id': session_id,
        'tool_name': tool_name,
        'input_summary': _input_summary(tool_input, tool_name),
        'success': success,
        'agent_id': agent_id,
        # trace_id holds the CC-native tool_use_id: stable, unique per call,
        # present in both Pre and PostToolUse payloads (empirically verified).
        # No PreToolUse hook needed -- CC already gives us the correlation key
        # and the latency measurement in one place.
        'trace_id': tool_use_id,
        'duration_ms': duration_ms,
    }).encode()

    headers = auth.headers({'Content-Type': 'application/json'})
    try:
        # W3C trace context: the trace id the exporter derives for this session's spans (sha256 of the session
        # id), so a slow or failed POST shows up in the same trace. Best effort, never blocks the call.
        import hashlib
        headers['traceparent'] = '00-%s-%s-01' % (hashlib.sha256(session_id.encode()).hexdigest()[:32], os.urandom(8).hex())
    except Exception:
        pass
    try:
        urllib.request.urlopen(
            urllib.request.Request(f'{base_url}/tool-log', data=body, headers=headers, method='POST'),
            timeout=3,
        )
    except Exception:
        pass  # never block the agent

    # No pruning from here: the spans this writes are pruned by the dashboard's daily decay sweep
    # (OTEL_SPAN_RETENTION_DAYS), and there is no /api/tool-log/prune route to call.
    sys.exit(0)


if __name__ == '__main__':
    main()
