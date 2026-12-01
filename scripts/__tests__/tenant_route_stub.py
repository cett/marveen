"""A small in-memory MODEL of the dashboard's tenant-hook routes, for the tenant hook tests (test-only).

The tenant hooks (scripts/hooks/tenant-context.py, tenant-skill-gate.py) have ONE data path: PostgreSQL through the dashboard
routes. This module plays the dashboard so the real hook scripts can run as subprocesses against known data:

  TenantModel    the fixture rows the policy cells need (skills, grants, bindings, messages, schedules, tenants, availability)
                 and the mutable agent_tenant_context rows. A cell changes the model (disable a tenant, drop the context, age
                 it) the way it used to change rows of a SQLite file.
  StubDashboard  an HTTP server answering POST /api/v1/hooks/tenant-facts, PUT /api/v1/hooks/tenant-context and POST
                 /api/v1/hooks/skill-gate from the model, with the SAME semantics and input validation as the real route
                 (src/web/routes/hooks-tenant.ts, src/db/hook-tenant-reads.ts): facts, never a verdict; a message counts only
                 for its addressee; 'serves' = tenant not disabled and (main agent or an enabled availability row); the skill
                 owner/grants masked to the caller's own tenant or '*'; a context is only recorded for the default tenant or a
                 tenant the caller serves. The agent is the one the bearer token names, never a body field.
  ModelFacts     the four lookups of a facts object (binding, serves, message, schedule) straight over the model, for the
                 cells that call tenant_context_lib.resolve_prompt / resolve_source in-process (the pure policy).
  RouteHarness   a unittest base class: temp dir, token file, empty secret/env dirs, the model and a running stub, and
                 run_hook() that executes a REAL hook script in a subprocess in PostgreSQL mode (or, with pg=False, with no
                 PostgreSQL configuration at all). run_hook(watch=<dir>) additionally records every sqlite3.connect and every
                 open() of a path under <dir> made by the hook process (an audit hook inside the very process that runs the
                 hook; the verdict and exit code are the hook's own).

The hooks directory must be importable as `tenant_context_lib` (the test module puts it on sys.path first). Neutral fixtures only
(agent-a, agent-b, tenant-x, tenant-y, coord): no real names, ids, tokens or addresses.
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import tenant_context_lib as tcl

TOKEN = "test-token-agent-a"
ROUTE_PREFIX = "/api/v1/hooks/"
FACTS = ROUTE_PREFIX + "tenant-facts"
CONTEXT = ROUTE_PREFIX + "tenant-context"
GATE = ROUTE_PREFIX + "skill-gate"
GATE_AUDIT = ROUTE_PREFIX + "gate-audit"

# Limits of the real route (src/web/routes/hooks-tenant.ts)
MAX_SOURCES = 20
MAX_TARGETS = 50
MAX_STR = 256
MAX_FOLDED = 1024
MAX_SOURCE_DESC = 500
MAX_SESSION = 200
STATUSES = ("bound", "default", "unknown", "conflict")
OTHER_TENANT = "*"
DEFAULT_TENANT = "default"

# The frontmatter names of the fixture skills come from the SAME file the TypeScript reader is pinned by
# (src/__tests__/skill-frontmatter-name.test.ts): a case is (content, expected name). The real route reads the name from the
# content (src/web/skill-frontmatter-name.ts); this stub does not read anything, it takes the expected name from the fixture, so the
# stub and the reader cannot drift apart (the Python copy of the reader was deleted).
_NAME_CASES_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "src", "__tests__", "fixtures", "skill-frontmatter-names.json")
with open(_NAME_CASES_PATH, encoding="utf-8") as _fh:
    NAME_CASES = {c["label"]: c for c in json.load(_fh)}


class TenantModel:
    """The rows the tenant hooks' lookups read, plus the agent_tenant_context rows they (indirectly) write."""

    def __init__(self):
        self.skills = []          # {"id", "name", "content", "frontmatter_name", "tenant_id"}
        self.grants = []          # (skill_id, tenant_id)
        self.bindings = {}        # (agent_id, channel, external_id) -> tenant_id
        self.messages = {}        # id -> {"from_agent", "to_agent", "tenant_id"}
        self.schedules = {}       # id -> {"agent", "tenant_id"}
        self.tenants = {}         # id -> {"main_agent_id", "disabled_at"}
        self.availability = {}    # (tenant_id, agent_id) -> enabled (0 / 1)
        self.context = {}         # agent_id -> {"status", "tenant_id", "source", "session_id", "updated_at"}

    @classmethod
    def fixture(cls):
        m = cls()
        m.skills = [
            {"id": "global/handoff", "name": "handoff", "content": "x", "frontmatter_name": None, "tenant_id": "fleet"},
            {"id": "tenant-x-demo", "name": "demo", "content": NAME_CASES["demo-skill"]["content"],
             "frontmatter_name": NAME_CASES["demo-skill"]["name"], "tenant_id": "tenant-x"},
            {"id": "tenant-y-tool", "name": "tool", "content": "body", "frontmatter_name": None, "tenant_id": "tenant-y"},
            {"id": "tenant-y-shared", "name": "shared", "content": "body", "frontmatter_name": None, "tenant_id": "tenant-y"},
            {"id": "acme/odd id", "name": "odd", "content": "body", "frontmatter_name": None, "tenant_id": "tenant-y"},
        ]
        m.grants = [("tenant-y-shared", "tenant-x")]
        m.bindings = {
            ("agent-a", "telegram", "111"): "tenant-x",
            ("agent-a", "telegram", "222"): "tenant-y",
            ("agent-a", "telegram", "333"): "default",
            ("agent-a", "inter-agent", "partner-bot"): "tenant-x",
        }
        m.messages = {
            10: {"from_agent": "coord", "to_agent": "agent-a", "tenant_id": "default"},
            11: {"from_agent": "coord", "to_agent": "agent-a", "tenant_id": "tenant-x"},
            12: {"from_agent": "coord", "to_agent": "agent-b", "tenant_id": "tenant-x"},   # for another agent
            13: {"from_agent": "partner-bot", "to_agent": "agent-a", "tenant_id": None},
        }
        m.schedules = {
            "nightly": {"agent": "agent-a", "tenant_id": None},
            "tenant-job": {"agent": "agent-a", "tenant_id": "tenant-y"},
            "default-job": {"agent": "agent-a", "tenant_id": "default"},
        }
        m.tenants = {
            "tenant-x": {"main_agent_id": "main-x", "disabled_at": None},
            "tenant-y": {"main_agent_id": None, "disabled_at": None},
        }
        m.availability = {("tenant-x", "agent-a"): 1, ("tenant-y", "agent-a"): 1}
        return m

    # -- model edits the cells use -------------------------------------------------------------
    def add_skill(self, skill_id, name, tenant_id, content="body", frontmatter_name=None):
        self.skills.append({"id": skill_id, "name": name, "content": content, "frontmatter_name": frontmatter_name, "tenant_id": tenant_id})

    def add_name_case(self, skill_id, name, tenant_id, label):
        """A skill whose content and frontmatter name are the shared fixture case `label` (see NAME_CASES)."""
        case = NAME_CASES[label]
        self.add_skill(skill_id, name, tenant_id, content=case["content"], frontmatter_name=case["name"])

    def set_context(self, agent_id, status, tenant_id, age=0, source="test", session_id="s"):
        """Store a context row as the hook would have recorded it `age` seconds ago."""
        self.context[agent_id] = {"status": status, "tenant_id": tenant_id, "source": source, "session_id": session_id,
                                  "updated_at": int(time.time()) - age}

    # -- the lookups of src/db/hook-tenant-reads.ts + agentServesTenant ------------------------
    def serves(self, agent_id, tenant_id):
        t = self.tenants.get(tenant_id)
        if t is None or t["disabled_at"] is not None:
            return False
        return t["main_agent_id"] == agent_id or self.availability.get((tenant_id, agent_id)) == 1

    def binding(self, agent_id, channel, external_id):
        return self.bindings.get((agent_id, channel, external_id))

    def facts(self, agent_id, sources):
        out, tenants = [], set()

        def note(t):
            if t and t != DEFAULT_TENANT:
                tenants.add(t)

        for src in sources:
            if src["kind"] == "channel":
                b = self.binding(agent_id, src["channel"], src["external_id"])
                note(b)
                out.append({"kind": "channel", "binding": b})
            elif src["kind"] == "message":
                row = self.messages.get(src["msg_id"])
                if row is None or row["to_agent"] != agent_id:
                    out.append({"kind": "message", "message": None})
                    continue
                note(row["tenant_id"])
                inter = self.binding(agent_id, "inter-agent", row["from_agent"] or "")
                note(inter)
                out.append({"kind": "message", "message": dict(row), "inter_agent_binding": inter})
            else:
                row = self.schedules.get(src["name"])
                if row is not None and row["agent"] == agent_id:
                    note(row["tenant_id"])
                    out.append({"kind": "scheduled", "schedule": {"tenant_id": row["tenant_id"]}})
                else:
                    out.append({"kind": "scheduled", "schedule": None})
        return {"sources": out, "serves": {t: self.serves(agent_id, t) for t in tenants}}

    def record(self, agent_id, status, tenant_id, source, session_id):
        """recordHookContext: False = refused (the route answers 403)."""
        if status == "default" and tenant_id != DEFAULT_TENANT:
            return False
        if status == "bound" and (tenant_id == DEFAULT_TENANT or not self.serves(agent_id, tenant_id)):
            return False
        self.context[agent_id] = {"status": status, "tenant_id": tenant_id, "source": source, "session_id": session_id,
                                  "updated_at": int(time.time())}
        return True

    def skill_gate(self, agent_id, targets):
        ctx = self.context.get(agent_id)
        if ctx is None:
            context, serves = None, True
        else:
            context = dict(ctx)
            serves = True if ctx["status"] != "bound" else self.serves(agent_id, ctx["tenant_id"])
        mine = ctx["tenant_id"] if ctx and ctx["tenant_id"] else None
        skills = []
        for s in self.skills:
            if s["tenant_id"] == "fleet":
                continue
            d = tcl.skill_dir_name(s["id"])
            names = [n for n in (s["name"], s.get("frontmatter_name"), d) if n]
            hit = any((t["value"] in names) if t["kind"] == "skill"
                      else (d is not None and (d == t["value"] or d.lower() == t["folded"]))
                      for t in targets)
            if not hit:
                continue
            granted = [g for sid, g in self.grants if sid == s["id"]]
            skills.append({"id": s["id"], "tenant_id": mine if mine is not None and s["tenant_id"] == mine else OTHER_TENANT,
                           "dir": d, "names": list(dict.fromkeys(names)),
                           "granted": [mine] if mine is not None and mine in granted else []})
        return {"context": context, "serves": serves, "skills": skills}


class ModelFacts:
    """The facts-object interface of tenant_context_lib (binding, serves, message, schedule) over the model, in-process."""

    def __init__(self, model):
        self.model = model

    def binding(self, agent_id, channel, external_id):
        return self.model.binding(agent_id, channel, external_id)

    def serves(self, agent_id, tenant_id):
        return self.model.serves(agent_id, tenant_id)

    def message(self, msg_id):
        row = self.model.messages.get(msg_id)
        return None if row is None else (row["to_agent"], row["from_agent"], row["tenant_id"])

    def schedule(self, agent_id, name):
        row = self.model.schedules.get(name)
        return (row["tenant_id"],) if row is not None and row["agent"] == agent_id else None


def _bad(field):
    return 400, {"error": "invalid_value", "field": field}, 0


def _s(v, max_len):
    return isinstance(v, str) and 1 <= len(v) <= max_len and "\u0000" not in v


class StubDashboard:
    """The dashboard's three tenant-hook routes over a TenantModel. Every request is logged.

    `overrides[path] = (status, json-able, delay_seconds)` replaces the answer of one route (a failing / hanging route).
    `refuse_unless_unknown` makes the context route answer 403 to every record whose status is not 'unknown' (a write
    that cannot be stored, while the invalidation still can)."""

    def __init__(self, model, tokens=None):
        self.model = model
        self.tokens = {"Bearer " + t: a for t, a in (tokens or {TOKEN: "agent-a"}).items()}
        self.log = []
        self.overrides = {}
        self.refuse_unless_unknown = False
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _serve(self):
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n) if n else b""
                try:
                    body = json.loads(raw) if raw else None
                except ValueError:
                    body = "<not json>"
                outer.log.append({"method": self.command, "path": self.path, "body": body,
                                  "auth": self.headers.get("Authorization")})
                status, obj, delay = outer.answer(self.command, self.path, body, self.headers.get("Authorization"))
                if delay:
                    time.sleep(delay)
                data = json.dumps(obj).encode()
                try:
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:
                    pass  # the hook gave up and closed the connection

            do_GET = do_POST = do_PUT = _serve

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.httpd.daemon_threads = True
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        self._closed = False
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        if not self._closed:
            self._closed = True
            self.httpd.shutdown()
            self.httpd.server_close()

    def calls(self, path=None):
        return [c for c in self.log if path is None or c["path"] == path]

    def answer(self, method, path, body, auth):
        if path in self.overrides:
            return self.overrides[path]
        agent = self.tokens.get(auth)
        if agent is None:
            return 401, {"error": "unauthorized"}, 0
        if path == GATE_AUDIT:
            return 200, {"ok": True}, 0
        if method == "POST" and path == FACTS:
            sources = self._sources(body)
            return sources if isinstance(sources, tuple) else (200, self.model.facts(agent, sources), 0)
        if method == "PUT" and path == CONTEXT:
            return self._record(agent, body)
        if method == "POST" and path == GATE:
            targets = self._targets(body)
            return targets if isinstance(targets, tuple) else (200, self.model.skill_gate(agent, targets), 0)
        return 404, {"error": "not_found"}, 0

    @staticmethod
    def _sources(body):
        raw = body.get("sources") if isinstance(body, dict) else None
        if not isinstance(raw, list) or len(raw) > MAX_SOURCES:
            return _bad("sources")
        out = []
        for s in raw:
            if not isinstance(s, dict):
                return _bad("sources")
            k = s.get("kind")
            if k == "channel" and _s(s.get("channel"), MAX_STR) and _s(s.get("external_id"), MAX_STR):
                out.append({"kind": "channel", "channel": s["channel"], "external_id": s["external_id"]})
            elif k == "message" and isinstance(s.get("msg_id"), int) and not isinstance(s.get("msg_id"), bool) and s["msg_id"] > 0:
                out.append({"kind": "message", "msg_id": s["msg_id"]})
            elif k == "scheduled" and _s(s.get("name"), MAX_STR):
                out.append({"kind": "scheduled", "name": s["name"]})
            else:
                return _bad("sources")
        return out

    @staticmethod
    def _targets(body):
        raw = body.get("targets") if isinstance(body, dict) else None
        if not isinstance(raw, list) or len(raw) > MAX_TARGETS:
            return _bad("targets")
        out = []
        for t in raw:
            # an empty value or folded is a 400 in the real route (str(): at least one character)
            if not isinstance(t, dict) or t.get("kind") not in ("skill", "dir") or not _s(t.get("value"), MAX_STR) \
                    or not _s(t.get("folded"), MAX_FOLDED):
                return _bad("targets")
            out.append({"kind": t["kind"], "value": t["value"], "folded": t["folded"]})
        return out

    def _record(self, agent, body):
        if not isinstance(body, dict):
            return _bad("body")
        status, tenant, source, session = body.get("status"), body.get("tenant_id"), body.get("source"), body.get("session_id")
        if not isinstance(status, str) or status not in STATUSES:
            return _bad("status")
        if not isinstance(tenant, str) or len(tenant) > MAX_STR or "\u0000" in tenant:
            return _bad("tenant_id")
        if (status in ("bound", "default")) != (tenant != ""):
            return _bad("tenant_id")
        if not isinstance(source, str) or len(source) > MAX_SOURCE_DESC or "\u0000" in source:
            return _bad("source")
        if session is not None and (not isinstance(session, str) or len(session) > MAX_SESSION or "\u0000" in session):
            return _bad("session_id")
        if self.refuse_unless_unknown and status != "unknown":
            return 403, {"error": "forbidden"}, 0
        if not self.model.record(agent, status, tenant, source, session if isinstance(session, str) else ""):
            return 403, {"error": "forbidden"}, 0
        return 200, {"ok": True}, 0


def closed_port_url():
    """A URL nothing listens on (connection refused)."""
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return "http://127.0.0.1:%d" % port


# Runs a hook script as __main__ inside a process whose audit hook notes every sqlite3.connect and every open() of a path
# under HOOK_AUDIT_WATCH. The events are written to HOOK_AUDIT_OUT (a path OUTSIDE the watched directory) when the hook
# exits; the hook's own SystemExit (its verdict) passes through unchanged.
_AUDIT_WRAPPER = r'''
import json, os, runpy, sys
events = []
watch = os.environ["HOOK_AUDIT_WATCH"]
def on(event, args):
    if event.startswith("sqlite3.connect"):
        events.append(event)
    elif event == "open" and args and not isinstance(args[0], int):
        try:
            p = os.fsdecode(args[0])
        except Exception:
            return
        if p.startswith(watch):
            events.append("open " + p)
sys.addaudithook(on)
hook = sys.argv[1]
sys.argv = [hook]
try:
    runpy.run_path(hook, run_name="__main__")
finally:
    with open(os.environ["HOOK_AUDIT_OUT"], "w") as f:
        json.dump(events, f)
'''


class RouteHarness(unittest.TestCase):
    """Temp dir, token file, the model and a running stub. Subclasses set `hooks_dir` (the directory the hooks run from)."""

    hooks_dir = None
    cwd = None

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.token_file = os.path.join(self.tmp.name, "token")
        with open(self.token_file, "w") as f:
            f.write(TOKEN)
        self.empty = os.path.join(self.tmp.name, "empty")
        os.mkdir(self.empty)
        self.model = TenantModel.fixture()
        self.stub = StubDashboard(self.model)

    def tearDown(self):
        self.stub.close()
        self.tmp.cleanup()

    def env(self, pg=True, url=None, db=None):
        """The hook's environment. pg=True: PostgreSQL mode (a placeholder URL, nothing is ever connected), the dashboard
        at `url` (default: the stub). pg=False: NO PostgreSQL configuration in any of the layers (no URL, empty secret and
        env dirs, no marker variable, no store-dir variable); the stub URL is still given, so a hook that asked it is seen."""
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("MARVEEN_PG") and k not in ("DASHBOARD_BASE_URL", "MARVEEN_STORE_DIR", "MARVEEN_AGENT_TOKEN_FILE")}
        env.update(SECRET_MOUNT_DIR=self.empty, CLAUDECLAW_ENV_DIR=self.empty, MARVEEN_AGENT_TOKEN_FILE=self.token_file,
                   LEDGER_DB_PATH=db or os.path.join(self.tmp.name, "does-not-exist", "x.db"),
                   DASHBOARD_BASE_URL=url or self.stub.url)
        if pg:
            env["MARVEEN_PG_URL"] = "postgres://placeholder.invalid/db"
        return env

    def run_hook(self, name, payload, hooks=None, pg=True, url=None, db=None, watch=None, raw=None):
        """Run the real hook script in a subprocess. `payload` is JSON-encoded unless `raw` is given. With `watch` (a
        directory) the process also records sqlite3.connect events and opens under that directory: p.audit is the list."""
        script = os.path.join(hooks or self.hooks_dir, name)
        env = self.env(pg=pg, url=url, db=db)
        out = None
        if watch is not None:
            audit_dir = os.path.join(self.tmp.name, "audit-out")   # outside the watched directory, removed with the temp dir
            os.makedirs(audit_dir, exist_ok=True)
            out = os.path.join(audit_dir, "events.json")
            env.update(HOOK_AUDIT_WATCH=watch.rstrip(os.sep) + os.sep, HOOK_AUDIT_OUT=out)
            cmd = [sys.executable, "-c", _AUDIT_WRAPPER, script]
        else:
            cmd = [sys.executable, script]
        t0 = time.monotonic()
        p = subprocess.run(cmd, input=raw if raw is not None else json.dumps(payload), capture_output=True, text=True,
                           env=env, timeout=60)
        p.wall = time.monotonic() - t0
        p.audit = None
        if out is not None:
            with open(out) as f:
                p.audit = json.load(f)
        return p
