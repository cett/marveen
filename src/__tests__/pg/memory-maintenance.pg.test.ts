// The memory maintenance on PostgreSQL as the application role (runMemoryMaintenance, src/db/observability.ts) on real rows:
// the warm -> cold and cold -> warm transitions, the version trail they leave, and the 180-day prune of memory_versions.
//
// Before the fix the cutoffs were `? - ?` in the SQL. SQLite accepts that, PostgreSQL refuses it (operator is not unique,
// SQLSTATE 42725), so the whole run failed every night, and the SQLite test of the same function could not see it.
//
// The cells (neutral fixtures only: agent-a, agent-b, the default tenant):
//   - an old warm memory nobody read: moves to cold, and the move is in memory_versions;
//   - an old warm memory read two days ago: stays warm (the read is inside the window);
//   - an old cold memory read by two agents within the window: moves to warm, and the move is in memory_versions;
//   - an old cold memory read by one agent only: stays cold (the second agent is the rule);
//   - a 200-day-old version row goes, a 10-day-old one stays;
//   - a second run over the same rows changes nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { runMemoryMaintenance } from '../../db/observability.js'

const DAY = 86400
const now = () => Math.floor(Date.now() / 1000)
const asAdmin = <T>(fn: () => Promise<T>): Promise<T> =>
  runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, fn)

let db: PgTestDb
let first: Awaited<ReturnType<typeof runMemoryMaintenance>>
const ids: Record<string, number> = {}
let versionOld = 0
let versionRecent = 0

async function memory(key: string, category: 'warm' | 'cold', createdAt: number): Promise<void> {
  const r = await db.pool.query<{ id: number }>(
    "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category) VALUES ('c', $1, 'semantic', $2, $2, 'agent-a', $3) RETURNING id",
    [key, createdAt, category],
  )
  ids[key] = r.rows[0]!.id
}

async function read(key: string, agent: string, readAt: number): Promise<void> {
  await db.pool.query("INSERT INTO span_reads (agent_id, memory_id, read_at, context) VALUES ($1, $2, $3, 'search')", [agent, ids[key], readAt])
}

const categoryOf = async (key: string): Promise<string> =>
  (await db.pool.query<{ category: string }>('SELECT category FROM memories WHERE id = $1', [ids[key]])).rows[0]!.category

beforeAll(async () => {
  db = await createPgTestDb()
  const t = now()
  await memory('warm-unread-old', 'warm', t - 40 * DAY)
  await memory('warm-read-recently', 'warm', t - 40 * DAY)
  await read('warm-read-recently', 'agent-a', t - 2 * DAY)
  await memory('cold-read-by-two', 'cold', t - 60 * DAY)
  await read('cold-read-by-two', 'agent-a', t - 1 * DAY)
  await read('cold-read-by-two', 'agent-b', t - 2 * DAY)
  await memory('cold-read-by-one', 'cold', t - 60 * DAY)
  await read('cold-read-by-one', 'agent-a', t - 1 * DAY)
  await memory('warm-fresh', 'warm', t - 1 * DAY)

  // version trail: one row older than 180 days (pruned), one of 10 days (kept)
  const v = await db.pool.query<{ id: number }>(
    "INSERT INTO memory_versions (memory_id, content, category, changed_at, changed_by, change_type) VALUES ($1, 'old', 'warm', $2, 'agent-a', 'update') RETURNING id",
    [ids['warm-unread-old'], t - 200 * DAY],
  )
  versionOld = v.rows[0]!.id
  const w = await db.pool.query<{ id: number }>(
    "INSERT INTO memory_versions (memory_id, content, category, changed_at, changed_by, change_type) VALUES ($1, 'recent', 'cold', $2, 'agent-a', 'update') RETURNING id",
    [ids['cold-read-by-two'], t - 10 * DAY],
  )
  versionRecent = w.rows[0]!.id

  await bootPgBackend({ url: db.appUrl })
  // the run itself: it must not throw on PostgreSQL
  first = await asAdmin(() => runMemoryMaintenance())
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

describe('runMemoryMaintenance on PostgreSQL, as the application role', () => {
  it('runs to the end and reports one move each way and one pruned version', () => {
    expect(first).toEqual({ warmToCold: 1, coldToWarm: 1, prunedVersions: 1 })
  })

  it('the old unread warm memory is cold now, the warm one that was read inside the window is still warm', async () => {
    expect(await categoryOf('warm-unread-old')).toBe('cold')
    expect(await categoryOf('warm-read-recently')).toBe('warm')
    expect(await categoryOf('warm-fresh')).toBe('warm')
  })

  it('the cold memory read by two agents is warm now, the one read by a single agent stays cold', async () => {
    expect(await categoryOf('cold-read-by-two')).toBe('warm')
    expect(await categoryOf('cold-read-by-one')).toBe('cold')
  })

  it('both moves leave a line in memory_versions, written by the maintenance', async () => {
    const rows = await db.pool.query<{ memory_id: number; category: string }>(
      "SELECT memory_id, category FROM memory_versions WHERE changed_by = 'system:maintenance' AND change_type = 'category_change' ORDER BY memory_id",
    )
    const seen = new Map(rows.rows.map((r) => [r.memory_id, r.category]))
    expect(seen.get(ids['warm-unread-old']!)).toBe('cold')
    expect(seen.get(ids['cold-read-by-two']!)).toBe('warm')
    expect(rows.rows).toHaveLength(2)
  })

  it('the version older than 180 days is gone, the 10-day-old one is kept', async () => {
    const left = await db.pool.query<{ id: number }>('SELECT id FROM memory_versions WHERE id = ANY($1::bigint[]) ORDER BY id', [[versionOld, versionRecent]])
    expect(left.rows.map((r) => r.id)).toEqual([versionRecent])
  })

  it('a second run over the same rows changes nothing', async () => {
    expect(await asAdmin(() => runMemoryMaintenance())).toEqual({ warmToCold: 0, coldToWarm: 0, prunedVersions: 0 })
  })
})
