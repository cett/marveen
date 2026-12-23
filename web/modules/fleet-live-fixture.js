// Fleet live view: test data. Used by the unit tests and, only when the page is opened with ?fleetFixture=1, in place of
// the stream, so the view can be looked at before the server stream exists. Names are neutral (agent-a ...), no real
// agent or person appears here.
//
// The snapshot has the shape of GET /api/fleet-live (FleetSnapshot). The script is a fixed cycle of frames, so a run is
// the same every time.

export const FIXTURE_TENANTS = Object.freeze([
  { id: 'tenant-one', name: 'Tenant one' },
  { id: 'tenant-two', name: 'Tenant two' },
])

const AGENT_SPECS = [
  { id: 'agent-main', label: 'Main', tenant: 'tenant-one', isMain: true, state: 'working', ctx: 62, model: 'model-large' },
  { id: 'agent-a', label: 'Agent A', tenant: 'tenant-one', state: 'idle', ctx: 22, model: 'model-large' },
  { id: 'agent-b', label: 'Agent B', tenant: 'tenant-one', state: 'working', ctx: 71, model: 'model-medium' },
  { id: 'agent-c', label: 'Agent C', tenant: 'tenant-one', state: 'idle', ctx: 18, model: 'model-small' },
  { id: 'agent-d', label: 'Agent D', tenant: 'tenant-one', state: 'working', ctx: 48, model: 'model-medium' },
  { id: 'agent-e', label: 'Agent E', tenant: 'tenant-one', state: 'idle', ctx: 31, model: 'model-medium', approvals: 1 },
  { id: 'agent-f', label: 'Agent F', tenant: 'tenant-one', state: 'idle', ctx: 28, model: 'model-medium' },
  { id: 'agent-g', label: 'Agent G', tenant: 'tenant-one', state: 'working', ctx: 35, model: 'model-large' },
  { id: 'agent-h', label: 'Agent H', tenant: 'tenant-one', state: 'idle', ctx: 12, model: 'model-small' },
  { id: 'agent-i', label: 'Agent I', tenant: 'tenant-two', state: 'idle', ctx: 9, model: 'model-small' },
  { id: 'agent-j', label: 'Agent J', tenant: 'tenant-two', state: 'idle', ctx: null, model: 'model-small' },
  { id: 'agent-k', label: 'Agent K', tenant: 'tenant-two', state: 'stopped', ctx: null, model: null },
  { id: 'agent-l', label: 'Agent L', tenant: 'tenant-two', state: 'idle', ctx: 15, model: 'model-medium' },
  { id: 'agent-m', label: 'Agent M', tenant: 'tenant-two', state: 'error', ctx: 88, model: 'model-large' },
]

/**
 * The snapshot of the fixture, optionally narrowed to one tenant the way the server narrows it.
 * @param {{tenant?: string|null, now?: number}} [opts] now: unix seconds used for every time field
 */
export function fixtureSnapshot(opts = {}) {
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  const tenant = opts.tenant ?? null
  const specs = AGENT_SPECS.filter((s) => tenant === null || s.tenant === tenant)
  const ids = new Set(specs.map((s) => s.id))
  const nodes = specs.map((s) => ({
    id: s.id,
    label: s.label,
    isMain: s.isMain === true,
    state: s.state,
    runningSince: s.state === 'working' ? now - 620 : null,
    model: s.model,
    contextPercent: s.ctx,
    blackboard: s.id === 'agent-b'
      ? { status: 'blocked', summary: 'Waiting on a review', taskRef: null, blockedBy: null, blockedReason: 'Waiting on a review', updatedAt: now - 90 }
      : { status: s.state === 'working' ? 'active' : 'done', summary: 'Sample task', taskRef: null, blockedBy: null, blockedReason: null, updatedAt: now - 300 },
    approvals: s.approvals ? [{ id: `ap-${s.id}`, category: 'sample', requestedAt: now - 200, timeoutAt: null }] : [],
    lastTool: { name: 'Bash', summary: 'sample command', at: now - 40, ok: true },
  }))
  const clusters = FIXTURE_TENANTS.filter((t) => tenant === null || t.id === tenant).map((t) => {
    const members = specs.filter((s) => s.tenant === t.id)
    return { id: t.id, name: t.name, rootId: members.find((s) => s.isMain)?.id ?? null, nodeIds: members.map((s) => s.id) }
  }).filter((c) => c.nodeIds.length > 0)
  const edges = [
    ['agent-main', 'agent-a', 3, 0],
    ['agent-main', 'agent-b', 2, 0],
    ['agent-main', 'agent-d', 2, 0],
    ['agent-b', 'agent-e', 1, 0],
    ['agent-g', 'agent-h', 1, 0],
    ['agent-i', 'agent-j', 2, 0],
  ].filter(([from, to]) => ids.has(from) && ids.has(to)).map(([from, to, count]) => ({ from, to, count, lastAt: now - 120 }))
  return { generatedAt: now, tenant, edgeWindowSeconds: 24 * 3600, tenants: clusters, nodes, edges }
}

// The scripted events of the cycle. Each step: a frame type and its data, relative to the cycle start.
function script(now, tenant) {
  const snap = fixtureSnapshot({ tenant, now })
  const ids = snap.nodes.map((n) => n.id)
  const pick = (i) => ids[i % ids.length]
  const steps = []
  for (let i = 0; i < 24; i += 1) {
    const from = pick(i)
    const to = pick(i * 3 + 1)
    if (from !== to) {
      steps.push({ type: 'message', data: { messageId: `fx-${i}`, from, to, at: now + i, text: `Sample message ${i}: a short status line for the review, nothing real.`, truncated: false } })
    }
    if (i % 3 === 0) steps.push({ type: 'tool_end', data: { id: pick(i + 2), name: i % 2 ? 'Read' : 'Bash', summary: 'sample', at: now + i, ok: i % 6 !== 0 } })
    if (i % 6 === 5) steps.push({ type: 'edges', data: { edges: snap.edges.map((e) => ({ ...e, count: e.count + i, lastAt: now + i })) } })
    if (i % 8 === 4) steps.push({ type: 'node', data: { id: pick(i + 5), blackboard: { status: 'blocked', summary: 'Sample block', taskRef: null, blockedBy: null, blockedReason: 'Sample block', updatedAt: now + i } } })
    if (i % 8 === 7) steps.push({ type: 'node', data: { id: pick(i + 5), state: 'idle', blackboard: null } })
  }
  return steps
}

/**
 * The fixture stream. Same contract as openFleetLive: onFrame gets a snapshot first, then the scripted frames every
 * `intervalMs`; onStatus gets 'live' and 'closed'. Returns { close }.
 * @param {{tenant?: string|null, onFrame: Function, onStatus: Function, intervalMs?: number, now?: number}} opts
 */
export function openFixtureLive(opts) {
  const { tenant = null, onFrame, onStatus } = opts
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  const steps = script(now, tenant)
  let cursor = 0
  onStatus('live')
  onFrame({ type: 'snapshot', data: fixtureSnapshot({ tenant, now }) })
  const timer = setInterval(() => {
    const step = steps[cursor % steps.length]
    cursor += 1
    onFrame(step)
  }, opts.intervalMs ?? 1500)
  let closed = false
  return {
    close() {
      if (closed) return
      closed = true
      clearInterval(timer)
      onStatus('closed')
    },
  }
}
