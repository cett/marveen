// The skill usage summary (the shipped getSkillUsageSummary statement) on PostgreSQL: the 30-day and 90-day counts, the total, the
// last use per skill, the grouping by skill name and the order. Seeded through the owner pool, read on a backend booted as the app role,
// as an admin request (all tenants). Privacy: neutral fixtures only.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { getSkillUsageSummary } from '../../db/audit.js'

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
})

beforeEach(async () => {
  await db.pool.query('DELETE FROM skill_usage')
  await bootPgBackend({ url: db.appUrl })
})
afterEach(async () => { await closePgBackend() })
afterAll(async () => { if (db) await db.close() })

const DAY = 86400
const now = Math.floor(Date.now() / 1000)

async function insert(agent: string, skill: string, createdAt: number): Promise<void> {
  await db.pool.query(
    "INSERT INTO skill_usage (agent_id, skill_name, trigger_type, session_id, created_at) VALUES ($1, $2, 'tool_call', NULL, $3)",
    [agent, skill, createdAt],
  )
}

const summary = () => runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, () => getSkillUsageSummary())

describe('the skill usage summary on PostgreSQL', () => {
  it('an empty table gives an empty list', async () => {
    expect(await summary()).toEqual([])
  })

  it('the total of a single skill counts every row', async () => {
    await insert('agent-a', 'skill-x', now - 5 * DAY)
    await insert('agent-a', 'skill-x', now - 10 * DAY)
    const rows = await summary()
    expect(rows).toHaveLength(1)
    expect(rows[0].skill_name).toBe('skill-x')
    expect(Number(rows[0].total_count)).toBe(2)
  })

  it('count_30d counts only rows within 30 days, count_90d within 90 days', async () => {
    await insert('agent-a', 'skill-x', now - 5 * DAY)
    await insert('agent-a', 'skill-x', now - 20 * DAY)
    await insert('agent-a', 'skill-x', now - 40 * DAY)
    const [r] = await summary()
    expect(Number(r.count_30d)).toBe(2)
    expect(Number(r.count_90d)).toBe(3)
    expect(Number(r.total_count)).toBe(3)
  })

  it('a row older than 90 days counts toward the total only', async () => {
    await insert('agent-a', 'skill-x', now - 5 * DAY)
    await insert('agent-a', 'skill-x', now - 60 * DAY)
    await insert('agent-a', 'skill-x', now - 100 * DAY)
    const [r] = await summary()
    expect(Number(r.count_30d)).toBe(1)
    expect(Number(r.count_90d)).toBe(2)
    expect(Number(r.total_count)).toBe(3)
  })

  it('last_used_at is the newest row of the skill', async () => {
    await insert('agent-a', 'skill-x', now - 60 * DAY)
    await insert('agent-a', 'skill-x', now - 2 * DAY)
    const [r] = await summary()
    expect(Number(r.last_used_at)).toBe(now - 2 * DAY)
  })

  it('groups by skill name: two skills get two rows', async () => {
    await insert('agent-a', 'skill-x', now - 5 * DAY)
    await insert('agent-b', 'skill-y', now - 3 * DAY)
    const rows = await summary()
    expect(rows.map(r => r.skill_name).sort()).toEqual(['skill-x', 'skill-y'])
  })

  it('orders by the last use, newest first', async () => {
    await insert('agent-a', 'skill-old', now - 50 * DAY)
    await insert('agent-b', 'skill-new', now - 1 * DAY)
    const rows = await summary()
    expect(rows.map(r => r.skill_name)).toEqual(['skill-new', 'skill-old'])
  })

  it('a skill with no use in 30 days has count_30d and count_90d 0 and its total', async () => {
    await insert('agent-a', 'skill-x', now - 100 * DAY)
    const [r] = await summary()
    expect(Number(r.count_30d)).toBe(0)
    expect(Number(r.count_90d)).toBe(0)
    expect(Number(r.total_count)).toBe(1)
  })

  it('different agents using the same skill count toward one row', async () => {
    await insert('agent-a', 'skill-x', now - 2 * DAY)
    await insert('agent-b', 'skill-x', now - 3 * DAY)
    await insert('agent-c', 'skill-x', now - 4 * DAY)
    const rows = await summary()
    expect(rows).toHaveLength(1)
    expect(Number(rows[0].total_count)).toBe(3)
  })
})
