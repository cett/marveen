// The two phases of using up an email_send approval: the send gate RESERVES it (consumed_at, ref `gate-send-...`
// when it read the call as the official sender), the sender ADOPTS that reservation and SEALS the effect
// (used_at, used_ref) with claim mode `send`. Real PostgreSQL database, no mocks: what matters is the guarded
// write, so every adoption condition has a test that fails when that condition is removed from the SQL.
import { describe, it, expect, beforeEach } from 'vitest'
import {
  createApproval, getApproval, resolveApproval, listApprovalEvents, claimApproval, CONSUME_REPLAY_WINDOW_S,
  SEND_ADOPT_WINDOW_S, GATE_SEND_REF_PREFIX, adoptReservation, dbx,
} from '../db.js'
import { asAdmin, seedRun } from './helpers/as-admin.js'
import { useTestDb } from './helpers/with-test-db.js'

const HASH = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const WINDOW = 1800
const NOW = 2_000_000_000

let seq = 0
/** An email_send request by `agent` for `hash`, approved by a person's dashboard session at `resolvedAt`. */
async function approved(opts: { agent?: string; hash?: string; tenant?: string; via?: 'dashboard_session' | 'bearer'; resolvedAt?: number } = {}): Promise<string> {
  const id = `ap-${++seq}`
  await createApproval({
    id, agent_id: opts.agent ?? 'agent-a', category: 'email_send', action_description: 'x',
    tenant_id: opts.tenant ?? 'default', human_only: true, content_hash: opts.hash ?? HASH,
  })
  expect(await asAdmin(() => resolveApproval(id, 'approved', 'human:session:owner', null, opts.via ?? 'dashboard_session'))).toBe(true)
  // a decided row is closed to every writer but a privileged one (migration 0012), so the fixtures change it as one
  await seedRun('UPDATE approvals SET resolved_at = ? WHERE id = ?', opts.resolvedAt ?? NOW - 10, id)
  return id
}

const claim = { category: 'email_send', content_hash: HASH, principal: 'agent-a', tenant_id: 'default', window_s: WINDOW, now: NOW }
/** The gate's reservation: no mode, the intent in the ref prefix. */
const gate = async (ref = `${GATE_SEND_REF_PREFIX}1`, now = NOW) => await claimApproval({ ...claim, now, ref, consumer: 'email-approval-gate' })
/** The sender's claim. */
const send = async (ref = 'send-1', now = NOW + 1, extra: Record<string, unknown> = {}) => await claimApproval({ ...claim, now, ref, consumer: 'gmail-send', mode: 'send', ...extra })

useTestDb()
beforeEach(() => {
  seq = 0
})

describe('claim mode send: the two phases of one approval', () => {
  it('the gate reserves and the sender adopts it: ONE approval, consumed_at and used_at both set, one journal line each', async () => {
    const id = await approved()
    expect(await gate()).toMatchObject({ ok: true, replayed: false, approval: { id } })
    expect(await getApproval(id)).toMatchObject({ consumed_at: NOW, consumed_ref: 'gate-send-1', used_at: null, used_ref: null })

    const r = await send('send-1', NOW + 3)
    expect(r).toMatchObject({ ok: true, replayed: false, adopted: true, approval: { id } })
    expect(await getApproval(id)).toMatchObject({ consumed_at: NOW, consumed_by: 'agent-a', consumed_ref: 'gate-send-1', used_at: NOW + 3, used_ref: 'send-1' })
    const ev = await listApprovalEvents(id)
    expect(ev.map((e) => e.event)).toEqual(['consumed', 'used'])
    expect(ev[1]).toMatchObject({ reason: 'adopted_gate_reservation', actor: 'agent-a', ref: 'send-1' })
  })

  it('the old failure: without the send mode the sender meets the gate\'s reservation as already_consumed (control)', async () => {
    const id = await approved()
    await gate()
    expect(await claimApproval({ ...claim, now: NOW + 1, ref: 'send-1' })).toMatchObject({ ok: false, reason: 'already_consumed', approval: { id } })
    expect((await getApproval(id))?.used_at).toBeNull()
  })

  it('a second sender run on the same approval is already_used and writes nothing', async () => {
    const id = await approved()
    await gate()
    await send('send-1', NOW + 1)
    const again = await send('send-2', NOW + 2)
    expect(again).toMatchObject({ ok: false, reason: 'already_used', approval: { id } })
    expect(await getApproval(id)).toMatchObject({ used_at: NOW + 1, used_ref: 'send-1' })
    expect((await listApprovalEvents(id)).filter((e) => e.event === 'used')).toHaveLength(1)
  })

  it('the gate keeps seeing the one reason it always did: already_consumed, also after the seal', async () => {
    await approved()
    await gate()
    await send()
    expect(await gate('gate-send-2', NOW + 5)).toMatchObject({ ok: false, reason: 'already_consumed' })
  })

  it('with no gate in front (a scheduled run) the sender reserves and seals in one step', async () => {
    const id = await approved()
    const r = await send('send-1', NOW)
    expect(r).toMatchObject({ ok: true, replayed: false, adopted: false, approval: { id } })
    expect(await getApproval(id)).toMatchObject({ consumed_at: NOW, consumed_ref: 'send-1', used_at: NOW, used_ref: 'send-1' })
    expect((await listApprovalEvents(id)).map((e) => e.event)).toEqual(['consumed', 'used'])
    expect((await listApprovalEvents(id))[1].reason).toBe('reserved_and_sealed')
    // ...and that approval is gone for everyone after it
    expect(await send('send-2', NOW + 1)).toMatchObject({ ok: false, reason: 'already_used' })
    expect(await gate('gate-send-2', NOW + 1)).toMatchObject({ ok: false, reason: 'already_consumed' })
  })

  it('a retry of the sender\'s lost answer (same ref, inside the replay window) is a replay, not a second use', async () => {
    const id = await approved()
    await gate()
    await send('send-1', NOW + 1)
    const retry = await send('send-1', NOW + 1 + CONSUME_REPLAY_WINDOW_S)
    expect(retry).toMatchObject({ ok: true, replayed: true, adopted: true, approval: { id, used_at: NOW + 1 } })
    expect((await listApprovalEvents(id)).filter((e) => e.event === 'used')).toHaveLength(1)
    // after the replay window the same ref is a second use
    expect(await send('send-1', NOW + 2 + CONSUME_REPLAY_WINDOW_S)).toMatchObject({ ok: false, reason: 'already_used' })
  })

  it('a replay does not burn another approval of the same hash', async () => {
    const ids = [await approved(), await approved()]
    await gate()
    await send('send-1', NOW + 1)
    await send('send-1', NOW + 2)
    const rows = await Promise.all(ids.map((id) => getApproval(id)))
    const untouched = ids.filter((_, i) => rows[i]?.consumed_at == null)
    expect(untouched).toHaveLength(1)
    expect(await getApproval(untouched[0])).toMatchObject({ used_at: null, used_ref: null })
    expect(rows.filter((row) => row?.used_ref === 'send-1')).toHaveLength(1)
  })

  it('needs a ref: the seal must be attributable', async () => {
    await approved()
    await expect(claimApproval({ ...claim, mode: 'send' })).rejects.toThrow(/needs a ref/)
  })
})

describe('what the sender may adopt (each condition is in the SQL, each has its test)', () => {
  it('only a reservation made for the official sender: a plain `gate-` ref (a Gmail tool, curl) is not adoptable', async () => {
    const id = await approved()
    await gate('gate-' + 'f'.repeat(8))
    expect(await send()).toMatchObject({ ok: false, reason: 'already_consumed', approval: { id } })
    expect((await getApproval(id))?.used_at).toBeNull()
  })

  it('...nor one reserved under a ref that is not the gate\'s at all', async () => {
    const id = await approved()
    await claimApproval({ ...claim, ref: 'send-9' })
    expect(await send('send-1', NOW + 1)).toMatchObject({ ok: false, reason: 'already_consumed', approval: { id } })
    expect((await getApproval(id))?.used_at).toBeNull()
  })

  it('not another agent\'s reservation, and not under another hash', async () => {
    const mine = await approved()
    await gate()
    expect(await send('s', NOW + 1, { principal: 'agent-b' })).toEqual({ ok: false, reason: 'none' })
    expect(await send('s', NOW + 1, { content_hash: OTHER })).toEqual({ ok: false, reason: 'none' })
    expect(await send('s', NOW + 1, { tenant_id: 'tenant-b' })).toEqual({ ok: false, reason: 'none' })
    expect((await getApproval(mine))?.used_at).toBeNull()
  })

  it('an agent reserving under its own name cannot be adopted by a sender running as someone else', async () => {
    const id = await approved({ agent: 'agent-b' })
    await claimApproval({ ...claim, principal: 'agent-b', ref: 'gate-send-b' })
    expect(await send('s', NOW + 1)).toEqual({ ok: false, reason: 'none' })
    expect((await getApproval(id))?.used_at).toBeNull()
  })

  it('the adoption window is SEND_ADOPT_WINDOW_S after the reservation: the edge passes, one second more does not', async () => {
    expect(SEND_ADOPT_WINDOW_S).toBe(120)
    const id = await approved()
    await gate()
    expect(await send('s-late', NOW + SEND_ADOPT_WINDOW_S + 1)).toMatchObject({ ok: false, reason: 'already_consumed', approval: { id } })
    expect((await getApproval(id))?.used_at).toBeNull()
    expect(await send('s-edge', NOW + SEND_ADOPT_WINDOW_S)).toMatchObject({ ok: true, adopted: true })
  })

  it('a use window shorter than the adoption window wins (never adopt past the use window)', async () => {
    const id = await approved({ resolvedAt: NOW - 10 })
    await gate()
    expect(await send('s', NOW + 61, { window_s: 60 })).toMatchObject({ ok: false, approval: { id } })
    expect((await getApproval(id))?.used_at).toBeNull()
  })

  it('never turns a decision a token made into a mail: a reservation on a row that is not a dashboard-session decision is not adopted', async () => {
    const id = await approved()
    await gate()
    await seedRun("UPDATE approvals SET resolved_via = 'bearer' WHERE id = ?", id)
    expect(await send('s', NOW + 1)).toMatchObject({ ok: false })
    expect((await getApproval(id))?.used_at).toBeNull()
  })

  it('a token-decided approval can be neither reserved by the gate nor claimed by the sender', async () => {
    const id = await approved({ via: 'bearer' })
    expect(await gate()).toMatchObject({ ok: false, reason: 'not_human_decided' })
    expect(await send('s', NOW + 1)).toMatchObject({ ok: false, reason: 'not_human_decided' })
    expect(await getApproval(id)).toMatchObject({ consumed_at: null, used_at: null })
  })

  it('never creates, decides or re-opens an approval: with nothing decided the sender gets none/pending and the table is unchanged', async () => {
    expect(await send('s', NOW)).toEqual({ ok: false, reason: 'none' })
    await createApproval({ id: 'open', agent_id: 'agent-a', category: 'email_send', action_description: 'x', tenant_id: 'default', human_only: true, content_hash: HASH })
    expect(await send('s', NOW)).toMatchObject({ ok: false, reason: 'pending', approval: { id: 'open' } })
    expect(await dbx.get('SELECT COUNT(*) AS n FROM approvals')).toEqual({ n: 1 })
    expect(await getApproval('open')).toMatchObject({ status: 'pending', consumed_at: null, used_at: null })
  })

  it('an expired decision cannot be reserved and sealed in one step either', async () => {
    await approved({ resolvedAt: NOW - WINDOW - 1 })
    expect(await send('s', NOW)).toMatchObject({ ok: false, reason: 'expired' })
  })
})

// claimApproval() picks the candidate with a SELECT that repeats the adoption conditions, inside the same transaction as
// the UPDATE, so through claimApproval() alone a condition
// removed from the UPDATE's WHERE stays invisible. These tests run the UPDATE on its own against a reservation that
// breaks exactly one condition: removing that condition from ADOPT_STATEMENT makes its row adopt, and the test fail.
describe('adoptReservation: the UPDATE guards every condition on its own', () => {
  const since = NOW - SEND_ADOPT_WINDOW_S
  const params = { category: 'email_send', content_hash: HASH, principal: 'agent-a', tenant_id: 'default' }
  const adopt = async (id: string, p: Partial<typeof params> = {}) => await adoptReservation(id, { ...params, ...p }, since, NOW + 1, 'send-1')
  /** A fresh reservation of the official sender's kind, then one column changed so exactly one condition fails. */
  const reservedWith = async (patch: string, value: unknown) => {
    const id = await approved()
    await gate()
    await seedRun(`UPDATE approvals SET ${patch} = ? WHERE id = ?`, value, id)
    return id
  }

  it('control: the untouched reservation is adopted, and only once', async () => {
    const id = await approved()
    await gate()
    expect(await adopt(id)).toBe(true)
    expect(await getApproval(id)).toMatchObject({ used_at: NOW + 1, used_ref: 'send-1' })
    expect(await adopt(id)).toBe(false)
  })

  const broken: Array<[string, string, unknown]> = [
    ['it is not a dashboard-session decision', 'resolved_via', 'bearer'],
    ['it is not approved', 'status', 'rejected'],
    ['the gate reserved nothing', 'consumed_at', null],
    ['the reservation is older than the adoption window', 'consumed_at', NOW - SEND_ADOPT_WINDOW_S - 1],
    ['another agent reserved it', 'consumed_by', 'agent-b'],
    // consumed_by still says the principal, so only the agent_id condition can refuse this one
    ['the approval belongs to another agent', 'agent_id', 'agent-b'],
    ['the reservation is not for the official sender', 'consumed_ref', 'gate-1'],
    ['it was already sealed', 'used_at', NOW],
  ]
  for (const [why, column, value] of broken) {
    it(`refuses when ${why}`, async () => {
      const id = await reservedWith(column, value)
      expect(await adopt(id)).toBe(false)
      expect((await getApproval(id))?.used_ref ?? null).toBeNull()
    })
  }

  it('refuses another hash, another tenant, another category and another principal than the row\'s', async () => {
    const id = await approved()
    await gate()
    expect(await adopt(id, { content_hash: OTHER })).toBe(false)
    expect(await adopt(id, { tenant_id: 'tenant-b' })).toBe(false)
    expect(await adopt(id, { category: 'other_category' })).toBe(false)
    expect(await adopt(id, { principal: 'agent-b' })).toBe(false)
    expect((await getApproval(id))?.used_at).toBeNull()
  })
})

describe('races', () => {
  it('of 100 senders racing for one reservation exactly one adopts it, and one mail goes', async () => {
    const id = await approved()
    await gate()
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => send(`send-${i}`, NOW + 1)))
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(results.filter((r) => !r.ok && r.reason === 'already_used')).toHaveLength(99)
    expect((await listApprovalEvents(id)).filter((e) => e.event === 'used')).toHaveLength(1)
    // which sender won is not pinned: read it from the results and tie the row, the journal and every refusal to it
    const w = results.findIndex((r) => r.ok)
    expect(w).toBeGreaterThanOrEqual(0)
    expect(results[w]).toMatchObject({ ok: true, replayed: false, adopted: true, approval: { id, used_ref: `send-${w}` } })
    expect(await getApproval(id)).toMatchObject({ consumed_ref: 'gate-send-1', used_at: NOW + 1, used_ref: `send-${w}` })
    expect((await listApprovalEvents(id)).find((e) => e.event === 'used')).toMatchObject({ reason: 'adopted_gate_reservation', ref: `send-${w}` })
    for (const [i, r] of results.entries()) if (i !== w) expect(r).toMatchObject({ ok: false, reason: 'already_used', approval: { id, used_ref: `send-${w}` } })
  })

  it('of 100 senders racing with no gate exactly one reserves and seals', async () => {
    const id = await approved()
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => send(`send-${i}`, NOW)))
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect((await listApprovalEvents(id)).filter((e) => e.event === 'used')).toHaveLength(1)
    // which sender won is not pinned: read it from the results and tie the row, the journal and every refusal to it
    const w = results.findIndex((r) => r.ok)
    expect(w).toBeGreaterThanOrEqual(0)
    expect(results[w]).toMatchObject({ ok: true, replayed: false, adopted: false, approval: { id, consumed_ref: `send-${w}`, used_ref: `send-${w}` } })
    expect(await getApproval(id)).toMatchObject({ consumed_ref: `send-${w}`, used_at: NOW, used_ref: `send-${w}` })
    expect((await listApprovalEvents(id)).filter((e) => e.event === 'used' || e.event === 'consumed').map((e) => e.ref)).toEqual([`send-${w}`, `send-${w}`])
    for (const [i, r] of results.entries()) if (i !== w) expect(r).toMatchObject({ ok: false, reason: 'already_used', approval: { id, used_ref: `send-${w}` } })
  })

  it('two approvals of the same mail stay two mails: each reservation is adopted once', async () => {
    await approved()
    await approved()
    await gate('gate-send-1')
    await gate('gate-send-2')
    expect(await send('s1', NOW + 1)).toMatchObject({ ok: true, adopted: true })
    expect(await send('s2', NOW + 1)).toMatchObject({ ok: true, adopted: true })
    expect(await send('s3', NOW + 1)).toMatchObject({ ok: false, reason: 'already_used' })
  })
})
