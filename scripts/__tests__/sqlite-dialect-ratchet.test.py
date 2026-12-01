#!/usr/bin/env python3
"""Unit tests for scripts/sqlite-dialect-ratchet.py.

Pure helpers (strip_comments, count_text, is_production_ts, compare) are tested
directly; scan() and main() run against a throwaway source tree and baseline
file, so the real src/ never influences the result.

Privacy: neutral fixture names only.
"""
import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from unittest.mock import patch

_SCRIPT_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "sqlite-dialect-ratchet.py",
)
_spec = importlib.util.spec_from_file_location("sqlite_dialect_ratchet", _SCRIPT_PATH)
mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(mod)  # type: ignore[union-attr]


def _write(root, rel, text):
    path = os.path.join(root, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


class CountTextTest(unittest.TestCase):
    def test_counts_each_construct(self):
        sql = "db.prepare('INSERT OR IGNORE INTO t(a) VALUES (unixepoch())').run(); x.lastInsertRowid"
        c = mod.count_text(sql)
        self.assertEqual(c["INSERT OR IGNORE"], 1)
        self.assertEqual(c["unixepoch()"], 1)
        self.assertEqual(c["lastInsertRowid"], 1)

    def test_block_and_line_comments_are_ignored(self):
        text = "/* INSERT OR REPLACE and rowid */\n// PRAGMA foreign_keys\nconst a = 1\n"
        self.assertEqual({k: v for k, v in mod.count_text(text).items() if v}, {})

    def test_trailing_slashes_in_a_string_do_not_hide_a_real_use(self):
        text = "const q = 'http://x'; db.prepare('SELECT rowid FROM t')\n"
        self.assertEqual(mod.count_text(text)["rowid"], 1)

    def test_match_needs_a_placeholder(self):
        self.assertEqual(mod.count_text("WHERE f MATCH ?")["FTS5 MATCH"], 1)
        self.assertEqual(mod.count_text("str.match(/x/)")["FTS5 MATCH"], 0)

    def test_untyped_parameter_shapes_are_counted(self):
        text = (
            "WHERE (? IS NULL OR t = ?) AND (@agent IS NULL OR a = @agent) AND x IS NOT ? AND y IS @v\n"
            "SET d = CASE WHEN ? THEN NULL ELSE d END, e = CASE WHEN ? THEN 1 ELSE 2 END"
        )
        c = mod.count_text(text)
        self.assertEqual(c["param IS [NOT] NULL"], 2)
        self.assertEqual(c["IS [NOT] <param>"], 2)
        self.assertEqual(c["CASE WHEN ? THEN"], 2)

    def test_typed_forms_are_not_counted(self):
        text = (
            "WHERE col IS NULL AND col IS NOT NULL AND (a IS NULL OR b = ?) AND c IS NOT DISTINCT FROM ?\n"
            "SET d = CASE WHEN col = ? THEN 1 ELSE 2 END, e = CASE WHEN x IS NULL THEN 1 END, "
            "f = COALESCE(?, f), g = CASE WHEN ? = 'ok' THEN 1 END"
        )
        c = mod.count_text(text)
        self.assertEqual(c["param IS [NOT] NULL"], 0)
        self.assertEqual(c["IS [NOT] <param>"], 0)
        self.assertEqual(c["CASE WHEN ? THEN"], 0)

    def test_not_null_and_not_param_branches_are_counted(self):
        c = mod.count_text("WHERE (? IS NOT NULL) AND (@agent IS NOT NULL) AND a IS NOT ? AND b IS NOT @v")
        self.assertEqual(c["param IS [NOT] NULL"], 2)
        self.assertEqual(c["IS [NOT] <param>"], 2)

    def test_shapes_split_over_several_lines_are_counted(self):
        text = (
            "WHERE (?\n   IS\n  NULL OR t = ?)\n"
            "AND (@agent\n IS\n NOT\n NULL)\n"
            "AND x IS\n   ?\n"
            "AND y IS NOT\n  @v\n"
            "SET d = CASE\n  WHEN\n  ?\n  THEN NULL ELSE d END"
        )
        c = mod.count_text(text)
        self.assertEqual(c["param IS [NOT] NULL"], 2)
        self.assertEqual(c["IS [NOT] <param>"], 2)
        self.assertEqual(c["CASE WHEN ? THEN"], 1)

    def test_lowercase_and_mixed_case_shapes_are_counted(self):
        c = mod.count_text("where (? is null or t = ?) and (@a Is Not Null) and x is ? and y Is Not @v and d = case when ? then 1 end")
        self.assertEqual(c["param IS [NOT] NULL"], 2)
        self.assertEqual(c["IS [NOT] <param>"], 2)
        self.assertEqual(c["CASE WHEN ? THEN"], 1)

    def test_word_boundaries_keep_look_alikes_out(self):
        text = (
            "THIS ? AND THIS @v AND ? IS NULLABLE AND @a IS NULLIF(b, c) "
            "AND SUBCASE WHEN ? THEN 1 AND CASE WHEN ? THENCE 1"
        )
        c = mod.count_text(text)
        self.assertEqual(c["IS [NOT] <param>"], 0)       # `THIS ?` is not `IS ?`
        self.assertEqual(c["param IS [NOT] NULL"], 0)    # `IS NULLABLE` / `IS NULLIF(` are not `IS NULL`
        self.assertEqual(c["CASE WHEN ? THEN"], 0)       # `SUBCASE`, `THENCE`

    def test_is_distinct_from_a_param_is_the_typed_form_and_not_counted(self):
        c = mod.count_text("WHERE end_ms IS DISTINCT FROM ? OR status IS NOT DISTINCT FROM @s")
        self.assertEqual(c["IS [NOT] <param>"], 0)
        self.assertEqual(c["param IS [NOT] NULL"], 0)

    def test_raw_like_is_counted_in_every_parameter_and_literal_shape(self):
        text = (
            "WHERE a LIKE ? ESCAPE '\\\\' AND b LIKE @q AND c LIKE :n AND d LIKE $1 AND e LIKE 'gate-%' "
            "AND f NOT LIKE ? AND g like ? AND h LIKE ${frag} AND i\nLIKE\n?"
        )
        self.assertEqual(mod.count_text(text)["raw LIKE"], 9)

    def test_raw_like_ignores_prose_look_alikes_and_the_fragment_call(self):
        text = (
            "const m = 'a message like this'; // LIKE is case blind\n"
            "const w = `WHERE ${likeNoCase('name', '?')}`; const x = unlike ? 1 : 2; const y = LIKELY ? 1 : 2"
        )
        self.assertEqual(mod.count_text(text)["raw LIKE"], 0)

    def test_replace_into_counts_as_or_replace(self):
        self.assertEqual(mod.count_text("REPLACE INTO t VALUES (1)")["INSERT OR REPLACE"], 1)

    def test_rowid_is_case_sensitive_so_a_variable_name_alone_is_not_enough(self):
        # lastInsertRowid is its own token and must not double-count as rowid.
        c = mod.count_text("r.lastInsertRowid")
        self.assertEqual(c["rowid"], 0)
        self.assertEqual(c["lastInsertRowid"], 1)


class ProductionFilterTest(unittest.TestCase):
    def test_filter(self):
        self.assertTrue(mod.is_production_ts("db/kanban.ts"))
        self.assertFalse(mod.is_production_ts(os.path.join("__tests__", "a.test.ts")))
        self.assertFalse(mod.is_production_ts("web/a.test.ts"))
        self.assertFalse(mod.is_production_ts(os.path.join("migrations", "x.ts")))
        self.assertFalse(mod.is_production_ts(os.path.join("generated", "api.ts")))
        self.assertFalse(mod.is_production_ts("types.d.ts"))
        self.assertFalse(mod.is_production_ts("a.sql"))


class CompareTest(unittest.TestCase):
    def test_growth_and_shrink(self):
        grown, shrunk = mod.compare({"a": 3, "b": 1, "c": 2}, {"a": 2, "b": 4, "c": 2})
        self.assertEqual(grown, {"a": (2, 3)})
        self.assertEqual(shrunk, {"b": (4, 1)})

    def test_new_token_with_hits_counts_as_growth(self):
        grown, _ = mod.compare({"new": 2}, {})
        self.assertEqual(grown, {"new": (0, 2)})

    def test_equal_is_neither(self):
        self.assertEqual(mod.compare({"a": 1}, {"a": 1}), ({}, {}))


class MainTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.src = os.path.join(self.tmp.name, "src")
        self.baseline = os.path.join(self.tmp.name, "baseline.json")
        _write(self.src, "db/a.ts", "db.prepare('SELECT rowid FROM t')\n")
        _write(self.src, "db/a.test.ts", "db.prepare('SELECT rowid, rowid FROM t')\n")
        _write(self.src, "migrations/m.ts", "rowid rowid rowid\n")
        patcher = patch.multiple(mod, SRC_DIR=self.src, BASELINE_PATH=self.baseline)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _run(self, *argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = mod.main(list(argv))
        return rc, buf.getvalue()

    def _set_baseline(self, **counts):
        base = {name: 0 for name in mod.TOKENS}
        base.update(counts)
        with open(self.baseline, "w", encoding="utf-8") as f:
            json.dump({"counts": base}, f)

    def test_scan_skips_tests_and_migrations(self):
        totals, per_file = mod.scan()
        self.assertEqual(totals["rowid"], 1)
        self.assertEqual(list(per_file), [os.path.join("db", "a.ts")])

    def test_the_dialect_fragments_file_is_the_only_uncounted_home_of_the_spellings(self):
        spelling = "const f = \"strftime('%Y-%m', x, 'unixepoch', 'localtime') / a = b COLLATE NOCASE\"\n"
        _write(self.src, "db/dialect.ts", spelling)
        _write(self.src, "web/dialect.ts", spelling)          # same name, other directory: counted
        _write(self.src, "db/dialect.ts.bak.ts", spelling)    # look-alike name: counted
        _write(self.src, "db/other.ts", spelling)             # a neighbour: counted
        totals, per_file = mod.scan()
        self.assertNotIn(os.path.join("db", "dialect.ts"), per_file)
        for rel in (os.path.join("web", "dialect.ts"), os.path.join("db", "dialect.ts.bak.ts"), os.path.join("db", "other.ts")):
            self.assertEqual(per_file[rel], {"strftime()": 1, "COLLATE NOCASE": 1}, rel)
        self.assertEqual(totals["strftime()"], 3)
        self.assertEqual(totals["COLLATE NOCASE"], 3)

    def test_like_ts_is_the_second_uncounted_home_but_only_at_its_exact_path(self):
        raw = "const f = \"a LIKE ? ESCAPE '\\\\'\"\n"
        _write(self.src, "db/like.ts", raw)
        _write(self.src, "web/like.ts", raw)         # same name, other directory: counted
        _write(self.src, "db/like.ts.bak.ts", raw)   # look-alike name: counted
        totals, per_file = mod.scan()
        self.assertNotIn(os.path.join("db", "like.ts"), per_file)
        self.assertEqual(per_file[os.path.join("web", "like.ts")], {"raw LIKE": 1})
        self.assertEqual(per_file[os.path.join("db", "like.ts.bak.ts")], {"raw LIKE": 1})
        self.assertEqual(totals["raw LIKE"], 2)

    def test_check_passes_at_baseline(self):
        self._set_baseline(rowid=1)
        rc, out = self._run()
        self.assertEqual(rc, 0, out)
        self.assertIn("OK", out)

    def test_check_fails_when_a_count_grows(self):
        self._set_baseline(rowid=0)
        rc, out = self._run()
        self.assertEqual(rc, 1)
        self.assertIn("GREW rowid", out)

    def test_check_passes_and_hints_when_a_count_shrinks(self):
        self._set_baseline(rowid=5)
        rc, out = self._run()
        self.assertEqual(rc, 0)
        self.assertIn("shrunk rowid", out)

    def test_missing_baseline_is_a_hard_failure(self):
        rc, out = self._run()
        self.assertEqual(rc, 2)
        self.assertIn("FAIL", out)

    def test_update_refuses_to_raise_without_the_flag(self):
        self._set_baseline(rowid=0)
        rc, out = self._run("--update")
        self.assertEqual(rc, 1)
        self.assertIn("REFUSED", out)
        with open(self.baseline, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["counts"]["rowid"], 0)

    def test_update_lowers_the_baseline(self):
        self._set_baseline(rowid=5)
        rc, _ = self._run("--update")
        self.assertEqual(rc, 0)
        with open(self.baseline, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["counts"]["rowid"], 1)

    def test_update_with_allow_increase_raises(self):
        self._set_baseline(rowid=0)
        rc, _ = self._run("--update", "--allow-increase")
        self.assertEqual(rc, 0)
        with open(self.baseline, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["counts"]["rowid"], 1)

    def test_first_update_without_a_baseline_creates_it(self):
        rc, _ = self._run("--update")
        self.assertEqual(rc, 0)
        self.assertTrue(os.path.exists(self.baseline))

    def test_report_lists_files(self):
        rc, out = self._run("--report")
        self.assertEqual(rc, 0)
        self.assertIn("a.ts", out)


class UntypedCaseParamLockInTest(unittest.TestCase):
    """The committed baseline holds `CASE WHEN ? THEN` at 0: PostgreSQL cannot type the
    bare parameter, so the shape must not come back. These tests use the REAL committed
    baseline (only the scanned source tree is a throwaway), so raising the committed
    number again, or dropping the token, fails here."""

    TOKEN = "CASE WHEN ? THEN"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.src = os.path.join(self.tmp.name, "src")
        # the committed baseline, resolved from the script location (not the patched path)
        self.committed = os.path.join(os.path.dirname(_SCRIPT_PATH), "sqlite-dialect-baseline.json")
        patcher = patch.multiple(mod, SRC_DIR=self.src, BASELINE_PATH=self.committed)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _run(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = mod.main([])
        return rc, buf.getvalue()

    def test_committed_baseline_holds_the_token_at_zero(self):
        counts = mod.load_baseline(self.committed)
        self.assertIn(self.TOKEN, counts)
        self.assertEqual(counts[self.TOKEN], 0)

    def test_a_reintroduced_untyped_case_parameter_fails_the_check(self):
        _write(self.src, "db/q.ts", "db.prepare('UPDATE t SET d = CASE WHEN ? THEN NULL ELSE d END')\n")
        rc, out = self._run()
        self.assertEqual(rc, 1, out)
        self.assertIn("GREW " + self.TOKEN, out)

    def test_a_typed_form_does_not_trip_the_lock_in(self):
        _write(self.src, "db/q.ts", "db.prepare('UPDATE t SET d = CASE WHEN col = ? THEN NULL ELSE d END')\n")
        rc, out = self._run()
        self.assertEqual(rc, 0, out)
        self.assertNotIn("GREW", out)

    def test_the_real_source_tree_has_none(self):
        totals, per_file = mod.scan(os.path.join(os.path.dirname(os.path.dirname(_SCRIPT_PATH)), "src"))
        self.assertEqual(totals[self.TOKEN], 0, per_file)


class CopyToolExemptionTest(unittest.TestCase):
    """The copy tool's SQLite source side is exempt by path; the same line anywhere else is counted."""

    LINE = "const r = await source.all('SELECT rowid AS id FROM t')\n"

    def test_a_sqlite_ism_in_the_copy_tool_is_ignored_and_the_same_line_elsewhere_is_counted(self):
        with tempfile.TemporaryDirectory() as src:
            os.makedirs(os.path.join(src, "db", "pg-copy"))
            _write(src, "db/pg-copy/copy.ts", self.LINE)
            _write(src, "db/other.ts", self.LINE)
            totals, per_file = mod.scan(src)
            self.assertEqual(totals["rowid"], 1, per_file)
            self.assertEqual(sorted(per_file), ["db/other.ts"])


if __name__ == "__main__":
    unittest.main()


if __name__ == "__main__":
    unittest.main()
