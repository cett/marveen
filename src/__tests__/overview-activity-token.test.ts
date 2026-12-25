// GET /api/overview `activity` is a digest of what the agents of a tenant did in the last hours: memory text, message text
// and approval descriptions. A fleet_agent token gets an empty list and the three queries behind it do not run; it reads
// its own rows on their own routes. The owner (admin) and a tenant user of the dashboard keep the feed. Each caller runs
// in the context the web server gives it (runAsRequest), so the app-role run applies the policies of that caller.
//
// Privacy: neutral fixtures only.
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgentMessage, createApproval, saveAgentMemory } from '../db.js'
import { requestAgentId, runAsRequest } from '../db/background-jobs.js'
import type { RouteContext } from '../web/routes/types.js'
import { useTestDb } from './helpers/with-test-db.js'

const feedReads = vi.hoisted(() => [] as string[])
vi.mock('../db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db.js')>()
  return {
    ...actual,
    listOverviewRecentMemories: (...args: Parameters<typeof actual.listOverviewRecentMemories>) => {
      feedReads.push('memories')
      return actual.listOverviewRecentMemories(...args)
    },
    listOverviewRecentMessages: (...args: Parameters<typeof actual.listOverviewRecentMessages>) => {
      feedReads.push('messages')
      return actual.listOverviewRecentMessages(...args)
    },
    listOverviewRecentApprovals: (...args: Parameters<typeof actual.listOverviewRecentApprovals>) => {
      feedReads.push('approvals')
      return actual.listOverviewRecentApprovals(...args)
    },
  }
})
vi.mock('../web/agent-config.js', () => ({
  agentDir: () => '/nonexistent/agent',
  agentConfigRoot: () => '/nonexistent',
  listAgentNames: () => [],
  readAgentDisplayName: (name: string) => name,
}))
vi.mock('../web/agent-process.js', () => ({ isAgentRunning: () => false }))
vi.mock('../web/agent-team.js', () => ({ readAgentTeam: () => ({ role: 'agent' }) }))
vi.mock('../web/user-turn-counter.js', () => ({ countUserTurns: () => Promise.resolve(0) }))

const { tryHandleOverview } = await import('../web/routes/overview.js')

interface Caller { role: NonNullable<RouteContext['role']>; tenantId: string | null; tokenAgentId?: string }
const ADMIN: Caller = { role: 'admin', tenantId: null }
const TENANT_USER: Caller = { role: 'agent', tenantId: 'default' }
const agentToken = (id: string): Caller => ({ role: 'fleet_agent', tenantId: 'default', tokenAgentId: id })

type FeedEntry = { icon: string; text: string; agent: string }

async function overview(caller: Caller, path = '/api/overview'): Promise<{ status: number; raw: string; body: Record<string, any> }> {
  const req = new EventEmitter() as any
  req.method = 'GET'
  req.headers = {}
  const out = { status: 200, raw: '', body: {} as Record<string, any> }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) {
      if (!b) return
      out.raw = b.toString()
      out.body = JSON.parse(out.raw)
    },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = {
    req, res, path: url.pathname, method: 'GET', url,
    role: caller.role, tenantId: caller.tenantId, tokenAgentId: caller.tokenAgentId,
  } as unknown as RouteContext
  const handled = await runAsRequest(
    { authenticated: true, role: caller.role, agentId: requestAgentId(caller.role, caller.tokenAgentId), tenantId: caller.tenantId },
    () => tryHandleOverview(ctx),
  )
  expect(handled).toBe(true)
  return out
}

const feed = (body: Record<string, any>): string[] =>
  (body.activity as FeedEntry[]).map((e) => `${e.icon}:${e.agent}`).sort()

const EVERYTHING = ['approval:agent-b', 'delegate:agent-b', 'memory:agent-b']
const MARKERS = ['zebra-memory', 'zebra-message', 'zebra-approval']

useTestDb()

beforeEach(async () => {
  await saveAgentMemory('agent-b', 'zebra-memory text', 'warm')
  await createAgentMessage('agent-b', 'agent-c', 'zebra-message text')
  await createApproval({ id: 'appr-b', agent_id: 'agent-b', category: 'deploy', action_description: 'zebra-approval text' })
  feedReads.length = 0
})

describe('GET /api/overview activity for a fleet agent token', () => {
  it('is empty: nothing of another agent reaches the response, and the feed queries do not run', async () => {
    const out = await overview(agentToken('agent-a'))
    expect(out.status).toBe(200)
    expect(out.body.activity).toEqual([])
    for (const marker of MARKERS) expect(out.raw).not.toContain(marker)
    expect(feedReads).toEqual([])
  })

  it('stays empty for the agent the rows belong to, and with a ?tenant= in the query', async () => {
    for (const out of [
      await overview(agentToken('agent-b')),
      await overview(agentToken('agent-a'), '/api/overview?tenant=default'),
    ]) {
      expect(out.body.activity).toEqual([])
      for (const marker of MARKERS) expect(out.raw).not.toContain(marker)
    }
    expect(feedReads).toEqual([])
  })

  it('keeps the rest of the non-admin response', async () => {
    const out = await overview(agentToken('agent-a'))
    expect(Object.keys(out.body).sort()).toEqual(['activity', 'memories', 'unreadMessages'])
    expect(out.body.memories.count).toBe(1)
    expect(out.body.unreadMessages).toBe(1)
  })
})

describe('GET /api/overview activity for the other callers', () => {
  it('the owner sees every entry', async () => {
    const out = await overview(ADMIN)
    expect(feed(out.body)).toEqual(EVERYTHING)
    for (const marker of MARKERS) expect(out.raw).toContain(marker)
    expect(feedReads.sort()).toEqual(['approvals', 'memories', 'messages'])
  })

  it('a tenant user of the dashboard sees every entry of the tenant', async () => {
    const out = await overview(TENANT_USER)
    expect(feed(out.body)).toEqual(EVERYTHING)
    for (const marker of MARKERS) expect(out.raw).toContain(marker)
  })
})
