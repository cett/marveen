"""Test-side stub of the dashboard for the gate-audit route (POST /api/v1/hooks/gate-audit).

Shared by gate-audit-lib.test.py and hook-audit-trace.test.py, which run the REAL hook code against it. Every request is
logged (path, parsed body, Authorization, X-Agent-Id); only the gate-audit path is scripted, any other path answers 404, so a
hook that unexpectedly asks the dashboard something else is visible and cannot be answered by accident. Neutral fixtures only.
"""
import json
import os
import shutil
import socket
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROUTE = "/api/v1/hooks/gate-audit"


def ack(body):
    """The answer the real route gives an accepted batch: how many counts and deny rows it took in."""
    body = body or {}
    return {"ok": True, "counts": len(body.get("counts", [])), "denies": len(body.get("denies", []))}


class Dashboard:
    """`script(n, body)` -> (status, json-able or raw bytes, delay_seconds) for the n-th gate-audit request (from 1).
    The default script acknowledges every batch."""

    def __init__(self, script=None):
        self.script = script or (lambda n, body: (200, ack(body), 0))
        self.log = []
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
                    body = None
                outer.log.append({"path": self.path, "body": body, "auth": self.headers.get("Authorization"),
                                  "agent": self.headers.get("X-Agent-Id")})
                if self.path == ROUTE:
                    status, payload, delay = outer.script(len([c for c in outer.log if c["path"] == ROUTE]), body)
                else:
                    status, payload, delay = 404, {"error": "stub: not scripted"}, 0
                if delay:
                    time.sleep(delay)
                data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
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
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def audit_calls(self):
        """The logged requests of the gate-audit route."""
        return [c for c in self.log if c["path"] == ROUTE]


def closed_port_url():
    """A URL on which nothing listens: a connection to it is refused at once."""
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return "http://127.0.0.1:%d" % port


TOKEN = "test-token-agent-a"
ENV_KEYS = ("FLEET_PG_CONFIGURED", "FLEET_PG_URL", "SECRET_MOUNT_DIR", "CLAUDECLAW_ENV_DIR", "DASHBOARD_BASE_URL",
            "LEDGER_DB_PATH", "CLAUDE_CONFIG_DIR", "CLAUDE_PROJECT_DIR", "FLEET_AGENT_TOKEN_FILE", "FLEET_AGENT_ID",
            "WEB_PORT", "FLEET_STORE_DIR", "MAIN_AGENT_ID")
ENV_KEYS += ("MARVEEN_PG_CONFIGURED", "MARVEEN_PG_URL", "MARVEEN_AGENT_TOKEN_FILE", "MARVEEN_AGENT_ID", "MARVEEN_STORE_DIR")  # GATE-TWIN


def agent_a_config(install):
    """The CLAUDE_CONFIG_DIR the launcher gives agent-a under `install` (the trusted-agent source of the audit library)."""
    return os.path.join(install, "agents", "agent-a", ".claude-config")


class PgEnv(unittest.TestCase):
    """The environment of a PostgreSQL install in a throw-away directory: a token, a trusted agent (agent-a, from the launcher's
    CLAUDE_CONFIG_DIR, under the ISOLATED install root: the audit library is imported from there), a store directory for the
    spool. The dashboard stub is started by serve(). The environment is restored by tearDown."""

    def setUp(self):
        from pg_install_isolation import isolated_install_root
        self.tmp = tempfile.mkdtemp(prefix="gate-audit-")
        self.saved = {k: os.environ.get(k) for k in ENV_KEYS}
        for k in ENV_KEYS:
            os.environ.pop(k, None)
        token = os.path.join(self.tmp, "token")
        with open(token, "w") as fh:
            fh.write(TOKEN)
        os.environ.update({
            "FLEET_PG_CONFIGURED": "1",                       # pg_mode(): the marker (no .env in the test root, no secret mount)
            "SECRET_MOUNT_DIR": os.path.join(self.tmp, "no-secrets"),
            "CLAUDECLAW_ENV_DIR": self.tmp,                      # an empty directory: no .env
            "LEDGER_DB_PATH": os.path.join(self.tmp, "store", "claudeclaw.db"),  # locates the store directory (the spool lives there)
            "CLAUDE_CONFIG_DIR": agent_a_config(isolated_install_root()),
            "FLEET_AGENT_TOKEN_FILE": token,
        })
        os.environ.update({"MARVEEN_PG_CONFIGURED": "1", "MARVEEN_AGENT_TOKEN_FILE": token})  # GATE-TWIN
        self.dash = None
        self.spool_dir = os.path.join(self.tmp, "store", ".gate-audit-spool")
        self.counts_file = os.path.join(self.spool_dir, "agent-a.counts")
        self.stamp = os.path.join(self.spool_dir, "agent-a.stamp")

    def tearDown(self):
        if self.dash:
            self.dash.close()
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def serve(self, script=None):
        self.dash = Dashboard(script)
        os.environ["DASHBOARD_BASE_URL"] = self.dash.url
        return self.dash

    def drop_stamp(self):
        """Make the next allow / error flush at once (no stamp yet = a flush is due)."""
        try:
            os.remove(self.stamp)
        except FileNotFoundError:
            pass

    def waiting_counts(self):
        """The counts that wait in the counts file for the next call."""
        out = []
        try:
            with open(self.counts_file) as fh:
                out = [json.loads(ln) for ln in fh.read().split("\n") if ln.strip()]
        except FileNotFoundError:
            pass
        return out

    def total_counts(self):
        """{(gate, decision, reason): n}: everything the dashboard was sent plus everything still waiting in the counts file."""
        got = {}
        entries = [c for call in self.dash.audit_calls() for c in call["body"]["counts"]]
        for c in entries + self.waiting_counts():
            key = (c["gate"], c["decision"], c["reason"])
            got[key] = got.get(key, 0) + c["n"]
        return got

    def deny_rows(self):
        return [r for call in self.dash.audit_calls() for r in call["body"]["denies"]]
