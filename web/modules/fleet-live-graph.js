// Fleet live view: the SVG graph. The nodes, the edges, the packets that travel along them and the chips. It is the only
// module that touches the graph's DOM; the view (fleet-live.js) decides what is shown, this module draws it.
//
// Rules of the picture:
//   - a node is a state ring (class by tone), a context arc (its length is the percent; unknown = dashed grey, never 0),
//     an avatar, the name and the state word under it;
//   - a blocked node shows the block reason in an amber chip, any other node its last tool in a chip that fades with age;
//   - an approval waiting shows a blue chip above the node;
//   - an edge is as wide as its message count (see edgeWidth) and flashes when a message passes over it;
//   - a packet is a message in transit, with its first 80 characters; the full text is on the card, not here;
//   - every text is written with textContent, every attribute value comes from this module's own numbers or ids.
//
// Motion: a packet moves over PACKET_MS (half that at 2x). With reduced motion it does not move: it sits at the middle
// of its edge for PACKET_STATIC_MS. Pause stops tick(), so nothing moves while the user reads.

import { contextTone, edgeKey, edgeList, edgeWidth, lastToolStyle, preview, PREVIEW_CHARS, runningChip, toneOf, toolChip } from './fleet-live-state.js'
import { CHIP_W } from './fleet-live-layout.js'

const NS = 'http://www.w3.org/2000/svg'
/** the state ring around an avatar */
export const RING_RADIUS = 38
/** the context arc around the avatar */
export const CTX_RADIUS = 31
/** a packet travels its edge in this many ms at 1x */
export const PACKET_MS = 1800
/** a packet sits on its edge this long with reduced motion */
export const PACKET_STATIC_MS = 2500
/** a tool chip flashes this long after its tool ends */
export const FLASH_MS = 900
/** an edge flashes this long when a message passes */
export const EDGE_FLASH_MS = 800
/** the name under a node is cut to this many characters */
export const NAME_MAX = 18

function el(name, attrs = {}) {
  const node = document.createElementNS(NS, name)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  return node
}

function setText(node, text) {
  node.textContent = text == null ? '' : String(text)
}

/** The control point of the quadratic curve between two nodes: the same bend for the same pair, from either side. */
export function curveControl(a, b) {
  const mx = (a.x + b.x) / 2
  const my = (a.y + b.y) / 2
  const dx = b.x - a.x
  const dy = b.y - a.y
  const length = Math.hypot(dx, dy) || 1
  const offset = Math.min(46, length * 0.18)
  return { x: mx - (dy / length) * offset, y: my + (dx / length) * offset }
}

/** The point at fraction t (0..1) of the curve from a to b. */
export function pointOnCurve(a, b, t) {
  const c = curveControl(a, b)
  const u = 1 - t
  return {
    x: u * u * a.x + 2 * u * t * c.x + t * t * b.x,
    y: u * u * a.y + 2 * u * t * c.y + t * t * b.y,
  }
}

/** The SVG path data of the curve from a to b. Only numbers go into it. */
export function curvePath(a, b) {
  const c = curveControl(a, b)
  return `M ${a.x} ${a.y} Q ${c.x} ${c.y} ${b.x} ${b.y}`
}

/** A stable hue (0..359) for an avatar, from the agent id. */
export function avatarHue(id) {
  let hash = 0
  for (const ch of String(id)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0
  return hash % 360
}

/** The two letters of the avatar: the first two characters of the label, upper case. */
export function initialsOf(label) {
  return [...String(label ?? '').trim()].slice(0, 2).join('').toUpperCase()
}

/** The width of a packet chip for its text (about 4.9 px per character at the chip's font size). */
export function packetWidth(text) {
  return Math.min(440, [...String(text)].length * 4.9 + 14)
}

/** A node chip (tool, block, approval) is never wider than the label box of a node, so two neighbours never collide. */
export const CHIP_MAX = CHIP_W
/** the characters a node chip shows (about 6 px each at the chip's font size, with 12 px of padding) */
export const CHIP_TEXT_MAX = Math.floor((CHIP_MAX - 12) / 6)

/** The width of a node chip for its text. */
export function chipWidth(text) {
  return Math.min(CHIP_MAX, [...String(text)].length * 6 + 12)
}

/** The dash pattern of a context arc of `percent` (circumference `length`); unknown gets a short dash. */
export function arcDash(percent, length) {
  if (percent == null) return '2.5 7'
  return `${((length * percent) / 100).toFixed(2)} ${length.toFixed(2)}`
}

/**
 * Create the graph in an SVG element.
 * @param {SVGSVGElement} svg the element with the view box of the layout
 * @param {{onNodeClick: (id: string) => void, onPacketClick: (key: string) => void, reduced: boolean}} handlers
 */
export function createGraph(svg, handlers) {
  const layers = {
    edges: el('g', { class: 'fl-edges' }),
    nodes: el('g', { class: 'fl-nodes' }),
    packets: el('g', { class: 'fl-packets' }),
  }
  svg.replaceChildren(layers.edges, layers.nodes, layers.packets)
  const nodes = new Map()
  const edges = new Map()
  const packets = []
  const edgeFlash = new Map()
  let positions = new Map()
  let focusId = null

  function buildNode(id) {
    const g = el('g', { class: 'fl-node', 'data-id': id, tabindex: '0', role: 'button' })
    const ring = el('circle', { class: 'fl-ring', r: RING_RADIUS })
    const arc = el('circle', { class: 'fl-ctx', r: CTX_RADIUS, transform: 'rotate(-90)' })
    const avatar = el('circle', { class: 'fl-avatar', r: 24 })
    const initials = el('text', { class: 'fl-initials', y: 5, 'text-anchor': 'middle' })
    const name = el('text', { class: 'fl-name', y: 58, 'text-anchor': 'middle' })
    const state = el('text', { class: 'fl-state', y: 71, 'text-anchor': 'middle' })
    const toolGroup = el('g', { class: 'fl-chip fl-tool', visibility: 'hidden' })
    // the flash class is toggled by tick(), not by paint, so a repaint keeps it
    const toolRect = el('rect', { x: -110, y: 78, width: 220, height: 18, rx: 4 })
    const toolText = el('text', { x: 0, y: 90.5, 'text-anchor': 'middle' })
    toolGroup.append(toolRect, toolText)
    const blockGroup = el('g', { class: 'fl-chip fl-block', visibility: 'hidden' })
    const blockRect = el('rect', { x: -110, y: 78, width: 220, height: 18, rx: 4 })
    const blockText = el('text', { x: 0, y: 90.5, 'text-anchor': 'middle' })
    blockGroup.append(blockRect, blockText)
    // a waiting approval is a small badge beside the avatar (its count), inside the node's label box
    const apprGroup = el('g', { class: 'fl-appr', visibility: 'hidden' })
    const apprRect = el('circle', { cx: 30, cy: -34, r: 9 })
    const apprText = el('text', { x: 30, y: -30.5, 'text-anchor': 'middle' })
    apprGroup.append(apprRect, apprText)
    const title = el('title')
    g.append(ring, arc, avatar, initials, name, state, toolGroup, blockGroup, apprGroup, title)
    g.addEventListener('click', () => handlers.onNodeClick(id))
    g.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        handlers.onNodeClick(id)
      }
    })
    layers.nodes.appendChild(g)
    const entry = {
      g, ring, arc, avatar, initials, name, state, toolGroup, toolText, toolRect, blockGroup, blockText, blockRect,
      apprGroup, apprText, apprRect, title, toolFlashUntil: 0,
    }
    nodes.set(id, entry)
    return entry
  }

  return {
    /** The layout of the picture: the centre of every drawn node. Call when the set of nodes changes. */
    setPositions(next) {
      positions = next
      for (const [id, entry] of nodes) {
        if (!positions.has(id)) {
          entry.g.remove()
          nodes.delete(id)
        }
      }
      for (const [id, entry] of [...edges]) {
        if (!positions.has(entry.from) || !positions.has(entry.to)) {
          entry.path.remove()
          edges.delete(id)
        }
      }
    },

    /**
     * Draw the nodes, the chips and the edges from the view.
     * @param {object} view the view of fleet-live-state.js
     * @param {{nowSec: number, units: {sec: string, min: string}, t: (key: string, params?: object) => string}} ctx
     */
    update(view, ctx) {
      for (const id of positions.keys()) {
        const node = view.nodes.get(id)
        if (!node) continue
        const entry = nodes.get(id) ?? buildNode(id)
        paintNode(entry, node, id, ctx)
      }
      paintEdges(view)
    },

    /** Mark one node as the focus of the card. */
    setFocus(id) {
      focusId = id
      for (const [nodeId, entry] of nodes) entry.g.classList.toggle('fl-focus', nodeId === focusId)
    },

    /**
     * Start a packet on the edge from `from` to `to`. Returns false when one end is not drawn.
     * @param {{from: string, to: string, key: string, text: string}} message
     */
    spawnPacket(message, nowMs, speed, reduced) {
      const a = positions.get(message.from)
      const b = positions.get(message.to)
      if (!a || !b) return false
      const label = preview(message.text, PREVIEW_CHARS)
      const g = el('g', { class: 'fl-packet', tabindex: '0', role: 'button' })
      const width = packetWidth(label)
      const rect = el('rect', { x: -width / 2, y: -11, width, height: 18, rx: 4 })
      const text = el('text', { x: 0, y: 2, 'text-anchor': 'middle' })
      setText(text, label)
      g.append(rect, text)
      g.addEventListener('click', () => handlers.onPacketClick(message.key))
      g.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault()
          handlers.onPacketClick(message.key)
        }
      })
      layers.packets.appendChild(g)
      const packet = {
        g,
        a,
        b,
        key: message.key,
        start: nowMs,
        duration: reduced ? PACKET_STATIC_MS : PACKET_MS / Math.max(1, speed),
        reduced,
      }
      packets.push(packet)
      placePacket(packet, nowMs)
      edgeFlash.set(edgeKey(message.from, message.to), nowMs + EDGE_FLASH_MS)
      if (message.from !== message.to) edgeFlash.set(edgeKey(message.to, message.from), nowMs + EDGE_FLASH_MS)
      return true
    },

    /** Flash the last-tool chip of a node: a tool has just ended. */
    flashTool(agentId, nowMs) {
      const entry = nodes.get(agentId)
      if (entry) entry.toolFlashUntil = nowMs + FLASH_MS
    },

    /** Move the packets and end the flashes. Paused: nothing moves. */
    tick(nowMs, paused) {
      for (const [key, until] of edgeFlash) {
        if (until <= nowMs) edgeFlash.delete(key)
      }
      for (const entry of edges.values()) {
        entry.path.classList.toggle('fl-edge-flash', edgeFlash.has(entry.key))
      }
      for (const entry of nodes.values()) {
        entry.toolGroup.classList.toggle('fl-flash', entry.toolFlashUntil > nowMs)
      }
      if (paused) return
      for (let i = packets.length - 1; i >= 0; i -= 1) {
        const packet = packets[i]
        if (nowMs - packet.start >= packet.duration) {
          packet.g.remove()
          packets.splice(i, 1)
          continue
        }
        placePacket(packet, nowMs)
      }
    },

    /** The number of packets on the graph (for the tests and for the counters). */
    packetCount() {
      return packets.length
    },

    /** Drop everything the graph drew. */
    destroy() {
      svg.replaceChildren()
      nodes.clear()
      edges.clear()
      packets.length = 0
      edgeFlash.clear()
    },
  }

  function placePacket(packet, nowMs) {
    const t = packet.reduced ? 0.5 : Math.min(1, Math.max(0, (nowMs - packet.start) / packet.duration))
    const p = pointOnCurve(packet.a, packet.b, t)
    packet.g.setAttribute('transform', `translate(${p.x.toFixed(2)} ${p.y.toFixed(2)})`)
  }

  function paintNode(entry, node, id, ctx) {
    const tone = toneOf(node)
    const label = node.label
    entry.g.setAttribute('class', `fl-node fl-tone-${tone}${focusId === id ? ' fl-focus' : ''}`)
    const pos = positions.get(id)
    entry.g.setAttribute('transform', `translate(${pos.x} ${pos.y})`)
    const stateText = ctx.t(`fleet.live.tone.${tone}`)
    entry.g.setAttribute('aria-label', `${label}, ${stateText}`)
    entry.avatar.setAttribute('fill', `hsl(${avatarHue(id)} 45% 52%)`)
    setText(entry.initials, initialsOf(label))
    setText(entry.name, preview(label, NAME_MAX))
    setText(entry.state, stateText)
    setText(entry.title, `${label}, ${stateText}`)
    const circumference = 2 * Math.PI * CTX_RADIUS
    const cTone = contextTone(node.contextPercent)
    entry.arc.setAttribute('class', `fl-ctx fl-ctx-${cTone}`)
    entry.arc.setAttribute('stroke-dasharray', arcDash(node.contextPercent, circumference))
    entry.arc.setAttribute('stroke-dashoffset', '0')

    const blocked = node.blackboard && node.blackboard.status === 'blocked'
    // a running call (pulsing) takes the tool slot over the last tool; a blocked node shows its block chip instead
    const running = blocked ? null : runningChip(node)
    const tool = blocked || running ? null : toolChip(node, ctx.nowSec, ctx.units)
    const chip = running || tool
    entry.blockGroup.setAttribute('visibility', blocked ? 'visible' : 'hidden')
    if (blocked) {
      setText(entry.blockText, preview(node.blackboard.blockedReason || node.blackboard.summary || '', CHIP_TEXT_MAX))
      sizeChip(entry.blockRect, entry.blockText.textContent)
    }
    entry.toolGroup.setAttribute('visibility', chip ? 'visible' : 'hidden')
    entry.toolGroup.setAttribute('opacity', tool ? tool.opacity.toFixed(2) : '1')
    entry.toolGroup.classList.toggle('fl-tool-error', Boolean(tool && !tool.ok))
    entry.toolGroup.classList.toggle('fl-tool-running', Boolean(running))
    // the last tool is grey only when the server says it does not know whether a call runs (false); an absent flag
    // (null, a dashboard without the field) keeps the plain chip
    entry.toolGroup.classList.toggle('fl-tool-unknown', Boolean(tool && lastToolStyle(node) === 'unknown'))
    if (chip) {
      setText(entry.toolText, preview(chip.text, CHIP_TEXT_MAX))
      sizeChip(entry.toolRect, entry.toolText.textContent)
    }

    const approvals = node.approvals.length
    entry.apprGroup.setAttribute('visibility', approvals > 0 ? 'visible' : 'hidden')
    if (approvals > 0) {
      setText(entry.apprText, approvals > 9 ? '9+' : String(approvals))
      entry.apprGroup.setAttribute('aria-label', ctx.t('fleet.live.approvals', { n: approvals }))
    }
  }

  function sizeChip(rect, text) {
    const width = chipWidth(text)
    rect.setAttribute('x', String(-width / 2))
    rect.setAttribute('width', String(width))
  }

  function paintEdges(view) {
    const list = edgeList(view)
    const maxCount = list.reduce((m, e) => Math.max(m, e.count), 0)
    const seen = new Set()
    for (const edge of list) {
      const a = positions.get(edge.from)
      const b = positions.get(edge.to)
      if (!a || !b || edge.from === edge.to) continue
      const key = edgeKey(edge.from, edge.to)
      seen.add(key)
      let entry = edges.get(key)
      if (!entry) {
        const path = el('path', { class: 'fl-edge' })
        layers.edges.appendChild(path)
        entry = { key, path, from: edge.from, to: edge.to }
        edges.set(key, entry)
      }
      entry.path.setAttribute('d', curvePath(a, b))
      entry.path.setAttribute('stroke-width', edgeWidth(edge.count, maxCount).toFixed(2))
    }
    for (const [key, entry] of edges) {
      if (!seen.has(key)) {
        entry.path.remove()
        edges.delete(key)
      }
    }
  }
}
