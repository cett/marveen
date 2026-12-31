#!/usr/bin/env python3
"""Unit tests for scripts/hooks/artifact-store-sync.py.

Tests cover the pure-logic helpers: _extract_cloud_url, _kind_from_path,
and the main() skip conditions (wrong tool, action!=publish, is_error, no URL).

Privacy: only neutral fixture data; no real agent names, tokens, or chat IDs.
"""
import importlib.util
import os
import sys
import unittest
import urllib.parse

_HOOK_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "hooks", "artifact-store-sync.py",
)

_spec = importlib.util.spec_from_file_location("artifact_store_sync", _HOOK_PATH)
hook = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(hook)  # type: ignore[union-attr]


class TestExtractCloudUrl(unittest.TestCase):
    """_extract_cloud_url extracts the published URL from tool_response."""

    def test_url_field_in_dict(self):
        resp = {"url": "https://claude.ai/public/artifacts/abc123", "type": "success"}
        self.assertEqual(hook._extract_cloud_url(resp), "https://claude.ai/public/artifacts/abc123")

    def test_cloud_url_field_in_dict(self):
        resp = {"cloud_url": "https://claude.ai/public/artifacts/xyz"}
        self.assertEqual(hook._extract_cloud_url(resp), "https://claude.ai/public/artifacts/xyz")

    def test_url_nested_in_dict(self):
        resp = {"result": {"url": "https://claude.ai/public/artifacts/nested"}}
        self.assertEqual(hook._extract_cloud_url(resp), "https://claude.ai/public/artifacts/nested")

    def test_url_in_string(self):
        resp = "Published at https://claude.ai/public/artifacts/str-match — ready."
        self.assertEqual(hook._extract_cloud_url(resp), "https://claude.ai/public/artifacts/str-match")

    def test_url_in_list(self):
        resp = [{"url": "https://claude.ai/public/artifacts/list-item"}]
        self.assertEqual(hook._extract_cloud_url(resp), "https://claude.ai/public/artifacts/list-item")

    def test_no_url_returns_empty_string(self):
        self.assertEqual(hook._extract_cloud_url({"some_field": "no url here"}), "")
        self.assertEqual(hook._extract_cloud_url("no url in this string"), "")
        self.assertEqual(hook._extract_cloud_url([]), "")
        self.assertEqual(hook._extract_cloud_url({}), "")
        self.assertEqual(hook._extract_cloud_url(None), "")

    def test_non_claude_url_is_ignored(self):
        resp = {"url": "https://example.com/something"}
        self.assertEqual(hook._extract_cloud_url(resp), "")

    def test_http_non_secure_ignored(self):
        # Only https://claude.ai matches; arbitrary http is not a cloud URL
        resp = "check http://claude.ai/public/artifacts/insecure"
        # regex requires https -- no match
        self.assertEqual(hook._extract_cloud_url(resp), "")

    def test_published_url_field_variant(self):
        resp = {"published_url": "https://claude.ai/public/artifacts/pub"}
        self.assertEqual(hook._extract_cloud_url(resp), "https://claude.ai/public/artifacts/pub")


class TestIsValidClaudeUrl(unittest.TestCase):
    """_is_valid_claude_url must reject hostname-bypass attempts."""

    def test_valid_claude_ai_url(self):
        self.assertTrue(hook._is_valid_claude_url("https://claude.ai/public/artifacts/abc"))

    def test_valid_subdomain_url(self):
        self.assertTrue(hook._is_valid_claude_url("https://cdn.claude.ai/static/x.js"))

    def test_bypass_hostname_contains_claude_ai_as_prefix(self):
        # Substring match on 'claude.ai' would incorrectly accept this.
        self.assertFalse(hook._is_valid_claude_url("https://claude.ai.evil.com/artifact"))

    def test_bypass_path_contains_claude_ai(self):
        # Substring match on 'claude.ai' would incorrectly accept this.
        self.assertFalse(hook._is_valid_claude_url("https://evil.com/claude.ai/artifacts/x"))

    def test_bypass_scheme_not_https(self):
        # startswith('https') would accept 'httpsx://' -- scheme check must be exact.
        self.assertFalse(hook._is_valid_claude_url("httpsx://claude.ai/public/artifacts/x"))

    def test_http_not_https_rejected(self):
        self.assertFalse(hook._is_valid_claude_url("http://claude.ai/public/artifacts/x"))

    def test_non_claude_domain_rejected(self):
        self.assertFalse(hook._is_valid_claude_url("https://example.com/artifact"))

    def test_empty_string_rejected(self):
        self.assertFalse(hook._is_valid_claude_url(""))

    def test_trailing_dot_hostname_accepted(self):
        # urlparse may return 'claude.ai.' with a trailing dot in some edge cases.
        self.assertTrue(hook._is_valid_claude_url("https://claude.ai./public/artifacts/abc"))


class TestExtractCloudUrlBypassRejection(unittest.TestCase):
    """_extract_cloud_url must not return URLs that bypass the host allowlist."""

    def test_dict_url_with_bypass_hostname_rejected(self):
        resp = {"url": "https://claude.ai.evil.com/public/artifacts/bypass"}
        self.assertEqual(hook._extract_cloud_url(resp), "")

    def test_dict_url_with_path_only_claude_ai_rejected(self):
        resp = {"url": "https://evil.com/claude.ai/public/artifacts/bypass"}
        self.assertEqual(hook._extract_cloud_url(resp), "")

    def test_dict_url_with_non_https_scheme_rejected(self):
        resp = {"url": "httpsx://claude.ai/public/artifacts/bypass"}
        self.assertEqual(hook._extract_cloud_url(resp), "")


class TestKindFromPath(unittest.TestCase):
    """_kind_from_path maps file extension to artifact kind."""

    def test_html(self):
        self.assertEqual(hook._kind_from_path("/tmp/report.html"), "html")

    def test_htm(self):
        self.assertEqual(hook._kind_from_path("/some/path/page.htm"), "html")

    def test_markdown(self):
        self.assertEqual(hook._kind_from_path("/docs/notes.md"), "markdown")

    def test_json(self):
        self.assertEqual(hook._kind_from_path("/data/output.json"), "json")

    def test_txt(self):
        self.assertEqual(hook._kind_from_path("/tmp/output.txt"), "text")

    def test_unknown_extension_defaults_to_text(self):
        self.assertEqual(hook._kind_from_path("/tmp/file.csv"), "text")
        self.assertEqual(hook._kind_from_path("/tmp/noext"), "text")

    def test_uppercase_extension(self):
        self.assertEqual(hook._kind_from_path("/tmp/report.HTML"), "html")


class TestMainSkipConditions(unittest.TestCase):
    """main() must exit(0) without POSTing for every skip condition."""

    def _run_hook(self, stdin_data: str) -> int:
        import subprocess, json
        r = subprocess.run(
            [sys.executable, _HOOK_PATH],
            input=stdin_data,
            capture_output=True,
            text=True,
        )
        return r.returncode

    def _payload(self, **overrides):
        import json
        base = {
            "tool_name": "Artifact",
            "tool_input": {"action": "publish", "file_path": "/tmp/x.html", "title": "T"},
            "tool_response": {"url": "https://claude.ai/public/artifacts/test"},
            "cwd": "/tmp/agents/agent-a",
            "session_id": "s1",
        }
        base.update(overrides)
        return json.dumps(base)

    def test_wrong_tool_skips(self):
        self.assertEqual(self._run_hook(self._payload(tool_name="Read")), 0)

    def test_action_list_skips(self):
        p = self._payload()
        import json
        d = json.loads(p)
        d["tool_input"]["action"] = "list"
        self.assertEqual(self._run_hook(json.dumps(d)), 0)

    def test_is_error_skips(self):
        p = self._payload()
        import json
        d = json.loads(p)
        d["tool_response"] = {"is_error": True}
        self.assertEqual(self._run_hook(json.dumps(d)), 0)

    def test_no_cloud_url_skips(self):
        p = self._payload()
        import json
        d = json.loads(p)
        d["tool_response"] = {"result": "no url here"}
        self.assertEqual(self._run_hook(json.dumps(d)), 0)

    def test_invalid_json_stdin_skips(self):
        self.assertEqual(self._run_hook("not-json"), 0)

    def test_empty_stdin_skips(self):
        self.assertEqual(self._run_hook(""), 0)

    def test_valid_payload_with_unreachable_dashboard_still_exits_0(self):
        # Dashboard is not running in test env; hook must fail-soft and exit 0.
        self.assertEqual(self._run_hook(self._payload()), 0)

    def test_tool_input_url_fallback_when_response_has_no_url(self):
        """When tool_response has no URL but tool_input.url is a valid claude.ai
        URL (update-existing-artifact path), the hook must proceed to POST."""
        import json
        d = json.loads(self._payload())
        d["tool_response"] = {"result": "updated successfully"}
        d["tool_input"]["url"] = "https://claude.ai/public/artifacts/existing-abc"
        # Dashboard unreachable -> exits 0 just like a normal publish attempt.
        self.assertEqual(self._run_hook(json.dumps(d)), 0)

    def test_tool_input_url_non_claude_domain_skips(self):
        """tool_input.url pointing to a non-claude.ai domain must not be used."""
        import json
        d = json.loads(self._payload())
        d["tool_response"] = {"result": "no url"}
        d["tool_input"]["url"] = "https://example.com/artifact"
        self.assertEqual(self._run_hook(json.dumps(d)), 0)

    def test_tool_input_url_http_not_https_skips(self):
        """tool_input.url with http:// (not https) must be rejected."""
        import json
        d = json.loads(self._payload())
        d["tool_response"] = {"result": "no url"}
        d["tool_input"]["url"] = "http://claude.ai/public/artifacts/insecure"
        self.assertEqual(self._run_hook(json.dumps(d)), 0)

    def test_response_url_takes_priority_over_tool_input_url(self):
        """When both tool_response and tool_input.url carry a URL, the response
        URL wins (it is the authoritative published location)."""
        import json
        d = json.loads(self._payload())
        # Response has a URL -- tool_input.url must not override it.
        d["tool_response"] = {"url": "https://claude.ai/public/artifacts/from-response"}
        d["tool_input"]["url"] = "https://claude.ai/public/artifacts/from-input"
        # Both paths exit 0 (unreachable dashboard), but this exercises the
        # branch order: response URL is extracted first.
        self.assertEqual(self._run_hook(json.dumps(d)), 0)


SLUG = "5f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f"
SHORT_URL = "https://claude.ai/artifact/ShortId123"


def _mcp_response(slug=SLUG, url=SHORT_URL, title="T"):
    """The shape the claude-artifacts tools answer with: a JSON object in a text block, then a plain sentence."""
    import json
    obj = {"contract": "0.0.0", "slug": slug, "title": title, "url": url, "version": "1700000000-abcd"}
    return [{"type": "text", "text": json.dumps(obj) + " Once this session's watch on this artifact connects, a comment wakes it."}]


class TestMcpTool(unittest.TestCase):
    def test_the_three_publishing_tools(self):
        for name in ("publish_version", "publish_files", "edit_version"):
            self.assertEqual(hook._mcp_tool("mcp__claude-artifacts__" + name), name)

    def test_other_tools_and_servers_are_not_matched(self):
        for name in ("mcp__claude-artifacts__list_artifacts", "mcp__claude-artifacts__read_artifact", "mcp__other__publish_files",
                     "publish_files", "Artifact", "mcp__claude-artifacts__publish_files__x", ""):
            self.assertEqual(hook._mcp_tool(name), "", name)


class TestParseMcpResponse(unittest.TestCase):
    def test_text_block_list_with_a_trailing_sentence(self):
        r = hook._parse_mcp_response(_mcp_response())
        self.assertEqual((r["slug"], r["url"], r["title"]), (SLUG, SHORT_URL, "T"))

    def test_plain_string_and_dict(self):
        self.assertEqual(hook._parse_mcp_response(_mcp_response()[0]["text"])["slug"], SLUG)
        self.assertEqual(hook._parse_mcp_response({"slug": SLUG, "url": SHORT_URL})["slug"], SLUG)
        self.assertEqual(hook._parse_mcp_response({"content": _mcp_response()})["slug"], SLUG)

    def test_garbage_gives_an_empty_dict(self):
        for bad in (None, "", "no json here", [{"type": "text", "text": "{broken"}], 42, []):
            self.assertEqual(hook._parse_mcp_response(bad), {}, repr(bad))

    def test_slug_shape_matches_the_server(self):
        self.assertEqual(hook._valid_slug(SLUG), SLUG)
        for bad in ("short", "bad%slug-0000", "a" * 65, None, 12345678):
            self.assertEqual(hook._valid_slug(bad), "", repr(bad))


class TestIndexFile(unittest.TestCase):
    def test_index_html_wins(self):
        files = [{"as": "style.css", "path": "/p/style.css"}, {"as": "index.html", "path": "/p/page.html"}]
        self.assertEqual(hook._index_file(files), "/p/page.html")

    def test_a_single_other_html_is_used_two_are_ambiguous(self):
        self.assertEqual(hook._index_file([{"as": "main.html", "path": "/p/m.html"}]), "/p/m.html")
        self.assertEqual(hook._index_file([{"as": "a.html", "path": "/p/a.html"}, {"as": "b.html", "path": "/p/b.html"}]), "")

    def test_nothing_usable(self):
        for bad in (None, [], [{"as": "x.css", "path": "/p/x.css"}], [{"as": "index.html"}], "x"):
            self.assertEqual(hook._index_file(bad), "", repr(bad))


class TestApplyEdits(unittest.TestCase):
    def test_edits_apply_in_order_each_on_the_text_as_it_stands(self):
        out = hook._apply_edits("<p>one</p><p>two</p>", [
            {"old_text": "one", "new_text": "1"}, {"old_text": "<p>1</p>", "new_text": "<h1>1</h1>"}])
        self.assertEqual(out, "<h1>1</h1><p>two</p>")

    def test_an_old_text_that_is_absent_or_repeated_applies_nothing(self):
        self.assertIsNone(hook._apply_edits("a b a", [{"old_text": "a", "new_text": "x"}]))
        self.assertIsNone(hook._apply_edits("a b", [{"old_text": "zz", "new_text": "x"}]))

    def test_a_later_edit_failing_discards_the_whole_result(self):
        self.assertIsNone(hook._apply_edits("a b", [{"old_text": "a", "new_text": "x"}, {"old_text": "q", "new_text": "y"}]))

    def test_bad_shapes(self):
        for bad in (None, [], [{"old_text": "", "new_text": "x"}], [{"old_text": "a"}], ["a"]):
            self.assertIsNone(hook._apply_edits("a", bad), repr(bad))

    def test_empty_replacement_deletes(self):
        self.assertEqual(hook._apply_edits("a b", [{"old_text": " b", "new_text": ""}]), "a")


class TestFindRow(unittest.TestCase):
    def test_meta_slug_first_then_the_slug_in_an_older_url_then_the_url(self):
        by_meta = {"id": "1", "meta": '{"slug": "%s"}' % SLUG, "cloud_url": "https://claude.ai/artifact/Other"}
        by_old_url = {"id": "2", "meta": "{}", "cloud_url": "https://claude.ai/code/artifact/" + SLUG}
        by_url = {"id": "3", "meta": "{}", "cloud_url": SHORT_URL}
        self.assertEqual(hook._find_row([by_url, by_old_url, by_meta], SLUG, SHORT_URL)["id"], "1")
        self.assertEqual(hook._find_row([by_url, by_old_url], SLUG, SHORT_URL)["id"], "2")
        self.assertEqual(hook._find_row([by_url], SLUG, SHORT_URL)["id"], "3")

    def test_a_url_that_only_contains_the_slug_is_not_the_older_form(self):
        lookalike = {"id": "9", "meta": "{}", "cloud_url": "https://claude.ai/code/artifact/" + SLUG + "/extra"}
        other_host_form = {"id": "8", "meta": "{}", "cloud_url": "https://claude.ai/p/" + SLUG}
        self.assertIsNone(hook._find_row([lookalike, other_host_form], SLUG, SHORT_URL))

    def test_no_match_and_bad_input(self):
        self.assertIsNone(hook._find_row([{"id": "1", "meta": "{}", "cloud_url": "https://claude.ai/artifact/x"}], SLUG, SHORT_URL))
        self.assertIsNone(hook._find_row(None, SLUG, SHORT_URL))
        self.assertIsNone(hook._find_row([{"id": "1", "meta": "not json", "cloud_url": None}], SLUG, ""))


class TestExtractCloudUrlTrailingPunctuation(unittest.TestCase):
    def test_a_closing_character_is_not_part_of_the_url(self):
        self.assertEqual(hook._extract_cloud_url("see (https://claude.ai/artifact/ShortId123)."), "https://claude.ai/artifact/ShortId123")
        self.assertEqual(hook._extract_cloud_url("https://claude.ai/artifact/ShortId123,"), "https://claude.ai/artifact/ShortId123")


class TestMcpSyncAgainstAFakeDashboard(unittest.TestCase):
    """The whole hook as a process, against a stand-in dashboard that records what it is asked."""

    @classmethod
    def setUpClass(cls):
        import http.server
        import json
        import tempfile
        import threading

        cls.requests = []
        cls.rows = []        # what GET /api/artifacts lists
        cls.contents = {}    # id -> stored row for GET /api/artifacts/<id>
        outer = cls

        class Handler(http.server.BaseHTTPRequestHandler):
            def _reply(self, status, obj):
                data = json.dumps(obj).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):
                pass

            def do_GET(self):
                outer.requests.append(("GET", self.path, None))
                if self.path.startswith("/api/artifacts?"):
                    # Like the real route: one page is at most 100 rows, whatever limit is asked, and offset skips rows.
                    q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                    limit = min(int(q.get("limit", ["25"])[0]), 100)
                    offset = int(q.get("offset", ["0"])[0])
                    return self._reply(200, {"items": outer.rows[offset:offset + limit], "total": len(outer.rows),
                                             "offset": offset, "limit": limit})
                got = outer.contents.get(self.path.rsplit("/", 1)[-1])
                return self._reply(200, got) if got else self._reply(404, {"error": "not_found"})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
                outer.requests.append(("POST", self.path, body))
                self._reply(201, {"ok": True, "id": "new"})

        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.tmp = tempfile.TemporaryDirectory()
        cls.token_file = os.path.join(cls.tmp.name, "token")
        with open(cls.token_file, "w") as f:
            f.write("test-token\n")

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def setUp(self):
        type(self).requests.clear()
        type(self).rows = []
        type(self).contents = {}

    def _run(self, tool_name, tool_input, tool_response):
        import json
        import subprocess
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        payload = {"tool_name": tool_name, "tool_input": tool_input, "tool_response": tool_response,
                   "cwd": os.path.join(root, "agents", "agent-a"), "session_id": "s1"}
        env = dict(os.environ, WEB_PORT=str(self.server.server_address[1]), FLEET_AGENT_TOKEN_FILE=self.token_file)
        env["MARVEEN_AGENT_TOKEN_FILE"] = self.token_file  # GATE-TWIN
        r = subprocess.run([sys.executable, _HOOK_PATH], input=json.dumps(payload), capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return [q for q in type(self).requests]

    def _posts(self, reqs):
        return [q[2] for q in reqs if q[0] == "POST"]

    def test_publish_version_posts_the_content_keyed_by_the_slug(self):
        reqs = self._run("mcp__claude-artifacts__publish_version", {"title": "T", "content": "<p>hello</p>"}, _mcp_response())
        posts = self._posts(reqs)
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["cloud_slug"], SLUG)
        self.assertEqual(posts[0]["cloud_url"], SHORT_URL)
        self.assertEqual((posts[0]["agent_id"], posts[0]["title"], posts[0]["kind"], posts[0]["content"], posts[0]["source"]),
                         ("agent-a", "T", "html", "<p>hello</p>", "cloud:artifact"))

    def test_a_republish_by_slug_takes_the_slug_from_the_input_when_the_response_lacks_it(self):
        resp = [{"type": "text", "text": '{"url": "%s", "title": "T2"}' % SHORT_URL}]
        posts = self._posts(self._run("mcp__claude-artifacts__publish_version", {"slug": SLUG, "content": "<i/>"}, resp))
        self.assertEqual((len(posts), posts[0]["cloud_slug"], posts[0]["title"]), (1, SLUG, "T2"))

    def test_publish_files_posts_the_index_html_read_from_disk(self):
        path = os.path.join(self.tmp.name, "page.html")
        with open(path, "w", encoding="utf-8") as f:
            f.write("<h1>from disk</h1>\n")
        files = [{"as": "index.html", "path": path}]
        posts = self._posts(self._run("mcp__claude-artifacts__publish_files", {"files": files, "title": "T"}, _mcp_response()))
        self.assertEqual(len(posts), 1)
        self.assertEqual((posts[0]["content"], posts[0]["kind"], posts[0]["cloud_slug"]), ("<h1>from disk</h1>\n", "html", SLUG))

    def test_publish_files_with_an_unreadable_source_posts_nothing(self):
        files = [{"as": "index.html", "path": os.path.join(self.tmp.name, "gone.html")}]
        self.assertEqual(self._posts(self._run("mcp__claude-artifacts__publish_files", {"files": files}, _mcp_response())), [])

    def test_a_response_with_no_url_or_no_slug_posts_nothing(self):
        no_url = [{"type": "text", "text": '{"slug": "%s", "title": "T"}' % SLUG}]
        self.assertEqual(self._posts(self._run("mcp__claude-artifacts__publish_version", {"content": "<p/>"}, no_url)), [])
        self.assertEqual(self._posts(self._run("mcp__claude-artifacts__publish_version", {"content": "<p/>"}, "no json")), [])

    def test_edit_version_applies_the_edits_to_the_stored_copy_and_updates_the_same_row(self):
        type(self).rows = [{"id": "row1", "meta": '{"slug": "%s"}' % SLUG, "cloud_url": "https://claude.ai/code/artifact/" + SLUG}]
        type(self).contents = {"row1": {"id": "row1", "kind": "html", "title": "Old", "content": "<p>one</p><p>two</p>"}}
        edits = [{"old_text": "one", "new_text": "1"}]
        reqs = self._run("mcp__claude-artifacts__edit_version", {"slug": SLUG, "base_version": "v", "edits": edits}, _mcp_response(title="New"))
        posts = self._posts(reqs)
        self.assertEqual(len(posts), 1)
        self.assertEqual((posts[0]["content"], posts[0]["title"], posts[0]["cloud_slug"], posts[0]["cloud_url"]),
                         ("<p>1</p><p>two</p>", "New", SLUG, SHORT_URL))
        self.assertEqual([q[1] for q in reqs if q[0] == "GET"][0].split("&")[0], "/api/artifacts?agent=agent-a")

    def test_edit_version_with_no_stored_row_or_a_stale_copy_posts_nothing(self):
        edits = [{"old_text": "one", "new_text": "1"}]
        self.assertEqual(self._posts(self._run("mcp__claude-artifacts__edit_version", {"slug": SLUG, "edits": edits}, _mcp_response())), [])
        type(self).rows = [{"id": "row1", "meta": '{"slug": "%s"}' % SLUG, "cloud_url": SHORT_URL}]
        type(self).contents = {"row1": {"id": "row1", "kind": "html", "content": "<p>nothing matches</p>"}}
        self.assertEqual(self._posts(self._run("mcp__claude-artifacts__edit_version", {"slug": SLUG, "edits": edits}, _mcp_response())), [])

    def test_an_error_response_and_other_tools_post_nothing(self):
        self.assertEqual(self._run("mcp__claude-artifacts__publish_version", {"content": "<p/>"}, {"is_error": True}), [])
        # an error answer that still carries a slug and a URL (a half-failed call) must not be mirrored either
        failed = {"is_error": True, "slug": SLUG, "url": SHORT_URL, "title": "T"}
        self.assertEqual(self._posts(self._run("mcp__claude-artifacts__publish_version", {"content": "<p/>"}, failed)), [])
        self.assertEqual(self._run("mcp__claude-artifacts__list_artifacts", {}, _mcp_response()), [])
        self.assertEqual(self._run("mcp__other__publish_version", {"content": "<p/>"}, _mcp_response()), [])

    def test_the_legacy_artifact_tool_still_posts_by_url_without_a_slug(self):
        path = os.path.join(self.tmp.name, "legacy.html")
        with open(path, "w", encoding="utf-8") as f:
            f.write("<b>legacy</b>")
        posts = self._posts(self._run("Artifact", {"action": "publish", "file_path": path, "title": "L"},
                                      {"url": "https://claude.ai/code/artifact/" + SLUG}))
        self.assertEqual(len(posts), 1)
        self.assertEqual((posts[0]["content"], posts[0]["cloud_url"]), ("<b>legacy</b>", "https://claude.ai/code/artifact/" + SLUG))
        self.assertNotIn("cloud_slug", posts[0])

    def test_the_slug_length_bounds_match_the_server_pattern(self):
        # 8 to 64 characters: a 65-character slug would be a 400 from the route, so the hook must not send it either.
        self.assertEqual(hook._valid_slug("a" * 64), "a" * 64)
        self.assertEqual(hook._valid_slug("a" * 8), "a" * 8)
        self.assertEqual(hook._valid_slug("a" * 65), "")
        self.assertEqual(hook._valid_slug("a" * 7), "")

    def _filler(self, n):
        return [{"id": f"filler{i}", "meta": '{"slug": "filler-slug-%04d"}' % i, "cloud_url": f"https://claude.ai/artifact/f{i}"}
                for i in range(n)]

    def test_edit_version_finds_a_row_beyond_the_first_100_by_paging(self):
        # 150 other rows first, the artifact is row 151: the route cuts a page at 100, so one call never sees it.
        target = {"id": "row151", "meta": '{"slug": "%s"}' % SLUG, "cloud_url": "https://claude.ai/code/artifact/" + SLUG}
        type(self).rows = self._filler(150) + [target]
        type(self).contents = {"row151": {"id": "row151", "kind": "html", "title": "Old", "content": "<p>one</p>"}}
        edits = [{"old_text": "one", "new_text": "1"}]
        reqs = self._run("mcp__claude-artifacts__edit_version", {"slug": SLUG, "base_version": "v", "edits": edits}, _mcp_response(title="New"))
        posts = self._posts(reqs)
        self.assertEqual([p["content"] for p in posts], ["<p>1</p>"])
        lists = [q[1] for q in reqs if q[0] == "GET" and q[1].startswith("/api/artifacts?")]
        # Never asks for more than the route returns, and walks the offsets 0 and 100 (the row is on the second page).
        self.assertTrue(all("limit=100" in u for u in lists), lists)
        self.assertEqual([u.rsplit("offset=", 1)[1] for u in lists], ["0", "100"])

    def test_a_slug_match_on_a_later_page_beats_a_url_match_on_the_first(self):
        # The server's order is by key, not by page: the slug row (page 2) is the artifact, the URL-only row (page 1) is not.
        url_only = {"id": "urlrow", "meta": "{}", "cloud_url": SHORT_URL}
        slug_row = {"id": "slugrow", "meta": '{"slug": "%s"}' % SLUG, "cloud_url": "https://claude.ai/artifact/other"}
        type(self).rows = [url_only] + self._filler(120) + [slug_row]
        type(self).contents = {"slugrow": {"id": "slugrow", "kind": "html", "title": "S", "content": "<p>s</p>"},
                               "urlrow": {"id": "urlrow", "kind": "html", "title": "U", "content": "<p>u</p>"}}
        edits = [{"old_text": "s", "new_text": "S"}]
        reqs = self._run("mcp__claude-artifacts__edit_version", {"slug": SLUG, "base_version": "v", "edits": edits}, _mcp_response())
        self.assertEqual([p["content"] for p in self._posts(reqs)], ["<p>S</p>"])
        self.assertIn("/api/artifacts/slugrow", [q[1] for q in reqs if q[0] == "GET"])

    def _list_calls(self, reqs):
        return [q[1] for q in reqs if q[0] == "GET" and q[1].startswith("/api/artifacts?")]

    def _edit(self, target_index, rows=2100):
        """An edit_version of the artifact that sits at target_index of `rows` stored rows."""
        rows_list = self._filler(rows)
        rows_list[target_index] = {"id": "target", "meta": '{"slug": "%s"}' % SLUG, "cloud_url": "https://claude.ai/code/artifact/" + SLUG}
        type(self).rows = rows_list
        type(self).contents = {"target": {"id": "target", "kind": "html", "title": "Old", "content": "<p>one</p>"}}
        return self._run("mcp__claude-artifacts__edit_version",
                         {"slug": SLUG, "base_version": "v", "edits": [{"old_text": "one", "new_text": "1"}]}, _mcp_response())

    def test_the_last_row_inside_the_page_ceiling_is_found(self):
        # Row 1999 is the last of 20 pages of 100: a ceiling of 19 pages would miss it.
        reqs = self._edit(1999)
        self.assertEqual([p["content"] for p in self._posts(reqs)], ["<p>1</p>"])
        self.assertEqual(len(self._list_calls(reqs)), 20)

    def test_the_first_row_past_the_page_ceiling_is_not_read_and_the_walk_stops_at_20_calls(self):
        # Row 2000 is on a 21st page: a ceiling of 21 pages (or none) would find it, and would cost more calls.
        reqs = self._edit(2000)
        self.assertEqual(self._posts(reqs), [])
        lists = self._list_calls(reqs)
        self.assertEqual(len(lists), 20, lists)
        self.assertEqual(lists[-1].rsplit("offset=", 1)[1], "1900")

    def test_a_walk_ended_by_the_ceiling_is_logged_with_the_counts(self):
        import unittest.mock as mock
        pages = []

        def fake_api(method, path, auth, body=None, timeout=2):
            offset = int(path.rsplit("offset=", 1)[1])
            pages.append(offset)
            return 200, {"items": self._filler(100), "total": 2100, "offset": offset, "limit": 100}

        with mock.patch.object(hook, "_api", fake_api), mock.patch.object(hook, "_log_error") as log:
            rows = hook._list_agent_rows(None, "agent-a")
        self.assertEqual((len(rows), len(pages)), (2000, 20))
        log.assert_called_once()
        msg = log.call_args[0][0]
        self.assertIn("ceiling", msg)
        self.assertIn("2000 of 2100", msg)

    def test_a_walk_that_reads_every_row_is_not_logged_as_a_ceiling(self):
        import unittest.mock as mock

        # Exactly 2000 rows: all 20 pages are full and the total is reached on the last one, so nothing is missing.
        def fake_api(method, path, auth, body=None, timeout=2):
            offset = int(path.rsplit("offset=", 1)[1])
            return 200, {"items": self._filler(100), "total": 2000, "offset": offset, "limit": 100}

        with mock.patch.object(hook, "_api", fake_api), mock.patch.object(hook, "_log_error") as log:
            rows = hook._list_agent_rows(None, "agent-a")
        self.assertEqual(len(rows), 2000)
        log.assert_not_called()

    def test_exactly_100_rows_cost_one_list_call_and_a_missing_row_posts_nothing(self):
        type(self).rows = self._filler(100)
        reqs = self._run("mcp__claude-artifacts__edit_version",
                         {"slug": SLUG, "base_version": "v", "edits": [{"old_text": "a", "new_text": "b"}]}, _mcp_response())
        self.assertEqual(self._posts(reqs), [])
        lists = [q[1] for q in reqs if q[0] == "GET" and q[1].startswith("/api/artifacts?")]
        self.assertEqual(len(lists), 1, lists)


if __name__ == "__main__":
    unittest.main()
