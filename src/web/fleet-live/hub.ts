// The shared poller behind GET /api/fleet-live/stream. Frame shapes: docs/openapi.yaml, /fleet-live/stream.
//
// ONE state for all subscribers, read unfiltered in a named system context; what a subscriber gets is narrowed per
// frame from its own FleetScope (composeSnapshot, scopeTenant). Nothing runs without a subscriber: the first one
// starts the timers and the last one to leave stops them and drops the state.
//
// No gap between the first frame and the next ones: a new subscriber gets the snapshot composed from the CURRENT state
// and is added in the same synchronous step, and a tick replaces the state and publishes in one synchronous step too.

import type { StreamMessageRow, StreamSpanRow, LastToolSpanRow } from '../../db/fleet-live.js'
import { systemJob } from '../../db/background-jobs.js'
import { logger } from '../../logger.js'
import { encodeFrame, NODE_DELTA_FIELDS, type FleetFrame, type NodeDelta } from './frames.js'
import {
  composeSnapshot, LAST_TOOL_LOOKBACK_MS, readFleetState, scopeTenant, toolOf,
  type FleetLiveSources, type FleetNode, type FleetScope, type FleetSnapshot, type FleetState,
} from './snapshot.js'

export const TICK_MS = 1000
export const PING_MS = 15_000
export const TOPOLOGY_TTL_MS = 10_000
export const MAX_SUBSCRIBERS = 10
/** A stream outlives logout and token revocation, so every connection ends and the client is authorized again. */
export const STREAM_LIFETIME_MS = 5 * 60_000
/** A reader that leaves this much unread is closed: the server never buffers without bound. */
export const MAX_BUFFERED_BYTES = 4 * 1024 * 1024
/** This many failed ticks in a row close every stream, so that no client keeps watching a frozen picture. */
export const MAX_FAILED_TICKS = 5
/** How far below the highest number seen a cursor reads again, see Follower. */
export const CURSOR_OVERLAP = 50
const END_GRACE_MS = 5000

export interface FleetStreamSources extends FleetLiveSources {
  /** The highest message id now, 0 for none. */
  messageHead(): Promise<number>
  messagesAfter(id: number): Promise<StreamMessageRow[]>
  /** The highest span insertion number now, 0 for none. */
  spanHead(): Promise<number>
  toolSpansAfter(seq: number): Promise<StreamSpanRow[]>
}

/** What the hub needs of an http.ServerResponse. */
export interface StreamSink {
  readonly writableLength: number
  readonly writableFinished: boolean
  readonly destroyed: boolean
  /** The request this answers: its socket tells what 'close' does not, see isGone. */
  readonly req: { readonly socket: { readonly destroyed: boolean } }
  writeHead(status: number, headers: Record<string, string>): unknown
  write(chunk: string): boolean
  end(): unknown
  destroy(): unknown
  once(event: 'close', listener: () => void): unknown
}

/**
 * The client has left. The 'close' listener alone does not tell: the event may have fired before we listened (the
 * request is authorized first), and a pipelined response that never got the socket does not get one at all.
 */
const isGone = (sink: StreamSink): boolean => sink.destroyed || sink.req.socket.destroyed

/**
 * New rows of an append-only table, by their insertion number. PostgreSQL hands the numbers out at insert time, not at
 * commit, so a lower number can appear after a higher one. Every read therefore starts CURSOR_OVERLAP below the highest
 * number seen, and what was seen is remembered.
 */
class Follower<T> {
  private top: number
  private readonly seen = new Set<number>()

  constructor(head: number, private readonly read: (after: number) => Promise<T[]>, private readonly keyOf: (row: T) => number) {
    this.top = head
  }

  private after(): number {
    return Math.max(0, this.top - CURSOR_OVERLAP)
  }

  /** Call once before the first poll: what is already there at the head is not news. */
  async prime(): Promise<void> {
    const head = this.top
    for (const row of await this.read(this.after())) if (this.keyOf(row) <= head) this.seen.add(this.keyOf(row))
  }

  /** The rows not delivered yet. Nothing moves until commit, so a tick that fails later reads them again. */
  async peek(): Promise<T[]> {
    return (await this.read(this.after())).filter((row) => !this.seen.has(this.keyOf(row)))
  }

  /** The rows of peek are being delivered now. */
  commit(rows: T[]): void {
    for (const row of rows) {
      this.seen.add(this.keyOf(row))
      this.top = Math.max(this.top, this.keyOf(row))
    }
    for (const key of this.seen) if (key <= this.after()) this.seen.delete(key)
  }
}

interface Subscriber {
  scope: FleetScope
  sink: StreamSink
  lifetime: ReturnType<typeof setTimeout>
}

interface Running {
  state: FleetState
  topologyAt: number
  messages: Follower<StreamMessageRow>
  spans: Follower<StreamSpanRow>
}

/** The changed fields of a node, null when none. */
function nodeDelta(prev: FleetNode, next: FleetNode): NodeDelta | null {
  const changed = NODE_DELTA_FIELDS.filter((f) => JSON.stringify(prev[f]) !== JSON.stringify(next[f]))
  return changed.length === 0 ? null : { id: next.id, ...Object.fromEntries(changed.map((f) => [f, next[f]])) }
}

/** The node set, the labels and the clusters of a picture: a change here is a new snapshot, not a node frame. */
const shapeOf = (s: FleetSnapshot): string => JSON.stringify([s.tenants, s.nodes.map((n) => [n.id, n.label])])

const toolKey = (row: LastToolSpanRow): string => JSON.stringify([row.agent_id, row.tenant_id])
const endOf = (row: LastToolSpanRow): number => Number(row.end_ms ?? row.start_ms)

/** The newest span per agent and tenant after `fresh` arrived, without those that are too old to show. */
function mergeTools(held: LastToolSpanRow[], fresh: StreamSpanRow[], now: number): LastToolSpanRow[] {
  const newest = new Map(held.map((row) => [toolKey(row), row]))
  for (const row of fresh) {
    const old = newest.get(toolKey(row))
    if (!old || endOf(row) >= endOf(old)) newest.set(toolKey(row), row)
  }
  return [...newest.values()].filter((row) => Number(row.start_ms) >= now - LAST_TOOL_LOOKBACK_MS)
}

// A job context: the timers are armed inside a request, and the reads must not carry its trace or its caller.
const inSystemContext = <T>(fn: () => Promise<T>): Promise<T> => systemJob('fleet-live', fn)()

export class FleetLiveHub {
  private readonly subscribers = new Set<Subscriber>()
  /** Subscribers that are waiting for the first read: they count against the cap. */
  private pending = 0
  private running: Running | null = null
  private starting: Promise<Running> | null = null
  private tickTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private failures = 0
  // Bumped on every stop: a read that was in flight then is dropped.
  private generation = 0

  constructor(private readonly sources: FleetStreamSources) {}

  get subscriberCount(): number {
    return this.subscribers.size
  }

  /**
   * Answers the request with the stream. False when the cap is reached: nothing was written. Throws when the first
   * read fails, also with nothing written. A client that has already left is answered with nothing, and true.
   */
  async subscribe(scope: FleetScope, sink: StreamSink): Promise<boolean> {
    // No await between this check and the listener below: a client that leaves later is seen by one of the two.
    if (isGone(sink)) return true
    if(this.subscribers.size + this.pending >= MAX_SUBSCRIBERS) return false
    let gone = false
    let subscriber: Subscriber | null = null
    sink.once('close', () => {
      gone = true
      if (subscriber) this.remove(subscriber)
    })
    this.pending += 1
    let running: Running
    try {
      running = await this.start()
    } catch (err) {
      this.pending -= 1
      this.stopWhenEmpty()
      throw err
    }
    this.pending -= 1
    if (gone || isGone(sink)) {
      this.stopWhenEmpty()
      return true
    }
    // From here to the end of the method nothing awaits, see the file header.
    sink.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const added: Subscriber = { scope, sink, lifetime: setTimeout(() => this.end(added), STREAM_LIFETIME_MS) }
    subscriber = added
    this.subscribers.add(added)
    this.send(added, ['snapshot', this.compose(running.state, scope, Date.now())])
    return true
  }

  /** Server shutdown: every stream is cut and the timers stop. */
  stop(): void {
    for (const s of [...this.subscribers]) this.cut(s)
    this.halt()
  }

  private compose(state: FleetState, scope: FleetScope, now: number): FleetSnapshot {
    return composeSnapshot(state, scope, this.sources.mainAgentId, now)
  }

  /** The running state, started by the first caller and shared by those that arrive while it starts. */
  private start(): Promise<Running> {
    if (this.running) return Promise.resolve(this.running)
    if (this.starting) return this.starting
    const generation = this.generation
    const starting = inSystemContext(async (): Promise<Running> => {
      // The cursors first: what arrives during the state read is then delivered, not lost.
      const [messageHead, spanHead] = await Promise.all([this.sources.messageHead(), this.sources.spanHead()])
      const messages = new Follower(messageHead, (id) => this.sources.messagesAfter(id), (m) => Number(m.id))
      const spans = new Follower(spanHead, (seq) => this.sources.toolSpansAfter(seq), (s) => Number(s.seq))
      await Promise.all([messages.prime(), spans.prime()])
      const now = Date.now()
      return { state: await readFleetState(this.sources, now), topologyAt: now, messages, spans }
    }).then((running) => {
      if (generation !== this.generation) throw new Error('fleet live hub stopped while starting')
      this.running = running
      this.failures = 0
      this.schedule(generation)
      this.pingTimer = setInterval(() => {
        for (const s of [...this.subscribers]) this.send(s, ['ping', { at: Math.floor(Date.now() / 1000) }])
      }, PING_MS)
      return running
    }).finally(() => {
      if (this.starting === starting) this.starting = null
    })
    this.starting = starting
    return starting
  }

  private schedule(generation: number): void {
    // Chained, not an interval: a slow tick never overlaps the next one.
    this.tickTimer = setTimeout(() => { void this.tick(generation) }, TICK_MS)
  }

  private async tick(generation: number): Promise<void> {
    // Before the reads: those that left without a 'close' go here, and the last of them stops the hub.
    for (const s of [...this.subscribers]) if (isGone(s.sink)) this.cut(s)
    const running = this.running
    if (!running || generation !== this.generation) return
    try {
      const now = Date.now()
      const read = await inSystemContext(async () => {
        const fresh = now - running.topologyAt < TOPOLOGY_TTL_MS && now >= running.topologyAt
        const topology = fresh ? running.state.topology : await this.sources.topology()
        const sameAgents = JSON.stringify(topology.agentIds) === JSON.stringify(running.state.topology.agentIds)
        // The held tools are kept up by the span cursor; only new agents need the full read again.
        const sources = sameAgents ? { ...this.sources, lastTools: () => Promise.resolve(running.state.tools) } : this.sources
        const state = await readFleetState(sources, now, topology)
        const messages = await running.messages.peek()
        const spans = await running.spans.peek()
        state.tools = mergeTools(state.tools, spans, now)
        return { state, messages, spans, topologyAt: fresh ? running.topologyAt : now }
      })
      if (generation !== this.generation) return
      // Every read succeeded. Nothing awaits from here to the publish, so what is committed is also sent.
      running.messages.commit(read.messages)
      running.spans.commit(read.spans)
      const previous = running.state
      running.state = read.state
      running.topologyAt = read.topologyAt
      this.publish(previous, read.state, read.messages, read.spans, now)
      this.failures = 0
    } catch (err) {
      if (generation !== this.generation) return
      this.failures += 1
      logger.warn({ err, failures: this.failures }, 'fleet live: tick failed')
      if (this.failures >= MAX_FAILED_TICKS) {
        for (const s of [...this.subscribers]) this.end(s)
      }
    }
    if (generation === this.generation) this.schedule(generation)
  }

  private publish(
    previous: FleetState, next: FleetState, messages: StreamMessageRow[], spans: StreamSpanRow[], now: number,
  ): void {
    // Subscribers with the same scope see the same frames: compose once for them.
    const frames = new Map<string, FleetFrame[]>()
    for (const s of [...this.subscribers]) {
      const key = JSON.stringify([s.scope.tenantId, s.scope.confine])
      let list = frames.get(key)
      if (!list) {
        list = this.framesFor(s.scope, previous, next, messages, spans, now)
        frames.set(key, list)
      }
      for (const frame of list) this.send(s, frame)
    }
  }

  private framesFor(
    scope: FleetScope, previous: FleetState, next: FleetState, messages: StreamMessageRow[], spans: StreamSpanRow[], now: number,
  ): FleetFrame[] {
    const scoped = scopeTenant(scope)
    if (scoped === 'nothing') return []
    const before = this.compose(previous, scope, now)
    const after = this.compose(next, scope, now)
    const out: FleetFrame[] = []
    if (shapeOf(before) !== shapeOf(after)) {
      out.push(['snapshot', after])
    } else {
      after.nodes.forEach((node, i) => {
        const delta = nodeDelta(before.nodes[i]!, node)
        if (delta) out.push(['node', delta])
      })
      if (JSON.stringify(before.edges) !== JSON.stringify(after.edges)) out.push(['edges', { edges: after.edges }])
    }

    // The same rule as for the snapshot: an item that carries its own tenant must name the filtered one.
    const mine = (row: { tenant_id: string | null }): boolean => scoped.tenantId === null || row.tenant_id === scoped.tenantId
    const ids = new Set(after.nodes.map((n) => n.id))
    const byLower = new Map(after.nodes.map((n) => [n.id.toLowerCase(), n.id]))
    for (const m of messages) {
      const from = byLower.get(m.from_agent.toLowerCase())
      const to = byLower.get(m.to_agent.toLowerCase())
      if (!mine(m) || from === undefined || to === undefined || from === to) continue
      out.push(['message', { messageId: Number(m.id), from, to, at: Number(m.created_at), text: m.text, truncated: Boolean(m.truncated) }])
    }
    for (const span of spans) {
      if (mine(span) && ids.has(span.agent_id)) out.push(['tool_end', { id: span.agent_id, ...toolOf(span) }])
    }
    return out
  }

  private send(s: Subscriber, frame: FleetFrame): void {
    if (!this.subscribers.has(s)) return
    // Checked before the write, so one large frame goes out and an unread backlog does not grow.
    if (s.sink.writableLength > MAX_BUFFERED_BYTES) {
      logger.info({ buffered: s.sink.writableLength }, 'fleet live: slow reader closed')
      this.cut(s)
      return
    }
    s.sink.write(encodeFrame(frame))
  }

  /** A clean end; a reader that never drains it is destroyed after a grace period. */
  private end(s: Subscriber): void {
    this.remove(s)
    s.sink.end()
    setTimeout(() => { if (!s.sink.writableFinished) s.sink.destroy() }, END_GRACE_MS).unref()
  }

  private cut(s: Subscriber): void {
    this.remove(s)
    s.sink.destroy()
  }

  private remove(s: Subscriber): void {
    clearTimeout(s.lifetime)
    if (this.subscribers.delete(s)) this.stopWhenEmpty()
  }

  private stopWhenEmpty(): void {
    if (this.subscribers.size === 0 && this.pending === 0) this.halt()
  }

  private halt(): void {
    this.generation += 1
    if (this.tickTimer) clearTimeout(this.tickTimer)
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.tickTimer = null
    this.pingTimer = null
    this.running = null
    this.starting = null
  }
}
