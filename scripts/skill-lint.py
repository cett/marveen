#!/usr/bin/env python3
"""Read-only lint of the skills. The DB is the source; the disk is a mirror of it.

Source: the skills table, read through scripts/agent-api.sh (--token main, or --agent NAME):
  GET /api/skills/sql                      id, name, content, file_present (per skill)
  GET /api/skills/sql/<url-encoded id>/files   the companion files of one skill (rel_path)
Nothing is judged from the disk. If the API cannot be read, the run is an error (exit 2), never a fallback to files.

Rules, one finding per line on stdout. Every finding names the skill id and says the fix is in the API, not the file:
  R1 missing-file  a markdown link into the skill, or a scripts/, references/, assets/ path in the content, is not in
                   the skill's companion-file list (the list from the API, not the disk).
  R2 bad-name      the frontmatter name is missing, or differs from the row name.
  R3 placeholder   the frontmatter name still holds a template placeholder such as <OWNER>.
  R4 mirror        the mirror SKILL.md is missing (file_present is false), unreadable, or differs from the DB content
                   once the GENERATED header comment is taken out. Not judged when file_present is null (a tenant skill
                   has no single canonical file) or when the path cannot be derived (the main agent id is unknown).
Placeholders in the description and in the body are never reported.

Disk-only skills (folders under the roots that no DB row accounts for) are counted and listed. They are not findings and
do not change the exit code: agent skills are not in the DB list yet.

Exit codes:
  0   no finding
  42  findings: stdout has the full list; stderr has one compact line (the first findings, within ~190 chars)
  2   the API cannot be read (the wrapper fails, the answer is not the expected JSON), or a disk folder cannot be read

Options: --install DIR (the install whose mirror and API this checks; default: the checkout this script sits in),
--api PATH (the wrapper; default: DIR/scripts/agent-api.sh), --agent NAME (authenticate as this agent instead of
--token main), --main-agent ID (default: MAIN_AGENT_ID from the environment, else from GET /api/settings),
--root PATH (a disk root for the disk-only list, repeatable; replaces the default roots).

Usage: scripts/skill-lint.py [--install DIR] [--api PATH] [--agent NAME] [--main-agent ID] [--root PATH ...]
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import posixpath
import re
import subprocess
import sys
import urllib.parse
from dataclasses import dataclass
from typing import Callable, Iterable, Iterator, List, Optional, Sequence, Set, Tuple

EXIT_CLEAN = 0
EXIT_FINDINGS = 42
EXIT_ERROR = 2

# The stderr line is the command-task alert; it keeps only the first ~200 chars (see rbac-shadow-summary.py).
ALERT_MAX_CHARS = 190

SKILL_FILE = "SKILL.md"
GENERATED_MARKER = "<!-- GENERATED from the skills DB"  # the same marker as src/skill-header.ts
HINT = "fix in the API, not in the file"
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

MD_LINK = re.compile(r"\[[^\]\n]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
# A scripts/, references/ or assets/ path. The lookbehind keeps URLs and longer words out; the lookahead stops a
# glob, a template or a variable (`scripts/*.py`, `references/<x>.md`, `$D/scripts/x`) from being read as a path.
# A leading `./` is allowed; a `../` or a `/./` inside a URL or a variable path is not (the lookbehind sees the dot).
ASSET_PATH = re.compile(r"(?<![\w./-])(?:\./)?((?:scripts|references|assets)/(?:[\w.-][\w./-]*)?)(?![\w./*<{$-])")
BARE_DIRS = ("scripts/", "references/", "assets/")
PLACEHOLDER = re.compile(r"<[^<>]+>")
FIELD = re.compile(r"^([A-Za-z_][\w-]*):(.*)$")  # top-level keys only: no leading space


class ApiError(Exception):
    """The skill DB or one of its answers cannot be read."""


class DiskError(Exception):
    """The disk list (the disk-only count) cannot be read: a root named explicitly is missing, or a folder is unreadable."""


@dataclass
class Finding:
    rule: str
    skill_id: str
    line: int
    message: str

    def text(self) -> str:
        return f"{self.rule} {self.skill_id}:{self.line}: {self.message}; {HINT}"


# ---------------------------------------------------------------- the DB content (pure)

def strip_generated_header(text: str) -> str:
    """The text without the GENERATED marker line, as src/skill-header.ts stripGeneratedHeader does it."""
    out: List[str] = []
    removed = False
    for line in text.splitlines(keepends=True):
        if not removed and line.startswith(GENERATED_MARKER) and line.rstrip().endswith("-->"):
            removed = True
            # a header at the end of the file has no newline of its own: drop the newline before it
            if not line.endswith("\n") and out and out[-1].endswith("\n"):
                out[-1] = out[-1][:-1]
            continue
        out.append(line)
    return "".join(out)


def frontmatter_block(lines: Sequence[str]) -> Optional[List[str]]:
    """The lines between the first two `---` lines, or None when the text has no closed frontmatter."""
    if not lines or lines[0].strip() != "---":
        return None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            return list(lines[1:i])
    return None


def field_value(block: Sequence[str], key: str) -> Optional[Tuple[str, int]]:
    """(value, index in block) of the first top-level `key:` line, quotes removed; None when absent."""
    for index, raw in enumerate(block):
        m = FIELD.match(raw)
        if m and m.group(1) == key:
            value = m.group(2).strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1].strip()
            return value, index
    return None


def link_target(target: str) -> Optional[str]:
    """The file part of a markdown link target, or None when the link is not a path inside the skill.
    A template target (a placeholder such as (url), [name] or <name>) is not a path."""
    path = target.split("#", 1)[0].split("?", 1)[0]
    if not path or "://" in path or path.startswith(("mailto:", "/", "~")):
        return None
    if re.search(r"[<>{}$*\[\]]", path) or path.lower() == "url":
        return None
    return path


def inside_skill(rel: str) -> Optional[str]:
    """The normalised posix path when it stays inside the skill folder, else None."""
    norm = posixpath.normpath(rel)
    if norm in (".", "..") or norm.startswith("../") or norm.startswith("/"):
        return None
    return norm


def lint_content(skill_id: str, row_name: str, content: str, list_files: Callable[[], Iterable[str]],
                 repo_exists: Callable[[str], bool] = lambda _rel: False) -> List[Finding]:
    """R1, R2, R3 for one DB row. list_files is called only when the content names a companion file.
    A path that exists relative to the repository root is not a finding (the skills are run from there),
    and a bare folder name (scripts/, references/, assets/) names no file, so it is not checked."""
    lines = content.splitlines()
    findings: List[Finding] = []

    def add(rule: str, line: int, message: str) -> None:
        findings.append(Finding(rule, skill_id, line, message))

    block = frontmatter_block(lines)
    body_start = 0
    if block is None:
        add("R2", 1, "no frontmatter with a name")
    else:
        body_start = len(block) + 2  # the opening and the closing `---` lines
        found = field_value(block, "name")
        if found is None or not found[0]:
            add("R2", 1, "the name field is missing or empty")
        else:
            name, index = found
            if PLACEHOLDER.search(name):
                add("R3", index + 2, f"name still holds a placeholder: {name!r}")
            elif name != row_name:
                add("R2", index + 2, f"name {name!r} does not match the row name {row_name!r}")

    # the references in the body, with their line numbers: (line, kind, path)
    refs: List[Tuple[int, str, str]] = []
    for number, text in enumerate(lines, start=1):
        if number <= body_start:
            continue
        masked = text
        for m in MD_LINK.finditer(text):
            masked = masked[: m.start()] + " " * (m.end() - m.start()) + masked[m.end():]
            target = link_target(m.group(1))
            if target is not None:
                refs.append((number, "linked", target))
        seen: Set[str] = set()
        for m in ASSET_PATH.finditer(masked):
            token = m.group(1).rstrip(".")
            if token and token not in seen:
                seen.add(token)
                refs.append((number, "dir" if token.endswith("/") else "path", token))

    # a bare folder name names no file, and a path that leaves the skill is not checked: neither needs the list
    checkable = []
    for number, kind, ref in refs:
        rel = inside_skill(ref)
        if rel is None or (kind == "dir" and ref in BARE_DIRS):
            continue
        checkable.append((number, kind, ref, rel))
    if not checkable:
        return findings
    companions = {posixpath.normpath(p) for p in list_files() if p}
    for number, kind, ref, rel in checkable:
        if kind == "dir":
            present = any(p == rel or p.startswith(rel + "/") for p in companions)
        else:
            present = rel in companions or any(p.startswith(rel + "/") for p in companions)
        # a markdown link is resolved from the skill folder, so only the companion-file list can satisfy it;
        # a plain path (a backticked or bare one) may name a file of the repository
        if not present and (kind == "linked" or not repo_exists(rel)):
            label = "missing file" if kind == "linked" else "missing"
            suffix = " (linked)" if kind == "linked" else ""
            add("R1", number, f"{label} {ref!r}{suffix}")
    return findings


# ---------------------------------------------------------------- the mirror (pure, with the paths injected)

def mirror_path(skill_id: str, install: str, home: str, main_id: Optional[str]) -> Optional[str]:
    """The canonical SKILL.md of an id, the same rule as src/web/skill-regen.ts resolveSkillPath; None when unknown."""
    parts = skill_id.split("/")

    def safe(name: str) -> bool:
        return name not in ("", ".", "..") and "/" not in name and "\\" not in name

    if len(parts) == 2 and parts[0] == "global" and safe(parts[1]):
        return os.path.join(home, ".claude", "skills", parts[1], SKILL_FILE)
    if len(parts) == 3 and parts[0] == "agent" and safe(parts[2]) and safe(parts[1]):
        if main_id is None:
            return None
        if parts[1] == main_id:
            base = os.path.join(install, ".claude", "skills")
        else:
            base = os.path.join(install, "agents", parts[1], ".claude", "skills")
        return os.path.join(base, parts[2], SKILL_FILE)
    return None


def lint_mirror(skill_id: str, file_present: Optional[bool], content: str, path: Optional[str]) -> Tuple[List[Finding], bool]:
    """R4 for one row, and whether it was judged. A missing file is a finding even when the path is not known."""
    if file_present is None:
        return [], False
    if file_present is False:
        return [Finding("R4", skill_id, 1, "the mirror SKILL.md is missing on disk")], True
    if path is None:
        return [], False
    try:
        # newline="" keeps the file's own line ends: the DB content is compared with them unchanged (a CRLF file is not LF)
        with open(path, encoding="utf-8", newline="") as fh:
            disk = fh.read()
    except OSError as exc:
        return [Finding("R4", skill_id, 1, f"the mirror SKILL.md cannot be read ({type(exc).__name__})")], True
    except UnicodeDecodeError:
        return [Finding("R4", skill_id, 1, "the mirror SKILL.md is not UTF-8")], True
    if strip_generated_header(disk) != content:
        return [Finding("R4", skill_id, 1, "the mirror SKILL.md differs from the DB content (the GENERATED header not counted)")], True
    return [], True


# ---------------------------------------------------------------- disk-only (the list, not findings)

def skill_folders(root: str) -> Iterator[str]:
    """The skill folders directly under a root, sorted. Hidden entries are skipped."""
    for name in sorted(os.listdir(root)):
        if name.startswith("."):
            continue
        folder = os.path.join(root, name)
        if os.path.isdir(folder) and os.path.isfile(os.path.join(folder, SKILL_FILE)):
            yield folder


def default_roots(install: str, home: str) -> List[str]:
    roots = [os.path.join(home, ".claude", "skills"), os.path.join(install, ".claude", "skills")]
    roots += sorted(glob.glob(os.path.join(install, "agents", "*", ".claude", "skills")))
    return roots


def id_for_root(root: str, name: str, install: str, home: str, main_id: Optional[str]) -> Optional[str]:
    """The DB id a folder under a root would have, or None when the root is not one of the known three."""
    r = os.path.normpath(os.path.abspath(root))
    if r == os.path.normpath(os.path.join(home, ".claude", "skills")):
        return f"global/{name}"
    if r == os.path.normpath(os.path.join(install, ".claude", "skills")):
        return f"agent/{main_id}/{name}" if main_id else None
    rel = os.path.relpath(r, install).split(os.sep)
    if len(rel) == 4 and rel[0] == "agents" and rel[2:] == [".claude", "skills"]:
        return f"agent/{rel[1]}/{name}"
    return None


def disk_only(roots: Sequence[str], rows: Sequence[dict], install: str, home: str, main_id: Optional[str]) -> Tuple[int, List[str]]:
    """(folders on disk, the labels of those no DB row accounts for). A folder is visible when its id is a row's id,
    or when a tenant row (not global/ or agent/) has its name: a tenant skill is generated under the agents' folders."""
    ids = {r["id"] for r in rows}
    tenant_names = {r.get("name") for r in rows if not r["id"].startswith(("global/", "agent/"))}
    scanned = 0
    labels: List[str] = []
    for root in roots:
        try:
            folders = list(skill_folders(root))
        except OSError as exc:
            raise DiskError(f"cannot read the disk folder {root}: {type(exc).__name__}") from exc
        for folder in folders:
            scanned += 1
            name = os.path.basename(folder)
            sid = id_for_root(root, name, install, home, main_id)
            visible = (sid is not None and sid in ids) or name in tenant_names
            if not visible:
                labels.append(sid if sid is not None else folder)
    return scanned, labels


# ---------------------------------------------------------------- the API client

def _one_line(text: str, limit: int = 200) -> str:
    return " ".join(text.split())[:limit]


class SkillApi:
    """The DB through scripts/agent-api.sh. Any failure is an ApiError, never a guess."""

    def __init__(self, api: str, auth_args: Sequence[str]):
        self.api = api
        self.auth_args = list(auth_args)

    def _get(self, route: str):
        try:
            proc = subprocess.run(
                ["bash", self.api, *self.auth_args, "GET", route],
                capture_output=True, text=True, timeout=60, check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise ApiError(f"could not run the API wrapper: {type(exc).__name__}") from exc
        if proc.returncode != 0:
            reason = _one_line((proc.stderr.strip().splitlines() or [""])[0])
            raise ApiError(f"the API wrapper exited with {proc.returncode}" + (f": {reason}" if reason else ""))
        try:
            return json.loads(proc.stdout)
        except ValueError as exc:
            raise ApiError(f"{route} did not answer with JSON") from exc

    def skills(self) -> List[dict]:
        data = self._get("/api/skills/sql")
        rows = data.get("skills") if isinstance(data, dict) else None
        if not isinstance(rows, list):
            raise ApiError("the skill list has no skills array")
        for row in rows:
            if not (isinstance(row, dict) and isinstance(row.get("id"), str) and isinstance(row.get("content"), str)):
                raise ApiError("a skill row has no id or content")
        return rows

    def files(self, skill_id: str) -> List[str]:
        route = "/api/skills/sql/" + urllib.parse.quote(skill_id, safe="") + "/files"
        data = self._get(route)
        files = data.get("files") if isinstance(data, dict) else None
        if not isinstance(files, list):
            raise ApiError(f"the file list of {skill_id} has no files array")
        return [f["rel_path"] for f in files if isinstance(f, dict) and isinstance(f.get("rel_path"), str)]

    def main_agent(self) -> Optional[str]:
        data = self._get("/api/settings")
        settings = data.get("settings") if isinstance(data, dict) else None
        if not isinstance(settings, list):
            raise ApiError("the settings list has no settings array")
        for item in settings:
            if isinstance(item, dict) and item.get("key") == "MAIN_AGENT_ID":
                value = item.get("value")
                return value if isinstance(value, str) and value else None
        return None


# ---------------------------------------------------------------- the run

def home_dir() -> str:
    return os.path.expanduser("~")


def compact(findings: Sequence[Finding], skills_with: int, checked: int) -> str:
    """The one-line alert for stderr: the counts, then the first findings, within ALERT_MAX_CHARS."""
    head = f"skill-lint: {len(findings)} finding(s) in {skills_with} of {checked} skill(s) (DB): "
    parts = [f"{f.rule} {f.skill_id}:{f.line} {f.message}" for f in findings]
    line = " ".join((head + "; ".join(parts)).split())  # one line, whatever the names hold
    if len(line) > ALERT_MAX_CHARS:
        line = line[: ALERT_MAX_CHARS - 3] + "..."
    return line


def run(install: str, client, roots: Optional[Sequence[str]], main_id: Optional[str], home: str) -> Tuple[List[str], List[Finding], int, int, int, List[str]]:
    """(stdout lines, findings, rows checked, rows not judged by R4, rows skipped as not live, disk-only labels).
    Raises ApiError or DiskError."""
    rows = client.skills()
    live = [r for r in rows if r.get("status") in (None, "live")]
    skipped = len(rows) - len(live)
    live.sort(key=lambda r: r["id"])

    findings: List[Finding] = []
    not_judged = 0
    for row in live:
        sid = row["id"]
        name = row.get("name") if isinstance(row.get("name"), str) else sid.split("/")[-1]
        cache: List[str] = []

        def list_files(sid=sid, cache=cache) -> List[str]:
            if not cache:
                cache.extend(client.files(sid))
            return cache

        def repo_exists(rel: str, install=install) -> bool:
            return os.path.exists(os.path.join(install, rel))

        findings.extend(lint_content(sid, name, row["content"], list_files, repo_exists))
        path = mirror_path(sid, install, home, main_id)
        mirror_findings, judged = lint_mirror(sid, row.get("file_present"), row["content"], path)
        findings.extend(mirror_findings)
        if not judged:
            not_judged += 1

    disk_roots = []
    for root in (list(roots) if roots is not None else default_roots(install, home)):
        if os.path.isdir(root):
            disk_roots.append(root)
        elif roots is not None:
            raise DiskError(f"not a folder: {root}")
    scanned, labels = disk_only(disk_roots, live, install, home, main_id)

    out = [f"disk: {scanned} folder(s) under {len(disk_roots)} root(s); disk-only (not in the DB, not judged): {len(labels)}"]
    out += [f"  disk-only: {label}" for label in labels]
    return out, findings, len(live), not_judged, skipped, labels


def main(argv: Optional[Sequence[str]] = None, client=None) -> int:
    parser = argparse.ArgumentParser(description="Read-only lint of the skills from the DB (the disk is a mirror).")
    parser.add_argument("--install", help="the install whose API and mirror are checked (default: this checkout)")
    parser.add_argument("--api", help="the agent-api wrapper (default: DIR/scripts/agent-api.sh)")
    parser.add_argument("--agent", help="authenticate as this agent instead of --token main")
    parser.add_argument("--main-agent", help="the main agent id (default: MAIN_AGENT_ID from the environment, else the settings)")
    parser.add_argument("--root", action="append", help="a disk root for the disk-only list (repeatable); replaces the defaults")
    args = parser.parse_args(argv)

    install = os.path.abspath(args.install or REPO_ROOT)
    home = home_dir()
    api = args.api or os.path.join(install, "scripts", "agent-api.sh")
    auth_args = ["--agent", args.agent] if args.agent else ["--token", "main"]
    if client is None:
        client = SkillApi(api, auth_args)

    try:
        main_id = args.main_agent or os.environ.get("MAIN_AGENT_ID") or None
        if main_id is None and hasattr(client, "main_agent"):
            main_id = client.main_agent()
        head, findings, checked, not_judged, skipped, labels = run(install, client, args.root, main_id, home)
    except ApiError as exc:
        print(f"skill-lint: cannot read the skill DB: {_one_line(str(exc))}", file=sys.stderr)
        return EXIT_ERROR
    except DiskError as exc:
        print(f"skill-lint: cannot read the disk list: {_one_line(str(exc))}", file=sys.stderr)
        return EXIT_ERROR

    skills_with = len({f.skill_id for f in findings})
    lines = [
        f"source: the DB, GET /api/skills/sql via {api}",
        f"checked: {checked} live skill(s); not live, skipped: {skipped}; mirror not judged: {not_judged}"
        + ("" if main_id else " (main agent id unknown)"),
    ]
    lines += head
    lines += [f.text() for f in findings]
    # the last line is the one the doctor shows: it always says how many skills the DB showed and how many sit on disk unchecked,
    # so zero findings never reads as full coverage
    lines.append(f"skill-lint: {len(findings)} finding(s) in {skills_with} of {checked} skill(s) in the DB; "
                 f"{len(labels)} skill(s) on disk only, not checked")
    print("\n".join(lines))
    if findings:
        print(compact(findings, skills_with, checked), file=sys.stderr)
        return EXIT_FINDINGS
    return EXIT_CLEAN


if __name__ == "__main__":
    sys.exit(main())
