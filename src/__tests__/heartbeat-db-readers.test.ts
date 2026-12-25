// The heartbeat's database readers and its DB-size threshold: the runs of the last hour per status, the size of the
// live database, and the warning that judges it. SQLite here; the PostgreSQL cells of the same readers are in
// src/__tests__/pg/heartbeat-db-readers.pg.test.ts (the frozen SQLite file must never feed the PG warning).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { testDbMode, useTestDb } from './helpers/with-test-db.js'
import { countTaskRunsSince } from '../db/tasks.js'
import { getDatabaseSizeBytes } from '../db/agents.js'
import { HEARTBEAT_DB_WARN_MB_PG, systemInfoFromSize } from '../heartbeat.js'

const { dbx } = useTestDb()

const insertRun = (ts: number, status: string) => dbx.run(
  "INSERT INTO task_runs (name, agent, ts, status, tenant_id) VALUES ('task-a', 'agent-a', ?, ?, 'default')", ts, status)

const MB = 1024 * 1024

describe('countTaskRunsSince: the runs of the window per status, in milliseconds', () => {
  const NOW = 1_000_000_000_000
  const SINCE = NOW - 3_600_000 // the one-hour window start, as the route computes it

  it('a run just inside the hour is counted, a run exactly at the start and one just before it are not', async () => {
    await insertRun(SINCE - 1, 'fired') // one millisecond before the window: outside
    await insertRun(SINCE, 'fired') // exactly at the start: outside (the window is strictly after the start)
    await insertRun(SINCE + 1, 'fired') // one millisecond inside: counted
    expect(await countTaskRunsSince(SINCE)).toEqual({ fired: 1 })
  })

  it('groups by status and returns only the statuses that have runs in the window', async () => {
    await insertRun(NOW - 60_000, 'fired')
    await insertRun(NOW - 120_000, 'fired')
    await insertRun(NOW - 180_000, 'giveup')
    await insertRun(NOW - 7_200_000, 'lane-busy') // two hours back: not in the window
    const counts = await countTaskRunsSince(SINCE)
    expect(counts).toEqual({ fired: 2, giveup: 1 })
    expect(Object.keys(counts)).not.toContain('lane-busy')
  })

  it('the window is in milliseconds: a row stored in epoch seconds is far below it and not counted', async () => {
    // task_runs.ts is in milliseconds; a seconds value in the same table is ~1000x smaller and must fall outside
    await insertRun(NOW - 60_000, 'fired')
    await insertRun(Math.floor(NOW / 1000), 'succeeded')
    expect(await countTaskRunsSince(SINCE)).toEqual({ fired: 1 })
  })
})

describe('the DB-size warning, judged on the size it was given', () => {
  it('warns above 3 GiB (4x the live size at the cutover, rounded up to a GiB), not at 100 MB', () => {
    expect(HEARTBEAT_DB_WARN_MB_PG).toBe(3 * 1024)
    // the live database at the cutover was 551.6 MiB: a size far above 100 MB and far below the threshold
    const live = systemInfoFromSize(551.6 * MB)
    expect(live.dbWarning).toBe(false)
    expect(live.dbSizeMB).toBe(551.6)
    expect(systemInfoFromSize(3 * 1024 * MB).dbWarning).toBe(false)
    const over = systemInfoFromSize(3 * 1024 * MB + 1)
    expect(over.dbWarning).toBe(true)
    expect(over.warnMB).toBe(3 * 1024)
  })
})
