#!/usr/bin/env python3
"""Unit tests for scripts/skill-lint.py: the DB is the source, the disk is a mirror.

The API is replaced by a FakeApi (skills, files, main_agent) or the wrapper call is mocked; no live server is called.
Every rule has a bad and a good case. The disk is a temporary install tree and a temporary home.

Privacy: neutral fixture names only (skill-a, skill-b, agent-a, main-agent).
"""
import importlib.util
import io
import json
import os
import shutil
import subprocess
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

HEADER = "<!-- GENERATED from the skills DB (skill skill-a). Edit it in the dashboard -->"


def skill_md(name, body="", description="Does a thing."):
    """SKILL.md text: frontmatter, then the body. name=None leaves the name line out, name=\"\" leaves it empty."""
    head = ["---"]
    if name is not None:
        head.append(f"name: {name}")
    head.append(f"description: {description}")
    head.append("---")
    return "\n".join(head) + "\n" + body


def row(sid, content=None, file_present=None, status="live", name=None):
    return {
        "id": sid,
        "name": name if name is not None else sid.split("/")[-1],
        "content": content if content is not None else skill_md(sid.split("/")[-1]),
        "file_present": file_present,
        "status": status,
    }


class FakeApi:
    """Stands in for mod.SkillApi: answers from memory, records the calls, fails on request."""

    def __init__(self, rows, files=None, main=None, fail=()):
        self.rows = rows
        self.files_map = files or {}
        self.main = main
        self.fail = set(fail)
        self.calls = []

    def skills(self):
        self.calls.append(("skills",))
        if "skills" in self.fail:
            raise mod.ApiError("the API wrapper exited with 3")
        return self.rows

    def files(self, sid):
        self.calls.append(("files", sid))
        if "files" in self.fail:
            raise mod.ApiError("the API wrapper exited with 3")
        return self.files_map.get(sid, [])

    def main_agent(self):
        self.calls.append(("settings",))
        return self.main


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="skill-lint-")
        self.install = os.path.join(self.tmp, "install")
        self.home = os.path.join(self.tmp, "home")
        os.makedirs(self.install)
        os.makedirs(self.home)
        self.patch_home = patch.object(mod, "home_dir", return_value=self.home)
        self.patch_home.start()

    def tearDown(self):
        self.patch_home.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write(self, path, text):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)

    def run_main(self, client, *extra):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = mod.main(["--install", self.install, *extra], client=client)
        return code, out.getvalue(), err.getvalue()


class StripHeader(unittest.TestCase):
    def test_the_header_line_after_the_frontmatter_is_taken_out(self):
        text = "---\nname: skill-a\n---\n" + HEADER + "\nbody\n"
        self.assertEqual(mod.strip_generated_header(text), "---\nname: skill-a\n---\nbody\n")

    def test_a_header_at_the_end_of_the_file_takes_its_newline_too(self):
        text = "---\nname: skill-a\n---\nbody\n" + HEADER
        self.assertEqual(mod.strip_generated_header(text), "---\nname: skill-a\n---\nbody")

    def test_a_text_without_the_header_is_unchanged(self):
        text = "---\nname: skill-a\n---\nbody\n"
        self.assertEqual(mod.strip_generated_header(text), text)

    def test_a_crlf_file_keeps_its_own_line_ends(self):
        text = "---\r\nname: skill-a\r\n---\r\n" + HEADER + "\r\nbody\r\n"
        self.assertEqual(mod.strip_generated_header(text), "---\r\nname: skill-a\r\n---\r\nbody\r\n")


class ContentRules(unittest.TestCase):
    """lint_content on one DB row; the file list is given, nothing is read from disk."""

    def lint(self, text, files=(), name="skill-a"):
        return mod.lint_content("global/skill-a", name, text, lambda: list(files))

    def rules(self, text, files=(), name="skill-a"):
        return [(f.rule, f.line) for f in self.lint(text, files, name)]

    # R2
    def test_a_matching_name_is_clean(self):
        self.assertEqual(self.rules(skill_md("skill-a")), [])

    def test_a_quoted_matching_name_is_clean(self):
        self.assertEqual(self.rules(skill_md('"skill-a"')), [])

    def test_a_missing_name_field_is_r2_on_the_frontmatter(self):
        self.assertEqual(self.rules(skill_md(None)), [("R2", 1)])

    def test_an_empty_name_is_r2(self):
        self.assertEqual([r for r, _ in self.rules(skill_md(""))], ["R2"])

    def test_no_frontmatter_is_r2(self):
        self.assertEqual([r for r, _ in self.rules("# Skill a\n\nNo frontmatter.\n")], ["R2"])

    def test_an_unclosed_frontmatter_is_r2(self):
        self.assertEqual([r for r, _ in self.rules("---\nname: skill-a\nno closing line\n")], ["R2"])

    def test_a_name_that_differs_from_the_row_name_is_r2_on_its_line(self):
        findings = self.lint(skill_md("skill-b"))
        self.assertEqual([(f.rule, f.line) for f in findings], [("R2", 2)])
        self.assertIn("'skill-b'", findings[0].message)

    def test_an_indented_name_line_is_not_the_top_level_field(self):
        self.assertEqual([r for r, _ in self.rules("---\nmeta:\n  name: skill-a\ndescription: x\n---\n")], ["R2"])

    # R3
    def test_a_placeholder_in_the_name_is_r3_and_not_also_r2(self):
        findings = self.lint(skill_md("<OWNER>-skill-a"), name="<OWNER>-skill-a")
        self.assertEqual([f.rule for f in findings], ["R3"])
        self.assertIn("placeholder", findings[0].message)

    def test_a_placeholder_in_the_description_or_the_body_is_not_reported(self):
        text = skill_md("skill-a", body="Ask <OWNER> first.\n", description="For <OWNER> tasks.")
        self.assertEqual(self.rules(text), [])

    # R1, against the file list
    def test_a_link_to_a_listed_file_is_clean(self):
        self.assertEqual(self.rules(skill_md("skill-a", body="See [a](references/a.md).\n"), ["references/a.md"]), [])

    def test_a_link_to_a_file_not_in_the_list_is_r1(self):
        self.assertEqual(self.rules(skill_md("skill-a", body="See [a](docx-js.md).\n")), [("R1", 5)])

    def test_the_anchor_and_the_query_are_dropped_before_the_check(self):
        text = skill_md("skill-a", body="[x](ok.md#part) [y](gone.md?v=1)\n")
        self.assertEqual([r for r, _ in self.rules(text, ["ok.md"])], ["R1"])

    def test_an_anchor_url_mailto_or_absolute_link_is_ignored(self):
        body = "[a](#top) [b](https://example.com/x.md) [c](mailto:x@example.com) [d](/abs/p.md)\n"
        self.assertEqual(self.rules(skill_md("skill-a", body=body)), [])

    def test_a_link_that_leaves_the_skill_is_ignored(self):
        self.assertEqual(self.rules(skill_md("skill-a", body="[up](../skill-b/SKILL.md)\n")), [])

    def test_a_dot_slash_link_is_normalised(self):
        self.assertEqual(self.rules(skill_md("skill-a", body="[r](./reference/x.md)\n"), ["reference/x.md"]), [])

    def test_a_scripts_path_in_plain_text_is_checked_against_the_list(self):
        self.assertEqual(self.rules(skill_md("skill-a", body="Run `python3 scripts/run.py`.\n")), [("R1", 5)])
        self.assertEqual(self.rules(skill_md("skill-a", body="Run `scripts/run.py`.\n"), ["scripts/run.py"]), [])

    def test_a_directory_reference_is_clean_when_a_listed_file_sits_under_it(self):
        self.assertEqual(self.rules(skill_md("skill-a", body="Put it in assets/img/\n"), ["assets/img/logo.png"]), [])
        self.assertEqual([r for r, _ in self.rules(skill_md("skill-a", body="Put it in assets/img/\n"))], ["R1"])

    def test_a_bare_folder_name_is_not_a_finding_and_the_list_is_not_fetched(self):
        def boom():
            raise AssertionError("a bare folder name must not fetch the file list")

        body = "Put it in assets/, the scripts/ folder and references/.\n"
        self.assertEqual(mod.lint_content("global/skill-a", "skill-a", skill_md("skill-a", body=body), boom), [])

    def test_a_template_link_target_is_not_a_finding(self):
        body = "[a](url) [b]([name]) [c](<file>) [d]({x}) [e](URL)\n"
        self.assertEqual(self.rules(skill_md("skill-a", body=body)), [])

    def test_a_plain_path_that_exists_relative_to_the_repository_is_not_a_finding(self):
        body = "Run `scripts/agent-api.sh` and scripts/hooks/x.py.\n"
        only_repo = lambda rel: rel in ("scripts/agent-api.sh", "scripts/hooks/x.py")
        self.assertEqual(mod.lint_content("global/skill-a", "skill-a", skill_md("skill-a", body=body), lambda: [], only_repo), [])
        self.assertEqual([r for r, _ in self.rules(skill_md("skill-a", body=body))], ["R1", "R1"])

    def test_a_markdown_link_to_a_repository_file_is_still_a_finding(self):
        # the link is resolved from the skill folder, so the repository does not satisfy it
        body = "See [the hook](scripts/hooks/x.py).\n"
        only_repo = lambda rel: rel == "scripts/hooks/x.py"
        findings = mod.lint_content("global/skill-a", "skill-a", skill_md("skill-a", body=body), lambda: [], only_repo)
        self.assertEqual([(f.rule, f.line) for f in findings], [("R1", 5)])

    def test_a_missing_companion_readme_link_is_a_finding_even_if_the_repository_has_the_name(self):
        body = "Read [the readme](README.md).\n"
        findings = mod.lint_content("global/skill-a", "skill-a", skill_md("skill-a", body=body), lambda: [], lambda rel: rel == "README.md")
        self.assertEqual([(f.rule, f.line) for f in findings], [("R1", 5)])

    def test_globs_templates_and_variables_are_not_paths(self):
        body = "Run scripts/*.py, open references/<name>.md, read $D/scripts/x.py and ~/scripts/y.sh\n"
        self.assertEqual(self.rules(skill_md("skill-a", body=body)), [])

    def test_a_longer_word_or_a_url_with_the_folder_name_is_not_a_path(self):
        body = "myscripts/x.py and https://example.com/scripts/x.py and foo-references/a.md\n"
        self.assertEqual(self.rules(skill_md("skill-a", body=body)), [])

    def test_a_dot_slash_scripts_path_is_checked_against_the_list(self):
        self.assertEqual(self.rules(skill_md("skill-a", body="Run ./scripts/run.py.\n")), [("R1", 5)])
        self.assertEqual(self.rules(skill_md("skill-a", body="Run ./scripts/run.py.\n"), ["scripts/run.py"]), [])

    def test_a_parent_variable_or_url_with_a_dot_slash_in_front_of_scripts_is_not_a_path(self):
        body = "Read ../scripts/x.py, https://example.com/./scripts/x.py and $D/./scripts/x.py\n"
        self.assertEqual(self.rules(skill_md("skill-a", body=body)), [])

    def test_the_same_path_twice_on_one_line_is_one_finding(self):
        self.assertEqual(self.rules(skill_md("skill-a", body="scripts/x.py then scripts/x.py\n")), [("R1", 5)])

    def test_a_trailing_full_stop_is_not_part_of_the_path(self):
        self.assertEqual(self.rules(skill_md("skill-a", body="See references/a.md.\n"), ["references/a.md"]), [])

    def test_a_path_in_a_code_block_is_checked_too(self):
        self.assertEqual([r for r, _ in self.rules(skill_md("skill-a", body="```bash\npython3 scripts/m.py\n```\n"))], ["R1"])

    def test_the_file_list_is_not_asked_for_when_the_content_names_no_file(self):
        def boom():
            raise AssertionError("the file list must not be fetched")

        self.assertEqual(mod.lint_content("global/skill-a", "skill-a", skill_md("skill-a", body="plain\n"), boom), [])

    def test_a_finding_names_the_id_and_says_the_fix_is_in_the_api(self):
        finding = self.lint(skill_md("skill-a", body="[a](gone.md)\n"))[0]
        self.assertIn("global/skill-a:5", finding.text())
        self.assertIn("fix in the API, not in the file", finding.text())


class MirrorRule(Base):
    def test_a_row_with_no_canonical_file_is_not_judged(self):
        self.assertEqual(mod.lint_mirror("tenant/x/skill-a", None, "c", None), ([], False))

    def test_a_missing_mirror_file_is_r4(self):
        findings, judged = mod.lint_mirror("global/skill-a", False, "c", "/nope/SKILL.md")
        self.assertTrue(judged)
        self.assertEqual([f.rule for f in findings], ["R4"])
        self.assertIn("missing", findings[0].message)

    def test_a_mirror_whose_path_is_unknown_is_not_judged(self):
        self.assertEqual(mod.lint_mirror("agent/x/skill-a", True, "c", None), ([], False))

    def test_a_mirror_equal_to_the_db_content_is_clean_even_with_the_header(self):
        content = skill_md("skill-a", body="body\n")
        path = os.path.join(self.tmp, "SKILL.md")
        self.write(path, content.replace("\n---\n", "\n---\n" + HEADER + "\n", 1))
        self.assertEqual(mod.lint_mirror("global/skill-a", True, content, path), ([], True))

    def test_a_crlf_mirror_equal_to_the_crlf_db_content_is_clean(self):
        content = skill_md("skill-a", body="body\n").replace("\n", "\r\n")
        path = os.path.join(self.tmp, "SKILL.md")
        disk = content.replace("\r\n---\r\n", "\r\n---\r\n" + HEADER + "\r\n", 1)
        with open(path, "w", encoding="utf-8", newline="") as fh:
            fh.write(disk)
        self.assertEqual(mod.lint_mirror("global/skill-a", True, content, path), ([], True))

    def test_a_mirror_with_other_line_ends_than_the_db_content_is_r4(self):
        content = skill_md("skill-a", body="body\n").replace("\n", "\r\n")
        path = os.path.join(self.tmp, "SKILL.md")
        with open(path, "w", encoding="utf-8", newline="") as fh:
            fh.write(skill_md("skill-a", body="body\n"))  # LF on disk, CRLF in the DB
        findings, judged = mod.lint_mirror("global/skill-a", True, content, path)
        self.assertTrue(judged)
        self.assertEqual([f.rule for f in findings], ["R4"])

    def test_a_mirror_that_differs_from_the_db_is_r4(self):
        path = os.path.join(self.tmp, "SKILL.md")
        self.write(path, skill_md("skill-a", body="edited on disk\n"))
        findings, judged = mod.lint_mirror("global/skill-a", True, skill_md("skill-a", body="from the DB\n"), path)
        self.assertTrue(judged)
        self.assertEqual([f.rule for f in findings], ["R4"])
        self.assertIn("differs", findings[0].message)

    def test_a_mirror_that_cannot_be_read_is_r4_not_an_error(self):
        findings, judged = mod.lint_mirror("global/skill-a", True, "c", self.tmp)  # a folder, not a file
        self.assertTrue(judged)
        self.assertEqual([f.rule for f in findings], ["R4"])


class MirrorPath(unittest.TestCase):
    def test_a_global_id_is_under_the_home_skills_folder(self):
        self.assertEqual(mod.mirror_path("global/docx", "/i", "/h", "main-agent"), os.path.join("/h", ".claude", "skills", "docx", "SKILL.md"))

    def test_the_main_agent_is_under_the_install_skills_folder(self):
        self.assertEqual(mod.mirror_path("agent/main-agent/x", "/i", "/h", "main-agent"), os.path.join("/i", ".claude", "skills", "x", "SKILL.md"))

    def test_another_agent_is_under_its_own_agents_folder(self):
        self.assertEqual(mod.mirror_path("agent/agent-a/x", "/i", "/h", "main-agent"), os.path.join("/i", "agents", "agent-a", ".claude", "skills", "x", "SKILL.md"))

    def test_an_agent_id_is_unknown_without_the_main_agent_id(self):
        self.assertIsNone(mod.mirror_path("agent/main-agent/x", "/i", "/h", None))

    def test_an_id_that_could_escape_the_folder_or_has_another_shape_has_no_path(self):
        for sid in ("global/../x", "global/a/b", "agent/../x/y", "tenant/t/x", "global/"):
            self.assertIsNone(mod.mirror_path(sid, "/i", "/h", "main-agent"), sid)


class DiskOnly(Base):
    def test_the_known_roots_map_to_ids(self):
        main = "main-agent"
        self.assertEqual(mod.id_for_root(os.path.join(self.home, ".claude", "skills"), "x", self.install, self.home, main), "global/x")
        self.assertEqual(mod.id_for_root(os.path.join(self.install, ".claude", "skills"), "x", self.install, self.home, main), "agent/main-agent/x")
        self.assertEqual(mod.id_for_root(os.path.join(self.install, "agents", "agent-a", ".claude", "skills"), "x", self.install, self.home, main), "agent/agent-a/x")
        self.assertIsNone(mod.id_for_root("/elsewhere", "x", self.install, self.home, main))

    def test_a_folder_with_a_db_id_is_visible_and_one_without_is_listed(self):
        root = os.path.join(self.home, ".claude", "skills")
        self.write(os.path.join(root, "skill-a", "SKILL.md"), skill_md("skill-a"))
        self.write(os.path.join(root, "skill-b", "SKILL.md"), skill_md("skill-b"))
        scanned, labels = mod.disk_only([root], [row("global/skill-a")], self.install, self.home, None)
        self.assertEqual((scanned, labels), (2, ["global/skill-b"]))

    def test_a_tenant_row_makes_the_folder_of_the_same_name_visible(self):
        root = os.path.join(self.install, "agents", "agent-a", ".claude", "skills")
        self.write(os.path.join(root, "skill-a", "SKILL.md"), skill_md("skill-a"))
        rows = [row("tenant/t1/skill-a", name="skill-a")]
        self.assertEqual(mod.disk_only([root], rows, self.install, self.home, None)[1], [])

    def test_a_custom_root_lists_its_folders_by_path(self):
        root = os.path.join(self.tmp, "custom")
        self.write(os.path.join(root, "skill-a", "SKILL.md"), skill_md("skill-a"))
        labels = mod.disk_only([root], [], self.install, self.home, None)[1]
        self.assertEqual(labels, [os.path.join(root, "skill-a")])


class ApiClient(unittest.TestCase):
    """SkillApi through a mocked wrapper call: the route, the auth flags, and every failure is an ApiError."""

    def _run(self, returncode=0, stdout="{}", stderr=""):
        done = subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)
        return patch.object(mod.subprocess, "run", return_value=done)

    def test_the_skill_list_is_read_with_the_main_token(self):
        body = json.dumps({"skills": [{"id": "global/skill-a", "content": "c", "name": "skill-a", "file_present": True}]})
        with self._run(stdout=body) as run:
            rows = mod.SkillApi("api.sh", ["--token", "main"]).skills()
        self.assertEqual(run.call_args[0][0], ["bash", "api.sh", "--token", "main", "GET", "/api/skills/sql"])
        self.assertEqual(rows[0]["id"], "global/skill-a")

    def test_the_file_list_url_encodes_the_id(self):
        with self._run(stdout=json.dumps({"files": [{"rel_path": "scripts/a.py"}]})) as run:
            files = mod.SkillApi("api.sh", ["--agent", "agent-a"]).files("global/skill-a")
        self.assertEqual(run.call_args[0][0][-1], "/api/skills/sql/global%2Fskill-a/files")
        self.assertEqual(files, ["scripts/a.py"])

    def test_a_failed_wrapper_is_an_api_error_with_its_first_line(self):
        with self._run(returncode=3, stderr="refused: first line\nsecond\n"):
            with self.assertRaises(mod.ApiError) as cm:
                mod.SkillApi("api.sh", ["--token", "main"]).skills()
        self.assertIn("exited with 3", str(cm.exception))
        self.assertNotIn("second", str(cm.exception))

    def test_an_answer_that_is_not_json_is_an_api_error(self):
        with self._run(stdout="<html>"):
            with self.assertRaises(mod.ApiError):
                mod.SkillApi("api.sh", ["--token", "main"]).skills()

    def test_a_skill_list_without_the_array_is_an_api_error(self):
        with self._run(stdout=json.dumps([{"id": "x"}])):
            with self.assertRaises(mod.ApiError):
                mod.SkillApi("api.sh", ["--token", "main"]).skills()

    def test_a_row_without_content_is_an_api_error(self):
        with self._run(stdout=json.dumps({"skills": [{"id": "global/skill-a"}]})):
            with self.assertRaises(mod.ApiError):
                mod.SkillApi("api.sh", ["--token", "main"]).skills()

    def test_the_main_agent_comes_from_the_settings_list(self):
        body = json.dumps({"settings": [{"key": "OTHER", "value": "x"}, {"key": "MAIN_AGENT_ID", "value": "main-agent"}]})
        with self._run(stdout=body):
            self.assertEqual(mod.SkillApi("api.sh", ["--token", "main"]).main_agent(), "main-agent")

    def test_a_missing_wrapper_is_an_api_error(self):
        with patch.object(mod.subprocess, "run", side_effect=OSError("no bash")):
            with self.assertRaises(mod.ApiError):
                mod.SkillApi("api.sh", ["--token", "main"]).skills()


class Main(Base):
    def test_a_clean_db_exits_zero_and_reads_the_db_not_the_disk(self):
        client = FakeApi([row("global/skill-a")])
        code, out, err = self.run_main(client, "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_CLEAN)
        self.assertIn("skill-lint: 0 finding(s) in 0 of 1 skill(s)", out)
        self.assertEqual(err, "")
        self.assertEqual(client.calls[0], ("skills",))

    def test_a_broken_skill_on_disk_is_not_judged_when_the_db_is_clean(self):
        root = os.path.join(self.home, ".claude", "skills", "skill-b")
        self.write(os.path.join(root, "SKILL.md"), skill_md("wrong-name", body="[x](gone.md)\n"))
        code, out, _ = self.run_main(FakeApi([row("global/skill-a")]), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_CLEAN)
        self.assertIn("disk-only (not in the DB, not judged): 1", out)
        self.assertIn("disk-only: global/skill-b", out)

    def test_a_file_on_disk_does_not_make_a_missing_file_in_the_db_pass(self):
        self.write(os.path.join(self.home, ".claude", "skills", "skill-a", "docx-js.md"), "x")
        rows = [row("global/skill-a", content=skill_md("skill-a", body="[d](docx-js.md)\n"))]
        code, out, _ = self.run_main(FakeApi(rows), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_FINDINGS)
        self.assertIn("R1 global/skill-a:5", out)

    def test_findings_exit_42_with_the_full_list_and_one_stderr_line(self):
        rows = [row("global/skill-a", content=skill_md("skill-a", body="scripts/x.py\n")), row("global/skill-b", content=skill_md("other"))]
        code, out, err = self.run_main(FakeApi(rows), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_FINDINGS)
        self.assertIn("R1 global/skill-a:5", out)
        self.assertIn("R2 global/skill-b:2", out)
        self.assertIn("skill-lint: 2 finding(s) in 2 of 2 skill(s)", out)
        self.assertEqual(len(err.splitlines()), 1)
        self.assertLessEqual(len(err.splitlines()[0]), mod.ALERT_MAX_CHARS)
        self.assertIn("global/skill-a:5", err)

    def test_the_stderr_line_keeps_the_first_findings_when_there_are_many(self):
        rows = [row(f"global/skill-{i:02d}", content=skill_md(f"skill-{i:02d}", body="scripts/missing-file.py\n")) for i in range(40)]
        code, out, err = self.run_main(FakeApi(rows), "--main-agent", "main-agent")
        line = err.splitlines()[0]
        self.assertEqual(code, mod.EXIT_FINDINGS)
        self.assertLessEqual(len(line), mod.ALERT_MAX_CHARS)
        self.assertTrue(line.endswith("..."))
        self.assertIn("global/skill-00:5", line)

    def test_an_api_failure_is_exit_2_and_no_result_is_printed(self):
        code, out, err = self.run_main(FakeApi([], fail={"skills"}), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_ERROR)
        self.assertEqual(out, "")
        self.assertIn("cannot read the skill DB", err)

    def test_a_failure_on_one_file_list_is_exit_2_not_a_pass_by_the_disk(self):
        rows = [row("global/skill-a", content=skill_md("skill-a", body="[d](docx-js.md)\n"))]
        self.write(os.path.join(self.home, ".claude", "skills", "skill-a", "docx-js.md"), "x")
        code, out, err = self.run_main(FakeApi(rows, fail={"files"}), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_ERROR)
        self.assertEqual(out, "")

    def test_a_skill_that_is_not_live_is_skipped(self):
        rows = [row("global/skill-a"), row("global/skill-b", content="no frontmatter", status="revoked")]
        code, out, _ = self.run_main(FakeApi(rows), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_CLEAN)
        self.assertIn("not live, skipped: 1", out)

    def test_a_missing_explicit_root_is_exit_2_on_the_disk_list(self):
        code, out, err = self.run_main(FakeApi([row("global/skill-a")]), "--main-agent", "main-agent", "--root", os.path.join(self.tmp, "nope"))
        self.assertEqual(code, mod.EXIT_ERROR)
        self.assertIn("cannot read the disk list", err)

    def test_the_mirror_of_a_db_row_is_checked_and_its_fix_is_named(self):
        content = skill_md("skill-a", body="body\n")
        self.write(os.path.join(self.install, ".claude", "skills", "skill-a", "SKILL.md"), skill_md("skill-a", body="edited\n"))
        rows = [row("agent/main-agent/skill-a", content=content, file_present=True)]
        code, out, _ = self.run_main(FakeApi(rows, main="main-agent"))
        self.assertEqual(code, mod.EXIT_FINDINGS)
        self.assertIn("R4 agent/main-agent/skill-a:1", out)
        self.assertIn("fix in the API, not in the file", out)

    def test_a_mirror_missing_on_disk_is_r4_from_the_db_flag(self):
        rows = [row("global/skill-a", file_present=False)]
        code, out, _ = self.run_main(FakeApi(rows), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_FINDINGS)
        self.assertIn("R4 global/skill-a:1", out)

    def test_an_unknown_main_agent_id_means_the_agent_mirror_is_not_judged(self):
        rows = [row("agent/main-agent/skill-a", content=skill_md("skill-a"), file_present=True)]
        code, out, _ = self.run_main(FakeApi(rows, main=None))
        self.assertEqual(code, mod.EXIT_CLEAN)
        self.assertIn("main agent id unknown", out)
        self.assertIn("mirror not judged: 1", out)

    def test_the_main_agent_id_is_read_from_the_settings_when_no_flag_or_env_gives_it(self):
        client = FakeApi([row("global/skill-a")], main="main-agent")
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("MAIN_AGENT_ID", None)
            code, _, _ = self.run_main(client)
        self.assertIn(("settings",), client.calls)
        self.assertEqual(code, mod.EXIT_CLEAN)

    def test_a_disk_only_folder_does_not_change_the_exit_code(self):
        self.write(os.path.join(self.home, ".claude", "skills", "skill-b", "SKILL.md"), skill_md("skill-b"))
        code, _, _ = self.run_main(FakeApi([row("global/skill-a")]), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_CLEAN)


class Coverage(Base):
    """The last line (the doctor's line) always says what the DB showed and what is on disk unchecked."""

    def test_zero_findings_still_says_how_many_disk_only_skills_were_not_checked(self):
        self.write(os.path.join(self.home, ".claude", "skills", "skill-b", "SKILL.md"), skill_md("skill-b"))
        code, out, _ = self.run_main(FakeApi([row("global/skill-a")]), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_CLEAN)
        self.assertEqual(
            out.splitlines()[-1],
            "skill-lint: 0 finding(s) in 0 of 1 skill(s) in the DB; 1 skill(s) on disk only, not checked",
        )

    def test_the_count_of_disk_only_skills_is_zero_when_every_folder_is_in_the_db(self):
        self.write(os.path.join(self.home, ".claude", "skills", "skill-a", "SKILL.md"), skill_md("skill-a"))
        code, out, _ = self.run_main(FakeApi([row("global/skill-a")]), "--main-agent", "main-agent")
        self.assertTrue(out.splitlines()[-1].endswith("; 0 skill(s) on disk only, not checked"))


class RepoPaths(Base):
    def test_a_path_present_in_the_install_is_not_a_finding_through_the_run(self):
        self.write(os.path.join(self.install, "scripts", "agent-api.sh"), "#!/bin/bash\n")
        rows = [row("global/skill-a", content=skill_md("skill-a", body="Run `scripts/agent-api.sh`.\n"))]
        code, out, _ = self.run_main(FakeApi(rows), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_CLEAN)

    def test_a_path_missing_from_the_install_and_the_list_is_still_a_finding(self):
        rows = [row("global/skill-a", content=skill_md("skill-a", body="Run `scripts/gone.sh`.\n"))]
        code, out, _ = self.run_main(FakeApi(rows), "--main-agent", "main-agent")
        self.assertEqual(code, mod.EXIT_FINDINGS)
        self.assertIn("R1 global/skill-a:5", out)


if __name__ == "__main__":
    unittest.main()
