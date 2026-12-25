// counts.new_hot_memories_1h is tenant-scoped: a tenant gets its own fresh hot memories of the main agent, an unscoped read
// (admin, no ?tenant=) counts every tenant, and the window is one hour. PostgreSQL, the shipped statement with the tenant clause.
import { beforeEach, describe, expect, it } from 'vitest'
import { countNewHotMemories } from '../db/agents.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

const insertMem = async (content: string, tenant: string, createdAt: number): Promise<void> => {
  await dbx.run("INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, tenant_id) VALUES ('c', ?, 'semantic', ?, ?, 'agent-main', 'hot', ?)", content, createdAt, createdAt, tenant)
}

beforeEach(async () => {
  const now = Math.floor(Date.now() / 1000)
  await insertMem('hot t1 fresh', 'tenant-t1', now - 60)
  await insertMem('hot t2 fresh', 'tenant-t2', now - 60)
  await insertMem('hot t1 old', 'tenant-t1', now - 7200)
})

describe('counts.new_hot_memories_1h is tenant-scoped', () => {
  it('a tenant counts its own fresh hot memories only', async () => {
    expect(await countNewHotMemories('agent-main', 'tenant-t1')).toBe(1)
    expect(await countNewHotMemories('agent-main', 'tenant-t2')).toBe(1)
  })

  it('an unscoped read (admin, every tenant) counts both fresh memories, and still not the old one', async () => {
    expect(await countNewHotMemories('agent-main', null)).toBe(2)
  })
})
