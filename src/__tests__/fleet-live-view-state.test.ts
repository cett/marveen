// The client state of the fleet live view (web/modules/fleet-live-state.js): a pure reducer over the snapshot and the
// stream frames. Every rule of the view's data is a cell here; the DOM is not involved.
import { describe, it, expect } from 'vitest'
import {
  FEED_MAX,
  MESSAGE_MAX_CHARS,
  SEEN_MESSAGES_MAX,
  TOOL_CHIP_HIDE_SECONDS,
  applyFrame,
  applySnapshot,
  contextTone,
  edgeList,
  edgeWidth,
  emptyView,
  formatAge,
  kpis,
  normalizeNode,
  lastToolStyle,
  preview,
  runningChip,
  runningLine,
  runningToolOf,
  tenantSelectorVisible,
  toneOf,
  toolChip,
  toolLineText,
} from '../../web/modules/fleet-live-state.js'
import { layoutFleet } from '../../web/modules/fleet-live-layout.js'
import { fixtureSnapshot } from './helpers/fleet-live-fixture.js'

const NOW = 1798000000

function snapshot(extra: Record<string, unknown> = {}) {
  return {
    generatedAt: NOW,
    tenant: null,
    edgeWindowSeconds: 86400,
    tenants: [{ id: 't1', name: 'Tenant one', rootId: 'main', nodeIds: ['main', 'a', 'b'] }],
    nodes: [
      { id: 'main', label: 'Main', isMain: true, state: 'working', contextPercent: 40, approvals: [], lastTool: null, blackboard: null },
      { id: 'a', label: 'A', isMain: false, state: 'idle', contextPercent: null, approvals: [], lastTool: null, blackboard: null },
      { id: 'b', label: 'B', isMain: false, state: 'idle', contextPercent: 10, approvals: [], lastTool: null, blackboard: null },
    ],
    edges: [{ from: 'main', to: 'a', count: 3, lastAt: NOW - 60 }],
    ...extra,
  }
}

function viewWith(snap = snapshot()) {
  return applySnapshot(emptyView() as any, snap) as any
}

describe('applySnapshot', () => {
  it('keeps the nodes in snapshot order, finds the main agent and the edges', () => {
    const view = viewWith()
    expect(view.order).toEqual(['main', 'a', 'b'])
    expect(view.mainId).toBe('main')
    expect(view.nodes.get('a').contextPercent).toBeNull()
    expect(view.edges.get('main>a')).toEqual({ from: 'main', to: 'a', count: 3, lastAt: NOW - 60 })
    expect(view.clusters).toEqual([{ id: 't1', name: 'Tenant one', rootId: 'main', nodeIds: ['main', 'a', 'b'] }])
  })

  it('replaces the picture but keeps the feed, so a reconnect does not empty what the user reads', () => {
    const view = viewWith()
    applyFrame(view, { type: 'message', data: { messageId: 1, from: 'a', to: 'b', text: 'hi', at: NOW } })
    applySnapshot(view, snapshot({ nodes: [{ id: 'b', label: 'B', state: 'idle' }] }))
    expect(view.order).toEqual(['b'])
    expect(view.mainId).toBeNull()
    expect(view.feed).toHaveLength(1)
  })

  it('ignores a duplicate node id and a missing list without throwing', () => {
    const view = viewWith(snapshot({ nodes: [{ id: 'x', label: 'X', state: 'idle' }, { id: 'x', label: 'again', state: 'idle' }] }))
    expect(view.order).toEqual(['x'])
    expect(view.nodes.get('x').label).toBe('X')
    expect(() => viewWith(snapshot({ nodes: undefined, edges: undefined, tenants: undefined }))).not.toThrow()
  })

  it('keeps a context percent in 1..100 and null for anything that is not a number (never 0)', () => {
    const view = viewWith(snapshot({
      nodes: [
        { id: 'p', label: 'P', state: 'idle', contextPercent: 0 },
        { id: 'q', label: 'Q', state: 'idle', contextPercent: 150 },
        { id: 'r', label: 'R', state: 'idle', contextPercent: 'x' },
        { id: 's', label: 'S', state: 'idle', contextPercent: 12.6 },
      ],
    }))
    expect(view.nodes.get('p').contextPercent).toBe(1)
    expect(view.nodes.get('q').contextPercent).toBe(100)
    expect(view.nodes.get('r').contextPercent).toBeNull()
    expect(view.nodes.get('s').contextPercent).toBe(13)
  })
})

describe('message frames', () => {
  it('adds a feed line, sets the last message of both ends and asks for a packet, and does not count it into the edges', () => {
    const view = viewWith()
    const before = view.edges.get('main>a').count
    const effects = applyFrame(view, { type: 'message', data: { messageId: 7, from: 'main', to: 'a', text: 'status', at: NOW, truncated: false } })
    expect(effects).toEqual([{ kind: 'packet', from: 'main', to: 'a', key: 'm:7' }])
    expect(view.feed.at(-1)).toMatchObject({ kind: 'message', from: 'main', to: 'a', text: 'status', at: NOW })
    expect(view.edges.get('main>a').count).toBe(before)
    expect(view.nodes.get('main').lastMessage).toMatchObject({ text: 'status', from: 'main', to: 'a' })
    expect(view.nodes.get('a').lastMessage).toMatchObject({ text: 'status' })
    expect(view.nodes.get('b').lastMessage).toBeNull()
  })

  it('a message does not create an edge: the edges event carries them', () => {
    const view = viewWith()
    applyFrame(view, { type: 'message', data: { messageId: 8, from: 'b', to: 'a', text: 'x', at: NOW } })
    expect(view.edges.has('b>a')).toBe(false)
  })

  it('shows a repeated messageId once, and ignores a message from an agent to itself', () => {
    const view = viewWith()
    const frame = { type: 'message', data: { messageId: 'dup-1', from: 'main', to: 'a', text: 'once', at: NOW } }
    expect(applyFrame(view, frame)).toHaveLength(1)
    expect(applyFrame(view, frame)).toEqual([])
    expect(applyFrame(view, { type: 'message', data: { messageId: 'self', from: 'a', to: 'a', text: 'me', at: NOW } })).toEqual([])
    expect(view.feed.filter((f: { text?: string }) => f.text === 'once')).toHaveLength(1)
  })

  it('forgets the oldest message ids past the memory cap, so the set stays bounded', () => {
    const view = viewWith()
    for (let i = 0; i < SEEN_MESSAGES_MAX + 5; i += 1) {
      applyFrame(view, { type: 'message', data: { messageId: `m${i}`, from: 'main', to: 'a', text: 'x', at: NOW + i } })
    }
    expect(view.seenIds.size).toBe(SEEN_MESSAGES_MAX)
    expect(view.seenIds.has('m0')).toBe(false)
  })

  it('replaces the whole edge list with an edges event', () => {
    const view = viewWith()
    applyFrame(view, { type: 'edges', data: { edges: [{ from: 'b', to: 'a', count: 9, lastAt: NOW }] } })
    expect([...view.edges.keys()]).toEqual(['b>a'])
    expect(view.edges.get('b>a')).toMatchObject({ count: 9, lastAt: NOW })
    applyFrame(view, { type: 'edges', data: { edges: [] } })
    expect(view.edges.size).toBe(0)
  })

  it('keeps the newest tool call on a node: an older one that arrives late does not replace it', () => {
    const view = viewWith()
    applyFrame(view, { type: 'tool_end', data: { id: 'a', name: 'Read', summary: 'new', at: NOW, ok: true } })
    applyFrame(view, { type: 'tool_end', data: { id: 'a', name: 'Bash', summary: 'old', at: NOW - 30, ok: true } })
    expect(view.nodes.get('a').lastTool).toMatchObject({ name: 'Read', at: NOW })
  })

  it('cuts a text longer than the server cap, and keeps a message whose ends are not in the picture', () => {
    const view = viewWith()
    const long = 'x'.repeat(MESSAGE_MAX_CHARS + 500)
    applyFrame(view, { type: 'message', data: { messageId: 9, from: 'main', to: 'a', text: long, at: NOW } })
    expect(view.feed.at(-1).text).toHaveLength(MESSAGE_MAX_CHARS)
    const effects = applyFrame(view, { type: 'message', data: { messageId: 10, from: 'ghost', to: 'a', text: 'hi', at: NOW } })
    expect(effects).toHaveLength(1) // the renderer decides whether a packet has two ends to draw between
    expect(view.feed.at(-1).from).toBe('ghost')
  })

  it('ignores a frame without both ends', () => {
    const view = viewWith()
    expect(applyFrame(view, { type: 'message', data: { messageId: 1, text: 'no ends', at: NOW } })).toEqual([])
    expect(view.feed).toHaveLength(0)
  })

  it('keeps only the newest FEED_MAX items', () => {
    const view = viewWith()
    for (let i = 0; i < FEED_MAX + 5; i += 1) {
      applyFrame(view, { type: 'message', data: { messageId: i, from: 'main', to: 'a', text: `n${i}`, at: NOW + i } })
    }
    expect(view.feed).toHaveLength(FEED_MAX)
    expect(view.feed[0].text).toBe('n5')
    expect(view.feed.at(-1).text).toBe(`n${FEED_MAX + 4}`)
  })
})

describe('tool and node frames', () => {
  it('sets the last tool of the agent, adds a feed line and asks for a flash', () => {
    const view = viewWith()
    const effects = applyFrame(view, { type: 'tool_end', data: { id: 'a', name: 'Read', summary: 'a file', at: NOW, ok: false } })
    expect(effects).toEqual([{ kind: 'tool', agentId: 'a' }])
    expect(view.nodes.get('a').lastTool).toEqual({ name: 'Read', summary: 'a file', at: NOW, ok: false })
    expect(view.feed.at(-1)).toMatchObject({ kind: 'tool', from: 'a', text: 'Read', ok: false })
  })

  it('treats a tool frame without an ok flag as ok, and a tool of an unknown agent only goes to the feed', () => {
    const view = viewWith()
    applyFrame(view, { type: 'tool_end', data: { id: 'a', name: 'Bash', at: NOW } })
    expect(view.nodes.get('a').lastTool.ok).toBe(true)
    applyFrame(view, { type: 'tool_end', data: { id: 'ghost', name: 'Bash', at: NOW } })
    expect(view.feed.at(-1).from).toBe('ghost')
    expect(view.nodes.has('ghost')).toBe(false)
  })

  it('merges a node patch into the node, normalising the context and leaving the rest', () => {
    const view = viewWith()
    applyFrame(view, { type: 'node', data: { id: 'a', state: 'working', contextPercent: 0, blackboard: { status: 'blocked', summary: 's', taskRef: null, blockedBy: null, blockedReason: 'waits', updatedAt: NOW } } })
    const node = view.nodes.get('a')
    expect(node.state).toBe('working')
    expect(node.contextPercent).toBe(1)
    expect(node.label).toBe('A')
    expect(node.blackboard.blockedReason).toBe('waits')
  })

  it('ignores a patch for a node the snapshot did not list', () => {
    const view = viewWith()
    expect(applyFrame(view, { type: 'node', data: { id: 'ghost', state: 'working' } })).toEqual([])
    expect(view.nodes.has('ghost')).toBe(false)
  })

  it('ignores pings, unknown types and an empty frame', () => {
    const view = viewWith()
    expect(applyFrame(view, { type: 'ping' })).toEqual([])
    expect(applyFrame(view, { type: 'future-kind', data: {} })).toEqual([])
    expect(applyFrame(view, undefined)).toEqual([])
    expect(applyFrame(view, null)).toEqual([])
    expect(view.feed).toHaveLength(0)
  })
})

describe('the state of a node', () => {
  const node = (over: Record<string, unknown>) => ({ state: 'idle', blackboard: null, ...over }) as any

  it('shows blocked over the pane state, and the pane state otherwise', () => {
    expect(toneOf(node({ state: 'working', blackboard: { status: 'blocked' } }))).toBe('blocked')
    expect(toneOf(node({ state: 'working' }))).toBe('active')
    expect(toneOf(node({ state: 'stopped' }))).toBe('off')
    expect(toneOf(node({ state: 'dead' }))).toBe('off')
    expect(toneOf(node({ state: 'error' }))).toBe('error')
    expect(toneOf(node({ state: 'unreachable' }))).toBe('unreachable')
    expect(toneOf(node({ state: 'unknown' }))).toBe('active')
    expect(toneOf(node({ state: 'idle' }))).toBe('idle')
    expect(toneOf(node({ state: 'idle', blackboard: { status: 'active' } }))).toBe('idle')
  })

  it('gives the context arc its colour, and an unknown context its own class (not 0)', () => {
    expect(contextTone(null)).toBe('unknown')
    expect(contextTone(69)).toBe('ok')
    expect(contextTone(70)).toBe('warn')
    expect(contextTone(84)).toBe('warn')
    expect(contextTone(85)).toBe('danger')
  })

  it('shows the last tool with its age, fades it, and drops it after the hide window', () => {
    const n = node({ lastTool: { name: 'Bash', summary: null, at: NOW - 30, ok: true } })
    expect(toolChip(n, NOW)).toEqual({ text: 'Bash · 30 s', opacity: 1 - 30 / TOOL_CHIP_HIDE_SECONDS, ok: true })
    expect(toolChip(node({ lastTool: { name: 'Bash', at: NOW - 300, ok: true } }), NOW)?.opacity).toBe(0.5)
    expect(toolChip(node({ lastTool: { name: 'Bash', at: NOW - TOOL_CHIP_HIDE_SECONDS, ok: true } }), NOW)).toBeNull()
    expect(toolChip(node({ lastTool: null }), NOW)).toBeNull()
  })

  it('formats an age in seconds below a minute and in minutes above, in the units it is given', () => {
    expect(formatAge(0)).toBe('0 s')
    expect(formatAge(59.4)).toBe('59 s')
    expect(formatAge(60)).toBe('1 m')
    expect(formatAge(600)).toBe('10 m')
    expect(formatAge(-5)).toBe('0 s')
    expect(formatAge(30, { sec: 'mp', min: 'p' })).toBe('30 mp')
  })
})

describe('preview and counters', () => {
  it('collapses whitespace and cuts by characters with an ellipsis, not by bytes', () => {
    expect(preview('  a \n b\tc  ')).toBe('a b c')
    const hu = 'ő'.repeat(100)
    const cut = preview(hu, 80)
    expect([...cut]).toHaveLength(80)
    expect(cut.endsWith('…')).toBe(true)
    expect(preview(null)).toBe('')
  })

  it('counts active, blocked and idle nodes and the messages of the last minute', () => {
    const view = viewWith(snapshot({
      nodes: [
        { id: 'w', label: 'W', state: 'working' },
        { id: 'x', label: 'X', state: 'working', blackboard: { status: 'blocked' } },
        { id: 'i', label: 'I', state: 'idle' },
        { id: 's', label: 'S', state: 'stopped' },
      ],
      edges: [],
    }))
    applyFrame(view, { type: 'message', data: { messageId: 1, from: 'w', to: 'i', text: 'new', at: NOW - 10 } })
    applyFrame(view, { type: 'message', data: { messageId: 2, from: 'w', to: 'i', text: 'old', at: NOW - 61 } })
    expect(kpis(view, NOW)).toEqual({ active: 1, blocked: 1, idle: 1, perMinute: 1 })
  })

  it('orders the edges heaviest first and scales the width from 1 to 6', () => {
    const view = viewWith(snapshot({
      edges: [
        { from: 'main', to: 'a', count: 1, lastAt: NOW },
        { from: 'main', to: 'b', count: 9, lastAt: NOW },
      ],
    }))
    expect(edgeList(view).map((e) => e.to)).toEqual(['b', 'a'])
    expect(edgeWidth(0, 9)).toBe(1)
    expect(edgeWidth(9, 9)).toBe(6)
    expect(edgeWidth(4.5, 9)).toBeCloseTo(3.5)
    expect(edgeWidth(5, 0)).toBe(1)
  })
})

describe('the S3 supplement: unknown values, missing text, no main node, one tenant', () => {
  const U = { sec: 's', min: 'm' }
  const node = (over: Record<string, unknown>) => ({ state: 'idle', blackboard: null, ...over }) as any

  it('an unknown state value is drawn as a neutral running node, not as an error or an idle one', () => {
    expect(toneOf(node({ state: 'something-new' }))).toBe('active')
    expect(toneOf(node({ state: undefined }))).toBe('active')
    expect(toneOf(node({ state: 'error' }))).toBe('error')
  })

  it('a message without text (null) keeps no text: the last message is empty and the word "null" never reaches the feed', () => {
    const view = viewWith()
    applyFrame(view, { type: 'message', data: { messageId: 31, from: 'a', to: 'b', text: null, at: NOW } })
    expect(view.nodes.get('a').lastMessage.text).toBe('')
    expect(JSON.stringify(view.feed)).not.toMatch(/\bnull\b/)
  })

  it('a message with text still keeps its text (the null rule does not swallow real text)', () => {
    const view = viewWith()
    applyFrame(view, { type: 'message', data: { messageId: 32, from: 'a', to: 'b', text: 'ok', at: NOW } })
    expect(view.nodes.get('a').lastMessage.text).toBe('ok')
  })

  it('a tool with a null summary shows its name and its age only', () => {
    expect(toolLineText({ name: 'deploy', summary: null, at: NOW - 5, ok: true }, NOW, U, 'ERR')).toBe(`deploy · ${formatAge(5, U)}`)
  })

  it('a tool with a summary shows the summary, and a failed call adds the error mark', () => {
    expect(toolLineText({ name: 'test', summary: 'ran 3', at: NOW - 5, ok: true }, NOW, U, 'ERR')).toBe(`test · ran 3 · ${formatAge(5, U)}`)
    expect(toolLineText({ name: 'test', summary: null, at: NOW - 5, ok: false }, NOW, U, 'ERR')).toBe(`test · ${formatAge(5, U)} · ERR`)
  })

  it('no tool yet gives an empty line, and no tool is never the word "null"', () => {
    expect(toolLineText(null, NOW, U, 'ERR')).toBe('')
    expect(toolLineText(undefined, NOW, U, 'ERR')).toBe('')
  })

  it('without a main node the layout still places every node, and nothing is hidden by the missing centre', () => {
    const order = ['a', 'b', 'c']
    const { positions, hidden } = layoutFleet({ order, clusters: [], mainId: null })
    expect([...positions.keys()].sort()).toEqual(['a', 'b', 'c'])
    expect(hidden).toHaveLength(0)
  })

  it('a node patch with null approvals reads as an empty list, so the card can take its length', () => {
    const view = viewWith()
    applyFrame(view, { type: 'node', data: { id: 'a', approvals: null } })
    expect(view.nodes.get('a').approvals).toEqual([])
    applyFrame(view, { type: 'node', data: { id: 'a', approvals: [{ id: 'p1' }] } })
    expect(view.nodes.get('a').approvals).toEqual([{ id: 'p1' }])
  })

  it('the tenant selector is shown only when there is more than one tenant', () => {
    expect(tenantSelectorVisible(0)).toBe(false)
    expect(tenantSelectorVisible(1)).toBe(false)
    expect(tenantSelectorVisible(2)).toBe(true)
  })
})

describe('the fixture', () => {
  it('builds a snapshot the reducer takes, and narrows it to one tenant the way the server does', () => {
    const all = viewWith(fixtureSnapshot({ now: NOW }))
    expect(all.nodes.size).toBe(14)
    expect(all.mainId).toBe('agent-main')
    const one = viewWith(fixtureSnapshot({ tenant: 'tenant-two', now: NOW }))
    expect(one.nodes.size).toBe(5)
    expect(one.clusters.map((c: any) => c.id)).toEqual(['tenant-two'])
    expect(one.mainId).toBeNull()
  })

  it('takes every fixture frame of a full cycle without a throw', () => {
    const view = viewWith(fixtureSnapshot({ now: NOW }))
    for (let i = 0; i < 60; i += 1) {
      applyFrame(view, { type: 'message', data: { messageId: i, from: `agent-${'abcdefghij'[i % 10]}`, to: 'agent-main', text: 'x', at: NOW + i } })
    }
    expect(view.feed.length).toBeGreaterThan(0)
  })
})

describe('the running tool (S4): the chip, the card line, and the rules for an unknown state', () => {
  const U = { sec: 's', min: 'm' }
  const TEXTS = { none: 'none', unknown: 'not known' }
  const at = (over: Record<string, unknown>) => ({ state: 'working', blackboard: null, lastTool: null, runningTool: null, runningToolKnown: false, ...over }) as any

  it('keeps a well-formed running call and drops a malformed one (no name, no finite start, a non-text summary becomes null)', () => {
    expect(runningToolOf({ name: 'Bash', summary: 'ls -la', at: NOW })).toEqual({ name: 'Bash', summary: 'ls -la', at: NOW })
    expect(runningToolOf({ name: 'Bash', summary: null, at: NOW })).toEqual({ name: 'Bash', summary: null, at: NOW })
    expect(runningToolOf({ name: 'Bash', summary: 42, at: NOW })).toEqual({ name: 'Bash', summary: null, at: NOW })
    expect(runningToolOf({ summary: 'x', at: NOW })).toBeNull()
    expect(runningToolOf({ name: '', at: NOW })).toBeNull()
    expect(runningToolOf({ name: 'Bash', at: null })).toBeNull()
    expect(runningToolOf({ name: 'Bash', at: '12' })).toBeNull()
    expect(runningToolOf(null)).toBeNull()
    expect(runningToolOf('Bash')).toBeNull()
  })

  it('a server without the fields (an older dashboard) reads as ABSENT (null), not as false: no running call, no claim', () => {
    const n = normalizeNode({ id: 'a', label: 'A', state: 'idle', lastTool: null })
    expect(n.runningTool).toBeNull()
    expect(n.runningToolKnown).toBeNull()
  })

  it('the running flag has three states: true, false, and null for anything that is not a boolean', () => {
    expect(normalizeNode({ id: 'a', runningToolKnown: true }).runningToolKnown).toBe(true)
    expect(normalizeNode({ id: 'a', runningToolKnown: false }).runningToolKnown).toBe(false)
    expect(normalizeNode({ id: 'a', runningToolKnown: 'yes' }).runningToolKnown).toBeNull()
    expect(normalizeNode({ id: 'a', runningToolKnown: 1 }).runningToolKnown).toBeNull()
    expect(normalizeNode({ id: 'a', runningToolKnown: null }).runningToolKnown).toBeNull()
  })

  it('a snapshot without the fields draws the S3 picture: no dashed chip, no card row, the last tool as before', () => {
    const view = viewWith(snapshot({
      nodes: [
        { id: 'main', label: 'Main', isMain: true, state: 'working', contextPercent: 40, approvals: [], blackboard: null,
          lastTool: { name: 'Bash', summary: null, at: NOW - 20, ok: true } },
        { id: 'a', label: 'A', isMain: false, state: 'idle', contextPercent: null, approvals: [], blackboard: null, lastTool: null },
      ],
    }))
    const main = view.nodes.get('main')
    const a = view.nodes.get('a')
    expect(main.runningToolKnown).toBeNull()
    expect(a.runningToolKnown).toBeNull()
    expect(lastToolStyle(main)).toBe('plain')
    expect(toolChip(main, NOW)).toMatchObject({ text: 'Bash · 20 s' })
    expect(runningLine(main, NOW, U, TEXTS)).toEqual({ text: '', state: 'absent' })
    expect(runningLine(a, NOW, U, TEXTS).state).toBe('absent')
  })

  it('a false flag keeps the grey style of the last tool, and a true or absent flag does not', () => {
    expect(lastToolStyle({ runningToolKnown: false } as any)).toBe('unknown')
    expect(lastToolStyle({ runningToolKnown: true } as any)).toBe('plain')
    expect(lastToolStyle({ runningToolKnown: null } as any)).toBe('plain')
  })

  it('a node frame sets the running call and the known flag, a null clears the call, and a frame without the keys keeps them', () => {
    const view = viewWith()
    applyFrame(view, { type: 'node', data: { id: 'a', runningTool: { name: 'Edit', summary: 'src/x.ts', at: NOW - 5 }, runningToolKnown: true } })
    expect(view.nodes.get('a').runningTool).toEqual({ name: 'Edit', summary: 'src/x.ts', at: NOW - 5 })
    expect(view.nodes.get('a').runningToolKnown).toBe(true)
    applyFrame(view, { type: 'node', data: { id: 'a', state: 'idle' } })
    expect(view.nodes.get('a').runningTool).toEqual({ name: 'Edit', summary: 'src/x.ts', at: NOW - 5 })
    applyFrame(view, { type: 'node', data: { id: 'a', runningTool: null } })
    expect(view.nodes.get('a').runningTool).toBeNull()
    expect(view.nodes.get('a').runningToolKnown).toBe(true)
    applyFrame(view, { type: 'node', data: { id: 'a', runningTool: 'garbage', runningToolKnown: 'yes' } })
    expect(view.nodes.get('a').runningTool).toBeNull()
    expect(view.nodes.get('a').runningToolKnown).toBeNull()
    applyFrame(view, { type: 'node', data: { id: 'a', runningToolKnown: false } })
    expect(view.nodes.get('a').runningToolKnown).toBe(false)
    applyFrame(view, { type: 'node', data: { id: 'a', runningToolKnown: null } })
    expect(view.nodes.get('a').runningToolKnown).toBeNull()
  })

  it('the chip shows the running name only, and nothing when no call runs', () => {
    expect(runningChip(at({ runningTool: { name: 'Bash', summary: 'secret text', at: NOW }, runningToolKnown: true }))).toEqual({ text: 'Bash' })
    expect(runningChip(at({ runningTool: null, runningToolKnown: true }))).toBeNull()
  })

  it('the card line of a running call: name, age, and the summary only when there is one', () => {
    expect(runningLine(at({ runningTool: { name: 'Bash', summary: 'npm test', at: NOW - 12 }, runningToolKnown: true }), NOW, U, TEXTS))
      .toEqual({ text: 'Bash · 12 s · npm test', state: 'running' })
    expect(runningLine(at({ runningTool: { name: 'Bash', summary: null, at: NOW - 12 }, runningToolKnown: true }), NOW, U, TEXTS))
      .toEqual({ text: 'Bash · 12 s', state: 'running' })
  })

  it('an unknown state is never written as "none": the card says "not known" whatever the last tool was', () => {
    const unknown = runningLine(at({ runningTool: null, runningToolKnown: false, lastTool: { name: 'Read', summary: null, at: NOW - 3, ok: true } }), NOW, U, TEXTS)
    expect(unknown).toEqual({ text: 'not known', state: 'unknown' })
    expect(unknown.text).not.toBe('none')
  })

  it('a known state with no call says "none", the one place that claim is made', () => {
    expect(runningLine(at({ runningTool: null, runningToolKnown: true }), NOW, U, TEXTS)).toEqual({ text: 'none', state: 'none' })
  })

  it('a summary is kept as text (not cut at the view limit for a line of 200 characters) and a long one is cut with an ellipsis', () => {
    const long = 'x'.repeat(260)
    const line = runningLine(at({ runningTool: { name: 'Bash', summary: long, at: NOW }, runningToolKnown: true }), NOW, U, TEXTS)
    expect(line.text.startsWith('Bash · 0 s · ')).toBe(true)
    expect(line.text.length).toBeLessThan(260)
    expect(line.text.endsWith('…')).toBe(true)
  })
})
