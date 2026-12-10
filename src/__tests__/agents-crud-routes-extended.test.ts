// Extended agents-crud route tests: cover the 404 paths for routes that check
// agent existence, plus routes that don't require a real agent dir (activity,
// model-suggest, team/graph). The base agents-crud-routes.test.ts already covers
// GET /api/agents, POST /api/agents 400, DELETE 404, and unmatched route.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import type { RouteContext } from '../web/routes/types.js'

const { TEST_AGENT_DIR, DEL_AGENT_DIR } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync, mkdirSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  const root = mkdtempSync(join(tmpdir(), 'agents-crud-ext-'))
  const dir = join(root, 'test-agent')
  mkdirSync(dir, { recursive: true })
  const delDir = join(root, 'del-agent')
  mkdirSync(delDir, { recursive: true })
  return { TEST_AGENT_DIR: dir, DEL_AGENT_DIR: delDir }
})

vi.mock('../web/routes/agents-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/routes/agents-helpers.js')>()
  return {
    ...actual,
    listAgentSummaries: vi.fn().mockReturnValue([]),
    remotePaneCache: { getOrRefresh: vi.fn().mockReturnValue(null) },
    agentRunStateCached: vi.fn().mockReturnValue('stopped'),
    getAgentDetail: vi.fn().mockReturnValue({ name: 'test-agent', model: 'claude-haiku-4-5' }),
    remoteRunStateCache: { getOrRefresh: vi.fn().mockReturnValue('stopped') },
    VALID_PROVIDERS: new Set(['telegram', 'slack', 'discord']),
    parseChannelProvider: vi.fn().mockReturnValue(null),
    validateDiscordChannelId: vi.fn().mockReturnValue({ ok: true }),
    tenantSummaryFields: vi.fn().mockReturnValue({
      primaryTenantId: 'eszter',
      tenantIds: ['default', 'eszter'],
      tenantNames: { default: 'Fleet (default)', eszter: 'Eszter tenant' },
    }),
  }
})
vi.mock('../agent-tokens.js', () => ({ issueAgentToken: vi.fn() }))
vi.mock('../db.js', () => ({
  createAgentMessage: vi.fn(),
  revokeApiTokensForAgent: vi.fn(),
  getOpenKanbanCountsByAssignee: vi.fn().mockReturnValue([]),
  getEnabledAgentsForTenant: vi.fn().mockResolvedValue([]),
  isTenantAgentEnabled: vi.fn().mockResolvedValue(true),
}))
vi.mock('../web/telegram.js', () => ({
  sendAvatarChangeMessage: vi.fn().mockResolvedValue(undefined),
  readAgentTelegramConfig: vi.fn().mockReturnValue(null),
  readAgentDiscordConfig: vi.fn().mockReturnValue(null),
  readAgentGooglechatConfig: vi.fn().mockReturnValue(null),
  readAgentTeamsConfig: vi.fn().mockReturnValue(null),
}))
vi.mock('../web/agent-scaffold.js', () => ({
  scaffoldAgentDir: vi.fn(),
  scaffoldAgentMemoriaHeartbeat: vi.fn(),
  generateClaudeMd: vi.fn().mockResolvedValue('# Agent'),
  generateSoulMd: vi.fn().mockResolvedValue('# Soul'),
  writeAgentSettingsFromProfile: vi.fn(),
}))
vi.mock('../web/agent-bundle.js', () => ({
  exportAgentBundle: vi.fn().mockResolvedValue(undefined),
  importAgentBundle: vi.fn(),
  exportAllAgentsBundle: vi.fn().mockResolvedValue(undefined),
  importAllAgentsBundle: vi.fn(),
  peekBundleKind: vi.fn().mockReturnValue('single'),
  bundleFilename: vi.fn().mockReturnValue('bundle.tar.gz'),
  fleetBundleFilename: vi.fn().mockReturnValue('fleet.tar.gz'),
}))
vi.mock('../web/agent-process.js', () => ({
  isAgentRunning: vi.fn().mockReturnValue(false),
  agentSessionName: vi.fn().mockImplementation((n: string) => `agent-${n}`),
  capturePane: vi.fn().mockReturnValue(null),
  // The activity pass reads the shared snapshots (one list-sessions, one list-panes -a) instead of one call per agent.
  sessionsSnapshot: vi.fn().mockReturnValue({ out: '', status: undefined }),
  agentRunStateFrom: vi.fn().mockReturnValue('stopped'),
  paneCommandsSnapshot: vi.fn().mockReturnValue(new Map([['marveen-channels', 'claude.exe'], ['agent-test-agent', 'claude.exe']])),
}))
vi.mock('../web/model-suggest.js', () => ({
  suggestForAgent: vi.fn().mockReturnValue({ model: 'claude-haiku-4-5', reason: 'low-traffic' }),
}))
vi.mock('../web/token-usage.js', () => ({
  getTokenSummary: vi.fn().mockReturnValue([]),
}))
vi.mock('../web/scheduled-tasks-io.js', () => ({
  listScheduledTasks: vi.fn().mockResolvedValue([]),
}))
vi.mock('../web/federation/onboarding.js', () => ({
  ensureFederationClaudeMdSection: vi.fn(),
}))
vi.mock('../web/claude-plans.js', () => ({
  readClaudePlans: vi.fn().mockReturnValue([{ id: 'plan-a', name: 'Plan A' }]),
  resolveAgentConfigDir: vi.fn().mockReturnValue('/tmp/config'),
}))
vi.mock('../web/multipart.js', () => ({
  parseMultipart: vi.fn().mockReturnValue({ file: null }),
}))
vi.mock('../web/vault.js', () => ({
  setSecret: vi.fn(),
  deleteSecret: vi.fn(),
  getSecret: vi.fn().mockReturnValue(null),
}))
vi.mock('../web/active-model.js', () => ({
  readActiveModelFromProjectDir: vi.fn().mockReturnValue(null),
  readContextTokensFromProjectDir: vi.fn().mockReturnValue(null),
  projectsDirFor: vi.fn().mockReturnValue('/tmp/projects'),
}))
vi.mock('../pane-state.js', () => ({
  detectPaneState: vi.fn().mockReturnValue('idle'),
  detectPermissionMode: vi.fn().mockReturnValue(null),
}))
vi.mock('../web/profiles.js', () => ({
  loadProfileTemplate: vi.fn().mockReturnValue({ id: 'default', label: 'Default', description: '', permissionMode: 'default', filesystem: { allow: [], deny: [] } }),
  resolveProfilePlaceholders: vi.fn().mockImplementation((s: string) => s),
}))
vi.mock('../web/sanitize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/sanitize.js')>()
  return {
    ...actual,
    sanitizeAgentName: vi.fn().mockImplementation((s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '')),
  }
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return {
    ...actual,
    isKnownAgent: vi.fn().mockImplementation((name: string) => name === 'test-agent'),
    readAgentDisplayName: vi.fn().mockReturnValue('Test Agent'),
    readAgentSecurityProfile: vi.fn().mockReturnValue('default'),
    readAgentVoiceConfig: vi.fn().mockReturnValue({ mode: 'text', voiceModel: null, voiceId: null }),
    writeAgentVoiceConfig: vi.fn(),
    writeAgentModel: vi.fn(),
    writeAgentAuthMode: vi.fn(),
    writeAgentClaudePlan: vi.fn(),
    writeAgentMemoryIsolation: vi.fn(),
    writeAgentDisplayName: vi.fn(),
    writeAgentSecurityProfile: vi.fn(),
    readAgentModel: vi.fn().mockReturnValue('claude-haiku-4-5'),
    readAgentModelConfigured: vi.fn().mockReturnValue('claude-haiku-4-5'),
    listAgentNames: vi.fn().mockReturnValue([]),
    agentDir: vi.fn().mockImplementation((name: string) => {
      if (name === 'test-agent') return TEST_AGENT_DIR
      if (name === 'del-agent') return DEL_AGENT_DIR
      return `/tmp/agents/${name}`
    }),
    agentConfigRoot: vi.fn().mockImplementation((name: string) => name === 'test-agent' ? TEST_AGENT_DIR : `/tmp/agents/${name}`),
    readFileOr: vi.fn().mockReturnValue(''),
    findAvatarForAgent: vi.fn().mockReturnValue(null),
    readAgentRemoteHost: vi.fn().mockReturnValue(null),
    resolveModelId: vi.fn().mockImplementation((s: string) => s),
    DEFAULT_MODEL: 'claude-opus-4-8[1m]',
    readAgentTeam: vi.fn().mockReturnValue({ role: 'member', reportsTo: null, delegatesTo: [], autoDelegation: false, trustFrom: [], trustSources: [] }),
  }
})
vi.mock('../web/model-fallback-state.js', () => ({
  clearFallbackOverride: vi.fn(),
}))
vi.mock('../web/routes/team-tenant-view-data.js', () => ({
  buildTenantViews: vi.fn().mockResolvedValue({ tenants: [{ id: 'view-marker', name: 'V', rootId: null, nodes: [], edges: [] }], mainAgentId: null }),
}))
// The tenant-role cell of the per-tenant view runs the REAL buildTenantViews; its three database readers are spies whose
// default is the real function, so every other cell of this file is unchanged.
vi.mock('../db/observability.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/observability.js')>()
  return { ...actual, getTenant: vi.fn(actual.getTenant), listTenants: vi.fn(actual.listTenants) }
})
vi.mock('../db/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/agents.js')>()
  return { ...actual, listEnabledAgentAvailability: vi.fn(actual.listEnabledAgentAvailability) }
})
vi.mock('../web/agent-team.js', async (importOriginal) => ({
  // the title validation is a pure helper of the real module: the route's 400 and the stored value depend on it
  normalizeTeamTitle: (await importOriginal<typeof import('../web/agent-team.js')>()).normalizeTeamTitle,
  TEAM_TITLE_MAX: (await importOriginal<typeof import('../web/agent-team.js')>()).TEAM_TITLE_MAX,
  readAgentTeam: vi.fn().mockReturnValue({ role: 'member', reportsTo: null, delegatesTo: [], autoDelegation: false, trustFrom: [], trustSources: [] }),
  writeAgentTeam: vi.fn(),
  sanitizeTeamConfig: vi.fn().mockImplementation((cfg: any) => cfg),
  cleanupTeamReferences: vi.fn(),
  reportsToCreatesCycle: vi.fn().mockReturnValue(false),
}))
vi.mock('../web/main-agent.js', () => ({
  isMainChannelsAgent: vi.fn().mockReturnValue(false),
  MAIN_CHANNELS_SESSION: 'marveen-channels',
}))
vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: vi.fn(),
}))

import { tryHandleAgentsCrud } from '../web/routes/agents-crud.js'
import { resetActivityCache } from '../web/routes/agents-activity.js'
import { getAgentDetail, listAgentSummaries } from '../web/routes/agents-helpers.js'

// The activity pass is shared for 2 s; every cell here sets up its own mocks, so none may inherit the previous pass.
beforeEach(() => resetActivityCache())
import { isTenantAgentEnabled, getEnabledAgentsForTenant } from '../db.js'

function makeCtx(opts: { method: string; path: string; body?: string; role?: RouteContext['role']; tenantId?: RouteContext['tenantId'] }): {
  ctx: RouteContext; statusCode: () => number; responseBody: () => unknown
} {
  const { method, path, body = '', role, tenantId } = opts
  const em = new EventEmitter()
  Object.assign(em, { headers: {}, method, url: path })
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
    role,
    tenantId,
  }
  return { ctx, statusCode: () => code, responseBody: () => { try { return JSON.parse(resBody) } catch { return resBody } } }
}

const WEB_DIR = '/tmp/web-test'

describe('agents-crud routes (extended)', () => {
  it('GET /api/agents/activity returns 200 with empty entries', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    expect(Array.isArray(body)).toBe(true)
  })

  it('POST /api/agents/model-suggest returns 200 with results', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'POST', path: '/api/agents/model-suggest', body: '{}' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    expect(Array.isArray(body.results)).toBe(true)
  })

  it('GET /api/team/graph returns 200 with nodes and edges', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/team/graph', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    expect(Array.isArray(body.nodes)).toBe(true)
    expect(Array.isArray(body.edges)).toBe(true)
  })

  it('GET /api/team/graph nodes carry tenantIds/tenantNames alongside primaryTenantId (#857)', async () => {
    const agentConfig = await import('../web/agent-config.js')
    vi.mocked(agentConfig.listAgentNames).mockReturnValueOnce(['test-agent'])
    const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/team/graph', role: 'admin' })
    await tryHandleAgentsCrud(ctx, WEB_DIR)
    const body = responseBody() as any
    const agentNode = body.nodes.find((n: any) => n.id !== body.mainAgentId)
    expect(agentNode).toBeDefined()
    expect(agentNode.tenantIds).toEqual(['default', 'eszter'])
    expect(agentNode.tenantNames).toEqual({ default: 'Fleet (default)', eszter: 'Eszter tenant' })
    expect(agentNode.primaryTenantId).toBe('eszter')
    expect(agentNode.primaryTenantName).toBe('Eszter tenant')
    // The main agent node is built separately and never carries these fields.
    const mainNode = body.nodes.find((n: any) => n.id === body.mainAgentId)
    expect(mainNode.tenantIds).toBeUndefined()
  })

  it('GET /api/agents/:name returns 404 for unknown agent', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'GET', path: '/api/agents/ghost-xyz' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(404)
  })

  it('GET /api/agents/:name returns 200 for known agent', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'GET', path: '/api/agents/test-agent' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
  })

  it('GET /api/agents/:name as non-admin 404s when agent not enabled for their tenant', async () => {
    vi.mocked(isTenantAgentEnabled).mockResolvedValueOnce(false)
    const { ctx, statusCode } = makeCtx({ method: 'GET', path: '/api/agents/test-agent', role: 'viewer', tenantId: 'acme' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(404)
    expect(isTenantAgentEnabled).toHaveBeenCalledWith('acme', 'test-agent')
  })

  it('GET /api/agents/:name as non-admin 200s + redacts mcpJson when enabled for their tenant', async () => {
    vi.mocked(isTenantAgentEnabled).mockResolvedValueOnce(true)
    vi.mocked(getAgentDetail).mockClear()
    const { ctx, statusCode } = makeCtx({ method: 'GET', path: '/api/agents/test-agent', role: 'viewer', tenantId: 'acme' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect(getAgentDetail).toHaveBeenCalledWith('test-agent', true)
  })

  it('GET /api/agents/:name as admin bypasses tenant scoping and gets unredacted mcpJson', async () => {
    vi.mocked(getAgentDetail).mockClear()
    const { ctx, statusCode } = makeCtx({ method: 'GET', path: '/api/agents/test-agent', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect(getAgentDetail).toHaveBeenCalledWith('test-agent', false)
  })

  it('GET /api/agents as non-admin returns only tenant-enabled agents', async () => {
    vi.mocked(listAgentSummaries).mockResolvedValueOnce([
      { name: 'peter' }, { name: 'zack' }, { name: 'zoe' },
    ] as Awaited<ReturnType<typeof listAgentSummaries>>)
    vi.mocked(getEnabledAgentsForTenant).mockResolvedValueOnce(['peter'])
    const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents', role: 'viewer', tenantId: 'acme' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(getEnabledAgentsForTenant).toHaveBeenCalledWith('acme')
    const body = responseBody() as { name: string }[]
    expect(body.map(a => a.name)).toEqual(['peter'])
  })

  it('GET /api/agents as admin bypasses tenant scoping and returns the full fleet', async () => {
    vi.mocked(listAgentSummaries).mockResolvedValueOnce([
      { name: 'peter' }, { name: 'zack' }, { name: 'zoe' },
    ] as Awaited<ReturnType<typeof listAgentSummaries>>)
    vi.mocked(getEnabledAgentsForTenant).mockClear()
    const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(getEnabledAgentsForTenant).not.toHaveBeenCalled()
    const body = responseBody() as { name: string }[]
    expect(body.map(a => a.name)).toEqual(['peter', 'zack', 'zoe'])
  })

  it('PUT /api/agents/:name returns 404 for unknown agent', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'PUT', path: '/api/agents/ghost-xyz', body: '{}' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(404)
  })

  it('PUT /api/agents/:name updates model and returns ok', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({
      method: 'PUT', path: '/api/agents/test-agent',
      body: JSON.stringify({ model: 'claude-sonnet-5' }),
    })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).ok).toBe(true)
  })

  // A model-fallback downgrade is an overlay above the operator's model. A real
  // model change through the dashboard supersedes it; a form that merely echoes
  // the model already configured must not cancel an active downgrade.
  describe('PUT /api/agents/:name and an active model-fallback downgrade', () => {
    async function put(body: object) {
      const agentConfig = await import('../web/agent-config.js')
      const fallbackState = await import('../web/model-fallback-state.js')
      vi.mocked(agentConfig.writeAgentModel).mockClear()
      vi.mocked(fallbackState.clearFallbackOverride).mockClear()
      const { ctx, statusCode } = makeCtx({ method: 'PUT', path: '/api/agents/test-agent', body: JSON.stringify(body) })
      expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
      expect(statusCode()).toBe(200)
      return { writeAgentModel: agentConfig.writeAgentModel, clearFallbackOverride: fallbackState.clearFallbackOverride }
    }

    it('a changed model is written and clears the downgrade overlay', async () => {
      const { writeAgentModel, clearFallbackOverride } = await put({ model: 'claude-sonnet-5' })
      expect(writeAgentModel).toHaveBeenCalledWith('test-agent', 'claude-sonnet-5')
      expect(clearFallbackOverride).toHaveBeenCalledTimes(1)
      expect(clearFallbackOverride).toHaveBeenCalledWith('test-agent')
    })

    it('an echoed, unchanged model keeps the downgrade overlay', async () => {
      const { writeAgentModel, clearFallbackOverride } = await put({ model: 'claude-haiku-4-5' })
      expect(writeAgentModel).toHaveBeenCalledWith('test-agent', 'claude-haiku-4-5')
      expect(clearFallbackOverride).not.toHaveBeenCalled()
    })

    it('a PUT that does not carry a model leaves the overlay alone', async () => {
      const { writeAgentModel, clearFallbackOverride } = await put({ memoryIsolation: false })
      expect(writeAgentModel).not.toHaveBeenCalled()
      expect(clearFallbackOverride).not.toHaveBeenCalled()
    })
  })

  it('PUT /api/agents/:name returns 400 for unknown claudePlan id', async () => {
    const { ctx, statusCode } = makeCtx({
      method: 'PUT', path: '/api/agents/test-agent',
      body: JSON.stringify({ claudePlan: 'nonexistent-plan' }),
    })
    await tryHandleAgentsCrud(ctx, WEB_DIR)
    expect(statusCode()).toBe(400)
  })

  it('GET /api/agents/:name/security returns 404 for unknown agent', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'GET', path: '/api/agents/ghost-xyz/security' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(404)
  })

  it('PUT /api/agents/:name/security returns 404 for unknown agent', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'PUT', path: '/api/agents/ghost-xyz/security', body: '{"profile":"default"}' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(404)
  })

  it('GET /api/agents/:name/team returns 404 for unknown agent', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'GET', path: '/api/agents/ghost-xyz/team' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(404)
  })

  it('PUT /api/agents/:name/team returns 404 for unknown agent', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'PUT', path: '/api/agents/ghost-xyz/team', body: '{}' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(404)
  })

  it('GET /api/agents/:name/export returns 404 for unknown agent dir', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'GET', path: '/api/agents/ghost-xyz/export', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(404)
  })

  it('GET /api/agents/:name/voice-config returns 404 for unknown agent', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'GET', path: '/api/agents/ghost-xyz/voice-config' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(404)
  })

  it('GET /api/agents/:name/voice-config returns config for known agent', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/test-agent/voice-config' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).mode).toBe('text')
  })

  it('PUT /api/agents/:name/voice-config returns 404 for unknown agent', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'PUT', path: '/api/agents/ghost-xyz/voice-config', body: '{"mode":"voice"}' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(404)
  })

  it('PUT /api/agents/:name/voice-config updates config for known agent', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'PUT', path: '/api/agents/test-agent/voice-config', body: '{"mode":"voice"}' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).ok).toBe(true)
  })

  it('GET /api/agents/export-all triggers export and returns archive', async () => {
    const bundle = await import('../web/agent-bundle.js')
    vi.mocked(bundle.exportAllAgentsBundle).mockImplementationOnce((outPath, _names) => {
      // Write a tiny file so the serveFile call works
      const { writeFileSync } = require('node:fs')
      writeFileSync(outPath, Buffer.from('PK'))
      return { schemaVersion: 1, kind: 'fleet', agents: [], includesSecrets: false }
    })
    const ctx = makeCtx({ method: 'GET', path: '/api/agents/export-all' })
    expect(await tryHandleAgentsCrud(ctx.ctx, WEB_DIR)).toBe(true)
  })

  it('POST /api/agents/import with no file returns 400', async () => {
    const { ctx, statusCode } = makeCtx({ method: 'POST', path: '/api/agents/import', body: '' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(400)
  })

  it('PUT /api/agents/:name/team updates team for known agent', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({
      method: 'PUT', path: '/api/agents/test-agent/team',
      body: JSON.stringify({ role: 'member', reportsTo: null, delegatesTo: [], autoDelegation: false }),
    })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).ok).toBe(true)
  })

  describe('the one-word title on PUT /api/agents/:name/team', () => {
    const put = async (body: unknown) => {
      const { ctx, statusCode, responseBody } = makeCtx({ method: 'PUT', path: '/api/agents/test-agent/team', body: JSON.stringify(body) })
      expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
      return { status: statusCode(), body: responseBody() as any }
    }
    const written = async () => {
      const agentTeam = await import('../web/agent-team.js')
      return vi.mocked(agentTeam.sanitizeTeamConfig).mock.calls.at(-1)?.[1] as { title?: string }
    }

    it('a one-word title is stored with the team', async () => {
      expect((await put({ title: 'fejlesztő' })).status).toBe(200)
      expect((await written()).title).toBe('fejlesztő')
    })

    it('a title that is not one word is refused with 400 and nothing is written', async () => {
      const agentTeam = await import('../web/agent-team.js')
      vi.mocked(agentTeam.writeAgentTeam).mockClear()
      for (const bad of ['two words', '<b>x</b>', 'x'.repeat(40), 5]) {
        const r = await put({ title: bad })
        expect(r.status).toBe(400)
        expect(r.body).toMatchObject({ error: 'invalid_value', field: 'title' })
      }
      expect(agentTeam.writeAgentTeam).not.toHaveBeenCalled()
    })

    it('null or an empty string clears it, and a PUT without the key leaves it as it is', async () => {
      const agentTeam = await import('../web/agent-team.js')
      vi.mocked(agentTeam.readAgentTeam).mockReturnValue({ role: 'member', reportsTo: null, delegatesTo: [], autoDelegation: false, trustFrom: [], title: 'dev' } as never)
      try {
        await put({ role: 'member' })
        expect((await written()).title).toBe('dev')
        await put({ title: null })
        expect('title' in (await written())).toBe(false)
        await put({ title: '' })
        expect('title' in (await written())).toBe(false)
      } finally {
        vi.mocked(agentTeam.readAgentTeam).mockReturnValue({ role: 'member', reportsTo: null, delegatesTo: [], autoDelegation: false, trustFrom: [], trustSources: [] } as never)
      }
    })
  })

  it('GET /api/team/graph?view=tenants answers with the derived per-tenant view, and the plain graph is untouched', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/team/graph?view=tenants', role: 'admin' })
    ctx.path = '/api/team/graph'
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).tenants[0].id).toBe('view-marker')
    const plain = makeCtx({ method: 'GET', path: '/api/team/graph', role: 'admin' })
    expect(await tryHandleAgentsCrud(plain.ctx, WEB_DIR)).toBe(true)
    const body = plain.responseBody() as any
    expect(Array.isArray(body.nodes)).toBe(true)
    expect(body.tenants).toBeUndefined()
  })

  it('POST /api/agents creates new agent successfully', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({
      method: 'POST', path: '/api/agents',
      body: JSON.stringify({ name: 'new-agent', description: 'A brand new agent' }),
    })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).ok).toBe(true)
    expect((responseBody() as any).name).toBeTruthy()
  })

  it('POST /api/agents returns 409 when agent already exists', async () => {
    const { ctx, statusCode } = makeCtx({
      method: 'POST', path: '/api/agents',
      body: JSON.stringify({ name: 'test-agent', description: 'Duplicate agent' }),
    })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(409)
  })

  it('DELETE /api/agents/del-agent removes existing agent', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'DELETE', path: '/api/agents/del-agent' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).ok).toBe(true)
    // the server-side channel record (vault token, adopted chats) goes with the agent
    const cc = await import('../web/channel-credentials.js')
    expect(cc.forgetChannel).toHaveBeenCalledWith('del-agent')
  })

  it('GET /api/agents/test-agent/security returns security profile', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/test-agent/security' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    expect(body.profile).toBe('default')
  })

  it('PUT /api/agents/test-agent/security updates profile successfully', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({
      method: 'PUT', path: '/api/agents/test-agent/security',
      body: JSON.stringify({ profile: 'default' }),
    })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).ok).toBe(true)
  })

  it('PUT /api/agents/test-agent/security returns 400 for missing profile', async () => {
    const { ctx, statusCode } = makeCtx({
      method: 'PUT', path: '/api/agents/test-agent/security',
      body: JSON.stringify({}),
    })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(400)
  })

  it('PUT /api/agents/test-agent updates authMode to api', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({
      method: 'PUT', path: '/api/agents/test-agent',
      body: JSON.stringify({ authMode: 'api', apiKey: 'sk-test-key' }),
    })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).ok).toBe(true)
  })

  it('PUT /api/agents/test-agent clears authMode from api', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({
      method: 'PUT', path: '/api/agents/test-agent',
      body: JSON.stringify({ authMode: 'claude-credentials' }),
    })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).ok).toBe(true)
  })

  it('PUT /api/agents/test-agent clears claudePlan with empty string', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({
      method: 'PUT', path: '/api/agents/test-agent',
      body: JSON.stringify({ claudePlan: '' }),
    })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).ok).toBe(true)
  })

  it('GET /api/agents/test-agent/team returns team config for known agent', async () => {
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/test-agent/team' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    expect(body.role).toBe('member')
  })

  it('GET /api/agents/activity returns running state for main agent', async () => {
    const { capturePane } = await import('../web/agent-process.js')
    vi.mocked(capturePane).mockReturnValueOnce('$ cmd\nsome output line')
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    expect(Array.isArray(body)).toBe(true)
    expect(body[0].running).toBe(true)
    expect(body[0].state).toBe('idle') // detectPaneState mock returns 'idle'
    expect(body[0].tail.length).toBeGreaterThan(0)
  })

  it('GET /api/agents/activity returns running state for sub-agent', async () => {
    const agentConfig = await import('../web/agent-config.js')
    const { capturePane, agentRunStateFrom } = await import('../web/agent-process.js')
    vi.mocked(agentConfig.listAgentNames).mockReturnValueOnce(['test-agent'])
    vi.mocked(agentRunStateFrom).mockReturnValueOnce('running') // a local agent decides from the shared sessions snapshot
    vi.mocked(capturePane)
      .mockReturnValueOnce(null)                    // main agent: not running
      .mockReturnValueOnce('$ task\nresult here')   // sub-agent pane
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    const subEntry = body.find((e: any) => e.name === 'test-agent')
    expect(subEntry).toBeDefined()
    expect(subEntry.running).toBe(true)
    expect(subEntry.tail.length).toBeGreaterThan(0)
  })

  it('POST /api/agents/:name/avatar uses gallery avatar from webDir', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join: pjoin } = require('node:path')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { tmpdir } = require('node:os')
    const testWd = mkdtempSync(pjoin(tmpdir(), 'web-avatar-'))
    mkdirSync(pjoin(testWd, 'avatars'), { recursive: true })
    writeFileSync(pjoin(testWd, 'avatars', 'gal.png'), Buffer.from('PNG'))
    const { ctx, statusCode, responseBody } = makeCtx({
      method: 'POST', path: '/api/agents/test-agent/avatar',
      body: JSON.stringify({ galleryAvatar: 'gal.png' }),
    })
    ;(ctx.req as any).headers['content-type'] = 'application/json'
    expect(await tryHandleAgentsCrud(ctx, testWd)).toBe(true)
    expect(statusCode()).toBe(200)
    expect((responseBody() as any).ok).toBe(true)
  })

  it('GET /api/agents/:name/avatar serves existing avatar file', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { writeFileSync } = require('node:fs')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join: pjoin } = require('node:path')
    const avatarPath = pjoin(TEST_AGENT_DIR, 'avatar-serve.png')
    writeFileSync(avatarPath, Buffer.from('\x89PNG'))
    const agentConfig = await import('../web/agent-config.js')
    vi.mocked(agentConfig.findAvatarForAgent).mockReturnValueOnce(avatarPath)
    const { ctx, statusCode } = makeCtx({ method: 'GET', path: '/api/agents/test-agent/avatar' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
  })

  it('GET /api/agents/activity shows unreachable state for sub-agent', async () => {
    const agentConfig = await import('../web/agent-config.js')
    const helpers = await import('../web/routes/agents-helpers.js')
    vi.mocked(agentConfig.listAgentNames).mockReturnValueOnce(['test-agent'])
    // 'unreachable' is a remote-only state (an ssh failure): a local agent has no such answer from the snapshot.
    vi.mocked(agentConfig.readAgentRemoteHost).mockReturnValueOnce('laptop.example.invalid')
    vi.mocked(helpers.agentRunStateCached).mockReturnValueOnce('unreachable')
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    const sub = body.find((e: any) => e.name === 'test-agent')
    expect(sub).toBeDefined()
    expect(sub.state).toBe('unreachable')
    expect(sub.running).toBe(false)
  })

  it('POST /api/agents/model-suggest with real kanban and token data', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { writeFileSync, mkdirSync } = require('node:fs')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join: pjoin } = require('node:path')
    // Write a fake .mcp.json so mcpServerCount returns > 0
    writeFileSync(pjoin(TEST_AGENT_DIR, '.mcp.json'), JSON.stringify({ mcpServers: { 'test-server': {} } }))

    const agentConfig = await import('../web/agent-config.js')
    const tokenUsage = await import('../web/token-usage.js')
    const schedIO = await import('../web/scheduled-tasks-io.js')
    const db = await import('../db.js')

    vi.mocked(agentConfig.listAgentNames).mockReturnValueOnce(['test-agent'])
    vi.mocked(tokenUsage.getTokenSummary).mockReturnValueOnce([
      { agent: 'test-agent', totalCalls: 10, totalInput: 50000, totalOutput: 5000, totalCacheRead: 0, totalCacheWrite: 0 },
    ] as any)
    vi.mocked(db.getOpenKanbanCountsByAssignee).mockResolvedValueOnce([
      { assignee: 'test-agent', priority: 'urgent', cnt: 2 },
      { assignee: 'test-agent', priority: 'low', cnt: 1 },
    ])
    vi.mocked(schedIO.listScheduledTasks).mockResolvedValueOnce([
      { name: 'task-a', schedule: '*/30 * * * *', agent: 'test-agent', enabled: true, description: '', prompt: '', createdAt: 0, type: 'task', skipIfBusy: false, forceSend: false },
      { name: 'task-b', schedule: '0 * * * *', agent: 'test-agent', enabled: true, description: '', prompt: '', createdAt: 0, type: 'heartbeat', skipIfBusy: false, forceSend: false },
      { name: 'task-c', schedule: '0 */6 * * *', agent: 'test-agent', enabled: true, description: '', prompt: '', createdAt: 0, type: 'task', skipIfBusy: false, forceSend: false },
      { name: 'task-d', schedule: 'short', agent: 'test-agent', enabled: false, description: '', prompt: '', createdAt: 0, type: 'task', skipIfBusy: false, forceSend: false },
    ] as any)

    const { ctx, statusCode, responseBody } = makeCtx({ method: 'POST', path: '/api/agents/model-suggest', body: '{}' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    expect(Array.isArray(body.results)).toBe(true)
  })

  it('GET /api/agents/activity shows unknown when sub-agent is running but pane is null', async () => {
    const agentConfig = await import('../web/agent-config.js')
    const { capturePane, agentRunStateFrom } = await import('../web/agent-process.js')
    vi.mocked(agentConfig.listAgentNames).mockReturnValueOnce(['test-agent'])
    vi.mocked(agentRunStateFrom).mockReturnValueOnce('running')
    vi.mocked(capturePane)
      .mockReturnValueOnce(null) // main agent not running
      .mockReturnValueOnce(null) // sub-agent running but pane null
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    const sub = body.find((e: any) => e.name === 'test-agent')
    expect(sub).toBeDefined()
    expect(sub.running).toBe(true)
    expect(sub.state).toBe('unknown')
  })

  it('GET /api/agents/activity shows working when detectPaneState returns busy', async () => {
    const { capturePane } = await import('../web/agent-process.js')
    const { detectPaneState } = await import('../pane-state.js')
    vi.mocked(capturePane).mockReturnValueOnce('$ long running task...')
    vi.mocked(detectPaneState).mockReturnValueOnce('busy')
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    expect(body[0].state).toBe('working')
  })

  it('GET /api/agents/activity returns raw state for non-standard pane state', async () => {
    const { capturePane } = await import('../web/agent-process.js')
    const { detectPaneState } = await import('../pane-state.js')
    vi.mocked(capturePane).mockReturnValueOnce('error output')
    vi.mocked(detectPaneState).mockReturnValueOnce('error')
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    const body = responseBody() as any
    expect(body[0].state).toBe('error')
  })

  // A session that exists is not an agent that answers: a pane that fell back to a shell prompt is 'dead', not 'idle'.
  describe('GET /api/agents/activity: a session whose CLI exited is dead', () => {
    it('the main agent with a shell in the pane and an idle pane is dead', async () => {
      const { capturePane, paneCommandsSnapshot } = await import('../web/agent-process.js')
      vi.mocked(capturePane).mockReturnValueOnce('user@host ~ %')
      vi.mocked(paneCommandsSnapshot).mockReturnValueOnce(new Map([['marveen-channels', 'zsh']]))
      const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
      expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
      expect((responseBody() as any)[0].state).toBe('dead')
    })

    it('a local sub-agent with a shell in the pane is dead, and its own session is the one asked', async () => {
      const agentConfig = await import('../web/agent-config.js')
      const { capturePane, agentRunStateFrom, paneCommandsSnapshot } = await import('../web/agent-process.js')
      vi.mocked(agentConfig.listAgentNames).mockReturnValueOnce(['test-agent'])
      vi.mocked(agentRunStateFrom).mockReturnValueOnce('running')
      vi.mocked(capturePane).mockReturnValueOnce(null).mockReturnValueOnce('user@host ~ %')
      // The snapshot is keyed by session name: the shell is found only under the agent's OWN session, which is the
      // one asked (a lookup under any other name would leave the command unknown and the state not dead).
      vi.mocked(paneCommandsSnapshot).mockReturnValueOnce(new Map([['agent-test-agent', '-zsh'], ['marveen-channels', 'claude.exe']]))
      const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
      expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
      expect((responseBody() as any).find((e: any) => e.name === 'test-agent').state).toBe('dead')
    })

    it('a pane that still shows work is working even when the foreground command is a shell', async () => {
      const { capturePane, paneCommandsSnapshot } = await import('../web/agent-process.js')
      const { detectPaneState } = await import('../pane-state.js')
      vi.mocked(capturePane).mockReturnValueOnce('esc to interrupt')
      vi.mocked(detectPaneState).mockReturnValueOnce('busy')
      vi.mocked(paneCommandsSnapshot).mockReturnValueOnce(new Map([['marveen-channels', 'zsh']]))
      const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
      expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
      expect((responseBody() as any)[0].state).toBe('working')
    })

    it('a remote sub-agent never has its command asked (an extra ssh round trip per poll) and is never dead', async () => {
      const agentConfig = await import('../web/agent-config.js')
      const helpers = await import('../web/routes/agents-helpers.js')
      const { paneCommandsSnapshot, sessionsSnapshot } = await import('../web/agent-process.js')
      vi.mocked(agentConfig.listAgentNames).mockReturnValueOnce(['test-agent'])
      vi.mocked(agentConfig.readAgentRemoteHost).mockReturnValueOnce('laptop.example.invalid')
      vi.mocked(helpers.agentRunStateCached).mockReturnValueOnce('running')
      vi.mocked(helpers.remotePaneCache.getOrRefresh).mockReturnValueOnce('user@host ~ %')
      vi.mocked(paneCommandsSnapshot).mockClear()
      vi.mocked(sessionsSnapshot).mockClear()
      const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
      expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
      const sub = (responseBody() as any).find((e: any) => e.name === 'test-agent')
      expect(sub.state).not.toBe('dead')
      // the main session is not running here and the only agent is remote: neither shared local snapshot is taken
      expect(vi.mocked(paneCommandsSnapshot)).not.toHaveBeenCalled()
      expect(vi.mocked(sessionsSnapshot)).not.toHaveBeenCalled()
    })
  })

  // Regression guard: PUT /api/agents/:name error codes must be stable machine
  // tokens. Before this fix the route passed fieldCheck.message (a prose sentence)
  // as the `error` field. Strict equality so reverting the fix fails immediately.
  describe('PUT /api/agents/:name: error codes are snake_case machine tokens', () => {
    it('unknown field → invalid_value (not a prose sentence)', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'PUT',
        path: '/api/agents/test-agent',
        body: JSON.stringify({ securityProfile: 'researcher' }),
      })
      expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
      expect(statusCode()).toBe(400)
      const body = responseBody() as any
      expect(body.error).toBe('invalid_value')
      expect(typeof body.field).toBe('string')
      expect(typeof body.hint).toBe('string')
      // The prose sentence must not appear as the error value.
      expect(body.error).not.toContain('Unsupported field')
    })

    it('non-object body → parse_error (not a prose sentence)', async () => {
      const { ctx, statusCode, responseBody } = makeCtx({
        method: 'PUT',
        path: '/api/agents/test-agent',
        body: '"just-a-string"',
      })
      expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
      expect(statusCode()).toBe(400)
      const body = responseBody() as any
      expect(body.error).toBe('parse_error')
      expect(body.error).not.toContain('Request body')
    })
  })
})

// Tenant scoping of the agent readers: the org chart used to list every agent
// (with every tenant's name on it) while the Agents grid was already scoped.
describe('agent readers are tenant-scoped like GET /api/agents', async () => {
  const agentConfig = await import('../web/agent-config.js')
  const agentTeam = await import('../web/agent-team.js')
  const helpers = await import('../web/routes/agents-helpers.js')

  const TEAMS: Record<string, { role: 'leader' | 'member'; reportsTo: string | null; delegatesTo: string[] }> = {
    'lead-a': { role: 'leader', reportsTo: null, delegatesTo: ['member-a', 'hidden-agent'] },
    'member-a': { role: 'member', reportsTo: 'lead-a', delegatesTo: [] },
    'member-b': { role: 'member', reportsTo: 'hidden-agent', delegatesTo: [] },
    'hidden-agent': { role: 'leader', reportsTo: null, delegatesTo: ['member-b'] },
  }
  const ENABLED: Record<string, string[]> = {
    acme: ['lead-a', 'member-a', 'member-b'],
    default: ['member-a'],
  }

  function seed(): void {
    vi.mocked(agentConfig.listAgentNames).mockReturnValue(Object.keys(TEAMS))
    vi.mocked(agentTeam.readAgentTeam).mockImplementation(((n: string) => ({
      ...TEAMS[n], autoDelegation: false, trustFrom: [], trustSources: [],
    })) as never)
    vi.mocked(getEnabledAgentsForTenant).mockImplementation((t: string) => Promise.resolve(ENABLED[t] ?? []))
    vi.mocked(isTenantAgentEnabled).mockImplementation((t: string, a: string) => Promise.resolve((ENABLED[t] ?? []).includes(a)))
  }
  // The file-level mock's default, captured before any test overrides it.
  const FILE_TENANT_FIELDS = await helpers.tenantSummaryFields('any')
  function reset(): void {
    vi.mocked(helpers.tenantSummaryFields).mockResolvedValue(FILE_TENANT_FIELDS)
    vi.mocked(agentConfig.listAgentNames).mockReturnValue([])
    vi.mocked(getEnabledAgentsForTenant).mockResolvedValue([])
    vi.mocked(isTenantAgentEnabled).mockResolvedValue(true)
  }

  async function graph(role: RouteContext['role'], tenantId?: RouteContext['tenantId']) {
    const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/team/graph', role, tenantId })
    expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
    expect(statusCode()).toBe(200)
    return responseBody() as { nodes: any[]; edges: { from: string; to: string }[]; mainAgentId: string | null }
  }

  // The route hands its OWN ctx to the per-tenant view. The data module is real here (the file-level mock is switched to it),
  // so a route that called it with another ctx (an admin one) would show the other tenant.
  describe('GET /api/team/graph?view=tenants as a tenant role', async () => {
    const observability = await import('../db/observability.js')
    const dbAgents = await import('../db/agents.js')
    const viewData = await import('../web/routes/team-tenant-view-data.js')
    const actualViewData = await vi.importActual<typeof import('../web/routes/team-tenant-view-data.js')>('../web/routes/team-tenant-view-data.js')
    const TENANTS = {
      acme: { id: 'acme', display_name: 'Acme Display', created_at: 1, disabled_at: null, main_agent_id: null },
      'rival-tenant': { id: 'rival-tenant', display_name: 'Rival Display', created_at: 2, disabled_at: null, main_agent_id: null },
    }

    function seedView(): void {
      seed()
      vi.mocked(viewData.buildTenantViews).mockImplementation((c) => actualViewData.buildTenantViews(c))
      vi.mocked(observability.getTenant).mockImplementation((id: string) => Promise.resolve((TENANTS as Record<string, typeof TENANTS.acme>)[id]))
      vi.mocked(observability.listTenants).mockResolvedValue(Object.values(TENANTS))
      // member-a is shared with the second tenant, hidden-agent belongs to it alone
      vi.mocked(dbAgents.listEnabledAgentAvailability).mockResolvedValue([
        { tenant_id: 'acme', agent_id: 'lead-a' }, { tenant_id: 'acme', agent_id: 'member-a' }, { tenant_id: 'acme', agent_id: 'member-b' },
        { tenant_id: 'rival-tenant', agent_id: 'member-a' }, { tenant_id: 'rival-tenant', agent_id: 'hidden-agent' },
      ])
    }
    function resetView(): void {
      reset()
      vi.mocked(viewData.buildTenantViews).mockReset()
      vi.mocked(viewData.buildTenantViews).mockResolvedValue({ tenants: [{ id: 'view-marker', name: 'V', rootId: null, nodes: [], edges: [] }], mainAgentId: null } as never)
    }
    async function tenantViews(role: RouteContext['role'], tenantId?: RouteContext['tenantId']) {
      const { ctx, statusCode, responseBody } = makeCtx({ method: 'GET', path: '/api/team/graph?view=tenants', role, tenantId })
      ctx.path = '/api/team/graph'
      expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
      expect(statusCode()).toBe(200)
      return responseBody() as { tenants: { id: string; name: string; nodes: { id: string }[] }[]; mainAgentId: string | null }
    }

    it('answers with ONLY the caller\'s tenant: the other tenant\'s id, name and agents are nowhere in the body, and there is no main agent', async () => {
      seedView()
      try {
        const body = await tenantViews('agent', 'acme')
        expect(body.tenants.map((t) => t.id)).toEqual(['acme'])
        expect(body.tenants[0]!.name).toBe('Acme Display')
        expect(body.tenants[0]!.nodes.map((n) => n.id).sort()).toEqual(['lead-a', 'member-a', 'member-b'])
        expect(body.mainAgentId).toBeNull()
        const raw = JSON.stringify(body)
        for (const secret of ['rival-tenant', 'Rival Display', 'hidden-agent']) expect(raw, secret).not.toContain(secret)
      } finally { resetView() }
    })

    it('the same seed as an admin shows both tenants (so the cell above is not green for lack of data)', async () => {
      seedView()
      try {
        const body = await tenantViews('admin')
        expect(body.tenants.map((t) => t.id).sort()).toEqual(['acme', 'rival-tenant'])
        expect(JSON.stringify(body)).toContain('Rival Display')
      } finally { resetView() }
    })

    it('the data module is called with the route\'s own ctx (role and tenant), not an admin one', async () => {
      seedView()
      try {
        await tenantViews('agent', 'acme')
        const arg = vi.mocked(viewData.buildTenantViews).mock.calls[0]![0]
        expect(arg).toMatchObject({ role: 'agent', tenantId: 'acme' })
      } finally { resetView() }
    })
  })

  describe('GET /api/team/graph', () => {
    it('non-admin sees only the agents enabled for their tenant, and no main node', async () => {
      seed()
      try {
        const g = await graph('agent', 'acme')
        expect(g.nodes.map(n => n.id).sort()).toEqual(['lead-a', 'member-a', 'member-b'])
        expect(g.mainAgentId).toBeNull()
      } finally { reset() }
    })

    it('non-admin nodes carry no tenant-membership fields (no other tenant name leaks)', async () => {
      seed()
      try {
        const g = await graph('agent', 'acme')
        for (const n of g.nodes) {
          expect(n).not.toHaveProperty('tenantIds')
          expect(n).not.toHaveProperty('tenantNames')
          expect(n).not.toHaveProperty('primaryTenantId')
          expect(n).not.toHaveProperty('primaryTenantName')
        }
        expect(JSON.stringify(g)).not.toContain('Fleet (default)')
      } finally { reset() }
    })

    it('non-admin edges and delegatesTo never reference a hidden agent', async () => {
      seed()
      try {
        const g = await graph('agent', 'acme')
        const ids = new Set(g.nodes.map(n => n.id))
        for (const e of g.edges) { expect(ids.has(e.from)).toBe(true); expect(ids.has(e.to)).toBe(true) }
        expect(g.edges).toEqual([{ from: 'lead-a', to: 'member-a' }])
        expect(g.nodes.find(n => n.id === 'lead-a').delegatesTo).toEqual(['member-a'])
        // member-b's manager is hidden: she becomes a root, not a dangling edge.
        expect(g.nodes.find(n => n.id === 'member-b').reportsTo).toBeNull()
        expect(JSON.stringify(g)).not.toContain('hidden-agent')
      } finally { reset() }
    })

    it('a different tenant sees its own set', async () => {
      seed()
      try {
        const g = await graph('viewer', 'default')
        expect(g.nodes.map(n => n.id)).toEqual(['member-a'])
        expect(g.edges).toEqual([])
      } finally { reset() }
    })

    it('a non-admin with tenantId null is scoped to the default tenant, not treated as admin', async () => {
      seed()
      try {
        const g = await graph('viewer', null)
        expect(g.nodes.map(n => n.id)).toEqual(['member-a'])
      } finally { reset() }
    })

    it('an unresolved role is denied by default (no admin bypass)', async () => {
      seed()
      try {
        const g = await graph(undefined, undefined)
        expect(g.nodes.map(n => n.id)).toEqual(['member-a'])
        expect(g.nodes.some(n => n.role === 'main')).toBe(false)
      } finally { reset() }
    })

    it('admin sees every agent, the main node, and the tenant fields', async () => {
      seed()
      vi.mocked(helpers.tenantSummaryFields).mockResolvedValue({
        primaryTenantId: 'acme',
        tenantIds: ['default', 'acme'],
        tenantNames: { default: 'Fleet (default)', acme: 'Acme tenant' },
      })
      try {
        const g = await graph('admin', null)
        expect(g.nodes.map(n => n.id).sort()).toEqual(['lead-a', 'member-a', 'hidden-agent', 'member-b'].concat(g.mainAgentId as string).sort())
        expect(g.nodes.find(n => n.role === 'main')).toBeDefined()
        const memberA = g.nodes.find(n => n.id === 'member-a')
        expect(memberA.tenantIds).toEqual(['default', 'acme'])
        expect(memberA.primaryTenantId).toBe('acme')
        expect(g.edges).toContainEqual({ from: 'lead-a', to: 'member-a' })
        expect(g.edges).toContainEqual({ from: 'hidden-agent', to: 'member-b' })
      } finally { reset() }
    })
  })

  describe('GET /api/agents (+ /:name) tenant fields', () => {
    const summary = (name: string) => ({
      name,
      primaryTenantId: 'default',
      tenantIds: ['default', 'acme'],
      tenantNames: { default: 'Fleet (default)', acme: 'Acme tenant' },
    })

    it('list: a shared agent shows the caller their own tenant only', async () => {
      seed()
      vi.mocked(helpers.listAgentSummaries).mockReturnValueOnce([summary('member-a'), summary('hidden-agent')] as never)
      try {
        const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents', role: 'agent', tenantId: 'acme' })
        expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
        const body = responseBody() as any[]
        expect(body.map(a => a.name)).toEqual(['member-a'])
        expect(body[0].tenantIds).toEqual(['acme'])
        expect(body[0].tenantNames).toEqual({ acme: 'Acme tenant' })
        expect(body[0].primaryTenantId).toBeNull()
        expect(JSON.stringify(body)).not.toContain('Fleet (default)')
      } finally { reset() }
    })

    it('list: admin keeps every tenant field', async () => {
      vi.mocked(helpers.listAgentSummaries).mockReturnValueOnce([summary('member-a')] as never)
      const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents', role: 'admin' })
      expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
      const body = responseBody() as any[]
      expect(body[0].tenantIds).toEqual(['default', 'acme'])
      expect(body[0].primaryTenantId).toBe('default')
    })

    it('detail: a shared agent shows the caller their own tenant only', async () => {
      seed()
      vi.mocked(isTenantAgentEnabled).mockResolvedValue(true)
      vi.mocked(helpers.getAgentDetail).mockReturnValueOnce(summary('test-agent') as never)
      try {
        const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/test-agent', role: 'agent', tenantId: 'acme' })
        expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
        const body = responseBody() as any
        expect(body.tenantIds).toEqual(['acme'])
        expect(JSON.stringify(body)).not.toContain('Fleet (default)')
      } finally { reset() }
    })
  })

  describe('through the real enforce-mode gate', () => {
    it('agent and viewer roles get 200 and the filtered chart, not a 403', async () => {
      const { applyRbacGate } = await import('../web/authz.js')
      seed()
      try {
        for (const role of ['agent', 'viewer'] as const) {
          const gateRes = { writeHead: vi.fn(), end: vi.fn() } as unknown as http.ServerResponse
          expect(applyRbacGate({ kind: 'token', role } as never, 'GET', '/api/team/graph', gateRes, 'enforce')).toBe(true)
          const g = await graph(role, 'acme')
          expect(g.nodes.map(n => n.id).sort()).toEqual(['lead-a', 'member-a', 'member-b'])
        }
      } finally { reset() }
    })
  })

  describe('GET /api/agents/activity', () => {
    it('non-admin gets only their tenant agents and never the main agent pane', async () => {
      seed()
      try {
        const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'agent', tenantId: 'acme' })
        expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
        const body = responseBody() as { name: string; isMain: boolean }[]
        expect(body.map(e => e.name).sort()).toEqual(['lead-a', 'member-a', 'member-b'])
        expect(body.some(e => e.isMain)).toBe(false)
      } finally { reset() }
    })

    it('admin still gets the main agent and every sub-agent', async () => {
      seed()
      try {
        const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role: 'admin' })
        expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
        const body = responseBody() as { name: string; isMain: boolean }[]
        expect(body).toHaveLength(5)
        expect(body.some(e => e.isMain)).toBe(true)
      } finally { reset() }
    })

    // The pass is cached for 2 s and holds EVERY agent's live pane tail, so the tenant scoping must run per request on
    // the cached result. Both orders matter: an admin pass must not leak into the tenant answer, and a tenant request
    // must not leave the admin with a thinned-out cache.
    describe('the 2 s pass is shared, the tenant scoping runs after it', () => {
      async function withLivePanes(run: () => Promise<void>): Promise<void> {
        const proc = await import('../web/agent-process.js')
        vi.mocked(proc.agentRunStateFrom).mockReturnValue('running')
        vi.mocked(proc.capturePane).mockImplementation(((session: string) => `secret tail of ${session}`) as never)
        seed()
        try { await run() } finally {
          vi.mocked(proc.agentRunStateFrom).mockReturnValue('stopped')
          vi.mocked(proc.capturePane).mockReturnValue(null)
          reset()
        }
      }
      const ask = async (role: RouteContext['role'], tenantId?: RouteContext['tenantId']) => {
        const { ctx, responseBody } = makeCtx({ method: 'GET', path: '/api/agents/activity', role, tenantId })
        expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
        return responseBody() as { name: string; isMain: boolean; tail: string[] }[]
      }

      it('admin first, tenant second: the tenant gets only its agents, no main entry, no foreign tail anywhere in the body', async () => {
        await withLivePanes(async () => {
          const admin = await ask('admin')
          expect(admin).toHaveLength(5)
          const tenant = await ask('agent', 'acme')
          expect(tenant.map(e => e.name).sort()).toEqual(['lead-a', 'member-a', 'member-b'])
          expect(tenant.some(e => e.isMain)).toBe(false)
          const raw = JSON.stringify(tenant)
          expect(raw).not.toContain('hidden-agent')
          expect(raw).not.toContain('marveen-channels')
        })
      })

      it('tenant first, admin second: the admin still gets the main entry and every agent (the cache was not thinned by the tenant)', async () => {
        await withLivePanes(async () => {
          const tenant = await ask('agent', 'acme')
          expect(tenant.map(e => e.name).sort()).toEqual(['lead-a', 'member-a', 'member-b'])
          const admin = await ask('admin')
          expect(admin).toHaveLength(5)
          expect(admin.some(e => e.isMain)).toBe(true)
          expect(admin.map(e => e.name)).toContain('hidden-agent')
        })
      })

      it('both requests are one pass: the panes are captured once (main plus four agents), not twice', async () => {
        await withLivePanes(async () => {
          const proc = await import('../web/agent-process.js')
          vi.mocked(proc.capturePane).mockClear()
          await ask('admin')
          await ask('agent', 'acme')
          expect(vi.mocked(proc.capturePane)).toHaveBeenCalledTimes(5)
        })
      })
    })
  })

  describe('agent export is admin-only', () => {
    for (const role of ['agent', 'viewer', 'read_only', undefined] as const) {
      it(`export-all and export?secrets=1 answer 403 for role ${role}`, async () => {
        for (const path of ['/api/agents/export-all', '/api/agents/test-agent/export']) {
          const { ctx, statusCode } = makeCtx({ method: 'GET', path, role, tenantId: 'acme' })
          ctx.url = new URL(`http://localhost${path}?secrets=1`)
          ;(ctx.req as { url?: string }).url = `${path}?secrets=1`
          expect(await tryHandleAgentsCrud(ctx, WEB_DIR)).toBe(true)
          expect(statusCode()).toBe(403)
        }
      })
    }
  })
})

// The server-side channel record has its own tests (channel-credentials.test.ts); here only that the routes keep it in step.
vi.mock('../web/channel-credentials.js', () => ({
  CHANNEL_PROVIDER: 'telegram',
  forgetChannel: vi.fn(),
  resetChannelAfterSetup: vi.fn(),
}))
