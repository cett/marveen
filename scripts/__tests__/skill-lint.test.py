#!/usr/bin/env python3
"""Unit tests for scripts/skill-lint.py: missing files (R1), bad names (R2), placeholder names (R3).

Every rule has a bad and a good case. Fixtures are temporary skill folders with neutral names (skill-a, skill-b);
the default roots are replaced by --root or by a patched default_roots(), so the real home is never read.

Privacy: neutral fixture names only.
"""
import importlib.util
import io
import os
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

_SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_SCRIPT = os.path.join(_SCRIPTS, "skill-lint.py")
_spec = importlib.util.spec_from_file_location("skill_lint", _SCRIPT)
mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
sys.modules[_spec.name] = mod  # dataclasses look the module up by name while it loads
_spec.loader.exec_module(mod)  # type: ignore[union-attr]


def skill_md(name, body="", description="Does a thing."):
    """A SKILL.md with a frontmatter; name=None leaves the name line out, name=\"\" leaves it empty."""
    head = ["---"]
    if name is not None:
        head.append(f"name: {name}")
    head.append(f"description: {description}")
    head.append("---")
    return "\n".join(head) + "\n" + body


class Tree:
    """A temporary skills root: write(folder, text, extra_files) builds one skill folder."""

    def __init__(self):
        self.root = tempfile.mkdtemp(prefix="skill-lint-")

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def write(self, folder, text, files=()):
        base = os.path.join(self.root, folder)
        os.makedirs(base, exist_ok=True)
        with open(os.path.join(base, "SKILL.md"), "w", encoding="utf-8") as fh:
            fh.write(text)
        for rel in files:
            path = os.path.join(base, rel)
            if rel.endswith("/"):
                os.makedirs(path, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "w", encoding="utf-8").close()
        return base

    def scan(self, folder):
        return mod.scan_skill(os.path.join(self.root, folder))

    def rules(self, folder):
        return [(f.rule, f.line) for f in self.scan(folder)]


class FrontmatterName(unittest.TestCase):
    def setUp(self):
        self.tree = Tree()

    def tearDown(self):
        self.tree.close()

    def test_a_matching_name_is_clean(self):
        self.tree.write("skill-a", skill_md("skill-a"))
        self.assertEqual(self.tree.rules("skill-a"), [])

    def test_a_quoted_matching_name_is_clean(self):
        self.tree.write("skill-a", skill_md('"skill-a"'))
        self.assertEqual(self.tree.rules("skill-a"), [])

    def test_a_missing_name_field_is_r2(self):
        self.tree.write("skill-a", skill_md(None))
        self.assertEqual(self.tree.rules("skill-a"), [("R2", 1)])

    def test_an_empty_name_is_r2(self):
        self.tree.write("skill-a", skill_md(""))
        self.assertEqual([r for r, _ in self.tree.rules("skill-a")], ["R2"])

    def test_no_frontmatter_at_all_is_r2(self):
        self.tree.write("skill-a", "# Skill a\n\nNo frontmatter here.\n")
        self.assertEqual([r for r, _ in self.tree.rules("skill-a")], ["R2"])

    def test_an_unclosed_frontmatter_is_r2(self):
        self.tree.write("skill-a", "---\nname: skill-a\nno closing line\n")
        self.assertEqual([r for r, _ in self.tree.rules("skill-a")], ["R2"])

    def test_a_name_that_differs_from_the_folder_is_r2_on_its_line(self):
        self.tree.write("skill-a", skill_md("skill-b"))
        findings = self.tree.scan("skill-a")
        self.assertEqual([(f.rule, f.line) for f in findings], [("R2", 2)])
        self.assertIn("'skill-b'", findings[0].message)

    def test_an_indented_name_line_is_not_the_top_level_field(self):
        text = "---\nmeta:\n  name: skill-a\ndescription: x\n---\n"
        self.tree.write("skill-a", text)
        self.assertEqual([r for r, _ in self.tree.rules("skill-a")], ["R2"])


class PlaceholderName(unittest.TestCase):
    def setUp(self):
        self.tree = Tree()

    def tearDown(self):
        self.tree.close()

    def test_a_placeholder_in_the_name_is_r3_and_not_also_r2(self):
        self.tree.write("skill-a", skill_md("<OWNER>-skill-a"))
        findings = self.tree.scan("skill-a")
        self.assertEqual([f.rule for f in findings], ["R3"])
        self.assertIn("placeholder", findings[0].message)

    def test_a_placeholder_in_the_description_is_not_reported(self):
        self.tree.write("skill-a", skill_md("skill-a", description="Use it for <OWNER> tasks."))
        self.assertEqual(self.tree.rules("skill-a"), [])

    def test_a_placeholder_in_the_body_is_not_reported(self):
        self.tree.write("skill-a", skill_md("skill-a", body="Ask <OWNER> first.\n"))
        self.assertEqual(self.tree.rules("skill-a"), [])


class MissingFiles(unittest.TestCase):
    def setUp(self):
        self.tree = Tree()

    def tearDown(self):
        self.tree.close()

    def test_a_missing_markdown_link_into_the_skill_is_r1(self):
        self.tree.write("skill-a", skill_md("skill-a", body="See [the guide](docx-js.md).\n"))
        self.assertEqual(self.tree.rules("skill-a"), [("R1", 5)])

    def test_an_existing_markdown_link_is_clean(self):
        self.tree.write("skill-a", skill_md("skill-a", body="See [the guide](references/a.md).\n"), ["references/a.md"])
        self.assertEqual(self.tree.rules("skill-a"), [])

    def test_a_link_with_an_anchor_or_a_query_is_checked_on_the_file_part(self):
        self.tree.write("skill-a", skill_md("skill-a", body="[x](ok.md#part) [y](gone.md?v=1)\n"), ["ok.md"])
        self.assertEqual([r for r, _ in self.tree.rules("skill-a")], ["R1"])

    def test_an_anchor_only_url_mailto_and_absolute_links_are_ignored(self):
        body = "[a](#top) [b](https://example.com/x.md) [c](mailto:x@example.com) [d](/abs/path.md)\n"
        self.tree.write("skill-a", skill_md("skill-a", body=body))
        self.assertEqual(self.tree.rules("skill-a"), [])

    def test_a_link_that_leaves_the_skill_folder_is_ignored(self):
        self.tree.write("skill-a", skill_md("skill-a", body="[up](../skill-b/SKILL.md)\n"))
        self.assertEqual(self.tree.rules("skill-a"), [])

    def test_a_missing_scripts_path_in_plain_text_is_r1(self):
        self.tree.write("skill-a", skill_md("skill-a", body="Run `python3 scripts/run.py` first.\n"))
        findings = self.tree.scan("skill-a")
        self.assertEqual([(f.rule, f.line) for f in findings], [("R1", 5)])
        self.assertIn("scripts/run.py", findings[0].message)

    def test_an_existing_scripts_path_is_clean(self):
        self.tree.write("skill-a", skill_md("skill-a", body="Run `scripts/run.py`.\n"), ["scripts/run.py"])
        self.assertEqual(self.tree.rules("skill-a"), [])

    def test_a_missing_references_and_assets_path_is_r1(self):
        self.tree.write("skill-a", skill_md("skill-a", body="See references/x.md and assets/logo.png\n"))
        self.assertEqual([r for r, _ in self.tree.rules("skill-a")], ["R1", "R1"])

    def test_a_trailing_full_stop_is_not_part_of_the_path(self):
        self.tree.write("skill-a", skill_md("skill-a", body="Details in references/a.md.\n"), ["references/a.md"])
        self.assertEqual(self.tree.rules("skill-a"), [])

    def test_a_directory_mention_checks_for_the_folder(self):
        self.tree.write("skill-a", skill_md("skill-a", body="Put it in assets/ and scripts/\n"))
        self.assertEqual([r for r, _ in self.tree.rules("skill-a")], ["R1", "R1"])
        self.tree.write("skill-b", skill_md("skill-b", body="Put it in assets/\n"), ["assets/"])
        self.assertEqual(self.tree.rules("skill-b"), [])

    def test_globs_and_templates_are_not_paths(self):
        body = "Run scripts/*.py, open references/<name>.md, read $D/scripts/x.py and ~/scripts/y.sh\n"
        self.tree.write("skill-a", skill_md("skill-a", body=body))
        self.assertEqual(self.tree.rules("skill-a"), [])

    def test_a_longer_word_or_a_url_containing_the_folder_name_is_not_a_path(self):
        body = "myscripts/x.py and https://example.com/scripts/x.py and foo-references/a.md\n"
        self.tree.write("skill-a", skill_md("skill-a", body=body))
        self.assertEqual(self.tree.rules("skill-a"), [])

    def test_the_same_path_twice_on_one_line_is_one_finding(self):
        self.tree.write("skill-a", skill_md("skill-a", body="scripts/x.py then scripts/x.py again\n"))
        self.assertEqual(self.tree.rules("skill-a"), [("R1", 5)])

    def test_a_path_is_read_from_the_skill_folder_not_from_the_parent(self):
        # the file exists in the root next to the skill folder, not inside the skill folder: still R1
        self.tree.write("skill-a", skill_md("skill-a", body="Run scripts/run.py\n"))
        self.tree.write("skill-b", skill_md("skill-b"), ["scripts/run.py"])
        os.rename(os.path.join(self.tree.root, "skill-b", "scripts"), os.path.join(self.tree.root, "scripts"))
        self.assertEqual([r for r, _ in self.tree.rules("skill-a")], ["R1"])

    def test_a_path_in_a_code_block_is_checked_too(self):
        body = "```bash\npython3 scripts/missing.py\n```\n"
        self.tree.write("skill-a", skill_md("skill-a", body=body))
        self.assertEqual([r for r, _ in self.tree.rules("skill-a")], ["R1"])


class Scan(unittest.TestCase):
    """The folders and the whole run: main() with --root, exit codes, the stdout list and the stderr line."""

    def setUp(self):
        self.tree = Tree()

    def tearDown(self):
        self.tree.close()

    def run_main(self, *extra):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = mod.main(["--root", self.tree.root, *extra])
        return code, out.getvalue(), err.getvalue()

    def test_a_clean_tree_exits_zero_and_says_so(self):
        self.tree.write("skill-a", skill_md("skill-a"))
        code, out, err = self.run_main()
        self.assertEqual(code, mod.EXIT_CLEAN)
        self.assertIn("skill-lint: 0 finding(s) in 0 of 1 skill(s)", out)
        self.assertEqual(err, "")

    def test_findings_exit_42_with_the_full_list_on_stdout(self):
        self.tree.write("skill-a", skill_md("skill-a", body="scripts/x.py\n"))
        self.tree.write("skill-b", skill_md("skill-c"))
        code, out, _ = self.run_main()
        self.assertEqual(code, mod.EXIT_FINDINGS)
        self.assertIn("R1 ", out)
        self.assertIn("R2 ", out)
        self.assertIn("skill-lint: 2 finding(s) in 2 of 2 skill(s)", out)

    def test_stderr_is_one_compact_line_with_the_skill_name_within_the_limit(self):
        self.tree.write("skill-a", skill_md("skill-a", body="scripts/x.py\n"))
        code, _, err = self.run_main()
        self.assertEqual(code, mod.EXIT_FINDINGS)
        self.assertEqual(len(err.splitlines()), 1)
        self.assertLessEqual(len(err.splitlines()[0]), mod.ALERT_MAX_CHARS)
        self.assertIn("skill-a:5", err)

    def test_the_stderr_line_keeps_the_first_findings_when_there_are_many(self):
        for i in range(40):
            self.tree.write(f"skill-{i:02d}", skill_md(f"skill-{i:02d}", body="scripts/missing-file.py\n"))
        code, out, err = self.run_main()
        line = err.splitlines()[0]
        self.assertEqual(code, mod.EXIT_FINDINGS)
        self.assertLessEqual(len(line), mod.ALERT_MAX_CHARS)
        self.assertTrue(line.endswith("..."))
        self.assertIn("skill-00:5", line)
        self.assertIn("skill-lint: 40 finding(s) in 40 of 40 skill(s)", out)

    def test_a_folder_without_skill_md_and_a_hidden_folder_are_not_skills(self):
        os.makedirs(os.path.join(self.tree.root, "not-a-skill"))
        self.tree.write(".hidden", skill_md("wrong"))
        self.tree.write("skill-a", skill_md("skill-a"))
        code, out, _ = self.run_main()
        self.assertEqual(code, mod.EXIT_CLEAN)
        self.assertIn("0 of 1 skill(s)", out)

    def test_a_root_given_explicitly_is_the_only_root_scanned(self):
        self.tree.write("skill-a", skill_md("skill-a"))
        _, out, _ = self.run_main()
        self.assertEqual(out.count("root: "), 1)
        self.assertNotIn(os.path.expanduser("~"), out)

    def test_a_missing_explicit_root_exits_2(self):
        out, errs = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(errs):
            code = mod.main(["--root", os.path.join(self.tree.root, "nope")])
        self.assertEqual(code, mod.EXIT_ERROR)
        self.assertIn("cannot read", errs.getvalue())

    def test_a_skill_md_that_is_not_utf8_exits_2(self):
        folder = os.path.join(self.tree.root, "skill-a")
        os.makedirs(folder)
        with open(os.path.join(folder, "SKILL.md"), "wb") as fh:
            fh.write(b"---\nname: skill-a\n---\n\xff\xfe bad\n")
        code, _, err = self.run_main()
        self.assertEqual(code, mod.EXIT_ERROR)
        self.assertIn("cannot read", err)

    def test_a_default_root_that_does_not_exist_is_skipped_not_an_error(self):
        missing = os.path.join(self.tree.root, "no-such-root")
        self.tree.write("skill-a", skill_md("skill-a"))
        out, err = io.StringIO(), io.StringIO()
        with patch.object(mod, "default_roots", return_value=[missing, self.tree.root]):
            with redirect_stdout(out), redirect_stderr(err):
                code = mod.main([])
        self.assertEqual(code, mod.EXIT_CLEAN)
        self.assertIn("skipped (no folder): " + missing, out.getvalue())

    def test_the_same_root_twice_is_scanned_once(self):
        self.tree.write("skill-a", skill_md("skill-a"))
        _, out, _ = self.run_main("--root", self.tree.root)
        self.assertEqual(out.count("root: "), 1)
        self.assertIn("0 of 1 skill(s)", out)


class CompactLine(unittest.TestCase):
    def test_a_folder_name_with_a_newline_does_not_split_the_line(self):
        finding = mod.Finding("R2", "skill\nb", "/x/skill\nb", "/x/skill\nb/SKILL.md", 2, "name 'z' differs")
        line = mod.compact([finding], 1)
        self.assertNotIn("\n", line)
        self.assertIn("skill b:2", line)


if __name__ == "__main__":
    unittest.main()
