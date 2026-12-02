#!/usr/bin/env python3
"""Watch the rlsRefusals counter of GET /api/admin/db-context.

A request the database refuses with 42501 is answered 403 by the request handler, so it never reaches the 5xx alert. A missing
GRANT looks exactly like that. This check reads the counter, prints ONE line of numbers (no route, id or tenant in it), and keeps
the last total in a state file under the store directory.

Exit codes:
  0  the total did not grow since the last run (or this is the first run with a zero total, or the counter went down: a restart
     clears it, so the new value becomes the baseline)
  1  the total grew since the last run (a nonzero count the operator should look at)
  2  the API could not be read or the answer has no counter (nothing is written to the state file)

The API call goes through scripts/agent-api.sh: the main agent token by default (RLS_CHECK_AGENT=main), or the agent id named in RLS_CHECK_AGENT. No token is read or written in this file. RLS_CHECK_API_CMD
overrides the call (the tests use it); it must print the JSON answer on stdout.
"""
import json
import os
import shlex
import subprocess
import sys

STATE_NAME = "rls-refusals-check.json"


def store_dir() -> str:
    explicit = os.environ.get("MARVEEN_STORE_DIR", "").strip()
    if explicit:
        return explicit
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(root, "store")


def read_counter() -> int:
    """Total of rlsRefusals over all routes, or raises ValueError when the answer has no such counter."""
    cmd = os.environ.get("RLS_CHECK_API_CMD")
    if cmd:
        out = subprocess.run(shlex.split(cmd), capture_output=True, text=True, timeout=30)
    else:
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent-api.sh")
        # RLS_CHECK_AGENT=main (the default) uses the main agent's token through the wrapper; any other value is an agent id
        identity = os.environ.get("RLS_CHECK_AGENT", "main").strip() or "main"
        who = ["--token", "main"] if identity == "main" else ["--agent", identity]
        out = subprocess.run(
            ["bash", script, *who, "GET", "/api/admin/db-context"],
            capture_output=True, text=True, timeout=30,
        )
    if out.returncode != 0:
        raise ValueError("api call failed")
    data = json.loads(out.stdout)
    counts = data.get("rlsRefusals") if isinstance(data, dict) else None
    if not isinstance(counts, dict):
        raise ValueError("no rlsRefusals counter in the answer")
    total = 0
    for value in counts.values():
        if not isinstance(value, int) or value < 0:
            raise ValueError("counter value is not a count")
        total += value
    return total


def load_previous(path: str) -> int:
    try:
        with open(path, encoding="utf-8") as fh:
            return int(json.load(fh)["total"])
    except (OSError, ValueError, KeyError, TypeError):
        return 0


def main() -> int:
    try:
        total = read_counter()
    except (subprocess.SubprocessError, OSError, ValueError) as err:
        print(f"rls-refusals-check: cannot read the counter ({type(err).__name__})")
        return 2
    state_path = os.path.join(store_dir(), STATE_NAME)
    previous = load_previous(state_path)
    grew = total > previous
    os.makedirs(os.path.dirname(state_path), exist_ok=True)
    with open(state_path, "w", encoding="utf-8") as fh:
        json.dump({"total": total}, fh)
    print(f"rls-refusals-check: total {total}, previous {previous}, {'GREW' if grew else 'ok'}")
    return 1 if grew else 0


if __name__ == "__main__":
    sys.exit(main())
