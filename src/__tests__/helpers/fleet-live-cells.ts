// GET /api/fleet-live over real HTTP, composed the way web.ts composes it (resolveAuth, the two tenant refusals, the
// RBAC gate, runAsRequest, the route), against the database behind `dbx`. The cells run on SQLite
// (fleet-live-route.test.ts) and on PostgreSQL as the app role with row-level security (pg/fleet-live.pg.test.ts).
// Only tmux and the transcripts are faked; every database read is the real one. The calling file mocks the agent
// registry (listAgentNames and friends) to FLEET_AGENTS.

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  createDashboardUser, createTenant, dbx, insertApiToken, setTenantAgentAvailability, updateTenant,
} from '../../db.js'
import { logToolCall } from '../../db/audit.js'
import { getExclusiveAgentsOfTenant } from '../../db/fleet-live.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { getDbContextStats, resetDbContextStats, runAs } from '../../db/context.js'
import { runAsRequest, requestAgentId } from '../../db/background-jobs.js'
import {
  resolveAuth, requiresAuth, answerInvalidTenantToken, answerScopedAdminRefusal, streamStillAllowed, SESSION_COOKIE_NAME,
} from '../../web/auth-gate.js'
import { resolveRole, resolveTenantId, type RbacMode } from '../../web/authz.js'
import { runRbacGate } from '../../web/rbac-shadow-log.js'
import { createSession, _clearSessionCacheForTest } from '../../web/auth-sessions.js'
import { createDeviceKey, _clearDeviceKeyCacheForTest } from '../../web/auth-device-keys.js'
import { normalizePath } from '../../web/routes/versioning.js'
import { fleetLiveSources, resetFleetLiveCaches } from '../../web/fleet-live/sources.js'
import { LIVE_EDGE_WINDOW_SECONDS, type FleetSnapshot } from '../../web/fleet-live/snapshot.js'
import { FleetLiveHubs, MAX_SUBSCRIBERS, type FleetStreamSources } from '../../web/fleet-live/hub.js'
import { tryHandleFleetLive } from '../../web/routes/fleet-live.js'
import type { RouteContext } from '../../web/routes/types.js'

export const FLEET_AGENTS = ['agent-a', 'agent-b', 'agent-f', 'agent-s']

export const FILE_TOKEN = 'f'.repeat(64)
const HASH = '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5'
const NOW = 1_800_000_000

const sha = (raw: string) => createHash('sha256').update(raw).digest('hex')
const system = <T>(fn: () => Promise<T>): Promise<T> => runAs.system('test-seed', fn)
export const bearer = (raw: string): Record<string, string> => ({ authorization: `Bearer ${raw}` })

export async function token(raw: string, role: string, tenantId: string, agentId: string | null = null): Promise<Record<string, string>> {
  await system(() => insertApiToken({ tokenHash: sha(raw), name: raw, role, tenantId, createdAt: NOW, expiresAt: null, agentId }))
  return bearer(raw)
}

/** A token row written by raw SQL: the writers refuse an admin row of another tenant, an older database may hold one. */
async function storedToken(raw: string, role: string, tenantId: string): Promise<Record<string, string>> {
  await system(() => dbx.run('INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES (?, ?, ?, ?, ?)', sha(raw), raw, role, tenantId, NOW))
  return bearer(raw)
}

export async function sessionHeaders(name: string, role: string, tenantId: string | null): Promise<Record<string, string>> {
  const session = await system(async () => {
    const u = await createDashboardUser(name, HASH)
    await dbx.run('UPDATE dashboard_users SET role = ?, tenant_id = ? WHERE id = ?', role, tenantId, u.id)
    return createSession({ userId: u.id, username: u.username })
  })
  return { cookie: `${SESSION_COOKIE_NAME}=${session}` }
}

/** tmux and the transcripts: every agent idle, no model known. */
export const fakeHostSources: FleetStreamSources = {
  ...fleetLiveSources,
  activity: () => Promise.resolve({
    entries: [MAIN_AGENT_ID, ...FLEET_AGENTS].map((name) => ({
      name, isMain: name === MAIN_AGENT_ID, running: true, state: 'idle', mode: null, tail: ['secret pane line'],
    })),
    runningSince: new Map(),
  }),
  runtime: (id) => Promise.resolve({ label: id, model: null, contextPercent: null }),
}

/**
 * Two tenants and four agents: agent-a (tenant-a), agent-b (tenant-b), agent-s (shared by both), agent-f (in no
 * availability row: the default tenant). The shared agent has something of BOTH tenants in every data type.
 */
export async function seedFleet(): Promise<void> {
  const nowMs = Date.now()
  const nowSec = Math.floor(nowMs / 1000)
  await system(async () => {
    await createTenant('tenant-a', 'Tenant A')
    await createTenant('tenant-b', 'Tenant B')
    await setTenantAgentAvailability('tenant-a', 'agent-a', true)
    await setTenantAgentAvailability('tenant-a', 'agent-s', true)
    await setTenantAgentAvailability('tenant-b', 'agent-b', true)
    await setTenantAgentAvailability('tenant-b', 'agent-s', true)

    const board = async (agent: string, tenant: string, status: string, at: number): Promise<void> => {
      await dbx.run(
        'INSERT INTO fleet_blackboard (id, agent_id, status, summary, updated_at, tenant_id, task_ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
        `bb-${agent}`, agent, status, `summary of ${agent}`, at, tenant, `ref-${agent}`,
      )
    }
    await board('agent-a', 'tenant-a', 'blocked', nowSec - 5000)
    await board('agent-b', 'tenant-b', 'active', nowSec - 5000)
    await board('agent-s', '_multi_', 'active', nowSec - 5000)
    await board(MAIN_AGENT_ID, 'default', 'active', nowSec - 5000)
    // twelve newer rows of others: agent-a's row is not among the ten newest
    for (let i = 0; i < 12; i++) await board(`filler-${i}`, 'default', 'done', nowSec - i)

    const approval = async (id: string, agent: string, tenant: string, status: string): Promise<void> => {
      await dbx.run(
        'INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id, agent, 'email_send', `secret description ${id}`, status, nowSec - 60, tenant,
      )
    }
    await approval('ap-a', 'agent-s', 'tenant-a', 'pending')
    await approval('ap-b', 'agent-s', 'tenant-b', 'pending')
    await approval('ap-done', 'agent-s', 'tenant-a', 'approved')

    const span = async (
      id: string, agent: string, tenant: string | null, startedMsAgo: number, operation = 'tool.Bash', status = 'ok',
    ): Promise<void> => {
      await dbx.run(
        'INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms, end_ms, status, attributes, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        'trace-1', id, agent, operation, nowMs - startedMsAgo, nowMs - startedMsAgo + 10, status,
        JSON.stringify({ tool_name: operation.replace(/^tool\./, ''), input_summary: `input ${id}` }), tenant,
      )
    }
    await span('s-a-old', 'agent-s', 'tenant-a', 120_000)
    await span('s-a', 'agent-s', 'tenant-a', 90_000, 'tool.Read', 'error')
    await span('s-b', 'agent-s', 'tenant-b', 30_000)
    await span('s-none', 'agent-s', null, 20_000)
    await span('s-http', 'agent-s', 'tenant-a', 1_000, 'http.server')
    await span('a-stale', 'agent-a', 'tenant-a', 2 * 3600_000)

    const message = async (from: string, to: string, tenant: string, secondsAgo: number): Promise<void> => {
      await dbx.run(
        "INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, tenant_id) VALUES (?, ?, 'secret content', 'done', ?, ?)",
        from, to, nowSec - secondsAgo, tenant,
      )
    }
    await message('agent-a', 'agent-s', 'tenant-a', 100)
    await message('Agent-A', 'agent-s', 'tenant-a', 50)
    await message('agent-s', 'agent-b', 'tenant-b', 100)
    await message('agent-a', 'agent-s', 'tenant-b', 100) // a tenant-b message of an agent that is not in tenant-b
    await message('agent-a', 'agent-s', 'tenant-a', LIVE_EDGE_WINDOW_SECONDS + 100)
    await message('somebody', 'agent-s', 'tenant-a', 100)
  })
}

export interface OpenStream {
  status: number
  headers: http.IncomingHttpHeaders
  /** The JSON body of an answer that is not a stream. */
  body: { error?: string }
  frames: Array<{ type: string; data: any }>
  until(done: (frames: Array<{ type: string; data: any }>) => boolean): Promise<void>
  close(): void
}

export interface FleetLiveServer {
  stream(path: string, headers: Record<string, string>): Promise<OpenStream>
  subscribers(): number
  get(path: string, headers: Record<string, string>): Promise<{ status: number; body: FleetSnapshot & { error?: string; hint?: string } }>
  setMode(mode: RbacMode): void
}

/** A server per test; call inside a describe. */
export function fleetLiveServer(sources: FleetStreamSources = fakeHostSources): FleetLiveServer {
  let server: http.Server
  let port: number
  let mode: RbacMode = 'enforce'
  let hub: FleetLiveHubs
  let open: OpenStream[] = []

  beforeEach(async () => {
    hub = new FleetLiveHubs(sources)
    open = []
    _clearSessionCacheForTest()
    _clearDeviceKeyCacheForTest()
    resetFleetLiveCaches()
    mode = 'enforce'
    server = http.createServer((req, res) => {
      void runAs.system('http-gate', async () => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const { path, apiVersion } = normalizePath(url.pathname)
        const method = req.method ?? 'GET'
        const auth = await resolveAuth(req, url, path, method, FILE_TOKEN, true)
        if (requiresAuth(path, method) && auth.kind === 'none') { res.writeHead(401); res.end('{}'); return }
        if (answerInvalidTenantToken(auth, path, method, res)) return
        if (answerScopedAdminRefusal(auth, path, method, res)) return
        if (auth.kind !== 'none' && !await runRbacGate(auth, method, path, res, mode)) return
        const role = auth.kind !== 'none' ? resolveRole(auth) : undefined
        const tenantId = auth.kind !== 'none' ? resolveTenantId(auth) : undefined
        const tokenAgentId = auth.kind === 'token' ? auth.agentId : undefined
        const ctxAuth =
          auth.kind === 'token' ? { kind: 'token' as const, tokenName: auth.tokenName }
          : auth.kind === 'device' ? { kind: 'device' as const, device: auth.device }
          : auth.kind === 'session' ? { kind: 'session' as const, user: auth.user }
          : undefined
        const ctx = { req, res, path, method, url, apiVersion, auth: ctxAuth, role, tenantId, tokenAgentId, fedPeer: null, identityEnforced: false, stillAuthorized: () => streamStillAllowed(req, auth) } as RouteContext
        const handled = await runAsRequest(
          { authenticated: auth.kind !== 'none', role, agentId: requestAgentId(role, tokenAgentId), tenantId: tenantId ?? null },
          () => tryHandleFleetLive(ctx, sources, hub),
        )
        if (!handled) { res.writeHead(404); res.end('{}') }
      }).catch((err: unknown) => {
        res.writeHead(500)
        res.end(JSON.stringify({ error: String(err) }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterEach(async () => {
    for (const s of open) s.close()
    hub.stop()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  return {
    setMode: (m) => { mode = m },
    subscribers: () => hub.subscriberCount,
    stream: (path, headers) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
        let buffer = ''
        const waiters = new Set<() => void>()
        const stream: OpenStream = {
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: {},
          frames: [],
          until: (done) => new Promise((ok, fail) => {
            const timer = setTimeout(() => fail(new Error(`no such frame: ${JSON.stringify(stream.frames.map((f) => f.type))}`)), 8000)
            const check = (): void => {
              if (!done(stream.frames)) return
              clearTimeout(timer)
              waiters.delete(check)
              ok()
            }
            waiters.add(check)
            check()
          }),
          close: () => { req.destroy() },
        }
        open.push(stream)
        res.on('error', () => {})
        res.on('data', (chunk) => {
          buffer += chunk
          if (stream.status !== 200) return
          let end: number
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const m = /^event: (\S+)\ndata: (.*)$/.exec(buffer.slice(0, end))!
            buffer = buffer.slice(end + 2)
            stream.frames.push({ type: m[1]!, data: JSON.parse(m[2]!) })
          }
          for (const check of [...waiters]) check()
        })
        if (stream.status === 200) resolve(stream)
        else res.on('end', () => { stream.body = JSON.parse(buffer || '{}') as never; resolve(stream) })
      })
      req.on('error', reject)
      req.end()
    }),
    get: (path, headers) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
        let body = ''
        res.on('data', (c) => { body += c })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(body || '{}') as never }))
      })
      req.on('error', reject)
      req.end()
    }),
  }
}

/** Rows that arrive while a stream is open: the messages and the tool call of tenant-b BEFORE those of tenant-a. */
export async function writeAfterConnect(): Promise<void> {
  const nowMs = Date.now()
  await system(async () => {
    const message = async (tenant: string, from: string, content: string): Promise<void> => {
      await dbx.run(
        "INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, tenant_id) VALUES (?, 'agent-s', ?, 'done', ?, ?)",
        from, content, Math.floor(nowMs / 1000), tenant,
      )
    }
    const span = async (id: string, tenant: string): Promise<void> => {
      await dbx.run(
        "INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms, end_ms, status, attributes, tenant_id) VALUES ('trace-2', ?, 'agent-s', 'tool.Bash', ?, ?, 'ok', ?, ?)",
        id, nowMs, nowMs, JSON.stringify({ tool_name: 'Bash', input_summary: `input ${id}` }), tenant,
      )
    }
    await message('tenant-b', 'agent-b', 'new in tenant-b')
    await message('tenant-b', 'agent-a', 'x'.repeat(5000))
    await span('new-b', 'tenant-b')
    await message('tenant-a', 'agent-a', 'new in tenant-a')
    await span('new-a', 'tenant-a')
  })
}

const nodeOf = (s: FleetSnapshot, id: string) => s.nodes.find((n) => n.id === id)!
const edgeList = (s: FleetSnapshot) => s.edges.map((e) => `${e.from}>${e.to}:${e.count}`)

/** As fakeHostSources, with a run start, a model and a context fill for every agent: what a shared node must not show. */
export const busyHostSources: FleetStreamSources = {
  ...fakeHostSources,
  activity: async () => ({
    ...await fakeHostSources.activity(),
    runningSince: new Map([MAIN_AGENT_ID, ...FLEET_AGENTS].map((id) => [id, NOW - 100])),
  }),
  runtime: (id) => Promise.resolve({ label: id, model: 'model-1', contextPercent: 40 }),
}

/**
 * Canaries: every kind of row of the shared agent that tenant-a must NOT see, each with a text of its own. agent-a serves
 * tenant-a alone, agent-s serves tenant-a and tenant-b.
 */
async function seedForeignRows(suffix: string): Promise<void> {
  const nowMs = Date.now()
  await system(async () => {
    for (const [tag, tenant] of [['tb', 'tenant-b'], ['multi', '_multi_'], ['none', null]] as const) {
      await dbx.run(
        "INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms, end_ms, status, attributes, tenant_id) VALUES ('trace-canary', ?, 'agent-s', ?, ?, ?, 'ok', ?, ?)",
        `canary-${tag}-${suffix}`, `tool.CanaryTool${tag}`, nowMs, nowMs,
        JSON.stringify({ tool_name: `CanaryTool${tag}`, input_summary: `canary-input-${tag}` }), tenant,
      )
      if (tenant === null) continue // agent_messages.tenant_id is NOT NULL
      for (const [from, to] of [['agent-s', 'agent-a'], ['agent-a', 'agent-s']]) {
        await dbx.run(
          "INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, tenant_id) VALUES (?, ?, ?, 'done', ?, ?)",
          from!, to!, `canary-message-${tag}`, Math.floor(nowMs / 1000), tenant,
        )
      }
    }
  })
}

const CANARY = /canary|CanaryTool|summary of agent-[bs]|ap-b|input s-b|input s-none|tenant-b|agent-b/i

function tenantUserCells(): void {
  describe('a tenant user', () => {
    const api = fleetLiveServer(busyHostSources)
    beforeEach(seedFleet)
    const userOf = (tenantId: string, role = 'agent') => sessionHeaders(`user-${role}-${tenantId}-${Math.random()}`, role, tenantId)

    it.each(['agent', 'read_only', 'viewer'])('a %s session reads its tenant, on both routes and in both RBAC modes', async (role) => {
      const headers = await userOf('tenant-a', role)
      for (const mode of ['enforce', 'shadow'] as const) {
        api.setMode(mode)
        for (const path of ['/api/fleet-live', '/api/v1/fleet-live?tenant=tenant-a']) {
          const r = await api.get(path, headers)
          expect(r.status, JSON.stringify(r.body)).toBe(200)
          expect(r.body.tenant).toBe('tenant-a')
          expect(r.body.nodes.map((n) => n.id)).toEqual(['agent-a', 'agent-s'])
        }
        const stream = await api.stream('/api/v1/fleet-live/stream', headers)
        expect(stream.status).toBe(200)
        await stream.until((f) => f.length > 0)
        expect(stream.frames[0]!.data.nodes.map((n: { id: string }) => n.id)).toEqual(['agent-a', 'agent-s'])
        stream.close()
      }
    })

    it.each(['enforce', 'shadow'] as const)('asking for another tenant is 403, RBAC %s', async (mode) => {
      const headers = await userOf('tenant-a')
      api.setMode(mode)
      for (const path of ['/api/fleet-live?tenant=tenant-b', '/api/fleet-live/stream?tenant=tenant-b', '/api/v1/fleet-live?tenant=default']) {
        const r = await api.get(path, headers)
        expect(r.status, path).toBe(403)
        expect(r.body.nodes).toBeUndefined()
      }
      expect(api.subscribers()).toBe(0)
    })

    it('the exclusive agent in full, the shared one as running only', async () => {
      const r = await api.get('/api/fleet-live', await userOf('tenant-a'))
      expect(nodeOf(r.body, 'agent-a')).toMatchObject({ isMain: false, state: 'idle', runningSince: NOW - 100, model: 'model-1', contextPercent: 40 })
      expect(nodeOf(r.body, 'agent-s')).toMatchObject({ isMain: false, state: 'running', runningSince: null, model: null, contextPercent: null })
      // the own rows of both kinds are there, of the shared agent without any free text
      expect(nodeOf(r.body, 'agent-a').blackboard).toMatchObject({ summary: 'summary of agent-a' })
      expect(nodeOf(r.body, 'agent-s').approvals.map((a) => a.id)).toEqual(['ap-a'])
      expect(nodeOf(r.body, 'agent-s').lastTool).toMatchObject({ name: 'Read', summary: null, ok: false })
      expect(JSON.stringify(r.body)).not.toContain('input s-a')
      expect(edgeList(r.body)).toEqual(['agent-a>agent-s:2'])
    })

    it('a shared agent with newer foreign tool calls and messages: snapshot and stream carry none of it', async () => {
      const headers = await userOf('tenant-a')
      await seedForeignRows('before')
      resetFleetLiveCaches()
      const snapshot = await api.get('/api/fleet-live', headers)
      expect(JSON.stringify(snapshot.body)).not.toMatch(CANARY)
      expect(nodeOf(snapshot.body, 'agent-s').lastTool).toMatchObject({ name: 'Read', summary: null })
      expect(edgeList(snapshot.body)).toEqual(['agent-a>agent-s:2'])

      const stream = await api.stream('/api/fleet-live/stream', headers)
      await stream.until((f) => f.length > 0)
      await seedForeignRows('after')
      await writeAfterConnect()
      // tagged with the own tenant: a message the SHARED agent sent, and a tool call of the exclusive one
      await system(async () => {
        await dbx.run(
          "INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, tenant_id) VALUES ('agent-s', 'agent-a', 'canary-from-shared', 'done', ?, 'tenant-a')",
          Math.floor(Date.now() / 1000),
        )
        await dbx.run(
          "INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms, end_ms, status, attributes, tenant_id) VALUES ('trace-2', 'new-own', 'agent-a', 'tool.Bash', ?, ?, 'ok', ?, 'tenant-a')",
          Date.now(), Date.now(), JSON.stringify({ tool_name: 'Bash', input_summary: 'input new-own' }),
        )
      })
      const seen = (type: string) => stream.frames.filter((f) => f.type === type).map((f) => f.data)
      await stream.until(() => seen('tool_end').length >= 2 && seen('message').length >= 2)
      expect(seen('message').map((d) => [d.from, d.text])).toEqual([['agent-a', 'new in tenant-a'], ['agent-s', null]])
      expect(seen('tool_end').map((d) => [d.id, d.summary]).sort()).toEqual([['agent-a', 'input new-own'], ['agent-s', null]])
      expect(JSON.stringify(stream.frames)).not.toMatch(CANARY)
      expect(JSON.stringify(stream.frames)).not.toMatch(/input new-a|input s-a/)
    })

    it('no blackboard row of the shared agent shows, whatever tenant it is tagged with', async () => {
      const row = (tenant: string) => system(() => dbx.run(
        "UPDATE fleet_blackboard SET tenant_id = ?, summary = 'canary-board', blocked_reason = 'canary-reason' WHERE agent_id = 'agent-s'", tenant,
      ))
      const headers = await userOf('tenant-a')
      for (const tenant of ['tenant-b', '_multi_', 'tenant-a']) {
        await row(tenant)
        const r = await api.get('/api/fleet-live', headers)
        expect(nodeOf(r.body, 'agent-s').blackboard, tenant).toBeNull()
        expect(JSON.stringify(r.body), tenant).not.toMatch(/canary-board|canary-reason/)
      }
    })

    it('a call the shared agent logs with no tenant context is stored untagged, and no tenant sees it', async () => {
      await system(() => logToolCall('session-canary', 'CanaryWriterTool', 'canary-writer-input', true, 'agent-s', 'span-canary-writer'))
      const stored = await system(() => dbx.get<{ tenant_id: string | null }>("SELECT tenant_id FROM otel_spans WHERE span_id = 'span-canary-writer'"))
      expect(stored).toEqual({ tenant_id: null })
      for (const tenant of ['tenant-a', 'tenant-b']) {
        const r = await api.get('/api/fleet-live', await userOf(tenant))
        expect(JSON.stringify(r.body), tenant).not.toMatch(/CanaryWriter|canary-writer/)
      }
    })

    it('the main agent is never a node, also when the tenant names it as its own main agent', async () => {
      await system(async () => {
        await updateTenant('tenant-a', { main_agent_id: MAIN_AGENT_ID })
        await setTenantAgentAvailability('tenant-a', MAIN_AGENT_ID, true)
      })
      const r = await api.get('/api/fleet-live', await userOf('tenant-a'))
      expect(r.body.nodes.map((n) => n.id)).toEqual(['agent-a', 'agent-s'])
      expect(r.body.tenants[0]!.rootId).toBeNull()
    })

    it('an agent that is also the main agent of another tenant is shared', async () => {
      await system(async () => {
        await createTenant('tenant-c', 'Tenant C')
        await updateTenant('tenant-b', { main_agent_id: 'agent-a' })
        await updateTenant('tenant-c', { main_agent_id: 'agent-a' })
      })
      expect(await getExclusiveAgentsOfTenant(['agent-a', 'agent-s', 'agent-f'], 'tenant-a')).toEqual([])
      const r = await api.get('/api/fleet-live', await userOf('tenant-a'))
      expect(nodeOf(r.body, 'agent-a')).toMatchObject({ state: 'running', model: null })
    })

    it('the exclusivity read answers with a subset of the ids it was given', async () => {
      await system(() => setTenantAgentAvailability('tenant-a', 'agent-b', false))
      const asked = ['agent-a', 'agent-s', 'agent-f', 'agent-b']
      expect(await runAs.tenant('tenant-a', () => getExclusiveAgentsOfTenant(asked, 'tenant-a'))).toEqual(['agent-a'])
      expect(await runAs.tenant('tenant-b', () => getExclusiveAgentsOfTenant(asked, 'tenant-b'))).toEqual(['agent-b'])
    })

    it('reads in its own tenant context, with exactly one named system read beside the request gate', async () => {
      const headers = await userOf('tenant-a')
      resetDbContextStats()
      expect((await api.get('/api/fleet-live', headers)).status).toBe(200)
      const stats = getDbContextStats()
      // the gate's own jobs: the request context and the disabled-tenant check
      expect(Object.keys(stats.byJob).sort()).toEqual(['fleet-live-exclusive', 'http-gate', 'tenant-suspension-read'])
      expect(stats.byRole.tenant).toBeGreaterThan(0)
      expect([stats.escalations, stats.withoutContext]).toEqual([0, 0])
    })

    it('a default-tenant user gets message packets without text', async () => {
      await system(async () => {
        await setTenantAgentAvailability('default', 'agent-f', true)
        await setTenantAgentAvailability('default', 'agent-a', true)
      })
      const headers = await userOf('default')
      const stream = await api.stream('/api/fleet-live/stream', headers)
      await stream.until((f) => f.length > 0)
      expect(stream.frames[0]!.data.nodes.map((n: { id: string; state: string }) => [n.id, n.state]).sort())
        .toEqual([['agent-a', 'running'], ['agent-f', 'idle']])
      await system(() => dbx.run(
        "INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, tenant_id) VALUES ('agent-f', 'agent-a', 'canary-default', 'done', ?, 'default')",
        Math.floor(Date.now() / 1000),
      ))
      await stream.until((f) => f.some((x) => x.type === 'message'))
      expect(stream.frames.find((f) => f.type === 'message')!.data).toMatchObject({ from: 'agent-f', to: 'agent-a', text: null, truncated: false })
      expect(JSON.stringify(stream.frames)).not.toContain('canary-default')
    })

    it('a disabled tenant is refused; a removed agent is no node', async () => {
      const headers = await userOf('tenant-a')
      await system(() => setTenantAgentAvailability('tenant-a', 'agent-s', false))
      expect((await api.get('/api/fleet-live', headers)).body.nodes.map((n) => n.id)).toEqual(['agent-a'])
      await system(() => updateTenant('tenant-a', { disabled: true }))
      expect((await api.get('/api/fleet-live', headers)).status).toBe(401)
    })

    const lockedOut: Array<[string, (userName: string) => Promise<unknown>]> = [
      ['its tenant is disabled', () => system(() => updateTenant('tenant-a', { disabled: true }))],
      ['its user is disabled', (name) => system(() => dbx.run('UPDATE dashboard_users SET disabled = 1 WHERE username = ?', name))],
      ['its session is revoked', (name) => system(() => dbx.run('DELETE FROM auth_sessions WHERE username = ?', name))],
    ]
    it.each(lockedOut)('an open stream ends once %s', async (_label, lockOut) => {
      const name = `user-stream-${Math.random()}`
      const stream = await api.stream('/api/fleet-live/stream', await sessionHeaders(name, 'agent', 'tenant-a'))
      const admin = await api.stream('/api/fleet-live/stream', bearer(FILE_TOKEN))
      await stream.until((f) => f.length > 0)
      expect(api.subscribers()).toBe(2)
      await lockOut(name)
      await vi.waitFor(() => expect(api.subscribers()).toBe(1), { timeout: 5000 })
      stream.close()
      admin.close()
    })
  })
}

export function fleetLiveCells(): void {
  tenantUserCells()

  describe('GET /api/fleet-live: who may read it', () => {
    const api = fleetLiveServer()
    beforeEach(seedFleet)

    const global: Array<[string, () => Promise<Record<string, string>>]> = [
      ['the file token', () => Promise.resolve(bearer(FILE_TOKEN))],
      ['a default-tenant admin token', () => token('tok-admin', 'admin', 'default')],
      ['an admin session with no tenant', () => sessionHeaders('user-global', 'admin', null)],
      ["an admin session of the 'default' tenant", () => sessionHeaders('user-default', 'admin', 'default')],
    ]
    it.each(global)('%s: 200', async (_label, make) => {
      const r = await api.get('/api/fleet-live', await make())
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(r.body.nodes.length).toBeGreaterThan(0)
    })

    const refused: Array<[string, () => Promise<Record<string, string>>]> = [
      ['a tenant admin token', () => storedToken('tok-ta', 'admin', 'tenant-a')],
      ['a tenant admin session', () => sessionHeaders('user-ta', 'admin', 'tenant-a')],
      ['a session without a tenant', () => sessionHeaders('user-nobody', 'viewer', null)],
      ['a token with a tenant user role', () => storedToken('tok-user', 'agent', 'tenant-a')],
      ['a device key', async () => bearer((await system(() => createDeviceKey('device-a'))).key)],
      ['a fleet_agent token', () => token('tok-fleet', 'fleet_agent', 'default', 'agent-f')],
    ]
    const cells = refused.flatMap(([label, make]) => (['enforce', 'shadow'] as const).map((m) => [label, m, make] as const))
    // In shadow mode the RBAC gate blocks nothing: the route's own check is what refuses.
    it.each(cells)('%s, RBAC %s: 403 and no data', async (_label, m, make) => {
      const headers = await make()
      api.setMode(m)
      for (const path of ['/api/fleet-live', '/api/v1/fleet-live', '/api/fleet-live?tenant=tenant-a', '/api/fleet-live/stream', '/api/v1/fleet-live/stream?tenant=tenant-a']) {
        const r = await api.get(path, headers)
        expect(r.status, JSON.stringify(r.body)).toBe(403)
        expect(r.body.nodes).toBeUndefined()
      }
    })

    it('no credential: 401', async () => {
      expect((await api.get('/api/fleet-live', {})).status).toBe(401)
      expect((await api.get('/api/fleet-live/stream', {})).status).toBe(401)
      expect(api.subscribers()).toBe(0)
    })
  })

  describe('GET /api/fleet-live/stream', () => {
    const api = fleetLiveServer()
    beforeEach(seedFleet)
    const admin = () => token('tok-stream', 'admin', 'default')

    it('200 as an event stream, and the first frame is the body of the snapshot route', async () => {
      const headers = await admin()
      const stream = await api.stream('/api/v1/fleet-live/stream', headers)
      expect([stream.status, stream.headers['content-type']]).toEqual([200, 'text/event-stream; charset=utf-8'])
      await stream.until((f) => f.length > 0)
      const get = await api.get('/api/fleet-live', headers)
      expect(stream.frames[0]!.type).toBe('snapshot')
      expect({ ...stream.frames[0]!.data, generatedAt: 0 }).toEqual({ ...get.body, generatedAt: 0 })
    })

    it('a tenant filtered stream carries its own tenant only; the unfiltered one carries both', async () => {
      const headers = await admin()
      const one = await api.stream('/api/fleet-live/stream?tenant=tenant-a', headers)
      const all = await api.stream('/api/fleet-live/stream', headers)
      await one.until((f) => f.length > 0)
      await all.until((f) => f.length > 0)
      await writeAfterConnect()

      const texts = (frames: OpenStream['frames']) => frames.filter((f) => f.type === 'message').map((f) => f.data.text)
      await one.until((f) => texts(f).includes('new in tenant-a') && f.some((x) => x.type === 'tool_end'))
      await all.until((f) => texts(f).length === 3 && f.filter((x) => x.type === 'tool_end').length === 2)
      expect(texts(all.frames)).toEqual(['new in tenant-b', 'x'.repeat(4000), 'new in tenant-a'])
      expect(all.frames.filter((f) => f.type === 'message').map((f) => f.data.truncated)).toEqual([false, true, false])

      expect(texts(one.frames)).toEqual(['new in tenant-a'])
      expect(one.frames.filter((f) => f.type === 'tool_end').map((f) => f.data.summary)).toEqual(['input new-a'])
      expect(JSON.stringify(one.frames.slice(1))).not.toMatch(/tenant-b|input new-b|agent-b/)
    })

    it(`number ${MAX_SUBSCRIBERS + 1} gets 429 with Retry-After; a closed client frees its place`, async () => {
      const headers = await admin()
      const streams: OpenStream[] = []
      for (let i = 0; i < MAX_SUBSCRIBERS; i++) streams.push(await api.stream('/api/fleet-live/stream', headers))
      const over = await api.stream('/api/fleet-live/stream', headers)
      expect([over.status, over.headers['retry-after'], over.body.error]).toEqual([429, '30', 'limit_exceeded'])
      streams[0]!.close()
      await vi.waitFor(() => expect(api.subscribers()).toBe(MAX_SUBSCRIBERS - 1))
      expect((await api.stream('/api/fleet-live/stream', headers)).status).toBe(200)
    })
  })

  describe('GET /api/fleet-live: what it shows', () => {
    const api = fleetLiveServer()
    beforeEach(seedFleet)
    const read = async (path = '/api/fleet-live'): Promise<FleetSnapshot> => {
      const r = await api.get(path, await sessionHeaders(`user-${Math.random()}`, 'admin', null))
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      return r.body
    }

    it('unfiltered: the whole fleet, the main agent first, every data type', async () => {
      const s = await read()
      expect(s.nodes.map((n) => n.id)).toEqual([MAIN_AGENT_ID, ...FLEET_AGENTS])
      expect(s.tenant).toBeNull()
      expect(s.edgeWindowSeconds).toBe(LIVE_EDGE_WINDOW_SECONDS)
      expect(s.tenants.map((t) => t.id)).toEqual(expect.arrayContaining(['default', 'tenant-a', 'tenant-b']))
      // blocked although twelve rows are newer than its own
      expect(nodeOf(s, 'agent-a').blackboard).toMatchObject({ status: 'blocked', summary: 'summary of agent-a', taskRef: 'ref-agent-a' })
      expect(nodeOf(s, 'agent-f').blackboard).toBeNull()
      expect(nodeOf(s, 'agent-s').approvals.map((a) => a.id).sort()).toEqual(['ap-a', 'ap-b'])
      // the newest TOOL span, whatever its tenant; the newer http span is not a tool
      expect(nodeOf(s, 'agent-s').lastTool).toMatchObject({ name: 'Bash', summary: 'input s-none', ok: true })
      // a call older than the look-back is gone
      expect(nodeOf(s, 'agent-a').lastTool).toBeNull()
      expect(edgeList(s)).toEqual(['agent-a>agent-s:3', 'agent-s>agent-b:1'])
      for (const n of s.nodes) expect(n.contextPercent).toBeNull()
    })

    it('carries no message text, pane text or approval description', async () => {
      expect(JSON.stringify(await read())).not.toMatch(/secret/)
    })

    it('?tenant= narrows the nodes and every list, the shared agent included', async () => {
      const s = await read('/api/fleet-live?tenant=tenant-a')
      expect(s.tenant).toBe('tenant-a')
      expect(s.tenants.map((t) => t.id)).toEqual(['tenant-a'])
      expect(s.nodes.map((n) => n.id)).toEqual([MAIN_AGENT_ID, 'agent-a', 'agent-s'])
      expect(nodeOf(s, MAIN_AGENT_ID).blackboard).toBeNull() // the main agent's row is the default tenant's
      expect(nodeOf(s, 'agent-s').blackboard).toBeNull() // '_multi_' names no tenant
      expect(nodeOf(s, 'agent-s').approvals.map((a) => a.id)).toEqual(['ap-a'])
      expect(nodeOf(s, 'agent-s').lastTool).toMatchObject({ name: 'Read', summary: 'input s-a', ok: false })
      expect(edgeList(s)).toEqual(['agent-a>agent-s:2'])
    })

    it('the other tenant sees its own side of the shared agent only', async () => {
      const s = await read('/api/fleet-live?tenant=tenant-b')
      expect(s.nodes.map((n) => n.id)).toEqual([MAIN_AGENT_ID, 'agent-b', 'agent-s'])
      expect(nodeOf(s, 'agent-b').blackboard).toMatchObject({ status: 'active' })
      expect(nodeOf(s, 'agent-s').approvals.map((a) => a.id)).toEqual(['ap-b'])
      expect(nodeOf(s, 'agent-s').lastTool).toMatchObject({ summary: 'input s-b' })
      expect(edgeList(s)).toEqual(['agent-s>agent-b:1'])
    })

    it('an unknown tenant shows nothing', async () => {
      const s = await read('/api/fleet-live?tenant=nowhere')
      expect(s).toMatchObject({ tenant: 'nowhere', tenants: [], nodes: [], edges: [] })
    })
  })
}
