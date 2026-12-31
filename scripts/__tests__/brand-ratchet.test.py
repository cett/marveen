#!/usr/bin/env python3
"""Unit tests for scripts/brand-ratchet.py.

Every case runs main() against a throwaway git repository and baseline file, so the real tree never influences the
result. The searched words are taken from the script, so this file holds none of them.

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
    "brand-ratchet.py",
)
_spec = importlib.util.spec_from_file_location("brand_ratchet", _SCRIPT_PATH)
mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(mod)  # type: ignore[union-attr]

W1, W2 = mod.WORDS


class RepoCase(unittest.TestCase):
    """A git repository with a known baseline: a.txt has 2 mentions, dir/<W1>.txt has a word in its name."""

    def setUp(self):
        # A GIT_DIR inherited from a hook would point every git call at the real repository.
        saved = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(saved)))
        for key in [k for k in os.environ if k.startswith("GIT_")]:
            del os.environ[key]
        os.environ["GIT_CONFIG_GLOBAL"] = os.devnull
        os.environ["GIT_CONFIG_NOSYSTEM"] = "1"
        for who in ("AUTHOR", "COMMITTER"):
            os.environ["GIT_%s_NAME" % who] = "agent-a"
            os.environ["GIT_%s_EMAIL" % who] = "agent-a@example.invalid"

        self.root = tempfile.mkdtemp(prefix="brand-ratchet-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.baseline = os.path.join(self.root, "scripts", "baseline.json")
        subprocess.run(["git", "init", "-q", self.root], check=True)
        self.write("a.txt", "%s and %s\n" % (W1, W2))
        self.write("dir/%s.txt" % W1, "nothing here\n")
        self.write("clean.txt", "nothing here\n")
        os.makedirs(os.path.join(self.root, "scripts"))
        self.add()
        code, out = self.run_main("--update")
        self.assertEqual(code, 0, out)
        self.add()

    def write(self, rel, text):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

    def add(self):
        subprocess.run(["git", "-C", self.root, "add", "-A"], check=True)

    def commit(self):
        self.add()
        subprocess.run(["git", "-C", self.root, "commit", "-q", "-m", "state"], check=True)

    def remove(self, rel):
        os.remove(os.path.join(self.root, rel))

    def run_main(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = mod.main(list(argv), root=self.root, baseline_path=self.baseline)
        return code, out.getvalue()

    def read_baseline(self):
        with open(self.baseline, encoding="utf-8") as f:
            return json.load(f)

    def assert_fails(self, *expected):
        code, out = self.run_main()
        self.assertEqual(code, 1, out)
        for text in expected:
            self.assertIn(text, out)
        return out

    def assert_passes_with_note(self, *expected):
        code, out = self.run_main()
        self.assertEqual(code, 0, out)
        for text in ("note: fewer mentions", mod.UPDATE_CMD, "OK brand ratchet") + expected:
            self.assertIn(text, out)
        self.assertNotIn("--allow-increase", out)
        return out


class CheckTest(RepoCase):
    def test_the_unchanged_tree_passes_and_the_baseline_does_not_count_itself(self):
        self.assertEqual(self.read_baseline(), {"counts": {"a.txt": 2}, "names": ["dir/%s.txt" % W1]})
        code, out = self.run_main()
        self.assertEqual(code, 0, out)
        self.assertIn("OK brand ratchet (2 mentions in 1 files, 1 file names)", out)

    def test_a_mention_in_a_new_file_fails_and_names_the_one_command(self):
        self.write("new.txt", "see %s\n" % W1)
        self.add()
        out = self.assert_fails("MORE new.txt: baseline 0 -> now 1", mod.RAISE_CMD)
        self.assertNotIn("FEWER", out)

    def test_a_new_file_that_is_not_added_yet_is_seen(self):
        self.write("untracked.txt", W2)
        self.assert_fails("MORE untracked.txt")

    def test_an_ignored_file_is_not_read(self):
        self.write(".gitignore", "local/\n")
        self.write("local/x.txt", W1)
        code, out = self.run_main()
        self.assertEqual(code, 0, out)

    def test_a_higher_count_in_a_listed_file_fails(self):
        self.write("a.txt", "%s %s %s\n" % (W1, W1, W2))
        self.assert_fails("MORE a.txt: baseline 2 -> now 3")

    def test_the_match_ignores_case_and_counts_inside_identifiers(self):
        self.write("clean.txt", "%s_ROOT x%sx %s\n" % (W1.upper(), W1.capitalize(), W2.upper()))
        self.assert_fails("MORE clean.txt: baseline 0 -> now 3")

    def test_a_lower_count_passes_with_a_note_and_leaves_the_baseline_alone(self):
        before = self.read_baseline()
        self.write("a.txt", "%s\n" % W1)
        self.assert_passes_with_note("FEWER a.txt: baseline 2 -> now 1")
        self.assertEqual(self.read_baseline(), before)

    def test_a_deleted_listed_file_passes_with_a_note(self):
        self.remove("a.txt")
        self.assert_passes_with_note("FEWER a.txt: baseline 2 -> now 0")

    def test_moving_mentions_to_another_file_fails_although_the_total_is_equal(self):
        self.write("a.txt", "")
        self.write("clean.txt", "%s %s" % (W1, W2))
        self.assert_fails("FEWER a.txt", "MORE clean.txt", mod.RAISE_CMD)

    def test_a_new_file_name_with_a_word_fails_even_without_a_mention_inside(self):
        self.write("other/%s-unit.service" % W2.upper(), "")
        self.add()
        self.assert_fails("NEW FILE NAME other/%s-unit.service" % W2.upper())

    def test_a_removed_file_name_passes_with_a_note(self):
        self.remove("dir/%s.txt" % W1)
        self.assert_passes_with_note("GONE FILE NAME dir/%s.txt" % W1)

    def test_a_symlink_is_read_as_its_target_path(self):
        os.symlink("%s/target" % W1, os.path.join(self.root, "link"))
        self.assert_fails("MORE link: baseline 0 -> now 1")

    def test_a_binary_file_is_counted_too(self):
        with open(os.path.join(self.root, "blob.bin"), "wb") as f:
            f.write(b"\x00\xff" + W1.encode("ascii") + b"\x00")
        self.assert_fails("MORE blob.bin: baseline 0 -> now 1")


class UpdateTest(RepoCase):
    def test_update_locks_a_decrease_in(self):
        self.write("a.txt", "%s\n" % W1)
        code, out = self.run_main("--update")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.read_baseline()["counts"], {"a.txt": 1})
        code, out = self.run_main()
        self.assertEqual(code, 0, out)
        self.assertNotIn("note:", out)
        self.write("a.txt", "%s %s\n" % (W1, W2))
        self.assert_fails("MORE a.txt: baseline 1 -> now 2")

    def test_update_refuses_to_raise_and_leaves_the_baseline_alone(self):
        self.write("new.txt", W1)
        self.add()
        before = self.read_baseline()
        code, out = self.run_main("--update")
        self.assertEqual(code, 1, out)
        self.assertIn(mod.RAISE_CMD, out)
        self.assertEqual(self.read_baseline(), before)

    def test_update_refuses_a_new_file_name(self):
        self.write("%s.md" % W2, "")
        self.add()
        self.assertEqual(self.run_main("--update")[0], 1)

    def test_allow_increase_raises_and_prints_what_grew(self):
        self.write("new.txt", W1)
        self.write("a.txt", "%s %s %s" % (W1, W1, W2))
        self.add()
        code, out = self.run_main("--update", "--allow-increase")
        self.assertEqual(code, 0, out)
        self.assertIn("MORE a.txt: baseline 2 -> now 3", out)
        self.assertIn("MORE new.txt: baseline 0 -> now 1", out)
        self.assertEqual(self.read_baseline()["counts"], {"a.txt": 3, "new.txt": 1})
        self.assertEqual(self.run_main()[0], 0)


    def test_an_untracked_file_stays_out_of_the_baseline_and_is_named(self):
        self.write("scratch.txt", W1)
        self.write("%s-notes.md" % W2, "")
        before = self.read_baseline()
        code, out = self.run_main("--update", "--allow-increase")
        self.assertEqual(code, 0, out)
        self.assertIn("left out, not tracked", out)
        self.assertIn("scratch.txt", out)
        self.assertEqual(self.read_baseline(), before)
        self.assert_fails("MORE scratch.txt", "NEW FILE NAME %s-notes.md" % W2, "added with git add")
        self.add()
        self.assertEqual(self.run_main("--update", "--allow-increase")[0], 0)
        self.assertEqual(self.run_main()[0], 0)


class BrokenInputTest(RepoCase):
    def test_a_missing_baseline_is_not_a_pass(self):
        os.remove(self.baseline)
        code, out = self.run_main()
        self.assertEqual(code, 2, out)
        self.assertIn(mod.UPDATE_CMD, out)

    def test_a_conflicted_baseline_fails_and_is_regenerated_by_one_command(self):
        with open(self.baseline, "w", encoding="utf-8") as f:
            f.write("<<<<<<< ours\n{}\n=======\n{}\n>>>>>>> theirs\n")
        code, out = self.run_main()
        self.assertEqual(code, 2, out)
        self.assertIn(mod.RAISE_CMD, out)
        self.assertEqual(self.run_main("--update")[0], 1)
        code, out = self.run_main("--update", "--allow-increase")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.run_main()[0], 0)

    def test_regenerating_a_broken_baseline_prints_what_grew_since_the_last_commit(self):
        self.commit()
        self.write("new.txt", W1)
        self.add()
        with open(self.baseline, "w", encoding="utf-8") as f:
            f.write("<<<<<<< ours\n")
        code, out = self.run_main("--update", "--allow-increase")
        self.assertEqual(code, 0, out)
        self.assertIn("MORE new.txt: baseline 0 -> now 1", out)
        self.assertNotIn("MORE a.txt", out)

    def test_deleting_the_baseline_does_not_let_a_plain_update_raise_it(self):
        self.commit()
        self.write("new.txt", W1)
        self.add()
        os.remove(self.baseline)
        code, out = self.run_main("--update")
        self.assertEqual(code, 1, out)
        self.assertIn("MORE new.txt", out)
        self.assertFalse(os.path.exists(self.baseline))

    def test_a_baseline_of_the_wrong_shape_is_not_a_pass(self):
        for text in ("[]", "{}", '{"counts": {"a.txt": "2"}, "names": []}', '{"counts": {}, "names": {}}'):
            with open(self.baseline, "w", encoding="utf-8") as f:
                f.write(text)
            self.assertEqual(self.run_main()[0], 2, text)

    def test_outside_a_git_repository_is_not_a_pass(self):
        shutil.rmtree(os.path.join(self.root, ".git"))
        os.environ["GIT_CEILING_DIRECTORIES"] = os.path.dirname(os.path.realpath(self.root))
        code, out = self.run_main()
        self.assertEqual(code, 2, out)
        self.assertIn("git ls-files failed", out)

    def test_a_mistyped_argument_is_refused(self):
        self.assertEqual(self.run_main("--udpate")[0], 2)


if __name__ == "__main__":
    unittest.main()
