#!/usr/bin/env python3
"""Direct tests of timing_budget.assert_linear_cpu, on small synthetic functions of known cost.

The destructive-gate TestCost classes trust this helper to tell a linear gate from a quadratic one. Here it is checked on its own:
a linear function passes, a quadratic one fails with a readable AssertionError, and the two guards around the ratio (the floor
under which the ratio is not read, the catastrophe limit) act as documented. The sizes are small and the floor is lowered with them,
so the first reading is above the floor and the ratio really is decided (a first reading under the floor would pass anything).

Privacy: no data at all, only arithmetic loops.
"""
import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)
import timing_budget as tb  # noqa: E402

# A first reading of about 0.15 to 0.2 s on a developer machine, under load too (a reading of 0.03 s was too noisy: the linear
# function measured up to x3.05 and the quadratic one down to x3.13 over 15 runs; at these sizes x2.0 to x2.4 and x4.1 to x4.2),
# far under the catastrophe limit.
LINEAR_N = 5_000_000
QUADRATIC_N = 5_000
# Well below the first reading of both functions on any machine this suite is run on, above the noise of a CPU-time reading.
LOW_FLOOR = 0.05


def make_linear(n):
    """One pass over n items: the CPU time doubles with n."""
    def call():
        total = 0
        for i in range(n):
            total += i
        return total
    return call


def make_quadratic(n):
    """For every item a pass over all the items before it: the CPU time quadruples when n doubles."""
    def call():
        total = 0
        for i in range(n):
            total += sum(range(i))
        return total
    return call


class TestAssertLinearCpu(unittest.TestCase):
    def test_a_linear_function_passes(self):
        tb.assert_linear_cpu(self, make_linear, LINEAR_N, floor=LOW_FLOOR)

    def test_a_quadratic_function_fails_with_the_growth_in_the_message(self):
        with self.assertRaises(AssertionError) as caught:
            tb.assert_linear_cpu(self, make_quadratic, QUADRATIC_N, floor=LOW_FLOOR)
        message = str(caught.exception)
        self.assertIn("not linear", message)
        self.assertIn("size %d" % QUADRATIC_N, message)
        self.assertIn("size %d" % (2 * QUADRATIC_N), message)

    def test_the_quadratic_function_really_is_above_the_floor_so_the_ratio_decided(self):
        # Guards the two tests above against going empty: if the first reading were under the floor the helper would skip the
        # ratio and the quadratic case would pass for the wrong reason (or the linear one tell nothing).
        self.assertGreaterEqual(tb.best_cpu(make_quadratic(QUADRATIC_N)), LOW_FLOOR)
        self.assertGreaterEqual(tb.best_cpu(make_linear(LINEAR_N)), LOW_FLOOR)

    def test_under_the_floor_the_ratio_is_not_read(self):
        # The documented limit of the ratio: a first reading under the floor is noise, so only the catastrophe limit applies.
        # The quadratic function at a tiny size is far under the default floor of 0.2 s, and passes.
        self.assertLess(tb.best_cpu(make_quadratic(50)), tb.GROWTH_FLOOR_SEC)
        tb.assert_linear_cpu(self, make_quadratic, 50)

    def test_a_reading_over_the_catastrophe_limit_fails_whatever_the_ratio(self):
        original = tb.CATASTROPHE_SEC
        tb.CATASTROPHE_SEC = LOW_FLOOR / 10
        try:
            with self.assertRaises(AssertionError) as caught:
                tb.assert_linear_cpu(self, make_linear, LINEAR_N, floor=LOW_FLOOR)
        finally:
            tb.CATASTROPHE_SEC = original
        self.assertIn("catastrophe", str(caught.exception))

    def test_a_call_that_never_finishes_is_a_failure_not_a_pass(self):
        # best_cpu answers math.inf for a call cut off by the wall guard; the helper must read that as over the limit.
        original = tb.best_cpu
        tb.best_cpu = lambda fn, runs=3: float("inf")
        try:
            with self.assertRaises(AssertionError) as caught:
                tb.assert_linear_cpu(self, make_linear, 10, floor=LOW_FLOOR)
        finally:
            tb.best_cpu = original
        self.assertIn("catastrophe", str(caught.exception))

    def test_the_first_reading_is_checked_before_the_doubled_input_is_built(self):
        # A first reading over the limit stops at once: the doubled input (the slow one on a real regression) is never measured.
        sizes = []

        def make(n):
            sizes.append(n)
            return make_linear(n)

        original = tb.CATASTROPHE_SEC
        tb.CATASTROPHE_SEC = LOW_FLOOR / 10
        try:
            with self.assertRaises(AssertionError):
                tb.assert_linear_cpu(self, make, LINEAR_N, floor=LOW_FLOOR)
        finally:
            tb.CATASTROPHE_SEC = original
        self.assertEqual(sizes, [LINEAR_N])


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

    def test_a_faster_doubled_reading_passes(self):
        # Noise can make the larger input read faster than the smaller; that is not a regression.
        self._run(0.5, 0.4)


if __name__ == "__main__":
    unittest.main()
