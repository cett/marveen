// The memory_links constraints on PostgreSQL: the link_type and weight CHECKs, UNIQUE(src, dst, link_type), the cascade from
// memories, the upsert that replaces the weight, the weight prune and the neighbour order. The SQLite file
// memory-links-db.test.ts pinned the same cells on the SQLite migration chain; this file is their PostgreSQL side.
// The owner pool is used for the constraint checks (the DDL is what is under test; row-level security is in rls-policy-shape).
import { afterAll, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const made: PgTestDb[] = []
afterAll(async () => { for (const d of made) await d.close() })

async function freshDb(): Promise<PgTestDb> {
  const db = await createPgTestDb()
  made.push(db)
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default', 'Default', 1) ON CONFLICT DO NOTHING")
  for (const id of [1, 2, 3]) {
    await db.pool.query(
      `INSERT INTO memories (id, chat_id, content, sector, salience, category, agent_id, auto_generated, created_at, accessed_at)
       VALUES ($1, 'chat-1', $2, 'semantic', 1, 'warm', 'agent-a', 0, 1, 1)`,
      [id, `memory content ${id}`],
    )
  }
  return db
}

async function link(db: PgTestDb, src: number, dst: number, type: string, weight: number): Promise<void> {
  await db.pool.query('INSERT INTO memory_links (src_id, dst_id, link_type, weight) VALUES ($1, $2, $3, $4)', [src, dst, type, weight])
}

describe('memory_links constraints on PostgreSQL', () => {
  it('inserts a valid link', async () => {
    const db = await freshDb()
    await link(db, 1, 2, 'semantic', 0.85)
    const row = (await db.pool.query("SELECT weight, link_type FROM memory_links WHERE src_id = 1 AND dst_id = 2")).rows[0]
    expect(row.link_type).toBe('semantic')
    expect(Number(row.weight)).toBeCloseTo(0.85)
  })

  it('rejects an unknown link_type (check violation 23514)', async () => {
    const db = await freshDb()
    await expect(link(db, 1, 2, 'bad-type', 0.5)).rejects.toMatchObject({ code: '23514' })
  })

  it('rejects a weight above 1 and a weight of 0 (check violation 23514)', async () => {
    const db = await freshDb()
    await expect(link(db, 1, 2, 'semantic', 1.1)).rejects.toMatchObject({ code: '23514' })
    await expect(link(db, 1, 2, 'semantic', 0)).rejects.toMatchObject({ code: '23514' })
  })

  it('enforces UNIQUE(src, dst, link_type), and the same pair with another type is allowed', async () => {
    const db = await freshDb()
    await link(db, 1, 2, 'explicit', 0.7)
    await expect(link(db, 1, 2, 'explicit', 0.8)).rejects.toMatchObject({ code: '23505' })
    await expect(link(db, 1, 2, 'semantic', 0.8)).resolves.toBeUndefined()
  })

  it('cascades the delete when a memory is removed', async () => {
    const db = await freshDb()
    await link(db, 1, 2, 'semantic', 0.9)
    await db.pool.query('DELETE FROM memories WHERE id = 1')
    expect((await db.pool.query('SELECT 1 FROM memory_links WHERE src_id = 1')).rows).toHaveLength(0)
  })

  it('cascades the delete when the destination memory is removed', async () => {
    const db = await freshDb()
    await link(db, 1, 2, 'semantic', 0.9)
    await link(db, 1, 3, 'semantic', 0.9)
    await db.pool.query('DELETE FROM memories WHERE id = 2')
    const left = (await db.pool.query('SELECT dst_id FROM memory_links')).rows
    expect(left.map((r) => Number(r.dst_id))).toEqual([3])
  })

  it('rejects a link with an end that is not a memory (foreign key violation 23503)', async () => {
    const db = await freshDb()
    await expect(link(db, 99, 2, 'semantic', 0.5)).rejects.toMatchObject({ code: '23503' })
    await expect(link(db, 1, 99, 'semantic', 0.5)).rejects.toMatchObject({ code: '23503' })
  })

  it('the ON CONFLICT upsert replaces the weight of the same link', async () => {
    const db = await freshDb()
    await link(db, 1, 2, 'semantic', 0.5)
    await db.pool.query(
      `INSERT INTO memory_links (src_id, dst_id, link_type, weight) VALUES (1, 2, 'semantic', 0.95)
       ON CONFLICT (src_id, dst_id, link_type) DO UPDATE SET weight = EXCLUDED.weight`,
    )
    const rows = (await db.pool.query("SELECT weight FROM memory_links WHERE src_id = 1 AND dst_id = 2 AND link_type = 'semantic'")).rows
    expect(rows).toHaveLength(1)
    expect(Number(rows[0].weight)).toBeCloseTo(0.95)
  })

  it('the weight prune removes the links below the threshold and leaves the others', async () => {
    const db = await freshDb()
    await link(db, 1, 2, 'semantic', 0.05)
    await link(db, 1, 3, 'semantic', 0.9)
    const pruned = await db.pool.query('DELETE FROM memory_links WHERE weight < $1', [0.1])
    expect(pruned.rowCount).toBe(1)
    expect((await db.pool.query('SELECT COUNT(*)::int AS n FROM memory_links')).rows[0].n).toBe(1)
  })

  it('the neighbours of a memory come back ordered by weight, highest first', async () => {
    const db = await freshDb()
    await link(db, 1, 2, 'semantic', 0.6)
    await link(db, 1, 3, 'semantic', 0.9)
    const rows = (await db.pool.query(
      `SELECT m.id, ml.weight FROM memory_links ml JOIN memories m ON m.id = ml.dst_id
       WHERE ml.src_id = 1 ORDER BY ml.weight DESC`,
    )).rows
    expect(rows.map((r) => Number(r.id))).toEqual([3, 2])
  })
})
