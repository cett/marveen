// buildFleetSnapshot with fake sources: the joins and the filters, no database, tmux or files.
import { describe, expect, it } from 'vitest'
import {
  buildFleetSnapshot, composeSnapshot, LAST_TOOL_LOOKBACK_MS, LIVE_EDGE_WINDOW_SECONDS, memberScope, memberSources,
  readFleetState, type FleetLiveSources,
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
    memberTopology: () => Promise.reject(new Error('not a tenant user')),
    exclusiveAgents: () => Promise.reject(new Error('not a tenant user')),
    runtime: (id, running) => Promise.resolve({ label: `L ${id}`, model: running ? 'model-1' : null, contextPercent: null }),
    blackboard: () => Promise.resolve([]),
    pendingApprovals: () => Promise.resolve([]),
    lastTools: () => Promise.resolve([]),
    messageEdges: () => Promise.resolve([]),
    runningTools: () => Promise.resolve({ calls: [], known: new Set<string>() }),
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

// A tenant user's picture. The sources answer as if nothing were filtered before them (SQLite has no row-level security),
// and name the main agent in the tenant's cluster, so that every rule here is the composition's own.
describe('a tenant user', () => {
  const AGENTS = ['main-x', 'agent-own', 'agent-shared']
  const member = (over: Partial<FleetLiveSources> = {}, exclusive: string[] = ['agent-own']) => sources({
    activity: () => Promise.resolve({
      entries: AGENTS.map((name) => ({ name, isMain: name === 'main-x', running: true, state: 'working', mode: null, tail: [] })),
      runningSince: new Map(AGENTS.map((name) => [name, 1_799_999_000])),
    }),
    topology: () => Promise.reject(new Error('the admin topology must not be read')),
    memberTopology: (t) => Promise.resolve({ agentIds: [...AGENTS], clusters: [{ id: t, name: 'A', rootId: 'main-x', nodeIds: [...AGENTS] }] }),
    exclusiveAgents: () => Promise.resolve(exclusive),
    runtime: (id) => Promise.resolve({ label: `L ${id}`, model: 'model-1', contextPercent: 40 }),
    ...over,
  })
  const see = (s: FleetLiveSources, tenantId = 'tenant-a') =>
    buildFleetSnapshot(memberScope(tenantId), memberSources(s, tenantId))
  const detail = (s: Awaited<ReturnType<typeof see>>) =>
    s.nodes.map((n) => [n.id, n.isMain, n.state, n.runningSince, n.model, n.contextPercent])

  it('an exclusive agent in full, a shared one as running only; the main agent is no node and no centre', async () => {
    const s = await see(member())
    expect(detail(s)).toEqual([
      ['agent-own', false, 'working', 1_799_999_000, 'model-1', 40],
      ['agent-shared', false, 'running', null, null, null],
    ])
    expect(s.tenants).toEqual([{ id: 'tenant-a', name: 'A', rootId: null, nodeIds: ['agent-own', 'agent-shared'] }])
    expect(JSON.stringify(s)).not.toContain('main-x')
  })

  it('a shared agent with no running session is stopped, whatever its pane state says', async () => {
    const s = await see(member({
      activity: () => Promise.resolve({
        entries: [{ name: 'agent-shared', isMain: false, running: false, state: 'unreachable', mode: null, tail: [] }],
        runningSince: new Map(),
      }),
    }, []))
    expect(s.nodes.map((n) => [n.id, n.state])).toEqual([['agent-own', 'stopped'], ['agent-shared', 'stopped']])
  })

  it('when the exclusive agents cannot be read, every agent is shared', async () => {
    const s = await see(member({ exclusiveAgents: () => Promise.reject(new Error('down')) }))
    expect(detail(s)).toEqual([
      ['agent-own', false, 'running', null, null, null],
      ['agent-shared', false, 'running', null, null, null],
    ])
  })

  it('a member state without the exclusive set shows nobody in full', async () => {
    const s = member()
    const state = await readFleetState({ ...s, topology: () => s.memberTopology('tenant-a') }, NOW)
    const picture = composeSnapshot(state, memberScope('tenant-a'), 'main-x', NOW)
    expect(picture.nodes.map((n) => [n.state, n.model])).toEqual([['running', null], ['running', null]])
  })

  it('rows of every kind: only the ones tagged with the own tenant, on exclusive and shared agents alike', async () => {
    const board = (agent_id: string, tenant_id: string | null) => ({
      id: agent_id, agent_id, status: 'active' as const, summary: `canary of ${tenant_id}`, task_ref: null, blocked_by: null,
      blocked_reason: null, updated_at: 1, tenant_id: tenant_id as string,
    })
    const s = await see(member({
      blackboard: () => Promise.resolve([board('agent-own', 'tenant-b'), board('agent-shared', '_multi_')]),
      pendingApprovals: () => Promise.resolve(['tenant-b', '_multi_', null].map((tenant_id) => ({
        id: `canary-${tenant_id}`, agent_id: 'agent-shared', category: 'email_send', action_description: 'private',
        action_payload: 'private', status: 'pending' as const, timeout_at: null, telegram_message_id: null, requested_at: 7,
        resolved_at: null, resolved_by: null, tenant_id: tenant_id as string,
      }))),
      lastTools: () => Promise.resolve(['tenant-b', '_multi_', null].flatMap((tenant_id) => ['agent-own', 'agent-shared'].map((agent_id) => ({
        agent_id, tenant_id, operation: 'tool.CanaryTool', status: 'ok', start_ms: NOW, end_ms: NOW,
        attributes: JSON.stringify({ tool_name: 'CanaryTool', input_summary: `canary of ${tenant_id}` }),
      })))),
      messageEdges: () => Promise.resolve(['tenant-b', '_multi_', null].map((tenant_id) => (
        { from_agent: 'agent-own', to_agent: 'agent-shared', tenant_id, n: 1, last_at: 1 }
      ))),
    }))
    expect(s.nodes.map((n) => [n.blackboard, n.approvals, n.lastTool])).toEqual([[null, [], null], [null, [], null]])
    expect(s.edges).toEqual([])
    expect(JSON.stringify(s)).not.toMatch(/canary|CanaryTool/)
  })

  it('a tool summary is redacted before it is cut', async () => {
    const secret = `ghp_${'a1B2'.repeat(10)}`
    const summary = `${'x'.repeat(185)} ${secret}`
    const s = await see(member({
      lastTools: () => Promise.resolve([{
        agent_id: 'agent-own', tenant_id: 'tenant-a', operation: 'tool.Bash', status: 'ok', start_ms: NOW, end_ms: NOW,
        attributes: JSON.stringify({ tool_name: 'Bash', input_summary: summary }),
      }]),
    }))
    const shown = s.nodes[0]!.lastTool!.summary!
    expect(shown).not.toContain('ghp_')
    expect(shown.length).toBeLessThanOrEqual(200)
  })

  it('a shared agent sends no free text, its own tagged rows included: no board row, no tool summary', async () => {
    const own = ['agent-own', 'agent-shared']
    const s = await see(member({
      blackboard: () => Promise.resolve(own.map((agent_id) => ({
        id: agent_id, agent_id, status: 'blocked' as const, summary: `board of ${agent_id}`, task_ref: `ref of ${agent_id}`,
        blocked_by: `by of ${agent_id}`, blocked_reason: `reason of ${agent_id}`, updated_at: 1, tenant_id: 'tenant-a',
      }))),
      lastTools: () => Promise.resolve(own.map((agent_id) => ({
        agent_id, tenant_id: 'tenant-a', operation: 'tool.Bash', status: 'ok', start_ms: NOW, end_ms: NOW,
        attributes: JSON.stringify({ tool_name: 'Bash', input_summary: `input of ${agent_id}` }),
      }))),
    }))
    const [mine, shared] = s.nodes
    expect([mine!.blackboard?.summary, mine!.lastTool?.summary]).toEqual(['board of agent-own', 'input of agent-own'])
    expect([shared!.blackboard, shared!.lastTool]).toEqual([null, { name: 'Bash', summary: null, at: Math.floor(NOW / 1000), ok: true }])
    expect(JSON.stringify(s)).not.toContain('of agent-shared')
  })
})

// The route's OWN check, without the gate in front of it: web.ts refuses a tenant admin earlier, so only a direct call
// shows that the route does not rely on that.
describe('tryHandleFleetLive: a global admin, or a signed-in tenant user', () => {
  const tenantSources = () => sources({
    memberTopology: (t) => Promise.resolve({ agentIds: ['agent-a'], clusters: [{ id: t, name: 'A', rootId: null, nodeIds: ['agent-a'] }] }),
    exclusiveAgents: () => Promise.resolve([]),
  })

  async function call(role: string | undefined, tenantId: string | null | undefined, kind: string | undefined, query = '') {
    let status = 200
    let body = ''
    const res = { writeHead: (s: number) => { status = s }, setHeader: () => {}, end: (b?: unknown) => { body = String(b ?? '') } }
    const url = new URL(`http://localhost/api/fleet-live${query}`)
    const ctx = { req: { headers: {} }, res, path: url.pathname, method: 'GET', url, role, tenantId, auth: kind ? { kind } : undefined } as unknown as RouteContext
    expect(await tryHandleFleetLive(ctx, tenantSources())).toBe(true)
    return { status, body }
  }

  it.each([
    ['a tenant admin token', 'admin', 'tenant-a', 'token'],
    ['a tenant admin session', 'admin', 'tenant-a', 'session'],
    ['an admin with a blank tenant', 'admin', '', 'session'],
    ['a device key with the admin role', 'admin', 'default', 'device'],
    ['a device key', 'agent', 'default', 'device'],
    ['a token with a tenant user role', 'agent', 'tenant-a', 'token'],
    ['a federation peer', 'agent', 'default', 'federation'],
    ['a fleet agent', 'fleet_agent', 'default', 'token'],
    ['a session of a fleet agent role', 'fleet_agent', 'tenant-a', 'session'],
    ['a session without a tenant', 'viewer', null, 'session'],
    ['a session with a blank tenant', 'agent', '', 'session'],
    ['nobody', undefined, undefined, undefined],
  ])('%s: 403 and no data', async (_label, role, tenantId, kind) => {
    const r = await call(role, tenantId, kind)
    expect(r.status).toBe(403)
    expect(r.body).not.toContain('nodes')
  })

  it.each(['agent', 'read_only', 'viewer'])('a signed-in %s gets its tenant, with or without naming it', async (role) => {
    for (const query of ['', '?tenant=', '?tenant=tenant-a']) {
      const r = await call(role, 'tenant-a', 'session', query)
      expect(r.status, query).toBe(200)
      expect(JSON.parse(r.body), query).toMatchObject({ tenant: 'tenant-a', nodes: [{ id: 'agent-a', state: 'stopped' }] })
    }
  })

  it.each(['?tenant=tenant-b', '?tenant=default', '?tenant=tenant-a&tenant=tenant-b', '?tenant=TENANT-A', '?tenant=_multi_'])(
    'a tenant user asking %s: 403', async (query) => {
      const r = await call('agent', 'tenant-a', 'session', query)
      expect(r.status).toBe(403)
      expect(r.body).not.toContain('nodes')
    })

  it('a global admin is answered', async () => {
    const r = await call('admin', null, 'session')
    expect(r.status).toBe(200)
    expect(r.body).toContain('nodes')
  })
})

describe('the running tools that are dropped', () => {
  it('those of idle and of stopped agents', async () => {
    let dropped: string[] = []
    const entry = (name: string, running: boolean, state: string) => ({ name, isMain: false, running, state, mode: null, tail: [] })
    await readFleetState(sources({
      activity: () => Promise.resolve({
        entries: [entry('agent-idle', true, 'idle'), entry('agent-off', false, 'stopped'), entry('agent-busy', true, 'working')],
        runningSince: new Map(),
      }),
      runningTools: (idle) => { dropped = idle; return Promise.resolve({ calls: [], known: new Set<string>() }) },
    }), NOW)
    expect(dropped).toEqual(['agent-idle', 'agent-off'])
  })
})
