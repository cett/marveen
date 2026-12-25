// Tenant handling of the conversation ledger: the server-side tenant stamp from the chat binding, the shared-agent
// read rules and the registered-agent check. The test database of useTestDb (SQLite, or PostgreSQL in the PG run).
// The 0075 SQLite backfill is not here: it upgrades the rows of an existing SQLite install, and the PostgreSQL baseline
// creates the table fresh, so there is no legacy row for it to act on.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import {
  createTenant, updateTenant, setTenantAgentAvailability, setChannelBinding, logLedgerTurn, recentLedgerTurns, openLedgerQuestion, isSharedLedgerAgent, dbx,
} from '../db.js'
import { tryHandleConversationLedger } from '../web/routes/conversation-ledger.js'
import type { RouteContext } from '../web/routes/types.js'
import { useTestDb } from './helpers/with-test-db.js'

vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['solo', 'shared'],
}))

const tenantOf = async (messageId: string) =>
  ((await dbx.get('SELECT tenant_id FROM conversation_log WHERE message_id = ?', messageId)) as { tenant_id: string | null }).tenant_id

useTestDb()

beforeEach(async () => {
  await createTenant('acme', 'Acme')
  await createTenant('beta', 'Beta')
  await setTenantAgentAvailability('acme', 'shared', true)
  await setTenantAgentAvailability('beta', 'shared', true)
  await setTenantAgentAvailability('acme', 'solo', true)
})

function turn(over: Record<string, unknown>) {
  return { agent_id: 'solo', chat_id: '1', direction: 'in', message_id: 'm', text: 't', created_at: 1000, ...over } as Parameters<typeof logLedgerTurn>[0]
}

describe('server-side tenant stamp from the chat binding', () => {
  it('stamps the tenant bound to the chat, for inbound and outbound alike', async () => {
    await setChannelBinding('shared', 'telegram', '555', 'acme', 'test')
    await setChannelBinding('shared', 'telegram', '666', 'beta', 'test')
    await logLedgerTurn(turn({ agent_id: 'shared', chat_id: '555', message_id: 'in1' }))
    await logLedgerTurn(turn({ agent_id: 'shared', chat_id: '666', direction: 'out', message_id: 'out1' }))
    expect(await tenantOf('in1')).toBe('acme')
    expect(await tenantOf('out1')).toBe('beta')
  })

  it('leaves an unbound chat NULL (unknown), not default', async () => {
    await logLedgerTurn(turn({ agent_id: 'shared', chat_id: '777', message_id: 'unbound' }))
    expect(await tenantOf('unbound')).toBeNull()
  })

  it('ignores a stale agent_tenant_context: the binding of THIS chat decides', async () => {
    await setChannelBinding('shared', 'telegram', '555', 'acme', 'test')
    await dbx.run("INSERT INTO agent_tenant_context (agent_id, tenant_id, status) VALUES ('shared', 'beta', 'bound')")
    await logLedgerTurn(turn({ agent_id: 'shared', chat_id: '555', message_id: 'x' }))
    expect(await tenantOf('x')).toBe('acme')
  })

  it('does not take the binding of another agent for the same chat id', async () => {
    await setChannelBinding('solo', 'telegram', '555', 'acme', 'test')
    await logLedgerTurn(turn({ agent_id: 'shared', chat_id: '555', message_id: 'y' }))
    expect(await tenantOf('y')).toBeNull()
  })
})

describe('a coordinator enabled for a second tenant is shared (main agent + availability)', () => {
  beforeEach(async () => {
    await updateTenant('acme', { main_agent_id: 'coord' })      // coord coordinates acme ...
    await setTenantAgentAvailability('beta', 'coord', true)       // ... and is enabled for beta: ONE availability row
    await setChannelBinding('coord', 'telegram', 'A', 'acme', 'test')
    await setChannelBinding('coord', 'telegram', 'B', 'beta', 'test')
    await logLedgerTurn(turn({ agent_id: 'coord', chat_id: 'A', message_id: 'a1', text: 'acme question', created_at: 1000 }))
    await logLedgerTurn(turn({ agent_id: 'coord', chat_id: 'B', message_id: 'b1', text: 'beta question', created_at: 1010 }))
  })
  const ctxFor = async (tenant: string) =>
    dbx.run(`INSERT INTO agent_tenant_context (agent_id, tenant_id, status, updated_at) VALUES ('coord', ?, 'bound', ?)
      ON CONFLICT (agent_id) DO UPDATE SET tenant_id = excluded.tenant_id, status = excluded.status, updated_at = excluded.updated_at`, tenant, Math.floor(Date.now() / 1000))

  it('is shared although it has a single availability row', async () => {
    expect(await isSharedLedgerAgent('coord')).toBe(true)
    expect(await isSharedLedgerAgent('solo')).toBe(false)
  })

  it('replay is empty: the acme coordinator never replays beta turns (and vice versa)', async () => {
    expect(await recentLedgerTurns('coord')).toEqual([])
  })

  it('open question comes only from the serving tenant, null without a context', async () => {
    expect(await openLedgerQuestion('coord')).toBeNull()
    await ctxFor('acme')
    expect((await openLedgerQuestion('coord'))?.text).toBe('acme question')
    await ctxFor('beta')
    expect((await openLedgerQuestion('coord'))?.text).toBe('beta question')
  })

  it('a coordinator of one tenant with no other tenant is not shared', async () => {
    await updateTenant('acme', { main_agent_id: 'lonely' })
    expect(await isSharedLedgerAgent('lonely')).toBe(false)
  })
})

describe('read rules', () => {
  async function seedBothTenants() {
    await setChannelBinding('shared', 'telegram', 'A', 'acme', 'test')
    await setChannelBinding('shared', 'telegram', 'B', 'beta', 'test')
    await logLedgerTurn(turn({ agent_id: 'shared', chat_id: 'A', message_id: 'a1', text: 'acme question', created_at: 1000 }))
    await logLedgerTurn(turn({ agent_id: 'shared', chat_id: 'B', message_id: 'b1', text: 'beta question', created_at: 1010 }))
  }
  const setContext = async (tenant: string, status = 'bound', ageSeconds = 0) =>
    dbx.run(`INSERT INTO agent_tenant_context (agent_id, tenant_id, status, updated_at) VALUES ('shared', ?, ?, ?)
      ON CONFLICT (agent_id) DO UPDATE SET tenant_id = excluded.tenant_id, status = excluded.status, updated_at = excluded.updated_at`, tenant, status, Math.floor(Date.now() / 1000) - ageSeconds)

  it('replay of a shared agent is EMPTY: the tenant B session never gets tenant A turns', async () => {
    await seedBothTenants()
    expect(await recentLedgerTurns('shared')).toEqual([])
  })

  it('replay of a not-shared agent is unchanged', async () => {
    await logLedgerTurn(turn({ agent_id: 'solo', message_id: 's1', text: 'one', created_at: 1000 }))
    await logLedgerTurn(turn({ agent_id: 'solo', message_id: 's2', text: 'two', created_at: 1001 }))
    expect((await recentLedgerTurns('solo')).map(t => t.text)).toEqual(['one', 'two'])
  })

  // The same SQL runs on both engines (on PostgreSQL the ledger-read system context lifts the tenant policy, on SQLite there is none), so
  // the narrowing of a NON-shared agent is pinned here as well as in pg/rls-ledger-and-desired-agents.pg.test.ts.
  async function seedSoloAcrossTenants() {
    await setChannelBinding('solo', 'telegram', 'B', 'beta', 'test') // solo serves acme only; chat B is bound to beta
    await setChannelBinding('solo', 'telegram', 'A', 'acme', 'test')
    await logLedgerTurn(turn({ agent_id: 'solo', chat_id: 'U', message_id: 'u1', text: 'unbound question', created_at: 1000 }))
    await logLedgerTurn(turn({ agent_id: 'solo', chat_id: 'A', message_id: 'a1', text: 'acme question', created_at: 1001 }))
    await logLedgerTurn(turn({ agent_id: 'solo', chat_id: 'B', message_id: 'b1', text: 'beta question', created_at: 1002 }))
  }

  it('replay of a not-shared agent has its unbound and served-tenant turns, not the turns of a tenant it does not serve', async () => {
    await seedSoloAcrossTenants()
    expect((await recentLedgerTurns('solo')).map(t => t.text)).toEqual(['unbound question', 'acme question'])
  })

  it('open question of a not-shared agent: a newer inbound of another tenant does not answer, and a later outbound of it does not close', async () => {
    await seedSoloAcrossTenants()
    expect((await openLedgerQuestion('solo'))?.text).toBe('acme question')
    await logLedgerTurn(turn({ agent_id: 'solo', chat_id: 'B', message_id: 'b2', direction: 'out', text: 'beta answer', created_at: 1100 }))
    expect((await openLedgerQuestion('solo'))?.text).toBe('acme question')
    await logLedgerTurn(turn({ agent_id: 'solo', chat_id: 'A', message_id: 'a2', direction: 'out', text: 'acme answer', created_at: 1101 }))
    expect(await openLedgerQuestion('solo')).toBeNull()
  })

  it('an agent that serves no tenant reads its unbound chats only', async () => {
    await setChannelBinding('nobody', 'telegram', 'A', 'acme', 'test')
    await logLedgerTurn(turn({ agent_id: 'nobody', chat_id: 'U', message_id: 'n1', text: 'unbound', created_at: 1000 }))
    await logLedgerTurn(turn({ agent_id: 'nobody', chat_id: 'A', message_id: 'n2', text: 'stamped', created_at: 1001 }))
    expect((await recentLedgerTurns('nobody')).map(t => t.text)).toEqual(['unbound'])
    expect((await openLedgerQuestion('nobody'))?.text).toBe('unbound')
  })

  it('open question of a shared agent comes only from the tenant it is serving now', async () => {
    await seedBothTenants()
    await setContext('acme')
    expect((await openLedgerQuestion('shared'))?.text).toBe('acme question')
    await setContext('beta')
    expect((await openLedgerQuestion('shared'))?.text).toBe('beta question')
  })

  it('an answer in the OTHER tenant does not close this tenant\'s question', async () => {
    await seedBothTenants()
    await logLedgerTurn(turn({ agent_id: 'shared', chat_id: 'B', direction: 'out', message_id: 'o1', text: 'beta answer', created_at: 1020 }))
    await setContext('acme')
    expect((await openLedgerQuestion('shared'))?.text).toBe('acme question')
    await setContext('beta')
    expect(await openLedgerQuestion('shared')).toBeNull()
  })

  it('no context, a stale one, an unknown/conflict one, or a tenant the agent no longer serves: null', async () => {
    await seedBothTenants()
    expect(await openLedgerQuestion('shared')).toBeNull()                 // no row
    await setContext('acme', 'bound', 50 * 3600)
    expect(await openLedgerQuestion('shared')).toBeNull()                 // stale
    await setContext('acme', 'unknown')
    expect(await openLedgerQuestion('shared')).toBeNull()
    await setContext('acme', 'conflict')
    expect(await openLedgerQuestion('shared')).toBeNull()
    await createTenant('gamma', 'Gamma')
    await setTenantAgentAvailability('gamma', 'shared', true)
    await setTenantAgentAvailability('acme', 'shared', false)             // still shared (beta + gamma), acme dropped
    await setContext('acme')
    expect(await openLedgerQuestion('shared')).toBeNull()                 // a context for a tenant it no longer serves
  })

  it('NULL-tenant rows are invisible to a shared agent', async () => {
    await logLedgerTurn(turn({ agent_id: 'shared', chat_id: 'nobound', message_id: 'n1', text: 'unresolved' }))
    await setContext('acme')
    expect(await openLedgerQuestion('shared')).toBeNull()
  })

  it('open question of a not-shared agent is unchanged (no context needed)', async () => {
    await logLedgerTurn(turn({ agent_id: 'solo', message_id: 's1', text: 'open one' }))
    expect((await openLedgerQuestion('solo'))?.text).toBe('open one')
  })
})

describe('registered agents only', () => {
  async function call(method: string, path: string, body?: unknown) {
    const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))
    // a real stream: the handler reads the body after its own awaits, as on PostgreSQL
    const req = Readable.from(buf.length ? [buf] : []) as unknown as Readable & { method: string; headers: Record<string, string> }
    req.method = method
    req.headers = {}
    const out = { status: 200, body: null as any }
    const res = {
      writeHead(s: number) { out.status = s },
      setHeader() {},
      end(b?: string | Buffer) { if (b) out.body = JSON.parse(Buffer.isBuffer(b) ? b.toString() : b) },
    }
    const url = new URL(`http://localhost:3420${path}`)
    await tryHandleConversationLedger({ req, res, path: url.pathname, method, url, role: 'admin', tenantId: null } as unknown as RouteContext)
    return out
  }
  const entry = (agent: string) => ({ agent_id: agent, chat_id: '1', direction: 'in', message_id: 'z', text: 't' })

  it('rejects an unknown agent_id on write, recent and open-question', async () => {
    expect((await call('POST', '/api/conversation-ledger', entry('scripts'))).status).toBe(400)
    expect((await call('GET', '/api/conversation-ledger/scripts/recent')).status).toBe(400)
    expect((await call('GET', '/api/conversation-ledger/pg-prep-handoff/open-question')).status).toBe(400)
    expect(((await dbx.get('SELECT COUNT(*) AS n FROM conversation_log')) as { n: number }).n).toBe(0)
  })

  it('rejects a whole batch when one entry names an unknown agent', async () => {
    const res = await call('POST', '/api/conversation-ledger', { entries: [entry('solo'), entry('verify-716')] })
    expect(res.status).toBe(400)
    expect(((await dbx.get('SELECT COUNT(*) AS n FROM conversation_log')) as { n: number }).n).toBe(0)
  })

  it('accepts a registered agent', async () => {
    expect((await call('POST', '/api/conversation-ledger', entry('solo'))).status).toBe(200)
  })
})
