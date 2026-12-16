#!/usr/bin/env python3
"""Direct tests of timing_budget.assert_linear_cpu.

The destructive-gate TestCost classes trust this helper to tell a linear gate from a superlinear one. Here it is checked on its own:
a cubic function (measured: t1 about 0.1 s, growth about x10 against the limit of x3) fails with a readable AssertionError, and the
decision rule (the ratio and its boundary, the floor, the catastrophe limit, the second pair of readings) is pinned on readings given
by hand, with best_cpu replaced, so a boundary is exact and not a matter of timing.

RULE for this file: a test on REAL time may only use a shape whose expected growth is at least twice the limit away from it (the
cubic function: about x10 against x3). A linear function never goes in a real-time test: its growth (x2) is under the limit by a
margin that a busy CI runner can eat (a measured x3.5 after the second pair of readings), so a real-time "linear passes" test is
flaky by construction. Whatever has to pass runs on fake readings.

Privacy: no data at all, only arithmetic loops.
"""
import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)
import timing_budget as tb  # noqa: E402

# The cubic function: a first reading of about 0.1 to 0.16 s and a growth of x10.5 to x11.6 over 8 runs (limit x3), so a busy
# runner cannot bring it under the limit; the floor is far below its first reading.
CUBIC_N = 600
LOW_FLOOR = 0.05


def make_cubic(n):
    """For every pair of items a pass over the items before the second one: the CPU time grows about x8 when n doubles."""
    def call():
        total = 0
        for i in range(n):
            for j in range(i):
                total += sum(range(j))
        return total
    return call


class TestAssertLinearCpu(unittest.TestCase):
    """Real time, on a shape about x10 over the limit (see the RULE in the file header)."""

    def test_a_cubic_function_fails_with_the_growth_in_the_message(self):
        with self.assertRaises(AssertionError) as caught:
            tb.assert_linear_cpu(self, make_cubic, CUBIC_N, floor=LOW_FLOOR)
        message = str(caught.exception)
        self.assertIn("not linear", message)
        self.assertIn("size %d" % CUBIC_N, message)
        self.assertIn("size %d" % (2 * CUBIC_N), message)

    def test_the_cubic_function_really_is_above_the_floor_so_the_ratio_decided(self):
        # Guards the test above against going empty: if the first reading were under the floor the helper would skip the ratio
        # and the cubic case would pass for the wrong reason.
        self.assertGreaterEqual(tb.best_cpu(make_cubic(CUBIC_N)), LOW_FLOOR)


class TestAssertLinearCpuBoundaries(unittest.TestCase):
    """The decision rule itself, on readings given by hand (best_cpu replaced), so a boundary is exact and not a matter of timing."""

    def _run(self, t1, t2, retry=None, floor=tb.GROWTH_FLOOR_SEC):
        """Run the helper on the readings t1, t2 and, when the first pair is over the limit, the readings `retry` (t1b, t2b).
        Returns how many readings were taken. A reading beyond the ones given is an IndexError: the helper asked for more than it may."""
        readings = [t1, t2] + (list(retry) if retry is not None else [])
        taken = []
        original = tb.best_cpu

        def fake(fn, runs=3):
            taken.append(1)
            return readings.pop(0)

        tb.best_cpu = fake
        try:
            tb.assert_linear_cpu(self, lambda n: (lambda: None), 1000, floor=floor)
        finally:
            tb.best_cpu = original
        return len(taken)

    def test_a_growth_of_exactly_three_passes_and_just_over_three_fails(self):
        # 0.5 and 1.5 are exact in binary floating point: the ratio is 3.0, not 2.9999999999999996 as with 0.4 and 1.2.
        self.assertEqual(self._run(0.5, 1.5), 2)
        with self.assertRaises(AssertionError) as caught:
            self._run(0.5, 1.6, retry=(0.5, 1.6))
        self.assertIn("not linear", str(caught.exception))

    def test_a_noisy_first_pair_and_a_clean_second_pair_pass(self):
        # x4 on the first look (one stalled reading), x1.8 on the second: a linear gate on a busy runner.
        self.assertEqual(self._run(0.5, 2.0, retry=(0.5, 0.9)), 4)

    def test_two_quadratic_pairs_fail_and_say_both_were_read(self):
        with self.assertRaises(AssertionError) as caught:
            self._run(0.5, 2.0, retry=(0.5, 2.0))
        self.assertIn("not linear", str(caught.exception))
        self.assertIn("smaller of two", str(caught.exception))

    def test_the_second_pair_is_not_read_when_the_first_ratio_is_fine(self):
        # No retry readings are given: a third reading would be an IndexError, and the count pins exactly two.
        self.assertEqual(self._run(0.5, 1.0), 2)
        self.assertEqual(self._run(0.1, 5.0), 2)  # under the floor: the ratio is not read, so no second pair either

    def test_the_smaller_reading_of_each_size_counts(self):
        # t2 is the smaller of 2.0 and 0.9 and t1 the smaller of 0.5 and 0.6: x1.8, a pass.
        self.assertEqual(self._run(0.5, 2.0, retry=(0.6, 0.9)), 4)
        # A second t1 that is smaller makes the ratio worse, and it counts: 1.6 / 0.4 = x4.
        with self.assertRaises(AssertionError):
            self._run(0.5, 1.6, retry=(0.4, 1.6))
        # A second t2 that is larger does not help the gate: the first, smaller one stays, and x3.2 stays over the limit.
        with self.assertRaises(AssertionError):
            self._run(0.5, 1.6, retry=(0.5, 9.0))

    def test_the_second_pair_does_not_replace_the_first_it_only_lowers_it(self):
        # Taking the second pair alone would pass (0.9 / 0.9 = x1 and 0.8 / 0.3 = x2.7): the smaller reading of each size is
        # t1 = 0.2 (first) and t2 = 0.7 (first), x3.5, and that fails.
        with self.assertRaises(AssertionError):
            self._run(0.2, 0.7, retry=(0.3, 0.8))
        # The same for the larger input: the second t1 is larger, the first one stays, and the first t2 is the smaller one.
        with self.assertRaises(AssertionError):
            self._run(0.5, 2.0, retry=(0.9, 1.6))

    def test_a_smaller_second_t1_counts_against_the_gate(self):
        # t2 drops to 0.9 on the second look, but t1 drops to 0.25 too: 0.9 / 0.25 = x3.6. Keeping the first t1 (0.5) would pass.
        with self.assertRaises(AssertionError):
            self._run(0.5, 2.0, retry=(0.25, 0.9))

    def test_a_ratio_of_exactly_three_after_the_second_pair_passes(self):
        self.assertEqual(self._run(0.5, 2.0, retry=(0.5, 1.5)), 4)

    def test_a_doubled_reading_exactly_at_the_catastrophe_limit_fails(self):
        with self.assertRaises(AssertionError) as caught:
            self._run(0.1, tb.CATASTROPHE_SEC)
        self.assertIn("catastrophe", str(caught.exception))

    def test_the_two_readings_are_made_at_n_and_at_twice_n(self):
        sizes = []
        readings = [0.1, 0.2]
        original = tb.best_cpu
        tb.best_cpu = lambda fn, runs=3: readings.pop(0)
        try:
            tb.assert_linear_cpu(self, lambda n: sizes.append(n) or (lambda: None), 1234)
        finally:
            tb.best_cpu = original
        self.assertEqual(sizes, [1234, 2468])

    def test_a_first_reading_exactly_at_the_floor_is_read_and_just_under_is_not(self):
        with self.assertRaises(AssertionError):
            self._run(0.2, 1.0, retry=(0.2, 1.0))  # x5 at the floor: decided
        self.assertEqual(self._run(0.19, 1.0), 2)  # the same growth under the floor: not read, no second pair

    def test_a_doubled_reading_over_the_catastrophe_limit_fails_even_when_the_first_is_small(self):
        with self.assertRaises(AssertionError) as caught:
            self._run(0.05, tb.CATASTROPHE_SEC + 0.1)
        self.assertIn("catastrophe", str(caught.exception))

    def test_a_doubled_reading_just_under_the_catastrophe_limit_passes_under_the_floor(self):
        self._run(0.1, tb.CATASTROPHE_SEC - 0.1)

    def test_a_first_reading_over_the_catastrophe_limit_fails_and_the_doubled_input_is_never_built(self):
        # The doubled input is the slow one on a real regression: it is not even built once the first reading is over the limit.
        sizes = []
        original = tb.best_cpu
        tb.best_cpu = lambda fn, runs=3: tb.CATASTROPHE_SEC + 1.0
        try:
            with self.assertRaises(AssertionError) as caught:
                tb.assert_linear_cpu(self, lambda n: sizes.append(n) or (lambda: None), 1234)
        finally:
            tb.best_cpu = original
        self.assertIn("catastrophe", str(caught.exception))
        self.assertEqual(sizes, [1234])

    def test_a_call_that_never_finishes_is_a_failure_not_a_pass(self):
        # best_cpu answers math.inf for a call cut off by the wall guard; the helper must read that as over the limit.
        original = tb.best_cpu
        tb.best_cpu = lambda fn, runs=3: float("inf")
        try:
            with self.assertRaises(AssertionError) as caught:
                tb.assert_linear_cpu(self, lambda n: (lambda: None), 10, floor=LOW_FLOOR)
        finally:
            tb.best_cpu = original
        self.assertIn("catastrophe", str(caught.exception))

    def test_a_faster_doubled_reading_passes(self):
        # Noise can make the larger input read faster than the smaller; that is not a regression.
        self._run(0.5, 0.4)


if __name__ == "__main__":
    unittest.main()
