// A new instance of the schedule runner module (empty in-flight map, alert sets and skip tracker) over the SAME database
// layer as the test. `vi.resetModules()` cannot do this under `useTestDb`: it also gives a new db layer, which has no
// test backend. The mocks of the calling test file apply to the copy as well. Modules the runner imports are NOT
// re-evaluated, and config.ts has read the environment once (set SCHEDULER_TZ in vi.hoisted).

type Runner = typeof import('../../web/schedule-runner.js')

let copies = 0
let last: Runner | undefined

export async function freshScheduleRunner(): Promise<Runner> {
  const runner = (await import(/* @vite-ignore */ `../../web/schedule-runner.js?copy=${++copies}`)) as Runner
  if (runner === last) throw new Error('freshScheduleRunner: got the previous instance back')
  last = runner
  return runner
}

/** The clock functions to fake. `setImmediate` stays real: helpers/settle-db.ts waits on it. */
export const RUNNER_FAKE_TIMERS = ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const
