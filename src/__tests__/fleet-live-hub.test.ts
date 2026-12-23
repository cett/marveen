// The stream hub of the fleet live view with fake sources, fake sockets and a fake clock: when it runs, who gets which
// frame, and how a connection ends. The real reads and the route are in helpers/fleet-live-cells.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import {
  CURSOR_OVERLAP, FleetLiveHub, FleetLiveHubs, MAX_ALL_TENANT_SUBSCRIBERS, MAX_BUFFERED_BYTES, MAX_FAILED_TICKS,
  MAX_SUBSCRIBERS, MAX_TENANT_SUBSCRIBERS, PING_MS, STREAM_LIFETIME_MS, TICK_MS, TOPOLOGY_TTL_MS,
  type FleetStreamSources, type StreamSink,
} from '../web/fleet-live/hub.js'
import type { MessageEdgeRow, StreamMessageRow, StreamSpanRow } from '../db/fleet-live.js'
import { memberScope, type FleetScope } from '../web/fleet-live/snapshot.js'
import { RunningTools } from '../web/fleet-live/running-tools.js'
import { currentDbContext } from '../db/context.js'

const START = 1_800_000_000_000

class Sink extends EventEmitter implements StreamSink {
  writableLength = 0
  writableFinished = false
  destroyed = false
  req = { socket: { destroyed: false } }
  status: number | null = null
  headers: Record<string, string> = {}
  chunks: string[] = []
  ended = false
  writeHead(status: number, headers: Record<string, string>): void { this.status = status; this.headers = headers }
  write(chunk: string): boolean { this.chunks.push(chunk); return true }
  end(): void { this.ended = true }
  destroy(): void { this.destroyed = true; this.emit('close') }
  get frames(): Array<{ type: string; data: any }> {
    return this.chunks.map((c) => {
      const m = /^event: (\S+)\ndata: (.*)\n\n$/.exec(c)!
      return { type: m[1]!, data: JSON.parse(m[2]!) }
    })
  }
  /** The frames after the first snapshot, pings left out. */
  get changes(): Array<{ type: string; data: any }> {
    return this.frames.slice(1).filter((f) => f.type !== 'ping')
  }
}

function fleet() {
  const world = {
    states: { 'main-x': 'idle', 'agent-a': 'idle', 'agent-b': 'idle' } as Record<string, string>,
    agents: ['main-x', 'agent-a', 'agent-b'],
    messages: [] as StreamMessageRow[],
    spans: [] as StreamSpanRow[],
    calls: [] as string[],
    broken: false,
    failing: null as string | null,
    head: 0,
    edges: [] as MessageEdgeRow[],
    labels: {} as Record<string, string>,
    // the tenant users' view
    members: { 'tenant-a': ['agent-a', 'agent-b'], 'tenant-b': ['agent-b'], 'tenant-c': ['agent-a'], default: ['agent-a', 'agent-b'] } as Record<string, string[]>,
    exclusive: ['agent-a'] as string[],
    exclusiveBroken: false,
    model: null as string | null,
    board: [] as Array<Awaited<ReturnType<FleetStreamSources['blackboard']>>[number]>,
    running: new RunningTools(),
    /** The db context every read ran in. */
    contexts: new Set<string>(),
  }
  const read = <T>(name: string, value: () => T): Promise<T> => {
    world.calls.push(name)
    const ctx = currentDbContext()
    world.contexts.add(`${ctx?.role}:${ctx?.tenantId ?? ctx?.name}`)
    return world.broken || world.failing === name ? Promise.reject(new Error('source down')) : Promise.resolve(value())
  }
  const sources: FleetStreamSources = {
    mainAgentId: 'main-x',
    activity: () => read('activity', () => ({
      entries: world.agents.map((name) => ({ name, isMain: name === 'main-x', running: true, state: world.states[name] ?? 'idle', mode: null, tail: [] })),
      runningSince: new Map(),
    })),
    topology: () => read('topology', () => ({
      agentIds: [...world.agents],
      clusters: [
        { id: 'tenant-a', name: 'A', rootId: 'main-x', nodeIds: world.agents.filter((a) => a !== 'agent-b') },
        { id: 'tenant-b', name: 'B', rootId: 'main-x', nodeIds: ['main-x', 'agent-b'] },
      ],
    })),
    memberTopology: (tenantId) => read('memberTopology', () => {
      const ids = world.members[tenantId] ?? []
      return { agentIds: [...ids], clusters: ids.length ? [{ id: tenantId, name: tenantId, rootId: null, nodeIds: [...ids] }] : [] }
    }),
    exclusiveAgents: () => (world.exclusiveBroken ? Promise.reject(new Error('down')) : Promise.resolve([...world.exclusive])),
    runtime: (id) => read('runtime', () => ({ label: world.labels[id] ?? id, model: world.model, contextPercent: null })),
    blackboard: () => read('blackboard', () => world.board),
    pendingApprovals: () => read('approvals', () => []),
    lastTools: () => read('lastTools', () => []),
    messageEdges: () => read('edges', () => world.edges),
    runningTools: (idle, now) => Promise.resolve(world.running.view(idle, now)),
    messageHead: () => read('messageHead', () => world.head),
    messagesAfter: (id) => read('messagesAfter', () => world.messages.filter((m) => m.id > id)),
    spanHead: () => read('spanHead', () => 0),
    toolSpansAfter: (seq) => read('spansAfter', () => world.spans.filter((s) => Number(s.seq) > seq)),
  }
  return { world, sources, hub: new FleetLiveHub(sources) }
}

const ALL: FleetScope = { tenantId: null, confine: null }
const message = (id: number, from: string, to: string, tenant: string | null): StreamMessageRow =>
  ({ id, from_agent: from, to_agent: to, tenant_id: tenant, created_at: 100 + id, text: `text ${id}`, truncated: 0 })
const span = (seq: number, agent: string, tenant: string | null): StreamSpanRow => ({
  seq, agent_id: agent, tenant_id: tenant, operation: 'tool.Bash', status: 'ok', start_ms: START + seq, end_ms: START + seq,
  attributes: JSON.stringify({ tool_name: 'Bash', input_summary: `input ${seq}` }),
})
const tick = (n = 1) => vi.advanceTimersByTimeAsync(n * TICK_MS)
const label = (f: { type: string; data: any }): string =>
  `${f.type} ${f.type === 'tool_end' ? f.data.summary : f.data.messageId ?? f.data.id}`

async function join(hub: FleetLiveHub, scope: FleetScope = ALL): Promise<Sink> {
  const sink = new Sink()
  expect(await hub.subscribe(scope, sink)).toBe(true)
  return sink
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(START) })
afterEach(() => vi.useRealTimers())

describe('nothing runs without a subscriber', () => {
  it('no read and no timer before the first one and after the last one', async () => {
    const { world, hub } = fleet()
    expect([world.calls, vi.getTimerCount()]).toEqual([[], 0])
    const a = await join(hub)
    const b = await join(hub)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    a.emit('close')
    world.calls.length = 0
    await tick()
    expect(world.calls).toContain('activity')
    b.emit('close')
    world.calls.length = 0
    await tick(60)
    expect([world.calls, vi.getTimerCount(), hub.subscriberCount]).toEqual([[], 0, 0])
  })

  it('a client that leaves during the first read gets nothing and leaves nothing running', async () => {
    const { hub } = fleet()
    const sink = new Sink()
    const joined = hub.subscribe(ALL, sink)
    sink.emit('close')
    await joined
    expect([sink.status, sink.chunks, hub.subscriberCount, vi.getTimerCount()]).toEqual([null, [], 0, 0])
  })

  it('a failed first read throws with nothing written, and the next subscriber starts afresh', async () => {
    const { world, hub } = fleet()
    world.broken = true
    const sink = new Sink()
    await expect(hub.subscribe(ALL, sink)).rejects.toThrow('source down')
    expect([sink.status, sink.chunks, vi.getTimerCount()]).toEqual([null, [], 0])
    world.broken = false
    expect((await join(hub)).frames[0]!.type).toBe('snapshot')
  })

  it('reconnect: the cursors start at the current head, so nothing from before is sent again', async () => {
    const { world, hub } = fleet()
    const first = await join(hub)
    world.messages.push(message(1, 'agent-a', 'main-x', 'tenant-a'))
    await tick()
    expect(first.changes.map((f) => f.type)).toEqual(['message'])
    first.emit('close')
    world.head = 1
    const second = await join(hub)
    await tick()
    expect(second.frames.map((f) => f.type)).toEqual(['snapshot'])
  })
})

describe('frames', () => {
  it('the answer is an event stream that starts with the snapshot', async () => {
    const { hub } = fleet()
    const sink = await join(hub)
    expect(sink.status).toBe(200)
    expect(sink.headers).toMatchObject({
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no',
    })
    expect(sink.frames[0]!.type).toBe('snapshot')
    expect(sink.frames[0]!.data.nodes.map((n: { id: string }) => n.id)).toEqual(['main-x', 'agent-a', 'agent-b'])
  })

  it('a node frame holds the id and the changed fields only; an unchanged tick sends nothing', async () => {
    const { world, hub } = fleet()
    const sink = await join(hub)
    await tick(3)
    expect(sink.changes).toEqual([])
    world.states['agent-a'] = 'working'
    await tick()
    expect(sink.changes).toEqual([{ type: 'node', data: { id: 'agent-a', state: 'working' } }])
  })

  it('a changed set of agents comes as a new snapshot, after the topology is read again', async () => {
    const { world, hub } = fleet()
    const sink = await join(hub)
    world.agents.push('agent-new')
    await tick()
    expect(sink.changes).toEqual([])
    await vi.advanceTimersByTimeAsync(TOPOLOGY_TTL_MS)
    expect(sink.changes.map((f) => f.type)).toEqual(['snapshot'])
    expect(sink.changes[0]!.data.nodes.map((n: { id: string }) => n.id)).toContain('agent-new')
  })

  it('message and tool_end: nodes only, self-messages and strangers left out, ids in the spelling of the node', async () => {
    const { world, hub } = fleet()
    const sink = await join(hub)
    world.messages.push(
      message(1, 'AGENT-A', 'main-x', 'tenant-a'), message(2, 'agent-a', 'agent-a', 'tenant-a'), message(3, 'owner', 'agent-a', 'tenant-a'),
    )
    world.spans.push(span(1, 'agent-a', 'tenant-a'), span(2, 'dashboard', 'tenant-a'))
    await tick()
    expect(sink.changes).toEqual([
      { type: 'message', data: { messageId: 1, from: 'agent-a', to: 'main-x', at: 101, text: 'text 1', truncated: false } },
      { type: 'tool_end', data: { id: 'agent-a', name: 'Bash', summary: 'input 1', at: Math.floor((START + 1) / 1000), ok: true } },
    ])
  })

  it('the held last tool follows the spans, so a later snapshot has it', async () => {
    const { world, hub } = fleet()
    await join(hub)
    world.spans.push(span(1, 'agent-a', 'tenant-a'))
    await tick()
    const late = await join(hub)
    expect(late.frames[0]!.data.nodes[1].lastTool).toMatchObject({ name: 'Bash', summary: 'input 1' })
  })

  it('subscribers of one hub get their own scope only', async () => {
    const { world, hub } = fleet()
    const all = await join(hub)
    const a = await join(hub, { tenantId: 'tenant-a', confine: null })
    const confined = await join(hub, { tenantId: null, confine: 'tenant-b' })
    const refused = await join(hub, { tenantId: 'tenant-a', confine: 'tenant-b' })
    world.states['agent-a'] = 'working'
    world.states['agent-b'] = 'working'
    world.messages.push(
      message(1, 'agent-a', 'main-x', 'tenant-a'), message(2, 'agent-b', 'main-x', 'tenant-b'),
      message(3, 'main-x', 'agent-a', 'tenant-b'), message(4, 'agent-b', 'main-x', null),
    )
    world.spans.push(span(1, 'main-x', 'tenant-a'), span(2, 'main-x', 'tenant-b'), span(3, 'main-x', null))
    await tick()
    const seen = (s: Sink) => s.changes.map(label)
    expect(seen(all)).toEqual([
      'node agent-a', 'node agent-b', 'message 1', 'message 2', 'message 3', 'message 4',
      'tool_end input 1', 'tool_end input 2', 'tool_end input 3',
    ])
    expect(seen(a)).toEqual(['node agent-a', 'message 1', 'tool_end input 1'])
    expect(seen(confined)).toEqual(['node agent-b', 'message 2', 'tool_end input 2'])
    expect(refused.frames).toHaveLength(1)
    expect(refused.frames[0]!.data).toMatchObject({ nodes: [], edges: [], tenants: [] })
  })

  it('a row that appears below the newest one is delivered once, and no row twice', async () => {
    const { world, hub } = fleet()
    const sink = await join(hub)
    world.messages.push(message(2, 'agent-a', 'main-x', 'tenant-a'))
    world.spans.push(span(2, 'agent-a', 'tenant-a'))
    await tick()
    // committed late: its number was handed out before the one already read
    world.messages.unshift(message(1, 'agent-a', 'main-x', 'tenant-a'))
    world.spans.unshift(span(1, 'agent-a', 'tenant-a'))
    await tick(3)
    expect(sink.changes.map(label)).toEqual(['message 2', 'tool_end input 2', 'message 1', 'tool_end input 1'])
  })

  it('what was there at the start is not sent; a row below the head that commits later is', async () => {
    const { world, hub } = fleet()
    world.head = 100
    world.messages.push(message(100 - CURSOR_OVERLAP + 1, 'agent-a', 'main-x', 'tenant-a'), message(100, 'agent-a', 'main-x', 'tenant-a'))
    const sink = await join(hub)
    await tick()
    world.messages.splice(1, 0, message(99, 'agent-a', 'main-x', 'tenant-a'))
    world.messages.push(message(101, 'agent-a', 'main-x', 'tenant-a'))
    await tick(3)
    expect(sink.changes.map(label)).toEqual(['message 99', 'message 101'])
  })

  it('what a failed tick had already read is delivered by the next one, once', async () => {
    const { world, hub } = fleet()
    const sink = await join(hub)
    world.messages.push(message(1, 'agent-a', 'main-x', 'tenant-a'))
    world.spans.push(span(1, 'agent-a', 'tenant-a'))
    world.failing = 'spansAfter'
    await tick()
    expect(sink.changes).toEqual([])
    world.failing = null
    await tick(3)
    expect(sink.changes.map(label)).toEqual(['message 1', 'tool_end input 1'])
  })

  it('changed edge counts come as the whole list; a message alone does not change them', async () => {
    const { world, hub } = fleet()
    const sink = await join(hub)
    world.messages.push(message(1, 'agent-a', 'main-x', 'tenant-a'))
    await tick()
    world.edges = [{ from_agent: 'agent-a', to_agent: 'main-x', tenant_id: 'tenant-a', n: 2, last_at: 5 }]
    await tick()
    await tick()
    expect(sink.changes.map((f) => f.type)).toEqual(['message', 'edges'])
    expect(sink.changes[1]!.data).toEqual({ edges: [{ from: 'agent-a', to: 'main-x', count: 2, lastAt: 5 }] })
  })

  it('a changed label is a new snapshot, never a node frame', async () => {
    const { world, hub } = fleet()
    const sink = await join(hub)
    world.labels['agent-a'] = 'Renamed'
    await tick()
    expect(sink.changes.map((f) => f.type)).toEqual(['snapshot'])
    expect(sink.changes[0]!.data.nodes[1].label).toBe('Renamed')
  })

  it('pings every 15 seconds', async () => {
    const { hub } = fleet()
    const sink = await join(hub)
    await vi.advanceTimersByTimeAsync(PING_MS * 2)
    expect(sink.frames.filter((f) => f.type === 'ping').map((f) => f.data.at))
      .toEqual([(START + PING_MS) / 1000, (START + 2 * PING_MS) / 1000])
  })
})

describe('how a connection is bounded', () => {
  it(`refuses number ${MAX_SUBSCRIBERS + 1}, also while the first read is still running, and takes one after a leave`, async () => {
    const { hub } = fleet()
    const sinks = Array.from({ length: MAX_SUBSCRIBERS + 1 }, () => new Sink())
    const answers = await Promise.all(sinks.map((s) => hub.subscribe(ALL, s)))
    expect(answers.filter(Boolean)).toHaveLength(MAX_SUBSCRIBERS)
    expect([answers.at(-1), sinks.at(-1)!.status, sinks.at(-1)!.chunks]).toEqual([false, null, []])
    const late = new Sink()
    expect(await hub.subscribe(ALL, late)).toBe(false)
    sinks[0]!.emit('close')
    expect(await hub.subscribe(ALL, late)).toBe(true)
  })

  it('closes a slow reader and goes on for the others', async () => {
    const { world, hub } = fleet()
    const slow = await join(hub)
    const fine = await join(hub)
    slow.writableLength = MAX_BUFFERED_BYTES + 1
    world.states['agent-a'] = 'working'
    await tick()
    expect([slow.destroyed, slow.changes, hub.subscriberCount]).toEqual([true, [], 1])
    expect(fine.changes.map((f) => f.type)).toEqual(['node'])
  })

  it('ends a connection after 5 minutes, and destroys it when the reader never drains the end', async () => {
    const { hub } = fleet()
    const drained = await join(hub)
    const stuck = await join(hub)
    await vi.advanceTimersByTimeAsync(STREAM_LIFETIME_MS - 1)
    expect([drained.ended, stuck.ended]).toEqual([false, false])
    drained.writableFinished = true
    await vi.advanceTimersByTimeAsync(1)
    expect([drained.ended, stuck.ended, hub.subscriberCount]).toEqual([true, true, 0])
    await vi.advanceTimersByTimeAsync(10_000)
    expect([drained.destroyed, stuck.destroyed, vi.getTimerCount()]).toEqual([false, true, 0])
  })

  it(`ends every stream after ${MAX_FAILED_TICKS} failed ticks in a row, not after fewer`, async () => {
    const { world, hub } = fleet()
    const sink = await join(hub)
    world.broken = true
    await tick(MAX_FAILED_TICKS - 1)
    world.broken = false
    await tick()
    world.broken = true
    await tick(MAX_FAILED_TICKS - 1)
    expect(sink.ended).toBe(false)
    await tick()
    expect([sink.ended, hub.subscriberCount]).toEqual([true, 0])
  })

  it('stop cuts every stream and leaves no timer', async () => {
    const { hub } = fleet()
    const a = await join(hub)
    const b = await join(hub)
    hub.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect([a.destroyed, b.destroyed, hub.subscriberCount, vi.getTimerCount()]).toEqual([true, true, 0, 0])
  })
})

// A confined caller reads in a system context: the narrowing in code is all there is, for every kind of frame.
describe('confinement of the frames after the first', () => {
  it('a later snapshot and an edges frame are confined too', async () => {
    const { world, hub } = fleet()
    const confined = await join(hub, { tenantId: null, confine: 'tenant-b' })
    world.edges = [
      { from_agent: 'agent-b', to_agent: 'main-x', tenant_id: 'tenant-b', n: 1, last_at: 5 },
      { from_agent: 'main-x', to_agent: 'agent-b', tenant_id: 'tenant-a', n: 9, last_at: 9 },
    ]
    await vi.advanceTimersByTimeAsync(TOPOLOGY_TTL_MS)
    expect(confined.changes).toEqual([{ type: 'edges', data: { edges: [{ from: 'agent-b', to: 'main-x', count: 1, lastAt: 5 }] } }])
    world.labels['agent-b'] = 'Renamed'
    await vi.advanceTimersByTimeAsync(TOPOLOGY_TTL_MS)
    const later = confined.changes.filter((f) => f.type === 'snapshot')
    expect(later).toHaveLength(1)
    expect(later[0]!.data.nodes.map((n: { id: string }) => n.id)).toEqual(['main-x', 'agent-b'])
    expect(later[0]!.data.tenants.map((t: { id: string }) => t.id)).toEqual(['tenant-b'])
  })
})

// Tenant users: one hub per tenant, in that tenant's context, under one cap with the admins.
describe('tenant users', () => {
  const hubs = () => {
    const f = fleet()
    return { world: f.world, hubs: new FleetLiveHubs(f.sources) }
  }
  async function watch(all: FleetLiveHubs, tenantId: string): Promise<Sink> {
    const sink = new Sink()
    expect(await all.subscribe(memberScope(tenantId), sink)).toBe(true)
    return sink
  }
  const nodes = (s: Sink) => s.frames[0]!.data.nodes.map((n: { id: string; state: string }) => [n.id, n.state])

  it('every read of a tenant hub runs in that tenant context, the first one and the ticks', async () => {
    const { world, hubs: all } = hubs()
    await watch(all, 'tenant-a')
    await vi.advanceTimersByTimeAsync(TOPOLOGY_TTL_MS + TICK_MS)
    expect([...world.contexts]).toEqual(['tenant:tenant-a'])
    all.stop()
  })

  it('an admin stays on the system hub, beside a tenant user', async () => {
    const { world, hubs: all } = hubs()
    const admin = new Sink()
    await all.subscribe(ALL, admin)
    expect([...world.contexts]).toEqual(['system:fleet-live'])
    expect(admin.frames[0]!.data.nodes).toHaveLength(3)
    all.stop()
  })

  it('a member scope without a tenant is refused, and reads nothing', async () => {
    const { world, hubs: all } = hubs()
    await expect(all.subscribe({ tenantId: null, confine: null, member: true }, new Sink())).rejects.toThrow('without a tenant')
    expect(world.calls).toEqual([])
  })

  it('a working or idle change of a shared agent sends nothing; an exclusive agent keeps its full state', async () => {
    const { world, hubs: all } = hubs()
    const sink = await watch(all, 'tenant-a')
    expect(nodes(sink)).toEqual([['agent-a', 'idle'], ['agent-b', 'running']])
    world.states['agent-b'] = 'working'
    await tick(2)
    expect(sink.changes).toEqual([])
    world.states['agent-a'] = 'working'
    await tick()
    expect(sink.changes).toEqual([{ type: 'node', data: { id: 'agent-a', state: 'working' } }])
    all.stop()
  })

  it('an agent that turns shared loses its detail at the next topology read', async () => {
    const { world, hubs: all } = hubs()
    world.model = 'model-1'
    const sink = await watch(all, 'tenant-a')
    expect(sink.frames[0]!.data.nodes[0]).toMatchObject({ state: 'idle', model: 'model-1' })
    world.exclusive = []
    await tick()
    expect(sink.changes).toEqual([])
    await vi.advanceTimersByTimeAsync(TOPOLOGY_TTL_MS)
    expect(sink.changes).toEqual([{ type: 'node', data: { id: 'agent-a', state: 'running', model: null } }])
    all.stop()
  })

  it('a failing exclusivity read turns everyone shared, and does not end the stream', async () => {
    const { world, hubs: all } = hubs()
    const sink = await watch(all, 'tenant-a')
    world.exclusiveBroken = true
    await vi.advanceTimersByTimeAsync((MAX_FAILED_TICKS + 1) * TOPOLOGY_TTL_MS)
    expect(sink.changes).toEqual([{ type: 'node', data: { id: 'agent-a', state: 'running' } }])
    expect(sink.ended).toBe(false)
    all.stop()
  })

  const boardRow = (agent: string) => ({
    id: agent, agent_id: agent, status: 'blocked' as const, summary: `board of ${agent}`, task_ref: null, blocked_by: null,
    blocked_reason: `reason of ${agent}`, updated_at: 1, tenant_id: 'tenant-a',
  })

  it('a shared agent sends no free text: not in a node, tool_end or message frame, nor in a later snapshot', async () => {
    const { world, hubs: all } = hubs()
    const sink = await watch(all, 'tenant-a')
    world.board = [boardRow('agent-b')]
    world.messages.push(message(1, 'agent-b', 'agent-a', 'tenant-a'), message(2, 'agent-a', 'agent-b', 'tenant-a'))
    world.spans.push(span(1, 'agent-b', 'tenant-a'), span(2, 'agent-a', 'tenant-a'))
    await tick()
    // the board row of the shared agent changes nothing, so no node frame
    expect(sink.changes.map((f) => [f.type, f.data.from ?? f.data.id, f.type === 'message' ? f.data.text : f.data.summary]))
      .toEqual([
        ['message', 'agent-b', null], ['message', 'agent-a', 'text 2'],
        ['tool_end', 'agent-b', null], ['tool_end', 'agent-a', 'input 2'],
      ])
    expect(sink.changes[0]!.data.truncated).toBe(false)

    world.labels['agent-b'] = 'Renamed'
    await tick()
    const later = sink.changes.filter((f) => f.type === 'snapshot')
    expect(later).toHaveLength(1)
    expect(later[0]!.data.nodes[1]).toMatchObject({ id: 'agent-b', blackboard: null, lastTool: { name: 'Bash', summary: null } })
    expect(sink.chunks.join('')).not.toMatch(/board of agent-b|reason of agent-b|text 1|input 1/)
    all.stop()
  })

  it('an agent that turns shared: its board row is cleared, and the texts of that same tick are already withheld', async () => {
    const { world, hubs: all } = hubs()
    world.board = [boardRow('agent-a')]
    const sink = await watch(all, 'tenant-a')
    expect(sink.frames[0]!.data.nodes[0].blackboard).toMatchObject({ summary: 'board of agent-a' })
    world.exclusive = []
    await tick(TOPOLOGY_TTL_MS / TICK_MS - 1)
    expect(sink.changes).toEqual([])
    world.messages.push(message(1, 'agent-a', 'agent-b', 'tenant-a'))
    world.spans.push(span(1, 'agent-a', 'tenant-a'))
    await tick() // the tick that reads the topology again
    expect(sink.changes[0]).toEqual({ type: 'node', data: { id: 'agent-a', state: 'running', blackboard: null } })
    expect(sink.changes.slice(1).map((f) => [f.type, f.type === 'message' ? f.data.text : f.data.summary]))
      .toEqual([['message', null], ['tool_end', null]])
    all.stop()
  })

  it('messages and tool calls: the own tag only, on a shared agent too', async () => {
    const { world, hubs: all } = hubs()
    const sink = await watch(all, 'tenant-a')
    const foreign = ['tenant-b', '_multi_', null]
    foreign.forEach((tenant, i) => {
      world.messages.push(message(i + 1, 'agent-a', 'agent-b', tenant), message(i + 11, 'agent-b', 'agent-a', tenant))
      world.spans.push(span(i + 1, 'agent-b', tenant), span(i + 11, 'agent-a', tenant))
    })
    world.messages.push(message(20, 'agent-b', 'agent-a', 'tenant-a'))
    world.spans.push(span(20, 'agent-b', 'tenant-a'))
    await tick()
    expect(sink.changes.map(label)).toEqual(['message 20', 'tool_end null'])
    expect(sink.changes[0]!.data.text).toBeNull()
    all.stop()
  })

  it('the default tenant gets packets without text: its tag is also the stamp of an unattributed message', async () => {
    const { world, hubs: all } = hubs()
    const sink = await watch(all, 'default')
    const admin = new Sink()
    await all.subscribe(ALL, admin)
    world.messages.push({ ...message(1, 'agent-a', 'agent-b', 'default'), truncated: 1 })
    await tick()
    expect(sink.changes).toEqual([{ type: 'message', data: { messageId: 1, from: 'agent-a', to: 'agent-b', at: 101, text: null, truncated: false } }])
    expect(sink.chunks.join('')).not.toContain('text 1')
    // the rule is the tenant user's: an admin still reads the text of the same message
    expect(admin.changes.filter((f) => f.type === 'message').map((f) => f.data.text)).toEqual(['text 1'])
    all.stop()
  })

  it('a message text is redacted for a tenant user, also across the cut, and cut for everyone', async () => {
    const { world, hubs: all } = hubs()
    const user = await watch(all, 'tenant-a')
    const admin = new Sink()
    await all.subscribe(ALL, admin)
    const secret = `ghp_${'a1B2'.repeat(10)}`
    world.messages.push({ ...message(1, 'agent-a', 'agent-b', 'tenant-a'), text: `${'x'.repeat(3990)} ${secret}`, truncated: 1 })
    await tick()
    const textOf = (s: Sink): string => s.changes.find((f) => f.type === 'message')!.data.text
    expect(textOf(user)).not.toContain('ghp_')
    expect(textOf(user).length).toBeLessThanOrEqual(4000)
    expect(textOf(admin)).toHaveLength(4000)

    // Cut by the query: what is left of a secret at the end is not recognisable, so a tenant user gets no text.
    world.messages.push({ ...message(2, 'agent-a', 'agent-b', 'tenant-a'), text: `${secret} ${'y'.repeat(64_000 - 50)} ghp_a1`.slice(0, 64_000), truncated: 1 })
    await tick()
    const second = (s: Sink): unknown => s.changes.filter((f) => f.type === 'message')[1]!.data.text
    expect(second(user)).toBeNull()
    expect(second(admin)).toHaveLength(4000)
    all.stop()
  })

  it('a removed membership drops the node; a disabled tenant empties the picture', async () => {
    const { world, hubs: all } = hubs()
    const sink = await watch(all, 'tenant-a')
    world.members['tenant-a'] = ['agent-a']
    await vi.advanceTimersByTimeAsync(TOPOLOGY_TTL_MS + TICK_MS)
    expect(sink.changes.map((f) => [f.type, f.data.nodes.map((n: { id: string }) => n.id)])).toEqual([['snapshot', ['agent-a']]])
    world.members['tenant-a'] = []
    await vi.advanceTimersByTimeAsync(TOPOLOGY_TTL_MS)
    expect(sink.changes.at(-1)!.data).toMatchObject({ tenants: [], nodes: [], edges: [] })
    all.stop()
  })

  it(`caps: ${MAX_TENANT_SUBSCRIBERS} per tenant, ${MAX_ALL_TENANT_SUBSCRIBERS} for all tenants, ${MAX_SUBSCRIBERS} in all`, async () => {
    const { hubs: all } = hubs()
    const full = async (tenantId: string) => all.subscribe(memberScope(tenantId), new Sink())
    // at once: the places are taken before the first read returns
    const first = await Promise.all(Array.from({ length: MAX_TENANT_SUBSCRIBERS + 1 }, () => full('tenant-a')))
    expect(first).toEqual([true, true, true, false])
    const second = [await watch(all, 'tenant-b'), await watch(all, 'tenant-b'), await watch(all, 'tenant-b')]
    expect(await full('tenant-c')).toBe(false)
    const admins = await Promise.all(Array.from({ length: MAX_SUBSCRIBERS - MAX_ALL_TENANT_SUBSCRIBERS + 1 }, () => all.subscribe(ALL, new Sink())))
    expect(admins).toEqual([true, true, true, true, false])
    expect(all.subscriberCount).toBe(MAX_SUBSCRIBERS)
    second[0]!.emit('close')
    expect(await full('tenant-c')).toBe(true)
    all.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect([all.subscriberCount, vi.getTimerCount()]).toEqual([0, 0])
  })

  it('admins can fill every place, and then no tenant user gets in', async () => {
    const { hubs: all } = hubs()
    for (let i = 0; i < MAX_SUBSCRIBERS; i++) expect(await all.subscribe(ALL, new Sink())).toBe(true)
    expect(await all.subscribe(memberScope('tenant-a'), new Sink())).toBe(false)
    all.stop()
  })

  it('a tenant user who left without a close event frees the place on the next tick', async () => {
    const { hubs: all } = hubs()
    const sinks = [await watch(all, 'tenant-a'), await watch(all, 'tenant-a'), await watch(all, 'tenant-a')]
    sinks[0]!.req.socket.destroyed = true
    await tick()
    expect(all.subscriberCount).toBe(MAX_TENANT_SUBSCRIBERS - 1)
    await watch(all, 'tenant-a')
    all.stop()
  })

  it('the last user of a tenant stops its hub, the others go on', async () => {
    const { world, hubs: all } = hubs()
    const a = await watch(all, 'tenant-a')
    const b = await watch(all, 'tenant-b')
    a.emit('close')
    world.contexts.clear()
    await tick(3)
    expect([...world.contexts]).toEqual(['tenant:tenant-b'])
    b.emit('close')
    world.calls.length = 0
    await tick(60)
    expect([world.calls, vi.getTimerCount()]).toEqual([[], 0])
  })
})

// A client that left is not always announced: 'close' can fire before the hub listens, and a pipelined response never
// gets one. Such a subscriber would hold a place and keep the poller running until the lifetime ends.
describe('a client that left without a close event', () => {
  it('already gone at subscribe: nothing is read, written or armed', async () => {
    const { world, hub } = fleet()
    for (const leave of [(s: Sink) => { s.destroyed = true }, (s: Sink) => { s.req.socket.destroyed = true }]) {
      const sink = new Sink()
      leave(sink)
      expect(await hub.subscribe(ALL, sink)).toBe(true)
      expect([sink.status, sink.chunks, hub.subscriberCount, world.calls, vi.getTimerCount()]).toEqual([null, [], 0, [], 0])
    }
  })

  it('gone during the first read: nothing is written and nothing stays running', async () => {
    const { hub } = fleet()
    const sink = new Sink()
    const joined = hub.subscribe(ALL, sink)
    sink.req.socket.destroyed = true
    await joined
    expect([sink.status, sink.chunks, hub.subscriberCount, vi.getTimerCount()]).toEqual([null, [], 0, 0])
  })

  it('gone later: the next tick drops it, and the hub stops with the last one', async () => {
    const { world, hub } = fleet()
    const lost = await join(hub)
    const fine = await join(hub)
    lost.req.socket.destroyed = true
    await tick()
    expect([lost.destroyed, hub.subscriberCount]).toEqual([true, 1])
    fine.req.socket.destroyed = true
    world.calls.length = 0
    await tick(60)
    expect([world.calls, vi.getTimerCount(), hub.subscriberCount]).toEqual([[], 0, 0])
  })
})

describe('a client that left, over real HTTP', () => {
  let server: http.Server
  let port: number
  let handle: (res: http.ServerResponse) => Promise<void>

  beforeEach(async () => {
    vi.useRealTimers()
    server = http.createServer((_req, res) => { void handle(res) })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    port = (server.address() as AddressInfo).port
  })
  afterEach(async () => {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
  })

  const request = 'GET /stream HTTP/1.1\r\nHost: localhost\r\n\r\n'
  const connect = (data: string): Promise<net.Socket> => new Promise((done) => {
    const socket = net.connect(port, '127.0.0.1', () => { socket.write(data, () => done(socket)) })
    socket.on('data', () => {})
  })

  it('left while the request was still being authorized', async () => {
    const { world, hub } = fleet()
    let client: net.Socket | undefined
    let answered = false
    handle = async (res) => {
      const closed = new Promise((r) => res.once('close', r))
      await vi.waitFor(() => expect(client).toBeDefined())
      client!.destroy()
      await closed // the route reaches the hub only after the 'close' event
      await hub.subscribe(ALL, res)
      answered = true
    }
    client = await connect(request)
    await vi.waitFor(() => expect(answered).toBe(true))
    expect([hub.subscriberCount, world.calls]).toEqual([0, []])
    hub.stop()
  })

  it('pipelined responses that never got the socket are dropped too', async () => {
    const { world, hub } = fleet()
    let joined = 0
    handle = async (res) => { await hub.subscribe(ALL, res); joined += 1 }
    const client = await connect(request + request)
    await vi.waitFor(() => expect(joined).toBe(2))
    expect(hub.subscriberCount).toBe(2)
    client.destroy()
    await vi.waitFor(() => expect(hub.subscriberCount).toBe(0), { timeout: 3 * TICK_MS })
    world.calls.length = 0
    await new Promise((r) => setTimeout(r, 1.5 * TICK_MS))
    expect(world.calls).toEqual([])
    hub.stop()
  })
})

describe('the running tool', () => {
  const call = (tenantId: string | null, agentId: string, id = 'call-1') =>
    ({ agentId, toolUseId: id, name: 'Bash', summary: `running for ${tenantId}`, tenantId, startedAt: START })
  const nodeFrames = (s: Sink) => s.changes.filter((f) => f.type === 'node').map((f) => f.data)

  it('a start and its end each come as a node frame', async () => {
    const { world, hub } = fleet()
    const sink = await join(hub)
    expect(sink.frames[0]!.data.nodes[1]).toMatchObject({ runningTool: null, runningToolKnown: false })
    world.states['agent-a'] = 'working'
    world.running.start(call('tenant-a', 'agent-a'))
    await tick()
    world.running.end('agent-a', 'call-1')
    await tick()
    expect(nodeFrames(sink)).toEqual([
      { id: 'agent-a', state: 'working', runningTool: { name: 'Bash', summary: 'running for tenant-a', at: START / 1000 }, runningToolKnown: true },
      { id: 'agent-a', runningTool: null },
    ])
  })

  it('a tenant user: the own tag only; a shared agent without summary, and known only while its own call shows', async () => {
    const f = fleet()
    const all = new FleetLiveHubs(f.sources)
    const sink = new Sink()
    await all.subscribe(memberScope('tenant-a'), sink)
    f.world.running.start(call('tenant-b', 'agent-b', 'foreign'))
    f.world.running.start(call(null, 'agent-b', 'untagged'))
    await tick(2)
    expect(sink.changes).toEqual([])
    f.world.running.start(call('tenant-a', 'agent-b', 'own'))
    await tick()
    expect(nodeFrames(sink)).toEqual([{ id: 'agent-b', runningTool: { name: 'Bash', summary: null, at: START / 1000 }, runningToolKnown: true }])
    f.world.running.end('agent-b', 'own')
    await tick()
    expect(nodeFrames(sink).at(-1)).toEqual({ id: 'agent-b', runningTool: null, runningToolKnown: false })
    expect(sink.chunks.join('')).not.toContain('running for')
    all.stop()
  })
})
