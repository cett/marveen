#!/usr/bin/env python3
"""Direct tests of timing_budget.assert_linear_cpu.

The destructive-gate TestCost classes trust this helper to tell a linear gate from a superlinear one. Here it is checked on its own:
a quadratic function whose work is done at C level (growth about x16 against the limit of x8) fails with a readable AssertionError,
and the decision rule (the
ratio and its boundary, the floor, the catastrophe limit, the rounds and the smallest reading of each size) is pinned on readings
given by hand, with best_cpu replaced, so a boundary is exact and not a matter of timing.

RULE for this file: a test on REAL time may only use a shape whose expected growth is at least twice the limit away from it (the
quadratic function: about x16 against x8). A linear function never goes in a real-time test: its growth (x4) is under the limit by
a margin that a busy CI runner can eat (the earlier 2n -> 3.0 form measured x3.5 on a linear gate), so a real-time "linear
passes" test is flaky by construction. Whatever has to pass runs on fake readings.

RULE for the size of a real-time reading: the largest one stays near 0.5 s on a developer machine, far under the 8 s catastrophe
limit of the helper, so a slow or loaded runner cannot turn the test into a catastrophe failure instead of a "not linear" one. The
quadratic function below reads t1 about 0.02 s at 2000 and t4 about 0.35 s at 8000 (growth about x16); a cubic shape was tried
first and read 10 s at 4n on a CI runner, which is why this one is quadratic with the inner loop in C (sum over a range).

Privacy: no data at all, only arithmetic loops.
"""
import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)
import timing_budget as tb  # noqa: E402

# The quadratic function: t1 about 0.02 s at n and t4 about 0.35 s at 4n (growth about x16, limit x8). The floor is lowered to a
# tenth of its reading at n, so the ratio is decided.
QUAD_N = 2000
LOW_FLOOR = 0.002


def make_quad(n):
    """For every item a pass over the items before it, the pass done at C level: the work is n*n/2 and the CPU time grows about
    x16 when n grows x4."""
    def call():
        total = 0
        for i in range(n):
            total += sum(range(i))
        return total
    return call


class TestAssertLinearCpu(unittest.TestCase):
    """Real time, on a shape far over the limit (see the RULE in the file header)."""

    def test_a_quadratic_function_fails_with_the_growth_in_the_message(self):
        with self.assertRaises(AssertionError) as caught:
            tb.assert_linear_cpu(self, make_quad, QUAD_N, floor=LOW_FLOOR)
        message = str(caught.exception)
        # Only the ratio failure is accepted: a catastrophe-limit failure would also be an AssertionError, but it would mean the
        # reading is far too large for this test and not that the ratio decided.
        self.assertIn("not linear", message)
        self.assertNotIn("catastrophe", message)
        self.assertIn("size %d" % QUAD_N, message)
        self.assertIn("size %d" % (tb.GROWTH_SIZE_FACTOR * QUAD_N), message)

    def test_the_quadratic_function_really_is_above_the_floor_so_the_ratio_decided(self):
        # Guards the test above against going empty: if the reading at n were under the floor the helper would skip the ratio
        # and the quadratic case would pass for the wrong reason.
        self.assertGreaterEqual(tb.best_cpu(make_quad(QUAD_N)), LOW_FLOOR)

    def test_the_largest_real_time_reading_stays_far_under_the_catastrophe_limit(self):
        # The size of the real-time reading is a rule of this file: a quarter of the catastrophe limit at the most, on any machine
        # that can run the suite (the developer reading is about 0.35 s, so this is a 20x margin before the guard trips).
        self.assertLess(tb.best_cpu(make_quad(tb.GROWTH_SIZE_FACTOR * QUAD_N), runs=1), tb.CATASTROPHE_SEC / 4)


class TestAssertLinearCpuBoundaries(unittest.TestCase):
    """The decision rule itself, on readings given by hand (best_cpu replaced), so a boundary is exact and not a matter of timing."""

    N = 1000

    def _run(self, t1, t2, rounds=None, floor=tb.GROWTH_FLOOR_SEC):
        """Run the helper on fake readings: every round reads (t1 at n, t2 at 4n), or the given list of (t1, t2) pairs.
        Returns (the sizes asked for, in order, the `runs` argument of every reading). A reading beyond the given ones is an
        IndexError: the helper asked for more than it may."""
        pairs = list(rounds) if rounds is not None else [(t1, t2)] * tb.GROWTH_ROUNDS
        readings = [value for pair in pairs for value in pair]
        sizes, runs_seen = [], []
        original = tb.best_cpu

        def fake(fn, runs=3):
            runs_seen.append(runs)
            return readings.pop(0)

        tb.best_cpu = fake
        try:
            tb.assert_linear_cpu(self, lambda size: sizes.append(size) or (lambda: None), self.N, floor=floor)
        finally:
            tb.best_cpu = original
        return sizes, runs_seen

    def test_the_constants_are_the_decided_ones(self):
        self.assertEqual((tb.GROWTH_RATIO_MAX, tb.GROWTH_SIZE_FACTOR, tb.GROWTH_ROUNDS), (8.0, 4, 3))
        self.assertEqual((tb.GROWTH_FLOOR_SEC, tb.CATASTROPHE_SEC), (0.05, 8.0))

    def test_the_rounds_alternate_n_and_4n_and_every_reading_is_one_run(self):
        sizes, runs_seen = self._run(0.1, 0.4)
        n = self.N
        self.assertEqual(sizes, [n, 4 * n, n, 4 * n, n, 4 * n])
        self.assertEqual(runs_seen, [1] * 6)

    def test_a_growth_of_exactly_eight_passes_and_just_over_eight_fails(self):
        # 0.5 and 4.0 are exact in binary floating point: the ratio is 8.0.
        self._run(0.5, 4.0)
        with self.assertRaises(AssertionError) as caught:
            self._run(0.5, 4.1)
        self.assertIn("not linear", str(caught.exception))

    def test_a_growth_of_a_linear_gate_passes_with_room(self):
        # x4 is what a linear gate does from n to 4n; a noisy x7 is still a pass.
        self._run(0.1, 0.4)
        self._run(0.1, 0.7)

    def test_a_quadratic_growth_fails(self):
        with self.assertRaises(AssertionError):
            self._run(0.1, 1.6)

    def test_one_stalled_round_does_not_fail_the_gate(self):
        # Round 1 stalls the large input (x18), rounds 2 and 3 are clean (x4 and x4.4): the smallest reading of each size decides.
        self._run(0, 0, rounds=[(0.5, 9.0), (0.5, 2.0), (0.5, 2.2)])
        # A stall of the small input in one round (it reads high) does not matter either: its smallest reading is the clean one.
        self._run(0, 0, rounds=[(2.0, 4.0), (0.5, 2.0), (0.5, 2.2)])

    def test_every_round_over_the_limit_fails_and_the_message_names_the_readings(self):
        with self.assertRaises(AssertionError) as caught:
            self._run(0, 0, rounds=[(0.5, 5.0), (0.5, 4.5), (0.5, 4.2)])
        self.assertIn("not linear", str(caught.exception))
        self.assertIn("smallest of 3 readings", str(caught.exception))

    def test_the_smallest_reading_of_each_size_counts_not_the_last_or_the_largest(self):
        # t2 is the smallest of 9.0, 3.0, 9.0 (not the last, 9.0): x6, a pass.
        self._run(0, 0, rounds=[(0.5, 9.0), (0.5, 3.0), (0.5, 9.0)])
        # t1 is the smallest of 0.5, 0.25, 0.5 (not the first or last): 3.0 / 0.25 = x12, a fail.
        with self.assertRaises(AssertionError):
            self._run(0, 0, rounds=[(0.5, 3.0), (0.25, 3.0), (0.5, 3.0)])
        # The same for t2 the other way: the smallest t2 is in the middle round and t1 is 0.5 in all of them: 2.0 / 0.5 = x4.
        self._run(0, 0, rounds=[(0.5, 6.0), (0.5, 2.0), (0.5, 6.0)])

    def test_a_reading_at_a_size_is_not_taken_from_the_other_size(self):
        # t1 and t2 are not mixed up: a large reading at n and a small one at 4n would pass a swapped helper.
        with self.assertRaises(AssertionError):
            self._run(0.1, 1.0)  # x10 at the right way round
        self._run(1.0, 0.5)  # the large input read faster than the small one: noise, not a regression

    def test_a_first_reading_exactly_at_the_floor_is_read_and_just_under_is_not(self):
        with self.assertRaises(AssertionError):
            self._run(0.05, 1.0)  # x20 at the floor: decided
        self._run(0.049, 1.0)  # the same growth under the floor: not read

    def test_a_large_reading_over_the_catastrophe_limit_fails_even_when_the_small_one_is_under_the_floor(self):
        with self.assertRaises(AssertionError) as caught:
            self._run(0.01, tb.CATASTROPHE_SEC + 0.1)
        self.assertIn("catastrophe", str(caught.exception))

    def test_a_large_reading_exactly_at_the_catastrophe_limit_fails(self):
        with self.assertRaises(AssertionError) as caught:
            self._run(0.01, tb.CATASTROPHE_SEC)
        self.assertIn("catastrophe", str(caught.exception))

    def test_a_large_reading_just_under_the_catastrophe_limit_passes_under_the_floor(self):
        self._run(0.01, tb.CATASTROPHE_SEC - 0.1)

    def test_a_small_reading_over_the_catastrophe_limit_fails(self):
        with self.assertRaises(AssertionError) as caught:
            self._run(tb.CATASTROPHE_SEC + 1.0, tb.CATASTROPHE_SEC + 2.0)
        self.assertIn("size %d" % self.N, str(caught.exception))
        self.assertIn("catastrophe", str(caught.exception))

    def test_a_small_reading_exactly_at_the_catastrophe_limit_fails(self):
        # The large reading is lower, so only the limit on the small one can fail this.
        with self.assertRaises(AssertionError) as caught:
            self._run(tb.CATASTROPHE_SEC, tb.CATASTROPHE_SEC - 1.0)
        self.assertIn("size %d" % self.N, str(caught.exception))

    def test_a_size_that_never_finishes_in_any_round_is_a_failure_not_a_pass(self):
        # best_cpu answers math.inf for a call cut off by the wall guard; the helper must read that as over the limit.
        inf = float("inf")
        with self.assertRaises(AssertionError) as caught:
            self._run(0, 0, rounds=[(0.1, inf)] * tb.GROWTH_ROUNDS)
        self.assertIn("catastrophe", str(caught.exception))

    def test_a_size_that_stalls_to_a_cut_off_in_one_round_only_is_not_a_failure(self):
        inf = float("inf")
        self._run(0, 0, rounds=[(0.1, inf), (0.1, 0.4), (0.1, 0.45)])


if __name__ == "__main__":
    unittest.main()
