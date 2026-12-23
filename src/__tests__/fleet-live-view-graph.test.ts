// The geometry and labels of the fleet live graph (web/modules/fleet-live-graph.js): the curve between two nodes, the
// avatar colour and initials, the packet chip width and the dash of the context arc. The DOM part is checked in the
// browser by the QA pass; these helpers are pure.
import { describe, it, expect } from 'vitest'
import { arcDash, avatarHue, chipWidth, CHIP_MAX, CHIP_TEXT_MAX, curveControl, curvePath, initialsOf, packetWidth, pointOnCurve } from '../../web/modules/fleet-live-graph.js'
import { CHIP_W } from '../../web/modules/fleet-live-layout.js'

describe('the curve of an edge', () => {
  it('starts at a and ends at b, and the middle is bent to one side only', () => {
    const a = { x: 100, y: 100 }
    const b = { x: 500, y: 300 }
    expect(pointOnCurve(a, b, 0)).toEqual(a)
    const end = pointOnCurve(a, b, 1)
    expect(end.x).toBeCloseTo(b.x)
    expect(end.y).toBeCloseTo(b.y)
    const mid = pointOnCurve(a, b, 0.5)
    const straight = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    expect(Math.hypot(mid.x - straight.x, mid.y - straight.y)).toBeGreaterThan(0)
  })

  it('bends the same way from either side (the control point is the same for the pair in one direction)', () => {
    const a = { x: 0, y: 0 }
    const b = { x: 300, y: 0 }
    expect(curveControl(a, b).y).toBeGreaterThan(0)
    expect(curveControl(b, a).y).toBeLessThan(0)
  })

  it('caps the bend at 46 units, however long the edge', () => {
    const a = { x: 0, y: 0 }
    const b = { x: 2000, y: 0 }
    const c = curveControl(a, b)
    expect(Math.abs(c.y - 0)).toBeLessThanOrEqual(46)
  })

  it('writes the path from numbers only', () => {
    expect(curvePath({ x: 1, y: 2 }, { x: 3, y: 4 })).toMatch(/^M 1 2 Q [-\d.]+ [-\d.]+ 3 4$/)
  })
})

describe('avatar and label helpers', () => {
  it('gives the same hue for the same id, always inside 0..359', () => {
    expect(avatarHue('agent-a')).toBe(avatarHue('agent-a'))
    for (const id of ['agent-a', 'agent-b', 'x', 'a-much-longer-agent-identifier']) {
      const hue = avatarHue(id)
      expect(hue).toBeGreaterThanOrEqual(0)
      expect(hue).toBeLessThan(360)
    }
  })

  it('takes two characters for the initials, upper case, and copes with an empty or short label', () => {
    expect(initialsOf('agent one')).toBe('AG')
    expect(initialsOf('Ő')).toBe('Ő')
    expect(initialsOf('  x  ')).toBe('X')
    expect(initialsOf(null)).toBe('')
  })
})

describe('chips and arcs', () => {
  it('sizes a packet chip to its text and caps it', () => {
    expect(packetWidth('')).toBeCloseTo(14)
    expect(packetWidth('x'.repeat(10))).toBeCloseTo(10 * 4.9 + 14)
    expect(packetWidth('x'.repeat(500))).toBe(440)
  })

  it('never makes a node chip wider than a node label box, and cuts its text so the text fits', () => {
    expect(chipWidth('')).toBeCloseTo(12)
    expect(chipWidth('x'.repeat(CHIP_TEXT_MAX))).toBeLessThanOrEqual(CHIP_W)
    expect(chipWidth('x'.repeat(500))).toBe(CHIP_MAX)
    expect(CHIP_MAX).toBe(CHIP_W)
    expect(chipWidth('x'.repeat(CHIP_TEXT_MAX + 1))).toBe(CHIP_W) // the cut text is always this long at most
  })

  it('draws the context arc as a dash of the percent, and an unknown percent as a short dash', () => {
    expect(arcDash(50, 200)).toBe('100.00 200.00')
    expect(arcDash(null, 200)).toBe('2.5 7')
  })
})
