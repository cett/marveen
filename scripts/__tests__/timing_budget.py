"""The one timing ceiling of the linear-time gate tests. Imported by them; not a test (the runner takes *.test.py only).

These tests feed a 550 kB hostile input to a gate function and check that it answers in linear time. The ceiling
therefore separates a linear scan from a quadratic one; it is not a claim about how fast a machine is. The old
quadratic patterns need seconds already at 40 kB and from tens of seconds to many minutes at 550 kB, the linear code
needs well under 0.3 s on a loaded machine (20 runs, 20 busy loops on 10 cpus, 5 tests at once: worst 0.26 s), so a
2 s ceiling still tells them apart, and a slow shared CI runner cannot trip it (a run measured 0.304 s against the
earlier 0.3 s ceiling).

Raise it only together with a measurement: the ceiling must stay far below the time of the quadratic pattern.

The destructive-gate TestCost classes do not use that absolute ceiling any more: they call assert_linear_cpu(), which reads the CPU
time at n and at 2n and fails on a growth above 3.0 (a linear gate doubles, a quadratic one quadruples). A fixed ceiling failed on
a loaded machine with the linear code (and a slower runner moves every reading up, not the ratio); an 8 s catastrophe limit
remains as the second guard. The other tests in this tree still use LINEAR_CEILING_SEC.

best_of() runs each measured call in a forked child process and cuts it off on the wall clock. Without that, a
quadratic regression would not print a FAIL: the call would run for minutes (a regex holds the interpreter, so a
thread could not be interrupted either) and CI would end in a job timeout with nothing to read. With it the
regression is a readable FAIL within a few seconds per input.
"""
import math
import multiprocessing
import time

LINEAR_CEILING_SEC = 2.0
# A call still running this long after it started is cut off. A little above the ceiling, so a slow but linear run
# still reports its real time and a quadratic one is stopped after seconds, not minutes.
CUTOFF_SEC = LINEAR_CEILING_SEC + 1.0
# Two cut-off runs of the three decide it; one stalled run (a paused CI runner) does not fail a linear gate.
MAX_CUTOFFS = 2
# Once one input in this process was cut off twice, slowness is confirmed and a single cut-off decides every later
# input: a file full of quadratic shapes then fails in about 3 s per shape instead of 6 s.
_slow_confirmed = False


def _child(fn, conn, clock):
    try:
        t = clock()
        fn()
        conn.send(("ok", clock() - t))
    except BaseException as exc:  # reported to the parent, which raises it
        conn.send(("error", "%s: %s" % (type(exc).__name__, exc)))
    finally:
        conn.close()


def best_of(fn, runs=3, cutoff=CUTOFF_SEC, cpu=False):
    """The smallest time of `runs` calls of fn(), in seconds; math.inf when the calls do not finish.

    The time is wall-clock by default. With cpu=True it is the CPU time the child process used (time.process_time):
    on a busy machine the wall clock mostly counts the time the child was waiting for a core (a call of 0.9 s CPU took
    2-3 s of wall time at load 16 and far more at load 60), so a wall-clock ceiling is flaky exactly when the machine
    is busy; a quadratic regression is minutes of CPU time at any load. The cut-off stays wall-clock either way (it is
    the catastrophe guard), so pass a larger `cutoff` with cpu=True: a linear call on a busy machine must not reach it.
    cpu=True measures the child's OWN CPU time (time.process_time), so it is only for an fn that runs in-process: an fn
    that starts a subprocess would measure about 0 (that process's CPU is not the child's), which makes the check empty.

    Each call runs in its own forked child and is killed once `cutoff` seconds have passed; after MAX_CUTOFFS cut-off
    calls (one, once a slow input is confirmed) the answer is math.inf at once (the remaining calls are not made). Format the result with describe()."""
    global _slow_confirmed
    limit = 1 if _slow_confirmed else MAX_CUTOFFS
    clock = time.process_time if cpu else time.perf_counter
    ctx = multiprocessing.get_context("fork")  # the closure and the big input are inherited, nothing is pickled
    best, cut = math.inf, 0
    for _ in range(runs):
        recv, send = ctx.Pipe(duplex=False)
        proc = ctx.Process(target=_child, args=(fn, send, clock), daemon=True)
        proc.start()
        send.close()
        got = None
        try:
            if recv.poll(cutoff):
                got = recv.recv()
        except EOFError:
            got = ("error", "the measured call ended without a result (killed or crashed)")
        if got is None:
            proc.kill()
            cut += 1
        proc.join()
        recv.close()
        if got is not None:
            if got[0] == "error":
                raise RuntimeError("measured call failed: %s" % got[1])
            best = min(best, got[1])
        if cut >= limit:
            _slow_confirmed = _slow_confirmed or cut >= MAX_CUTOFFS
            return math.inf
    return best


# Wall cut-off of a CPU-timed call: a catastrophe guard only (a quadratic gate is minutes of CPU), wide enough that a busy
# machine (a call of 1 s CPU needed over 30 s of wall time at load 80) never reaches it. The CPU ceiling decides.
CPU_WALL_GUARD_SEC = 120.0


def best_cpu(fn, runs=3):
    """best_of() measured in CPU time (the child's own process time, so only for an fn that runs in-process) with the wide wall
    cut-off. The wall clock of a gate call grows with the load of the machine (a CI runner, the other branches' tests), the CPU
    time does not, so a ceiling on it is not flaky when the machine is busy. Use describe(t, CPU_WALL_GUARD_SEC) for the message."""
    return best_of(fn, runs=runs, cutoff=CPU_WALL_GUARD_SEC, cpu=True)


# The ratio check of assert_linear_cpu: a linear gate answers a doubled input in about twice the CPU time, a quadratic one in
# about four times (a cubic one in eight). 3.0 sits between the two with room for the noise of a CPU-time reading.
GROWTH_RATIO_MAX = 3.0
# Below this CPU time the first reading (at n) is mostly start-up and timer noise, so its ratio says nothing; a call that small
# is covered by the catastrophe limit alone.
GROWTH_FLOOR_SEC = 0.2
# The CPU time no reading may reach, at either size: the guard that does not depend on the ratio (a first reading under the
# floor, a shape that is slow from its first byte). Far above the linear time (well under 3 s at 500 kB on a loaded machine),
# far below a quadratic one (seconds already at 40 kB, minutes at 550 kB).
CATASTROPHE_SEC = 8.0


def _seconds(value):
    return "no result within the %.0f s wall guard" % CPU_WALL_GUARD_SEC if value == math.inf else "%.3f s" % value


def assert_linear_cpu(test, make, n, floor=GROWTH_FLOOR_SEC):
    """Fail `test` unless the gate's CPU time grows about linearly from input size n to 2n.

    `make(size)` builds the input of that size and returns the zero-argument callable to measure (the same shape at both
    sizes, only longer). The two sizes are read with best_cpu(), so only for a callable that runs in-process. It fails when
      - either reading reaches CATASTROPHE_SEC (or never finishes), or
      - the first reading is at least `floor` and the doubled input costs more than GROWTH_RATIO_MAX times as much, and it still
        does when both sizes are read once more and the smaller reading of each size is taken (a noisy reading is not a regression;
        the second pair is only read when the first one is over the limit).
    A ratio, not an absolute ceiling, decides the linearity: the same shape costs more on a slower runner at both sizes, and
    the ratio stays; a fixed 2 s ceiling failed on a loaded machine with the linear code. The 8 s limit only catches the
    catastrophe. Keep 2 * n under any size cap of the gate, or the doubled input is refused at once and the ratio is empty."""
    t1 = best_cpu(make(n))
    test.assertLess(t1, CATASTROPHE_SEC, "size %d: %s, over the %.0f s catastrophe limit" % (n, _seconds(t1), CATASTROPHE_SEC))
    t2 = best_cpu(make(2 * n))
    test.assertLess(t2, CATASTROPHE_SEC, "size %d: %s, over the %.0f s catastrophe limit" % (2 * n, _seconds(t2), CATASTROPHE_SEC))
    if t1 >= floor and t2 > GROWTH_RATIO_MAX * t1:
        # Over the limit on the first look. One noisy reading (a busy CI runner stalling one size) can do that to a linear gate
        # (measured x3.2 once against x1.7 to x2.25 on five sizes), and a quadratic one stays over it, so both sizes are read
        # ONE more time and the smaller reading of each size counts. Only a failure costs the second pair of readings.
        t1 = min(t1, best_cpu(make(n)))
        t2 = min(t2, best_cpu(make(2 * n)))
        test.assertLessEqual(t2, GROWTH_RATIO_MAX * t1,
                             "not linear: %s at size %d, %s at size %d (x%.1f, limit x%.1f, the smaller of two readings of each)"
                             % (_seconds(t1), n, _seconds(t2), 2 * n, t2 / t1 if t1 else math.inf, GROWTH_RATIO_MAX))


def describe(seconds, cutoff=CUTOFF_SEC):
    """'0.123 s', or the cut-off text for math.inf."""
    if seconds == math.inf:
        return "cut off after %.1f s (over the %.1f s ceiling, not linear)" % (cutoff, LINEAR_CEILING_SEC)
    return "%.3f s" % seconds
