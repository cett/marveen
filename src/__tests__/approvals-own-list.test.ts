// GET /api/approvals for a fleet_agent token lists the caller's OWN requests: the scope the server sets is the whole
// identifier, compared exactly. The `?agent=` of the owner stays a case-blind substring search. The names here contain
// one another on purpose. Runs on both engines (useTestDb, also in the PG module runs).
import { describe, it, expect, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { RouteContext } from '../web/routes/types.js'
import { createApproval, listApprovals, countApprovals } from '../db.js'
import { tryHandleApprovals } from '../web/routes/approvals.js'
import { useTestDb } from './helpers/with-test-db.js'

interface Caller { auth: RouteContext['auth']; role: RouteContext['role']; tokenAgentId?: string }
const ADMIN: Caller = { auth: { kind: 'token', tokenName: 'op' }, role: 'admin' }
const agent = (id: string | undefined): Caller => ({ auth: { kind: 'token', tokenName: 'agent-token' }, role: 'fleet_agent', tokenAgentId: id })

async function list(caller: Caller, query = '') {
  const req = new EventEmitter() as any
  req.method = 'GET'
  req.headers = {}
  setImmediate(() => req.emit('end'))
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420/api/approvals${query}`)
  const ctx = { req, res, path: url.pathname, method: 'GET', url, auth: caller.auth, role: caller.role, tokenAgentId: caller.tokenAgentId } as unknown as RouteContext
  expect(await tryHandleApprovals(ctx)).toBe(true)
  return out
}

const ids = (out: { body: any }): string[] => out.body.items.map((a: any) => a.id).sort()

useTestDb()

beforeEach(async () => {
  const seed = (id: string, agent_id: string, category = 'deploy') => createApproval({ id, agent_id, category, action_description: 'x' })
  await seed('own-1', 'agent-a')
  await seed('own-2', 'agent-a', 'cleanup')
  await seed('longer', 'agent-a-2')
  await seed('prefixed', 'sub-agent-a')
  await seed('cased', 'Agent-A')
  await seed('other', 'agent-b')
})

describe('GET /api/approvals for a fleet agent token: its own rows only', () => {
  it('lists and counts the rows of exactly its own identifier, not of a name that contains it', async () => {
    const out = await list(agent('agent-a'))
    expect(out.status).toBe(200)
    expect(ids(out)).toEqual(['own-1', 'own-2'])
    expect(out.body.total).toBe(2)
  })

  it('pages over its own rows only: the total does not grow with other names', async () => {
    const first = await list(agent('agent-a'), '?limit=1')
    const second = await list(agent('agent-a'), '?limit=1&offset=1')
    const past = await list(agent('agent-a'), '?limit=1&offset=2')
    expect([...ids(first), ...ids(second)].sort()).toEqual(['own-1', 'own-2'])
    expect([first.body.total, second.body.total, past.body.total]).toEqual([2, 2, 2])
    expect(past.body.items).toEqual([])
  })

  it('the longer name keeps its own list', async () => {
    const out = await list(agent('agent-a-2'))
    expect(ids(out)).toEqual(['longer'])
    expect(out.body.total).toBe(1)
  })

  it('asking for its own name with ?agent= gives the same rows', async () => {
    const out = await list(agent('agent-a'), '?agent=agent-a')
    expect(ids(out)).toEqual(['own-1', 'own-2'])
    expect(out.body.total).toBe(2)
  })

  it('the category filter stays a substring search inside its own rows', async () => {
    const out = await list(agent('agent-a'), '?category=PLOY')
    expect(ids(out)).toEqual(['own-1'])
    expect(out.body.total).toBe(1)
  })

  it('a token without an agent identifier lists nothing', async () => {
    for (const id of [undefined, '']) {
      const out = await list(agent(id))
      expect(out.body.items).toEqual([])
      expect(out.body.total).toBe(0)
    }
  })
})

describe('GET /api/approvals?agent= for the owner: still a case-blind substring search', () => {
  it('finds every name that contains the typed text', async () => {
    const out = await list(ADMIN, '?agent=agent-a')
    expect(ids(out)).toEqual(['cased', 'longer', 'own-1', 'own-2', 'prefixed'])
    expect(out.body.total).toBe(5)
  })
})

describe('listApprovals / countApprovals: own_agent_id', () => {
  it('narrows together with the search filter, never widens it', async () => {
    const both = { own_agent_id: 'agent-a', agent_id: 'agent' }
    expect((await listApprovals(both)).map((a) => a.id).sort()).toEqual(['own-1', 'own-2'])
    expect(await countApprovals(both)).toBe(2)
    expect(await countApprovals({ own_agent_id: 'agent-a', agent_id: 'agent-b' })).toBe(0)
  })

  it('takes % and _ as plain characters', async () => {
    expect(await countApprovals({ own_agent_id: 'agent-%' })).toBe(0)
    expect(await countApprovals({ own_agent_id: 'agent_a' })).toBe(0)
  })
})
