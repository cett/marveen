#!/usr/bin/env python3
"""Unit tests for scripts/brand-images.py.

Every case runs main() against a throwaway git repository and list file, so the real tree never influences the result.

Privacy: neutral fixture names only.
"""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest

_SCRIPT_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "brand-images.py",
)
_spec = importlib.util.spec_from_file_location("brand_images", _SCRIPT_PATH)
mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(mod)  # type: ignore[union-attr]


class RepoCase(unittest.TestCase):
    """A git repository with two recorded images and one text file."""

    def setUp(self):
        # A GIT_DIR inherited from a hook would point every git call at the real repository.
        saved = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(saved)))
        for key in [k for k in os.environ if k.startswith("GIT_")]:
            del os.environ[key]
        os.environ["GIT_CONFIG_GLOBAL"] = os.devnull
        os.environ["GIT_CONFIG_NOSYSTEM"] = "1"

        self.root = tempfile.mkdtemp(prefix="brand-images-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.list_path = os.path.join(self.root, "scripts", "images.json")
        subprocess.run(["git", "init", "-q", self.root], check=True)
        self.write("banner.png", b"one")
        self.write("web/icon.png", b"two")
        self.write("notes.txt", b"text")
        os.makedirs(os.path.join(self.root, "scripts"))
        self.add()
        code, out = self.run_main("--update")
        self.assertEqual(code, 0, out)
        self.add()

    def write(self, rel, data):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)

    def add(self):
        subprocess.run(["git", "-C", self.root, "add", "-A"], check=True)

    def run_main(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = mod.main(list(argv), root=self.root, list_path=self.list_path)
        return code, out.getvalue()

    def listed(self):
        with open(self.list_path, encoding="utf-8") as f:
            return json.load(f)["images"]


class Check(RepoCase):
    def test_recorded_tree_passes(self):
        code, out = self.run_main()
        self.assertEqual(code, 0, out)
        self.assertIn("OK brand images (2 images)", out)

    def test_new_untracked_image_fails(self):
        self.write("docs/shot.png", b"three")
        code, out = self.run_main()
        self.assertEqual(code, 1, out)
        self.assertIn("NEW docs/shot.png", out)
        self.assertIn("look whether it shows the old product name", out)

    def test_new_tracked_image_fails(self):
        self.write("docs/shot.png", b"three")
        self.add()
        code, out = self.run_main()
        self.assertEqual(code, 1, out)
        self.assertIn("NEW docs/shot.png", out)

    def test_changed_image_fails_and_the_untouched_one_is_not_named(self):
        self.write("banner.png", b"other picture")
        code, out = self.run_main()
        self.assertEqual(code, 1, out)
        self.assertIn("CHANGED banner.png", out)
        self.assertNotIn("web/icon.png", out)

    def test_every_extension_is_an_image_in_any_case(self):
        for i, ext in enumerate(mod.EXTENSIONS):
            self.write("e%d%s" % (i, ext.upper()), b"x")
        code, out = self.run_main()
        self.assertEqual(code, 1, out)
        for i, ext in enumerate(mod.EXTENSIONS):
            self.assertIn("NEW e%d%s" % (i, ext.upper()), out)

    def test_common_formats_are_covered(self):
        for ext in (".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".pdf", ".mp4"):
            self.assertIn(ext, mod.EXTENSIONS)

    def test_other_files_are_not_images(self):
        self.write("new.txt", b"x")
        self.write("png", b"x")
        self.write("a.png.md", b"x")
        code, out = self.run_main()
        self.assertEqual(code, 0, out)

    def test_ignored_image_is_not_read(self):
        self.write(".gitignore", b"scratch/\n")
        self.write("scratch/x.png", b"x")
        code, out = self.run_main()
        self.assertEqual(code, 0, out)

    def test_removed_image_passes_with_a_note(self):
        os.remove(os.path.join(self.root, "web/icon.png"))
        code, out = self.run_main()
        self.assertEqual(code, 0, out)
        self.assertIn("GONE web/icon.png", out)

    def test_renamed_image_is_new(self):
        os.rename(os.path.join(self.root, "web/icon.png"), os.path.join(self.root, "web/logo.png"))
        code, out = self.run_main()
        self.assertEqual(code, 1, out)
        self.assertIn("NEW web/logo.png", out)

    def test_symlink_retargeted_is_a_change(self):
        link = os.path.join(self.root, "link.png")
        os.symlink("banner.png", link)
        self.add()
        self.assertEqual(self.run_main("--update")[0], 0)
        os.remove(link)
        os.symlink("web/icon.png", link)
        code, out = self.run_main()
        self.assertEqual(code, 1, out)
        self.assertIn("CHANGED link.png", out)


class Update(RepoCase):
    def test_update_records_the_change(self):
        self.write("banner.png", b"other picture")
        before = self.listed()["banner.png"]
        self.assertEqual(self.run_main("--update")[0], 0)
        self.assertNotEqual(self.listed()["banner.png"], before)
        self.assertEqual(self.run_main()[0], 0)

    def test_update_leaves_out_untracked_images(self):
        self.write("scratch.png", b"x")
        code, out = self.run_main("--update")
        self.assertEqual(code, 0, out)
        self.assertIn("left out, not tracked", out)
        self.assertIn("scratch.png", out)
        self.assertEqual(sorted(self.listed()), ["banner.png", "web/icon.png"])
        self.assertEqual(self.run_main()[0], 1)


class Errors(RepoCase):
    def test_missing_list_is_not_a_pass(self):
        os.remove(self.list_path)
        self.assertEqual(self.run_main()[0], 2)

    def test_broken_list_is_not_a_pass(self):
        for text in ("not json", "[]", "{}", '{"images": []}', '{"images": {"banner.png": 1}}'):
            with open(self.list_path, "w", encoding="utf-8") as f:
                f.write(text)
            code, out = self.run_main()
            self.assertEqual(code, 2, "%s: %s" % (text, out))

    def test_unknown_argument(self):
        for argv in (("--report",), ("--update", "--force")):
            self.assertEqual(self.run_main(*argv)[0], 2)

    def test_not_a_repository_is_not_a_pass(self):
        shutil.rmtree(os.path.join(self.root, ".git"))
        os.environ["GIT_CEILING_DIRECTORIES"] = os.path.dirname(os.path.realpath(self.root))
        code, out = self.run_main()
        self.assertEqual(code, 2, out)


class RealTree(unittest.TestCase):
    """The list that ships has the shape the check reads. Whether it matches the tree is the CI step's job."""

    def test_shipped_list_is_readable_and_not_empty(self):
        self.assertIn("banner.png", mod.load_list(mod.LIST_PATH))


if __name__ == "__main__":
    unittest.main()
