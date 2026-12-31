#!/usr/bin/env python3
"""Unit tests for scripts/hooks/context-watchdog.py (context watchdog phases
2+3).

The hook opens NO database: PostgreSQL is its only data path (the route cells are
scripts/__tests__/context-watchdog-pg.test.py), and an install that is not on
PostgreSQL gets a silent no-op. So this file has two halves:

  - the pure-logic helpers, fed directly (context_tokens, latest_usage_event,
    _known_agent_cwd, find_turn_start_event, model_call_duration_ms, the three
    payload builders build_usage / build_turn_span / build_model_span,
    render_handoff, _hash_handoff_text, _pct_band, decide_emit);
  - main() as a real subprocess when the install is NOT on PostgreSQL: exit 0,
    nothing on stdout (no additionalContext injection), nothing on stderr, no
    network call, and nothing written anywhere (the whole isolated store
    directory has the same checksum before and after; a pre-made SQLite file at
    the LEDGER_DB_PATH location is byte-identical afterwards and sqlite3.connect
    is never reached).

What the SQLite-era cells of this file proved moved to the route boundary: the
hook-side half (what the hook POSTs) is context-watchdog-pg.test.py, the
server-side half (the INSERT shape, the ON CONFLICT upserts, the tenant stamping,
closing the stale turn spans, the audit row, the threshold read) is
src/__tests__/hooks-watchdog-facts-route.test.ts and
src/__tests__/pg/hooks-watchdog-facts.pg.test.ts.

Privacy: only neutral fixture data; no real agent names, tokens, or chat IDs.
"""
import datetime
import hashlib
import importlib.util
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import unittest

# isolated copy of the hooks (empty store, no PG marker): PR 959 test-only isolation, see pg_install_isolation.py
from pg_install_isolation import isolated_hooks_dir  # noqa: E402
_HOOKS_DIR = isolated_hooks_dir()
_HOOK_PATH = os.path.join(_HOOKS_DIR, "context-watchdog.py")
# Mirrors ledger_lib._install_dir(): two levels up from scripts/hooks/.
_INSTALL_DIR = os.path.dirname(os.path.dirname(_HOOKS_DIR))

_spec = importlib.util.spec_from_file_location("context_watchdog", _HOOK_PATH)
hook = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(hook)  # type: ignore[union-attr]


def _make_db(path):
    """A STALE ledger file (the schema the hook read in its SQLite days). The hook must not touch it: the PG cells use it
    as a contradicting fixture, the not-PG cells as a decoy that would drive an injection if the hook still read it."""
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE token_usage (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          agent TEXT NOT NULL,
          session_id TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
          content_preview TEXT,
          tool_name TEXT,
          thinking_tokens INTEGER NOT NULL DEFAULT 0,
          model TEXT,
          tenant_id TEXT NOT NULL DEFAULT 'default'
        );
        CREATE UNIQUE INDEX idx_token_usage_dedup ON token_usage(agent, session_id, timestamp, input_tokens, output_tokens);

        CREATE TABLE tenant_agent_availability (
          tenant_id  TEXT NOT NULL,
          agent_id   TEXT NOT NULL,
          enabled    INTEGER NOT NULL DEFAULT 1,
          updated_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (tenant_id, agent_id)
        );

        CREATE TABLE fleet_blackboard (
          id         TEXT PRIMARY KEY,
          agent_id   TEXT NOT NULL UNIQUE,
          task_ref   TEXT,
          status     TEXT NOT NULL DEFAULT 'active',
          summary    TEXT NOT NULL,
          updated_at INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE kanban_cards (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'planned',
          assignee TEXT,
          updated_at INTEGER NOT NULL DEFAULT 0,
          archived_at INTEGER
        );

        CREATE TABLE agent_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          from_agent TEXT NOT NULL,
          to_agent TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE hook_audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          agent_id TEXT,
          hook_type TEXT NOT NULL,
          verdict TEXT NOT NULL,
          tool_name TEXT,
          content_hash TEXT,
          reason TEXT,
          session_id TEXT,
          trigger_source TEXT,
          tenant_id TEXT
        );

        CREATE TABLE tenants (
          id            TEXT PRIMARY KEY,
          main_agent_id TEXT,
          disabled_at   INTEGER
        );

        CREATE TABLE agent_tenant_context (
          agent_id   TEXT PRIMARY KEY,
          tenant_id  TEXT NOT NULL,
          status     TEXT NOT NULL,
          source     TEXT NOT NULL DEFAULT '',
          session_id TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE agent_settings (
          agent_id      TEXT NOT NULL,
          setting_key   TEXT NOT NULL,
          setting_value TEXT NOT NULL,
          tenant_id     TEXT NOT NULL DEFAULT 'default',
          updated_at    INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (agent_id, setting_key)
        );

        CREATE TABLE otel_spans (
          trace_id       TEXT NOT NULL,
          span_id        TEXT NOT NULL,
          parent_span_id TEXT,
          agent_id       TEXT NOT NULL,
          operation      TEXT NOT NULL,
          start_ms       INTEGER NOT NULL,
          end_ms         INTEGER,
          status         TEXT NOT NULL DEFAULT 'ok'
                           CHECK(status IN ('ok','error','timeout','running')),
          attributes     TEXT,
          exported_at    INTEGER,
          tenant_id      TEXT,
          PRIMARY KEY (trace_id, span_id)
        );
        """
    )
    conn.commit()
    return conn


def _write_jsonl(path, events):
    with open(path, "w", encoding="utf-8") as f:
        for ev in events:
            f.write(json.dumps(ev) + "\n")


def _usage_event(input_tokens=1000, output_tokens=50, cache_read=0, cache_creation=0,
                  ts="2026-09-08T10:00:00.000Z", text="hello"):
    return {
        "type": "assistant",
        "timestamp": ts,
        "sessionId": "sess-1",
        "message": {
            "id": "msg_1",
            "model": "claude-test-model",
            "usage": {
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "cache_read_input_tokens": cache_read,
                "cache_creation_input_tokens": cache_creation,
            },
            "content": [{"type": "text", "text": text}],
        },
    }


def _user_event(text="hi", ts="2026-09-08T09:59:00.000Z", uuid="turn-uuid-1"):
    """A real user-turn-start transcript line (F3 agent.turn boundary)."""
    return {
        "type": "user",
        "timestamp": ts,
        "uuid": uuid,
        "sessionId": "sess-1",
        "message": {"role": "user", "content": text},
    }


def _tool_result_event(ts="2026-09-08T09:59:30.000Z", uuid="tr-1"):
    """A tool_result envelope Claude Code also logs with role=user -- must
    NOT be mistaken for a real agent.turn boundary."""
    return {
        "type": "user",
        "timestamp": ts,
        "uuid": uuid,
        "sessionId": "sess-1",
        "message": {
            "role": "user",
            "content": [{"type": "tool_result", "tool_use_id": "x", "content": "ok"}],
        },
    }


class TestContextTokens(unittest.TestCase):
    def test_sums_input_and_cache_not_output(self):
        usage = {"input_tokens": 100, "output_tokens": 9999, "cache_read_input_tokens": 20, "cache_creation_input_tokens": 5}
        self.assertEqual(hook.context_tokens(usage), 125)

    def test_missing_fields_default_zero(self):
        self.assertEqual(hook.context_tokens({}), 0)


class TestLatestUsageEvent(unittest.TestCase):
    def test_returns_last_usage_bearing_line(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "t.jsonl")
            _write_jsonl(path, [
                _usage_event(input_tokens=100, text="first"),
                {"type": "user", "message": {"content": "no usage here"}},
                _usage_event(input_tokens=200, text="last"),
            ])
            ev = hook.latest_usage_event(path)
            self.assertIsNotNone(ev)
            self.assertEqual(ev["message"]["usage"]["input_tokens"], 200)

    def test_skips_malformed_lines(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "t.jsonl")
            with open(path, "w", encoding="utf-8") as f:
                f.write("not json at all\n")
                f.write(json.dumps(_usage_event(input_tokens=42)) + "\n")
                f.write("{broken\n")
            ev = hook.latest_usage_event(path)
            self.assertEqual(ev["message"]["usage"]["input_tokens"], 42)

    def test_missing_file_returns_none(self):
        self.assertIsNone(hook.latest_usage_event("/nonexistent/path/x.jsonl"))

    def test_empty_path_returns_none(self):
        self.assertIsNone(hook.latest_usage_event(""))

    def test_no_usage_lines_returns_none(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "t.jsonl")
            _write_jsonl(path, [{"type": "user", "message": {"content": "hi"}}])
            self.assertIsNone(hook.latest_usage_event(path))


class TestKnownAgentCwd(unittest.TestCase):
    """Phase-4 gate: recognises the main install root and a sub-agent's own
    agents/<id> dir; rejects everything else (unknown paths AND the
    ephemeral agent-worker.ts pool, whose cwd is outside both shapes)."""

    def test_main_install_root_resolves_to_main_agent_id(self):
        self.assertEqual(hook._known_agent_cwd(_INSTALL_DIR), hook.ledger_lib.main_agent_id())

    def test_subagent_dir_resolves_to_its_own_id(self):
        cwd = os.path.join(_INSTALL_DIR, "agents", "sub-a")
        self.assertEqual(hook._known_agent_cwd(cwd), "sub-a")

    def test_subagent_dir_trailing_slash_still_resolves(self):
        cwd = os.path.join(_INSTALL_DIR, "agents", "sub-a") + "/"
        self.assertEqual(hook._known_agent_cwd(cwd), "sub-a")

    def test_ephemeral_worker_home_is_rejected(self):
        # Matches agent-worker.ts's workerHomeFor(): ~/.{agent}-worker(-fast),
        # outside both the install root and agents/<id>.
        cwd = os.path.expanduser("~/.marveen-worker")
        self.assertIsNone(hook._known_agent_cwd(cwd))

    def test_unrelated_path_is_rejected(self):
        self.assertIsNone(hook._known_agent_cwd("/tmp/some/other/worker/home"))

    def test_empty_cwd_is_rejected(self):
        self.assertIsNone(hook._known_agent_cwd(""))
        self.assertIsNone(hook._known_agent_cwd(None))


class TestBuildUsage(unittest.TestCase):
    """build_usage: the token_usage fields of one transcript line, the `usage` of the watchdog-record route payload.
    (Ported from the cells that read the row back out of a SQLite token_usage table; the INSERT itself, the upsert and
    the tenant stamp are the server's: src/__tests__/hooks-watchdog-facts-route.test.ts.)"""

    TS = int(datetime.datetime(2026, 9, 8, 10, 0, 0, tzinfo=datetime.timezone.utc).timestamp())

    def test_carries_every_token_field_the_session_the_model_and_the_tool(self):
        ev = _usage_event(input_tokens=111, output_tokens=22, cache_read=3, cache_creation=4, text="preview text")
        self.assertEqual(hook.build_usage("sess-1", ev, "Bash"), {
            "session_id": "sess-1", "timestamp": self.TS,
            "input_tokens": 111, "output_tokens": 22, "cache_read_tokens": 3, "cache_creation_tokens": 4,
            "model": "claude-test-model", "content_preview": "preview text", "tool_name": "Bash",
        })

    def test_names_neither_an_agent_nor_a_tenant(self):
        # the agent is the token's and the tenants are the server's: a field here would be a client-side claim
        keys = set(hook.build_usage("sess-1", _usage_event(), "Bash"))
        self.assertFalse(keys & {"agent", "agent_id", "tenant_id", "tenant"}, keys)

    def test_a_line_without_a_usable_timestamp_gives_none(self):
        for bad in (None, "", "yesterday"):
            ev = _usage_event()
            ev["timestamp"] = bad
            self.assertIsNone(hook.build_usage("sess-1", ev, "Bash"), bad)

    def test_missing_or_null_usage_fields_are_zero(self):
        ev = _usage_event()
        ev["message"]["usage"] = {"input_tokens": None, "output_tokens": 7}
        u = hook.build_usage("sess-1", ev, None)
        self.assertEqual((u["input_tokens"], u["output_tokens"], u["cache_read_tokens"], u["cache_creation_tokens"]), (0, 7, 0, 0))
        self.assertIsNone(u["tool_name"])

    def test_the_preview_is_the_first_text_block_capped_at_200(self):
        ev = _usage_event(text="x" * 500)
        self.assertEqual(hook.build_usage("sess-1", ev, "Bash")["content_preview"], "x" * 200)
        ev["message"]["content"] = [{"type": "tool_use", "name": "t"}, {"type": "text", "text": ""}, {"type": "text", "text": "second"}]
        self.assertEqual(hook.build_usage("sess-1", ev, "Bash")["content_preview"], "second")
        ev["message"]["content"] = "plain string content"
        self.assertEqual(hook.build_usage("sess-1", ev, "Bash")["content_preview"], "plain string content")

    def test_no_text_gives_a_null_preview(self):
        ev = _usage_event()
        ev["message"]["content"] = [{"type": "tool_use", "name": "t"}]
        self.assertIsNone(hook.build_usage("sess-1", ev, "Bash")["content_preview"])
        del ev["message"]["content"]
        self.assertIsNone(hook.build_usage("sess-1", ev, "Bash")["content_preview"])


class TestIsRealUserTurnStart(unittest.TestCase):
    def test_string_content_is_real(self):
        self.assertTrue(hook._is_real_user_turn_start({"role": "user", "content": "hello"}))

    def test_empty_string_is_not_real(self):
        self.assertFalse(hook._is_real_user_turn_start({"role": "user", "content": "   "}))

    def test_tool_result_only_list_is_not_real(self):
        content = [{"type": "tool_result", "tool_use_id": "x"}]
        self.assertFalse(hook._is_real_user_turn_start({"role": "user", "content": content}))

    def test_text_block_in_list_is_real(self):
        content = [{"type": "text", "text": "hi"}]
        self.assertTrue(hook._is_real_user_turn_start({"role": "user", "content": content}))

    def test_mixed_list_with_any_non_tool_result_is_real(self):
        content = [{"type": "tool_result", "tool_use_id": "x"}, {"type": "text", "text": "hi"}]
        self.assertTrue(hook._is_real_user_turn_start({"role": "user", "content": content}))

    def test_missing_content_is_not_real(self):
        self.assertFalse(hook._is_real_user_turn_start({"role": "user"}))


class TestFindTurnStartEvent(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmpdir.name, "t.jsonl")

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_finds_nearest_real_user_message_skipping_tool_results(self):
        events = [
            _user_event(text="first turn", ts="2026-09-08T09:00:00.000Z", uuid="turn-1"),
            _usage_event(ts="2026-09-08T09:00:05.000Z"),
            _tool_result_event(ts="2026-09-08T09:00:06.000Z", uuid="tr-1"),
            _user_event(text="second turn", ts="2026-09-08T09:05:00.000Z", uuid="turn-2"),
            _usage_event(ts="2026-09-08T09:05:05.000Z"),
        ]
        _write_jsonl(self.path, events)
        ev = hook.find_turn_start_event(self.path, before_ts=hook._parse_ts("2026-09-08T09:05:05.000Z"))
        self.assertEqual(ev["uuid"], "turn-2")

    def test_before_ts_excludes_later_turns(self):
        events = [
            _user_event(text="first turn", ts="2026-09-08T09:00:00.000Z", uuid="turn-1"),
            _usage_event(ts="2026-09-08T09:00:05.000Z"),
            _user_event(text="second turn", ts="2026-09-08T09:05:00.000Z", uuid="turn-2"),
        ]
        _write_jsonl(self.path, events)
        ev = hook.find_turn_start_event(self.path, before_ts=hook._parse_ts("2026-09-08T09:00:05.000Z"))
        self.assertEqual(ev["uuid"], "turn-1")

    def test_no_user_message_returns_none(self):
        _write_jsonl(self.path, [_usage_event()])
        self.assertIsNone(hook.find_turn_start_event(self.path))

    def test_missing_file_returns_none(self):
        self.assertIsNone(hook.find_turn_start_event("/nonexistent/path/x.jsonl"))

    def test_empty_path_returns_none(self):
        self.assertIsNone(hook.find_turn_start_event(""))


class TestBuildTurnSpan(unittest.TestCase):
    """build_turn_span: the agent.turn span of the turn in progress, a `spans` item of the watchdog-record payload.
    (Ported from the write_agent_turn_span cells; the upsert, the end_ms roll-forward on the table and the exported_at
    bookkeeping are the server's: src/__tests__/hooks-watchdog-facts-route.test.ts 'a second write refreshes end_ms'.)"""

    def test_is_a_running_root_span_of_the_session_trace_named_by_the_turn_uuid(self):
        turn_ev = _user_event(uuid="turn-1", ts="2026-09-08T09:00:00.000Z")
        self.assertEqual(hook.build_turn_span("sess-1", turn_ev, 1700000000000), {
            "operation": "agent.turn", "trace_id": "sess-1", "span_id": "turn-1", "parent_span_id": None,
            "start_ms": int(datetime.datetime(2026, 9, 8, 9, 0, 0, tzinfo=datetime.timezone.utc).timestamp()) * 1000,
            "end_ms": 1700000000000, "status": "running", "attributes": None,
        })

    def test_the_next_call_rolls_only_end_ms_forward(self):
        turn_ev = _user_event(uuid="turn-1", ts="2026-09-08T09:00:00.000Z")
        a = hook.build_turn_span("sess-1", turn_ev, 1000)
        b = hook.build_turn_span("sess-1", turn_ev, 2000)
        self.assertEqual((a["end_ms"], b["end_ms"]), (1000, 2000))
        self.assertEqual({k: v for k, v in a.items() if k != "end_ms"}, {k: v for k, v in b.items() if k != "end_ms"})

    def test_a_turn_event_without_a_uuid_gives_none(self):
        turn_ev = _user_event()
        del turn_ev["uuid"]
        self.assertIsNone(hook.build_turn_span("sess-1", turn_ev, 1000))

    def test_an_unusable_turn_timestamp_starts_the_span_at_the_latest_event(self):
        turn_ev = _user_event(ts="yesterday")
        self.assertEqual(hook.build_turn_span("sess-1", turn_ev, 5000)["start_ms"], 5000)


class TestBuildModelSpan(unittest.TestCase):
    """build_model_span: the model.call span of the latest usage line, a `spans` item of the watchdog-record payload.
    (Ported from the write_model_call_span cells; the tenant stamp and the column fallback were SQL and are the server's.)"""

    TS_MS = int(datetime.datetime(2026, 9, 8, 10, 0, 0, tzinfo=datetime.timezone.utc).timestamp()) * 1000

    def test_is_a_model_call_span_named_by_the_api_message_id(self):
        ev = _usage_event(input_tokens=10, output_tokens=5, cache_read=1, cache_creation=2)
        span = hook.build_model_span("sess-1", ev, "turn-1")
        attrs = json.loads(span.pop("attributes"))
        self.assertEqual(span, {
            "operation": "model.call", "trace_id": "sess-1", "span_id": "msg_1", "parent_span_id": "turn-1",
            "start_ms": self.TS_MS, "end_ms": self.TS_MS, "status": "ok",
        })
        self.assertEqual(attrs, {"model": "claude-test-model", "input_tokens": 10, "output_tokens": 5,
                                 "cache_read_tokens": 1, "cache_creation_tokens": 2})

    def test_without_a_turn_the_span_has_no_parent(self):
        self.assertIsNone(hook.build_model_span("sess-1", _usage_event(), None)["parent_span_id"])

    def test_without_a_message_id_or_a_usable_timestamp_it_gives_none(self):
        ev = _usage_event()
        del ev["message"]["id"]
        self.assertIsNone(hook.build_model_span("sess-1", ev, None))
        ev = _usage_event(ts="yesterday")
        self.assertIsNone(hook.build_model_span("sess-1", ev, None))

    def _span(self, **kw):
        span = hook.build_model_span("sess-1", _usage_event(), "turn-1", **kw)
        return span["start_ms"], span["end_ms"], json.loads(span["attributes"])

    def test_a_measured_duration_moves_the_start_back_and_marks_the_span_approximate(self):
        start, end, attrs = self._span(duration_ms=2500)
        self.assertEqual(end - start, 2500)
        self.assertEqual(attrs["fleet.duration.source"], "transcript")
        # the old key is not written any more
        self.assertNotIn("marveen.duration.source", attrs)

    def test_without_a_duration_the_span_is_as_before_and_unmarked(self):
        for kw in ({}, {"duration_ms": None}):
            start, end, attrs = self._span(**kw)
            self.assertEqual(start, end)
            self.assertNotIn("fleet.duration.source", attrs)

    def test_a_duration_that_is_not_plausible_is_ignored_not_trusted(self):
        for bad in (0, -5, hook.DURATION_MAX_MS + 1, True, "3000", 2.5, float("nan")):
            start, end, attrs = self._span(duration_ms=bad)
            self.assertEqual(start, end, bad)
            self.assertNotIn("fleet.duration.source", attrs, bad)

    def test_the_cap_itself_is_accepted(self):
        start, end, _ = self._span(duration_ms=hook.DURATION_MAX_MS)
        self.assertEqual(end - start, hook.DURATION_MAX_MS)

    def test_the_span_still_carries_the_token_attributes_next_to_the_marker(self):
        span = hook.build_model_span("sess-1", _usage_event(input_tokens=10, output_tokens=5), "turn-1", duration_ms=1000)
        attrs = json.loads(span["attributes"])
        self.assertEqual((attrs["input_tokens"], attrs["output_tokens"], attrs["model"]), (10, 5, "claude-test-model"))


def _tline(uuid, parent, kind, ts, msg_id=None, extra=None):
    """One transcript line of the shape model_call_duration_ms reads."""
    obj = {"uuid": uuid, "parentUuid": parent, "type": kind, "timestamp": ts, "message": {}}
    if msg_id:
        obj["message"]["id"] = msg_id
    obj.update(extra or {})
    return json.dumps(obj, separators=(",", ":"))


class TestModelCallDuration(unittest.TestCase):
    """model_call_duration_ms: an approximation from transcript timestamps that must never raise."""

    def setUp(self):
        self.tmp = tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False)
        self.path = self.tmp.name

    def tearDown(self):
        self.tmp.close()
        if os.path.exists(self.path):
            os.unlink(self.path)

    def write(self, lines, raw_tail=""):
        with open(self.path, "w", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + ("\n" if lines else "") + raw_tail)

    def ev(self, uuid, parent, ts, msg_id="msg_1"):
        return json.loads(_tline(uuid, parent, "assistant", ts, msg_id))

    def test_single_line_response_is_measured_from_the_line_it_answers(self):
        self.write([_tline("u1", None, "user", "2026-09-08T10:00:00.000Z"),
                    _tline("a1", "u1", "assistant", "2026-09-08T10:00:03.250Z", "msg_1")])
        self.assertEqual(hook.model_call_duration_ms(self.path, self.ev("a1", "u1", "2026-09-08T10:00:03.250Z")), 3250)

    def test_a_response_of_several_blocks_is_followed_back_to_the_line_before_its_first_block(self):
        self.write([_tline("r0", None, "user", "2026-09-08T10:00:00.000Z", extra={"toolUseResult": {}}),
                    _tline("a1", "r0", "assistant", "2026-09-08T10:00:02.000Z", "msg_1"),   # thinking
                    _tline("a2", "a1", "assistant", "2026-09-08T10:00:04.000Z", "msg_1"),   # text
                    _tline("a3", "a2", "assistant", "2026-09-08T10:00:07.500Z", "msg_1")])  # tool_use, the usage line
        self.assertEqual(hook.model_call_duration_ms(self.path, self.ev("a3", "a2", "2026-09-08T10:00:07.500Z")), 7500)

    def test_a_parent_that_is_another_response_is_where_the_measurement_starts(self):
        self.write([_tline("a0", None, "assistant", "2026-09-08T10:00:00.000Z", "msg_0"),
                    _tline("a1", "a0", "assistant", "2026-09-08T10:00:01.000Z", "msg_1")])
        self.assertEqual(hook.model_call_duration_ms(self.path, self.ev("a1", "a0", "2026-09-08T10:00:01.000Z")), 1000)

    def test_no_parent_uuid_gives_none(self):
        self.write([_tline("a1", None, "assistant", "2026-09-08T10:00:03.000Z", "msg_1")])
        self.assertIsNone(hook.model_call_duration_ms(self.path, self.ev("a1", None, "2026-09-08T10:00:03.000Z")))

    def test_a_chain_that_starts_inside_the_response_gives_none(self):
        self.write([_tline("a1", None, "assistant", "2026-09-08T10:00:00.000Z", "msg_1"),
                    _tline("a2", "a1", "assistant", "2026-09-08T10:00:05.000Z", "msg_1")])
        self.assertIsNone(hook.model_call_duration_ms(self.path, self.ev("a2", "a1", "2026-09-08T10:00:05.000Z")))

    def test_a_parent_that_is_not_in_the_transcript_gives_none(self):
        self.write([_tline("zz", None, "user", "2026-09-08T10:00:00.000Z")])
        self.assertIsNone(hook.model_call_duration_ms(self.path, self.ev("a1", "missing", "2026-09-08T10:00:03.000Z")))

    def test_a_parent_outside_the_tail_that_was_read_gives_none(self):
        old = _tline("u1", None, "user", "2026-09-08T10:00:00.000Z")
        filler = [_tline("f%d" % i, "u1", "user", "2026-09-08T10:00:01.000Z", extra={"pad": "x" * 2000}) for i in range(400)]
        self.write([old] + filler + [_tline("a1", "f399", "assistant", "2026-09-08T10:00:03.000Z", "msg_1")])
        self.assertGreater(os.path.getsize(self.path), hook.DURATION_TAIL_BYTES)
        self.assertIsNone(hook.model_call_duration_ms(self.path, self.ev("a1", "u1", "2026-09-08T10:00:03.000Z")))
        # while a parent that is inside the tail of the same big file is found
        self.assertEqual(hook.model_call_duration_ms(self.path, self.ev("a1", "f399", "2026-09-08T10:00:03.000Z")), 2000)

    def test_text_that_merely_mentions_the_uuid_is_not_the_line(self):
        # the decoy comes AFTER u1 in the file (the lookup scans from the end) and nests the same id as a key
        self.write([_tline("u1", None, "user", "2026-09-08T10:00:00.000Z"),
                    _tline("decoy", None, "user", "2026-09-08T10:00:02.900Z",
                           extra={"toolUseResult": {"uuid": "u1"}}),
                    _tline("a1", "u1", "assistant", "2026-09-08T10:00:03.000Z", "msg_1")])
        self.assertEqual(hook.model_call_duration_ms(self.path, self.ev("a1", "u1", "2026-09-08T10:00:03.000Z")), 3000)

    def test_garbage_lines_and_a_cut_first_line_are_skipped(self):
        self.write(["{not json", _tline("u1", None, "user", "2026-09-08T10:00:00.000Z"), "\x00\x01 binary", ""],
                   raw_tail=_tline("a1", "u1", "assistant", "2026-09-08T10:00:02.000Z", "msg_1"))
        self.assertEqual(hook.model_call_duration_ms(self.path, self.ev("a1", "u1", "2026-09-08T10:00:02.000Z")), 2000)

    def test_missing_unreadable_or_empty_input_gives_none(self):
        ev = self.ev("a1", "u1", "2026-09-08T10:00:03.000Z")
        self.assertIsNone(hook.model_call_duration_ms("/nonexistent/path.jsonl", ev))
        self.assertIsNone(hook.model_call_duration_ms("", ev))
        self.assertIsNone(hook.model_call_duration_ms(None, ev))
        self.assertIsNone(hook.model_call_duration_ms(os.path.dirname(self.path), ev))  # a directory
        self.write([])
        self.assertIsNone(hook.model_call_duration_ms(self.path, ev))

    def test_zero_negative_and_over_the_cap_give_none_and_the_cap_itself_is_kept(self):
        for start, want in (("2026-09-08T10:00:03.000Z", None),    # zero
                            ("2026-09-08T10:00:09.000Z", None),    # negative
                            ("2026-09-08T09:29:59.000Z", None),    # 30 min + 4 s
                            ("2026-09-08T09:30:03.000Z", hook.DURATION_MAX_MS)):  # exactly the cap
            self.write([_tline("u1", None, "user", start), _tline("a1", "u1", "assistant", "2026-09-08T10:00:03.000Z", "msg_1")])
            self.assertEqual(hook.model_call_duration_ms(self.path, self.ev("a1", "u1", "2026-09-08T10:00:03.000Z")), want, start)

    def test_a_timestamp_that_does_not_parse_gives_none(self):
        self.write([_tline("u1", None, "user", "yesterday"), _tline("a1", "u1", "assistant", "2026-09-08T10:00:03.000Z", "msg_1")])
        self.assertIsNone(hook.model_call_duration_ms(self.path, self.ev("a1", "u1", "2026-09-08T10:00:03.000Z")))
        self.write([_tline("u1", None, "user", "2026-09-08T10:00:00.000Z")])
        self.assertIsNone(hook.model_call_duration_ms(self.path, self.ev("a1", "u1", "not a time")))

    def test_a_loop_in_the_parent_chain_ends_at_the_hop_cap(self):
        self.write([_tline("a1", "a2", "assistant", "2026-09-08T10:00:01.000Z", "msg_1"),
                    _tline("a2", "a1", "assistant", "2026-09-08T10:00:02.000Z", "msg_1")])
        self.assertIsNone(hook.model_call_duration_ms(self.path, self.ev("a3", "a1", "2026-09-08T10:00:03.000Z")))

    def test_malformed_events_never_raise(self):
        self.write([_tline("u1", None, "user", "2026-09-08T10:00:00.000Z")])
        for bad in (None, {}, {"parentUuid": 5}, {"parentUuid": "u1"}, {"parentUuid": "u1", "message": "str"},
                    {"parentUuid": "u1", "message": {"id": "m"}, "timestamp": 12345}, "text", 7):
            try:
                self.assertIsNone(hook.model_call_duration_ms(self.path, bad))
            except AssertionError:
                raise
            except Exception as exc:  # noqa: BLE001
                self.fail("raised %r for %r" % (exc, bad))

    def test_reading_the_tail_is_fast_on_a_large_transcript(self):
        import time
        self.write([_tline("f%d" % i, None, "user", "2026-09-08T10:00:00.000Z", extra={"pad": "x" * 2000}) for i in range(5000)]
                   + [_tline("u1", None, "user", "2026-09-08T10:00:00.000Z"),
                      _tline("a1", "u1", "assistant", "2026-09-08T10:00:02.000Z", "msg_1")])
        t0 = time.monotonic()
        self.assertEqual(hook.model_call_duration_ms(self.path, self.ev("a1", "u1", "2026-09-08T10:00:02.000Z")), 2000)
        self.assertLess(time.monotonic() - t0, 0.5)


def _facts(own=None, recent=(), cards=(), last_outgoing=None):
    """The facts dict render_handoff takes (what facts_from_route returns)."""
    return {"own": own, "recent": list(recent), "cards": list(cards), "last_outgoing": last_outgoing}


def _own(status="active", summary="doing the thing", task_ref=None):
    return {"task_ref": task_ref, "status": status, "summary": summary}


_NOW = datetime.datetime(2026, 11, 29, 10, 0, 0, tzinfo=datetime.timezone.utc)


class TestRenderHandoff(unittest.TestCase):
    """render_handoff over a facts dict (ported from the build_handoff cells that seeded a SQLite file: the facts now come
    from the watchdog-facts route, so the SELECTs, their LIMITs and their per-agent filters are the server's)."""

    def render(self, facts, pct=0.62, tokens=248000, threshold=400000):
        return hook.render_handoff(facts, pct, tokens, threshold, now=_NOW)

    def test_includes_blackboard_kanban_and_pct(self):
        text = self.render(_facts(
            own=_own(task_ref="card-1"),
            recent=[{"agent_id": "agent-b", "status": "blocked", "summary": "peer stuck"}],
            cards=[{"number": 3, "title": "Open task", "status": "in_progress"}],
            last_outgoing="next step text"))
        self.assertEqual(text.split("\n"), [
            "[CONTEXT-WATCHDOG HANDOFF -- 2026-11-29T10:00:00+00:00]",
            "Aktualis feladat (active): doing the thing [kanban card-1]",
            hook.HANDOFF_CLOSE_ROW_NOTE,
            "Blackboard (utolso 3):",
            "  - agent-b [blocked]: peer stuck",
            "Nyitott kartyak:",
            "  - #3 [in_progress]: Open task",
            "Kovetkezo lepes (utolso kimeno uzenetbol): next step text",
            "Context hasznalat: 248,000 / 400,000 tokens (62%)",
            "[/CONTEXT-WATCHDOG HANDOFF]",
        ])

    def test_truncates_to_max_chars(self):
        text = self.render(_facts(recent=[{"agent_id": "agent-b", "status": "active", "summary": "x" * 5000}]), 0.9, 360000)
        self.assertLessEqual(len(text), hook.MAX_HANDOFF_CHARS + len("\n... [truncated]\n[/CONTEXT-WATCHDOG HANDOFF]"))
        self.assertTrue(text.endswith("[/CONTEXT-WATCHDOG HANDOFF]"))
        self.assertIn("... [truncated]", text)

    def test_a_long_own_summary_and_a_long_last_message_are_clipped(self):
        text = self.render(_facts(own=_own(summary="y" * 5000), last_outgoing="z" * 5000))
        self.assertIn("y" * hook.HANDOFF_SUMMARY_MAX_CHARS, text)
        self.assertNotIn("y" * (hook.HANDOFF_SUMMARY_MAX_CHARS + 1), text)
        self.assertIn("z" * 300, text)
        self.assertNotIn("z" * 301, text)

    def test_empty_facts_still_return_header_and_pct(self):
        text = self.render(_facts(), 0.6, 240000)
        self.assertEqual(text.split("\n"), [
            "[CONTEXT-WATCHDOG HANDOFF -- 2026-11-29T10:00:00+00:00]",
            "Context hasznalat: 240,000 / 400,000 tokens (60%)",
            "[/CONTEXT-WATCHDOG HANDOFF]",
        ])

    def test_an_open_own_row_comes_with_the_instruction_to_close_it(self):
        for status in ("active", "stale"):
            with self.subTest(status=status):
                text = self.render(_facts(own=_own(status)))
                self.assertIn("Aktualis feladat (%s): doing the thing" % status, text)
                self.assertIn(hook.HANDOFF_CLOSE_ROW_NOTE, text)
                self.assertIn("done", hook.HANDOFF_CLOSE_ROW_NOTE)
                self.assertIn("blocked", hook.HANDOFF_CLOSE_ROW_NOTE)
                # the note belongs right under the row it is about
                lines = text.split("\n")
                row_at = next(i for i, l in enumerate(lines) if l.startswith("Aktualis feladat"))
                self.assertEqual(lines[row_at + 1], hook.HANDOFF_CLOSE_ROW_NOTE)

    def test_a_closed_or_missing_own_row_gets_no_instruction(self):
        for status in ("done", "blocked", "assigned"):
            with self.subTest(status=status):
                text = self.render(_facts(own=_own(status)))
                self.assertIn("Aktualis feladat (%s)" % status, text)
                self.assertNotIn(hook.HANDOFF_CLOSE_ROW_NOTE, text)
        self.assertNotIn(hook.HANDOFF_CLOSE_ROW_NOTE, self.render(_facts(), 0.6, 240000))

    def test_another_agents_open_row_is_not_my_instruction(self):
        # a peer's row is only ever in `recent`: it is listed, but it is never "my" current task and brings no note
        text = self.render(_facts(recent=[{"agent_id": "agent-other", "status": "active", "summary": "peer work"}]), 0.6, 240000)
        self.assertNotIn(hook.HANDOFF_CLOSE_ROW_NOTE, text)
        self.assertNotIn("Aktualis feladat", text)
        self.assertIn("agent-other [active]: peer work", text)

    def test_the_instruction_survives_the_size_cap_with_a_long_summary(self):
        text = self.render(_facts(own=_own("active", summary="x" * 5000)), 0.9, 360000)
        self.assertIn(hook.HANDOFF_CLOSE_ROW_NOTE, text)
        self.assertTrue(text.endswith("[/CONTEXT-WATCHDOG HANDOFF]"))

    def test_the_note_does_not_change_between_calls_so_the_dedup_hash_is_stable(self):
        facts = _facts(own=_own("active"))
        a = self.render(facts, 0.62, 248000)
        b = self.render(facts, 0.64, 256000)
        self.assertNotEqual(a, b)
        self.assertEqual(hook._hash_handoff_text(a), hook._hash_handoff_text(b))
        self.assertTrue(len(hook.HANDOFF_CLOSE_ROW_NOTE) < 300)


class TestHashHandoffText(unittest.TestCase):
    """_hash_handoff_text() must ignore the two lines that change on every
    single call regardless of real content (the header's ISO timestamp, and
    the 'Context hasznalat' tokens/pct line) -- otherwise rule 4 could never
    match on identical content two calls apart."""

    def test_hash_does_not_depend_on_the_timestamp_or_token_count_line(self):
        a = (
            "[CONTEXT-WATCHDOG HANDOFF -- 2026-09-29T10:00:00+00:00]\n"
            "Aktualis feladat (active): doing the thing\n"
            "Context hasznalat: 240,000 / 400,000 tokens (60%)\n"
            "[/CONTEXT-WATCHDOG HANDOFF]"
        )
        b = (
            "[CONTEXT-WATCHDOG HANDOFF -- 2026-09-29T10:05:00+00:00]\n"
            "Aktualis feladat (active): doing the thing\n"
            "Context hasznalat: 244,000 / 400,000 tokens (61%)\n"
            "[/CONTEXT-WATCHDOG HANDOFF]"
        )
        self.assertEqual(hook._hash_handoff_text(a), hook._hash_handoff_text(b))

    def test_hash_differs_when_the_real_content_changes(self):
        a = (
            "[CONTEXT-WATCHDOG HANDOFF -- 2026-09-29T10:00:00+00:00]\n"
            "Aktualis feladat (active): doing the thing\n"
            "Context hasznalat: 240,000 / 400,000 tokens (60%)\n"
            "[/CONTEXT-WATCHDOG HANDOFF]"
        )
        b = (
            "[CONTEXT-WATCHDOG HANDOFF -- 2026-09-29T10:00:00+00:00]\n"
            "Aktualis feladat (active): doing a DIFFERENT thing\n"
            "Context hasznalat: 240,000 / 400,000 tokens (60%)\n"
            "[/CONTEXT-WATCHDOG HANDOFF]"
        )
        self.assertNotEqual(hook._hash_handoff_text(a), hook._hash_handoff_text(b))


class TestPctBand(unittest.TestCase):
    def test_60_69_is_band_60(self):
        self.assertEqual(hook._pct_band(60), 60)
        self.assertEqual(hook._pct_band(69), 60)

    def test_70s_80s_90s_are_their_own_decade_band(self):
        self.assertEqual(hook._pct_band(70), 70)
        self.assertEqual(hook._pct_band(80), 80)
        self.assertEqual(hook._pct_band(90), 90)
        self.assertEqual(hook._pct_band(94), 90)

    def test_95_and_above_is_its_own_band_distinct_from_90s(self):
        self.assertEqual(hook._pct_band(95), 95)
        self.assertEqual(hook._pct_band(99), 95)
        self.assertNotEqual(hook._pct_band(95), hook._pct_band(90))


class TestDecideEmit(unittest.TestCase):
    """The HANDOFF dedup gate over the prior row tuple (ts, reason, content_hash) or None (the route's prior_handoff
    answer). Ported from the should_emit_handoff cells: the SELECT of the prior row, its per-agent and per-session scope
    and the fail-open on a query error are gone from the hook (the scope is the server's, see
    src/__tests__/hooks-watchdog-facts-route.test.ts 'prior_handoff'; a FAILED read is now fail-CLOSED, see
    context-watchdog-pg.test.py test_every_prior_handoff_failure_injects_nothing_it_never_fails_open)."""

    def setUp(self):
        self.calls = []  # tracks how many times build_text was actually invoked

    def _build_text(self, text="HANDOFF BODY"):
        def _fn():
            self.calls.append(1)
            return text
        return _fn

    @staticmethod
    def _prev(pct=0.62, ts=1_000_000, content_hash="aaaaaaaa"):
        return (ts, f"ctx={round(pct*100)}%", content_hash)

    def test_first_crossing_with_no_prior_row_emits(self):
        self.assertEqual(hook.decide_emit(None, 0.62, 1_000_100, self._build_text()), (True, None, None))
        # Rule 1 decides without needing the text -- build_text must not run (it is a route call).
        self.assertEqual(self.calls, [])

    def test_same_band_same_hash_skips(self):
        prev = self._prev(0.62, 1_000_000, hook._hash_handoff_text("HANDOFF BODY"))
        self.assertEqual(hook.decide_emit(prev, 0.63, 1_000_050, self._build_text("HANDOFF BODY")), (False, None, None))

    def test_band_change_emits_even_with_identical_content(self):
        prev = self._prev(0.68, 1_000_000, hook._hash_handoff_text("HANDOFF BODY"))
        self.assertEqual(hook.decide_emit(prev, 0.71, 1_000_010, self._build_text("HANDOFF BODY")), (True, None, None))
        # Rule 2 decides without needing the text.
        self.assertEqual(self.calls, [])

    def test_band_drop_back_down_also_emits(self):
        # After a compact/restart pct can fall back into an EARLIER band --
        # rule 2 is a plain band inequality, not just an upward step.
        self.assertTrue(hook.decide_emit(self._prev(0.85, content_hash="whatever1"), 0.61, 1_000_010, self._build_text())[0])
        self.assertEqual(self.calls, [])

    def test_the_95_band_is_distinct_from_the_rest_of_the_90s(self):
        self.assertTrue(hook.decide_emit(self._prev(0.93), 0.96, 1_000_010, self._build_text())[0])

    def test_five_point_same_band_drop_emits(self):
        self.assertTrue(hook.decide_emit(self._prev(0.68, content_hash="whatever2"), 0.63, 1_000_010, self._build_text())[0])
        self.assertEqual(self.calls, [])

    def test_four_point_same_band_drop_does_not_alone_trigger_rule_3(self):
        # <5-point drop, same band, identical content -> falls through to
        # rule 4 and skips (not enough time elapsed either).
        prev = self._prev(0.68, 1_000_000, hook._hash_handoff_text("HANDOFF BODY"))
        self.assertFalse(hook.decide_emit(prev, 0.65, 1_000_010, self._build_text("HANDOFF BODY"))[0])
        self.assertEqual(self.calls, [1])  # it did reach rule 4

    def test_content_changed_but_under_300s_skips(self):
        prev = self._prev(0.62, 1_000_000, "old-hash1")
        self.assertEqual(hook.decide_emit(prev, 0.63, 1_000_000 + 299, self._build_text("NEW BODY")), (False, None, None))

    def test_content_changed_and_at_least_300s_emits_with_the_built_text_reused(self):
        prev = self._prev(0.62, 1_000_000, "old-hash1")
        should_emit, text, content_hash = hook.decide_emit(prev, 0.63, 1_000_000 + 300, self._build_text("NEW BODY"))
        self.assertTrue(should_emit)
        self.assertEqual(text, "NEW BODY")
        self.assertEqual(content_hash, hook._hash_handoff_text("NEW BODY"))
        # build_text must run exactly once (rule 4 evaluation), not twice.
        self.assertEqual(self.calls, [1])

    def test_at_or_above_90pct_uses_the_60s_gap_not_300s(self):
        # 65s later: would skip under the normal 300s rule, must emit under 90%+'s 60s rule.
        self.assertTrue(hook.decide_emit(self._prev(0.91, content_hash="old-hash2"), 0.92, 1_000_065, self._build_text("NEW BODY 2"))[0])

    def test_at_or_above_90pct_under_60s_still_skips(self):
        self.assertFalse(hook.decide_emit(self._prev(0.91, content_hash="old-hash3"), 0.92, 1_000_059, self._build_text("NEW BODY 3"))[0])

    def test_identical_hash_skips_even_with_a_long_time_gap(self):
        # Rule 4 is content-changed AND enough time elapsed -- both must
        # hold. A long gap alone must not override an identical hash (this
        # kills a mutant that drops the hash-equality check and gates on
        # elapsed time alone).
        prev = self._prev(0.62, 1_000_000, hook._hash_handoff_text("HANDOFF BODY"))
        self.assertEqual(hook.decide_emit(prev, 0.63, 1_000_000 + 301, self._build_text("HANDOFF BODY")), (False, None, None))

    def test_unparseable_prior_reason_emits(self):
        # A prior 'handoff' row whose reason doesn't match "ctx=NN%" (should
        # never happen in practice, but the parse is best-effort) must not
        # crash the gate or silently suppress -- same as no prior row at all.
        for reason in ("not-a-pct-format", "", None):
            with self.subTest(reason=reason):
                self.assertEqual(hook.decide_emit((1_000_000, reason, "x"), 0.63, 1_000_010, self._build_text()), (True, None, None))
        self.assertEqual(self.calls, [])


# ---------------------------------------------------------------------------------------------------------------------
# main() when the install is NOT on PostgreSQL: a silent no-op. A real hook subprocess, run from the isolated install
# root (empty store, no marker), with no FLEET_PG_URL anywhere.

NOT_PG_TOKENS_PAST_THE_LINE = 260000   # 65% of the 400000 default threshold: the "past the line" fixture
NOT_PG_TOKENS_FAR_PAST = 600000        # more than the whole threshold
CWD_A = os.path.join(_INSTALL_DIR, "agents", "agent-a")
CWD_B = os.path.join(_INSTALL_DIR, "agents", "agent-b")
STORE_DIR = os.path.join(_INSTALL_DIR, "store")

# sqlite3.connect raises and leaves a marker: the hook must never reach it (a connect to :memory: changes no byte, so the
# byte checks alone would not see it).
POISON = """
import os, sqlite3
def _boom(*a, **k):
    with open(os.environ["POISON_MARK"], "w") as f:
        f.write("sqlite3.connect")
    raise RuntimeError("sqlite3.connect reached")
sqlite3.connect = _boom
"""


def _sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def tree_digest(root):
    """Everything under `root`: every directory (empty ones too) and the sha256 of every file's bytes, as one dict, so a
    created, removed, rewritten or appended file, journal or directory shows as a difference (and says which)."""
    out = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        out[os.path.relpath(dirpath, root) + "/"] = "dir"
        for name in sorted(filenames):
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root)
            try:
                out[rel] = _sha(path)
            except OSError as e:
                out[rel] = "unreadable:" + type(e).__name__
    return out


class ConnectionCounter:
    """A listening socket standing in for the dashboard: every connection attempt of the hook lands in its accept queue
    (the kernel completes the handshake), `pending()` drains and counts them. It never answers."""

    def __init__(self):
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(32)
        self.sock.setblocking(False)
        self.url = "http://127.0.0.1:%d" % self.sock.getsockname()[1]
        self.seen = 0

    def pending(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except (BlockingIOError, InterruptedError):
                return self.seen
            self.seen += 1
            conn.close()

    def close(self):
        self.sock.close()


class TestTreeDigest(unittest.TestCase):
    """The checksum the no-op cells rest on has to see every kind of change, or "unchanged" proves nothing."""

    def test_sees_a_new_file_a_rewrite_an_append_a_new_empty_directory_and_a_removal(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "a"), "wb") as f:
                f.write(b"one")
            base = tree_digest(d)
            self.assertEqual(tree_digest(d), base)
            with open(os.path.join(d, "b"), "wb") as f:
                f.write(b"")
            self.assertNotEqual(tree_digest(d), base)
            os.unlink(os.path.join(d, "b"))
            self.assertEqual(tree_digest(d), base)
            with open(os.path.join(d, "a"), "ab") as f:
                f.write(b"x")
            self.assertNotEqual(tree_digest(d), base)
            with open(os.path.join(d, "a"), "wb") as f:
                f.write(b"two")  # same length, other bytes
            self.assertNotEqual(tree_digest(d), base)
            with open(os.path.join(d, "a"), "wb") as f:
                f.write(b"one")
            self.assertEqual(tree_digest(d), base)
            os.mkdir(os.path.join(d, "sub"))
            self.assertNotEqual(tree_digest(d), base)
            os.rmdir(os.path.join(d, "sub"))
            os.unlink(os.path.join(d, "a"))
            self.assertNotEqual(tree_digest(d), base)


class TestNotPostgresIsASilentNoop(unittest.TestCase):
    """The hook on an install that is not on PostgreSQL: exit 0, nothing on stdout (no additionalContext), nothing on
    stderr, no network call, nothing written anywhere. The mutants that turn these red: any SQLite write, any SQLite read
    that drives an injection, any stdout injection, any stderr line, any route call on the not-PG branch."""
    def test_a_store_exported_by_the_caller_with_the_marker_does_not_reach_the_hook(self):
        # The caller's shell may export FLEET_STORE_DIR to a store that carries the PostgreSQL marker. The hook on this
        # class's install must never see it: the cell's environment names its own empty store instead.
        marked = os.path.join(self.tmp.name, "marked")
        os.mkdir(marked)
        with open(os.path.join(marked, ".pg-installed"), "w") as f:
            f.write("pg-installed test\n")
        old = os.environ.get("FLEET_STORE_DIR")
        os.environ["FLEET_STORE_DIR"] = marked
        try:
            env = self.env()
        finally:
            if old is None:
                os.environ.pop("FLEET_STORE_DIR", None)
            else:
                os.environ["FLEET_STORE_DIR"] = old
        self.assertEqual(env["FLEET_STORE_DIR"], self.store)
        self.assertNotEqual(env["FLEET_STORE_DIR"], marked)


    @classmethod
    def setUpClass(cls):
        # The isolated store as it is before any cell ran. A before/after comparison per cell cannot see a hook that writes
        # the SAME file on every run (the first run creates it, the later cells then start from it), so every cell also
        # compares the store, minus its own decoy, with THIS.
        cls.pristine_store = tree_digest(STORE_DIR)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.empty = os.path.join(self.tmp.name, "empty")
        self.work = os.path.join(self.tmp.name, "work")
        self.poison_dir = os.path.join(self.tmp.name, "poison")
        self.store = os.path.join(self.tmp.name, "store")
        for d in (self.empty, self.work, self.poison_dir, self.store):
            os.mkdir(d)
        with open(os.path.join(self.poison_dir, "sitecustomize.py"), "w") as f:
            f.write(POISON)
        self.poison_mark = os.path.join(self.tmp.name, "poison.mark")
        self.token_file = os.path.join(self.work, "token")
        with open(self.token_file, "w") as f:
            f.write("test-token-agent-a")
        self.transcript = os.path.join(self.work, "transcript.jsonl")
        self.counter = ConnectionCounter()
        self.addCleanup(self.counter.close)

        # The decoy at the LEDGER_DB_PATH location, INSIDE the isolated store (so the store checksum covers it). Its
        # content would drive an injection if the hook still read it: a 1000-token threshold, an open blackboard row,
        # an open card and a last message for the agent.
        os.makedirs(STORE_DIR, exist_ok=True)
        self.db_path = os.path.join(STORE_DIR, "ledger-decoy.db")
        self.addCleanup(self._remove_decoy)
        conn = _make_db(self.db_path)
        for agent in ("agent-a", "agent-b"):
            conn.execute("INSERT INTO agent_settings (agent_id, setting_key, setting_value, tenant_id, updated_at) "
                         "VALUES (?, 'context_restart_gate', ?, 'default', 0)", (agent, json.dumps({"thresholdTokens": 1000})))
            conn.execute("INSERT INTO fleet_blackboard (id, agent_id, task_ref, status, summary, updated_at) "
                         "VALUES (?, ?, 'card-decoy', 'active', 'decoy work item', 100)", ("b-" + agent, agent))
        conn.execute("INSERT INTO kanban_cards (id, title, status, assignee, updated_at, archived_at) "
                     "VALUES ('k1', 'Decoy card', 'in_progress', 'agent-a', 100, NULL)")
        conn.execute("INSERT INTO agent_messages (from_agent, to_agent, content, created_at) "
                     "VALUES ('agent-a', 'agent-b', 'decoy next step', 100)")
        conn.commit()
        conn.close()
        self.db_sha = _sha(self.db_path)
        self.db_mtime = os.stat(self.db_path).st_mtime_ns

    def _remove_decoy(self):
        for name in os.listdir(STORE_DIR):
            if name.startswith("ledger-decoy"):
                os.unlink(os.path.join(STORE_DIR, name))

    def env(self, db_path=None, pg=False):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("FLEET_PG") and k not in ("DASHBOARD_BASE_URL", "LEDGER_DB_PATH", "PYTHONPATH")}
        env.update(SECRET_MOUNT_DIR=self.empty, CLAUDECLAW_ENV_DIR=self.empty, FLEET_AGENT_TOKEN_FILE=self.token_file,
                   FLEET_STORE_DIR=self.store,
                   LEDGER_DB_PATH=db_path or self.db_path, DASHBOARD_BASE_URL=self.counter.url,
                   PYTHONPATH=self.poison_dir, POISON_MARK=self.poison_mark,
                   # ledger_lib.main_agent_id() prints a one-line stderr notice when it finds neither the variable nor
                   # an install .env: that is its contract and not the hook's output, so the fixture names the agent
                   MAIN_AGENT_ID="coord")
        if pg:
            env["FLEET_PG_URL"] = "postgres://placeholder.invalid/db"
        return env

    def watched(self):
        """The three trees the hook could write into: the isolated store, the env dirs, the transcript's own directory."""
        return {"store": tree_digest(STORE_DIR), "env_dir": tree_digest(self.empty), "work": tree_digest(self.work)}

    def payload(self, **overrides):
        base = {"session_id": "sess-1", "tool_name": "Bash", "cwd": CWD_A, "transcript_path": self.transcript}
        base.update(overrides)
        return base

    def write_transcript(self, tokens=NOT_PG_TOKENS_PAST_THE_LINE, events=None):
        _write_jsonl(self.transcript, events or [_user_event(), _usage_event(input_tokens=tokens)])

    def run_hook(self, stdin_text, env=None):
        """The real hook script as a subprocess; returns (process, watched-before, watched-after)."""
        before = self.watched()
        p = subprocess.run([sys.executable, _HOOK_PATH], input=stdin_text, capture_output=True, text=True,
                           timeout=30, env=env or self.env())
        return p, before, self.watched()

    def assert_silent_noop(self, p, before, after):
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(p.stdout, "", "the hook injected something: " + p.stdout)
        self.assertEqual(p.stderr, "")
        self.assertEqual(self.counter.pending(), 0, "the hook made a network call")
        self.assertFalse(os.path.exists(self.poison_mark), "sqlite3.connect was reached")
        self.assertEqual(after, before, "the hook wrote something under the store, the env dir or the transcript dir")
        self.assertEqual({k: v for k, v in after["store"].items() if k != "ledger-decoy.db"}, self.pristine_store,
                         "the isolated store is not as it was before the first cell (a file the hook writes on every run)")
        self.assertEqual(_sha(self.db_path), self.db_sha)
        self.assertEqual(os.stat(self.db_path).st_mtime_ns, self.db_mtime)

    def test_the_harness_is_not_a_postgres_install(self):
        # without this the cells below could be silent for another reason (a PG marker or URL leaking in)
        p = subprocess.run(
            [sys.executable, "-c", "import sys; sys.path.insert(0, sys.argv[1]); import hook_pg_mode; print(hook_pg_mode.pg_mode())", _HOOKS_DIR],
            capture_output=True, text=True, timeout=30, env=self.env())
        self.assertEqual((p.returncode, p.stdout.strip()), (0, "False"), p.stderr)
        self.assertFalse(os.path.exists(os.path.join(STORE_DIR, ".pg-installed")))

    def test_the_counter_is_not_vacuous_the_same_run_in_pg_mode_does_connect(self):
        # control: with a PostgreSQL URL the hook goes to the route, so the zero of every other cell means something. The
        # counter never answers: the hook gives up at its short deadline, exit 0, nothing injected.
        self.write_transcript()
        p, _, _ = self.run_hook(json.dumps(self.payload()), env=self.env(pg=True))
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(p.stdout.strip(), "")
        self.assertGreaterEqual(self.counter.pending(), 1)

    def test_past_the_threshold_exits_zero_with_no_output_no_network_and_nothing_written(self):
        self.write_transcript()
        p, before, after = self.run_hook(json.dumps(self.payload()))
        self.assert_silent_noop(p, before, after)

    def test_the_decoy_ledger_is_not_read_the_output_is_the_same_without_one(self):
        # With the decoy (1000-token threshold, an open row, a card, a message) a SQLite read would inject a HANDOFF; the
        # output is the same as with a LEDGER_DB_PATH that points at nothing at all, and that path stays nothing.
        self.write_transcript()
        with_decoy, before, after = self.run_hook(json.dumps(self.payload()))
        self.assert_silent_noop(with_decoy, before, after)
        nothing = os.path.join(self.empty, "no", "such", "dir", "ledger.db")
        without, before, after = self.run_hook(json.dumps(self.payload()), env=self.env(db_path=nothing))
        self.assertEqual((with_decoy.returncode, with_decoy.stdout, with_decoy.stderr), (without.returncode, without.stdout, without.stderr))
        self.assertEqual(before, after)
        self.assertFalse(os.path.exists(os.path.join(self.empty, "no")))
        self.assertEqual(self.counter.pending(), 0)

    def test_every_usage_level_and_every_session_shape_is_equally_silent(self):
        cases = {
            "below the line": dict(tokens=1000, payload={}),
            "far past the line": dict(tokens=NOT_PG_TOKENS_FAR_PAST, payload={}),
            "spawned sub-agent of the session": dict(tokens=NOT_PG_TOKENS_PAST_THE_LINE, payload={"agent_id": "cc-subagent-uuid-1", "agent_type": "general-purpose"}),
            "a named fleet agent's own dir": dict(tokens=NOT_PG_TOKENS_PAST_THE_LINE, payload={"cwd": CWD_B}),
            "the main install root": dict(tokens=NOT_PG_TOKENS_PAST_THE_LINE, payload={"cwd": _INSTALL_DIR}),
            "no tool name": dict(tokens=NOT_PG_TOKENS_PAST_THE_LINE, payload={"tool_name": None}),
            "two turns, a tool_result between": dict(tokens=None, payload={}, events=[
                _user_event(uuid="turn-a", ts="2026-09-08T10:00:00.000Z"), _usage_event(ts="2026-09-08T10:00:05.000Z"),
                _user_event(uuid="turn-b", ts="2026-09-08T10:05:00.000Z"), _tool_result_event(ts="2026-09-08T10:05:03.000Z"),
                _usage_event(ts="2026-09-08T10:05:05.000Z", input_tokens=NOT_PG_TOKENS_PAST_THE_LINE)]),
        }
        for name, c in cases.items():
            with self.subTest(name):
                self.write_transcript(c["tokens"] or 0, events=c.get("events"))
                p, before, after = self.run_hook(json.dumps(self.payload(**c["payload"])))
                self.assert_silent_noop(p, before, after)

    def test_every_gate_and_every_bad_input_still_exits_zero_silently(self):
        self.write_transcript()
        nothing_usable = os.path.join(self.work, "no-usage.jsonl")
        _write_jsonl(nothing_usable, [{"type": "user", "message": {"content": "hi"}}])
        cases = {
            "malformed stdin": "not-json",
            "empty stdin": "",
            "unknown cwd": json.dumps(self.payload(cwd="/tmp/some/other/worker/home")),
            "ephemeral worker home": json.dumps(self.payload(cwd=os.path.expanduser("~/.agent-a-worker"))),
            "empty cwd": json.dumps(self.payload(cwd="")),
            "no transcript path": json.dumps(self.payload(transcript_path="")),
            "transcript that does not exist": json.dumps(self.payload(transcript_path=os.path.join(self.work, "missing.jsonl"))),
            "transcript without a usage line": json.dumps(self.payload(transcript_path=nothing_usable)),
            "no session id": json.dumps(self.payload(session_id="")),
            "empty object": "{}",
        }
        for name, stdin_text in cases.items():
            with self.subTest(name):
                p, before, after = self.run_hook(stdin_text)
                self.assert_silent_noop(p, before, after)

    def test_an_unwritable_ledger_location_is_not_created_or_complained_about(self):
        self.write_transcript()
        missing_dir = os.path.join(self.tmp.name, "no", "such", "dir")
        p, before, after = self.run_hook(json.dumps(self.payload()), env=self.env(db_path=os.path.join(missing_dir, "x.db")))
        self.assert_silent_noop(p, before, after)
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "no")))

    def test_the_hook_source_opens_no_database_and_resolves_no_tenant(self):
        # a static guard next to the runtime ones above: the imports and the removed helpers stay gone
        with open(_HOOK_PATH, encoding="utf-8") as f:
            source = f.read()
        for needle in ("import sqlite3", "tenant_context_lib", "sqlite3.connect", "def resolve_tenant", "def write_token_row",
                       "def should_emit_handoff", "def facts_from_sqlite", "def record_handoff_audit"):
            self.assertNotIn(needle, source, needle)


if __name__ == "__main__":
    unittest.main()
