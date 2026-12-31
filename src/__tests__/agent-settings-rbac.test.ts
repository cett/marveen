// Proof tests for the context-guard/auto-restart tenant-scoped RBAC
// (agent_settings, migration 0058, #985 group 3/8 -- three required
// assertions, not just a row count):
//   (a) non-admin, own-tenant write  -> allowed
//   (b) non-admin, cross-tenant write -> 403
//   (c) admin, cross-tenant write     -> allowed
// Real in-memory DB (tenants/tenant_agent_availability/agent_settings), real
// route handler -- only filesystem-touching collaborators outside the RBAC
// path under test are mocked, mirroring agents-process-routes-extended.test.ts.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import type http from 'node:http'
import type { RouteContext } from '../web/routes/types.js'

vi.mock('../web/channel-monitor.js', () => ({
  hardRestartMainAgentChannels: vi.fn().mockReturnValue({ ok: true }),
}))
vi.mock('../web/agent-process.js', () => ({
  startAgentProcess: vi.fn(),
  stopAgentProcess: vi.fn(),
  restartAgentProcess: vi.fn(),
  getAgentProcessInfo: vi.fn(),
}))
vi.mock('../web/agent-desired-state.js', () => ({
  addDesiredAgent: vi.fn(),
  removeDesiredAgent: vi.fn(),
  getDesiredAgents: vi.fn().mockReturnValue(new Set()),
}))
vi.mock('../web/agent-message-wrap.js', () => ({
  classifyAgentMessage: vi.fn(),
  wrapAgentMessageForDelivery: vi.fn().mockReturnValue(''),
}))
vi.mock('../store-watcher.js', () => ({
  startStoreWatcher: vi.fn(),
  stopStoreWatcher: vi.fn(),
}))
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return {
    ...actual,
    // Every test agent "exists" on disk -- the RBAC check under test runs
    // after this existence check, not instead of it.
    agentDir: vi.fn().mockReturnValue('/tmp'),
  }
})

import { createTenant, setTenantAgentAvailability, dbx } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { tryHandleAgentsProcess } from '../web/routes/agents-process.js'

useTestDb()

// A fresh database per test (useTestDb): the tenants are seeded for each test, so no row survives into the next one.
beforeEach(async () => {
  await createTenant('rbac-tenant-owner', 'Owner Tenant')
  await createTenant('rbac-tenant-other', 'Other Tenant')
  await setTenantAgentAvailability('rbac-tenant-owner', 'rbac-agent', true)
})

function makeCtx(opts: {
  method: string
  path: string
  body?: string
  role?: RouteContext['role']
  tenantId?: RouteContext['tenantId']
}): { ctx: RouteContext; statusCode: () => number; responseBody: () => unknown } {
  const { method, path, body = '', role, tenantId } = opts
  // A readable stream, not a bare EventEmitter fired on a timer: the handler awaits the tenant lookup (PostgreSQL: a real
  // round trip) before it reads the body, and a body emitted before that read is gone, so the read would wait forever.
  const em = Readable.from(body ? [Buffer.from(body)] : [])
  Object.assign(em, { headers: {}, method, url: path })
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
    role,
    tenantId,
  }
  return { ctx, statusCode: () => code, responseBody: () => { try { return JSON.parse(resBody) } catch { return resBody } } }
}

describe('PUT /api/agents/:name/auto-restart -- tenant RBAC', () => {
  it('(a) non-admin, own-tenant write is allowed', async () => {
    const { ctx, statusCode } = makeCtx({
      method: 'PUT',
      path: '/api/agents/rbac-agent/auto-restart',
      body: JSON.stringify({ enabled: true }),
      role: 'agent',
      tenantId: 'rbac-tenant-owner',
    })
    expect(await tryHandleAgentsProcess(ctx)).toBe(true)
    expect(statusCode()).toBe(200)
  })

  it('(b) non-admin, cross-tenant write is blocked with 403', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({
      method: 'PUT',
      path: '/api/agents/rbac-agent/auto-restart',
      body: JSON.stringify({ enabled: true }),
      role: 'agent',
      tenantId: 'rbac-tenant-other',
    })
    expect(await tryHandleAgentsProcess(ctx)).toBe(true)
    expect(statusCode()).toBe(403)
    expect((responseBody() as any).error).toBe('forbidden')
  })

  it('(c) admin, cross-tenant write is allowed', async () => {
    const { ctx, statusCode } = makeCtx({
      method: 'PUT',
      path: '/api/agents/rbac-agent/auto-restart',
      body: JSON.stringify({ enabled: true }),
      role: 'admin',
      tenantId: 'rbac-tenant-other',
    })
    expect(await tryHandleAgentsProcess(ctx)).toBe(true)
    expect(statusCode()).toBe(200)
  })
})

describe('the config a PUT stores is filed under the owning tenant', () => {
  it.each(['auto-restart', 'context-guard'])('%s files the stored setting under the agent\'s tenant, not the caller\'s', async (route) => {
    const { ctx, statusCode } = makeCtx({
      method: 'PUT',
      path: `/api/agents/rbac-agent/${route}`,
      body: JSON.stringify({ enabled: true }),
      role: 'admin',
      tenantId: 'rbac-tenant-other',
    })
    expect(await tryHandleAgentsProcess(ctx)).toBe(true)
    expect(statusCode()).toBe(200)
    const rows = await dbx.all<{ tenant_id: string }>("SELECT tenant_id FROM agent_settings WHERE agent_id = 'rbac-agent'")
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every(r => r.tenant_id === 'rbac-tenant-owner')).toBe(true)
  })
})

describe('GET/PUT /api/agents/:name/context-guard -- tenant RBAC', () => {
  it('(a) non-admin, own-tenant read and write are allowed', async () => {
    const put = makeCtx({
      method: 'PUT',
      path: '/api/agents/rbac-agent/context-guard',
      body: JSON.stringify({ enabled: true }),
      role: 'agent',
      tenantId: 'rbac-tenant-owner',
    })
    expect(await tryHandleAgentsProcess(put.ctx)).toBe(true)
    expect(put.statusCode()).toBe(200)

    const get = makeCtx({
      method: 'GET',
      path: '/api/agents/rbac-agent/context-guard',
      role: 'agent',
      tenantId: 'rbac-tenant-owner',
    })
    expect(await tryHandleAgentsProcess(get.ctx)).toBe(true)
    expect(get.statusCode()).toBe(200)
  })

  it('(b) non-admin, cross-tenant read is blocked with 403', async () => {
    const { ctx, statusCode } = makeCtx({
      method: 'GET',
      path: '/api/agents/rbac-agent/context-guard',
      role: 'agent',
      tenantId: 'rbac-tenant-other',
    })
    expect(await tryHandleAgentsProcess(ctx)).toBe(true)
    expect(statusCode()).toBe(403)
  })

  it('(b) non-admin, cross-tenant write is blocked with 403', async () => {
    const { ctx, statusCode } = makeCtx({
      method: 'PUT',
      path: '/api/agents/rbac-agent/context-guard',
      body: JSON.stringify({ enabled: true }),
      role: 'agent',
      tenantId: 'rbac-tenant-other',
    })
    expect(await tryHandleAgentsProcess(ctx)).toBe(true)
    expect(statusCode()).toBe(403)
  })

  it('(c) admin, cross-tenant read and write are allowed', async () => {
    const put = makeCtx({
      method: 'PUT',
      path: '/api/agents/rbac-agent/context-guard',
      body: JSON.stringify({ enabled: true }),
      role: 'admin',
      tenantId: 'rbac-tenant-other',
    })
    expect(await tryHandleAgentsProcess(put.ctx)).toBe(true)
    expect(put.statusCode()).toBe(200)

    const get = makeCtx({
      method: 'GET',
      path: '/api/agents/rbac-agent/context-guard',
      role: 'admin',
      tenantId: 'rbac-tenant-other',
    })
    expect(await tryHandleAgentsProcess(get.ctx)).toBe(true)
    expect(get.statusCode()).toBe(200)
  })
})

describe('write tenant stamping', () => {
  it('a write always stamps the agent\'s own resolved owning tenant, not the caller\'s', async () => {
    const { ctx } = makeCtx({
      method: 'PUT',
      path: '/api/agents/rbac-agent/auto-restart',
      body: JSON.stringify({ enabled: true }),
      role: 'admin',
      tenantId: 'rbac-tenant-other',
    })
    await tryHandleAgentsProcess(ctx)
    const row = await dbx.get<{ tenant_id: string }>(
      `SELECT tenant_id FROM agent_settings WHERE agent_id = 'rbac-agent' AND setting_key = 'auto_restart'`,
    )
    expect(row?.tenant_id).toBe('rbac-tenant-owner')
  })
})
