// Real-DB checks for the blackboard reads that the route tests stub out: the
// tenant narrowing of listBlackboardRows and the per-agent aggregates behind
// the staleness signals.
import { describe, it, expect } from 'vitest'
import {
  dbx,
  listBlackboardRows,
  getLastOutboundMessageTimes,
  getLastBlackboardChangeTimes,
  blackboardRowExistsForAgent,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

async function seedRow(agentId: string, tenantId: string, updatedAt: number): Promise<void> {
  await dbx.run(
    "INSERT INTO fleet_blackboard (id, agent_id, status, summary, tenant_id, updated_at) VALUES (?, ?, 'active', 's', ?, ?)",
    `bb-${agentId}`, agentId, tenantId, updatedAt,
  )
}

describe('listBlackboardRows', () => {
  it('returns every tenant when unfiltered, newest first', async () => {
    await seedRow('agent-a', 'tenant-a', 100)
    await seedRow('agent-b', 'tenant-b', 200)
    expect((await listBlackboardRows(10, null)).map((r) => r.agent_id)).toEqual(['agent-b', 'agent-a'])
  })

  it('narrows to one tenant and never leaks another tenant\'s rows', async () => {
    await seedRow('agent-a', 'tenant-a', 100)
    await seedRow('agent-b', 'tenant-b', 200)
    expect((await listBlackboardRows(10, 'tenant-a')).map((r) => r.agent_id)).toEqual(['agent-a'])
    expect(await listBlackboardRows(10, 'tenant-c')).toEqual([])
  })

  it('honours the limit', async () => {
    await seedRow('agent-a', 'tenant-a', 100)
    await seedRow('agent-b', 'tenant-a', 200)
    expect((await listBlackboardRows(1, 'tenant-a')).map((r) => r.agent_id)).toEqual(['agent-b'])
  })
})

describe('blackboardRowExistsForAgent', () => {
  it('is true only for an agent with a row', async () => {
    await seedRow('agent-a', 'tenant-a', 100)
    expect(await blackboardRowExistsForAgent('agent-a')).toBe(true)
    expect(await blackboardRowExistsForAgent('agent-z')).toBe(false)
  })
})

describe('signal aggregates', () => {
  it('returns the latest outbound message per sender after the cutoff', async () => {
    const ins = (from: string, at: number) => dbx.run(
      "INSERT INTO agent_messages (from_agent, to_agent, content, created_at) VALUES (?, 'x', 'm', ?)", from, at,
    )
    await ins('agent-a', 1000)
    await ins('agent-a', 3000)
    await ins('agent-b', 500)
    expect(await getLastOutboundMessageTimes(['agent-a', 'agent-b'], 900)).toEqual([{ agent_id: 'agent-a', last_msg_at: 3000 }])
  })

  it('returns the latest history change per agent', async () => {
    const ins = (agent: string, at: number) => dbx.run(
      "INSERT INTO fleet_blackboard_history (agent_id, status, summary, tenant_id, created_at) VALUES (?, 'active', 's', 'tenant-a', ?)",
      agent, at,
    )
    await ins('agent-a', 10)
    await ins('agent-a', 30)
    expect(await getLastBlackboardChangeTimes(['agent-a', 'agent-b'])).toEqual([{ agent_id: 'agent-a', last_changed_at: 30 }])
  })
})
