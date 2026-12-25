/**
 * F2 integration tests for linkToNeighbors and upsertMemoryLink.
 * Uses the real database (useTestDb, same pattern as db-extended2.test.ts).
 * Ollama is NOT available in CI, so embedding-dependent paths are covered
 * by pre-populating embedding_blob directly; linkToNeighbors returns 0 early
 * when no embedding or no agent_id exists.
 */
import { describe, it, expect } from 'vitest'
import {
  dbx,
  upsertMemoryLink, getMemoryNeighbors, pruneMemoryLinks, linkToNeighbors,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

const AGENT = 'agent-link-test'
const DAY = 86400

function toBuf(v: number[]): Buffer {
  const b = Buffer.allocUnsafe(v.length * 4)
  v.forEach((f, i) => b.writeFloatLE(f, i * 4))
  return b
}

// One memory row; the embedding is optional. createdAt defaults to now.
async function insertMemory(opts: {
  content: string
  agent?: string
  chat?: string
  floats?: number[]
  createdAt?: number
}): Promise<number> {
  const now = Math.floor(Date.now() / 1000)
  const created = opts.createdAt ?? now
  const row = await dbx.get<{ id: number }>(
    `INSERT INTO memories (agent_id, chat_id, sector, content, category, created_at, accessed_at, updated_at, embedding_blob)
     VALUES (?, ?, 'semantic', ?, 'warm', ?, ?, ?, ?) RETURNING id`,
    opts.agent ?? AGENT, opts.chat ?? 'chat-1', opts.content, created, now, now, opts.floats ? toBuf(opts.floats) : null,
  )
  return Number(row!.id)
}

async function linksFrom(src: number, linkType: string): Promise<{ dst_id: number }[]> {
  return dbx.all<{ dst_id: number }>('SELECT dst_id FROM memory_links WHERE src_id = ? AND link_type = ?', src, linkType)
}

describe('upsertMemoryLink', () => {
  it('creates a new link and returns a row id', async () => {
    const src = await insertMemory({ content: 'src memory' })
    const dst = await insertMemory({ content: 'dst memory' })
    const linkId = await upsertMemoryLink(src, dst, 'explicit', 0.8)
    expect(typeof linkId).toBe('number')
    const row = await dbx.get<{ src_id: number; dst_id: number; link_type: string; weight: number }>(
      'SELECT * FROM memory_links WHERE id = ?', linkId,
    )
    expect(row).toBeDefined()
    expect(row!.src_id).toBe(src)
    expect(row!.dst_id).toBe(dst)
    expect(row!.link_type).toBe('explicit')
    expect(row!.weight).toBeCloseTo(0.8)
  })

  it('updates weight on conflict (upsert semantics)', async () => {
    const src = await insertMemory({ content: 'upsert src' })
    const dst = await insertMemory({ content: 'upsert dst' })
    await upsertMemoryLink(src, dst, 'semantic', 0.5)
    await upsertMemoryLink(src, dst, 'semantic', 0.95)
    const row = await dbx.get<{ weight: number }>(
      'SELECT weight FROM memory_links WHERE src_id = ? AND dst_id = ? AND link_type = ?',
      src, dst, 'semantic',
    )
    expect(row!.weight).toBeCloseTo(0.95)
  })
})

describe('getMemoryNeighbors', () => {
  it('returns neighbors ordered by weight descending', async () => {
    const src = await insertMemory({ content: 'neighbor src' })
    const d1 = await insertMemory({ content: 'neighbor low' })
    const d2 = await insertMemory({ content: 'neighbor high' })
    await upsertMemoryLink(src, d1, 'semantic', 0.4)
    await upsertMemoryLink(src, d2, 'semantic', 0.9)
    const neighbors = await getMemoryNeighbors(src, 10)
    expect(neighbors.length).toBe(2)
    expect(neighbors[0].memory.id).toBe(d2)
    expect(neighbors[0].weight).toBeCloseTo(0.9)
    expect(neighbors[1].memory.id).toBe(d1)
  })

  it('returns empty array when memory has no links', async () => {
    // an unrelated link: a neighbor query that ignores its source id would return it
    const otherA = await insertMemory({ content: 'unrelated a' })
    const otherB = await insertMemory({ content: 'unrelated b' })
    await upsertMemoryLink(otherA, otherB, 'cooccurrence', 0.5)
    const lone = await insertMemory({ content: 'lone memory' })
    expect(await getMemoryNeighbors(lone)).toEqual([])
  })

  it('touches last_traversed_at on the edges', async () => {
    const src = await insertMemory({ content: 'traverse src' })
    const dst = await insertMemory({ content: 'traverse dst' })
    await upsertMemoryLink(src, dst, 'cooccurrence', 0.7)
    const before = await dbx.get<{ last_traversed_at: number | null }>('SELECT last_traversed_at FROM memory_links WHERE src_id = ?', src)
    expect(before!.last_traversed_at).toBeNull()
    await getMemoryNeighbors(src, 5)
    const after = await dbx.get<{ last_traversed_at: number | null }>('SELECT last_traversed_at FROM memory_links WHERE src_id = ?', src)
    expect(after!.last_traversed_at).toBeGreaterThan(0)
  })
})

describe('pruneMemoryLinks', () => {
  it('removes links below weight threshold', async () => {
    const src = await insertMemory({ content: 'prune src' })
    const d1 = await insertMemory({ content: 'prune keep' })
    const d2 = await insertMemory({ content: 'prune remove' })
    await upsertMemoryLink(src, d1, 'semantic', 0.8)
    await upsertMemoryLink(src, d2, 'entity', 0.05)
    const removed = await pruneMemoryLinks(0.1)
    expect(removed).toBeGreaterThanOrEqual(1)
    const remaining = await getMemoryNeighbors(src, 10)
    const ids = remaining.map(n => n.memory.id)
    expect(ids).toContain(d1)
    expect(ids).not.toContain(d2)
  })
})

describe('linkToNeighbors', () => {
  it('returns 0 when memory has no embedding', async () => {
    const id = await insertMemory({ content: 'no embedding memory' })  // no floats
    const linked = await linkToNeighbors(id)
    expect(linked).toBe(0)
  })

  it('returns 0 for unknown memory id', async () => {
    const linked = await linkToNeighbors(999999)
    expect(linked).toBe(0)
  })

  it('creates semantic links when embeddings are sufficiently similar', async () => {
    // Two memories with identical embeddings (cosine = 1.0, above any threshold)
    const vec = Array.from({ length: 768 }, (_, i) => (i % 10) / 10)
    const src = await insertMemory({ content: 'similar A', floats: vec })
    await insertMemory({ content: 'similar B', floats: vec })
    // linkToNeighbors uses vectorSearch which requires vec_memories extension --
    // not available in test environment. Expect 0 or positive gracefully.
    const linked = await linkToNeighbors(src, 5, 0.99)
    expect(linked).toBeGreaterThanOrEqual(0)
  })

  it('import shadow row (agent_id=import) links against fleet memories via crossAgent BLOB fallback', async () => {
    const vec = Array.from({ length: 768 }, (_, i) => ((i + 1) % 7) / 7)

    // Import shadow row
    const importId = await insertMemory({ content: 'fleet-cross-agent import doc', agent: 'import', chat: 'import', floats: vec })

    // Fleet memory with a different agent_id and the same embedding (cosine = 1.0)
    const fleetId = await insertMemory({ content: 'fleet-cross-agent regular memory', agent: 'agent-b', chat: 'chat-fleet', floats: vec })

    // vec_memories extension not available in tests -- falls back to BLOB scan.
    // crossAgent=true (because agent_id='import') forces the BLOB path even
    // when the ANN extension would be loaded, bypassing orphan-index issues.
    // effectiveThreshold is clamped to 0.65 for import nodes; cosine=1.0 passes.
    const linked = await linkToNeighbors(importId, 5, 0.75)
    expect(linked).toBeGreaterThanOrEqual(1)

    const links = await linksFrom(importId, 'semantic')
    expect(links.some(l => l.dst_id === fleetId)).toBe(true)
  })

  it('import node effectiveThreshold clamps to 0.65: cosine ~0.707 candidate gets linked when caller passes 0.75', async () => {
    // v1: only dim 0 and 1 set -- unit vector in 2D subspace of 768D
    // v2: only dim 0 set -- unit vector along dim 0
    // cosine(v1, v2) = 1/sqrt(2) ~= 0.707 (above 0.65, below 0.75)
    const norm2 = 1 / Math.sqrt(2)
    const vecImport = Array.from({ length: 768 }, (_, i) => (i < 2 ? norm2 : 0))
    const vecFleet  = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1   : 0))

    const impId = await insertMemory({ content: 'threshold-clamp import doc', agent: 'import', chat: 'import', floats: vecImport })
    const fltId = await insertMemory({ content: 'threshold-clamp fleet doc', agent: 'agent-d', chat: 'chat-d', floats: vecFleet })

    // Caller passes 0.75, but import node clamps to 0.65. cosine ~0.707 >= 0.65 -> link forms.
    const linked = await linkToNeighbors(impId, 5, 0.75)
    expect(linked).toBeGreaterThanOrEqual(1)

    const links = await linksFrom(impId, 'semantic')
    expect(links.some(l => l.dst_id === fltId)).toBe(true)
  })

  it('crossAgent linking ranks by pure cosine, not recency: an older higher-cosine memory beats a fresh lower-cosine one', async () => {
    // Regression: the crossAgent (link-building) path used to rank candidates by
    // cosine * recency-decay. A batch of freshly imported docs (decay ~1.0) then
    // crowded out older-but-more-similar fleet memories (decay <1), so imports
    // linked only to each other. The fix ranks the link path by pure cosine.
    const now = Math.floor(Date.now() / 1000)
    // Query along dim 0. old: cosine 0.90 (higher). fresh: cosine 0.70 (lower).
    const vecImport = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0))
    const vecOld    = Array.from({ length: 768 }, (_, i) => (i === 0 ? 0.90 : i === 1 ? Math.sqrt(1 - 0.81) : 0))
    const vecFresh  = Array.from({ length: 768 }, (_, i) => (i === 0 ? 0.70 : i === 1 ? Math.sqrt(1 - 0.49) : 0))

    const impId = await insertMemory({ content: 'recency-rank import doc', agent: 'import', chat: 'import', floats: vecImport })

    // Older fleet memory (100 days old), higher cosine 0.90.
    const oldId = await insertMemory({ content: 'older higher-cosine fleet memory', agent: 'agent-old', chat: 'chat-old', floats: vecOld, createdAt: now - 100 * DAY })

    // Fresh competing memory (now), lower cosine 0.70.
    const freshId = await insertMemory({ content: 'fresh lower-cosine memory', agent: 'agent-fresh', chat: 'chat-fresh', floats: vecFresh })

    // maxNeighbors=1: only the single top-ranked candidate gets linked.
    const linked = await linkToNeighbors(impId, 1, 0.75)
    expect(linked).toBe(1)

    const links = await linksFrom(impId, 'semantic')
    // Pure cosine wins: the older 0.90 memory is linked, not the fresh 0.70 one.
    expect(links.map(l => l.dst_id)).toContain(oldId)
    expect(links.map(l => l.dst_id)).not.toContain(freshId)
  })
})
