import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { RouteContext } from '../web/routes/types.js'

// ---------- fixtures (privacy: no real agent names) ----------
const ROW_A = {
  id: 'bb000001',
  agent_id: 'agent-a',
  task_ref: 'task-001',
  status: 'active',
  summary: 'Working on feature X',
  updated_at: 1700000000,
  tenant_id: 'default',
}
const ROW_B = {
  id: 'bb000002',
  agent_id: 'agent-b',
  task_ref: null,
  status: 'done',
  summary: 'Finished refactor',
  updated_at: 1700001000,
  tenant_id: 'default',
}

// ---------- db mock ----------
const mockListBlackboardRows = vi.fn<(limit: number, tenantId?: string | null) => object[]>(() => [])
const mockGetLastOutboundMessageTimes = vi.fn<(agentIds: string[], sinceSec: number) => object[]>(() => [])
const mockGetLastBlackboardChangeTimes = vi.fn<(agentIds: string[]) => object[]>(() => [])
const mockBlackboardRowExistsForAgent = vi.fn<(agentId: string) => boolean>(() => false)
const mockGetBlackboardRowById = vi.fn<(id: string) => object | undefined>(() => undefined)
const mockUpdateBlackboardRowById = vi.fn<(id: string, fields: unknown, scope?: unknown) => boolean>(() => true)
const mockInsertBlackboardHistory = vi.fn()
const mockListBlackboardHistory = vi.fn<(opts?: unknown) => object[]>(() => [])
const mockUpsertBlackboard = vi.fn<(agent_id: unknown, data: unknown) => object>(() => ({ ...ROW_A }))
// Default: every agent resolves to the 'default' tenant (fleet agent, no
// tenant_agent_availability rows) -- matches the untouched-ctx.tenantId tests below.
const mockResolveAgentTenant = vi.fn<(agent_id: unknown) => string>(() => 'default')
const mockWriteAgentAuditLog = vi.fn()
// #886: default to "no agent has an active plan binding" -- tests that care
// about the activePlan field override this per-test.
const mockListActivePlansForAgents = vi.fn<(agentIds: string[]) => Map<string, object>>(() => new Map())
const mockDeactivatePlanForAgent = vi.fn()
vi.mock('../db.js', async () => ({
  listBlackboardRows: (limit: number, tenantId?: string | null) => Promise.resolve(mockListBlackboardRows(limit, tenantId)),
  getLastOutboundMessageTimes: (ids: string[], since: number) => Promise.resolve(mockGetLastOutboundMessageTimes(ids, since)),
  getLastBlackboardChangeTimes: (ids: string[]) => Promise.resolve(mockGetLastBlackboardChangeTimes(ids)),
  blackboardRowExistsForAgent: (agentId: string) => Promise.resolve(mockBlackboardRowExistsForAgent(agentId)),
  getBlackboardRowById: (id: string) => Promise.resolve(mockGetBlackboardRowById(id)),
  updateBlackboardRowById: (id: string, fields: unknown, scope?: unknown) => Promise.resolve(mockUpdateBlackboardRowById(id, fields, scope)),
  // The REAL scope predicate from its module (pure, no database), so the route's pre-read check is exercised
  // against the shipped code, not against a copy of it.
  blackboardRowInScope: (await vi.importActual<typeof import('../db/agents.js')>('../db/agents.js')).blackboardRowInScope,
  insertBlackboardHistory: (a: unknown) => Promise.resolve(mockInsertBlackboardHistory(a)),
  listBlackboardHistory: (a: unknown) => Promise.resolve(mockListBlackboardHistory(a)),
  upsertBlackboard: (agent_id: unknown, data: unknown) => Promise.resolve(mockUpsertBlackboard(agent_id, data)),
  resolveAgentTenant: (agent_id: unknown) => Promise.resolve(mockResolveAgentTenant(agent_id)),
  writeAgentAuditLog: (opts: unknown) => mockWriteAgentAuditLog(opts),
  listActivePlansForAgents: (agentIds: string[]) => mockListActivePlansForAgents(agentIds),
  deactivatePlanForAgent: (agentId: string) => mockDeactivatePlanForAgent(agentId),
}))

// ---------- settings-store mock (default thresholds) ----------
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: vi.fn((key: string) => {
    if (key === 'BB_SIGNAL_A_MSG_HOURS') return 2
    if (key === 'BB_SIGNAL_A_BB_HOURS') return 4
    if (key === 'BB_SIGNAL_B_ACTIVE_HOURS') return 24
    return 0
  }),
}))

import { tryHandleBlackboard } from '../web/routes/blackboard.js'

// ---------- history fixtures ----------
const HISTORY_ROWS = [
  { id: 1, agent_id: 'agent-a', task_ref: 'task-001', status: 'active', summary: 'Started', created_at: 1700000000 },
  { id: 2, agent_id: 'agent-a', task_ref: 'task-001', status: 'done',   summary: 'Finished', created_at: 1700001000 },
]

// ---------- http helpers ----------
function makeCtx(
  method: string,
  path: string,
  body?: object,
  ctxOverrides: Partial<RouteContext> = {},
): { ctx: RouteContext; out: { status: number; body: unknown } } {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = new EventEmitter() as NodeJS.EventEmitter & { method: string; headers: Record<string, string> }
  req.method = method
  req.headers = {}
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out = { status: 200, body: null as unknown }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = b } },
  } as unknown as import('node:http').ServerResponse
  const url = new URL('http://localhost' + path)
  const ctx: RouteContext = { req: req as unknown as import('node:http').IncomingMessage, res, path: url.pathname, method, url, ...ctxOverrides }
  return { ctx, out }
}

// ---------- tests ----------
describe('GET /api/blackboard', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns list from db, max 10 rows', async () => {
    // Rows from the blackboard; no recent messages and an empty history
    // (-> lastChangedAt falls back to row.updated_at).
    mockListBlackboardRows.mockReturnValueOnce([ROW_A, ROW_B])
    const { ctx, out } = makeCtx('GET', '/api/blackboard')
    const handled = await tryHandleBlackboard(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    // ROW_A: active + updated_at 1700000000 far in the past (>24h) -> signal 'b'
    // ROW_B: done -> no signal
    expect(out.body).toEqual([{ ...ROW_A, signal: 'b' }, { ...ROW_B, signal: null }])
  })

  it('#886: includes activePlan for a row with a binding, omits it for a row without one', async () => {
    mockListBlackboardRows.mockReturnValueOnce([ROW_A, ROW_B])
    mockListActivePlansForAgents.mockReturnValueOnce(new Map([
      ['agent-a', { id: 'team-x', label: 'Team X', planType: 'team', channelsAllowed: true, source: 'rotation', activatedAt: 1, lastHeartbeat: 1, planUnresolved: false }],
    ]))
    const { ctx, out } = makeCtx('GET', '/api/blackboard')
    await tryHandleBlackboard(ctx)
    const rows = out.body as { agent_id: string; activePlan?: unknown }[]
    expect(rows.find((r) => r.agent_id === 'agent-a')?.activePlan).toMatchObject({ id: 'team-x', label: 'Team X' })
    expect(rows.find((r) => r.agent_id === 'agent-b')).not.toHaveProperty('activePlan')
  })

  it('returns empty array when table is empty', async () => {
    mockListBlackboardRows.mockReturnValueOnce([])
    const { ctx, out } = makeCtx('GET', '/api/blackboard')
    await tryHandleBlackboard(ctx)
    expect(out.body).toEqual([])
  })

  it('does not handle unrelated paths', async () => {
    const { ctx } = makeCtx('GET', '/api/other')
    const handled = await tryHandleBlackboard(ctx)
    expect(handled).toBe(false)
  })

  it('admin (role=admin) queries unfiltered -- no tenant WHERE clause', async () => {
    mockListBlackboardRows.mockReturnValueOnce([ROW_A, ROW_B])
    const { ctx } = makeCtx('GET', '/api/blackboard', undefined, { role: 'admin' })
    await tryHandleBlackboard(ctx)
    expect(mockListBlackboardRows).toHaveBeenCalledWith(10, null)
  })

  it('non-admin role narrows the query to ctx.tenantId', async () => {
    mockListBlackboardRows.mockReturnValueOnce([ROW_A])
    const { ctx } = makeCtx('GET', '/api/blackboard', undefined, { role: 'agent', tenantId: 'tenant-a' })
    await tryHandleBlackboard(ctx)
    expect(mockListBlackboardRows).toHaveBeenCalledWith(10, 'tenant-a')
  })

  it('non-admin role with no tenantId falls back to the "default" tenant', async () => {
    // rows=[] triggers listBlackboardWithSignals' early return, so no signal
    // lookups happen.
    mockListBlackboardRows.mockReturnValueOnce([])
    const { ctx } = makeCtx('GET', '/api/blackboard', undefined, { role: 'viewer' })
    await tryHandleBlackboard(ctx)
    expect(mockListBlackboardRows).toHaveBeenCalledWith(10, 'default')
    expect(mockGetLastOutboundMessageTimes).not.toHaveBeenCalled()
  })
})

describe('POST /api/blackboard', () => {
  beforeEach(() => vi.clearAllMocks())

  it('creates new row and calls upsertBlackboard with correct args', async () => {
    mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A })
    const { ctx, out } = makeCtx('POST', '/api/blackboard', {
      agent_id: 'agent-a',
      summary: 'Working on feature X',
      task_ref: 'task-001',
      status: 'active',
    })
    const handled = await tryHandleBlackboard(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect((out.body as { ok: boolean }).ok).toBe(true)
    expect(mockUpsertBlackboard).toHaveBeenCalledOnce()
    expect(mockUpsertBlackboard).toHaveBeenCalledWith(
      'agent-a',
      expect.objectContaining({ status: 'active', summary: 'Working on feature X', task_ref: 'task-001' })
    )
  })

  it('upserts when agent already has a row', async () => {
    mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A, summary: 'Updated' })
    const { ctx, out } = makeCtx('POST', '/api/blackboard', {
      agent_id: 'agent-a',
      summary: 'Updated',
    })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(200)
    expect((out.body as { row: { summary: string } }).row.summary).toBe('Updated')
    expect(mockUpsertBlackboard).toHaveBeenCalledOnce()
  })

  it('records a fleet-audit entry (action=create) for a first-time write', async () => {
    mockBlackboardRowExistsForAgent.mockReturnValueOnce(false) // no existing row for this agent
    mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A })
    const { ctx } = makeCtx('POST', '/api/blackboard', { agent_id: 'agent-a', summary: 'First write' })
    await tryHandleBlackboard(ctx)
    expect(mockWriteAgentAuditLog).toHaveBeenCalledOnce()
    expect(mockWriteAgentAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ agent_id: 'agent-a', entity: 'blackboard', action: 'create', entity_id: ROW_A.id })
    )
  })

  it('records a fleet-audit entry (action=update) when the agent already has a row', async () => {
    mockBlackboardRowExistsForAgent.mockReturnValueOnce(true) // existing row for this agent
    mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A, summary: 'Updated' })
    const { ctx } = makeCtx('POST', '/api/blackboard', { agent_id: 'agent-a', summary: 'Updated' })
    await tryHandleBlackboard(ctx)
    expect(mockWriteAgentAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ agent_id: 'agent-a', entity: 'blackboard', action: 'update' })
    )
  })

  it('a failing audit write does not fail the blackboard write itself', async () => {
    mockBlackboardRowExistsForAgent.mockReturnValueOnce(false)
    mockWriteAgentAuditLog.mockImplementationOnce(() => { throw new Error('audit db down') })
    mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A })
    const { ctx, out } = makeCtx('POST', '/api/blackboard', { agent_id: 'agent-a', summary: 'Still works' })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(200)
    expect((out.body as { ok: boolean }).ok).toBe(true)
  })

  it('rejects missing agent_id', async () => {
    const { ctx, out } = makeCtx('POST', '/api/blackboard', { summary: 'No agent' })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('required')
    expect((out.body as { error: string; field: string }).field).toBe('agent_id')
    expect(mockUpsertBlackboard).not.toHaveBeenCalled()
  })

  it('rejects missing summary', async () => {
    const { ctx, out } = makeCtx('POST', '/api/blackboard', { agent_id: 'agent-a' })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('required')
    expect((out.body as { error: string; field: string }).field).toBe('summary')
  })

  it('rejects summary longer than 500 chars', async () => {
    const { ctx, out } = makeCtx('POST', '/api/blackboard', {
      agent_id: 'agent-a',
      summary: 'x'.repeat(501),
    })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; hint: string }).error).toBe('limit_exceeded')
    expect((out.body as { error: string; hint: string }).hint).toMatch(/500/)
  })

  it('rejects invalid status', async () => {
    const { ctx, out } = makeCtx('POST', '/api/blackboard', {
      agent_id: 'agent-a',
      summary: 'ok',
      status: 'pending',
    })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('invalid_value')
    expect((out.body as { error: string; field: string }).field).toBe('status')
  })

  it('accepts all valid status values', async () => {
    for (const status of ['active', 'done', 'blocked']) {
      vi.clearAllMocks()
      mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A, status })
      const { ctx, out } = makeCtx('POST', '/api/blackboard', { agent_id: 'agent-a', summary: 'ok', status })
      await tryHandleBlackboard(ctx)
      expect(out.status).toBe(200)
    }
  })

  // No-op detection and history writes are implemented inside upsertBlackboard (db.ts), which
  // db-upsert-blackboard.test.ts covers. The history prune is tested on PostgreSQL in
  // src/__tests__/pg/blackboard-history-prune.pg.test.ts.
  // The route's responsibility is forwarding valid input to upsertBlackboard.
  it('passes task_ref=null when omitted from POST body', async () => {
    mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A, task_ref: null })
    const { ctx, out } = makeCtx('POST', '/api/blackboard', { agent_id: 'agent-a', summary: 'ok' })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(200)
    expect(mockUpsertBlackboard).toHaveBeenCalledWith(
      'agent-a',
      expect.objectContaining({ task_ref: null })
    )
  })
})

describe('POST /api/blackboard -- cross-tenant write guard', () => {
  beforeEach(() => vi.clearAllMocks())

  it('non-admin caller writing for an agent in their own tenant succeeds', async () => {
    mockResolveAgentTenant.mockReturnValueOnce('tenant-a')
    mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A })
    const { ctx, out } = makeCtx(
      'POST', '/api/blackboard',
      { agent_id: 'agent-a', summary: 'ok' },
      { role: 'agent', tenantId: 'tenant-a' },
    )
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(200)
    expect(mockUpsertBlackboard).toHaveBeenCalledOnce()
  })

  it('non-admin caller writing for an agent in a different tenant is forbidden', async () => {
    // agent-b resolves to tenant-b, but the caller is authenticated as tenant-a.
    mockResolveAgentTenant.mockReturnValueOnce('tenant-b')
    const { ctx, out } = makeCtx(
      'POST', '/api/blackboard',
      { agent_id: 'agent-b', summary: 'ok' },
      { role: 'agent', tenantId: 'tenant-a' },
    )
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(403)
    expect((out.body as { error: string }).error).toBe('forbidden')
    expect(mockUpsertBlackboard).not.toHaveBeenCalled()
  })

  it('non-admin caller cannot write for a "_multi_" (shared) agent, even from a real tenant', async () => {
    // shared-agent is assigned to 2+ tenants -> resolveAgentTenant returns the
    // '_multi_' sentinel, which never equals a real ctx.tenantId, so no tenant
    // user can write on its behalf -- only admin can (see bypass test below).
    mockResolveAgentTenant.mockReturnValueOnce('_multi_')
    const { ctx, out } = makeCtx(
      'POST', '/api/blackboard',
      { agent_id: 'shared-agent', summary: 'ok' },
      { role: 'agent', tenantId: 'tenant-a' },
    )
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(403)
    expect(mockUpsertBlackboard).not.toHaveBeenCalled()
  })

  it('a shared agent on its own fleet-agent token can post its own row', async () => {
    // The shared agent resolves to '_multi_', its token's tenant is the one it serves right now.
    mockResolveAgentTenant.mockReturnValue('_multi_')
    mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A })
    const { ctx, out } = makeCtx(
      'POST', '/api/blackboard',
      { agent_id: 'shared-agent', summary: 'ok' },
      { role: 'fleet_agent', tokenAgentId: 'shared-agent', tenantId: 'tenant-a' },
    )
    await tryHandleBlackboard(ctx)
    mockResolveAgentTenant.mockReturnValue('default')
    expect(out.status).toBe(200)
    expect(mockUpsertBlackboard).toHaveBeenCalledOnce()
  })

  it('the own-row post files its audit row with the tenant of the request context (not `_multi_`) and the action from the existence check', async () => {
    mockResolveAgentTenant.mockReturnValue('_multi_')
    mockBlackboardRowExistsForAgent.mockReturnValueOnce(true)
    mockWriteAgentAuditLog.mockClear()
    mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A, agent_id: 'shared-agent' })
    const { ctx, out } = makeCtx(
      'POST', '/api/blackboard',
      { agent_id: 'shared-agent', summary: 'ok', status: 'done', task_ref: 'task-9' },
      { role: 'fleet_agent', tokenAgentId: 'shared-agent', tenantId: 'tenant-a' },
    )
    await tryHandleBlackboard(ctx)
    mockResolveAgentTenant.mockReturnValue('default')
    expect(out.status).toBe(200)
    expect(mockUpsertBlackboard).toHaveBeenLastCalledWith('shared-agent', expect.objectContaining({ summary: 'ok', status: 'done', task_ref: 'task-9' }))
    expect(mockWriteAgentAuditLog).toHaveBeenCalledOnce()
    expect(mockWriteAgentAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      agent_id: 'shared-agent', entity: 'blackboard', action: 'update', tenant_id: 'tenant-a', detail: { status: 'done', task_ref: 'task-9' },
    }))
  })

  it('the own-row post of an agent with a first row is a `create`, and a failing audit write does not fail the post', async () => {
    mockBlackboardRowExistsForAgent.mockReturnValueOnce(false)
    mockWriteAgentAuditLog.mockClear()
    mockWriteAgentAuditLog.mockImplementationOnce(() => { throw new Error('audit down') })
    const { ctx, out } = makeCtx(
      'POST', '/api/blackboard',
      { agent_id: 'agent-a', summary: 'ok' },
      { role: 'fleet_agent', tokenAgentId: 'agent-a', tenantId: 'tenant-a' },
    )
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(200)
    expect(mockWriteAgentAuditLog).toHaveBeenCalledWith(expect.objectContaining({ agent_id: 'agent-a', action: 'create', tenant_id: 'tenant-a' }))
  })

  it('a fleet-agent token still cannot post the row of a shared agent that is not its own', async () => {
    mockResolveAgentTenant.mockReturnValue('_multi_')
    const { ctx, out } = makeCtx(
      'POST', '/api/blackboard',
      { agent_id: 'shared-agent', summary: 'ok' },
      { role: 'fleet_agent', tokenAgentId: 'agent-a', tenantId: 'tenant-a' },
    )
    await tryHandleBlackboard(ctx)
    mockResolveAgentTenant.mockReturnValue('default')
    expect(out.status).toBe(403)
    expect(mockUpsertBlackboard).not.toHaveBeenCalled()
  })

  for (const identityEnforced of [false, true]) {
    it(`${identityEnforced ? 'enforce' : 'shadow'}: a fleet-agent token posting for ANOTHER agent of its own tenant is 403 before any tenant lookup or write`, async () => {
      // the old tenant guard answered "same tenant: fine" here; the route's own identity guard comes first now
      mockResolveAgentTenant.mockReturnValue('tenant-a')
      mockResolveAgentTenant.mockClear()
      mockBlackboardRowExistsForAgent.mockClear()
      mockWriteAgentAuditLog.mockClear()
      const { ctx, out } = makeCtx(
        'POST', '/api/blackboard',
        { agent_id: 'agent-b', summary: 'forged' },
        { role: 'fleet_agent', tokenAgentId: 'agent-a', tenantId: 'tenant-a', identityEnforced },
      )
      await tryHandleBlackboard(ctx)
      mockResolveAgentTenant.mockReturnValue('default')
      expect(out.status).toBe(403)
      expect(mockResolveAgentTenant).not.toHaveBeenCalled()
      expect(mockBlackboardRowExistsForAgent).not.toHaveBeenCalled()
      expect(mockUpsertBlackboard).not.toHaveBeenCalled()
      expect(mockWriteAgentAuditLog).not.toHaveBeenCalled()
    })
  }

  it('a fleet-agent token without an agent is not "own row" of anybody', async () => {
    mockResolveAgentTenant.mockReturnValue('_multi_')
    const { ctx, out } = makeCtx(
      'POST', '/api/blackboard',
      { agent_id: 'shared-agent', summary: 'ok' },
      { role: 'fleet_agent', tenantId: 'tenant-a' },
    )
    await tryHandleBlackboard(ctx)
    mockResolveAgentTenant.mockReturnValue('default')
    expect(out.status).toBe(403)
  })

  it('admin caller bypasses the tenant check even for a mismatched tenant', async () => {
    mockUpsertBlackboard.mockReturnValueOnce({ ...ROW_A })
    const { ctx, out } = makeCtx(
      'POST', '/api/blackboard',
      { agent_id: 'agent-a', summary: 'ok' },
      { role: 'admin', tenantId: 'some-other-tenant' },
    )
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(200)
    expect(mockResolveAgentTenant).not.toHaveBeenCalled()
    expect(mockUpsertBlackboard).toHaveBeenCalledOnce()
  })
})

describe('PATCH /api/blackboard/:id', () => {
  beforeEach(() => vi.clearAllMocks())

  it('updates status and summary', async () => {
    mockGetBlackboardRowById
      .mockReturnValueOnce({ ...ROW_A })
      .mockReturnValueOnce({ ...ROW_A, status: 'done', summary: 'Finished' })
    const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000001', { status: 'done', summary: 'Finished' })
    const handled = await tryHandleBlackboard(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect((out.body as { row: { status: string } }).row.status).toBe('done')
    expect(mockUpdateBlackboardRowById).toHaveBeenCalledWith('bb000001', expect.objectContaining({ status: 'done', summary: 'Finished' }), { tenantId: 'default' })
    expect(mockInsertBlackboardHistory).toHaveBeenCalledOnce()
    expect(mockInsertBlackboardHistory).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'done' })
    )
    expect(mockWriteAgentAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ agent_id: ROW_A.agent_id, entity: 'blackboard', action: 'update', entity_id: ROW_A.id })
    )
  })

  it('does not record a fleet-audit entry when the id does not exist', async () => {
    mockGetBlackboardRowById.mockReturnValueOnce(undefined)
    const { ctx } = makeCtx('PATCH', '/api/blackboard/nonexistent', { status: 'done' })
    await tryHandleBlackboard(ctx)
    expect(mockWriteAgentAuditLog).not.toHaveBeenCalled()
  })

  it('returns 404 when id does not exist', async () => {
    mockGetBlackboardRowById.mockReturnValueOnce(undefined)
    const { ctx, out } = makeCtx('PATCH', '/api/blackboard/nonexistent', { status: 'done' })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(404)
    expect(mockInsertBlackboardHistory).not.toHaveBeenCalled()
  })

  it('rejects invalid status in PATCH', async () => {
    const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000001', { status: 'paused' })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('invalid_value')
    expect((out.body as { error: string; field: string }).field).toBe('status')
  })

  it('rejects summary > 500 chars in PATCH', async () => {
    const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000001', { summary: 'y'.repeat(501) })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(400)
  })

  describe('write scope (tenant / owner)', () => {
    const FOREIGN = { ...ROW_A, id: 'bb000009', agent_id: 'agent-z', tenant_id: 'tenant-other' }
    const SHARED = { ...ROW_A, id: 'bb000008', agent_id: 'agent-s', tenant_id: '_multi_' }

    function expectNothingWritten(out: { status: number; body: unknown }) {
      expect(out.status).toBe(404)
      expect(mockUpdateBlackboardRowById).not.toHaveBeenCalled()
      expect(mockInsertBlackboardHistory).not.toHaveBeenCalled()
      expect(mockWriteAgentAuditLog).not.toHaveBeenCalled()
      expect(mockDeactivatePlanForAgent).not.toHaveBeenCalled()
    }

    it('a tenant caller cannot patch a row of another tenant (404, same as a missing id)', async () => {
      mockGetBlackboardRowById.mockReturnValueOnce({ ...FOREIGN })
      const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000009', { status: 'done' }, { role: 'editor' as never, tenantId: 'tenant-mine' })
      await tryHandleBlackboard(ctx)
      expectNothingWritten(out)
    })

    it('a tenant caller cannot patch a shared (_multi_) row', async () => {
      mockGetBlackboardRowById.mockReturnValueOnce({ ...SHARED })
      const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000008', { status: 'done' }, { role: 'editor' as never, tenantId: 'tenant-mine' })
      await tryHandleBlackboard(ctx)
      expectNothingWritten(out)
    })

    it('a tenant caller patches a row of its own tenant, scoped to that tenant', async () => {
      const own = { ...ROW_A, tenant_id: 'tenant-mine' }
      mockGetBlackboardRowById.mockReturnValueOnce(own).mockReturnValueOnce({ ...own, status: 'done' })
      const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000001', { status: 'done' }, { role: 'editor' as never, tenantId: 'tenant-mine' })
      await tryHandleBlackboard(ctx)
      expect(out.status).toBe(200)
      expect(mockUpdateBlackboardRowById).toHaveBeenCalledWith('bb000001', expect.anything(), { tenantId: 'tenant-mine' })
    })

    it('a fleet agent cannot patch another agent\'s row, even in its own tenant', async () => {
      mockGetBlackboardRowById.mockReturnValueOnce({ ...ROW_B })
      const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000002', { status: 'active' }, { role: 'fleet_agent', tenantId: 'default', tokenAgentId: 'agent-a' })
      await tryHandleBlackboard(ctx)
      expectNothingWritten(out)
    })

    it('a fleet agent patches its own row, scoped to the owner', async () => {
      mockGetBlackboardRowById.mockReturnValueOnce({ ...ROW_A }).mockReturnValueOnce({ ...ROW_A, status: 'done' })
      const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000001', { status: 'done' }, { role: 'fleet_agent', tenantId: 'default', tokenAgentId: 'agent-a' })
      await tryHandleBlackboard(ctx)
      expect(out.status).toBe(200)
      expect(mockUpdateBlackboardRowById).toHaveBeenCalledWith('bb000001', expect.anything(), { ownerAgentId: 'agent-a' })
    })

    it('a fleet agent whose token names no agent patches nothing', async () => {
      mockGetBlackboardRowById.mockReturnValueOnce({ ...ROW_A })
      const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000001', { status: 'done' }, { role: 'fleet_agent', tenantId: 'default' })
      await tryHandleBlackboard(ctx)
      expectNothingWritten(out)
    })

    it('admin patches a row of any tenant, unscoped', async () => {
      mockGetBlackboardRowById.mockReturnValueOnce({ ...FOREIGN }).mockReturnValueOnce({ ...FOREIGN, status: 'done' })
      const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000009', { status: 'done' }, { role: 'admin', tenantId: null })
      await tryHandleBlackboard(ctx)
      expect(out.status).toBe(200)
      expect(mockUpdateBlackboardRowById).toHaveBeenCalledWith('bb000009', expect.anything(), undefined)
    })

    it('when the conditional UPDATE writes nothing (row moved since the read) the answer is 404 and nothing else is written', async () => {
      mockGetBlackboardRowById.mockReturnValueOnce({ ...ROW_A })
      mockUpdateBlackboardRowById.mockReturnValueOnce(false)
      const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000001', { status: 'done' })
      await tryHandleBlackboard(ctx)
      expect(out.status).toBe(404)
      expect(mockInsertBlackboardHistory).not.toHaveBeenCalled()
      expect(mockWriteAgentAuditLog).not.toHaveBeenCalled()
      expect(mockDeactivatePlanForAgent).not.toHaveBeenCalled()
    })
  })

  it('does not handle non-matching path', async () => {
    const { ctx } = makeCtx('PATCH', '/api/other/bb000001')
    const handled = await tryHandleBlackboard(ctx)
    expect(handled).toBe(false)
  })

  it('does not record history on no-op PATCH (identical data)', async () => {
    // PATCH body matches existing row exactly -- nothing changes
    mockGetBlackboardRowById
      .mockReturnValueOnce({ ...ROW_A })
      .mockReturnValueOnce({ ...ROW_A })
    const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000001', {
      status: ROW_A.status,
      summary: ROW_A.summary,
      task_ref: ROW_A.task_ref,
    })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(200)
    expect(mockInsertBlackboardHistory).not.toHaveBeenCalled()
  })

  it('PATCH to status=blocked persists blocked_by/blocked_reason on the row and in history', async () => {
    const blockedRow = { ...ROW_A, status: 'blocked', blocked_by: 'agent-c', blocked_reason: 'waiting on review' }
    mockGetBlackboardRowById
      .mockReturnValueOnce({ ...ROW_A })
      .mockReturnValueOnce(blockedRow)
    const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000001', {
      status: 'blocked', blocked_by: 'agent-c', blocked_reason: 'waiting on review',
    })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(200)
    expect((out.body as { row: typeof blockedRow }).row.blocked_by).toBe('agent-c')
    expect(mockInsertBlackboardHistory).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'blocked', blocked_by: 'agent-c', blocked_reason: 'waiting on review', resolved_by: null })
    )
  })

  it('PATCH moving a row out of blocked clears blocked_by/blocked_reason and records resolved_by', async () => {
    const blockedRow = { ...ROW_A, status: 'blocked', blocked_by: 'agent-c', blocked_reason: 'waiting on review' }
    mockGetBlackboardRowById
      .mockReturnValueOnce(blockedRow)
      .mockReturnValueOnce({ ...ROW_A, status: 'active', blocked_by: null, blocked_reason: null })
    const { ctx, out } = makeCtx('PATCH', '/api/blackboard/bb000001', { status: 'active', resolved_by: 'agent-d' })
    await tryHandleBlackboard(ctx)
    expect(out.status).toBe(200)
    expect((out.body as { row: { blocked_by: string | null } }).row.blocked_by).toBeNull()
    expect(mockInsertBlackboardHistory).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'active', blocked_by: null, blocked_reason: null, resolved_by: 'agent-d' })
    )
  })
})

describe('GET /api/blackboard/history', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListBlackboardHistory.mockReturnValue(HISTORY_ROWS)
  })

  it('returns history rows from db', async () => {
    const { ctx, out } = makeCtx('GET', '/api/blackboard/history')
    const handled = await tryHandleBlackboard(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body).toEqual(HISTORY_ROWS)
  })

  it('passes null tenantId (unfiltered) to db function for admin', async () => {
    const { ctx } = makeCtx('GET', '/api/blackboard/history', undefined, { role: 'admin' })
    await tryHandleBlackboard(ctx)
    expect(mockListBlackboardHistory).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: null })
    )
  })

  it('passes ctx.tenantId to db function for non-admin', async () => {
    const { ctx } = makeCtx('GET', '/api/blackboard/history', undefined, { role: 'read_only', tenantId: 'tenant-a' })
    await tryHandleBlackboard(ctx)
    expect(mockListBlackboardHistory).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-a' })
    )
  })

  it('passes agent_id filter to db function', async () => {
    const { ctx } = makeCtx('GET', '/api/blackboard/history?agent_id=agent-a')
    await tryHandleBlackboard(ctx)
    expect(mockListBlackboardHistory).toHaveBeenCalledWith(
      expect.objectContaining({ agent_id: 'agent-a' })
    )
  })

  it('passes since filter as integer to db function', async () => {
    const { ctx } = makeCtx('GET', '/api/blackboard/history?since=1700000000')
    await tryHandleBlackboard(ctx)
    expect(mockListBlackboardHistory).toHaveBeenCalledWith(
      expect.objectContaining({ since: 1700000000 })
    )
  })

  it('passes limit filter to db function', async () => {
    const { ctx } = makeCtx('GET', '/api/blackboard/history?limit=5')
    await tryHandleBlackboard(ctx)
    expect(mockListBlackboardHistory).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 5 })
    )
  })

  it('clamps limit to 200', async () => {
    const { ctx } = makeCtx('GET', '/api/blackboard/history?limit=999')
    await tryHandleBlackboard(ctx)
    expect(mockListBlackboardHistory).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 200 })
    )
  })

  it('returns empty array when db returns nothing', async () => {
    mockListBlackboardHistory.mockReturnValue([])
    const { ctx, out } = makeCtx('GET', '/api/blackboard/history')
    await tryHandleBlackboard(ctx)
    expect(out.body).toEqual([])
  })

  it('returns 400 when since is not an integer', async () => {
    const { ctx, out } = makeCtx('GET', '/api/blackboard/history?since=abc')
    const handled = await tryHandleBlackboard(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('invalid_value')
    expect((out.body as { error: string; field: string }).field).toBe('since')
    expect(mockListBlackboardHistory).not.toHaveBeenCalled()
  })

  it('does NOT interfere with the existing /api/blackboard GET', async () => {
    mockListBlackboardRows.mockReturnValueOnce([ROW_A])
    const { ctx, out } = makeCtx('GET', '/api/blackboard')
    const handled = await tryHandleBlackboard(ctx)
    expect(handled).toBe(true)
    expect(out.body).toEqual([{ ...ROW_A, signal: 'b' }])
  })
})
