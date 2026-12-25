import { describe, it, expect } from 'vitest'
import {
  activatePlanForAgent, deactivatePlanForAgent, touchActivePlanHeartbeat, getActivePlanForAgent, listActivePlansForAgents, sweepStaleActivePlans, replaceClaudePlanRows, deleteClaudePlanRow, listClaudePlanRows, upsertBlackboard, markBlackboardStale, findBlackboardRowByAgent,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// #886: claude_plans_registry (DB mirror) + agent_active_plans (per-agent
// binding lifecycle). See db/claude-plans.ts header for why the registry is a
// mirror, not the operational source of truth.

const { dbx } = useTestDb()

// replaceClaudePlanRows replaces the WHOLE table -- seed every id a test
// needs in one call, not one call per id (a later call would drop earlier ids).
async function seedPlans(...ids: string[]) {
  await replaceClaudePlanRows(ids.map((id) => ({ id, label: `Team ${id}`, configDir: '/tmp/x', planType: 'team' as const, channelsAllowed: true })))
}

describe('claude_plans_registry mirror', () => {
  it('replaceClaudePlanRows replaces the whole table, not just appends', async () => {
    await replaceClaudePlanRows([{ id: 'p1', label: 'P1', configDir: '/a', planType: 'personal', channelsAllowed: false }])
    await replaceClaudePlanRows([{ id: 'p2', label: 'P2', configDir: '/b', planType: 'team', channelsAllowed: true }])
    const rows = await listClaudePlanRows()
    expect(rows.map((r) => r.id)).toEqual(['p2'])
  })

  it('deleteClaudePlanRow cascades: an agent bound to the deleted plan loses its binding', async () => {
    await seedPlans('p1', 'p2')
    await activatePlanForAgent('agent-a', 'p1', 'manual')
    await activatePlanForAgent('agent-b', 'p2', 'manual')
    await deleteClaudePlanRow('p1')
    expect(await getActivePlanForAgent('agent-a')).toBeNull()
    expect((await getActivePlanForAgent('agent-b'))?.id).toBe('p2')
  })

  it('replaceClaudePlanRows also cascades: dropping a plan id from a bulk replace removes its bindings too', async () => {
    await seedPlans('p1', 'p2')
    await activatePlanForAgent('agent-a', 'p1', 'manual')
    await activatePlanForAgent('agent-b', 'p2', 'manual')
    await replaceClaudePlanRows([{ id: 'p2', label: 'P2', configDir: '/b', planType: 'team', channelsAllowed: true }])
    expect(await getActivePlanForAgent('agent-a')).toBeNull()
    expect((await getActivePlanForAgent('agent-b'))?.id).toBe('p2')
  })
})

describe('agent_active_plans lifecycle', () => {
  it('activatePlanForAgent then getActivePlanForAgent round-trips label/type/channelsAllowed', async () => {
    await seedPlans('team-a')
    await activatePlanForAgent('agent-a', 'team-a', 'rotation')
    const plan = await getActivePlanForAgent('agent-a')
    expect(plan).toMatchObject({ id: 'team-a', label: 'Team team-a', planType: 'team', channelsAllowed: true, source: 'rotation', planUnresolved: false })
  })

  it('re-activating the same agent replaces (not duplicates) its binding', async () => {
    await seedPlans('p1', 'p2')
    await activatePlanForAgent('agent-a', 'p1', 'manual')
    await activatePlanForAgent('agent-a', 'p2', 'rotation')
    const plan = await getActivePlanForAgent('agent-a')
    expect(plan?.id).toBe('p2')
    expect(plan?.source).toBe('rotation')
  })

  it('deactivatePlanForAgent removes the binding; a second call is a safe no-op', async () => {
    await seedPlans('p1')
    await activatePlanForAgent('agent-a', 'p1', 'manual')
    await activatePlanForAgent('agent-b', 'p1', 'manual')
    await deactivatePlanForAgent('agent-a')
    expect(await getActivePlanForAgent('agent-a')).toBeNull()
    await expect(deactivatePlanForAgent('agent-a')).resolves.toBeUndefined()
    expect(await getActivePlanForAgent('agent-b')).not.toBeNull()
  })

  it('activatePlanForAgent rejects an unknown plan id (the foreign key on plan_id)', async () => {
    await expect(activatePlanForAgent('agent-a', 'ghost-plan', 'manual')).rejects.toThrow(/foreign key/i)
  })

  // getActivePlanForAgent's planUnresolved fallback (LEFT JOIN, not INNER) is
  // deliberately untestable here: with the foreign key on plan_id enforced, no
  // SQL path through this module -- or even a raw DELETE -- can leave
  // agent_active_plans pointing at a row claude_plans_registry no longer has,
  // so the branch has no reachable in-process repro. It stays as
  // defense-in-depth for a row from before the constraint.

  it('listActivePlansForAgents bulk-resolves several agents in one call, and skips agents with no binding', async () => {
    await seedPlans('p1')
    await activatePlanForAgent('agent-a', 'p1', 'manual')
    await activatePlanForAgent('agent-b', 'p1', 'rotation')
    await activatePlanForAgent('agent-d', 'p1', 'manual') // bound, but not asked for
    const map = await listActivePlansForAgents(['agent-a', 'agent-b', 'agent-c'])
    expect(map.has('agent-a')).toBe(true)
    expect(map.has('agent-b')).toBe(true)
    expect(map.has('agent-c')).toBe(false)
    expect(map.has('agent-d')).toBe(false)
  })

  it('listActivePlansForAgents returns an empty map for an empty input without querying', async () => {
    expect((await listActivePlansForAgents([])).size).toBe(0)
  })

  it('sweepStaleActivePlans drops only bindings whose last_heartbeat exceeds the ttl', async () => {
    await seedPlans('p1')
    const nowSec = 1_000_000
    await activatePlanForAgent('agent-a', 'p1', 'manual')
    // Backdate agent-a's heartbeat directly (activatePlanForAgent always stamps "now").
    await dbx.run('UPDATE agent_active_plans SET last_heartbeat = ? WHERE agent_id = ?', nowSec - 200 * 60, 'agent-a')
    await activatePlanForAgent('agent-b', 'p1', 'manual')
    await dbx.run('UPDATE agent_active_plans SET last_heartbeat = ? WHERE agent_id = ?', nowSec - 10 * 60, 'agent-b')

    const swept = await sweepStaleActivePlans(90, nowSec)
    expect(swept).toBe(1)
    expect(await getActivePlanForAgent('agent-a')).toBeNull()
    expect(await getActivePlanForAgent('agent-b')).not.toBeNull()
  })

  it('touchActivePlanHeartbeat refreshes last_heartbeat without touching source/activated_at', async () => {
    await seedPlans('p1')
    await activatePlanForAgent('agent-a', 'p1', 'rotation')
    const before = (await getActivePlanForAgent('agent-a'))!
    await touchActivePlanHeartbeat('agent-a')
    const after = (await getActivePlanForAgent('agent-a'))!
    expect(after.source).toBe('rotation')
    expect(after.activatedAt).toBe(before.activatedAt)
  })
})

describe('blackboard integration (design section 3A)', () => {
  it('upsertBlackboard status=done deactivates the agent plan binding', async () => {
    await seedPlans('p1')
    await activatePlanForAgent('agent-a', 'p1', 'manual')
    await activatePlanForAgent('agent-b', 'p1', 'manual')
    await upsertBlackboard('agent-a', { status: 'active', summary: 'working' })
    expect(await getActivePlanForAgent('agent-a')).not.toBeNull() // still active, not done yet
    await upsertBlackboard('agent-a', { status: 'done', summary: 'finished' })
    expect(await getActivePlanForAgent('agent-a')).toBeNull()
    expect(await getActivePlanForAgent('agent-b')).not.toBeNull()
  })

  it('a no-op done->done upsert does not error and stays deactivated', async () => {
    await seedPlans('p1')
    await activatePlanForAgent('agent-a', 'p1', 'manual')
    await upsertBlackboard('agent-a', { status: 'done', summary: 'finished' })
    await expect(upsertBlackboard('agent-a', { status: 'done', summary: 'finished' })).resolves.toMatchObject({ status: 'done' })
    expect(await getActivePlanForAgent('agent-a')).toBeNull()
  })

  it('markBlackboardStale deactivates the plan binding of every row it marks stale', async () => {
    await seedPlans('p1')
    await activatePlanForAgent('agent-a', 'p1', 'manual')
    await activatePlanForAgent('agent-b', 'p1', 'manual') // no blackboard row: nothing to mark stale
    await upsertBlackboard('agent-a', { status: 'active', summary: 'working' })
    const nowSec = Math.floor(Date.now() / 1000)
    await markBlackboardStale({}, 60, 120, nowSec + 4000)
    expect((await findBlackboardRowByAgent('agent-a'))?.status).toBe('stale')
    expect(await getActivePlanForAgent('agent-a')).toBeNull()
    expect(await getActivePlanForAgent('agent-b')).not.toBeNull()
  })
})
