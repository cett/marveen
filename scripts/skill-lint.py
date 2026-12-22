#!/usr/bin/env python3
"""Read-only lint of the SKILL.md files. Python stdlib only, no network, no writes.

Three rules, one finding each:
  R1 missing-file  a markdown link whose target lies inside the skill folder, or a scripts/, references/ or
                   assets/ path in the text, does not exist (the path is read relative to the skill folder).
  R2 bad-name      the frontmatter `name` is missing (or there is no frontmatter), or it differs from the folder name.
  R3 placeholder   the frontmatter `name` still holds a template placeholder such as <OWNER>.
The description and the body may hold placeholders on purpose; they are never reported.

Roots: ~/.claude/skills, the repository's .claude/skills and agents/*/.claude/skills. Each --root PATH (repeatable)
replaces the defaults. A skill is a folder directly under a root that holds a SKILL.md. A default root that does
not exist is skipped; a --root that does not exist is an error.

Exit codes:
  0   no finding
  42  findings: stdout has the full list; stderr has one compact line (the first findings, within ~190 chars)
  2   a root, a skill folder or a SKILL.md cannot be read (the run is not a pass)

Usage: scripts/skill-lint.py [--root PATH ...]
"""
from __future__ import annotations

import argparse
import glob
import os
import re
import sys
from dataclasses import dataclass
from typing import Iterable, Iterator, List, Optional, Sequence

EXIT_CLEAN = 0
EXIT_FINDINGS = 42
EXIT_ERROR = 2

# The stderr line is the command-task alert; it keeps only the first ~200 chars (see rbac-shadow-summary.py).
ALERT_MAX_CHARS = 190

SKILL_FILE = "SKILL.md"
ASSET_DIRS = ("scripts", "references", "assets")
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

MD_LINK = re.compile(r"\[[^\]\n]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
# A scripts/, references/ or assets/ path. The lookbehind keeps URLs and longer words out; the lookahead stops a
# glob, a template or a variable (`scripts/*.py`, `references/<x>.md`, `$D/scripts/x`) from being read as a path.
ASSET_PATH = re.compile(r"(?<![\w./-])((?:scripts|references|assets)/(?:[\w.-][\w./-]*)?)(?![\w./*<{$-])")
PLACEHOLDER = re.compile(r"<[^<>]+>")
FIELD = re.compile(r"^([A-Za-z_][\w-]*):(.*)$")  # top-level keys only: no leading space


class ScanError(Exception):
    """A root that was named explicitly is not a folder."""


@dataclass
class Finding:
    rule: str
    skill: str
    folder: str
    path: str
    line: int
    message: str


def frontmatter_block(lines: Sequence[str]) -> Optional[List[str]]:
    """The lines between the first two `---` lines, or None when the file has no closed frontmatter."""
    if not lines or lines[0].strip() != "---":
        return None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            return list(lines[1:i])
    return None


def field_value(block: Sequence[str], key: str) -> Optional[tuple]:
    """(value, line index inside block) of the first top-level `key:` line, quotes removed; None when absent."""
    for index, raw in enumerate(block):
        m = FIELD.match(raw)
        if m and m.group(1) == key:
            value = m.group(2).strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1].strip()
            return value, index
    return None


def link_target(target: str) -> Optional[str]:
    """The file part of a markdown link target, or None when the link is not a path inside the skill."""
    path = target.split("#", 1)[0].split("?", 1)[0]
    if not path or "://" in path or path.startswith(("mailto:", "/", "~")):
        return None
    if re.search(r"[<{$*]", path):
        return None
    return path


def inside(path: str, folder: str) -> bool:
    return os.path.commonpath([path, folder]) == folder


def scan_skill(folder: str) -> List[Finding]:
    """All findings of one skill folder. An unreadable SKILL.md raises OSError or UnicodeDecodeError."""
    skill = os.path.basename(os.path.normpath(folder))
    path = os.path.join(folder, SKILL_FILE)
    with open(path, encoding="utf-8") as fh:
        lines = fh.read().splitlines()

    findings: List[Finding] = []

    def add(rule: str, line: int, message: str) -> None:
        findings.append(Finding(rule, skill, folder, path, line, message))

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
            line = index + 2
            if PLACEHOLDER.search(name):
                add("R3", line, f"name still holds a placeholder: {name!r}")
            elif name != skill:
                add("R2", line, f"name {name!r} does not match the folder {skill!r}")

    folder_abs = os.path.abspath(folder)
    for number, text in enumerate(lines, start=1):
        if number <= body_start:
            continue
        masked = text
        for m in MD_LINK.finditer(text):
            masked = masked[: m.start()] + " " * (m.end() - m.start()) + masked[m.end():]
            target = link_target(m.group(1))
            if target is None:
                continue
            full = os.path.normpath(os.path.join(folder_abs, target))
            if inside(full, folder_abs) and not os.path.exists(full):
                add("R1", number, f"missing file {target!r} (linked)")
        seen = set()
        for m in ASSET_PATH.finditer(masked):
            token = m.group(1).rstrip(".")
            if not token or token in seen:
                continue
            seen.add(token)
            full = os.path.normpath(os.path.join(folder_abs, token))
            if not inside(full, folder_abs):
                continue
            exists = os.path.isdir(full) if token.endswith("/") else os.path.exists(full)
            if not exists:
                add("R1", number, f"missing {token!r}")
    return findings


def skill_folders(root: str) -> Iterator[str]:
    """The skill folders directly under a root, sorted. Hidden entries are skipped."""
    for name in sorted(os.listdir(root)):
        if name.startswith("."):
            continue
        folder = os.path.join(root, name)
        if os.path.isdir(folder) and os.path.isfile(os.path.join(folder, SKILL_FILE)):
            yield folder


def default_roots() -> List[str]:
    roots = [os.path.join(os.path.expanduser("~"), ".claude", "skills"), os.path.join(REPO_ROOT, ".claude", "skills")]
    roots += sorted(glob.glob(os.path.join(REPO_ROOT, "agents", "*", ".claude", "skills")))
    return roots


def unique(paths: Iterable[str]) -> List[str]:
    seen = set()
    out = []
    for p in paths:
        key = os.path.realpath(p)
        if key not in seen:
            seen.add(key)
            out.append(p)
    return out


def compact(findings: Sequence[Finding], scanned: int) -> str:
    """The one-line alert for stderr: the counts, then the first findings, within ALERT_MAX_CHARS."""
    skills = len({f.folder for f in findings})
    head = f"skill-lint: {len(findings)} finding(s) in {skills} of {scanned} skill(s): "
    parts = [f"{f.rule} {f.skill}:{f.line} {f.message}" for f in findings]
    line = " ".join((head + "; ".join(parts)).split())  # one line, whatever the names hold
    if len(line) > ALERT_MAX_CHARS:
        line = line[: ALERT_MAX_CHARS - 3] + "..."
    return line


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Read-only lint of SKILL.md: missing files, names, placeholders.")
    parser.add_argument("--root", action="append", help="a skills root to scan (repeatable); replaces the default roots")
    args = parser.parse_args(argv)
    explicit = args.root is not None
    roots = unique(args.root if explicit else default_roots())

    out: List[str] = []
    findings: List[Finding] = []
    scanned = 0
    try:
        for root in roots:
            if not os.path.isdir(root):
                if explicit:
                    raise ScanError(f"not a folder: {root}")
                out.append(f"skipped (no folder): {root}")
                continue
            out.append(f"root: {root}")
            for folder in skill_folders(root):
                scanned += 1
                findings.extend(scan_skill(folder))
    except (OSError, UnicodeDecodeError, ScanError) as exc:
        message = " ".join(str(exc).split())[:ALERT_MAX_CHARS]
        print(f"skill-lint: cannot read: {message}", file=sys.stderr)
        return EXIT_ERROR

    for f in findings:
        out.append(f"{f.rule} {f.path}:{f.line}: {f.message}")
    out.append(f"skill-lint: {len(findings)} finding(s) in {len({f.folder for f in findings})} of {scanned} skill(s)")
    print("\n".join(out))
    if findings:
        print(compact(findings, scanned), file=sys.stderr)
        return EXIT_FINDINGS
    return EXIT_CLEAN


if __name__ == "__main__":
    sys.exit(main())
