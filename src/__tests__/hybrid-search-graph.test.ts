/**
 * F3 integration tests: link-aware hybridSearch 1-hop traversal.
 *
 * Uses the real database (useTestDb) and pre-inserted memory_links
 * to verify the graph expansion logic without mocking internal functions.
 * FTS is relied upon for direct hits; links supply the neighbor expansion.
 */
import { describe, it, expect } from 'vitest'
import {
  dbx,
  hybridSearch, upsertMemoryLink,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

const AGENT = 'agent-graph-test'

async function insertMemory(content: string): Promise<number> {
  const row = await dbx.get<{ id: number }>(
    `INSERT INTO memories (chat_id, content, sector, salience, category, agent_id, auto_generated, created_at, accessed_at, keywords)
     VALUES ('chat-1', ?, 'semantic', 1, 'warm', ?, 0, unixepoch(), unixepoch(), ?) RETURNING id`,
    content, AGENT, content.split(' ').join(','),
  )
  return Number(row!.id)
}

describe('hybridSearch graph traversal (F3)', () => {
  it('linked neighbor of a direct FTS hit appears in results', async () => {
    // "alpha" appears in FTS; "omega unique xyz" does NOT
    const alpha = await insertMemory('alpha unique keyword fts hit here')
    const omega = await insertMemory('omega unique xyz not matching the fts query')
    await upsertMemoryLink(alpha, omega, 'semantic', 0.95)

    const results = await hybridSearch(AGENT, 'alpha unique keyword', 10)
    const ids = results.map(r => r.id)
    expect(ids).toContain(alpha)
    expect(ids).toContain(omega)
  })

  it('direct hit ranks before its linked neighbor', async () => {
    const direct = await insertMemory('directhit xq9z7 special term fts ranking')
    const neighbor = await insertMemory('neighbor xq9z7 does not match the fts query directly here')
    await upsertMemoryLink(direct, neighbor, 'semantic', 0.9)

    const results = await hybridSearch(AGENT, 'directhit xq9z7 special term', 10)
    const directIdx = results.findIndex(r => r.id === direct)
    const neighborIdx = results.findIndex(r => r.id === neighbor)
    // Both must be present
    expect(directIdx).toBeGreaterThanOrEqual(0)
    expect(neighborIdx).toBeGreaterThanOrEqual(0)
    // Direct hit must rank above its neighbor
    expect(directIdx).toBeLessThan(neighborIdx)
  })

  it('memory already in FTS hits is not duplicated via graph traversal', async () => {
    const m1 = await insertMemory('dupltest zyxw7 first memory with shared terms')
    const m2 = await insertMemory('dupltest zyxw7 second memory also matches fts')
    // m2 is a FTS hit AND a link-neighbor of m1
    await upsertMemoryLink(m1, m2, 'semantic', 0.85)

    const results = await hybridSearch(AGENT, 'dupltest zyxw7', 10)
    const m2Count = results.filter(r => r.id === m2).length
    expect(m2Count).toBe(1)
  })

  it('respects the limit parameter after graph expansion', async () => {
    // Create enough memories + links to potentially exceed the limit
    const hub = await insertMemory('hubnode kq8v3 central memory term')
    for (let i = 0; i < 8; i++) {
      const spoke = await insertMemory(`spoke ${i} kq8v3 connected memory node`)
      await upsertMemoryLink(hub, spoke, 'semantic', 0.8)
    }
    const results = await hybridSearch(AGENT, 'hubnode kq8v3', 3)
    expect(results.length).toBeLessThanOrEqual(3)
  })

  it('returns empty when no matches and no links', async () => {
    const results = await hybridSearch(AGENT, 'zzz_no_such_term_exists_qx99z_nowhere', 10)
    // Filter to only our test agent's results
    expect(results.filter(r => r.agent_id === AGENT)).toEqual([])
  })
})
