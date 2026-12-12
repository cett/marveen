"""The one timing ceiling of the linear-time gate tests. Imported by them; not a test (the runner takes *.test.py only).

These tests feed a 550 kB hostile input to a gate function and check that it answers in linear time. The ceiling
therefore separates a linear scan from a quadratic one; it is not a claim about how fast a machine is. The old
quadratic patterns need seconds already at 40 kB and from tens of seconds to many minutes at 550 kB, the linear code
needs well under 0.3 s on a loaded machine (20 runs, 20 busy loops on 10 cpus, 5 tests at once: worst 0.26 s), so a
2 s ceiling still tells them apart, and a slow shared CI runner cannot trip it (a run measured 0.304 s against the
earlier 0.3 s ceiling).

Raise it only together with a measurement: the ceiling must stay far below the time of the quadratic pattern.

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


def describe(seconds, cutoff=CUTOFF_SEC):
    """'0.123 s', or the cut-off text for math.inf."""
    if seconds == math.inf:
        return "cut off after %.1f s (over the %.1f s ceiling, not linear)" % (cutoff, LINEAR_CEILING_SEC)
    return "%.3f s" % seconds
