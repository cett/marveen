// ---------- route-level contract tests ----------
// The SQL of the summary (the counts, the grouping, the order) is covered on PostgreSQL in
// src/__tests__/pg/skill-usage-summary.pg.test.ts; this file pins the HTTP layer only, with the db module mocked.
import { describe as descRoute, it as itRoute, expect as expectRoute, vi, beforeEach as routeBeforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { RouteContext } from '../web/routes/types.js'

const { mockGetSkillUsageSummary, mockGetSkillUsageRows, mockLogSkillUsage } = vi.hoisted(() => ({
  mockGetSkillUsageSummary: vi.fn(),
  mockGetSkillUsageRows: vi.fn().mockReturnValue([]),
  mockLogSkillUsage: vi.fn(),
}))
vi.mock('../db.js', () => ({
  logSkillUsage: mockLogSkillUsage,
  getSkillUsageRows: mockGetSkillUsageRows,
  getSkillUsageStats: vi.fn().mockReturnValue([]),
  getSkillUsageSummary: mockGetSkillUsageSummary,
}))

import { tryHandleSkillUsage } from '../web/routes/skill-usage.js'

function makeCtx(method: string, path: string, body?: object): { ctx: RouteContext; out: { status: number; body: unknown } } {
  const req = new EventEmitter() as NodeJS.EventEmitter & { method: string; headers: Record<string, string> }
  req.method = method
  req.headers = {}
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out = { status: 200, body: null as unknown }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = b } },
  } as unknown as import('node:http').ServerResponse
  const url = new URL('http://localhost' + path)
  const ctx: RouteContext = { req: req as unknown as import('node:http').IncomingMessage, res, path: url.pathname, method, url }
  return { ctx, out }
}

descRoute('GET /api/skill-usage/summary route', () => {
  routeBeforeEach(() => vi.clearAllMocks())

  itRoute('returns summary array from db', async () => {
    const fixture = [{ skill_name: 'skill-x', last_used_at: 1700000000, total_count: 5, count_30d: 3, count_90d: 5 }]
    mockGetSkillUsageSummary.mockReturnValue(fixture)
    const { ctx, out } = makeCtx('GET', '/api/skill-usage/summary')
    const handled = await tryHandleSkillUsage(ctx)
    expectRoute(handled).toBe(true)
    expectRoute(out.status).toBe(200)
    expectRoute(out.body).toEqual(fixture)
  })

  itRoute('returns empty array when no usage data', async () => {
    mockGetSkillUsageSummary.mockReturnValue([])
    const { ctx, out } = makeCtx('GET', '/api/skill-usage/summary')
    await tryHandleSkillUsage(ctx)
    expectRoute(out.body).toEqual([])
  })

  itRoute('does not interfere with /api/skill-usage/stats', async () => {
    const { ctx, out } = makeCtx('GET', '/api/skill-usage/stats')
    const handled = await tryHandleSkillUsage(ctx)
    expectRoute(handled).toBe(true)
    expectRoute(mockGetSkillUsageSummary).not.toHaveBeenCalled()
  })
})

descRoute('POST /api/skill-usage route', () => {
  routeBeforeEach(() => vi.clearAllMocks())

  itRoute('records a valid usage event', async () => {
    const { ctx, out } = makeCtx('POST', '/api/skill-usage', {
      agent_id: 'agent-a', skill_name: 'fleet-helper', trigger_type: 'tool_call', session_id: 'sess-1',
    })
    const handled = await tryHandleSkillUsage(ctx)
    expectRoute(handled).toBe(true)
    expectRoute(out.status).toBe(200)
    expectRoute(out.body).toEqual({ ok: true })
    expectRoute(mockLogSkillUsage).toHaveBeenCalledWith('agent-a', 'fleet-helper', 'tool_call', 'sess-1', undefined)
  })

  itRoute('records a valid usage event without a session_id', async () => {
    const { ctx } = makeCtx('POST', '/api/skill-usage', {
      agent_id: 'agent-a', skill_name: 'fleet-helper', trigger_type: 'skill_read',
    })
    await tryHandleSkillUsage(ctx)
    expectRoute(mockLogSkillUsage).toHaveBeenCalledWith('agent-a', 'fleet-helper', 'skill_read', undefined, undefined)
  })

  itRoute('rejects a body missing agent_id/skill_name/trigger_type', async () => {
    const { ctx, out } = makeCtx('POST', '/api/skill-usage', { agent_id: 'agent-a' })
    await tryHandleSkillUsage(ctx)
    expectRoute(out.status).toBe(400)
    expectRoute(mockLogSkillUsage).not.toHaveBeenCalled()
  })

  itRoute('rejects an invalid trigger_type', async () => {
    const { ctx, out } = makeCtx('POST', '/api/skill-usage', {
      agent_id: 'agent-a', skill_name: 'fleet-helper', trigger_type: 'bogus',
    })
    await tryHandleSkillUsage(ctx)
    expectRoute(out.status).toBe(400)
    expectRoute(mockLogSkillUsage).not.toHaveBeenCalled()
  })
})

descRoute('GET /api/skill-usage route (recent rows)', () => {
  routeBeforeEach(() => vi.clearAllMocks())

  itRoute('returns rows from db with no filters, using the default limit', async () => {
    const fixture = [{ id: 1, agent_id: 'agent-a', skill_name: 'fleet-helper', trigger_type: 'tool_call', session_id: null, created_at: 1700000000 }]
    mockGetSkillUsageRows.mockReturnValue(fixture)
    const { ctx, out } = makeCtx('GET', '/api/skill-usage')
    const handled = await tryHandleSkillUsage(ctx)
    expectRoute(handled).toBe(true)
    expectRoute(out.body).toEqual(fixture)
    expectRoute(mockGetSkillUsageRows).toHaveBeenCalledWith({ since: undefined, agentId: undefined, skillName: undefined, limit: 500 })
  })

  itRoute('passes since/agent_id/skill_name/limit query params through', async () => {
    mockGetSkillUsageRows.mockReturnValue([])
    const { ctx } = makeCtx('GET', '/api/skill-usage?since=3600&agent_id=agent-a&skill_name=fleet-helper&limit=10')
    await tryHandleSkillUsage(ctx)
    expectRoute(mockGetSkillUsageRows).toHaveBeenCalledWith({ since: 3600, agentId: 'agent-a', skillName: 'fleet-helper', limit: 10 })
  })
})

descRoute('unrelated path', () => {
  itRoute('falls through (returns false)', async () => {
    const { ctx } = makeCtx('GET', '/api/something-else')
    expectRoute(await tryHandleSkillUsage(ctx)).toBe(false)
  })
})

descRoute('POST /api/skill-usage route: source', () => {
  routeBeforeEach(() => vi.clearAllMocks())

  itRoute('passes a valid source through to logSkillUsage', async () => {
    const { ctx, out } = makeCtx('POST', '/api/skill-usage', {
      agent_id: 'agent-a', skill_name: 'fleet-helper', trigger_type: 'skill_read', session_id: 's', source: 'bash_script',
    })
    await tryHandleSkillUsage(ctx)
    expectRoute(out.status).toBe(200)
    expectRoute(mockLogSkillUsage).toHaveBeenCalledWith('agent-a', 'fleet-helper', 'skill_read', 's', 'bash_script')
  })

  itRoute('an invalid source is a 400 and never reaches logSkillUsage', async () => {
    const { ctx, out } = makeCtx('POST', '/api/skill-usage', {
      agent_id: 'agent-a', skill_name: 'fleet-helper', trigger_type: 'skill_read', source: 'nope',
    })
    await tryHandleSkillUsage(ctx)
    expectRoute(out.status).toBe(400)
    expectRoute(mockLogSkillUsage).not.toHaveBeenCalled()
  })
})
