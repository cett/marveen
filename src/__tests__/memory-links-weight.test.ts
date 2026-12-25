/**
 * memory_links.weight has CHECK(weight > 0 AND weight <= 1). A cosine similarity computed in floating point can
 * land a hair above 1 for (near-)identical embeddings, and is NaN for a zero vector. Either used to make the
 * insert throw and abort the whole link maintenance run. Real database (useTestDb), embeddings written as BLOBs
 * (the ANN extension is not available in tests, the cross-agent import path scans the BLOBs).
 */
import { describe, it, expect } from 'vitest'
import {
  dbx, upsertMemoryLink, linkToNeighbors, runLinkMaintenance, linkMaintenanceFailedSystemically,
  WEIGHT_ROUNDING_TOLERANCE,
} from '../db.js'
import { dbxDialect } from '../db/facade.js'
import { refuseWrite } from './helpers/refuse-write.js'
import { testDdl, useTestDb } from './helpers/with-test-db.js'

useTestDb()

const DIM = 768

// A vector whose double-precision cosine with itself is 1.0000000000000002 (found by search, see the assertion below).
const OVER_ONE = Array.from({ length: DIM }, (_, i) => Math.fround(Math.sin(i + 1)))
const ZERO = new Array<number>(DIM).fill(0)

function cosine(a: number[], b: number[]): number {
  let d = 0, x = 0, y = 0
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i] }
  return d / (Math.sqrt(x) * Math.sqrt(y))
}

function blob(floats: number[]): Buffer {
  const buf = Buffer.allocUnsafe(floats.length * 4)
  floats.forEach((v, i) => buf.writeFloatLE(v, i * 4))
  return buf
}

// Import shadow rows search the whole fleet by BLOB scan, so these links form without the ANN extension.
async function addMemory(content: string, floats: number[], agent = 'import'): Promise<number> {
  const row = await dbx.get<{ id: number }>(
    `INSERT INTO memories (agent_id, chat_id, sector, content, category, created_at, accessed_at, updated_at)
     VALUES (?, 'chat-1', 'semantic', ?, 'warm', unixepoch(), unixepoch(), unixepoch()) RETURNING id`,
    agent, content,
  )
  const id = Number(row!.id)
  await dbx.run('UPDATE memories SET embedding_blob = ? WHERE id = ?', blob(floats), id)
  return id
}

const links = (src: number) => dbx.all<{ dst_id: number; weight: number }>(
  "SELECT dst_id, weight FROM memory_links WHERE src_id = ? AND link_type = 'semantic'",
  src,
)

describe('the fixture really is above 1', () => {
  it('has a self cosine greater than 1 in double precision', () => {
    expect(cosine(OVER_ONE, OVER_ONE)).toBeGreaterThan(1)
  })
})

describe('upsertMemoryLink', () => {
  it('stores a weight a rounding error above 1 as 1 instead of throwing', async () => {
    const a = await addMemory('a', OVER_ONE)
    const b = await addMemory('b', OVER_ONE)
    await expect(upsertMemoryLink(a, b, 'semantic', 1.0000000000000002)).resolves.toEqual(expect.any(Number))
    expect((await links(a))[0].weight).toBe(1)
  })

  it('leaves an ordinary weight alone', async () => {
    const a = await addMemory('a', OVER_ONE)
    const b = await addMemory('b', OVER_ONE)
    await upsertMemoryLink(a, b, 'semantic', 0.8)
    expect((await links(a))[0].weight).toBeCloseTo(0.8)
  })
})

describe('linkToNeighbors', () => {
  it('links two identical embeddings (cosine a rounding error above 1) with weight 1', async () => {
    const a = await addMemory('a', OVER_ONE)
    const b = await addMemory('b', OVER_ONE)
    await expect(linkToNeighbors(a)).resolves.toBe(1)
    expect(await links(a)).toEqual([{ dst_id: b, weight: 1 }])
  })

  it('skips a zero-vector neighbour (cosine NaN) and still links the valid one', async () => {
    const a = await addMemory('a', OVER_ONE)
    await addMemory('zero', ZERO)
    const good = await addMemory('good', OVER_ONE)
    await expect(linkToNeighbors(a)).resolves.toBe(1)
    expect((await links(a)).map(l => l.dst_id)).toEqual([good])
  })

  it('skips a neighbour with a non-positive similarity even when the caller passes a threshold of 0', async () => {
    const pos = Array.from({ length: DIM }, (_, i) => (i === 0 ? 1 : 0))
    const neg = Array.from({ length: DIM }, (_, i) => (i === 0 ? -1 : 0))
    const a = await addMemory('a', pos)
    await addMemory('opposite', neg)
    await addMemory('orthogonal', Array.from({ length: DIM }, (_, i) => (i === 1 ? 1 : 0)))
    await expect(linkToNeighbors(a, 5, 0)).resolves.toBe(0)
    expect(await links(a)).toEqual([])
  })
})

describe('runLinkMaintenance', () => {
  it('finishes when a pair has a cosine above 1', async () => {
    await addMemory('a', OVER_ONE)
    await addMemory('b', OVER_ONE)
    const result = await runLinkMaintenance()
    expect(result.linksCreated).toBe(2)
    expect(result.linksFailed).toBe(0)
  })

  it('does not let one memory whose links cannot be written stop the run, and counts it', async () => {
    const a = await addMemory('a', OVER_ONE)
    const b = await addMemory('b', OVER_ONE)
    const c = await addMemory('c', OVER_ONE)
    // A write that fails for one source only, whatever the reason.
    await refuseWrite(dbx, { name: 'fail_one', table: 'memory_links', message: 'simulated write failure', when: { column: 'src_id', equals: String(a) } })
    const result = await runLinkMaintenance()
    expect(result.linksFailed).toBe(1)
    expect(await links(a)).toEqual([])
    expect((await links(b)).length).toBeGreaterThan(0)
    expect((await links(c)).length).toBeGreaterThan(0)
    expect(result.linksCreated).toBe((await links(b)).length + (await links(c)).length)
  })
})

describe('upsertMemoryLink: the rounding tolerance is narrow', () => {
  it('stores a weight within the tolerance above 1 as 1', async () => {
    const a = await addMemory('a', OVER_ONE)
    const b = await addMemory('b', OVER_ONE)
    await upsertMemoryLink(a, b, 'semantic', 1 + WEIGHT_ROUNDING_TOLERANCE / 2)
    expect((await links(a))[0].weight).toBe(1)
  })

  // the CHECK refusal: SQLite says "CHECK constraint failed", PostgreSQL "violates check constraint"
  it.each([1.5, 1 + 1e-8, Number.POSITIVE_INFINITY, Number.NaN, 0, -0.2])('does not store %s: it is a caller bug and fails loudly', async (w) => {
    const a = await addMemory('a', OVER_ONE)
    const b = await addMemory('b', OVER_ONE)
    await expect(upsertMemoryLink(a, b, 'semantic', w)).rejects.toThrow(/check constraint/i)
    expect(await links(a)).toEqual([])
  })
})

describe('linkToNeighbors: all of a memory\'s links or none', () => {
  it('rolls back the links already written when a later write fails', async () => {
    const a = await addMemory('a', OVER_ONE)
    await addMemory('b', OVER_ONE)
    await addMemory('c', OVER_ONE)
    // The second link written for `a` fails, whichever neighbour that is. Both engines count the links of `a`
    // already written; a trigger WHEN cannot hold that subquery on PostgreSQL, so the two spell it differently.
    if (dbxDialect() === 'pg') {
      await testDdl(dbx, `CREATE FUNCTION fail_second_fn() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN
        IF NEW.src_id = ${a} AND (SELECT COUNT(*) FROM memory_links WHERE src_id = ${a}) >= 1 THEN
          RAISE EXCEPTION 'simulated write failure';
        END IF; RETURN NEW; END $fn$;
        CREATE TRIGGER fail_second BEFORE INSERT ON memory_links FOR EACH ROW EXECUTE FUNCTION fail_second_fn()`)
    } else {
      await testDdl(dbx, `CREATE TRIGGER fail_second BEFORE INSERT ON memory_links
                  WHEN NEW.src_id = ${a} AND (SELECT COUNT(*) FROM memory_links WHERE src_id = ${a}) >= 1
                  BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`)
    }
    await expect(linkToNeighbors(a)).rejects.toThrow(/simulated write failure/)
    expect(await links(a)).toEqual([])
  })

  it('keeps all links of a memory when every write succeeds', async () => {
    const a = await addMemory('a', OVER_ONE)
    await addMemory('b', OVER_ONE)
    await addMemory('c', OVER_ONE)
    await expect(linkToNeighbors(a)).resolves.toBe(2)
    expect(await links(a)).toHaveLength(2)
  })
})

describe('linkMaintenanceFailedSystemically', () => {
  it.each([
    [0, 0, false],
    [0, 50, false],
    [1, 1, false], // a single failure is never enough to call the environment broken
    [1, 3, false],
    [2, 2, true],
    [2, 3, true],
    [2, 4, false], // exactly half is not a majority
    [2, 10, false],
    [3, 5, true],
    [6, 10, true],
  ])('%i failed of %i attempted -> systemic %s', (failed, attempted, expected) => {
    expect(linkMaintenanceFailedSystemically({ linksFailed: failed, memoriesAttempted: attempted })).toBe(expected)
  })
})

describe('runLinkMaintenance: attempted memories', () => {
  it('reports how many memories it tried', async () => {
    await addMemory('a', OVER_ONE)
    await addMemory('b', OVER_ONE)
    await addMemory('c', ZERO)
    const result = await runLinkMaintenance()
    expect(result.memoriesAttempted).toBe(3)
    expect(result.linksFailed).toBe(0)
  })

  it('counts every memory as failed when no link can be written at all', async () => {
    await addMemory('a', OVER_ONE)
    await addMemory('b', OVER_ONE)
    await addMemory('c', OVER_ONE)
    await refuseWrite(dbx, { name: 'fail_all', table: 'memory_links', message: 'disk I/O error' })
    const result = await runLinkMaintenance()
    expect(result).toMatchObject({ linksCreated: 0, linksFailed: 3, memoriesAttempted: 3 })
    expect(linkMaintenanceFailedSystemically(result)).toBe(true)
  })
})
