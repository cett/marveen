import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import type { RouteContext } from '../web/routes/types.js'

vi.mock('../web/channel-monitor.js', () => ({
  hardRestartMainAgentChannels: vi.fn().mockReturnValue({ ok: true }),
}))
vi.mock('../web/agent-process.js', () => ({
  startAgentProcess: vi.fn().mockResolvedValue({ ok: true }),
  stopAgentProcess: vi.fn().mockResolvedValue({ ok: true }),
  restartAgentProcess: vi.fn().mockResolvedValue({ ok: true }),
  getAgentProcessInfo: vi.fn().mockReturnValue({ running: false, pid: null }),
}))
vi.mock('../web/manual-restart-gate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/manual-restart-gate.js')>()),
  gateManualRestart: vi.fn().mockResolvedValue({ allow: true, reason: 'idle' }),
}))
vi.mock('../web/auto-restart-store.js', () => ({
  readAutoRestartConfig: vi.fn().mockReturnValue({ enabled: false }),
  writeAutoRestartConfig: vi.fn().mockResolvedValue({ enabled: true, maxRestarts: 3 }),
}))
vi.mock('../web/context-guard-store.js', () => ({
  readContextGuardConfig: vi.fn().mockReturnValue({ enabled: false, limitPct: 80 }),
  writeContextGuardConfig: vi.fn().mockResolvedValue({ enabled: true, limitPct: 85 }),
}))
vi.mock('../web/context-guard-runner.js', () => ({
  getContextGuardStatus: vi.fn().mockReturnValue([{ name: 'agent-main', phase: 'idle', contextPct: 10 }]),
}))
vi.mock('../store-watcher.js', () => ({
  startStoreWatcher: vi.fn(),
  stopStoreWatcher: vi.fn(),
}))
vi.mock('../web/agent-desired-state.js', () => ({
  addDesiredAgent: vi.fn(),
  removeDesiredAgent: vi.fn(),
  getDesiredAgents: vi.fn().mockReturnValue(new Set()),
}))
vi.mock('../db.js', () => ({
  claimPendingForAgent: vi.fn().mockResolvedValue([]),
  markMessageFailed: vi.fn(),
  getDb: vi.fn(),
  // agent_settings tenant check (#985 group 3) -- default to "caller belongs"
  // so the existing (pre-group-3) route tests keep exercising the routes
  // past the new cross-tenant gate unchanged.
  agentBelongsToTenant: vi.fn().mockResolvedValue(true),
  resolveAgentOwningTenantId: vi.fn().mockResolvedValue('default'),
}))
vi.mock('../web/routes/agents-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/routes/agents-helpers.js')>()
  return {
    ...actual,
    remoteRunStateCache: { getOrRefresh: vi.fn().mockReturnValue('stopped'), invalidate: vi.fn() },
    remotePaneCache: { getOrRefresh: vi.fn().mockReturnValue(null), invalidate: vi.fn() },
    agentRunStateCached: vi.fn().mockReturnValue('stopped'),
  }
})
vi.mock('../web/agent-message-wrap.js', () => ({
  classifyAgentMessage: vi.fn().mockReturnValue({ category: 'peer', safeFrom: 'agent-d' }),
  wrapAgentMessageForDelivery: vi.fn().mockReturnValue('[Wrapped message]'),
}))
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return {
    ...actual,
    agentDir: vi.fn().mockReturnValue('/tmp'),
    writeAgentRemoteConfig: vi.fn().mockReturnValue({ ok: true, remote: { host: 'myhost', workdir: '/work' } }),
  }
})

const gateMocks = vi.hoisted(() => ({ judge: vi.fn(), openDeliveryGate: vi.fn(), tenantPeer: (x: string, y: string) => x === 'tenant-main' && y === 'tenant-agent' }))
vi.mock('../web/sender-routing-wire.js', () => {
  gateMocks.judge.mockImplementation((batch: unknown[]) => Promise.resolve(batch))
  gateMocks.openDeliveryGate.mockImplementation(() => Promise.resolve({ open: true, judge: gateMocks.judge, tenantPeer: gateMocks.tenantPeer }))
  return { openDeliveryGate: gateMocks.openDeliveryGate }
})
import { tryHandleAgentsProcess } from '../web/routes/agents-process.js'
import { claimPendingForAgent } from '../db.js'
import { classifyAgentMessage, wrapAgentMessageForDelivery } from '../web/agent-message-wrap.js'
import { addDesiredAgent } from '../web/agent-desired-state.js'
import { startAgentProcess, stopAgentProcess, restartAgentProcess } from '../web/agent-process.js'
import { gateManualRestart } from '../web/manual-restart-gate.js'
import { hardRestartMainAgentChannels } from '../web/channel-monitor.js'
import { logger } from '../logger.js'
import { MAIN_AGENT_ID } from '../config.js'

function makeCtx(opts: { method: string; path: string; body?: string; headers?: Record<string, string> }): {
  ctx: RouteContext; statusCode: () => number; responseBody: () => unknown
} {
  const { method, path, body = '', headers = {} } = opts
  const em = new EventEmitter()
  Object.assign(em, { headers: { ...headers }, method, url: path })
  setImmediate(() => {
    if (body) em.emit('data', Buffer.from(body))
    em.emit('end')
  })
  let code = 200
  let resBody = ''
  const res = {
    writeHead: (c: number) => { code = c },
    end: (d?: string) => { resBody = d ?? '' },
  }
  const ctx: RouteContext = {
    req: em as unknown as http.IncomingMessage,
    res: res as unknown as http.ServerResponse,
    path,
    method,
    url: new URL(`http://localhost${path}`),
    auth: { kind: 'token' },
  }
  return { ctx, statusCode: () => code, responseBody: () => { try { return JSON.parse(resBody) } catch { return resBody } } }
}

describe('agents-process routes -- extended coverage', () => {
  describe('PUT /api/agents/:name/auto-restart', () => {
    it('returns 200 for main agent with valid body', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'PUT',
        path: `/api/agents/${MAIN_AGENT_ID}/auto-restart`,
        body: JSON.stringify({ enabled: true, mode: 'continue' }),
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).ok).toBe(true)
    })

    it('returns 200 for sub-agent with valid body', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'PUT',
        path: '/api/agents/agent-d/auto-restart',
        body: JSON.stringify({ enabled: true }),
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).ok).toBe(true)
    })

    it('returns 400 for invalid JSON body', async () => {
      const { ctx, statusCode } = makeCtx({
        method: 'PUT',
        path: `/api/agents/${MAIN_AGENT_ID}/auto-restart`,
        body: 'not-json',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(400)
    })
  })

  describe('GET/PUT /api/agents/:name/context-guard', () => {
    it('GET returns 200 for sub-agent', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'GET',
        path: '/api/agents/agent-d/context-guard',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).ok).toBe(true)
    })

    it('PUT returns 200 for main agent with valid body', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'PUT',
        path: `/api/agents/${MAIN_AGENT_ID}/context-guard`,
        body: JSON.stringify({ enabled: true, actPct: 0.85 }),
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).ok).toBe(true)
    })

    it('PUT returns 200 for sub-agent with valid body', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'PUT',
        path: '/api/agents/agent-d/context-guard',
        body: JSON.stringify({ enabled: false }),
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
    })

    it('PUT returns 400 for invalid JSON', async () => {
      const { ctx, statusCode } = makeCtx({
        method: 'PUT',
        path: `/api/agents/${MAIN_AGENT_ID}/context-guard`,
        body: '{bad',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(400)
    })
  })

  describe('GET /api/context-guard', () => {
    it('returns 200 with agents array', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'GET',
        path: '/api/context-guard',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).ok).toBe(true)
      expect(Array.isArray((responseBody() as any).agents)).toBe(true)
    })
  })

  describe('PUT /api/agents/:name/remote', () => {
    it('returns 400 when setting remote on main agent', async () => {
      const { ctx, statusCode } = makeCtx({
        method: 'PUT',
        path: `/api/agents/${MAIN_AGENT_ID}/remote`,
        body: JSON.stringify({ host: 'remote.host', workdir: '/work' }),
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(400)
    })

    it('returns 200 for sub-agent with host and workdir', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'PUT',
        path: '/api/agents/agent-d/remote',
        body: JSON.stringify({ host: 'myhost', workdir: '/work' }),
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).ok).toBe(true)
      expect((responseBody() as any).remoteHost).toBe('myhost')
    })

    it('returns 400 for invalid JSON', async () => {
      const { ctx, statusCode } = makeCtx({
        method: 'PUT',
        path: '/api/agents/agent-d/remote',
        body: 'not-json',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(400)
    })
  })

  describe('POST /api/agents/:name/start', () => {
    it('returns 200 for sub-agent (happy path)', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'POST',
        path: '/api/agents/agent-d/start',
        body: '{}',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).ok).toBe(true)
    })

    it('returns 200 for sub-agent with fresh:true flag', async () => {
      const { ctx, statusCode } = makeCtx({
        method: 'POST',
        path: '/api/agents/agent-d/start',
        body: JSON.stringify({ fresh: true }),
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
    })

    it('returns 409 when startAgentProcess returns conflict (already running)', async () => {
      vi.mocked(startAgentProcess).mockResolvedValueOnce({ ok: false, error: 'conflict', hint: 'Agent is already running' })
      const { ctx, statusCode, responseBody } = makeCtx({ method: 'POST', path: '/api/agents/agent-a/start', body: '{}' })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(409)
      expect((responseBody() as any).error).toBe('conflict')
    })
  })

  describe('POST /api/agents/:name/stop', () => {
    it('returns 200 for sub-agent', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'POST',
        path: '/api/agents/agent-d/stop',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).ok).toBe(true)
    })

    it('returns 409 when stopAgentProcess returns conflict (agent not running)', async () => {
      vi.mocked(stopAgentProcess).mockResolvedValueOnce({ ok: false, error: 'conflict', hint: 'agent is not running, nothing to stop' })
      const { ctx, statusCode, responseBody } = makeCtx({ method: 'POST', path: '/api/agents/agent-a/stop' })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(409)
      expect((responseBody() as any).error).toBe('conflict')
    })
  })

  describe('POST /api/agents/:name/drain-inbox', () => {
    it('returns 400 for non-main agent', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'POST',
        path: '/api/agents/agent-d/drain-inbox',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(400)
      expect((responseBody() as any).error).toBe('not_supported')
      expect((responseBody() as any).hint).toContain('main-agent only')
    })

    it('the claimed messages go through the sender routing gate, and a message the gate drops is not shown', async () => {
      const kept = { id: 1, from_agent: 'agent-d', to_agent: MAIN_AGENT_ID, content: 'keep', origin_note: null }
      const dropped = { id: 2, from_agent: 'agent-d', to_agent: MAIN_AGENT_ID, content: 'drop', origin_note: null }
      vi.mocked(claimPendingForAgent).mockResolvedValueOnce([kept, dropped] as never)
      gateMocks.judge.mockImplementationOnce((batch: typeof kept[]) => Promise.resolve(batch.filter((m) => m.id === 1)))
      vi.mocked(wrapAgentMessageForDelivery).mockClear()
      vi.mocked(wrapAgentMessageForDelivery).mockReturnValue({ prefix: 'P:', wrapped: 'W' })
      const { ctx, statusCode, responseBody } = makeCtx({ method: 'POST', path: `/api/agents/${MAIN_AGENT_ID}/drain-inbox` })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect(gateMocks.judge).toHaveBeenCalledWith([kept, dropped])
      expect((responseBody() as any).count).toBe(1)
      expect(vi.mocked(wrapAgentMessageForDelivery)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(wrapAgentMessageForDelivery).mock.calls[0][3]).toBe('keep')
    })

    it('the framing gets the tenant predicate of the gate that judged the claimed rows', async () => {
      const row = { id: 7, from_agent: 'agent-d', to_agent: MAIN_AGENT_ID, content: 'hi', origin_note: null }
      vi.mocked(claimPendingForAgent).mockResolvedValueOnce([row] as never)
      vi.mocked(classifyAgentMessage).mockClear()
      const { ctx } = makeCtx({ method: 'POST', path: `/api/agents/${MAIN_AGENT_ID}/drain-inbox` })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(vi.mocked(classifyAgentMessage)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(classifyAgentMessage).mock.calls[0][2]).toBe(gateMocks.tenantPeer)
    })

    it('a gate that cannot be opened claims nothing: the rows stay pending, the answer is an empty drain', async () => {
      vi.mocked(claimPendingForAgent).mockClear()
      gateMocks.openDeliveryGate.mockImplementationOnce(() => Promise.resolve({ open: false }))
      const { ctx, statusCode, responseBody } = makeCtx({ method: 'POST', path: `/api/agents/${MAIN_AGENT_ID}/drain-inbox` })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect(responseBody()).toEqual({ count: 0, text: '' })
      expect(vi.mocked(claimPendingForAgent)).not.toHaveBeenCalled()
    })

    it('returns 200 for main agent with empty inbox', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'POST',
        path: `/api/agents/${MAIN_AGENT_ID}/drain-inbox`,
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).count).toBe(0)
    })
  })

  describe('POST /api/agents/:name/restart', () => {
    it('restarts main channels agent via hardRestart', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'POST',
        path: `/api/agents/${MAIN_AGENT_ID}/restart`,
        body: '{}',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).ok).toBe(true)
    })

    it('restarts sub-agent (happy path)', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'POST',
        path: '/api/agents/agent-d/restart',
        body: '{}',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect((responseBody() as any).ok).toBe(true)
    })

    it('restarts sub-agent with fresh:true flag', async () => {
      const { ctx, statusCode } = makeCtx({
        method: 'POST',
        path: '/api/agents/agent-d/restart',
        body: JSON.stringify({ fresh: true }),
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
    })
  })

  describe('POST /api/agents/:name/restart busy gate', () => {
    beforeEach(() => {
      vi.mocked(gateManualRestart).mockClear()
      vi.mocked(restartAgentProcess).mockClear()
      vi.mocked(hardRestartMainAgentChannels).mockClear()
    })

    it('main agent: a busy pane answers 409 conflict/busy, nothing restarted', async () => {
      vi.mocked(gateManualRestart).mockResolvedValueOnce({ allow: false, reason: 'busy' })
      const { ctx, statusCode, responseBody } = makeCtx({ method: 'POST', path: `/api/agents/${MAIN_AGENT_ID}/restart` })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(409)
      expect(responseBody()).toMatchObject({ error: 'conflict', reason: 'busy' })
      expect((responseBody() as any).hint).toContain(`POST /api/agents/${MAIN_AGENT_ID}/restart`)
      expect(hardRestartMainAgentChannels).not.toHaveBeenCalled()
    })

    it('main agent: {"force": true} skips the gate and is logged', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const { ctx, statusCode } = makeCtx({ method: 'POST', path: `/api/agents/${MAIN_AGENT_ID}/restart`, body: '{"force":true}' })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect(gateManualRestart).not.toHaveBeenCalled()
      expect(hardRestartMainAgentChannels).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ agent: MAIN_AGENT_ID }), expect.stringContaining('forced'))
      warn.mockRestore()
    })

    it('sub-agent: a busy pane answers 409 conflict/busy on ITS session, nothing restarted', async () => {
      vi.mocked(gateManualRestart).mockResolvedValueOnce({ allow: false, reason: 'busy' })
      const { ctx, statusCode, responseBody } = makeCtx({ method: 'POST', path: '/api/agents/agent-d/restart', body: '{}' })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(409)
      expect(responseBody()).toMatchObject({ error: 'conflict', reason: 'busy' })
      expect(gateManualRestart).toHaveBeenCalledWith('agent-agent-d')
      expect(restartAgentProcess).not.toHaveBeenCalled()
    })

    it('sub-agent: an unreadable pane answers 409 conflict/no_pane', async () => {
      vi.mocked(gateManualRestart).mockResolvedValueOnce({ allow: false, reason: 'no_pane' })
      const { ctx, statusCode, responseBody } = makeCtx({ method: 'POST', path: '/api/agents/agent-d/restart' })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(409)
      expect(responseBody()).toMatchObject({ error: 'conflict', reason: 'no_pane' })
      expect(restartAgentProcess).not.toHaveBeenCalled()
    })

    it('sub-agent: force skips the gate, keeps the fresh flag from the same body, and is logged', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const { ctx, statusCode } = makeCtx({ method: 'POST', path: '/api/agents/agent-d/restart', body: '{"force":true,"fresh":true}' })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect(gateManualRestart).not.toHaveBeenCalled()
      expect(restartAgentProcess).toHaveBeenCalledWith('agent-d', { fresh: true })
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ agent: 'agent-d' }), expect.stringContaining('forced'))
      warn.mockRestore()
    })

    it('sub-agent: fresh without force is still gated, and an allowed gate restarts with fresh', async () => {
      const { ctx, statusCode } = makeCtx({ method: 'POST', path: '/api/agents/agent-d/restart', body: '{"fresh":true}' })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
      expect(gateManualRestart).toHaveBeenCalledTimes(1)
      expect(restartAgentProcess).toHaveBeenCalledWith('agent-d', { fresh: true })
    })
  })

  describe('GET /api/agents/:name/status', () => {
    it('returns 200 for sub-agent with process info', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'GET',
        path: '/api/agents/agent-d/status',
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(200)
    })
  })

  describe('unrelated paths', () => {
    it('returns false for unknown route', async () => {
      const { ctx } = makeCtx({ method: 'GET', path: '/api/totally/unknown' })
      expect(await tryHandleAgentsProcess(ctx)).toBe(false)
    })
  })

  // Guard: the start handler must call addDesiredAgent on the conflict path so the
  // monitor resurrects the agent on reboot/tmux-restart even when it was already
  // running at request time. Without this the operator's intent is silently lost.
  describe('POST /api/agents/:name/start -- addDesiredAgent desired-state guard', () => {
    beforeEach(() => {
      vi.mocked(addDesiredAgent).mockClear()
      // Reset to the happy-path default between tests in this block.
      vi.mocked(startAgentProcess).mockResolvedValue({ ok: true })
    })

    it('calls addDesiredAgent when startAgentProcess returns conflict', async () => {
      vi.mocked(startAgentProcess).mockResolvedValueOnce({
        ok: false,
        error: 'conflict',
        hint: 'Agent is already running',
      })
      const { ctx } = makeCtx({ method: 'POST', path: '/api/agents/agent-b/start', body: '{}' })
      await tryHandleAgentsProcess(ctx)
      expect(vi.mocked(addDesiredAgent)).toHaveBeenCalledWith('agent-b')
    })

    it('does NOT call addDesiredAgent when startAgentProcess returns a non-conflict error', async () => {
      vi.mocked(startAgentProcess).mockResolvedValueOnce({ ok: false, error: 'not_found' })
      const { ctx } = makeCtx({ method: 'POST', path: '/api/agents/agent-b/start', body: '{}' })
      await tryHandleAgentsProcess(ctx)
      expect(vi.mocked(addDesiredAgent)).not.toHaveBeenCalled()
    })
  })

  // The restart route records the same operator intent as /start. A stopped agent's restart starts it, so without this
  // the monitor would not bring it back after a shared tmux-server restart or a reboot.
  describe('POST /api/agents/:name/restart -- addDesiredAgent desired-state guard', () => {
    beforeEach(() => {
      vi.mocked(addDesiredAgent).mockClear()
      vi.mocked(gateManualRestart).mockResolvedValue({ allow: true, reason: 'no-session' })
      vi.mocked(restartAgentProcess).mockResolvedValue({ ok: true })
    })

    it('records the desired state when a stopped agent is restarted (restart starts it)', async () => {
      const { ctx, statusCode } = makeCtx({ method: 'POST', path: '/api/agents/agent-d/restart' })
      await tryHandleAgentsProcess(ctx)
      expect(statusCode()).toBe(200)
      expect(vi.mocked(addDesiredAgent)).toHaveBeenCalledWith('agent-d')
    })

    it('records the desired state on a running agent restart (forced too)', async () => {
      const { ctx, statusCode } = makeCtx({ method: 'POST', path: '/api/agents/agent-d/restart', body: '{"force":true}' })
      await tryHandleAgentsProcess(ctx)
      expect(statusCode()).toBe(200)
      expect(vi.mocked(addDesiredAgent)).toHaveBeenCalledWith('agent-d')
    })

    it('records it on the conflict path too, the same as /start', async () => {
      vi.mocked(restartAgentProcess).mockResolvedValueOnce({ ok: false, error: 'conflict', hint: 'Agent is already running' })
      const { ctx, statusCode } = makeCtx({ method: 'POST', path: '/api/agents/agent-d/restart' })
      await tryHandleAgentsProcess(ctx)
      expect(statusCode()).toBe(409)
      expect(vi.mocked(addDesiredAgent)).toHaveBeenCalledWith('agent-d')
    })

    it('does NOT record anything when the restart fails with not_found or internal_error', async () => {
      vi.mocked(restartAgentProcess).mockResolvedValueOnce({ ok: false, error: 'internal_error', hint: 'boom' })
      const first = makeCtx({ method: 'POST', path: '/api/agents/agent-d/restart' })
      await tryHandleAgentsProcess(first.ctx)
      expect(first.statusCode()).toBe(500)
      vi.mocked(restartAgentProcess).mockResolvedValueOnce({ ok: false, error: 'not_found' })
      const second = makeCtx({ method: 'POST', path: '/api/agents/agent-d/restart' })
      await tryHandleAgentsProcess(second.ctx)
      expect(second.statusCode()).toBe(404)
      expect(vi.mocked(addDesiredAgent)).not.toHaveBeenCalled()
    })

    it('does NOT record anything when the busy gate refuses the restart', async () => {
      vi.mocked(gateManualRestart).mockResolvedValueOnce({ allow: false, reason: 'busy' })
      const { ctx, statusCode } = makeCtx({ method: 'POST', path: '/api/agents/agent-d/restart' })
      await tryHandleAgentsProcess(ctx)
      expect(statusCode()).toBe(409)
      expect(restartAgentProcess).not.toHaveBeenCalled()
      expect(vi.mocked(addDesiredAgent)).not.toHaveBeenCalled()
    })
  })

  // Regression guard: PUT auto-restart and context-guard error codes must be
  // stable machine tokens. Before this fix the routes passed cgFields.message /
  // arFields.message (prose) as `error`, plus bespoke `rejected`+`known` arrays.
  // Strict equality so reverting the fix fails immediately.
  describe('error codes are snake_case machine tokens', () => {
    it('auto-restart unknown field → invalid_value (not a prose sentence)', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'PUT',
        path: '/api/agents/agent-d/auto-restart',
        body: JSON.stringify({ enabled: true, noSuchField: 42 }),
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(400)
      const body = responseBody() as any
      expect(body.error).toBe('invalid_value')
      expect(body.field).toBe('noSuchField')
      expect(typeof body.hint).toBe('string')
      // Old-shape fields must not appear.
      expect(body.rejected).toBeUndefined()
      expect(body.known).toBeUndefined()
    })

    it('context-guard unknown field → invalid_value (not a prose sentence)', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'PUT',
        path: '/api/agents/agent-d/context-guard',
        body: JSON.stringify({ enabled: true, actPct: 0.8, noSuchField: 99 }),
      })
      expect(await tryHandleAgentsProcess(ctx)).toBe(true)
      expect(statusCode()).toBe(400)
      const body = responseBody() as any
      expect(body.error).toBe('invalid_value')
      expect(body.field).toBe('noSuchField')
      expect(typeof body.hint).toBe('string')
      expect(body.rejected).toBeUndefined()
      expect(body.known).toBeUndefined()
    })
  })
})
