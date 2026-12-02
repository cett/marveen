#!/usr/bin/env python3
"""Watch the rlsRefusals counter of GET /api/admin/db-context.

A request the database refuses with 42501 is answered 403 by the request handler, so it never reaches the 5xx alert. A missing
GRANT looks exactly like that. This check reads the counter, prints ONE line of numbers (no route, id or tenant in it), and keeps
the last total in a state file under the store directory.

Exit codes:
  0  the total did not grow since the last run (or this is the first run with a zero total, or the counter went down: a restart
     clears it, so the new value becomes the baseline)
  1  the total grew since the last run (a nonzero count the operator should look at)
  2  the counter could not be read (nothing is written to the state file). The line names the reason:
       no-token    the wrapper had no admin token to send (exit 3): run the check as the main agent from the install root
       http-refused the API answered a non-2xx status (exit 22 from the wrapper)
       no-answer   the call did not answer (other exit codes, a timeout, the command could not start)
       not-json    the answer is not JSON
       no-counter  the answer has no rlsRefusals object
       bad-counter a counter value is not a count

The call is the admin kind of scripts/agent-api.sh (--token admin): the main agent's own admin token, and any other caller is refused
by the wrapper without a request. The wrapper is the one next to this file, so the check must run from the install root. No token is
read or written in this file. RLS_CHECK_API_CMD overrides the call (the tests use it); it must print the JSON answer on stdout.
"""
import json
import os
import shlex
import subprocess
import sys

STATE_NAME = "rls-refusals-check.json"
API_PATH = "/api/admin/db-context"

# The wrapper's exit codes (scripts/agent-api.sh header): 3 = no token to send, 22 = a non-2xx HTTP status.
WRAPPER_NO_TOKEN = 3
WRAPPER_HTTP_REFUSED = 22


class CounterError(Exception):
    """The counter could not be read. The reason is one fixed word, never the answer's content."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def store_dir() -> str:
    explicit = os.environ.get("MARVEEN_STORE_DIR", "").strip()
    if explicit:
        return explicit
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(root, "store")


def api_argv() -> list:
    """The wrapper call: the admin kind, so the main agent's own admin token is used and no other caller gets one."""
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent-api.sh")
    return ["bash", script, "--token", "admin", "GET", API_PATH]


def call_api() -> str:
    """The raw answer on stdout. Raises CounterError with the reason when the call did not give a 2xx answer."""
    cmd = os.environ.get("RLS_CHECK_API_CMD")
    try:
        if cmd:
            out = subprocess.run(shlex.split(cmd), capture_output=True, text=True, timeout=30)
        else:
            out = subprocess.run(api_argv(), capture_output=True, text=True, timeout=30)
    except (subprocess.SubprocessError, OSError):
        raise CounterError("no-answer")
    if out.returncode == 0:
        return out.stdout
    if out.returncode == WRAPPER_NO_TOKEN:
        raise CounterError("no-token")
    if out.returncode == WRAPPER_HTTP_REFUSED:
        raise CounterError("http-refused")
    raise CounterError("no-answer")


def total_of(answer: str) -> int:
    """Total of rlsRefusals over all routes. Raises CounterError when the answer has no such counter."""
    try:
        data = json.loads(answer)
    except ValueError:
        raise CounterError("not-json")
    counts = data.get("rlsRefusals") if isinstance(data, dict) else None
    if not isinstance(counts, dict):
        raise CounterError("no-counter")
    total = 0
    for value in counts.values():
        if not isinstance(value, int) or value < 0:
            raise CounterError("bad-counter")
        total += value
    return total


def read_counter() -> int:
    return total_of(call_api())


def load_previous(path: str) -> int:
    try:
        with open(path, encoding="utf-8") as fh:
            return int(json.load(fh)["total"])
    except (OSError, ValueError, KeyError, TypeError):
        return 0


def main() -> int:
    try:
        total = read_counter()
    except CounterError as err:
        print(f"rls-refusals-check: cannot read the counter ({err.reason})")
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
