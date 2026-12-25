import { describe, it, expect } from 'vitest'
import {
  resolveApprovalTimeoutSeconds,
  DEFAULT_APPROVAL_TIMEOUT_MINUTES,
  MAX_CATEGORY_TIMEOUT_MINUTES,
} from '../web/approval-timeout.js'
import {
  createApproval, getApproval, resolveApproval, expireTimedOutApprovals, dbx,
} from '../db.js'
import { asAdmin, asSystem, seedRun } from './helpers/as-admin.js'
import { useTestDb } from './helpers/with-test-db.js'

const HOUR = 3600
const DAY = DEFAULT_APPROVAL_TIMEOUT_MINUTES * 60

describe('resolveApprovalTimeoutSeconds', () => {
  const cases: Array<[string, number | null | undefined, unknown, number]> = [
    ['category value, nothing requested', 60, undefined, HOUR],
    ['category value, request shorter', 60, 600, 600],
    ['category value, request equal', 60, 3600, 3600],
    ['category value, request longer is capped', 60, 7200, HOUR],
    ['NULL category value falls back to the 24 h ceiling', null, undefined, DAY],
    ['unknown category (undefined) falls back to the 24 h ceiling', undefined, undefined, DAY],
    ['fallback ceiling also caps a longer request', null, 10 * DAY, DAY],
    ['fallback ceiling accepts a shorter request', null, 1800, 1800],
    ['zero category value is not a usable value', 0, undefined, DAY],
    ['negative category value is not a usable value', -5, undefined, DAY],
    ['NaN category value is not a usable value', Number.NaN, undefined, DAY],
    ['negative request is ignored', 60, -10, HOUR],
    ['zero request is ignored', 60, 0, HOUR],
    ['sub-second request is ignored', 60, 0.5, HOUR],
    ['NaN request is ignored', 60, Number.NaN, HOUR],
    ['Infinity request is ignored (capped, never unbounded)', 60, Infinity, HOUR],
    ['string request is ignored', 60, '600', HOUR],
    ['null request is ignored', 60, null, HOUR],
    ['object request is ignored', 60, {}, HOUR],
    ['fractional request is floored', 60, 90.9, 90],
  ]
  it.each(cases)('%s', (_name, category, requested, expected) => {
    expect(resolveApprovalTimeoutSeconds(category, requested)).toBe(expected)
  })

  it('the category ceiling is never exceeded and the result is always finite', () => {
    for (const requested of [undefined, null, 'x', -1, 0, 1, 59, 3600, 3601, 1e12, Infinity, Number.NaN]) {
      const out = resolveApprovalTimeoutSeconds(60, requested)
      expect(Number.isFinite(out)).toBe(true)
      expect(out).toBeGreaterThan(0)
      expect(out).toBeLessThanOrEqual(HOUR)
    }
  })

  it('exposes the documented limits', () => {
    expect(DEFAULT_APPROVAL_TIMEOUT_MINUTES).toBe(1440)
    expect(MAX_CATEGORY_TIMEOUT_MINUTES).toBe(10080)
  })
})

describe('approval deadline in the DB', () => {
  const now = () => Math.floor(Date.now() / 1000)
  useTestDb()

  it('a request past its deadline cannot be approved or rejected, even before the sweeper ran', async () => {
    await createApproval({ id: 'late', agent_id: 'a', category: 'email_send', action_description: 'x', timeout_at: now() - 1 })
    expect(await asAdmin(() => resolveApproval('late', 'approved', 'human'))).toBe(false)
    expect(await asAdmin(() => resolveApproval('late', 'rejected', 'human'))).toBe(false)
    expect((await getApproval('late'))?.status).toBe('pending')
  })

  it('a request exactly at its deadline is already expired', async () => {
    await createApproval({ id: 'edge', agent_id: 'a', category: 'email_send', action_description: 'x', timeout_at: now() })
    expect(await asAdmin(() => resolveApproval('edge', 'approved', 'human'))).toBe(false)
  })

  it('a request before its deadline and one without a deadline can still be approved', async () => {
    await createApproval({ id: 'open', agent_id: 'a', category: 'email_send', action_description: 'x', timeout_at: now() + 600 })
    await createApproval({ id: 'none', agent_id: 'a', category: 'email_send', action_description: 'x', timeout_at: null })
    expect(await asAdmin(() => resolveApproval('open', 'approved', 'human'))).toBe(true)
    expect(await asAdmin(() => resolveApproval('none', 'approved', 'human'))).toBe(true)
  })

  it('the timeout status itself can still be recorded on an expired request', async () => {
    await createApproval({ id: 'exp', agent_id: 'a', category: 'email_send', action_description: 'x', timeout_at: now() - 1 })
    expect(await asAdmin(() => resolveApproval('exp', 'timeout', 'agent-a'))).toBe(true)
    expect((await getApproval('exp'))?.status).toBe('timeout')
  })

  it('the sweeper marks an expired request as timeout and says it was the system', async () => {
    await createApproval({ id: 's1', agent_id: 'a', category: 'email_send', action_description: 'x', timeout_at: now() - 5 })
    await createApproval({ id: 's2', agent_id: 'a', category: 'email_send', action_description: 'x', timeout_at: now() + 600 })
    expect(await asSystem(() => expireTimedOutApprovals())).toBe(1)
    expect(await getApproval('s1')).toMatchObject({ status: 'timeout', resolved_by: 'system:timeout' })
    expect(await getApproval('s2')).toMatchObject({ status: 'pending', resolved_by: null })
  })

  it('the sweeper leaves a decided request alone even when its deadline is in the past', async () => {
    await createApproval({ id: 'done', agent_id: 'a', category: 'email_send', action_description: 'x', timeout_at: now() + 600 })
    await asAdmin(() => resolveApproval('done', 'approved', 'human'))
    // a decided row is closed to every writer but a privileged one (migration 0012), so the fixture ages it as one
    await seedRun("UPDATE approvals SET timeout_at = ? WHERE id = 'done'", now() - 100)
    expect(await asSystem(() => expireTimedOutApprovals())).toBe(0)
    expect(await getApproval('done')).toMatchObject({ status: 'approved', resolved_by: 'human' })
  })
})

describe('seeded approval deadlines', () => {
  useTestDb()

  it('a fresh install already has 60 minutes on every category that can raise an approval, NULL on the locked ones', async () => {
    const rows = (await dbx.all('SELECT key, max_level, timeout_minutes FROM autonomy_categories')) as { key: string; max_level: number; timeout_minutes: number | null }[]
    expect(rows.length).toBeGreaterThan(10)
    for (const r of rows) expect(r.timeout_minutes, r.key).toBe(r.max_level >= 2 ? 60 : null)
  })
})
