#!/usr/bin/env python3
"""Map check of the gate rename: is every change in a gate file a rename, or a declared difference?

Takes the base version of every changed gate file, applies the name map below to it, and compares the result with
the head version. What is left over must be listed, with a reason, in gate-map-differences.json next to this script
(one entry per difference, identified by a hash of the removed and added lines).

Usage:
    python3 scripts/cutover/gate-map-check.py --base <ref> [--head <ref>] [--repo <dir>] [--declarations <file>]

Exit codes:
    0  every difference is declared
    1  a difference without a declaration, a declaration that matches nothing, a gate file added, removed or with a
       changed mode, or an old name left in a gate path at head
    2  usage or git error (never a pass)

Only committed trees are read: an uncommitted edit is not seen.
"""
import argparse
import collections
import difflib
import hashlib
import json
import os
import re
import subprocess
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))

# The gate files and the files that check them. A directory covers every file under it, so a gate file that is new
# or was forgotten cannot stay outside the check.
GATE_PATHS = (
    "scripts/hooks",
    "scripts/lib",
    "scripts/gate-watcher",
    "scripts/agent-api.sh",
    "scripts/self-pace-gate.mjs",
    "scripts/email-send-gate.mjs",
    "scripts/sync-hooks.sh",
    "scripts/doctor.sh",
    "scripts/gate-onfailure-check.py",
    "src/web/hook-registration-guard.ts",
    "src/security/secret-gate.ts",
)

# The name map, in order: (label, pattern, replacement). The lower-case word is mapped only where it is the fallback
# id of the main agent (a quoted literal, a shell default, a test-case tag): any other lower-case use (a path, a
# folder, a host name) has to show up as a difference of its own.
RULES = (
    ("env prefix", re.compile(r"MARVEEN_"), "FLEET_"),
    ("database role", re.compile(r"marveen_(owner|backup|drill)\b"), r"fleet_\1"),
    ("telemetry name", re.compile(r"marveen\.(duration\.source|gate\.decisions)"), r"fleet.\1"),
    ("brand", re.compile(r"Marveen"), "Fleetward"),
    ("fallback id, quoted", re.compile(r"""(\\?["'])marveen(\\?["'])"""), r"\1fleetward\2"),
    ("fallback id, shell default", re.compile(r":-marveen\}"), ":-fleetward}"),
    ("fallback id, message", re.compile(r"fallback: marveen"), "fallback: fleetward"),
    ("test case tag", re.compile(r"\[marveen:"), "[fleetward:"),
)

OLD_NAME = "marveen"


class CheckError(Exception):
    """The trees could not be read: never a pass."""


def git(repo, *args, ok_codes=(0,)):
    try:
        done = subprocess.run(["git", "-C", repo, *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except OSError as err:
        raise CheckError("git could not be run: %s" % err)
    if done.returncode not in ok_codes:
        raise CheckError("git %s failed: %s" % (args[0], done.stderr.decode("utf-8", "replace").strip()))
    return done.stdout


def changed_files(repo, base, head):
    """[(path, status, old_mode, new_mode)] of the gate paths that differ between the two commits."""
    raw = git(repo, "diff", "--raw", "-z", "--no-renames", "--no-abbrev", base, head, "--", *GATE_PATHS)
    fields = raw.split(b"\0")
    out = []
    for meta, path in zip(fields[0::2], fields[1::2]):
        old_mode, new_mode, _old, _new, status = meta.decode("ascii").lstrip(":").split(" ")
        out.append((os.fsdecode(path), status, old_mode, new_mode))
    return out


def read_blob(repo, ref, path):
    data = git(repo, "show", "%s:%s" % (ref, path))
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as err:
        raise CheckError("%s at %s is not UTF-8 text: %s" % (path, ref, err))


def apply_map(text):
    """(mapped text, {rule label: replacements})."""
    used = collections.Counter()
    for label, pattern, replacement in RULES:
        text, n = pattern.subn(replacement, text)
        if n:
            used[label] += n
    return text, used


def hunk_id(removed, added):
    digest = hashlib.sha256()
    digest.update("".join(removed).encode("utf-8"))
    digest.update(b"\0")
    digest.update("".join(added).encode("utf-8"))
    return digest.hexdigest()[:16]


def differences(mapped, head):
    """[(id, removed lines, added lines)] between the mapped base and the head text."""
    a, b = mapped.splitlines(keepends=True), head.splitlines(keepends=True)
    out = []
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag != "equal":
            out.append((hunk_id(a[i1:i2], b[j1:j2]), a[i1:i2], b[j1:j2]))
    return out


def load_declarations(path):
    """Counter of (file, hunk) -> how many, and the reason of each."""
    try:
        with open(path, encoding="utf-8") as f:
            entries = json.load(f)
        counts, reasons = collections.Counter(), {}
        for entry in entries:
            key = (entry["file"], entry["hunk"])
            if not entry["reason"].strip():
                raise CheckError("declaration without a reason: %s %s" % key)
            counts[key] += 1
            reasons.setdefault(key, []).append(entry["reason"])
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as err:
        raise CheckError("cannot read the declarations %s: %r" % (path, err))
    return counts, reasons


def show(removed, added):
    for line in removed:
        print("      - %s" % line.rstrip("\n"))
    for line in added:
        print("      + %s" % line.rstrip("\n"))


def check(repo, base, head, declarations_path):
    for ref in (base, head):
        git(repo, "rev-parse", "--verify", "--quiet", ref + "^{commit}")
    counts, reasons = load_declarations(declarations_path)
    failures = 0
    files = changed_files(repo, base, head)
    print("map check %s -> %s: %d changed gate file(s)" % (base, head, len(files)))
    for path, status, old_mode, new_mode in files:
        if status != "M":
            print("FAIL %s: gate file %s" % (path, {"A": "added", "D": "removed"}.get(status, "changed type")))
            failures += 1
            continue
        if old_mode != new_mode:
            print("FAIL %s: mode changed %s -> %s" % (path, old_mode, new_mode))
            failures += 1
        mapped, used = apply_map(read_blob(repo, base, path))
        rules = ", ".join("%s x%d" % (label, n) for label, n in sorted(used.items())) or "no rule applied"
        print("%s (%s)" % (path, rules))
        for ident, removed, added in differences(mapped, read_blob(repo, head, path)):
            key = (path, ident)
            if counts[key] > 0:
                counts[key] -= 1
                print("    declared %s: %s" % (ident, reasons[key].pop(0)))
            else:
                print("    FAIL undeclared %s" % ident)
                failures += 1
            show(removed, added)
    for (path, ident), left in sorted(counts.items()):
        if left:
            print("FAIL declaration matches nothing: %s %s" % (path, ident))
            failures += left
    # git grep exits 1 when it finds nothing.
    leftover = git(repo, "grep", "-n", "-I", "-i", "-e", OLD_NAME, head, "--", *GATE_PATHS, ok_codes=(0, 1))
    for line in leftover.decode("utf-8", "replace").splitlines():
        print("FAIL old name left: %s" % line)
        failures += 1
    print("FAIL: %d problem(s)" % failures if failures else "OK: every difference is the name map or declared")
    return 1 if failures else 0


def main(argv):
    parser = argparse.ArgumentParser(description="Map check of the gate rename.")
    parser.add_argument("--base", required=True, help="commit with the old names")
    parser.add_argument("--head", default="HEAD", help="commit to check (default: HEAD)")
    parser.add_argument("--repo", default=os.path.dirname(os.path.dirname(SCRIPT_DIR)))
    parser.add_argument("--declarations", default=os.path.join(SCRIPT_DIR, "gate-map-differences.json"))
    args = parser.parse_args(argv)
    try:
        return check(args.repo, args.base, args.head, args.declarations)
    except CheckError as err:
        print("map check: %s" % err)
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
