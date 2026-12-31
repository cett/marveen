#!/usr/bin/env python3
"""Ratchet: mentions of the old product name (and the upstream handle) may only go down.

The product is being renamed. This freezes where the old words (WORDS, case-insensitive) still stand, so that no
new mention appears while they are removed step by step. Every file of the repository is read (tracked, plus
untracked files that are not ignored), as bytes; the path of each file is checked too.

It fails when, against scripts/brand-ratchet-baseline.json:
  - a file that is not listed has a mention, or a listed file has MORE of them;
  - a file that is not listed has one of the words in its path;
  - a listed file has FEWER mentions (or is gone) and the baseline was not updated, so that the room it freed
    cannot be filled again later.

The baseline holds the paths of the files that carry the name, so it is the one file that is not counted.

Usage:
    python3 scripts/brand-ratchet.py            # check (exit 1 on any difference)
    python3 scripts/brand-ratchet.py --report   # list the counts
    python3 scripts/brand-ratchet.py --update   # rewrite the baseline (refuses to raise it)
    python3 scripts/brand-ratchet.py --update --allow-increase

Exit codes: 0 ok, 1 the tree differs from the baseline, 2 usage / IO / git error.
"""
import json
import os
import re
import subprocess
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
BASELINE_PATH = os.path.join(SCRIPT_DIR, "brand-ratchet-baseline.json")

WORDS = ("marveen", "szotasz")
TEXT_RE = re.compile("|".join(WORDS), re.IGNORECASE)
BYTES_RE = re.compile("|".join(WORDS).encode("ascii"), re.IGNORECASE)

UPDATE_CMD = "python3 scripts/brand-ratchet.py --update"
RAISE_CMD = UPDATE_CMD + " --allow-increase"


class RatchetError(Exception):
    """The tree could not be read: never a pass."""


def list_files(root):
    """Tracked files plus untracked ones that are not ignored, as paths relative to root."""
    try:
        out = subprocess.run(
            ["git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ).stdout
    except (OSError, subprocess.CalledProcessError) as err:
        raise RatchetError("git ls-files failed: %s" % err)
    return sorted({os.fsdecode(p) for p in out.split(b"\0") if p})


def read_content(path):
    """The bytes git would store: a symlink is its target, not the file it points to."""
    if os.path.islink(path):
        return os.fsencode(os.readlink(path))
    with open(path, "rb") as f:
        return f.read()


def scan(root, skip=()):
    """(counts, names): mentions per file (only files with one), and the files with a word in their path."""
    counts, names = {}, []
    for rel in list_files(root):
        if rel in skip:
            continue
        path = os.path.join(root, rel)
        # Deleted but still in the index, or a submodule directory: there is no file to read.
        if not os.path.lexists(path) or (os.path.isdir(path) and not os.path.islink(path)):
            continue
        try:
            data = read_content(path)
        except OSError as err:
            raise RatchetError("cannot read %s: %s" % (rel, err))
        n = len(BYTES_RE.findall(data))
        if n:
            counts[rel] = n
        if TEXT_RE.search(rel):
            names.append(rel)
    return counts, names


def load_baseline(path):
    """(counts, names), or None when there is no baseline file. A broken one raises RatchetError."""
    try:
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as err:
        raise RatchetError("baseline is not readable JSON: %s" % err)
    counts = doc.get("counts") if isinstance(doc, dict) else None
    names = doc.get("names") if isinstance(doc, dict) else None
    if not (isinstance(counts, dict) and all(type(v) is int for v in counts.values()) and isinstance(names, list)
            and all(isinstance(v, str) for v in names)):
        raise RatchetError("baseline has the wrong shape: it needs \"counts\" (object) and \"names\" (list)")
    return counts, names


def write_baseline(path, counts, names):
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"counts": counts, "names": sorted(names)}, f, indent=2, sort_keys=True, ensure_ascii=False)
        f.write("\n")


def diff(baseline, current):
    """(raised, lowered) lines describing how the tree differs from the baseline."""
    (base_counts, base_names), (counts, names) = baseline, current
    raised, lowered = [], []
    for rel in sorted(set(base_counts) | set(counts)):
        was, now = base_counts.get(rel, 0), counts.get(rel, 0)
        if now > was:
            raised.append("MORE %s: baseline %d -> now %d" % (rel, was, now))
        elif now < was:
            lowered.append("FEWER %s: baseline %d -> now %d" % (rel, was, now))
    raised += ["NEW FILE NAME %s" % rel for rel in sorted(set(names) - set(base_names))]
    lowered += ["GONE FILE NAME %s" % rel for rel in sorted(set(base_names) - set(names))]
    return raised, lowered


def main(argv, root=None, baseline_path=None):
    root = root or REPO_ROOT
    baseline_path = baseline_path or BASELINE_PATH
    unknown = [a for a in argv if a not in ("--report", "--update", "--allow-increase")]
    if unknown:
        print("unknown argument: %s" % " ".join(unknown))
        return 2
    update, allow = "--update" in argv, "--allow-increase" in argv
    skip = {os.path.relpath(baseline_path, root).replace(os.sep, "/")}
    try:
        current = scan(root, skip)
    except RatchetError as err:
        print("brand ratchet: %s" % err)
        return 2
    counts, names = current
    total = "%d mentions in %d files, %d file names" % (sum(counts.values()), len(counts), len(names))

    if "--report" in argv:
        for rel, n in sorted(counts.items()):
            print("%5d %s" % (n, rel))
        for rel in names:
            print(" name %s" % rel)
        print("total: %s" % total)
        return 0

    try:
        baseline = load_baseline(baseline_path)
    except RatchetError as err:
        # A merge conflict in the baseline lands here. Rewriting it could hide new mentions, so it takes the flag.
        if not (update and allow):
            print("brand ratchet: %s\nRegenerate it with one command:\n    %s" % (err, RAISE_CMD))
            return 1 if update else 2
        baseline = None

    if update:
        if baseline is not None and not allow:
            raised, _ = diff(baseline, current)
            if raised:
                print("\n".join(raised))
                print("refusing to raise the baseline. If these mentions have to stay:\n    %s" % RAISE_CMD)
                return 1
        write_baseline(baseline_path, counts, names)
        print("baseline written: %s" % total)
        return 0

    if baseline is None:
        print("brand ratchet: no baseline. Create it with:\n    %s" % UPDATE_CMD)
        return 2
    raised, lowered = diff(baseline, current)
    if not raised and not lowered:
        print("OK brand ratchet (%s)" % total)
        return 0
    print("\n".join(raised + lowered))
    if raised:
        print("FAIL: a new mention of the old product name. Write the text without it (\"the system\", \"the dashboard\").\n"
              "If it has to stay (a real identifier, or it came in with a merge of develop), update the baseline with one\n"
              "command and say why in the PR:\n    %s" % RAISE_CMD)
    else:
        print("FAIL: there are fewer mentions than the baseline allows. Lock that in with one command and commit the\n"
              "result:\n    %s" % UPDATE_CMD)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
