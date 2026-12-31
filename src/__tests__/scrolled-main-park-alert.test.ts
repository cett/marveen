import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { decideScrolledParkAlert } from '../web/channel-monitor.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

// The main session's input box is scrolled and the soft recovery has used its whole budget: nothing acts on it, so the
// operator is told once per parked text, without the text. An emptied box resets it.

const MAX = 4
const base = { parked: true, scrolled: true, attempts: MAX, maxAttempts: MAX, parkedSig: 'long parked text A', alertedSig: null as string | null }

describe('decideScrolledParkAlert', () => {
  it('a scrolled box at the attempt budget alerts once', () => {
    const first = decideScrolledParkAlert(base)
    expect(first.alert).toBe(true)
    expect(first.alertedSig).toBe('long parked text A')
    // the next tick, same parked text: no second alert
    const second = decideScrolledParkAlert({ ...base, alertedSig: first.alertedSig })
    expect(second.alert).toBe(false)
    expect(second.alertedSig).toBe('long parked text A')
  })

  it('below the attempt budget there is no alert', () => {
    const r = decideScrolledParkAlert({ ...base, attempts: MAX - 1 })
    expect(r.alert).toBe(false)
    expect(r.alertedSig).toBeNull()
  })

  it('a new parking (different text) alerts again', () => {
    const r = decideScrolledParkAlert({ ...base, parkedSig: 'another parked text B', alertedSig: 'long parked text A' })
    expect(r.alert).toBe(true)
    expect(r.alertedSig).toBe('another parked text B')
  })

  it('an emptied box resets the alert, so the same text parked again alerts again', () => {
    const emptied = decideScrolledParkAlert({ ...base, parked: false, parkedSig: null, alertedSig: 'long parked text A' })
    expect(emptied.alert).toBe(false)
    expect(emptied.alertedSig).toBeNull()
    const again = decideScrolledParkAlert({ ...base, alertedSig: emptied.alertedSig })
    expect(again.alert).toBe(true)
  })

  it('a box that is not scrolled is not alerted by this path (today\'s behaviour)', () => {
    const r = decideScrolledParkAlert({ ...base, scrolled: false })
    expect(r.alert).toBe(false)
    expect(r.alertedSig).toBeNull()
  })
})

// Wiring: the decision runs on the skip branch of the main wedge check, and the alert text never carries the parked text.
describe('the scrolled-park alert is wired on the main wedge skip branch', () => {
  const src = readFileSync(join(__dirname, '../web/channel-monitor.ts'), 'utf-8')
  const start = src.indexOf('function maybeRestartWedgedMainChannel(')
  const end = src.indexOf('\n}\n', start)
  const body = src.slice(start, end)

  it('the decision is called inside the skip branch, before the early return', () => {
    const skip = body.indexOf("if (action === 'skip') {")
    expect(skip).toBeGreaterThan(-1)
    expect(body.indexOf('decideScrolledParkAlert({', skip)).toBeGreaterThan(skip)
    expect(body.indexOf('decideScrolledParkAlert({', skip)).toBeLessThan(body.indexOf("if (action === 'alert') {"))
  })

  it('the alert text does not interpolate the parked signature or the box text', () => {
    const alertAt = body.indexOf('sendAlert(`⚠️ A ${MAIN')
    expect(alertAt).toBeGreaterThan(-1)
    const line = body.slice(alertAt, body.indexOf('\n', alertAt))
    expect(line).not.toMatch(/parkedSig|parked|state\.|\$\{parked/)
  })
})
