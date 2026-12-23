// buildFleetSnapshot with fake sources: the joins and the filters, no database, tmux or files.
import { describe, expect, it } from 'vitest'
import {
  buildFleetSnapshot, LAST_TOOL_LOOKBACK_MS, LIVE_EDGE_WINDOW_SECONDS, type FleetLiveSources,
} from '../web/fleet-live/snapshot.js'
import { tryHandleFleetLive } from '../web/routes/fleet-live.js'
import type { RouteContext } from '../web/routes/types.js'

const NOW = 1_800_000_000_000

function sources(over: Partial<FleetLiveSources> = {}): FleetLiveSources {
  return {
    mainAgentId: 'main-x',
    activity: () => Promise.resolve({
      entries: [
        { name: 'main-x', isMain: true, running: true, state: 'working', mode: null, tail: [] },
        { name: 'agent-a', isMain: false, running: false, state: 'stopped', mode: null, tail: [] },
      ],
      runningSince: new Map([['main-x', 1_799_999_000]]),
    }),
    topology: () => Promise.resolve({
      agentIds: ['main-x', 'agent-a', 'agent-new'],
      clusters: [
        { id: 'tenant-a', name: 'A', rootId: 'main-x', nodeIds: ['main-x', 'agent-a', 'agent-new'] },
        { id: 'tenant-b', name: 'B', rootId: 'main-x', nodeIds: ['main-x'] },
      ],
    }),
    runtime: (id, running) => Promise.resolve({ label: `L ${id}`, model: running ? 'model-1' : null, contextPercent: null }),
    blackboard: () => Promise.resolve([]),
    pendingApprovals: () => Promise.resolve([]),
    lastTools: () => Promise.resolve([]),
    messageEdges: () => Promise.resolve([]),
    ...over,
  }
}
const build = (s: FleetLiveSources, tenantId: string | null = null) => buildFleetSnapshot({ tenantId, now: NOW }, s)

describe('buildFleetSnapshot', () => {
  it('joins state, run start and runtime; an agent with no pane entry is unknown; unknown context stays null', async () => {
    const s = await build(sources())
    expect(s.generatedAt).toBe(NOW / 1000)
    expect(s.nodes.map((n) => [n.id, n.label, n.isMain, n.state, n.runningSince, n.model, n.contextPercent])).toEqual([
      ['main-x', 'L main-x', true, 'working', 1_799_999_000, 'model-1', null],
      ['agent-a', 'L agent-a', false, 'stopped', null, null, null],
      ['agent-new', 'L agent-new', false, 'unknown', null, null, null],
    ])
  })

  it('asks each source once for the windows, unfiltered', async () => {
    const asked: unknown[] = []
    await build(sources({
      lastTools: (ids, since) => { asked.push(['tools', ids.length, since]); return Promise.resolve([]) },
      messageEdges: (since) => { asked.push(['edges', since]); return Promise.resolve([]) },
    }), 'tenant-a')
    expect(asked).toEqual([
      ['tools', 3, NOW - LAST_TOOL_LOOKBACK_MS],
      ['edges', NOW / 1000 - LIVE_EDGE_WINDOW_SECONDS],
    ])
  })

  const tool = (tenant_id: string | null, end_ms: number, name: string) =>
    ({ agent_id: 'main-x', tenant_id, operation: `tool.${name}`, status: 'ok', start_ms: end_ms, end_ms, attributes: null })
  const boardRow = (agent_id: string, tenant_id: string) =>
    ({ id: agent_id, agent_id, status: 'active' as const, summary: `of ${agent_id}`, task_ref: null, blocked_by: null, blocked_reason: null, updated_at: 1, tenant_id })
  const approval = (id: string, tenant_id: string) => ({
    id, agent_id: 'main-x', category: 'email_send', action_description: 'private', action_payload: 'private',
    status: 'pending' as const, timeout_at: null, telegram_message_id: null, requested_at: 7, resolved_at: null, resolved_by: null, tenant_id,
  })
  const shared = () => sources({
    blackboard: () => Promise.resolve([boardRow('main-x', 'tenant-b'), boardRow('agent-a', 'tenant-a')]),
    pendingApprovals: () => Promise.resolve([approval('ap-a', 'tenant-a'), approval('ap-b', 'tenant-b')]),
    lastTools: () => Promise.resolve([tool('tenant-b', 9000, 'Newer'), tool('tenant-a', 5000, 'Older'), tool(null, 12_000, 'None')]),
  })
  const shape = (n: { blackboard: { summary: string } | null; approvals: { id: string }[]; lastTool: { name: string } | null }) =>
    [n.blackboard?.summary ?? null, n.approvals.map((x) => x.id), n.lastTool?.name ?? null]

  it('a tenant filter keeps that tenant only, and the newest tool of that tenant; unfiltered takes the newest of all', async () => {
    expect(shape((await build(shared())).nodes[0]!)).toEqual(['of main-x', ['ap-a', 'ap-b'], 'None'])
    const a = await build(shared(), 'tenant-a')
    expect(shape(a.nodes[0]!)).toEqual([null, ['ap-a'], 'Older'])
    expect(a.tenants.map((t) => t.id)).toEqual(['tenant-a'])
    const b = await build(shared(), 'tenant-b')
    expect(b.nodes.map((n) => n.id)).toEqual(['main-x'])
    expect(shape(b.nodes[0]!)).toEqual(['of main-x', ['ap-b'], 'Newer'])
  })

  it('a confined caller gets its tenant whatever it asks, and nothing when it asks for another', async () => {
    const confined = (tenantId: string | null) => buildFleetSnapshot({ tenantId, confine: 'tenant-b', now: NOW }, shared())
    const own = await confined(null)
    expect(own).toEqual(await build(shared(), 'tenant-b'))
    expect(await confined('tenant-b')).toEqual(own)
    expect(await confined('tenant-a')).toMatchObject({ tenant: 'tenant-a', tenants: [], nodes: [], edges: [] })
  })

  it('edges: summed over tenants and spellings, strangers and self-messages left out; a tenant keeps its own only', async () => {
    const row = (from_agent: string, to_agent: string, tenant_id: string | null, n: number, last_at: number) =>
      ({ from_agent, to_agent, tenant_id, n, last_at })
    const s = sources({
      messageEdges: () => Promise.resolve([
        row('agent-a', 'main-x', 'tenant-a', 2, 10),
        row('AGENT-A', 'main-x', 'tenant-b', 3, 30),
        row('agent-a', 'main-x', null, 1, 20),
        row('main-x', 'main-x', 'tenant-a', 5, 40),
        row('owner', 'agent-a', 'tenant-a', 5, 40),
      ]),
    })
    expect((await build(s)).edges).toEqual([{ from: 'agent-a', to: 'main-x', count: 6, lastAt: 30 }])
    expect((await build(s, 'tenant-a')).edges).toEqual([{ from: 'agent-a', to: 'main-x', count: 2, lastAt: 10 }])
  })

  it('last tool: seconds, cut summary, the operation names it when the attributes are broken', async () => {
    const s = await build(sources({
      lastTools: () => Promise.resolve([
        { agent_id: 'agent-a', tenant_id: null, operation: 'tool.Grep', status: 'ok', start_ms: 5000, end_ms: null, attributes: '{broken' },
        {
          agent_id: 'main-x', tenant_id: null, operation: 'tool.Bash', status: 'error', start_ms: 1000, end_ms: 9999,
          attributes: JSON.stringify({ tool_name: 'Bash', input_summary: 'x'.repeat(500) }),
        },
      ]),
    }))
    expect(s.nodes[1]!.lastTool).toEqual({ name: 'Grep', summary: null, at: 5, ok: true })
    expect(s.nodes[0]!.lastTool).toEqual({ name: 'Bash', summary: 'x'.repeat(200), at: 9, ok: false })
  })

  it('approvals: matched to their agent without case, id and times only', async () => {
    const s = await build(sources({
      pendingApprovals: () => Promise.resolve([{
        id: 'ap-1', agent_id: 'Agent-A', category: 'email_send', action_description: 'private', action_payload: 'private',
        status: 'pending', timeout_at: null, telegram_message_id: null, requested_at: 7, resolved_at: null, resolved_by: null,
        tenant_id: 'default',
      }]),
    }))
    expect(s.nodes[1]!.approvals).toEqual([{ id: 'ap-1', category: 'email_send', requestedAt: 7, timeoutAt: null }])
    expect(s.nodes[0]!.approvals).toEqual([])
  })
})

// The route's OWN check, without the gate in front of it: web.ts refuses a tenant admin earlier, so only a direct call
// shows that the route does not rely on that.
describe('tryHandleFleetLive: global admin only', () => {
  async function call(role: string | undefined, tenantId: string | null | undefined, kind: string | undefined) {
    let status = 200
    let body = ''
    const res = { writeHead: (s: number) => { status = s }, setHeader: () => {}, end: (b?: unknown) => { body = String(b ?? '') } }
    const url = new URL('http://localhost/api/fleet-live')
    const ctx = { req: { headers: {} }, res, path: url.pathname, method: 'GET', url, role, tenantId, auth: kind ? { kind } : undefined } as unknown as RouteContext
    expect(await tryHandleFleetLive(ctx, sources())).toBe(true)
    return { status, body }
  }

  it.each([
    ['a tenant admin token', 'admin', 'tenant-a', 'token'],
    ['a tenant admin session', 'admin', 'tenant-a', 'session'],
    ['an admin with a blank tenant', 'admin', '', 'session'],
    ['a device key with the admin role', 'admin', 'default', 'device'],
    ['a fleet agent', 'fleet_agent', 'default', 'token'],
    ['a tenant user', 'agent', 'default', 'session'],
    ['nobody', undefined, undefined, undefined],
  ])('%s: 403 and no data', async (_label, role, tenantId, kind) => {
    const r = await call(role, tenantId, kind)
    expect(r.status).toBe(403)
    expect(r.body).not.toContain('nodes')
  })

  it('a global admin is answered', async () => {
    const r = await call('admin', null, 'session')
    expect(r.status).toBe(200)
    expect(r.body).toContain('nodes')
  })
})
