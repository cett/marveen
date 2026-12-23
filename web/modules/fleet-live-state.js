// Fleet live view: the client state as a pure reducer. No DOM, no fetch, no timers, so every rule is a unit-test cell.
//
// Input: the snapshot of GET /api/fleet-live and the frames of GET /api/fleet-live/stream:
//   snapshot  FleetSnapshot (sent first on every connect)
//   message   { messageId, from, to, at, text, truncated }   one inter-agent message; text is capped server side
//   tool_end  { id, name, summary, at, ok }   the last finished tool call of an agent (id = node id)
//   node      { id, ...changed fields }      a partial update of one node: a present field replaces the whole value
//   edges     { edges: FleetEdge[] }         replaces the whole edge list; messages are never counted into edges
//   ping      keep-alive; the stream client uses it for its 45 s watchdog, the reducer ignores it
// Times are unix seconds, like the server. Text from agents (messages, tool summaries, task text) is stored as data
// only; the renderer writes it with textContent.
//
// applyFrame mutates the view and returns the effects the renderer animates (packets, tool flashes). Keeping the
// mutation in one place makes the feed, the counters and the edge weights agree with each other.

/** the feed keeps this many newest items */
export const FEED_MAX = 200
/** a packet on the graph and the feed line show this many characters; the full text sits on the card */
export const PREVIEW_CHARS = 80
/** the window of the "messages per minute" counter */
export const MESSAGE_WINDOW_SECONDS = 60
/** the last-tool chip fades out and disappears after this many seconds */
export const TOOL_CHIP_HIDE_SECONDS = 600
/** a message text longer than this is cut here, as the server does (defensive: a frame is never trusted for size) */
export const MESSAGE_MAX_CHARS = 4000

/**
 * A fresh, empty view.
 * @returns {object} the view: tenant, generatedAt, mainId, order, nodes (Map), edges (Map), clusters, feed
 */
export function emptyView() {
  return {
    tenant: null,
    generatedAt: 0,
    mainId: null,
    order: [],
    nodes: new Map(),
    edges: new Map(),
    clusters: [],
    feed: [],
    seenIds: new Set(),
  }
}

function edgeKey(from, to) {
  return `${from}>${to}`
}

function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback
}

function contextOf(value) {
  // null is "unknown" and stays null; a number is clamped to 1..100 (the server never sends 0)
  if (!Number.isFinite(value)) return null
  return Math.min(100, Math.max(1, Math.round(value)))
}

/** One node as the view keeps it. Missing optional fields become null or an empty list. */
export function normalizeNode(raw) {
  return {
    id: String(raw.id),
    label: String(raw.label ?? raw.id),
    isMain: raw.isMain === true,
    state: typeof raw.state === 'string' ? raw.state : 'unknown',
    runningSince: finiteOr(raw.runningSince, null),
    model: typeof raw.model === 'string' ? raw.model : null,
    contextPercent: contextOf(raw.contextPercent),
    blackboard: raw.blackboard ?? null,
    approvals: Array.isArray(raw.approvals) ? raw.approvals : [],
    lastTool: raw.lastTool ?? null,
    runningTool: runningToolOf(raw.runningTool),
    runningToolKnown: knownOf(raw.runningToolKnown),
    lastMessage: null,
  }
}

/**
 * The running-state flag as the view keeps it: true, false, or null when the server sent no boolean (a dashboard without
 * the field). null is not false: a null node looks as it did before the field existed, and a false node is grey.
 */
export function knownOf(raw) {
  return typeof raw === 'boolean' ? raw : null
}

/**
 * The call running now, as the view keeps it: {name, summary, at}, or null. A malformed value is null, so a broken frame
 * cannot put a chip on a node. The summary is null when the server sends none (the chip then shows the name only).
 */
export function runningToolOf(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.name !== 'string' || raw.name === '') return null
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null
  return { name: raw.name, summary: typeof raw.summary === 'string' ? raw.summary : null, at: raw.at }
}

function addEdge(view, from, to, count, lastAt) {
  const key = edgeKey(from, to)
  const edge = view.edges.get(key)
  if (edge) {
    edge.count += count
    edge.lastAt = Math.max(edge.lastAt, lastAt)
  } else {
    view.edges.set(key, { from, to, count, lastAt })
  }
}

/** Replace the picture with a snapshot. The feed is kept: a reconnect must not empty what the user is reading. */
export function applySnapshot(view, snap) {
  view.tenant = snap.tenant ?? null
  view.generatedAt = finiteOr(Number(snap.generatedAt), 0)
  view.clusters = Array.isArray(snap.tenants)
    ? snap.tenants.map((c) => ({ id: String(c.id), name: String(c.name ?? c.id), rootId: c.rootId ?? null, nodeIds: [...(c.nodeIds || [])].map(String) }))
    : []
  view.nodes = new Map()
  view.order = []
  view.mainId = null
  for (const raw of Array.isArray(snap.nodes) ? snap.nodes : []) {
    const node = normalizeNode(raw)
    if (view.nodes.has(node.id)) continue
    view.nodes.set(node.id, node)
    view.order.push(node.id)
    if (node.isMain) view.mainId = node.id
  }
  applyEdges(view, { edges: snap.edges })
  return view
}

function pushFeed(view, item) {
  view.feed.push(item)
  if (view.feed.length > FEED_MAX) view.feed.splice(0, view.feed.length - FEED_MAX)
}

/** How many message ids the view remembers for dedupe: a repeated frame must not reach the feed twice. */
export const SEEN_MESSAGES_MAX = 500

function applyMessage(view, data) {
  if (!data || data.messageId == null || data.from == null || data.to == null) return []
  const from = String(data.from)
  const to = String(data.to)
  if (from === to) return []
  const id = String(data.messageId)
  if (view.seenIds.has(id)) return []
  view.seenIds.add(id)
  if (view.seenIds.size > SEEN_MESSAGES_MAX) view.seenIds.delete(view.seenIds.values().next().value)
  const at = finiteOr(Number(data.at), 0)
  // a package without text (null) is drawn and listed without any text; it is never the word "null"
  const text = data.text == null ? '' : String(data.text).slice(0, MESSAGE_MAX_CHARS)
  const item = { kind: 'message', key: `m:${id}`, at, from, to, text }
  pushFeed(view, item)
  for (const nid of [from, to]) {
    const node = view.nodes.get(nid)
    if (node) node.lastMessage = { at, from, to, text }
  }
  return [{ kind: 'packet', from, to, key: item.key }]
}

function applyToolEnd(view, data) {
  if (!data || data.id == null) return []
  const agentId = String(data.id)
  const at = finiteOr(Number(data.at), 0)
  const tool = {
    name: String(data.name ?? 'tool'),
    summary: data.summary == null ? null : String(data.summary),
    at,
    ok: data.ok !== false,
  }
  const node = view.nodes.get(agentId)
  // the chip shows the newest tool call: an older one that arrives late does not replace it
  if (node && (!node.lastTool || at >= node.lastTool.at)) node.lastTool = tool
  pushFeed(view, { kind: 'tool', key: `t:${agentId}:${at}:${tool.name}`, at, from: agentId, to: null, text: tool.name, ok: tool.ok })
  return [{ kind: 'tool', agentId }]
}

/** The edge list of the server, whole: it replaces what was there. */
function applyEdges(view, data) {
  const list = data && Array.isArray(data.edges) ? data.edges : []
  view.edges = new Map()
  for (const e of list) {
    if (e == null || e.from == null || e.to == null) continue
    addEdge(view, String(e.from), String(e.to), finiteOr(Number(e.count), 0), finiteOr(Number(e.lastAt), 0))
  }
  return []
}

function applyNodePatch(view, data) {
  if (!data || data.id == null) return []
  const node = view.nodes.get(String(data.id))
  if (!node) return [] // a node the snapshot did not list: the next snapshot brings it
  for (const key of Object.keys(data)) {
    if (key === 'id' || key === 'lastTool') continue // lastTool never travels in a node patch (tool_end carries it)
    if (key === 'contextPercent') node[key] = contextOf(data[key])
    else if (key === 'runningTool') node[key] = runningToolOf(data[key]) // null clears it
    else if (key === 'runningToolKnown') node[key] = knownOf(data[key])
    else if (key === 'approvals') node[key] = Array.isArray(data[key]) ? data[key] : [] // a null list reads as none
    else node[key] = data[key]
  }
  return []
}

/**
 * Apply one stream frame to the view.
 * @param {object} view the view from emptyView() or a previous applyFrame
 * @param {{type: string, data?: any}} frame
 * @returns {Array<object>} the effects to animate: {kind:'packet', from, to, key} or {kind:'tool', agentId}
 */
export function applyFrame(view, frame) {
  if (!frame || typeof frame !== 'object') return []
  switch (frame.type) {
    case 'snapshot':
      applySnapshot(view, frame.data || {})
      return []
    case 'message':
      return applyMessage(view, frame.data)
    case 'tool_end':
      return applyToolEnd(view, frame.data)
    case 'node':
      return applyNodePatch(view, frame.data)
    case 'edges':
      return applyEdges(view, frame.data)
    default:
      return [] // ping and unknown frame types
  }
}

/** The state class of a node: what the ring says. Blocked wins over the pane state. */
export function toneOf(node) {
  if (node.blackboard && node.blackboard.status === 'blocked') return 'blocked'
  switch (node.state) {
    case 'working':
      return 'active'
    case 'stopped':
    case 'dead':
      return 'off'
    case 'error':
      return 'error'
    case 'unreachable':
      return 'unreachable'
    case 'idle':
      return 'idle'
    default:
      // A state value this client does not know is drawn as a neutral running node ("fut"), not as an error.
      return 'active'
  }
}

/** The colour class of the context arc. null (unknown) gets its own dashed grey, never 0. */
export function contextTone(percent) {
  if (percent == null) return 'unknown'
  if (percent >= 85) return 'danger'
  if (percent >= 70) return 'warn'
  return 'ok'
}

/**
 * "42 s" below a minute, "7 m" above, in the units given (the view passes the translated ones).
 * @param {number} seconds
 * @param {{sec: string, min: string}} [units]
 */
export function formatAge(seconds, units = { sec: 's', min: 'm' }) {
  const s = Math.max(0, seconds)
  return s < 60 ? `${Math.round(s)} ${units.sec}` : `${Math.round(s / 60)} ${units.min}`
}

/** The last tool of a node as a chip, or null once it is too old to show. Opacity fades with age. */
export function toolChip(node, nowSec, units) {
  if (!node.lastTool) return null
  const age = nowSec - node.lastTool.at
  if (age >= TOOL_CHIP_HIDE_SECONDS) return null
  return {
    text: `${node.lastTool.name} · ${formatAge(age, units)}`,
    opacity: Math.min(1, Math.max(0.25, 1 - age / TOOL_CHIP_HIDE_SECONDS)),
    ok: node.lastTool.ok,
  }
}

/**
 * The running call of a node as a chip: its name, pulsing. null when no call is running now (the last-tool chip is shown
 * then, and it is grey when the server does not know the running state, see toolChip's callers).
 */
export function runningChip(node) {
  if (!node.runningTool) return null
  return { text: node.runningTool.name }
}

/**
 * The card's running-tool line. A running call shows its name, its age and its summary when there is one. Without a call:
 * "none" only when the server knows nothing is running; otherwise "unknown", never "none" (an older server or a mixed
 * fleet does not tell us, so we do not claim it).
 * @param {{runningTool: object|null, runningToolKnown: boolean|null}} node
 * @param {number} nowSec
 * @param {{sec: string, min: string}} units
 * @param {{none: string, unknown: string}} texts
 * @returns {{text: string, state: 'running'|'none'|'unknown'|'absent'}} 'absent' = the server sent no flag: no line at all
 */
export function runningLine(node, nowSec, units, texts) {
  const run = node.runningTool
  if (run) {
    const parts = [run.name, formatAge(nowSec - run.at, units), run.summary ? preview(run.summary, 200) : null]
    return { text: parts.filter(Boolean).join(' · '), state: 'running' }
  }
  if (node.runningToolKnown === null || node.runningToolKnown === undefined) return { text: '', state: 'absent' }
  return node.runningToolKnown
    ? { text: texts.none, state: 'none' }
    : { text: texts.unknown, state: 'unknown' }
}

/**
 * The style of a node's last-tool chip: 'unknown' (grey, dashed) only when the server said false, 'plain' otherwise.
 * An absent flag (null) keeps the S3 picture: no dashed style.
 */
export function lastToolStyle(node) {
  return node.runningToolKnown === false ? 'unknown' : 'plain'
}

/**
 * The line of a node's last tool call: the name, the age, and the summary only when there is one (a null summary shows
 * the name and the age and nothing else), and the error mark when the call failed.
 */
export function toolLineText(tool, nowSec, units, errorText) {
  if (!tool) return ''
  const parts = [
    tool.name,
    tool.summary ? preview(tool.summary, 60) : null,
    formatAge(nowSec - tool.at, units),
    tool.ok ? null : errorText,
  ]
  return parts.filter(Boolean).join(' · ')
}

/** The tenant selector is shown only when there is more than one tenant to choose from. */
export function tenantSelectorVisible(tenantCount) {
  return tenantCount > 1
}

/** One line of text, cut to `max` characters with an ellipsis. The whole text stays in the data. */
export function preview(text, max = PREVIEW_CHARS) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : flat
}

/** The four counters of the header. */
export function kpis(view, nowSec) {
  let active = 0
  let blocked = 0
  let idle = 0
  for (const node of view.nodes.values()) {
    const tone = toneOf(node)
    if (tone === 'blocked') blocked += 1
    else if (tone === 'active') active += 1
    else if (tone === 'idle') idle += 1
  }
  let perMinute = 0
  for (const item of view.feed) {
    if (item.kind === 'message' && item.at >= nowSec - MESSAGE_WINDOW_SECONDS) perMinute += 1
  }
  return { active, blocked, idle, perMinute }
}

/** The edges as a list, the heaviest first (for the width scale and the tests). */
export function edgeList(view) {
  return [...view.edges.values()].sort((a, b) => b.count - a.count || (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
}

/** Edge stroke width in px: 1 for the lightest, 6 for the heaviest, linear in between. */
export function edgeWidth(count, maxCount) {
  if (!(maxCount > 0) || !(count > 0)) return 1
  return 1 + (5 * Math.min(count, maxCount)) / maxCount
}

export { edgeKey }
