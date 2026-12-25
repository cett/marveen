// T4-5: shared_token_refused. After the shared dashboard token is rotated (rotate-shared, or the file
// deleted so the next start draws a fresh one), a process that still holds the old value is refused
// 401 as before; the counter now makes that straggler visible. It counts ONLY the shared token's
// revoked `dashboard` row, never an unknown bearer, never another revoked token, never a valid one.
// Real DB (migrations on a fresh test database), real recorder, real enrolment/rotation, neutral fixtures.
// PostgreSQL only (ported list): every cell reads and writes through the facade.
//
// Refusal cells run after one counted straggler (a foreign row): the refused call must leave that row unchanged.

import { describe, it, expect, beforeEach } from 'vitest'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import { useTestDb, testDdl } from './helpers/with-test-db.js'
import { enrollDashboardApiToken, insertApiToken, revokeApiToken, getApiTokenRowByHash } from '../db.js'
import {
  TOKEN_SHADOW_CATEGORIES, observeRefusedSharedToken, resetTokenShadowForTests,
} from '../web/token-shadow.js'

const { dbx } = useTestDb()

const sha = (v: string): string => createHash('sha256').update(v).digest('hex')
const NOW = Math.floor(Date.now() / 1000)

function reqWith(headers: Record<string, string>): http.IncomingMessage {
  const req = new EventEmitter() as unknown as http.IncomingMessage
  req.headers = headers
  return req
}

interface Row { day: string; category: string; method: string; route: string; caller: string; caller_source: string; client: string; target: string; count: number; last_ts: number }
// COLLATE "C": the locale of the database decides how punctuation in a route sorts, and it differs between machines.
const refusedRows = (): Promise<Row[]> =>
  dbx.all<Row>("SELECT * FROM token_usage_shadow WHERE category = 'shared_token_refused' ORDER BY route COLLATE \"C\", caller")
const refusedTotal = async (): Promise<number> => (await refusedRows()).reduce((n, r) => n + r.count, 0)

/** The rotation the straggler is left behind by: the old shared value is revoked, `current` is the live one. */
async function rotated(): Promise<void> {
  await enrollDashboardApiToken(sha('old-shared'), NOW - 100)
  await enrollDashboardApiToken(sha('current'), NOW)
}

/** One counted straggler from another caller: the foreign row every refusal cell checks against. */
async function foreignStraggler(): Promise<void> {
  await observeRefusedSharedToken(reqWith({ authorization: 'Bearer old-shared', 'x-agent-id': 'agent-b' }), 'GET', '/api/agents')
}

beforeEach(() => {
  resetTokenShadowForTests()
})

describe('shared_token_refused', () => {
  it('is a category the route accepts', () => {
    expect(TOKEN_SHADOW_CATEGORIES).toContain('shared_token_refused')
  })

  it('counts the shared token once it is rotated away, with the declared caller', async () => {
    await enrollDashboardApiToken(sha('old-shared'), NOW - 100)
    await enrollDashboardApiToken(sha('new-shared'), NOW) // the rotation: the old row is revoked
    expect((await getApiTokenRowByHash(sha('old-shared')))?.revoked_at).not.toBeNull()

    await observeRefusedSharedToken(reqWith({ authorization: 'Bearer old-shared', 'x-agent-id': 'agent-a', 'user-agent': 'curl/8' }), 'POST', '/api/v1/memories')
    expect(await refusedRows()).toEqual([
      { day: expect.any(String), category: 'shared_token_refused', method: 'POST', route: '/api/memories', caller: 'agent-a', caller_source: 'self_declared', client: 'curl', target: '', count: 1, last_ts: expect.any(Number) },
    ])
  })

  it('counts a straggler with no X-Agent-Id as nobody, and the foreign caller\'s row is unchanged', async () => {
    await rotated()
    await foreignStraggler()
    await observeRefusedSharedToken(reqWith({ authorization: 'Bearer old-shared' }), 'GET', '/api/agents')
    await observeRefusedSharedToken(reqWith({ authorization: 'Bearer old-shared' }), 'GET', '/api/agents')
    expect((await refusedRows()).map((r) => [r.caller, r.caller_source, r.count])).toEqual([
      ['', 'none', 2],
      ['agent-b', 'self_declared', 1],
    ])
  })

  it('does not count the CURRENT shared token (it is not refused)', async () => {
    await rotated()
    await foreignStraggler()
    const before = await refusedRows()
    await observeRefusedSharedToken(reqWith({ authorization: 'Bearer current' }), 'GET', '/api/agents')
    expect(await refusedRows()).toEqual(before)
    expect(await refusedTotal()).toBe(1)
  })

  it('does not count an unknown bearer, a missing bearer or a malformed header', async () => {
    await rotated()
    await foreignStraggler()
    const before = await refusedRows()
    await observeRefusedSharedToken(reqWith({ authorization: 'Bearer never-seen' }), 'GET', '/api/agents')
    await observeRefusedSharedToken(reqWith({}), 'GET', '/api/agents')
    await observeRefusedSharedToken(reqWith({ authorization: 'Basic abc' }), 'GET', '/api/agents')
    await observeRefusedSharedToken(reqWith({ authorization: 'Bearer ' }), 'GET', '/api/agents')
    expect(await refusedRows()).toEqual(before)
    expect(await refusedTotal()).toBe(1)
  })

  it('does not count another revoked token (only the shared one is the straggler we look for)', async () => {
    await rotated()
    await foreignStraggler()
    const before = await refusedRows()
    await insertApiToken({ tokenHash: sha('agent-token'), name: 'fleet_agent:agent-a', role: 'fleet_agent', tenantId: 'default', createdAt: NOW - 50, expiresAt: null, agentId: 'agent-a' })
    const row = (await getApiTokenRowByHash(sha('agent-token')))!
    await revokeApiToken(row.id, NOW)
    await observeRefusedSharedToken(reqWith({ authorization: 'Bearer agent-token', 'x-agent-id': 'agent-a' }), 'GET', '/api/agents')
    expect(await refusedRows()).toEqual(before)
    expect(await refusedTotal()).toBe(1)
  })

  it('never counts its own reading route', async () => {
    await rotated()
    await foreignStraggler()
    const before = await refusedRows()
    await observeRefusedSharedToken(reqWith({ authorization: 'Bearer old-shared' }), 'GET', '/api/v1/token-shadow')
    expect(await refusedRows()).toEqual(before)
    expect(await refusedTotal()).toBe(1)
  })

  it('never throws: a counter fault must not become a different answer than the 401', async () => {
    await rotated()
    await testDdl(dbx, 'DROP TABLE token_usage_shadow')
    await expect(observeRefusedSharedToken(reqWith({ authorization: 'Bearer old-shared' }), 'GET', '/api/agents')).resolves.toBeUndefined()
  })
})
