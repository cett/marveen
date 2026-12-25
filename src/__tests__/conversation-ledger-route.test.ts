// Route + spool tests for the conversation ledger API. Real in-memory database,
// no mocks.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'

// The ledger only belongs to a registered agent: the fixtures below use these names.
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['agent-a', 'agent-b', 'Agent-A'],
}))
import { mkdtempSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dbx } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { tryHandleConversationLedger } from '../web/routes/conversation-ledger.js'
import { flushLedgerSpool, spoolFileNameFor } from '../conversation-ledger-spool.js'
import type { RouteContext } from '../web/routes/types.js'

// A fresh database per test (useTestDb).
useTestDb()

function makeCtx(method: string, path: string, body?: unknown): { ctx: RouteContext; out: { status: number; body: any } } {
  const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  const req = new EventEmitter() as unknown as NodeJS.EventEmitter & { method: string; headers: Record<string, string> }
  req.method = method
  req.headers = {}
  setImmediate(() => {
    ;(req as NodeJS.EventEmitter).emit('data', buf)
    ;(req as NodeJS.EventEmitter).emit('end')
  })
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader(_k: string, _v: string) {},
    end(b?: string | Buffer) {
      if (!b) return
      const str = Buffer.isBuffer(b) ? b.toString('utf-8') : b
      try { out.body = JSON.parse(str) } catch { out.body = str }
    },
  }
  const url = new URL(`http://localhost:3420${path}`)
  return {
    ctx: { req, res, path: url.pathname, method, url, role: 'admin', tenantId: null } as unknown as RouteContext,
    out,
  }
}

async function call(method: string, path: string, body?: unknown) {
  const { ctx, out } = makeCtx(method, path, body)
  const handled = await tryHandleConversationLedger(ctx)
  return { handled, ...out }
}

const inbound = (over: Record<string, unknown> = {}) => ({
  agent_id: 'agent-a', chat_id: '42', direction: 'in', message_id: '100', text: 'hello', ts: '2026-10-08T10:00:00Z', created_at: 1000, ...over,
})

const countLedger = async (where = '') =>
  ((await dbx.get<{ n: number }>(`SELECT COUNT(*) AS n FROM conversation_log${where}`)) as { n: number }).n

describe('POST /api/conversation-ledger', () => {
  it('stores an inbound turn and ignores the same one a second time', async () => {
    const first = await call('POST', '/api/conversation-ledger', inbound())
    expect(first.body).toEqual({ ok: true, received: 1, inserted: 1 })
    const again = await call('POST', '/api/conversation-ledger', inbound())
    expect(again.body).toEqual({ ok: true, received: 1, inserted: 0 })
    expect(await countLedger()).toBe(1)
  })

  it('does not dedupe outbound rows without a message id', async () => {
    const out = { agent_id: 'agent-a', chat_id: '42', direction: 'out', text: 'reply', created_at: 2000 }
    await call('POST', '/api/conversation-ledger', out)
    await call('POST', '/api/conversation-ledger', out)
    expect(await countLedger(" WHERE direction = 'out'")).toBe(2)
  })

  it('fills in an ISO ts for an outbound turn that has none', async () => {
    await call('POST', '/api/conversation-ledger', { agent_id: 'agent-a', chat_id: '42', direction: 'out', text: 'r', created_at: 1_700_000_000 })
    const row = await dbx.get<{ ts: string }>("SELECT ts FROM conversation_log WHERE direction = 'out'")
    expect(row?.ts).toBe('2023-11-14T22:13:20Z')
  })

  it('accepts a batch (the spool flush) and keeps the original created_at', async () => {
    const res = await call('POST', '/api/conversation-ledger', { entries: [inbound({ message_id: '1', created_at: 500 }), inbound({ message_id: '2', created_at: 600 })] })
    expect(res.body).toMatchObject({ received: 2, inserted: 2 })
    const rows = await dbx.all<{ created_at: number }>('SELECT created_at FROM conversation_log ORDER BY id')
    expect(rows.map(r => r.created_at)).toEqual([500, 600])
  })

  it('rejects a bad entry as a whole, writing nothing', async () => {
    const res = await call('POST', '/api/conversation-ledger', { entries: [inbound(), inbound({ direction: 'sideways', message_id: '9' })] })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_value')
    expect(await countLedger()).toBe(0)
  })

  it('rejects an unparseable body and an empty batch', async () => {
    expect((await call('POST', '/api/conversation-ledger', 'not json')).status).toBe(400)
    expect((await call('POST', '/api/conversation-ledger', { entries: [] })).status).toBe(400)
  })
})

describe('GET /api/conversation-ledger/:agent/recent', () => {
  it('returns the last turns oldest-first and only for that agent', async () => {
    for (let i = 1; i <= 5; i++) await call('POST', '/api/conversation-ledger', inbound({ message_id: String(i), text: `m${i}`, created_at: 1000 + i }))
    await call('POST', '/api/conversation-ledger', inbound({ agent_id: 'agent-b', text: 'other' }))
    const res = await call('GET', '/api/conversation-ledger/agent-a/recent?limit=3')
    expect(res.body.turns.map((t: { text: string }) => t.text)).toEqual(['m3', 'm4', 'm5'])
    expect(res.body.turns[0]).toEqual({ direction: 'in', chat_id: '42', text: 'm3', ts: '2026-10-08T10:00:00Z' })
  })

  it('validates the limit', async () => {
    expect((await call('GET', '/api/conversation-ledger/agent-a/recent?limit=0')).status).toBe(400)
    expect((await call('GET', '/api/conversation-ledger/agent-a/recent?limit=9999')).status).toBe(400)
  })
})

describe('GET /api/conversation-ledger/:agent/open-question', () => {
  it('is null when nothing was asked', async () => {
    await call('POST', '/api/conversation-ledger', inbound({ agent_id: 'agent-b', message_id: '9', text: 'not for a', created_at: 1005 }))
    expect((await call('GET', '/api/conversation-ledger/agent-a/open-question')).body).toEqual({ open_question: null })
  })

  it('returns the unanswered inbound, then null once a later outbound exists', async () => {
    await call('POST', '/api/conversation-ledger', inbound({ message_id: '1', text: 'first', created_at: 1000 }))
    await call('POST', '/api/conversation-ledger', inbound({ message_id: '2', text: 'second', created_at: 1010 }))
    await call('POST', '/api/conversation-ledger', inbound({ agent_id: 'agent-b', message_id: '3', text: 'later, for b', created_at: 1015 }))
    const open = await call('GET', '/api/conversation-ledger/agent-a/open-question')
    expect(open.body.open_question).toEqual({ chat_id: '42', message_id: '2', text: 'second', ts: '2026-10-08T10:00:00Z', created_at: 1010 })
    await call('POST', '/api/conversation-ledger', { agent_id: 'agent-a', chat_id: '42', direction: 'out', message_id: '7', text: 'answer', created_at: 1020 })
    expect((await call('GET', '/api/conversation-ledger/agent-a/open-question')).body).toEqual({ open_question: null })
  })

  it('treats an outbound with the same second and a higher id as later', async () => {
    await call('POST', '/api/conversation-ledger', inbound({ created_at: 1000 }))
    await call('POST', '/api/conversation-ledger', inbound({ agent_id: 'agent-b', message_id: '5', text: 'b asks', created_at: 1001 }))
    await call('POST', '/api/conversation-ledger', { agent_id: 'agent-a', chat_id: '42', direction: 'out', text: 'a', created_at: 1000 })
    expect((await call('GET', '/api/conversation-ledger/agent-a/open-question')).body.open_question).toBeNull()
  })
})

describe('flushLedgerSpool', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ledger-spool-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('inserts valid lines, skips junk, and removes the file', async () => {
    writeFileSync(join(dir, 'agent-a.jsonl'), [
      JSON.stringify(inbound({ message_id: '1' })),
      'not json',
      JSON.stringify({ agent_id: 'agent-a', chat_id: '42', direction: 'sideways' }),
      JSON.stringify(inbound({ message_id: '2' })),
      '',
    ].join('\n'))
    expect(await flushLedgerSpool(dir)).toBe(2)
    expect(readdirSync(dir)).toEqual([])
    expect(await countLedger()).toBe(2)
  })

  it('is a no-op for a missing directory and idempotent on replays', async () => {
    expect(await flushLedgerSpool(join(dir, 'missing'))).toBe(0)
    writeFileSync(join(dir, 'agent-a.jsonl'), JSON.stringify(inbound()) + '\n')
    expect(await flushLedgerSpool(dir)).toBe(1)
    writeFileSync(join(dir, 'agent-a.jsonl'), JSON.stringify(inbound()) + '\n')
    expect(await flushLedgerSpool(dir)).toBe(0)
    expect(existsSync(join(dir, 'agent-a.jsonl'))).toBe(false)
  })

  // The flush has no token: the file name is the identity. A line that names another agent than its file is not stored (the route
  // refuses the same thing for a fleet token), and the file is still consumed so it does not come back at every boot.
  it('does not store a line that names another agent than its spool file, and keeps storing the lines that match', async () => {
    writeFileSync(join(dir, 'agent-a.jsonl'), [
      JSON.stringify(inbound({ message_id: 'own' })),
      JSON.stringify(inbound({ agent_id: 'agent-b', message_id: 'forged' })),
    ].join('\n'))
    expect(await flushLedgerSpool(dir)).toBe(1)
    expect(readdirSync(dir)).toEqual([])
    const ids = (await dbx.all<{ message_id: string }>('SELECT message_id FROM conversation_log ORDER BY id')).map((r) => r.message_id)
    expect(ids).toEqual(['own'])
  })

  // The hook keeps the letter case of the agent id in the file name (ledger_lib.py `_spool_path`), so the spool file of a mixed-case
  // agent id is named in that case and its own lines are ACCEPTED and stored. A flush that lower-cased the name it expects would
  // refuse every turn of such an agent.
  it('an agent id with capital letters, in the file name the hook writes, is accepted and stored', async () => {
    expect(spoolFileNameFor('Agent-A')).toBe('Agent-A.jsonl')
    writeFileSync(join(dir, 'Agent-A.jsonl'), JSON.stringify(inbound({ agent_id: 'Agent-A', message_id: 'mixed-case' })))
    expect(await flushLedgerSpool(dir)).toBe(1)
    expect(readdirSync(dir)).toEqual([])
    const row = await dbx.get<{ agent_id: string; message_id: string }>('SELECT agent_id, message_id FROM conversation_log')
    expect(row).toEqual({ agent_id: 'Agent-A', message_id: 'mixed-case' })
  })

  // The name is compared exactly: a file or a line that differs from the agent only by letter case is a mismatch too (a
  // case-folded comparison would let `Agent-A.jsonl` carry the turns of `agent-a`, or the reverse).
  it('a spool file name that differs from the agent only by letter case does not carry its lines, in either direction', async () => {
    // one flush per file: a case-insensitive file system (the default on macOS) would make the two names ONE file
    writeFileSync(join(dir, 'Agent-A.jsonl'), JSON.stringify(inbound({ message_id: 'upper-file' })))
    expect(await flushLedgerSpool(dir)).toBe(0)
    writeFileSync(join(dir, 'agent-a.jsonl'), [
      JSON.stringify(inbound({ message_id: 'own' })),
      JSON.stringify(inbound({ agent_id: 'Agent-A', message_id: 'upper-line' })),
    ].join('\n'))
    expect(await flushLedgerSpool(dir)).toBe(1)
    expect(readdirSync(dir)).toEqual([])
    const ids = (await dbx.all<{ message_id: string }>('SELECT message_id FROM conversation_log ORDER BY id')).map((r) => r.message_id)
    expect(ids).toEqual(['own'])
    expect(spoolFileNameFor('Agent-A')).toBe('Agent-A.jsonl')
  })

  it('the file name is the hook\'s: every character that is not a letter, a digit, - or _ becomes _ (an agent id with a dot or a space)', () => {
    expect(spoolFileNameFor('agent-a')).toBe('agent-a.jsonl')
    expect(spoolFileNameFor('agent.b c')).toBe('agent_b_c.jsonl')
    expect(spoolFileNameFor('../x')).toBe('___x.jsonl')
  })
})
