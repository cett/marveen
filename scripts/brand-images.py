#!/usr/bin/env python3
"""Every image of the repository has been looked at for the old product name.

The brand ratchet (scripts/brand-ratchet.py) reads bytes, so it cannot see a name that is drawn in a picture. This
check keeps a list of the images with their SHA-256 (scripts/brand-images.json). A new or changed image fails until
somebody has opened it and recorded it.

It reads the tracked images plus the untracked ones that are not ignored, so that a new one is caught before the
commit; --update writes tracked images only, so that a local scratch file cannot get into the list.

An image that is listed but gone passes with a note.

Usage:
    python3 scripts/brand-images.py            # check (exit 1 on a new or changed image)
    python3 scripts/brand-images.py --update   # record the images as they are now: "I have looked at them"

Exit codes: 0 ok, 1 a new or changed image, 2 usage / IO / git error.
"""
import hashlib
import json
import os
import subprocess
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
LIST_PATH = os.path.join(SCRIPT_DIR, "brand-images.json")

# What can show a name to a reader: raster and vector images, and the video and document formats a README can carry.
EXTENSIONS = (".avif", ".bmp", ".gif", ".icns", ".ico", ".jpeg", ".jpg", ".mov", ".mp4", ".pdf", ".png", ".svg",
              ".tif", ".tiff", ".webm", ".webp")

UPDATE_CMD = "python3 scripts/brand-images.py --update"


class ImageListError(Exception):
    """The tree or the list could not be read: never a pass."""


def git(root, *args):
    try:
        return subprocess.run(["git", "-C", root, *args], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout
    except (OSError, subprocess.CalledProcessError) as err:
        raise ImageListError("git %s failed: %s" % (args[0], err))


def scan(root):
    """(hashes, untracked): SHA-256 per image path, and which of the paths are not tracked."""
    def paths(*args):
        return {os.fsdecode(p) for p in git(root, "ls-files", "-z", *args).split(b"\0") if p}
    untracked = paths("--others", "--exclude-standard")
    hashes = {}
    for rel in sorted(paths("--cached") | untracked):
        if not rel.lower().endswith(EXTENSIONS):
            continue
        path = os.path.join(root, rel)
        # Deleted but still in the index: there is no file to read.
        if not os.path.lexists(path):
            continue
        try:
            # A symlink is what git stores for it: its target path.
            if os.path.islink(path):
                data = os.fsencode(os.readlink(path))
            else:
                with open(path, "rb") as f:
                    data = f.read()
        except OSError as err:
            raise ImageListError("cannot read %s: %s" % (rel, err))
        hashes[rel] = hashlib.sha256(data).hexdigest()
    return hashes, untracked


def load_list(path):
    """The recorded {path: sha256}. A missing or broken list raises ImageListError."""
    try:
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError) as err:
        raise ImageListError("the image list is not readable: %s" % err)
    images = doc.get("images") if isinstance(doc, dict) else None
    if not (isinstance(images, dict) and all(isinstance(v, str) for v in images.values())):
        raise ImageListError("the image list has the wrong shape: it needs \"images\" (object of path: sha256)")
    return images


def write_list(path, images):
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"images": images}, f, indent=2, sort_keys=True, ensure_ascii=False)
        f.write("\n")


def main(argv, root=None, list_path=None):
    root = root or REPO_ROOT
    list_path = list_path or LIST_PATH
    if argv not in ([], ["--update"]):
        print("unknown argument: %s" % " ".join(argv))
        return 2
    try:
        hashes, untracked = scan(root)
        if argv:
            tracked = {rel: digest for rel, digest in hashes.items() if rel not in untracked}
            write_list(list_path, tracked)
            print("image list written: %d images" % len(tracked))
            left_out = sorted(set(hashes) & untracked)
            if left_out:
                print("left out, not tracked (git add them and run again if they belong to the change): %s"
                      % ", ".join(left_out))
            return 0
        listed = load_list(list_path)
    except (ImageListError, OSError) as err:
        print("brand images: %s" % err)
        return 2

    findings = ["%s %s" % ("CHANGED" if rel in listed else "NEW", rel)
                for rel, digest in sorted(hashes.items()) if listed.get(rel) != digest]
    for rel in sorted(set(listed) - set(hashes)):
        print("GONE %s (drop it from the list with: %s)" % (rel, UPDATE_CMD))
    if not findings:
        print("OK brand images (%d images)" % len(hashes))
        return 0
    print("\n".join(findings))
    print("FAIL: open each image above and look whether it shows the old product name, as text or as a logo.\n"
          "If it does not, record it (git add it first) and commit the list with the change:\n    %s" % UPDATE_CMD)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
