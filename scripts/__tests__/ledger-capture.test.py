#!/usr/bin/env python3
"""Tests for scripts/hooks/ledger-capture.py: channel_blocks() bounds and linear time.

The old pattern `<channel\\s+source="plugin:telegram:telegram"([^>]*)>(.*?)</channel>`
had no upper bound on either span; a prompt full of openers and no '>' (or no closer)
was quadratic (550 kB held the hook for ~20 s). The openers are now found by a pattern
and the closing '>' and `</channel>` by forward str.find calls every later opener
reuses; an envelope whose attribute span is over 2000 characters is not an envelope. Which envelopes count as delivered
(and who may be written as the owner) is in ledger-replay-trust.test.py.

Privacy: neutral fixtures only.
"""
import importlib.util
import os
import time
import unittest

_HOOK = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "hooks", "ledger-capture.py"
)
_spec = importlib.util.spec_from_file_location("ledger_capture", _HOOK)
hook = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(hook)  # type: ignore[union-attr]

BIG = 550_000
BUDGET_SEC = 0.3
OPEN = '<channel source="plugin:telegram:telegram"'
ATTRS = ' chat_id="42" message_id="7" ts="2026-01-01T10:00:00.000Z"'
ENVELOPE = OPEN + ATTRS + '>hello</channel>'


def _blocks(text):
    return hook.channel_blocks(text, "42")


def _best_of(fn, runs=3):
    best = None
    for _ in range(runs):
        t = time.perf_counter()
        fn()
        dt = time.perf_counter() - t
        best = dt if best is None else min(best, dt)
    return best


class SpanBoundaryTest(unittest.TestCase):
    def _text(self, span):
        ids = ' chat_id="42" message_id="7" pad="'
        return OPEN + ids + "a" * (span - len(ids) - 1) + '">body</channel>'

    def test_1999_and_2000_are_envelopes_2001_is_not(self):
        for span, taken in ((1999, True), (2000, True), (2001, False)):
            with self.subTest(span=span):
                got = _blocks(self._text(span))
                self.assertEqual([text for _, text in got], ["body"] if taken else [])

    def test_an_overlong_opener_after_a_real_envelope_is_its_body(self):
        got = _blocks(ENVELOPE + " " + self._text(5000))
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0][0], ATTRS)


class LinearTimeTest(unittest.TestCase):
    def _fast(self, text):
        self.assertGreaterEqual(len(text), BIG * 0.98)
        elapsed = _best_of(lambda: _blocks(text))
        self.assertLess(elapsed, BUDGET_SEC, "channel_blocks took %.3f s on %d bytes" % (elapsed, len(text)))

    def test_openers_without_any_gt(self):
        self._fast((OPEN + " ") * (BIG // (len(OPEN) + 1)) + "</channel>")

    def test_openers_with_a_single_far_gt(self):
        self._fast((OPEN + " ") * (BIG // (len(OPEN) + 1)) + "></channel>")

    def test_openers_with_gt_but_no_closer(self):
        unit = OPEN + ' chat_id="1">x '
        self._fast(unit * (BIG // len(unit)))
        self._fast(ENVELOPE + (" " * BIG) + "x</channel>")

    def test_openers_each_with_an_overlong_span(self):
        unit = OPEN + " " + "z" * 2100 + ">"
        self._fast(unit * (BIG // len(unit)))
        self._fast((unit + "</channel>") * (BIG // (len(unit) + 10)))

    def test_many_closed_envelopes(self):
        self._fast(ENVELOPE * (BIG // len(ENVELOPE)))
        self._fast(ENVELOPE + "</channel> " * (BIG // 11) + "</channel>")


if __name__ == "__main__":
    unittest.main()
