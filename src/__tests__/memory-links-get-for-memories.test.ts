/**
 * Tests for getLinksForMemories (db/vector.ts): returns all memory_links
 * edges touching any id in the given set, used by the dashboard graph view.
 * Uses the real database (useTestDb, same pattern as memory-links-integration.test.ts).
 */
import { describe, it, expect } from 'vitest'
import {
  dbx,
  upsertMemoryLink, getLinksForMemories,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

const AGENT = 'agent-links-for-memories-test'

async function insertMemory(content: string): Promise<number> {
  const row = await dbx.get<{ id: number }>(
    `INSERT INTO memories (chat_id, content, sector, salience, category, agent_id, auto_generated, created_at, accessed_at)
     VALUES ('chat-1', ?, 'semantic', 1, 'warm', ?, 0, unixepoch(), unixepoch()) RETURNING id`,
    content, AGENT,
  )
  return Number(row!.id)
}

describe('getLinksForMemories', () => {
  it('returns an empty array for an empty id list without querying the DB', async () => {
    expect(await getLinksForMemories([])).toEqual([])
  })

  it('returns links where the id is the src', async () => {
    const a = await insertMemory('a')
    const b = await insertMemory('b')
    await upsertMemoryLink(a, b, 'semantic', 0.5)
    const links = await getLinksForMemories([a])
    expect(links).toHaveLength(1)
    expect(links[0].src_id).toBe(a)
    expect(links[0].dst_id).toBe(b)
  })

  it('returns links where the id is the dst', async () => {
    const a = await insertMemory('c')
    const b = await insertMemory('d')
    await upsertMemoryLink(a, b, 'explicit', 0.6)
    const links = await getLinksForMemories([b])
    expect(links).toHaveLength(1)
    expect(links[0].src_id).toBe(a)
    expect(links[0].dst_id).toBe(b)
  })

  it('does not duplicate a link when both endpoints are in the id set', async () => {
    const a = await insertMemory('e')
    const b = await insertMemory('f')
    await upsertMemoryLink(a, b, 'semantic', 0.7)
    const links = await getLinksForMemories([a, b])
    expect(links).toHaveLength(1)
  })

  it('excludes links whose endpoints are both outside the id set', async () => {
    const a = await insertMemory('g')
    const b = await insertMemory('h')
    const unrelated = await insertMemory('i')
    await upsertMemoryLink(a, b, 'semantic', 0.4)
    const links = await getLinksForMemories([unrelated])
    expect(links).toEqual([])
  })

  it('orders results by weight descending', async () => {
    const a = await insertMemory('j')
    const b = await insertMemory('k')
    const c = await insertMemory('l')
    await upsertMemoryLink(a, b, 'semantic', 0.2)
    await upsertMemoryLink(a, c, 'semantic', 0.9)
    const links = await getLinksForMemories([a])
    expect(links).toHaveLength(2)
    expect(links[0].weight).toBeGreaterThan(links[1].weight)
    expect(links[0].dst_id).toBe(c)
  })
})
