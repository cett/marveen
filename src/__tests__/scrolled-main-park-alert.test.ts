import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { decideScrolledParkAlert, nextScrolledParkAlerted } from '../web/channel-monitor.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

// The main session's input box is scrolled and the soft recovery has used its whole budget: nothing acts on it, so the
// operator is told once per PARK EPISODE, without the text. The episode runs until the box is proven empty; a busy or
// unreadable tick proves nothing and does not reopen it, and text that changes inside the episode is the same episode.

const MAX = 4
const parkedTick = { parked: true, scrolled: true, attempts: MAX, maxAttempts: MAX }

describe('decideScrolledParkAlert', () => {
  it('a scrolled box at the attempt budget alerts once in an episode', () => {
    const first = decideScrolledParkAlert({ ...parkedTick, alerted: false })
    expect(first).toEqual({ alert: true, alerted: true })
    expect(decideScrolledParkAlert({ ...parkedTick, alerted: first.alerted }).alert).toBe(false)
  })

  it('text that changes inside the same episode does not alert again', () => {
    // the same episode: the text changed, the attempts restarted and climbed back to the budget
    const r = decideScrolledParkAlert({ parked: true, scrolled: true, attempts: MAX, maxAttempts: MAX, alerted: true })
    expect(r.alert).toBe(false)
    expect(r.alerted).toBe(true)
  })

  it('below the attempt budget there is no alert', () => {
    const r = decideScrolledParkAlert({ ...parkedTick, attempts: MAX - 1, alerted: false })
    expect(r).toEqual({ alert: false, alerted: false })
  })

  it('a box that is not scrolled is not alerted by this path (today\'s behaviour)', () => {
    const r = decideScrolledParkAlert({ ...parkedTick, scrolled: false, alerted: false })
    expect(r).toEqual({ alert: false, alerted: false })
  })

  it('a busy or unreadable tick (not parked) neither alerts nor closes the episode', () => {
    const r = decideScrolledParkAlert({ ...parkedTick, parked: false, alerted: true })
    expect(r).toEqual({ alert: false, alerted: true })
  })
})

describe('nextScrolledParkAlerted: only a proven-empty box closes the episode', () => {
  it('a busy or unreadable tick keeps the episode open', () => {
    expect(nextScrolledParkAlerted(true, false)).toBe(true)
  })

  it('a proven-empty box closes it', () => {
    expect(nextScrolledParkAlerted(true, true)).toBe(false)
  })

  it('a proven-empty box with no open episode stays closed', () => {
    expect(nextScrolledParkAlerted(false, true)).toBe(false)
  })
})

// The same per-tick order the monitor runs: close the episode on a proven-empty box first, then decide on the parked branch.
type Tick = { parked: boolean; scrolled: boolean; attempts: number; provenEmpty: boolean }
function runTicks(ticks: Tick[]): boolean[] {
  let alerted = false
  return ticks.map((t) => {
    alerted = nextScrolledParkAlerted(alerted, t.provenEmpty)
    const d = decideScrolledParkAlert({ parked: t.parked, scrolled: t.scrolled, attempts: t.attempts, maxAttempts: MAX, alerted })
    alerted = d.alerted
    return d.alert
  })
}

describe('one alert per park episode, across the monitor ticks', () => {
  const park = { parked: true, scrolled: true, attempts: MAX, provenEmpty: false }
  const busy = { parked: false, scrolled: false, attempts: 0, provenEmpty: false }
  const empty = { parked: false, scrolled: false, attempts: 0, provenEmpty: true }

  it('parked, text changes, busy tick, parked again: one alert in total', () => {
    expect(runTicks([park, park, busy, park, park])).toEqual([true, false, false, false, false])
  })

  it('a proven-empty box then a new parking alerts again', () => {
    expect(runTicks([park, busy, empty, park])).toEqual([true, false, false, true])
  })
})

// Wiring: the reset and the decision sit in maybeRestartWedgedMainChannel, and the alert text never carries the text.
describe('the scrolled-park alert is wired into the main wedge check', () => {
  const src = readFileSync(join(__dirname, '../web/channel-monitor.ts'), 'utf-8')
  const start = src.indexOf('function maybeRestartWedgedMainChannel(')
  const end = src.indexOf('\n}\n', start)
  const body = src.slice(start, end)

  it('the episode is closed on a proven-empty box before the early return for an unparked tick', () => {
    const reset = body.indexOf('nextScrolledParkAlerted(scrolledParkAlerted, mainInputBoxProvenEmpty(plain, dimStripped))')
    expect(reset).toBeGreaterThan(-1)
    expect(reset).toBeLessThan(body.indexOf('if (!parked) return'))
  })

  it('the decision runs on the skip branch, before the alert branch', () => {
    const skip = body.indexOf("if (action === 'skip') {")
    const decide = body.indexOf('decideScrolledParkAlert({', skip)
    expect(skip).toBeGreaterThan(-1)
    expect(decide).toBeGreaterThan(skip)
    expect(decide).toBeLessThan(body.indexOf("if (action === 'alert') {"))
  })

  it('the alert text does not interpolate the parked text', () => {
    const alertAt = body.indexOf('sendAlert(`⚠️ A ${MAIN')
    expect(alertAt).toBeGreaterThan(-1)
    const line = body.slice(alertAt, body.indexOf('\n', alertAt))
    expect(line).not.toMatch(/parkedSig|parked|state\.|\$\{parked/)
  })
})
