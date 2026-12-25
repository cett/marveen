import { describe, it, expect, vi } from 'vitest'
import { dbx, getAgentTier, getActiveBlackboardAgentIds, markBlackboardStale } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

vi.mock('../logger.js', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))
vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: '/tmp/bb-sweeper-test-' + process.pid }))
vi.mock('../config.js', () => ({
  PROJECT_ROOT: '/tmp/bb-sweeper-test-' + process.pid,
  STORE_DIR: '/tmp/bb-sweeper-test-' + process.pid,
  OLLAMA_URL: 'http://localhost:11434',
  APP_TZ: 'Europe/Budapest',
  MAIN_AGENT_ID: 'agent-a',
  ALLOWED_CHAT_ID: '123456',
}))
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: vi.fn((key: string) => {
    const vals: Record<string, number> = {
      BB_STALE_ORCHESTRATOR_MIN: 120,
      BB_STALE_INTERACTIVE_MIN: 90,
      BB_STALE_SHORT_RUNNING_MIN: 15,
      BB_STALE_DEFAULT_MIN: 60,
      BB_STALE_ASSIGNED_MIN: 120,
    }
    return vals[key] ?? 60
  }),
}))

useTestDb()

const setTier = (agentId: string, tier: string) =>
  dbx.run('INSERT INTO agent_blackboard_tier (agent_id, tier) VALUES (?, ?) ON CONFLICT (agent_id) DO UPDATE SET tier = excluded.tier', agentId, tier)

const insertRow = (id: string, agentId: string, status: string, summary: string, updatedAt: number) =>
  dbx.run(
    'INSERT INTO fleet_blackboard (id, agent_id, status, summary, updated_at) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING',
    id, agentId, status, summary, updatedAt,
  )

const statusOfRow = async (id: string): Promise<string> =>
  (await dbx.get<{ status: string }>('SELECT status FROM fleet_blackboard WHERE id = ?', id))!.status

// ---------------------------------------------------------------------------
// getAgentTier
// ---------------------------------------------------------------------------

describe('getAgentTier', () => {
  it('returns "default" for an agent not in the tier table', async () => {
    expect(await getAgentTier('agent-unknown')).toBe('default')
  })

  it('returns the stored tier when the agent is in the table', async () => {
    await setTier('agent-orch', 'orchestrator')

    expect(await getAgentTier('agent-orch')).toBe('orchestrator')
  })

  it('supports all four valid tiers', async () => {
    const tiers = ['orchestrator', 'interactive', 'short-running', 'default'] as const
    for (const tier of tiers) {
      await setTier(`agent-${tier}`, tier)
      expect(await getAgentTier(`agent-${tier}`)).toBe(tier)
    }
  })

  it('rejects invalid tier values via CHECK constraint', async () => {
    await expect(dbx.run('INSERT INTO agent_blackboard_tier (agent_id, tier) VALUES (?, ?)', 'agent-bad', 'superuser')).rejects.toThrow()
  })
})

// ---------------------------------------------------------------------------
// getActiveBlackboardAgentIds
// ---------------------------------------------------------------------------

describe('getActiveBlackboardAgentIds', () => {
  it('returns only active rows, deduplicated', async () => {
    const now = Math.floor(Date.now() / 1000)
    await insertRow('bb-active-1', 'agent-x', 'active', 'task x', now)
    await insertRow('bb-done-1', 'agent-y', 'done', 'task y', now)

    const ids = await getActiveBlackboardAgentIds()
    expect(ids).toContain('agent-x')
    expect(ids).not.toContain('agent-y')
  })

  it('also includes assigned rows, not just active', async () => {
    const now = Math.floor(Date.now() / 1000)
    await insertRow('bb-assigned-1', 'agent-z', 'assigned', 'delegated task', now)

    const ids = await getActiveBlackboardAgentIds()
    expect(ids).toContain('agent-z')
  })
})

// ---------------------------------------------------------------------------
// markBlackboardStale: tier-based thresholds (no agent names in assertions)
// ---------------------------------------------------------------------------

describe('markBlackboardStale with tier thresholds', () => {
  const NOW = Math.floor(Date.now() / 1000)

  it('marks a row stale when elapsed time exceeds its tier threshold', async () => {
    // orchestrator tier: 120 min = 7200 sec; 121 min elapsed -> stale
    await setTier('agent-orch2', 'orchestrator')
    await insertRow('bb-orch2', 'agent-orch2', 'active', 'long task', NOW - 121 * 60)

    const marked = await markBlackboardStale({ 'agent-orch2': 120 * 60 }, 60 * 60, 120 * 60, NOW)
    expect(marked).toBeGreaterThanOrEqual(1)

    expect(await statusOfRow('bb-orch2')).toBe('stale')
  })

  it('does not mark a row stale when elapsed time is below the threshold', async () => {
    // short-running tier: 15 min = 900 sec; only 10 min elapsed -> not stale
    await setTier('agent-short2', 'short-running')
    await insertRow('bb-short2', 'agent-short2', 'active', 'quick task', NOW - 10 * 60)

    const marked = await markBlackboardStale({ 'agent-short2': 15 * 60 }, 60 * 60, 120 * 60, NOW)
    expect(marked).toBe(0)

    expect(await statusOfRow('bb-short2')).toBe('active')
  })

  it('applies default threshold to agents not in thresholdsByAgent map', async () => {
    // No tier entry, falls through to defaultThresholdSec=60*60; 61 min elapsed -> stale
    await insertRow('bb-defagent', 'agent-nomap', 'active', 'unknown task', NOW - 61 * 60)

    const marked = await markBlackboardStale({}, 60 * 60, 120 * 60, NOW)
    expect(marked).toBeGreaterThanOrEqual(1)

    expect(await statusOfRow('bb-defagent')).toBe('stale')
  })
})

// ---------------------------------------------------------------------------
// markBlackboardStale: 'assigned' rows use the flat assigned threshold,
// never the tier-based active thresholds
// ---------------------------------------------------------------------------

describe('markBlackboardStale with assigned rows', () => {
  const NOW = Math.floor(Date.now() / 1000)

  it('marks an assigned row stale using assignedThresholdSec, ignoring the tier map', async () => {
    // Give the agent an orchestrator tier (120 min) so we can prove the
    // assigned threshold (here set to a short 20 min) wins for this row,
    // not the tier-based thresholdsByAgent entry.
    await setTier('agent-assigned1', 'orchestrator')
    await insertRow('bb-assigned1', 'agent-assigned1', 'assigned', 'delegated, not picked up', NOW - 21 * 60)

    const marked = await markBlackboardStale({ 'agent-assigned1': 120 * 60 }, 60 * 60, 20 * 60, NOW)
    expect(marked).toBeGreaterThanOrEqual(1)

    expect(await statusOfRow('bb-assigned1')).toBe('stale')
  })

  it('does not mark an assigned row stale when below assignedThresholdSec', async () => {
    await insertRow('bb-assigned2', 'agent-assigned2', 'assigned', 'delegated, fresh', NOW - 5 * 60)

    const marked = await markBlackboardStale({}, 60 * 60, 20 * 60, NOW)
    expect(marked).toBe(0)

    expect(await statusOfRow('bb-assigned2')).toBe('assigned')
  })

  it('never marks an assigned row as done -- only stale', async () => {
    await insertRow('bb-assigned3', 'agent-assigned3', 'assigned', 'delegated, stuck', NOW - 200 * 60)

    await markBlackboardStale({}, 60 * 60, 20 * 60, NOW)

    const status = await statusOfRow('bb-assigned3')
    expect(status).toBe('stale')
    expect(status).not.toBe('done')
  })
})

describe('markBlackboardStale with agents whose scheduled run is in flight', () => {
  const NOW = Math.floor(Date.now() / 1000)
  // a fixed row id per test: the upsert below replaces it, so a re-seeded row starts from a known state
  const insert = (id: string, agent: string, status: string, ageMin: number) =>
    dbx.run(
      'INSERT INTO fleet_blackboard (id, agent_id, status, summary, updated_at) VALUES (?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET agent_id = excluded.agent_id, status = excluded.status, summary = excluded.summary, updated_at = excluded.updated_at',
      id, agent, status, 'scheduled-task', NOW - ageMin * 60,
    )

  it('leaves the active row of an in-flight agent alone even far past its threshold', async () => {
    await insert('bb-inflight-1', 'agent-inflight-1', 'active', 300)
    await markBlackboardStale({ 'agent-inflight-1': 15 * 60 }, 60 * 60, 120 * 60, NOW, new Set(['agent-inflight-1']))
    expect(await statusOfRow('bb-inflight-1')).toBe('active')
  })

  it('still marks the same row stale once the agent is no longer in flight', async () => {
    await insert('bb-inflight-2', 'agent-inflight-2', 'active', 300)
    await markBlackboardStale({ 'agent-inflight-2': 15 * 60 }, 60 * 60, 120 * 60, NOW, new Set(['agent-someone-else']))
    expect(await statusOfRow('bb-inflight-2')).toBe('stale')
  })

  it('without the argument behaves as before (nothing exempt)', async () => {
    await insert('bb-inflight-3', 'agent-inflight-3', 'active', 300)
    await markBlackboardStale({ 'agent-inflight-3': 15 * 60 }, 60 * 60, 120 * 60, NOW)
    expect(await statusOfRow('bb-inflight-3')).toBe('stale')
  })

  it('exempts only the in-flight agent: another agent\'s overdue row is still marked', async () => {
    await insert('bb-inflight-4a', 'agent-inflight-4a', 'active', 300)
    await insert('bb-inflight-4b', 'agent-inflight-4b', 'active', 300)
    await markBlackboardStale({}, 60 * 60, 120 * 60, NOW, new Set(['agent-inflight-4a']))
    expect(await statusOfRow('bb-inflight-4a')).toBe('active')
    expect(await statusOfRow('bb-inflight-4b')).toBe('stale')
  })

  it('does not exempt an assigned row (delegated work that never started)', async () => {
    await insert('bb-inflight-5', 'agent-inflight-5', 'assigned', 300)
    await markBlackboardStale({}, 60 * 60, 20 * 60, NOW, new Set(['agent-inflight-5']))
    expect(await statusOfRow('bb-inflight-5')).toBe('stale')
  })

  it('writes no history row and does not touch updated_at for the exempt row', async () => {
    await insert('bb-inflight-6', 'agent-inflight-6', 'active', 300)
    const count = async () => Number((await dbx.get<{ n: number }>('SELECT COUNT(*) AS n FROM fleet_blackboard_history WHERE agent_id = ?', 'agent-inflight-6'))!.n)
    const before = await count()
    await markBlackboardStale({}, 60 * 60, 120 * 60, NOW, new Set(['agent-inflight-6']))
    expect(await count()).toBe(before)
    const row = (await dbx.get<{ updated_at: number }>('SELECT updated_at FROM fleet_blackboard WHERE id = ?', 'bb-inflight-6'))!
    expect(Number(row.updated_at)).toBe(NOW - 300 * 60)
  })
})
