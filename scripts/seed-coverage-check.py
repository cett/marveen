#!/usr/bin/env python3
"""Seed coverage guard: every seed under seed-scheduled-tasks/ is registered, or exempt with a reason.

The schedules of the running system come from the database (the `schedules` table, read through
GET /api/schedules). A seed folder that never reaches the database is silently absent: nothing fails,
nothing alerts. This guard names those seeds.

A seed is covered when its name is in the schedule list (any status, a draft included), or when
scripts/seed-coverage-exemptions.json gives it a reason. Two more findings: an exemption with no seed
folder (stale), and an exemption whose schedule is registered (redundant).

Exit codes:
  0   every seed is covered and no exemption is stale or redundant
  42  findings (the command-task "finding" code): stderr gets one compact line that names the seeds
      (within ~200 chars, the alert's limit); stdout gets the full list for a manual run (the command-task discards stdout)
  2   the schedule list cannot be read, or the seed folder or the manifest is unreadable

The API is reached through scripts/agent-api.sh. The default auth is `--token main` (the wrapper keeps the
token out of the command line); `--agent NAME` may be given instead. No token is read or printed here.

Usage: scripts/seed-coverage-check.py [--agent NAME] [--api PATH]
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from dataclasses import dataclass, field
from typing import Callable, Iterable, Mapping, Optional, Sequence

EXIT_OK = 0
EXIT_FINDING = 42
EXIT_ERROR = 2

# The command-task alert keeps only the first ~200 chars of stderr (see rbac-shadow-summary.py).
ALERT_MAX_CHARS = 190

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SEED_DIR = os.path.join(REPO_ROOT, "seed-scheduled-tasks")
MANIFEST = os.path.join(REPO_ROOT, "scripts", "seed-coverage-exemptions.json")
AGENT_API = os.path.join(REPO_ROOT, "scripts", "agent-api.sh")


class ScheduleListError(Exception):
    """The schedule list could not be read (the wrapper failed, or the answer is not a JSON list)."""


@dataclass
class Findings:
    unregistered: list[str] = field(default_factory=list)
    stale: list[str] = field(default_factory=list)
    redundant: list[str] = field(default_factory=list)

    def any(self) -> bool:
        return bool(self.unregistered or self.stale or self.redundant)


def seed_names(seed_dir: str) -> list[str]:
    """The seed names: the sub-folders of the seed directory (files and hidden entries are not seeds)."""
    return sorted(
        name
        for name in os.listdir(seed_dir)
        if not name.startswith(".") and os.path.isdir(os.path.join(seed_dir, name))
    )


def registered_names(schedules: Iterable[object]) -> set[str]:
    """The names of the schedules in the database. The status does not matter: a draft is registered."""
    names: set[str] = set()
    for item in schedules:
        if isinstance(item, dict) and isinstance(item.get("name"), str) and item["name"]:
            names.add(item["name"])
    return names


def evaluate(seeds: Iterable[str], registered: Iterable[str], exemptions: Mapping[str, str]) -> Findings:
    """The pure rule. Nothing here reads a file or the network."""
    seed_set = set(seeds)
    registered_set = set(registered)
    return Findings(
        unregistered=sorted(s for s in seed_set if s not in registered_set and s not in exemptions),
        stale=sorted(e for e in exemptions if e not in seed_set),
        redundant=sorted(e for e in exemptions if e in registered_set),
    )


def render(findings: Findings) -> list[str]:
    """The lines to print for a failed check; the first line names the seeds, the rest are the details."""
    lines: list[str] = []
    if findings.unregistered:
        lines.append(
            f"seed coverage: {len(findings.unregistered)} seed(s) not registered and not exempt: "
            + ", ".join(findings.unregistered)
        )
    if findings.stale:
        lines.append("seed coverage: exemption without a seed folder (stale): " + ", ".join(findings.stale))
    if findings.redundant:
        lines.append("seed coverage: exemption whose schedule is registered (redundant): " + ", ".join(findings.redundant))
    return lines


def compact(findings: Findings) -> str:
    """The one-line alert for stderr: the seed names come first, within ALERT_MAX_CHARS."""
    parts: list[str] = []
    if findings.unregistered:
        parts.append("not registered and not exempt: " + ", ".join(findings.unregistered))
    if findings.stale:
        parts.append("stale exemption: " + ", ".join(findings.stale))
    if findings.redundant:
        parts.append("redundant exemption: " + ", ".join(findings.redundant))
    line = " ".join(("seed coverage: " + "; ".join(parts)).split())  # one line, whatever the folder names hold
    if len(line) > ALERT_MAX_CHARS:
        line = line[: ALERT_MAX_CHARS - 3] + "..."
    return line


def load_exemptions(path: str) -> dict[str, str]:
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    raw = data.get("exemptions") if isinstance(data, dict) else None
    if not isinstance(raw, dict) or not all(isinstance(k, str) and isinstance(v, str) and v.strip() for k, v in raw.items()):
        raise ValueError("the manifest needs an \"exemptions\" object of name -> non-empty reason")
    return dict(raw)


def fetch_schedules(api: str, auth_args: Sequence[str]) -> list[object]:
    """GET /api/schedules through the wrapper. Any failure is a ScheduleListError, never a guess."""
    try:
        proc = subprocess.run(
            ["bash", api, *auth_args, "GET", "/api/schedules"],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise ScheduleListError(f"could not run the API wrapper: {type(exc).__name__}") from exc
    if proc.returncode != 0:
        # the wrapper's own first line says why (it never prints a token); cut short, one line
        reason = (proc.stderr.strip().splitlines() or [""])[0][:200]
        raise ScheduleListError(f"the API wrapper exited with {proc.returncode}" + (f": {reason}" if reason else ""))
    try:
        data = json.loads(proc.stdout)
    except ValueError as exc:
        raise ScheduleListError("the schedule list is not JSON") from exc
    if not isinstance(data, list):
        raise ScheduleListError("the schedule list is not a JSON list")
    return data


def main(
    argv: Optional[Sequence[str]] = None,
    fetch: Callable[[str, Sequence[str]], list[object]] = fetch_schedules,
) -> int:
    parser = argparse.ArgumentParser(description="Every seed is registered or exempt with a reason.")
    parser.add_argument("--agent", help="authenticate the API call as this agent instead of --token main")
    parser.add_argument(
        "--api",
        default=AGENT_API,
        help="the agent-api wrapper to call (default: the one in this repository, which is the install's when run there)",
    )
    args = parser.parse_args(argv)
    auth_args: list[str] = ["--agent", args.agent] if args.agent else ["--token", "main"]

    try:
        seeds = seed_names(SEED_DIR)
        exemptions = load_exemptions(MANIFEST)
    except (OSError, ValueError) as exc:
        print(f"seed coverage: cannot read the seed folder or the manifest: {type(exc).__name__}", file=sys.stderr)
        return EXIT_ERROR
    try:
        schedules = fetch(args.api, auth_args)
    except ScheduleListError as exc:
        print(f"seed coverage: cannot read the schedule list: {exc}", file=sys.stderr)
        return EXIT_ERROR

    findings = evaluate(seeds, registered_names(schedules), exemptions)
    if findings.any():
        for line in render(findings):
            print(line)  # the full list, for a manual run; the command-task discards stdout
        print(compact(findings), file=sys.stderr)  # the alert line: the command-task keeps stderr, not stdout
        return EXIT_FINDING
    registered = len(set(seeds) & registered_names(schedules))
    print(f"seed coverage: ok ({len(seeds)} seeds: {registered} registered, {len(seeds) - registered} exempt)")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
