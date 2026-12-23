// The fleet live view against real PostgreSQL with forced row-level security, the backend booted as the APP role: the
// shared cells (the PG twin of the two new queries of src/db/fleet-live.ts), and what the policies add.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../web/agent-config.js')>()
  return {
    ...actual,
    listAgentNames: () => ['agent-a', 'agent-b', 'agent-f', 'agent-s'],
    readAgentDisplayName: (name: string) => name,
  }
})

import { MAIN_AGENT_ID } from '../../config.js'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import {
  bearer, FILE_TOKEN, fleetLiveCells, fleetLiveServer, seedFleet, sessionHeaders, token, writeAfterConnect,
} from '../helpers/fleet-live-cells.js'

let db: PgTestDb | undefined
beforeEach(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})

// Registered before the cells: after-hooks run in reverse order, so the server of the cells is closed first.
afterEach(async () => {
  setBackend(null)
  await db?.close()
  db = undefined
})

fleetLiveCells()

// A global admin of the 'default' tenant runs as that tenant, so the policies would cut its picture to one tenant. The
// route lifts a person and an operator or shared token into its named system read; a token bound to an agent it does not.
describe('row-level security under the route', () => {
  const api = fleetLiveServer()
  beforeEach(seedFleet)

  const lifted: Array<[string, () => Promise<Record<string, string>>]> = [
    ['the default operator token', () => token('tok-op', 'admin', 'default')],
    ['the file token', () => Promise.resolve(bearer(FILE_TOKEN))],
    ["an admin session of the 'default' tenant", () => sessionHeaders('user-default', 'admin', 'default')],
  ]
  it.each(lifted)('%s sees the other tenants, and the filter still narrows', async (_label, make) => {
    const headers = await make()
    const all = await api.get('/api/fleet-live', headers)
    expect(all.status, JSON.stringify(all.body)).toBe(200)
    expect(JSON.stringify(all.body)).toContain('summary of agent-b')
    expect(JSON.stringify(all.body)).toContain('ap-b')
    expect(all.body.tenants.map((t) => t.id)).toEqual(expect.arrayContaining(['tenant-a', 'tenant-b']))
    expect(all.body.edges.map((e) => `${e.from}>${e.to}`)).toContain('agent-s>agent-b')

    const one = await api.get('/api/fleet-live?tenant=tenant-a', headers)
    expect(one.body.nodes.map((n) => n.id)).toContain('agent-a')
    expect(JSON.stringify(one.body)).not.toMatch(/summary of agent-b|ap-b|input s-b|input s-none/)
  })

  const agentBound = () => token('tok-main', 'admin', 'default', MAIN_AGENT_ID)
  const assertDefaultOnly = (body: unknown) => {
    expect(JSON.stringify(body)).not.toMatch(/summary of agent-[abs]|ap-a|ap-b|input s-|tenant-[ab]/)
    expect((body as { edges: unknown[] }).edges).toEqual([])
  }

  it("the main agent's token stays at its own tenant: no other tenant's row", async () => {
    const r = await api.get('/api/fleet-live', await agentBound())
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    assertDefaultOnly(r.body)
    // the default tenant's own rows are there, so the cell is not passing on an empty answer
    expect(JSON.stringify(r.body)).toContain(`summary of ${MAIN_AGENT_ID}`)
  })

  // Under the policies this caller does not see the other tenants' availability rows, so a membership read in its own
  // context would put agent-a, agent-b and agent-s into the default cluster.
  it('an agent token gets no node of an agent that belongs only to another tenant, filtered or not', async () => {
    const agent = await agentBound()
    for (const path of ['/api/fleet-live', '/api/fleet-live?tenant=default']) {
      const r = await api.get(path, agent)
      expect(r.body.nodes.map((n) => n.id), path).toEqual([MAIN_AGENT_ID, 'agent-f'])
      expect(r.body.tenants.map((t) => t.id), path).toEqual(['default'])
    }
    const other = await api.get('/api/fleet-live?tenant=tenant-a', agent)
    expect(other.status).toBe(200)
    expect(other.body).toMatchObject({ nodes: [], tenants: [], edges: [] })
  })

  it('the stream of an agent token stays confined, beside an operator stream that sees the same rows', async () => {
    const agent = await api.stream('/api/fleet-live/stream', await agentBound())
    const operator = await api.stream('/api/fleet-live/stream', await token('tok-op', 'admin', 'default'))
    await agent.until((f) => f.length > 0)
    await operator.until((f) => f.length > 0)
    await writeAfterConnect()
    await operator.until((f) => f.filter((x) => x.type === 'message').length === 3 && f.some((x) => x.type === 'tool_end'))
    expect(agent.frames.filter((f) => f.type !== 'ping').map((f) => f.type)).toEqual(['snapshot'])
    expect(agent.frames[0]!.data.nodes.map((n: { id: string }) => n.id)).toEqual([MAIN_AGENT_ID, 'agent-f'])
    expect(JSON.stringify(agent.frames)).not.toMatch(/new in tenant|input new-/)
  })

  it('the message counts of the lifted read are not served to the agent token, nor the other way round', async () => {
    const operator = await token('tok-op', 'admin', 'default')
    const agent = await agentBound()
    expect((await api.get('/api/fleet-live', operator)).body.edges.length).toBeGreaterThan(0)
    assertDefaultOnly((await api.get('/api/fleet-live', agent)).body)
    expect((await api.get('/api/fleet-live', operator)).body.edges.length).toBeGreaterThan(0)
  })
})
