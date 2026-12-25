// coverage batch-51: db/tasks.ts (0% covered before this file for these
// four functions): the tenant-scoped task_runs counter and three skill-store
// read helpers. Pure DB-query functions on a real PostgreSQL database, no mocking.
import { describe, it, expect } from 'vitest'
import { useTestDb } from './helpers/with-test-db.js'
import { countTaskRunsBetween, countSkills, listAgentOwnedSkills, listGlobalFleetSkills, createSkill } from '../db/tasks.js'

const { dbx } = useTestDb()

async function insertSchedule(id: string, tenantId: string): Promise<void> {
  await dbx.run("INSERT INTO schedules (id, schedule, agent, tenant_id, created_at, updated_at) VALUES (?, '0 9 * * *', 'agent-a', ?, 0, 0)", id, tenantId)
}

async function insertTaskRun(name: string, agent: string, ts: number, status = 'fired'): Promise<void> {
  await dbx.run('INSERT INTO task_runs (name, agent, ts, status) VALUES (?, ?, ?, ?)', name, agent, ts, status)
}

describe('countTaskRunsBetween', () => {
  it('counts every run at or after fromTs when no upper bound or tenant filter is given', async () => {
    await insertTaskRun('t1', 'agent-a', 1000)
    await insertTaskRun('t2', 'agent-b', 2000)
    await insertTaskRun('t3', 'agent-a', 500) // before fromTs, excluded
    expect(await countTaskRunsBetween(1000)).toBe(2)
  })

  it('excludes runs at or after toTs when an upper bound is given', async () => {
    await insertTaskRun('t1', 'agent-a', 1000)
    await insertTaskRun('t2', 'agent-a', 1999)
    await insertTaskRun('t3', 'agent-a', 2000) // >= toTs, excluded
    expect(await countTaskRunsBetween(1000, 2000)).toBe(2)
  })

  it('narrows to runs of the given tenant\'s schedules, whatever agent ran them', async () => {
    await insertSchedule('s-a', 'tenant-a'); await insertSchedule('s-a2', 'tenant-a'); await insertSchedule('s-b', 'tenant-b')
    await insertTaskRun('s-a', 'agent-a', 1000)
    await insertTaskRun('s-a2', 'shared-agent', 1000) // a shared agent counts for the schedule's tenant
    await insertTaskRun('s-b', 'shared-agent', 1000)
    expect(await countTaskRunsBetween(0, undefined, 'tenant-a')).toBe(2)
    expect(await countTaskRunsBetween(0, undefined, 'tenant-b')).toBe(1)
  })

  it('a tenant with no schedules counts 0', async () => {
    await insertSchedule('s-a', 'tenant-a')
    await insertTaskRun('s-a', 'agent-a', 1000)
    expect(await countTaskRunsBetween(0, undefined, 'tenant-empty')).toBe(0)
  })

  it('a run whose schedule is gone belongs to no tenant (fleet-wide count only)', async () => {
    await insertTaskRun('deleted-task', 'agent-a', 1000)
    expect(await countTaskRunsBetween(0, undefined, 'tenant-a')).toBe(0)
    expect(await countTaskRunsBetween(0)).toBe(1)
  })

  it('the tenant filter composes with the time window', async () => {
    await insertSchedule('s-a', 'tenant-a')
    await insertTaskRun('s-a', 'agent-a', 500)
    await insertTaskRun('s-a', 'agent-a', 1500)
    await insertTaskRun('s-a', 'agent-a', 2500)
    expect(await countTaskRunsBetween(1000, 2000, 'tenant-a')).toBe(1)
  })

  it('no tenant means unfiltered, fleet-wide', async () => {
    await insertTaskRun('t1', 'agent-a', 1000)
    await insertTaskRun('t2', 'agent-b', 1000)
    expect(await countTaskRunsBetween(0, undefined, undefined)).toBe(2)
  })
})

describe('countSkills', () => {
  it('is 0 on an empty table', async () => {
    expect(await countSkills()).toBe(0)
  })

  it('counts every row regardless of tenant or global flag', async () => {
    await createSkill({ id: 's1', name: 'One', content: 'x', tenant_id: 'tenant-a' }, { kind: 'system', id: null })
    await createSkill({ id: 's2', name: 'Two', content: 'x', tenant_id: 'fleet', is_global: true }, { kind: 'system', id: null })
    expect(await countSkills()).toBe(2)
  })
})

describe('listAgentOwnedSkills', () => {
  it('returns only skills whose id is prefixed agent/<agentId>/, ordered by name', async () => {
    await createSkill({ id: 'agent/agent-a/zeta', name: 'Zeta', content: 'x', tenant_id: 'tenant-a' }, { kind: 'system', id: null })
    await createSkill({ id: 'agent/agent-a/alpha', name: 'Alpha', content: 'x', tenant_id: 'tenant-a' }, { kind: 'system', id: null })
    await createSkill({ id: 'agent/agent-b/other', name: 'Other', content: 'x', tenant_id: 'tenant-b' }, { kind: 'system', id: null })
    await createSkill({ id: 'global-skill', name: 'Global', content: 'x', tenant_id: 'fleet', is_global: true }, { kind: 'system', id: null })

    const rows = await listAgentOwnedSkills('agent-a')
    expect(rows.map((r) => r.id)).toEqual(['agent/agent-a/alpha', 'agent/agent-a/zeta'])
  })

  it('a prefix must match a FULL path segment, not just a string prefix', async () => {
    // agent-a's prefix must not accidentally match agent-ab's skills.
    await createSkill({ id: 'agent/agent-ab/x', name: 'X', content: 'x', tenant_id: 'tenant-a' }, { kind: 'system', id: null })
    const rows = await listAgentOwnedSkills('agent-a')
    expect(rows).toHaveLength(0)
  })

  it('returns an empty array when the agent owns no skills', async () => {
    expect(await listAgentOwnedSkills('nobody')).toEqual([])
  })
})

describe('listGlobalFleetSkills', () => {
  it('returns only is_global=1 skills scoped to the fleet tenant', async () => {
    await createSkill({ id: 'g1', name: 'Fleet A', content: 'x', tenant_id: 'fleet', is_global: true }, { kind: 'system', id: null })
    await createSkill({ id: 'g2', name: 'Fleet B', content: 'x', tenant_id: 'fleet', is_global: true }, { kind: 'system', id: null })
    await createSkill({ id: 'tenant-only', name: 'Tenant', content: 'x', tenant_id: 'tenant-a', is_global: false }, { kind: 'system', id: null })
    // is_global=1 but NOT tenant_id='fleet': must not qualify.
    await createSkill({ id: 'stray-global', name: 'Stray', content: 'x', tenant_id: 'tenant-b', is_global: true }, { kind: 'system', id: null })

    const rows = await listGlobalFleetSkills()
    expect(rows.map((r) => r.id).sort()).toEqual(['g1', 'g2'])
  })

  it('returns an empty array when no fleet-global skills exist', async () => {
    await createSkill({ id: 'tenant-only', name: 'Tenant', content: 'x', tenant_id: 'tenant-a' }, { kind: 'system', id: null })
    expect(await listGlobalFleetSkills()).toEqual([])
  })
})
