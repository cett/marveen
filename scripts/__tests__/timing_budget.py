"""The one timing ceiling of the linear-time gate tests. Imported by them; not a test (the runner takes *.test.py only).

These tests feed a 550 kB hostile input to a gate function and check that it answers in linear time. The ceiling
therefore separates a linear scan from a quadratic one; it is not a claim about how fast a machine is. The old
quadratic patterns need seconds already at 40 kB and from tens of seconds to many minutes at 550 kB, the linear code
needs well under 0.3 s on a loaded machine (20 runs, 20 busy loops on 10 cpus, 5 tests at once: worst 0.26 s), so a
2 s ceiling still tells them apart, and a slow shared CI runner cannot trip it (a run measured 0.304 s against the
earlier 0.3 s ceiling).

Raise it only together with a measurement: the ceiling must stay far below the time of the quadratic pattern.

The destructive-gate TestCost classes do not use that absolute ceiling any more: they call assert_linear_cpu(), which reads the CPU
time at n and at 4n (three alternating rounds, the smallest reading of each size) and fails on a growth above 8.0 (a linear gate
grows x4, a quadratic one x16). A fixed ceiling failed on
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


# The ratio check of assert_linear_cpu reads the CPU time at n and at 4n: a linear gate answers 4n in about 4 times the CPU time of
# n, a quadratic one in about 16 times (a cubic one in 64). 8.0 is the geometric middle between 4 and 16, a factor of 2 from
# both, so a noisy reading (measured: a linear gate at x3.2 to x3.5 against a limit of 3.0 at n -> 2n) has room, and a quadratic
# gate is still well over the limit.
GROWTH_RATIO_MAX = 8.0
# The size factor between the two readings.
GROWTH_SIZE_FACTOR = 4
# The readings are taken in this many rounds, each round one reading at n and one at 4n, alternately, and the smallest reading of
# each size counts: a stall of the machine hits one round, not one size (the old order read all of one size first).
GROWTH_ROUNDS = 3
# Below this CPU time the reading at n is mostly start-up and timer noise, so its ratio says nothing; a call that small is
# covered by the catastrophe limit alone.
GROWTH_FLOOR_SEC = 0.05
# The CPU time no reading may reach, at either size: the guard that does not depend on the ratio (a reading at n under the
# floor, a shape that is slow from its first byte). Far above the linear time (well under 3 s at 500 kB on a loaded machine),
# far below a quadratic one (seconds already at 40 kB, minutes at 550 kB).
CATASTROPHE_SEC = 8.0


def _seconds(value):
    return "no result within the %.0f s wall guard" % CPU_WALL_GUARD_SEC if value == math.inf else "%.3f s" % value


def assert_linear_cpu(test, make, n, floor=GROWTH_FLOOR_SEC, measure=None):
    """Fail `test` unless the gate's CPU time grows about linearly from input size n to 4n.

    `make(size)` builds the input of that size and returns the zero-argument callable to measure (the same shape at both
    sizes, only longer). By default the readings are best_cpu(..., runs=1), so only for a callable that runs in-process.
    `measure(fn)` replaces that reading: it runs fn once and returns its CPU seconds (a gate run as a subprocess passes a
    RUSAGE_CHILDREN delta, which is the only CPU a subprocess has; no fork is needed then). There are
    GROWTH_ROUNDS rounds, each one reading at n and then one at 4n, and the smallest reading of each size counts (t1, t2). It fails when
      - t1 or t2 reaches CATASTROPHE_SEC (or a size never finishes in any round), or
      - t1 is at least `floor` and t2 is more than GROWTH_RATIO_MAX times t1.
    A ratio, not an absolute ceiling, decides the linearity: the same shape costs more on a slower runner at both sizes, and
    the ratio stays; a fixed 2 s ceiling failed on a loaded machine with the linear code. The ratio is read from n to 4n and
    against 8.0, a factor of 2 from the linear (4) and from the quadratic (16) growth, because 2n against 3.0 left a linear gate
    only x1.2 from the limit on a busy runner (measured x3.2 and x3.5). The 8 s limit only catches the catastrophe. Keep 4 * n
    under any size cap of the gate, or the largest input is refused at once and the ratio is empty."""
    small, large = [], []
    reading = measure if measure is not None else (lambda fn: best_cpu(fn, runs=1))
    for _ in range(GROWTH_ROUNDS):
        small.append(reading(make(n)))
        large.append(reading(make(GROWTH_SIZE_FACTOR * n)))
    t1, t2 = min(small), min(large)
    test.assertLess(t1, CATASTROPHE_SEC, "size %d: %s, over the %.0f s catastrophe limit" % (n, _seconds(t1), CATASTROPHE_SEC))
    test.assertLess(t2, CATASTROPHE_SEC, "size %d: %s, over the %.0f s catastrophe limit"
                    % (GROWTH_SIZE_FACTOR * n, _seconds(t2), CATASTROPHE_SEC))
    if t1 >= floor:
        test.assertLessEqual(t2, GROWTH_RATIO_MAX * t1,
                             "not linear: %s at size %d, %s at size %d (x%.1f, limit x%.1f, the smallest of %d readings of each)"
                             % (_seconds(t1), n, _seconds(t2), GROWTH_SIZE_FACTOR * n, t2 / t1, GROWTH_RATIO_MAX, GROWTH_ROUNDS))


def describe(seconds, cutoff=CUTOFF_SEC):
    """'0.123 s', or the cut-off text for math.inf."""
    if seconds == math.inf:
        return "cut off after %.1f s (over the %.1f s ceiling, not linear)" % (cutoff, LINEAR_CEILING_SEC)
    return "%.3f s" % seconds
