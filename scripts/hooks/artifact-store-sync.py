#!/usr/bin/env python3
"""PostToolUse hook: mirror every cloud artifact publish to the local artifact DB
via POST /api/artifacts.

Two families of tools publish cloud artifacts:
  - the built-in "Artifact" tool (action == "publish"): the legacy path, keyed by the cloud URL;
  - the claude-artifacts MCP tools publish_version, publish_files and edit_version: keyed by the
    artifact slug (a UUID), because one MCP artifact has two identifiers (the slug and the short id of
    its URL) and the URL alone cannot tell a republish from a new artifact.

What each MCP tool gives the hook:
  publish_version  tool_input.content (the whole HTML document), tool_input.title, optional tool_input.slug.
  publish_files    tool_input.files[] (the index.html entry's path is read from disk), tool_input.title.
  edit_version     tool_input.slug and tool_input.edits[] only: there is no full content, so the hook
                   takes the stored copy, applies the edits (each old_text must occur exactly once, the
                   same rule as the server) and posts the result. No stored row, or an edit that does
                   not apply cleanly, means no sync (logged): a stale copy is never overwritten with a
                   wrong one, and the next full publish or the backfill brings the row up to date.
The response of every MCP tool is a JSON object (slug, url, title, version) in a text block.

Always exits 0 so it never blocks or interrupts the agent. It is a capture hook, not a gate.
"""
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ledger_lib  # noqa: E402
import agent_token  # noqa: E402

# Extension -> artifact kind mapping (matches ARTIFACT_KINDS in db/artifacts.ts)
_EXT_KIND = {
    '.html': 'html',
    '.htm':  'html',
    '.md':   'markdown',
    '.json': 'json',
    '.txt':  'text',
}
_CLOUD_URL_RE = re.compile(r'https://claude\.ai/[^\s\'"<>]+')
_TRAILING_PUNCT = '.,;:)]}\'"'
# The same shape the server accepts (CLOUD_SLUG_PATTERN in src/db/artifacts.ts)
_SLUG_RE = re.compile(r'^[A-Za-z0-9-]{8,64}$')
_MCP_SERVER = 'claude-artifacts'
_MCP_TOOLS = ('publish_version', 'publish_files', 'edit_version')
# The settings entry allows the hook 10 s: the stored-copy lookup of an edit is two reads and a post.
_READ_TIMEOUT = 2
# The list route caps one page at 100 (maxLimit in src/web/routes/artifacts.ts): a larger limit is silently cut to it, so the
# hook asks for exactly the cap and pages with offset. The page ceiling bounds the calls an agent with a huge store can cost.
_LIST_PAGE_SIZE = 100
_LIST_MAX_PAGES = 20
_POST_TIMEOUT = 4
_MAX_FILE_BYTES = 8 * 1024 * 1024


def _project_root() -> str:
    here = os.path.dirname(os.path.abspath(__file__))
    return os.path.dirname(os.path.dirname(here))


def _web_port() -> str:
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


def _log_error(message: str) -> None:
    """Fail-soft log: the dashboard may not be running; never block the agent."""
    log_path = os.path.join(_project_root(), 'store', 'artifact-sync-errors.log')
    try:
        import datetime
        with open(log_path, 'a') as lf:
            lf.write(f"{datetime.datetime.now().isoformat()} ERROR: {message}\n")
    except OSError:
        pass  # log-write failure is truly unrecoverable; still must not block


def _is_valid_claude_url(url: str) -> bool:
    """Return True iff url is a genuine https://claude.ai (or subdomain) URL.

    Rejects substring-bypass attempts such as:
      https://claude.ai.evil.com/...  (evil hostname contains claude.ai)
      https://evil.com/claude.ai/...  (path contains claude.ai, not hostname)
      httpsx://claude.ai/...          (scheme is not exactly 'https')
    """
    try:
        parsed = urllib.parse.urlparse(url)
    except Exception:
        return False
    host = (parsed.hostname or '').rstrip('.').lower()
    return parsed.scheme == 'https' and (
        host == 'claude.ai' or host.endswith('.claude.ai')
    )


def _kind_from_path(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    return _EXT_KIND.get(ext, 'text')


def _extract_cloud_url(tool_response) -> str:
    """Pull the published cloud URL out of whatever shape tool_response takes."""
    if isinstance(tool_response, dict):
        # Direct field names the Artifact tool may use
        for key in ('url', 'cloud_url', 'artifact_url', 'published_url'):
            val = tool_response.get(key)
            if val and isinstance(val, str) and _is_valid_claude_url(val):
                return val
        # Recurse into nested dicts (e.g. {result: {url: ...}})
        for val in tool_response.values():
            found = _extract_cloud_url(val)
            if found:
                return found

    if isinstance(tool_response, str):
        m = _CLOUD_URL_RE.search(tool_response)
        if m:
            return m.group(0).rstrip(_TRAILING_PUNCT)

    if isinstance(tool_response, list):
        for item in tool_response:
            found = _extract_cloud_url(item)
            if found:
                return found

    return ''


# ---- the MCP tools ---------------------------------------------------------------------------------------------------------

def _mcp_tool(tool_name: str) -> str:
    """The short tool name when tool_name is one of the claude-artifacts publishing tools, else ''."""
    parts = tool_name.split('__')
    if len(parts) == 3 and parts[0] == 'mcp' and parts[1] == _MCP_SERVER and parts[2] in _MCP_TOOLS:
        return parts[2]
    return ''


def _response_text(tool_response) -> str:
    """The text of an MCP response: a string, a list of {type, text} blocks, or a dict holding either."""
    if isinstance(tool_response, str):
        return tool_response
    if isinstance(tool_response, list):
        return ' '.join(_response_text(x) for x in tool_response)
    if isinstance(tool_response, dict):
        if isinstance(tool_response.get('text'), str):
            return tool_response['text']
        for key in ('content', 'result', 'output'):
            if key in tool_response:
                text = _response_text(tool_response[key])
                if text:
                    return text
    return ''


def _parse_mcp_response(tool_response) -> dict:
    """The JSON object (slug, url, title, version, ...) an MCP artifact tool answers with, or {}.

    The object is followed by a plain sentence, so it is read from the first brace with raw_decode.
    """
    if isinstance(tool_response, dict) and isinstance(tool_response.get('slug'), str):
        return tool_response
    text = _response_text(tool_response)
    start = text.find('{')
    if start < 0:
        return {}
    try:
        obj, _end = json.JSONDecoder().raw_decode(text[start:])
    except ValueError:
        return {}
    return obj if isinstance(obj, dict) else {}


def _valid_slug(value) -> str:
    return value if isinstance(value, str) and _SLUG_RE.match(value) else ''


def _read_text_file(path: str) -> str:
    """The file's text, '' when it is not a readable regular file or is too large."""
    try:
        if not path or not os.path.isfile(path) or os.path.getsize(path) > _MAX_FILE_BYTES:
            return ''
        with open(path, encoding='utf-8', errors='replace') as f:
            return f.read()
    except Exception:
        return ''


def _index_file(files) -> str:
    """The path of the index.html entry of a publish_files call ('' if there is none)."""
    if not isinstance(files, list):
        return ''
    entries = [f for f in files if isinstance(f, dict) and isinstance(f.get('as'), str) and isinstance(f.get('path'), str)]
    for f in entries:
        if f['as'] == 'index.html':
            return f['path']
    html = [f for f in entries if f['as'].lower().endswith(('.html', '.htm'))]
    return html[0]['path'] if len(html) == 1 else ''


def _apply_edits(content: str, edits):
    """The content after the edits, applied in order; None when an edit does not apply cleanly.

    The server's rule: every old_text must occur exactly once in the document as it stands at that edit.
    """
    if not isinstance(edits, list) or not edits:
        return None
    for e in edits:
        if not isinstance(e, dict) or not isinstance(e.get('old_text'), str) or not isinstance(e.get('new_text'), str):
            return None
        if not e['old_text'] or content.count(e['old_text']) != 1:
            return None
        content = content.replace(e['old_text'], e['new_text'], 1)
    return content


def _find_row(rows, slug: str, cloud_url: str):
    """The stored row of a cloud artifact, in the server's order: meta.slug, the slug inside cloud_url, the cloud_url itself."""
    if not isinstance(rows, list):
        return None
    dict_rows = [r for r in rows if isinstance(r, dict)]
    for r in dict_rows:
        meta = r.get('meta')
        if isinstance(meta, str):
            try:
                meta = json.loads(meta)
            except ValueError:
                meta = {}
        if isinstance(meta, dict) and meta.get('slug') == slug:
            return r
    old_form = '/code/artifact/' + slug
    for r in dict_rows:
        # An exact suffix, as on the server: a URL that only contains the slug is not this artifact.
        if slug and isinstance(r.get('cloud_url'), str) and r['cloud_url'].endswith(old_form):
            return r
    for r in dict_rows:
        if cloud_url and r.get('cloud_url') == cloud_url:
            return r
    return None


def _api(method: str, path: str, auth, body=None, timeout: int = _READ_TIMEOUT):
    """One call to the local dashboard: (status, parsed JSON or None). Raises on a transport failure."""
    data = json.dumps(body).encode('utf-8') if body is not None else None
    headers = auth.headers({'Content-Type': 'application/json'} if data is not None else {})
    req = urllib.request.Request(f'http://localhost:{_web_port()}{path}', data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            status = resp.status
    except urllib.error.HTTPError as exc:
        _log_error(f'{method} {path} -> HTTP {exc.code}: {exc.read()[:200]!r}')
        return exc.code, None
    try:
        return status, json.loads(raw) if raw else None
    except ValueError:
        return status, None


def _list_agent_rows(auth, agent_id: str) -> list:
    """Every stored row of the agent, page by page (the route returns at most _LIST_PAGE_SIZE per call).

    Stops at the reported total, at a short or empty page, or at the page ceiling. All pages are collected before the match,
    because _find_row's order is by key (slug first), not by page: a slug match on page 2 beats a URL match on page 1.
    When the ceiling ends the walk while the route reports more rows, that is logged, so a "no stored row" that follows
    is not mistaken for an artifact that was never stored.
    """
    rows: list = []
    for page in range(_LIST_MAX_PAGES):
        offset = page * _LIST_PAGE_SIZE
        _status, listing = _api(
            'GET', f'/api/artifacts?agent={urllib.parse.quote(agent_id)}&limit={_LIST_PAGE_SIZE}&offset={offset}', auth)
        items = listing.get('items') if isinstance(listing, dict) else None
        if not isinstance(items, list) or not items:
            break
        rows.extend(items)
        total = listing.get('total')
        if len(items) < _LIST_PAGE_SIZE or (isinstance(total, int) and offset + len(items) >= total):
            break
    else:
        # The loop ran all _LIST_MAX_PAGES pages without a stop condition: the agent may hold more rows than were read.
        total = listing.get('total') if isinstance(listing, dict) else None
        if isinstance(total, int) and total > len(rows):
            _log_error(f'artifact list ceiling reached: read {len(rows)} of {total} rows ({_LIST_MAX_PAGES} pages of '
                       f'{_LIST_PAGE_SIZE}), the artifact may be beyond them')
    return rows


def _post_artifact(auth, payload: dict) -> None:
    body = {k: v for k, v in payload.items() if v is not None}
    try:
        _api('POST', '/api/artifacts', auth, body, timeout=_POST_TIMEOUT)
    except Exception as exc:
        _log_error(str(exc))


def _sync_mcp(tool: str, payload: dict, auth, agent_id: str) -> None:
    tool_input = payload.get('tool_input') or {}
    tool_response = payload.get('tool_response')
    if isinstance(tool_response, dict) and tool_response.get('is_error'):
        return
    resp = _parse_mcp_response(tool_response)
    slug = _valid_slug(resp.get('slug')) or _valid_slug(tool_input.get('slug'))
    if not slug:
        _log_error(f'{tool}: no usable slug in the response or the input, nothing to sync')
        return
    cloud_url = resp.get('url') if isinstance(resp.get('url'), str) and _is_valid_claude_url(resp['url']) else ''
    if not cloud_url:
        cloud_url = _extract_cloud_url(tool_response)
    title = (resp.get('title') if isinstance(resp.get('title'), str) else '') or tool_input.get('title') or ''

    if tool == 'publish_version':
        content = tool_input.get('content') if isinstance(tool_input.get('content'), str) else ''
        kind = 'html'
    elif tool == 'publish_files':
        index_path = _index_file(tool_input.get('files'))
        content = _read_text_file(index_path)
        kind = _kind_from_path(index_path) if index_path else 'html'
    else:
        content = None
        kind = 'html'

    if tool != 'edit_version':
        if not cloud_url:
            _log_error(f'{tool}: no cloud URL for slug {slug}, nothing to sync')
            return
        if not content:
            # Never replace a stored copy with an empty one: the backfill brings this artifact in.
            _log_error(f'{tool}: no readable content for slug {slug}, nothing to sync')
            return
        _post_artifact(auth, {
            'agent_id': agent_id, 'title': title or 'Untitled', 'kind': kind, 'content': content,
            'source': 'cloud:artifact', 'cloud_url': cloud_url, 'cloud_slug': slug,
        })
        return

    # edit_version: the stored copy plus the edits
    try:
        row = _find_row(_list_agent_rows(auth, agent_id), slug, cloud_url)
        if row is None or not isinstance(row.get('id'), str):
            _log_error(f'edit_version: no stored row for slug {slug}, nothing to sync')
            return
        _status, stored = _api('GET', f'/api/artifacts/{urllib.parse.quote(row["id"])}', auth)
        if not isinstance(stored, dict) or not isinstance(stored.get('content'), str) or stored.get('kind') == 'binary':
            _log_error(f'edit_version: stored copy of slug {slug} unreadable, nothing to sync')
            return
        edited = _apply_edits(stored['content'], tool_input.get('edits'))
        if edited is None:
            _log_error(f'edit_version: the edits do not apply to the stored copy of slug {slug}, nothing to sync')
            return
    except Exception as exc:
        _log_error(f'edit_version: {exc}')
        return
    _post_artifact(auth, {
        'agent_id': agent_id,
        'title': title or row.get('title') or 'Untitled',
        'kind': stored.get('kind') or kind,
        'content': edited,
        'source': 'cloud:artifact',
        'cloud_url': cloud_url or row.get('cloud_url') or None,
        'cloud_slug': slug,
    })


def _sync_legacy(payload: dict, auth, agent_id: str) -> None:
    tool_input = payload.get('tool_input') or {}
    action = tool_input.get('action') or 'publish'
    if action != 'publish':
        # list / other actions don't produce a cloud artifact
        return

    # Error response: don't try to sync a failed publish
    tool_response = payload.get('tool_response')
    if isinstance(tool_response, dict) and tool_response.get('is_error'):
        return

    cloud_url = _extract_cloud_url(tool_response)
    if not cloud_url:
        # When updating an existing artifact the response may omit the URL
        # because the caller already provided it as tool_input.url.
        candidate = (tool_input.get('url') or '').strip()
        if _is_valid_claude_url(candidate):
            cloud_url = candidate
    if not cloud_url:
        # No URL found in response or input; nothing to sync.
        return

    file_path = tool_input.get('file_path') or ''
    title = tool_input.get('title') or (os.path.basename(file_path) if file_path else 'Untitled')
    _post_artifact(auth, {
        'agent_id': agent_id,
        'title': title,
        'kind': _kind_from_path(file_path),
        'content': _read_text_file(file_path),
        'source': 'cloud:artifact',
        'cloud_url': cloud_url,
    })


def main() -> None:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)
    if not isinstance(payload, dict):
        sys.exit(0)

    tool_name = payload.get('tool_name') or ''
    mcp_tool = _mcp_tool(tool_name)
    if tool_name != 'Artifact' and not mcp_tool:
        sys.exit(0)

    try:
        cwd = payload.get('cwd') or ''
        agent_id = ledger_lib.agent_id_from_cwd(cwd)
        auth = agent_token.resolve(cwd=cwd, store_dir=os.path.join(_project_root(), 'store'))
        if not auth.token:
            sys.exit(0)
        if mcp_tool:
            _sync_mcp(mcp_tool, payload, auth, agent_id)
        else:
            _sync_legacy(payload, auth, agent_id)
    except SystemExit:
        raise
    except Exception as exc:
        _log_error(f'artifact-store-sync: {exc}')

    sys.exit(0)


if __name__ == '__main__':
    main()
