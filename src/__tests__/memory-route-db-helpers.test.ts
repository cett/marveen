// Real-DB checks for the read helpers behind the /api/memories routes. The
// route tests stub these out, so the tenant narrowing and the link/degree
// shape are pinned here against actual SQL.
import { describe, it, expect } from 'vitest'
import {
  dbx,
  searchMemoriesLikeForAgent,
  searchMemoriesLike,
  listUpdatedSinceLastReadIds,
  listRecentMemoryIdsForAgent,
  listMemoryGraphNodes,
  listMemoryGraphNodesInWindow,
  listMemoryLinksAmong,
  listMemoryLinkDegrees,
  listCategoryChangesInWindow,
  getMemoryDetailRow,
  countMemoryReads,
  listMemoryNeighbors,
  listMemoryCategoryHistory,
  getImportMetaForShadow,
  getMemoryById,
  getMemoryOwnerRow,
  deleteMemoryRow,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

async function seed(
  content: string,
  agent: string,
  tenant: string,
  opts: { category?: string; createdAt?: number; accessedAt?: number; updatedAt?: number | null } = {},
): Promise<number> {
  const createdAt = opts.createdAt ?? 1000
  const row = await dbx.get<{ id: number }>(
    `INSERT INTO memories (chat_id, topic_key, content, sector, salience, created_at, accessed_at, updated_at, agent_id, category, auto_generated, keywords, tenant_id)
     VALUES ('0', NULL, ?, 'semantic', 1.0, ?, ?, ?, ?, ?, 0, 'kw', ?) RETURNING id`,
    content, createdAt, opts.accessedAt ?? createdAt, opts.updatedAt ?? null, agent, opts.category ?? 'warm', tenant,
  )
  return Number(row!.id)
}

async function link(src: number, dst: number, weight: number, createdAt = 1100): Promise<void> {
  await dbx.run("INSERT INTO memory_links (src_id, dst_id, link_type, weight, created_at) VALUES (?, ?, 'explicit', ?, ?)",
    src, dst, weight, createdAt)
}

async function insertSpanRead(agent: string, memoryId: number, readAt: number, context: string): Promise<void> {
  await dbx.run('INSERT INTO span_reads (agent_id, memory_id, read_at, context) VALUES (?, ?, ?, ?)', agent, memoryId, readAt, context)
}

async function insertVersion(memoryId: number, category: string, changedAt: number, changeType: string): Promise<void> {
  await dbx.run(
    "INSERT INTO memory_versions (memory_id, content, category, keywords, changed_at, changed_by, change_type) VALUES (?, 'x', ?, NULL, ?, 'sys', ?)",
    memoryId, category, changedAt, changeType,
  )
}

describe('LIKE fallbacks', () => {
  it('agent variant matches own and shared rows, narrowed to the tenant', async () => {
    await seed('needle own', 'agent-a', 'tenant-a')
    await seed('needle shared', 'agent-b', 'tenant-a', { category: 'shared' })
    await seed('needle other agent', 'agent-b', 'tenant-a')
    await seed('needle other tenant', 'agent-a', 'tenant-b')
    const got = (await searchMemoriesLikeForAgent('agent-a', 'needle', 10, 'tenant-a')).map((m) => m.content).sort()
    expect(got).toEqual(['needle own', 'needle shared'])
  })

  it('agent variant is unscoped without a tenant id', async () => {
    await seed('needle one', 'agent-a', 'tenant-a')
    await seed('needle two', 'agent-a', 'tenant-b')
    expect(await searchMemoriesLikeForAgent('agent-a', 'needle', 10)).toHaveLength(2)
  })

  it('plain variant narrows to the tenant and honours the limit', async () => {
    await seed('needle a1', 'agent-a', 'tenant-a', { accessedAt: 10 })
    await seed('needle a2', 'agent-a', 'tenant-a', { accessedAt: 20 })
    await seed('needle b1', 'agent-a', 'tenant-b')
    expect(await searchMemoriesLike('needle', 10, 'tenant-a')).toHaveLength(2)
    expect((await searchMemoriesLike('needle', 1, 'tenant-a')).map((m) => m.content)).toEqual(['needle a2'])
    expect(await searchMemoriesLike('needle', 10)).toHaveLength(3)
  })
})

describe('listUpdatedSinceLastReadIds', () => {
  it('returns only memories updated after the agent last read them', async () => {
    const fresh = await seed('fresh', 'agent-a', 'default', { updatedAt: 500 })
    const read = await seed('already read', 'agent-a', 'default', { updatedAt: 500 })
    const never = await seed('never read', 'agent-a', 'default', { updatedAt: 500 })
    await insertSpanRead('agent-a', fresh, 400, 'direct')
    await insertSpanRead('agent-a', read, 600, 'direct')
    // another agent's read must not count
    await insertSpanRead('agent-b', fresh, 900, 'direct')
    expect((await listUpdatedSinceLastReadIds('agent-a', [fresh, read, never])).sort()).toEqual([fresh, never].sort())
  })
})

describe('graph nodes', () => {
  it('listMemoryGraphNodes: tenant + agent narrowing, newest access first, limit', async () => {
    const a1 = await seed('a1', 'agent-a', 'tenant-a', { accessedAt: 10 })
    const a2 = await seed('a2', 'agent-a', 'tenant-a', { accessedAt: 20 })
    await seed('b1', 'agent-a', 'tenant-b', { accessedAt: 30 })
    const c1 = await seed('c1', 'agent-b', 'tenant-a', { accessedAt: 40 })
    expect((await listMemoryGraphNodes(10, undefined, 'tenant-a')).map((n) => n.id)).toEqual([c1, a2, a1])
    expect((await listMemoryGraphNodes(10, 'agent-a', 'tenant-a')).map((n) => n.id)).toEqual([a2, a1])
    expect((await listMemoryGraphNodes(1, 'agent-a', 'tenant-a')).map((n) => n.id)).toEqual([a2])
    expect(await listMemoryGraphNodes(10, 'agent-a')).toHaveLength(3)
    expect(await listMemoryGraphNodes(10)).toHaveLength(4)
  })

  it('listMemoryGraphNodesInWindow: window bounds inclusive, tenant narrowing, oldest first', async () => {
    const early = await seed('early', 'agent-a', 'tenant-a', { createdAt: 100 })
    const edge = await seed('edge', 'agent-a', 'tenant-a', { createdAt: 200 })
    await seed('late', 'agent-a', 'tenant-a', { createdAt: 900 })
    await seed('other tenant', 'agent-a', 'tenant-b', { createdAt: 150 })
    expect((await listMemoryGraphNodesInWindow(100, 200, undefined, 'tenant-a')).map((n) => n.id)).toEqual([early, edge])
    expect(await listMemoryGraphNodesInWindow(100, 200, 'agent-b', 'tenant-a')).toEqual([])
    expect(await listMemoryGraphNodesInWindow(100, 200)).toHaveLength(3)
  })
})

describe('links', () => {
  it('listMemoryLinksAmong keeps only edges with both ends in the set and weight >= min', async () => {
    const a = await seed('a', 'agent-a', 'default')
    const b = await seed('b', 'agent-a', 'default')
    const c = await seed('c', 'agent-a', 'default')
    await link(a, b, 0.9)
    await link(a, c, 0.5) // below threshold
    expect((await listMemoryLinksAmong([a, b], 0.75)).map((e) => [e.src_id, e.dst_id])).toEqual([[a, b]])
    expect(await listMemoryLinksAmong([a], 0.75)).toEqual([]) // dst outside the set
    expect(await listMemoryLinksAmong([], 0.75)).toEqual([])
  })

  it('listMemoryLinkDegrees counts outgoing edges per source above the threshold', async () => {
    const a = await seed('a', 'agent-a', 'default')
    const b = await seed('b', 'agent-a', 'default')
    const c = await seed('c', 'agent-a', 'default')
    await link(a, b, 0.9)
    await link(a, c, 0.8)
    await link(b, c, 0.4)
    expect(await listMemoryLinkDegrees([a, b, c], 0.75)).toEqual([{ src_id: a, degree: 2 }])
    expect(await listMemoryLinkDegrees([], 0.75)).toEqual([])
  })

  it('listMemoryNeighbors returns up to 5 strongest per direction, weight >= 0.75', async () => {
    const hub = await seed('hub', 'agent-a', 'default')
    const out = await seed('out', 'agent-a', 'default')
    const inn = await seed('in', 'agent-a', 'default')
    const weak = await seed('weak', 'agent-a', 'default')
    await link(hub, out, 0.9)
    await link(inn, hub, 0.8)
    await link(hub, weak, 0.5)
    const got = await listMemoryNeighbors(hub)
    expect(got.map((n) => [n.id, n.direction])).toEqual([[out, 'outgoing'], [inn, 'incoming']])
  })
})

describe('version history', () => {
  it('listCategoryChangesInWindow filters by type, window and id set', async () => {
    const a = await seed('a', 'agent-a', 'default')
    const b = await seed('b', 'agent-a', 'default')
    await insertVersion(a, 'cold', 150, 'category_change')
    await insertVersion(a, 'cold', 160, 'update') // wrong type
    await insertVersion(a, 'warm', 999, 'category_change') // outside window
    await insertVersion(b, 'cold', 150, 'category_change') // outside id set
    expect(await listCategoryChangesInWindow([a], 100, 200)).toEqual([{ memory_id: a, changed_at: 150, category: 'cold' }])
    expect(await listCategoryChangesInWindow([], 100, 200)).toEqual([])
  })

  it('listMemoryCategoryHistory returns category_change rows oldest first', async () => {
    const a = await seed('a', 'agent-a', 'default')
    await insertVersion(a, 'warm', 300, 'category_change')
    await insertVersion(a, 'cold', 100, 'category_change')
    await insertVersion(a, 'hot', 200, 'update')
    expect((await listMemoryCategoryHistory(a)).map((r) => r.category)).toEqual(['cold', 'warm'])
  })
})

describe('single-row helpers', () => {
  it('detail row, read count and by-id lookup', async () => {
    const a = await seed('detail me', 'agent-a', 'tenant-a')
    await insertSpanRead('agent-a', a, 5, 'direct')
    await insertSpanRead('agent-b', a, 6, 'search')
    expect((await getMemoryDetailRow(a))?.content).toBe('detail me')
    expect(await getMemoryDetailRow(a + 100)).toBeUndefined()
    expect(await countMemoryReads(a)).toBe(2)
    expect((await getMemoryById(a))?.tenant_id).toBe('tenant-a')
    expect(await getMemoryById(a + 100)).toBeUndefined()
  })

  it('owner row exposes agent, tenant and category; delete removes exactly that row', async () => {
    const a = await seed('a', 'agent-a', 'tenant-a')
    const b = await seed('b', 'agent-b', 'tenant-b', { category: 'shared' })
    expect(await getMemoryOwnerRow(a)).toEqual({ agent_id: 'agent-a', tenant_id: 'tenant-a', category: 'warm' })
    expect(await getMemoryOwnerRow(b)).toEqual({ agent_id: 'agent-b', tenant_id: 'tenant-b', category: 'shared' })
    expect(await getMemoryOwnerRow(a + 100)).toBeUndefined()
    expect(await deleteMemoryRow(a)).toBe(1)
    expect(await deleteMemoryRow(a)).toBe(0)
    expect(await getMemoryById(b)).toBeDefined()
  })

  it('getImportMetaForShadow resolves file and source label, null when absent', async () => {
    const shadow = await seed('shadow', 'import', 'default')
    await dbx.run("INSERT INTO import_sources (id, type, path, label, interval_hours, enabled, created_at, updated_at, tenant_id) VALUES ('src1', 'local', '/docs', 'Docs', 4, 1, 1, 1, 'default')")
    await dbx.run("INSERT INTO import_memories (id, source_id, file_path, file_name, content_hash, content, last_seen_at, created_at, updated_at, memory_shadow_id) VALUES ('im1', 'src1', '/docs/a.md', 'a.md', 'h', 'c', 1, 1, 1, ?)", shadow)
    expect(await getImportMetaForShadow(shadow)).toEqual({ file_name: 'a.md', file_path: '/docs/a.md', source_label: 'Docs' })
    expect(await getImportMetaForShadow(shadow + 100)).toBeUndefined()
  })
})

describe('listRecentMemoryIdsForAgent', () => {
  it('returns the agent ids newest-accessed first, capped by the limit', async () => {
    const a1 = await seed('a1', 'agent-a', 'default', { accessedAt: 10 })
    const a2 = await seed('a2', 'agent-a', 'default', { accessedAt: 20 })
    await seed('b1', 'agent-b', 'default', { accessedAt: 30 })
    expect(await listRecentMemoryIdsForAgent('agent-a', 10)).toEqual([a2, a1])
    expect(await listRecentMemoryIdsForAgent('agent-a', 1)).toEqual([a2])
  })
})
