// The fixed layout of the fleet live graph (web/modules/fleet-live-layout.js): pure geometry, so the no-overlap, the
// capacity and the cluster rules are cells. The main agent is in the centre; the others sit on the ellipse, grouped by
// tenant cluster.
import { describe, it, expect } from 'vitest'
import { BOX, CHIP_BOX, LABEL_W, MAX_RING, NAME_BOX, RING_BASE, layoutFleet, overlap } from '../../web/modules/fleet-live-layout.js'

function ids(n: number, prefix = 'agent-') {
  return Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`)
}

describe('layoutFleet', () => {
  it('puts the main agent in the centre of the box', () => {
    const order = ['main', ...ids(13)]
    const { positions } = layoutFleet({ order, clusters: [], mainId: 'main' })
    expect(positions.get('main')).toEqual({ x: BOX.w / 2, y: BOX.h / 2 })
  })

  it('places the whole fleet of the plan (the main agent and thirteen others) with no overlapping label boxes, inside the box', () => {
    const order = ['main', ...ids(13)]
    const { positions, hidden } = layoutFleet({ order, clusters: [{ id: 't', nodeIds: order }], mainId: 'main' })
    expect(positions.size).toBe(14)
    expect(hidden).toEqual([])
    expect(overlap(positions)).toBeNull()
    for (const [id, p] of positions) {
      expect(p.x + NAME_BOX.x0, id).toBeGreaterThanOrEqual(0)
      expect(p.x + NAME_BOX.x1, id).toBeLessThanOrEqual(BOX.w)
      expect(p.y + NAME_BOX.y0, id).toBeGreaterThanOrEqual(0)
      expect(p.y + CHIP_BOX.y1, id).toBeLessThanOrEqual(BOX.h)
    }
  })

  it('keeps the fourteen of the all-tenant view clear when they form two clusters (the gap between clusters costs room)', () => {
    const order = ['main', ...ids(13)]
    const clusters = [{ id: 'one', nodeIds: order.slice(0, 9) }, { id: 'two', nodeIds: order.slice(9) }]
    const { positions, hidden } = layoutFleet({ order, clusters, mainId: 'main' })
    expect(positions.size).toBe(14)
    expect(hidden).toEqual([])
    expect(overlap(positions)).toBeNull()
  })

  it('draws no more than MAX_RING, names the rest as hidden in snapshot order, and still never overlaps', () => {
    const count = MAX_RING + 6
    const order = ['main', ...ids(count - 1)]
    const { positions, hidden } = layoutFleet({ order, clusters: [], mainId: 'main' })
    expect(positions.size).toBe(MAX_RING + 1) // the main agent and the ring
    expect(hidden).toEqual(ids(count - 1).slice(MAX_RING))
    expect(overlap(positions)).toBeNull()
  })

  it.each([14, 20, 24])('with %i agents on the ring none is hidden, no label overlaps, and the box grows with the count', (n) => {
    const order = ['main', ...ids(n)]
    const { positions, hidden, box } = layoutFleet({ order, clusters: [], mainId: 'main' })
    expect(positions.size).toBe(n + 1)
    expect(hidden).toEqual([])
    expect(overlap(positions)).toBeNull()
    expect(box.w).toBeCloseTo(BOX.w * Math.max(1, n / RING_BASE), 1)
    expect(box.h).toBeCloseTo(BOX.h * Math.max(1, n / RING_BASE), 1)
    for (const p of positions.values()) {
      expect(p.x).toBeGreaterThanOrEqual(0)
      expect(p.x).toBeLessThanOrEqual(box.w)
      expect(p.y).toBeGreaterThanOrEqual(0)
      expect(p.y).toBeLessThanOrEqual(box.h)
    }
  })

  it('the base case keeps the base box, so the 13-agent picture is unchanged', () => {
    const order = ['main', ...ids(RING_BASE)]
    const { box } = layoutFleet({ order, clusters: [], mainId: 'main' })
    expect(box).toEqual({ w: BOX.w, h: BOX.h })
  })

  it('gives the same positions for the same input every time (no force, no drift between frames)', () => {
    const order = ['main', ...ids(9)]
    const input = { order, clusters: [{ id: 'a', nodeIds: order.slice(0, 5) }, { id: 'b', nodeIds: order.slice(5) }], mainId: 'main' }
    const first = [...layoutFleet(input).positions.entries()]
    const second = [...layoutFleet(input).positions.entries()]
    expect(second).toEqual(first)
  })

  it('groups the agents of one cluster into one arc, with a wider gap between two clusters', () => {
    const order = ids(8)
    const clusters = [{ id: 'one', nodeIds: order.slice(0, 5) }, { id: 'two', nodeIds: order.slice(5) }]
    const { positions } = layoutFleet({ order, clusters, mainId: null })
    const cx = BOX.w / 2
    const cy = BOX.h / 2
    // the angle of each node around the centre, in ring order
    const angles = order.map((id) => {
      const p = positions.get(id)!
      return Math.atan2(p.y - cy, p.x - cx)
    })
    const gaps = angles.slice(1).map((a, i) => {
      let d = a - angles[i]
      while (d < 0) d += 2 * Math.PI
      return d
    })
    const within = gaps.filter((_, i) => i !== 4)
    const between = gaps[4]
    expect(Math.min(...within)).toBeGreaterThan(0)
    expect(between).toBeGreaterThan(Math.max(...within))
  })

  it('places an agent that no cluster names after the named clusters, in snapshot order', () => {
    const order = ['main', 'x', 'a', 'y', 'b']
    const clusters = [{ id: 'one', nodeIds: ['a', 'b'] }]
    const { positions } = layoutFleet({ order, clusters, mainId: 'main' })
    expect(positions.size).toBe(5)
    const norm = (id: string) => {
      const p = positions.get(id)!
      // clockwise from the top, starting at 0
      const a = Math.atan2(p.y - BOX.h / 2, p.x - BOX.w / 2)
      return (a + Math.PI / 2 + 2 * Math.PI) % (2 * Math.PI)
    }
    expect(norm('a')).toBeLessThan(norm('b'))
    expect(norm('b')).toBeLessThan(norm('x'))
    expect(norm('x')).toBeLessThan(norm('y'))
  })

  it('leaves the centre empty when the main agent is not in the picture, and handles an empty fleet', () => {
    const { positions } = layoutFleet({ order: ids(3), clusters: [], mainId: 'missing' })
    expect(positions.has('missing')).toBe(false)
    expect(positions.size).toBe(3)
    const empty = layoutFleet({ order: [], clusters: [], mainId: null })
    expect(empty.positions.size).toBe(0)
    expect(empty.hidden).toEqual([])
  })
})

describe('overlap', () => {
  it('finds two agents whose label boxes touch, and nothing when they do not', () => {
    const touching = new Map([['a', { x: 100, y: 100 }], ['b', { x: 100 + LABEL_W - 1, y: 100 }]])
    expect(overlap(touching)).toEqual(['a', 'b'])
    const apart = new Map([['a', { x: 100, y: 100 }], ['b', { x: 100 + LABEL_W, y: 100 }]])
    expect(overlap(apart)).toBeNull()
    // the name box of b starts where the name box of a ends: they touch and do not overlap
    // b's name box starts where a's chip ends: stacked exactly that far apart, they touch and do not overlap
    const stacked = new Map([['a', { x: 100, y: 100 }], ['b', { x: 100, y: 100 + CHIP_BOX.y1 + Math.abs(NAME_BOX.y0) }]])
    expect(overlap(stacked)).toBeNull()
    // a chip under a and a name box of b collide when b starts inside the chip's band
    const chipHit = new Map([['a', { x: 100, y: 100 }], ['b', { x: 100, y: 100 + CHIP_BOX.y0 + 5 }]])
    expect(overlap(chipHit)).toEqual(['a', 'b'])
  })
})
