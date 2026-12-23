// Fleet live view: the fixed layout of the graph. Pure geometry, no DOM.
//
// The main agent sits in the centre. Every other agent sits on one ellipse around it, in the order of the snapshot,
// grouped by tenant cluster: a cluster is one arc, and a wider gap separates two clusters. Nothing is force-directed,
// so the picture does not move between two frames.
//
// One ring holds RING_CAPACITY agents besides the main agent, with no label overlap: 13 + the main agent is the 14 of
// the plan. An inner ring would come into the centre where the main agent sits, so an agent beyond the capacity is not
// drawn: layoutFleet names it in `hidden`, and the view says how many are hidden.
//
// The box is the 1150 x 790 view box of the graph. A node is drawn with a radius of NODE_RADIUS, and its name and state
// line take a label box of LABEL_W x LABEL_TOP/LABEL_BOTTOM; overlap() checks that label boxes never touch.

/** the view box the layout is computed for */
export const BOX = Object.freeze({ w: 1150, h: 860 })
/** the ellipse of the ring (radii in view-box units); the chips under the bottom nodes must stay inside BOX.h */
export const OUTER = Object.freeze({ rx: 470, ry: 330 })
/** agents on the ring besides the main agent; more are hidden, see the header */
export const RING_CAPACITY = 13
/** the avatar radius of a node */
export const NODE_RADIUS = 30
/**
 * The boxes one node takes, relative to its centre. The name box is the avatar, the name and the state line; the chip box
 * is the tool or block chip under it, which is never wider than CHIP_W (the renderer enforces it). overlap() checks both.
 */
export const LABEL_W = 150
export const NAME_BOX = Object.freeze({ x0: -LABEL_W / 2, x1: LABEL_W / 2, y0: -40, y1: 74 })
export const CHIP_W = 90
export const CHIP_BOX = Object.freeze({ x0: -CHIP_W / 2, x1: CHIP_W / 2, y0: 78, y1: 96 })
/** the empty angle (radians) between two tenant clusters on the ring */
export const CLUSTER_GAP = 0.08

/**
 * Lay out the agents.
 * @param {{order: string[], clusters: Array<{id: string, nodeIds: string[]}>, mainId: string|null}} input
 * @returns {{positions: Map<string, {x: number, y: number}>, hidden: string[]}} the centre of every drawn agent, and the
 *   agents that do not fit on the ring, in snapshot order
 */
export function layoutFleet(input) {
  const { order, clusters = [], mainId = null } = input
  const positions = new Map()
  const cx = BOX.w / 2
  const cy = BOX.h / 2
  if (mainId != null && order.includes(mainId)) positions.set(mainId, { x: cx, y: cy })

  const others = order.filter((id) => id !== mainId)
  // cluster index of each agent; an agent in no cluster forms its own group after the named ones
  const clusterOf = new Map()
  clusters.forEach((c, index) => {
    for (const id of c.nodeIds) if (!clusterOf.has(id)) clusterOf.set(id, index)
  })
  const grouped = others
    .map((id, index) => ({ id, index, group: clusterOf.get(id) ?? clusters.length }))
    .sort((a, b) => a.group - b.group || a.index - b.index)

  const placed = grouped.slice(0, RING_CAPACITY)
  const hidden = grouped.slice(RING_CAPACITY).map((m) => m.id)
  placeRing(placed, positions, cx, cy)
  return { positions, hidden }
}

function placeRing(members, positions, cx, cy) {
  const groupCount = new Set(members.map((m) => m.group)).size
  const gaps = groupCount > 1 ? groupCount * CLUSTER_GAP : 0
  const step = (2 * Math.PI - gaps) / Math.max(1, members.length)
  // start at the top (-90 degrees) and go clockwise; a cluster opens with half a gap
  let angle = -Math.PI / 2 + (groupCount > 1 ? CLUSTER_GAP / 2 : 0)
  let previousGroup = members.length ? members[0].group : null
  for (const member of members) {
    if (member.group !== previousGroup) {
      angle += CLUSTER_GAP
      previousGroup = member.group
    }
    positions.set(member.id, {
      x: round(cx + OUTER.rx * Math.cos(angle)),
      y: round(cy + OUTER.ry * Math.sin(angle)),
    })
    angle += step
  }
}

function round(n) {
  return Math.round(n * 100) / 100
}

/**
 * The first pair of agents whose label boxes touch, or null. Used by the tests and by the renderer's guard.
 * @param {Map<string, {x: number, y: number}>} positions
 * @returns {[string, string] | null}
 */
export function overlap(positions) {
  const ids = [...positions.keys()]
  const boxesOf = (p) => [NAME_BOX, CHIP_BOX].map((b) => ({ x0: p.x + b.x0, x1: p.x + b.x1, y0: p.y + b.y0, y1: p.y + b.y1 }))
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const pa = boxesOf(positions.get(ids[i]))
      const pb = boxesOf(positions.get(ids[j]))
      for (const a of pa) {
        for (const b of pb) {
          if (a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1) return [ids[i], ids[j]]
        }
      }
    }
  }
  return null
}
