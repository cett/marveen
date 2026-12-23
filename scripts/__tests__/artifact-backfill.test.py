#!/usr/bin/env python3
"""Unit tests for scripts/artifact-backfill-check.py and the pure parts of scripts/artifact-backfill-load.py.

Only neutral fixture data. The loader's API calls are not exercised here: its decisions (strip_shell, decide, find_existing) are.
"""
import importlib.util
import os
import unittest

_SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, os.path.join(_SCRIPTS, filename))
    mod = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod


check = _load("artifact_backfill_check", "artifact-backfill-check.py")
load = _load("artifact_backfill_load", "artifact-backfill-load.py")

OPENER = "<!doctype html><html><head><meta charset=utf8>"
SHELL = OPENER + '<meta name=viewport content="width=device-width,initial-scale=1"><style>body{margin:0}</style></head><body>'
TAIL = "</body></html>"
PAGE = "<h1>Hello</h1>\n<p>text</p>\n"


class TestCheck(unittest.TestCase):
    def test_a_wrapped_page_as_read_passes_with_two_extra_lines(self):
        report, body = check.check(SHELL + "\n" + PAGE + TAIL + "\n", 4, "wrapped")
        self.assertTrue(report["passed"], report)
        self.assertTrue(report["staged_has_wrapper"])
        self.assertEqual((report["physical_body_lines"], report["expected_total_lines"]), (2, 4))
        self.assertEqual(body, PAGE)

    def test_a_wrapped_page_already_stripped_passes_too(self):
        report, body = check.check(PAGE, 4, "wrapped")
        self.assertTrue(report["passed"], report)
        self.assertFalse(report["staged_has_wrapper"])
        self.assertEqual(body, PAGE)

    def test_a_raw_page_counts_every_line_and_no_wrapper(self):
        report, _ = check.check(PAGE, 2, "raw")
        self.assertTrue(report["passed"], report)
        report, _ = check.check(SHELL + "\n" + PAGE + TAIL + "\n", 4, "raw")
        self.assertFalse(report["checks"]["raw_has_no_wrapper"])
        self.assertFalse(report["passed"])

    def test_a_line_over_4096_bytes_counts_as_several(self):
        long_line = "<p>" + "x" * 7000 + "</p>"
        text = "<div>\n" + long_line + "\n</div>\n"
        report, _ = check.check(text, 1 + 2 + 1, "raw")
        self.assertTrue(report["passed"], report)
        self.assertEqual(report["lines_over_unit"], 1)
        # a plain physical-line count would be 3 and must fail
        self.assertFalse(check.check(text, 3, "raw")[0]["checks"]["total_lines_ok"])

    def test_the_unit_is_bytes_not_characters(self):
        # 2000 two-byte characters = 4000 bytes + 7 for the tags: 4007 bytes = 1 line; 2100 of them = 4207 bytes = 2 lines
        self.assertEqual(check.counted_lines(["<p>" + "é" * 2000 + "</p>"]), 1)
        self.assertEqual(check.counted_lines(["<p>" + "é" * 2100 + "</p>"]), 2)
        self.assertEqual(check.counted_lines([""]), 1)

    def test_a_wrong_total_fails_in_either_direction(self):
        self.assertFalse(check.check(PAGE, 3, "raw")[0]["passed"])
        self.assertFalse(check.check(PAGE, 1, "raw")[0]["passed"])

    def test_a_copy_that_lost_its_tail_is_a_half_wrapper(self):
        report, _ = check.check(SHELL + "\n" + PAGE, 4, "wrapped")
        self.assertFalse(report["checks"]["no_half_wrapper"])

    def test_the_wrapper_tag_of_the_reader_tool_must_not_be_in_the_body(self):
        report, _ = check.check("<p>x</p>\n<untrusted-document-ab12>\n", 2, "raw")
        self.assertFalse(report["checks"]["no_wrapper_tag"])

    def test_a_page_with_no_final_newline_fails(self):
        self.assertFalse(check.check("<p>x</p>", 1, "raw")[0]["checks"]["ends_with_newline"])

    def test_unbalanced_html_and_an_unclosed_doctype_are_named(self):
        self.assertFalse(check.check("<div><p>x</div>\n", 1, "raw")[0]["checks"]["html_balanced"])
        report, _ = check.check("<!DOCTYPE html>\n<html>\n<body>x</body>\n", 3, "raw")
        self.assertFalse(report["checks"]["doctype_closed"])

    def test_a_doctype_without_an_html_tag_is_a_fragment_the_wrapper_closes(self):
        text = SHELL + "\n<!doctype html>\n<title>t</title>\n<div>x</div>\n" + TAIL + "\n"
        report, _ = check.check(text, 5, "wrapped")
        self.assertTrue(report["checks"]["doctype_closed"], report)
        self.assertTrue(report["passed"], report)

    def test_a_script_cannot_hide_an_unbalanced_tag(self):
        report, _ = check.check("<script>if (a < b) { x('<div>') }</script>\n", 1, "raw")
        self.assertTrue(report["checks"]["html_balanced"], report)

    def test_the_mode_must_be_known(self):
        with self.assertRaises(ValueError):
            check.check(PAGE, 2, "shell")

    def test_the_sha256_is_the_staged_text_as_given(self):
        import hashlib
        text = SHELL + "\n" + PAGE + TAIL + "\n"
        self.assertEqual(check.check(text, 4, "wrapped")[0]["sha256"], hashlib.sha256(text.encode()).hexdigest())


class TestLoaderStripShell(unittest.TestCase):
    def test_a_staged_wrapper_is_stripped_and_a_stripped_body_is_left_alone(self):
        self.assertEqual(load.strip_shell(SHELL + "\n" + PAGE + TAIL + "\n"), (PAGE, True))
        self.assertEqual(load.strip_shell(PAGE), (PAGE, False))

    def test_both_wrapper_lines_are_needed(self):
        only_head = SHELL + "\n" + PAGE
        only_tail = PAGE + TAIL + "\n"
        self.assertEqual(load.strip_shell(only_head), (only_head, False))
        self.assertEqual(load.strip_shell(only_tail), (only_tail, False))

    def test_the_two_staging_forms_compare_equal_once_stripped(self):
        self.assertEqual(load.strip_shell(SHELL + "\n" + PAGE + TAIL + "\n")[0], load.strip_shell(PAGE)[0])


class TestLoaderDecide(unittest.TestCase):
    ENTRY = {"sha256": "aa", "version": "v2"}

    def _row(self, **meta):
        import json
        return {"meta": json.dumps(meta), "cloud_url": "https://claude.ai/artifact/x"}

    def test_no_row_is_an_insert(self):
        self.assertEqual(load.decide(None, self.ENTRY)[0], "INSERT")

    def test_the_same_version_and_sha_is_a_skip(self):
        self.assertEqual(load.decide(self._row(sha256="aa", version="v2", backfill=True), self.ENTRY)[0], "SKIP")

    def test_a_row_the_backfill_wrote_is_updated_when_the_reading_is_newer(self):
        self.assertEqual(load.decide(self._row(sha256="old", version="v1", backfill=True), self.ENTRY)[0], "UPDATE")

    def test_a_row_a_live_publish_took_over_keeps_the_old_sha_and_is_still_a_skip(self):
        # The server drops meta.backfill on a live write but keeps the loader's other keys: the old sha256 and version stay,
        # differ from the new reading, and without the marker the loader must still not overwrite the newer page.
        action, _reason = load.decide(self._row(slug="s", sha256="old", version="v1"), self.ENTRY)
        self.assertEqual(action, "SKIP")

    def test_a_row_the_backfill_did_not_write_is_never_replaced_by_default(self):
        # a later publish (the hook) or a manual row is newer than the reading: an older page must not win
        action, reason = load.decide(self._row(slug="s"), self.ENTRY)
        self.assertEqual(action, "SKIP")
        self.assertIn("not written by the backfill", reason)
        self.assertEqual(load.decide(self._row(slug="s"), self.ENTRY, overwrite_synced=True)[0], "UPDATE")


class TestLoaderFindExisting(unittest.TestCase):
    SLUG = "5f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f"

    def test_meta_slug_then_the_exact_old_form_then_the_url(self):
        by_meta = {"id": "1", "meta": '{"slug": "%s"}' % self.SLUG, "cloud_url": "https://claude.ai/artifact/a"}
        old = {"id": "2", "meta": "{}", "cloud_url": "https://claude.ai/code/artifact/" + self.SLUG}
        by_url = {"id": "3", "meta": "{}", "cloud_url": "https://claude.ai/artifact/new"}
        self.assertEqual(load.find_existing([by_url, old, by_meta], "https://claude.ai/artifact/new", self.SLUG)["id"], "1")
        self.assertEqual(load.find_existing([by_url, old], "https://claude.ai/artifact/new", self.SLUG)["id"], "2")
        self.assertEqual(load.find_existing([by_url], "https://claude.ai/artifact/new", self.SLUG)["id"], "3")

    def test_a_url_that_only_contains_the_slug_is_not_the_artifact(self):
        lookalike = {"id": "9", "meta": "{}", "cloud_url": "https://claude.ai/code/artifact/" + self.SLUG + "/extra"}
        self.assertIsNone(load.find_existing([lookalike], "https://claude.ai/artifact/none", self.SLUG))


class TestLoaderTypeBased(unittest.TestCase):
    ENTRY = {"slug": "044002bf-f271-441f-a2d5-bf31b8e2a1bd", "title": "Plan", "url": "https://claude.ai/artifact/x", "version": "v1",
             "type_based": True}

    class Args:
        default_agent = "someone"
        overwrite_synced = False
        dry_run = True
        mark_guessed = False

    def _run(self, rows, agents=None, **over):
        args = self.Args()
        for key, value in over.items():
            setattr(args, key, value)
        return load.process(dict(self.ENTRY), rows, agents or {}, args)

    def test_a_type_based_artifact_is_a_contentless_insert_without_the_reader_checks(self):
        result = self._run([])
        self.assertEqual((result["action"], result["type_based"], result["agent_guessed"]), ("INSERT", True, True))

    def test_the_same_version_is_a_skip_and_a_new_one_an_update_of_a_backfill_row(self):
        import json
        row = {"meta": json.dumps({"type_based": True, "version": "v1", "backfill": True}), "cloud_url": "https://claude.ai/artifact/x"}
        self.assertEqual(self._run([row])["action"], "SKIP")
        row["meta"] = json.dumps({"type_based": True, "version": "v0", "backfill": True})
        self.assertEqual(self._run([row])["action"], "UPDATE")

    def test_a_row_the_backfill_did_not_write_is_left_alone(self):
        import json
        row = {"meta": json.dumps({"slug": self.ENTRY["slug"]}), "cloud_url": "https://claude.ai/artifact/x"}
        self.assertEqual(self._run([row])["action"], "SKIP")
        self.assertEqual(self._run([row], overwrite_synced=True)["action"], "UPDATE")

    def test_a_mapped_agent_is_guessed_only_with_mark_guessed(self):
        slug = self.ENTRY["slug"]
        self.assertFalse(self._run([], agents={slug: "mapped"})["agent_guessed"])
        self.assertTrue(self._run([], agents={slug: "mapped"}, mark_guessed=True)["agent_guessed"])

    def test_no_agent_is_a_skip_with_a_reason(self):
        result = self._run([], default_agent=None)
        self.assertEqual(result["action"], "SKIP")
        self.assertIn("no agent", result["reason"])


if __name__ == "__main__":
    unittest.main()
