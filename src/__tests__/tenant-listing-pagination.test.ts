import { describe, it, expect, beforeEach } from 'vitest'
import { listAgentMessages, getAgentConversation, getPendingMessages, searchMemories, searchMemoriesLike, dbx } from '../db.js'
import type { Memory } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

describe('tenant listing pagination', () => {
  beforeEach(async () => {
    // alpha talks in tenant-b too: a conversation listing that drops the tenant filter must show that row
    await dbx.run("INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, tenant_id) VALUES (?, ?, ?, 'pending', ?, ?)", 'alpha', 'beta', 'msg-b-alpha', 200, 'tenant-b')
    // 6 messages for tenant-a, 6 for tenant-b, LIMIT=5 in tests
    for (let i = 1; i <= 6; i++) {
      await dbx.run("INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, tenant_id) VALUES (?, ?, ?, 'pending', ?, ?)", 'alpha', 'beta', `msg-a-${i}`, i, 'tenant-a')
      await dbx.run("INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, tenant_id) VALUES (?, ?, ?, 'pending', ?, ?)", 'gamma', 'delta', `msg-b-${i}`, i + 100, 'tenant-b')
    }
  })

  it('listAgentMessages(5) returns 5 rows for admin (no tenant filter)', async () => {
    const rows = await listAgentMessages(5)
    expect(rows).toHaveLength(5)
  })

  it('listAgentMessages(5, tenant-a) returns 5 rows all from tenant-a (SQL filters before LIMIT)', async () => {
    // Critical: with SQL push-down, LIMIT applies AFTER the WHERE tenant_id=? clause.
    // Without push-down, LIMIT=5 from 12 total would include tenant-b rows, then the
    // JS filter would return fewer than 5 -- starving the tenant-scoped caller.
    const rows = await listAgentMessages(5, 'tenant-a')
    expect(rows).toHaveLength(5)
    expect(rows.every(m => m.tenant_id === 'tenant-a')).toBe(true)
  })

  it('listAgentMessages(10, tenant-a) returns exactly 6 rows (all of tenant-a)', async () => {
    const rows = await listAgentMessages(10, 'tenant-a')
    expect(rows).toHaveLength(6)
    expect(rows.every(m => m.tenant_id === 'tenant-a')).toBe(true)
  })

  it('listAgentMessages(10, tenant-b) returns exactly 7 rows (all of tenant-b)', async () => {
    const rows = await listAgentMessages(10, 'tenant-b')
    expect(rows).toHaveLength(7)
    expect(rows.every(m => m.tenant_id === 'tenant-b')).toBe(true)
  })

  it('getAgentConversation(alpha, 10, undefined, tenant-a) returns only tenant-a rows', async () => {
    const rows = await getAgentConversation('alpha', 10, undefined, 'tenant-a')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every(m => m.tenant_id === 'tenant-a')).toBe(true)
  })

  it('getPendingMessages(undefined, tenant-a) returns only tenant-a pending rows', async () => {
    const rows = await getPendingMessages(undefined, 'tenant-a')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every(m => m.tenant_id === 'tenant-a')).toBe(true)
  })
})

describe('tenant memory search pagination (q-only branch)', () => {
  beforeEach(async () => {
    // 4 memories for tenant-a with searchable content, 4 for tenant-b
    for (let i = 1; i <= 4; i++) {
      await dbx.run("INSERT INTO memories (chat_id, agent_id, category, sector, content, created_at, accessed_at, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", 'test-chat', 'test-agent', 'warm', 'semantic', `uniquetoken alpha content ${i}`, i, i, 'tenant-a')
      await dbx.run("INSERT INTO memories (chat_id, agent_id, category, sector, content, created_at, accessed_at, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", 'test-chat', 'test-agent', 'warm', 'semantic', `uniquetoken beta content ${i}`, i + 100, i + 100, 'tenant-b')
    }
  })

  it('searchMemories with tenantId=tenant-a returns only tenant-a rows', async () => {
    const rows = await searchMemories('uniquetoken', 'test-chat', 10, 'tenant-a')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every(m => (m as Memory & { tenant_id?: string }).tenant_id === 'tenant-a')).toBe(true)
  })

  it('searchMemories with tenantId=tenant-b returns only tenant-b rows', async () => {
    const rows = await searchMemories('uniquetoken', 'test-chat', 10, 'tenant-b')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every(m => (m as Memory & { tenant_id?: string }).tenant_id === 'tenant-b')).toBe(true)
  })

  it('LIKE fallback: tenant filter in SQL before LIMIT returns only correct tenant rows', async () => {
    // The function of the q-only LIKE fallback branch of the memories route. The tenant-b rows are the newer
    // ones: a filter applied after the LIMIT would leave this page empty.
    const rows = (await searchMemoriesLike('uniquetoken', 4, 'tenant-a')) as (Memory & { tenant_id?: string })[]
    expect(rows).toHaveLength(4)
    expect(rows.every(m => m.tenant_id === 'tenant-a')).toBe(true)
  })
})

