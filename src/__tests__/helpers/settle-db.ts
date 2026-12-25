// Waiting for work nobody hands a promise for (the schedule runner's tick is `void runCheck()` behind setInterval) on
// PostgreSQL, where every database call is real socket I/O that a fake clock does not wait for. The calls of the facade
// are counted; `settle()` returns when none is in flight and none starts for a number of event-loop turns, so a cell can
// also assert that something did NOT happen.
//
// What it does not see: real I/O that is not a database call (a child process). A cell that drives one polls for its
// effect. Use with fake timers that leave `setImmediate` real.

import { vi } from 'vitest'
import { dbx } from '../../db.js'

const realImmediate = globalThis.setImmediate
const QUIET_TURNS = 20
const SETTLE_TIMEOUT_NS = 10_000_000_000n
const STEP_MS = 1_000

export interface DbSettler {
  /** Resolves when no facade call is in flight. */
  settle(): Promise<void>
  /** Advances the fake clock in one second steps and settles after each, so a tick finishes before the next one is due. */
  advance(ms: number): Promise<void>
  restore(): void
}

export function trackDbCalls(): DbSettler {
  let inFlight = 0
  const spies = (['get', 'all', 'run', 'exec', 'tx'] as const).map((method) => {
    const real = dbx[method] as (...args: unknown[]) => Promise<unknown>
    return vi.spyOn(dbx, method).mockImplementation(((...args: unknown[]) => {
      inFlight++
      return real.apply(dbx, args).finally(() => { inFlight-- })
    }) as never)
  })

  async function settle(): Promise<void> {
    const deadline = process.hrtime.bigint() + SETTLE_TIMEOUT_NS
    let quiet = 0
    while (quiet < QUIET_TURNS) {
      await new Promise<void>((resolve) => realImmediate(resolve))
      await vi.advanceTimersByTimeAsync(0)
      quiet = inFlight === 0 ? quiet + 1 : 0
      if (process.hrtime.bigint() > deadline) throw new Error(`settle: still ${inFlight} database call(s) in flight`)
    }
  }

  return {
    settle,
    async advance(ms) {
      for (let left = ms; left > 0; left -= STEP_MS) {
        await vi.advanceTimersByTimeAsync(Math.min(STEP_MS, left))
        await settle()
      }
    },
    restore() {
      for (const spy of spies) spy.mockRestore()
    },
  }
}
