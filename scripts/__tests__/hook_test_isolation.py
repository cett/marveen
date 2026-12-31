"""Keeps the launcher's identity and the live dashboard address out of a gate hook test. Imported by them; not a test.

A gate hook that blocks sends an audit row to the dashboard, as the agent the launcher named (CLAUDE_CONFIG_DIR,
CLAUDE_PROJECT_DIR, FLEET_AGENT_ID). Run from a session, a test would inherit those keys and send its fixture
denials under a real agent's name, and to the dashboard the environment points at. Import this module before the
test starts any subprocess: it removes the launcher keys from this process (so from every subprocess it starts), and
points WEB_PORT and DASHBOARD_BASE_URL at a local port nothing listens on.

Import order matters: import this module before any module that reads the environment at import time.
"""
import os
import socket

LAUNCHER_KEYS = ("CLAUDE_CONFIG_DIR", "CLAUDE_PROJECT_DIR", "FLEET_AGENT_ID")
LAUNCHER_KEYS += ("MARVEEN_AGENT_ID",)  # GATE-TWIN: the gate helpers still read this name


def _closed_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


for _key in LAUNCHER_KEYS:
    os.environ.pop(_key, None)
CLOSED_PORT = str(_closed_port())
os.environ["WEB_PORT"] = CLOSED_PORT
os.environ["DASHBOARD_BASE_URL"] = "http://127.0.0.1:" + CLOSED_PORT
