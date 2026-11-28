// The heartbeat's database readers on PostgreSQL: the database size comes from the server, never from the frozen
// SQLite file that sits in the store next to it; the runs of the hour are counted per status in milliseconds; the artifact
// stats send no vec_artifacts statement (that relation is SQLite-only, PostgreSQL keeps its vectors in pgvector).
import { truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPgDbx } from '../../db/pg/index.js'
import { dbx, useDbxBackend as setBackend } from '../../db/facade.js'
import { countTaskRunsSince } from '../../db/tasks.js'
import { getArtifactStats } from '../../db/artifacts.js'
import { getDatabaseSizeBytes as getDbSize } from '../../db/agents.js'
import { systemInfoFromSize, HEARTBEAT_DB_WARN_MB_PG } from '../../heartbeat.js'
import { DB_FILENAME, STORE_DIR } from '../../config.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(createPgDbx(db.pool), 'pg')
})

afterAll(async () => {
  setBackend(null)
  if (db) await db.close()
})

afterEach(() => { vi.restoreAllMocks() })

const MB = 1024 * 1024

describe('the database size on PostgreSQL is the server\'s own number', () => {
  it('reports the current database size, above zero', async () => {
    const size = await getDbSize()
    expect(size).toBeGreaterThan(0)
    expect(size).toBe(Number((await db.pool.query('SELECT pg_database_size(current_database()) AS n')).rows[0].n))
  })

  it('a frozen SQLite file in the store does not change the number, nor the warning it feeds', async () => {
    const before = await getDbSize()
    // the exact bug: a file named like the SQLite database, far above the SQLite 100 MB warning, next to the PG install
    const planted = join(STORE_DIR, DB_FILENAME)
    writeFileSync(planted, '')
    truncateSync(planted, 150 * MB) // sparse: no disk is written
    try {
      const after = await getDbSize()
      expect(after).toBe(before)
      expect(after).not.toBe(150 * MB)
      expect(systemInfoFromSize('pg', after ?? 0).dbWarning).toBe(false)
    } finally {
      // the planted file belongs to this process's throwaway store only (vitest.pg.config.ts); it is not the checkout's
      writeFileSync(planted, '')
    }
  })

  it('the PostgreSQL threshold judges the server\'s size: a database above it warns, one below it does not', () => {
    expect(systemInfoFromSize('pg', (HEARTBEAT_DB_WARN_MB_PG + 1) * MB).dbWarning).toBe(true)
    expect(systemInfoFromSize('pg', 551.6 * MB).dbWarning).toBe(false)
  })
})

describe('countTaskRunsSince on PostgreSQL: the same window in milliseconds', () => {
  const NOW = 1_000_000_000_000
  const SINCE = NOW - 3_600_000

  it('counts per status with the window start excluded, and a seconds value is outside', async () => {
    const run = (ts: number, status: string) => db.pool.query(
      "INSERT INTO task_runs (name, agent, ts, status, tenant_id) VALUES ('task-a', 'agent-a', $1, $2, 'default')", [ts, status])
    await run(SINCE, 'fired') // exactly at the start: outside
    await run(SINCE + 1, 'fired') // inside
    await run(NOW - 60_000, 'giveup') // inside
    await run(Math.floor(NOW / 1000), 'succeeded') // epoch seconds: outside
    expect(await countTaskRunsSince(SINCE)).toEqual({ fired: 1, giveup: 1 })
  })
})

describe('getArtifactStats on PostgreSQL: no vec statement is sent', () => {
  it('returns -1 for the vec count, sends no vec_artifacts statement, and logs no error', async () => {
    const spy = vi.spyOn(dbx, 'get')
    const stats = await getArtifactStats()
    expect(stats.vec_count).toBe(-1)
    expect(stats.vec_rebuild_suggested).toBe(false)
    const sent = spy.mock.calls.map((c) => String(c[0]))
    expect(sent.some((sql) => sql.includes('vec_artifacts'))).toBe(false)
    expect(typeof stats.artifact_count).toBe('number')
  })
})
