// The approval is used up EXACTLY once under concurrent callers, whichever door they use, and the statements of a
// transaction body run on the tx handle (not on the facade): on a pooled backend a facade statement would run OUTSIDE
// the transaction, on SQLite it only joins it by accident (one connection).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { dbx, createApproval, resolveApproval, consumeApproval, claimApproval, createApprovalOnce } from '../db.js'
import { useTestDb, testDbMode } from './helpers/with-test-db.js'
import { interleave } from './helpers/interleave.js'
import { asAdmin, seedRun } from './helpers/as-admin.js'

useTestDb()
beforeEach(async () => {
  await dbx.run('DELETE FROM approval_events')
  await dbx.run('DELETE FROM approvals')
})

afterEach(() => { vi.restoreAllMocks() })

const HASH = 'a'.repeat(64)
const WINDOW = 1800
const NOW = 2_000_000_000
let seq = 0

async function approved(): Promise<string> {
  const id = `qa-${++seq}`
  await createApproval({ id, agent_id: 'agent-a', category: 'email_send', action_description: 'x', tenant_id: 'default', human_only: true, content_hash: HASH })
  expect(await asAdmin(() => resolveApproval(id, 'approved', 'human:session:owner', null, 'dashboard_session'))).toBe(true)
  await seedRun('UPDATE approvals SET resolved_at = ? WHERE id = ?', NOW - 10, id)
  return id
}

const p = { content_hash: HASH, principal: 'agent-a', tenant_id: 'default', window_s: WINDOW, now: NOW }
const N = 8

// Which caller won is decided by the commit order, which these cells do not pin: the winner is READ from the results, and every
// other fact (the stored row, the journal row, the answer given to each loser) must name that same winner.
const winnerOf = (out: Array<{ ok: boolean; replayed?: boolean }>): number => out.findIndex((o) => o.ok && !o.replayed)

describe('concurrent consumption: exactly one winner', () => {
  it('consume by id with distinct refs: one ok, the rest refused', async () => {
    const id = await approved()
    const refs = Array.from({ length: N }, (_, i) => `r-${i}`)
    const out = await Promise.all(refs.map((ref) => consumeApproval({ ...p, id, ref })))
    expect(out.filter((o) => o.ok && !o.replayed)).toHaveLength(1)
    expect(out.filter((o) => !o.ok)).toHaveLength(N - 1)
    expect(await dbx.get("SELECT COUNT(*) AS n FROM approval_events WHERE event = 'consumed'")).toEqual({ n: 1 })
    const w = winnerOf(out)
    expect(w).toBeGreaterThanOrEqual(0)
    expect(out[w]).toMatchObject({ ok: true, replayed: false, approval: { id, consumed_ref: refs[w] } })
    expect(await dbx.get('SELECT consumed_ref FROM approvals WHERE id = ?', id)).toEqual({ consumed_ref: refs[w] })
    expect(await dbx.get("SELECT ref FROM approval_events WHERE event = 'consumed'")).toEqual({ ref: refs[w] })
    for (const [i, o] of out.entries()) if (i !== w) expect(o).toMatchObject({ ok: false, reason: 'already_consumed', approval: { id, consumed_ref: refs[w] } })
  })

  it('consume by id with the SAME ref: one consumed, the rest replayed', async () => {
    const id = await approved()
    const out = await Promise.all(Array.from({ length: N }, () => consumeApproval({ ...p, id, ref: 'same' })))
    expect(out.every((o) => o.ok)).toBe(true)
    expect(out.filter((o) => o.ok && !o.replayed)).toHaveLength(1)
    expect(await dbx.get("SELECT COUNT(*) AS n FROM approval_events WHERE event = 'consumed'")).toEqual({ n: 1 })
    // every answer, the replays too, names the one row the one consume used up
    for (const o of out) expect(o).toMatchObject({ ok: true, approval: { id, consumed_ref: 'same' } })
    expect(await dbx.get('SELECT consumed_ref FROM approvals WHERE id = ?', id)).toEqual({ consumed_ref: 'same' })
    expect(await dbx.get("SELECT ref FROM approval_events WHERE event = 'consumed'")).toEqual({ ref: 'same' })
  })

  it('claim by hash with distinct refs: one ok', async () => {
    const id = await approved()
    const refs = Array.from({ length: N }, (_, i) => `c-${i}`)
    const out = await Promise.all(refs.map((ref) => claimApproval({ ...p, category: 'email_send', ref })))
    expect(out.filter((o) => o.ok && !o.replayed)).toHaveLength(1)
    expect(out.filter((o) => !o.ok)).toHaveLength(N - 1)
    const w = winnerOf(out)
    expect(w).toBeGreaterThanOrEqual(0)
    expect(out[w]).toMatchObject({ ok: true, replayed: false, approval: { id, consumed_ref: refs[w] } })
    expect(await dbx.get('SELECT consumed_ref FROM approvals WHERE id = ?', id)).toEqual({ consumed_ref: refs[w] })
    expect(await dbx.get("SELECT ref FROM approval_events WHERE event = 'consumed'")).toEqual({ ref: refs[w] })
    for (const [i, o] of out.entries()) if (i !== w) expect(o).toMatchObject({ ok: false, reason: 'already_consumed', approval: { id, consumed_ref: refs[w] } })
  })

  it('claim by hash with the SAME ref: one consumed, the rest replayed', async () => {
    const id = await approved()
    const out = await Promise.all(Array.from({ length: N }, () => claimApproval({ ...p, category: 'email_send', ref: 'same-claim' })))
    expect(out.every((o) => o.ok)).toBe(true)
    expect(out.filter((o) => o.ok && !o.replayed)).toHaveLength(1)
    // every answer, the replays too, names the one row the one claim used up
    for (const o of out) expect(o).toMatchObject({ ok: true, approval: { id, consumed_ref: 'same-claim' } })
    expect(await dbx.get("SELECT COUNT(*) AS n FROM approval_events WHERE event = 'consumed'")).toEqual({ n: 1 })
    expect(await dbx.get('SELECT consumed_ref FROM approvals WHERE id = ?', id)).toEqual({ consumed_ref: 'same-claim' })
  })

  it('consume by id and claim by hash racing for the same row: one winner over both doors', async () => {
    const id = await approved()
    const refs = [
      ...Array.from({ length: 4 }, (_, i) => `i-${i}`),
      ...Array.from({ length: 4 }, (_, i) => `h-${i}`),
    ]
    const jobs = refs.map((ref) => (ref.startsWith('i-') ? consumeApproval({ ...p, id, ref }) : claimApproval({ ...p, category: 'email_send', ref })))
    const out = await Promise.all(jobs)
    expect(out.filter((o) => o.ok && !o.replayed)).toHaveLength(1)
    const w = winnerOf(out)
    expect(w).toBeGreaterThanOrEqual(0)
    expect(out[w]).toMatchObject({ ok: true, replayed: false, approval: { id, consumed_ref: refs[w] } })
    expect(await dbx.get('SELECT consumed_ref FROM approvals WHERE id = ?', id)).toEqual({ consumed_ref: refs[w] })
    expect(await dbx.get("SELECT COUNT(*) AS n FROM approval_events WHERE event = 'consumed'")).toEqual({ n: 1 })
    expect(await dbx.get("SELECT ref FROM approval_events WHERE event = 'consumed'")).toEqual({ ref: refs[w] })
    for (const [i, o] of out.entries()) if (i !== w) expect(o).toMatchObject({ ok: false, reason: 'already_consumed', approval: { id, consumed_ref: refs[w] } })
  })

  it('send mode: one gate reservation, several senders racing to adopt it: exactly one adopts', async () => {
    const id = await approved()
    const gate = await claimApproval({ ...p, category: 'email_send', ref: 'gate-send-1' })
    expect(gate.ok).toBe(true)
    const refs = Array.from({ length: 6 }, (_, i) => `snd-${i}`)
    const out = await Promise.all(refs.map((ref) => claimApproval({ ...p, category: 'email_send', mode: 'send', ref })))
    expect(out.filter((o) => o.ok && !o.replayed)).toHaveLength(1)
    expect(await dbx.get('SELECT COUNT(*) AS n FROM approvals WHERE used_at IS NOT NULL')).toEqual({ n: 1 })
    const w = winnerOf(out)
    expect(w).toBeGreaterThanOrEqual(0)
    expect(out[w]).toMatchObject({ ok: true, replayed: false, adopted: true, approval: { id, used_ref: refs[w] } })
    // the sealed row carries the winner's ref, the gate's reservation stays as it was
    expect(await dbx.get('SELECT consumed_ref, used_ref FROM approvals WHERE id = ?', id)).toEqual({ consumed_ref: 'gate-send-1', used_ref: refs[w] })
    expect(await dbx.get("SELECT ref FROM approval_events WHERE event = 'used'")).toEqual({ ref: refs[w] })
    for (const [i, o] of out.entries()) if (i !== w) expect(o).toMatchObject({ ok: false, reason: 'already_used', approval: { id, used_ref: refs[w] } })
  })
})

// Every statement of a transaction body must run on the tx handle. A statement on the facade (dbx) would join the
// open transaction on SQLite by accident (one connection) and run OUTSIDE it on a pooled backend.
describe('the statements of a transaction body go through the tx handle, not the facade', () => {
  function spyFacade() {
    const seen: string[] = []
    for (const m of ['get', 'run', 'all'] as const) {
      const real = dbx[m].bind(dbx) as (...a: unknown[]) => Promise<unknown>
      vi.spyOn(dbx, m).mockImplementation((async (sql: string, ...a: unknown[]) => { seen.push(sql.trim().slice(0, 60)); return real(sql, ...a) }) as never)
    }
    return seen
  }

  it('consume by id', async () => {
    const id = await approved()
    const seen = spyFacade()
    expect((await consumeApproval({ ...p, id, ref: 'r' })).ok).toBe(true)
    expect(seen).toEqual([])
  })

  it('claim', async () => {
    await approved()
    const seen = spyFacade()
    expect((await claimApproval({ ...p, category: 'email_send', ref: 'c' })).ok).toBe(true)
    expect(seen).toEqual([])
  })

  it('claim send: the adoption of the gate reservation', async () => {
    await approved()
    expect((await claimApproval({ ...p, category: 'email_send', ref: 'gate-send-1' })).ok).toBe(true)
    const seen = spyFacade()
    const out = await claimApproval({ ...p, category: 'email_send', mode: 'send', ref: 'snd-1' })
    expect(out.ok && out.adopted).toBe(true)
    expect(seen).toEqual([])
  })

  it('open-once: a new request and the deduplicated answer (its journal row is the one statement allowed outside)', async () => {
    const params = { id: 'oo-1', agent_id: 'agent-a', category: 'email_send', action_description: 'x', tenant_id: 'default', human_only: true, content_hash: HASH, max_pending: 5 }
    const seen1 = spyFacade()
    expect((await createApprovalOnce(params)).ok).toBe(true)
    expect(seen1).toEqual([])
    vi.restoreAllMocks()
    const seen2 = spyFacade()
    const again = await createApprovalOnce({ ...params, id: 'oo-2' })
    expect(again.ok && again.deduplicated).toBe(true)
    expect(seen2.filter((s) => !/INSERT INTO approval_events/.test(s))).toEqual([])
  })
})

// Open-once under the max_pending limit. A create counts the pending rows and then inserts: a second create that counts in
// between would see the same free slot. On PostgreSQL the advisory lock of (agent, tenant, category) queues the creates, so
// the count and the insert of one create are never split by another.
const pendingCount = async (): Promise<number> =>
  Number((await dbx.get<{ n: number }>("SELECT COUNT(*) AS n FROM approvals WHERE agent_id = 'agent-a' AND category = 'email_send' AND status = 'pending'"))?.n)
const openOnce = (n: number, max: number) => createApprovalOnce({
  id: `oo-${n}`, agent_id: 'agent-a', category: 'email_send', action_description: 'x', tenant_id: 'default', human_only: true,
  content_hash: String(n + 1).padStart(64, '0'), max_pending: max,
})

// Bounded: returns when the create has settled, or when it waits on a lock (the first create holds it).
async function settledOrBlocked(state: { settled: boolean }): Promise<void> {
  for (let i = 0; i < 200 && !state.settled; i++) {
    const waits = Number((await dbx.get<{ c: number | string }>(
      "SELECT COUNT(*) AS c FROM pg_locks WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    ))?.c)
    if (waits >= 1) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

// Parks the transaction before its first statement that matches, so the test can start a second create in between.
function parkBefore(match: RegExp, il: ReturnType<typeof interleave>, name: string) {
  const real = dbx.tx.bind(dbx) as (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => Promise<unknown>
  let parked = false
  return vi.spyOn(dbx, 'tx').mockImplementation(((fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
    real((tx) => {
      const target = tx as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
      const wrapped = new Proxy(target, {
        get(obj, key) {
          if (key === 'get' || key === 'run' || key === 'all') {
            return async (sql: string, ...params: unknown[]) => {
              if (!parked && match.test(sql)) {
                parked = true
                await il.pass(name)
              }
              return Reflect.apply(obj[key], obj, [sql, ...params])
            }
          }
          const value = Reflect.get(obj, key, obj)
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(obj) : value
        },
      })
      return fn(wrapped)
    }, opts)) as never)
}

describe('open-once under the max_pending limit: overlapping creates', () => {
  it('six creates at once against a limit of two: exactly two are created, four are refused, two are pending', async () => {
    const out = await Promise.all(Array.from({ length: 6 }, (_, i) => openOnce(i, 2)))
    expect(out.filter((o) => o.ok && !o.deduplicated)).toHaveLength(2)
    expect(out.filter((o) => !o.ok && o.reason === 'too_many_pending')).toHaveLength(4)
    expect(await pendingCount()).toBe(2)
    // which two got the slots is the lock queue's order: the pending rows must be exactly the two that were answered as created
    const created = out.flatMap((o) => (o.ok && !o.deduplicated ? [o.approval.id] : [])).sort()
    const stored = (await dbx.all<{ id: string }>("SELECT id FROM approvals WHERE agent_id = 'agent-a' AND category = 'email_send' AND status = 'pending'")).map((r) => r.id).sort()
    expect(stored).toEqual(created)
  })

  it.runIf(testDbMode() === 'pg')('a second create that starts while the first sits between its count and its insert waits for it: one pending row at a limit of one (PostgreSQL)', async () => {
    const il = interleave()
    il.hold('first-insert')
    const spy = parkBefore(/INSERT INTO approvals/, il, 'first-insert')
    const first = openOnce(0, 1)
    await il.reached('first-insert')
    const second = openOnce(1, 1)
    const state = { settled: false }
    second.then(() => { state.settled = true }, () => { state.settled = true })
    await settledOrBlocked(state)
    il.open('first-insert')
    const [a, b] = await Promise.all([first, second])
    spy.mockRestore()
    expect([a, b].filter((o) => o.ok)).toHaveLength(1)
    expect(await pendingCount()).toBe(1)
    // the order is pinned here (the first create holds the lock): the first one is created, the second is refused by the limit
    expect(a).toMatchObject({ ok: true, deduplicated: false, approval: { id: 'oo-0' } })
    expect(b).toEqual({ ok: false, reason: 'too_many_pending' })
    expect(await dbx.get("SELECT id FROM approvals WHERE agent_id = 'agent-a' AND category = 'email_send' AND status = 'pending'")).toEqual({ id: 'oo-0' })
  })
})

// A same-ref retry that loses the race to its own first claim. The retry's early replay read runs before the first claim
// commits; the first claim commits; the retry's usable read then finds no open row. The retry must be answered as the
// replay of the first claim (the same principal, ref, scope and window), not as already consumed. Pinned on PostgreSQL:
// the window between the two reads is a statement boundary, which only the second connection can cross.
describe('a same-ref retry that loses the race to its own first claim (PostgreSQL)', () => {
  it.runIf(testDbMode() === 'pg')('is answered as the replay of the first claim, not as already consumed', async () => {
    await approved()
    const il = interleave()
    il.hold('retry-parked')
    const spy = parkBefore(/SELECT id FROM approvals/, il, 'retry-parked')
    const retry = claimApproval({ ...p, category: 'email_send', ref: 'same-ref' })
    await il.reached('retry-parked')
    const first = await claimApproval({ ...p, category: 'email_send', ref: 'same-ref' })
    il.open('retry-parked')
    const late = await retry
    spy.mockRestore()
    expect(first.ok && !first.replayed).toBe(true)
    expect(late.ok && late.replayed).toBe(true)
    expect(await dbx.get("SELECT COUNT(*) AS n FROM approval_events WHERE event = 'consumed'")).toEqual({ n: 1 })
  })
})
