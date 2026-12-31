// The budget-alert check on PostgreSQL as the APPLICATION role (scripts/budget-alert-check.ts -> src/costops/budget-alert-job.ts).
//
// The check is fail-open (costops/budget-alert.ts): an empty context shows zero budgets and zero token rows, so a run without
// the system job exits 0 and alerts nothing. The cells show both sides:
//
//   - under the job (green): the warning is found, notified once, and the run logs one line with what it saw;
//   - without it (red, what a removed wrapper gives): zero budgets, no notification, no error;
//   - the agent and the tenant scopes each read their own slice, the raw table AND the monthly rollup;
//   - the entry point ends its pool (the app role holds no connection after the run), and a boot that cannot connect is a
//     thrown PgBootError naming the step, with no URL in it (the script turns it into a non-zero exit);
//   - the boot never migrates, even with a migrate URL configured (the coordinator boot, not initDatabaseAsync).
//
// Neutral fixtures only (agent-a, agent-b, tenant-t1, the default tenant). The store is a throwaway directory.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createPgTestDb, PG_TEST_APP_ROLE, type PgTestDb } from '../helpers/pg-test-db.js'

const { TMP_STORE, notify } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync, mkdirSync: mkdirp } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join: joinPath } = require('node:path')
  const root = mkdtempSync(joinPath(tmpdir(), 'budget-alert-pg-'))
  const store = joinPath(root, 'store')
  mkdirp(store, { recursive: true })
  return { TMP_STORE: store, notify: vi.fn().mockResolvedValue(true) }
})

vi.mock('../../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../paths.js')>()), STORE_DIR: TMP_STORE }))
vi.mock('../../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../config.js')>()), STORE_DIR: TMP_STORE }))
// the alert goes through deliverToChannel (true = delivered, the cooldown is set)
vi.mock('../../notify.js', () => ({ deliverToChannel: notify, notifyChannel: vi.fn() }))
vi.mock('../../db-migrations-pg.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../db-migrations-pg.js')>()
  return { ...real, applyPgMigrations: vi.fn(real.applyPgMigrations) }
})
// The weekly quota check reads files of the install, not the database (its own cells: quota-alert.test.ts). Here only how the
// job runs it matters, and no cell may read the checkout's real store.
vi.mock('../../costops/quota-alert.js', () => ({
  QUOTA_ALERT_ID: 'claude-weekly-quota',
  runQuotaAlertCheck: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no-reading' })),
}))
// pass-through unless a cell makes one call fail: the evaluation is the step after the boot, so a rejection there is a failure
// of the job with the boot complete
vi.mock('../../costops/budget-alert.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../costops/budget-alert.js')>()
  return { ...real, evaluateBudgets: vi.fn(real.evaluateBudgets) }
})

import { bootPgBackend, closePgBackend, PgBootError } from '../../db/pg-boot.js'
import { dbx } from '../../db/facade.js'
import { runAs } from '../../db/context.js'
import { runBudgetAlertCheck } from '../../costops/budget-alert-runner.js'
import { runBudgetAlertCli, runBudgetAlertJob } from '../../costops/budget-alert-job.js'
import { runQuotaAlertCheck } from '../../costops/quota-alert.js'
import { evaluateBudgets } from '../../costops/budget-alert.js'
import { applyPgMigrations } from '../../db-migrations-pg.js'
import { resetPgCredentialCaptureForTests } from '../../db/pg/url.js'
import { logger } from '../../logger.js'

// 2026-09-10 12:00 local: comfortably inside the month the rollup rows are keyed by ('2026-09').
const NOW_MS = new Date('2026-09-10T12:00:00').getTime()
const NOW_SEC = Math.floor(NOW_MS / 1000)
const HOUR_AGO = NOW_SEC - 3600
const STATE_PATH = join(TMP_STORE, 'budget-alert-state.json')

const made: PgTestDb[] = []
let seq = 0

afterAll(async () => { for (const d of made) await d.close() })
beforeEach(() => {
  rmSync(STATE_PATH, { force: true })
  mkdirSync(TMP_STORE, { recursive: true })
  vi.clearAllMocks()
})
afterEach(async () => {
  await closePgBackend()
  vi.unstubAllEnvs()
  resetPgCredentialCaptureForTests()
})

/** A database with the second tenant, the app URL in the environment (what the job boots on). */
async function seededDb(): Promise<PgTestDb> {
  const db = await createPgTestDb()
  made.push(db)
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-t1', 'Tenant 1', 1) ON CONFLICT DO NOTHING")
  vi.stubEnv('MARVEEN_PG_URL', db.appUrl)
  return db
}

/** A database URL nothing listens on. */
function stubUnreachableDatabase(): void {
  vi.stubEnv('MARVEEN_PG_URL', 'postgres://marveen_app:not-a-real-secret@127.0.0.1:1/none?connect_timeout=2')
}

interface BudgetFixture { id: string; scope: 'global' | 'agent' | 'tenant'; scope_ref?: string; amount: number }

/** A default-tenant budget row, written as the owner of the data (the admin oracle bypasses the policies). */
async function addBudget(db: PgTestDb, b: BudgetFixture): Promise<void> {
  await db.pool.query(
    `INSERT INTO cost_budgets (id, name, scope, scope_ref, amount, currency, warning_threshold, hard_threshold, block_on_hard, tenant_id, created_at, updated_at)
     VALUES ($1, $1, $2, $3, $4, 'HUF', 0.8, 1.0, 0, 'default', 1, 1)`,
    [b.id, b.scope, b.scope_ref ?? null, b.amount],
  )
}

/** A raw token_usage row, one hour before the evaluation clock: the current month. */
async function addRaw(db: PgTestDb, tenant: string, agent: string, input: number, output: number): Promise<void> {
  seq += 1
  await db.pool.query(
    'INSERT INTO token_usage (agent, session_id, timestamp, input_tokens, output_tokens, tenant_id) VALUES ($1, $2, $3, $4, $5, $6)',
    [agent, `session-${seq}`, HOUR_AGO, input, output, tenant],
  )
}

/** A rolled-up token_usage_monthly row for the evaluation month. */
async function addRollup(db: PgTestDb, tenant: string, agent: string, input: number, output: number): Promise<void> {
  await db.pool.query(
    "INSERT INTO token_usage_monthly (month, agent, model, input_tokens, output_tokens, tenant_id) VALUES ('2026-09', $1, '', $2, $3, $4)",
    [agent, input, output, tenant],
  )
}

const countRows = async (db: PgTestDb, table: string): Promise<number> =>
  Number((await db.pool.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n)

describe('under the system job (the wrapper of the job): the check sees the data and says what it saw', () => {
  it('the warning is found on the application role, notified once, and the run logs one line with the level of each budget', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'global-monthly', scope: 'global', amount: 1000 })
    await addRaw(db, 'default', 'agent-a', 600, 0)
    await addRaw(db, 'tenant-t1', 'agent-b', 300, 0)
    const info = vi.spyOn(logger, 'info')

    const out = await runBudgetAlertJob(NOW_MS)

    expect(out.backend).toBe('pg')
    expect(out.statuses).toHaveLength(1)
    expect(out.statuses[0]).toMatchObject({ level: 'warning', spent: 900 })
    expect(notify).toHaveBeenCalledTimes(1)
    const line = info.mock.calls.find((c) => c[1] === 'budget-alert-check: evaluated')
    // the exact shape, not a subset: the line carries the backend, the count, and per budget only the id, the level and the
    // rounded ratio. A spend, an amount or any other key added to it fails here (no spend and no amount in the line)
    expect(line?.[0]).toEqual({ backend: 'pg', budgets: 1, undelivered: 0, results: [{ id: 'global-monthly', level: 'warning', ratio: 0.9 }] })
    // neither the spend (900) nor the budget amount (1000) is anywhere in the line, whatever the key they sit under
    expect(JSON.stringify(line?.[0])).not.toMatch(/900|1000/)
  })
})

describe('without the system job the same data reads as nothing (what a removed wrapper gives)', () => {
  it('zero budgets, no alert and no error, while the rows exist (fail-open, so the blind run looks healthy)', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'global-monthly', scope: 'global', amount: 1000 })
    await addRaw(db, 'default', 'agent-a', 600, 0)
    await bootPgBackend({ migrateUrl: '' })

    expect((await runBudgetAlertCheck(NOW_MS)).statuses).toEqual([])
    expect(notify).not.toHaveBeenCalled()
    expect(await countRows(db, 'cost_budgets')).toBe(1)
    expect(await runAs.tenant('tenant-t1', () => dbx.all('SELECT id FROM cost_budgets'))).toEqual([])
  })
})

describe('the agent and the tenant scopes read their own slice, the raw table and the monthly rollup together', () => {
  it('agent-a: 100 rolled up + 200 raw = 300 (ok); tenant-t1: 500 rolled up + 400 raw = 900 (warning)', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'agent-a-monthly', scope: 'agent', scope_ref: 'agent-a', amount: 1000 })
    await addBudget(db, { id: 'tenant-t1-monthly', scope: 'tenant', scope_ref: 'tenant-t1', amount: 1000 })
    await addRollup(db, 'default', 'agent-a', 100, 0)
    await addRaw(db, 'default', 'agent-a', 200, 0)
    await addRollup(db, 'tenant-t1', 'agent-b', 0, 500)
    await addRaw(db, 'tenant-t1', 'agent-b', 400, 0)
    await addRaw(db, 'default', 'agent-z', 9999, 0) // another agent of the default tenant: in neither budget

    const out = await runBudgetAlertJob(NOW_MS)
    const byId = Object.fromEntries(out.statuses.map((s) => [s.budget.id, s]))

    expect(byId['agent-a-monthly']).toMatchObject({ spent: 300, level: 'ok' })
    expect(byId['tenant-t1-monthly']).toMatchObject({ spent: 900, level: 'warning' })
    expect(notify).toHaveBeenCalledTimes(1)
  })
})

/** The connections the app role holds on the test database right now. */
async function appConnections(db: PgTestDb): Promise<number> {
  return Number((await db.pool.query(
    'SELECT COUNT(*) AS n FROM pg_stat_activity WHERE usename = $1 AND datname = current_database()',
    [PG_TEST_APP_ROLE],
  )).rows[0].n)
}

/** Waits (up to 3 s) until the app role is back to `before` connections: a closed pool leaves at once, an open one stays for the idle timeout. */
async function settlesTo(db: PgTestDb, before: number): Promise<number> {
  const deadline = Date.now() + 3000
  let now = await appConnections(db)
  while (now > before && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    now = await appConnections(db)
  }
  return now
}

describe('the entry point: the pool is ended, and a boot failure is a named, URL-free error', () => {
  it('the app role holds no connection after the run (a job that keeps its pool would hold one for the idle timeout)', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'global-monthly', scope: 'global', amount: 1000 })
    await addRaw(db, 'default', 'agent-a', 600, 0)
    const before = await appConnections(db)

    await runBudgetAlertJob(NOW_MS)

    expect(await settlesTo(db, before)).toBe(before)
  })

  it('a job that fails AFTER the boot still ends its pool: the evaluation throws, the app role is back to zero connections', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'global-monthly', scope: 'global', amount: 1000 })
    await addRaw(db, 'default', 'agent-a', 600, 0)
    // the boot completes (the pool is open), then the evaluation step throws
    vi.mocked(evaluateBudgets).mockRejectedValueOnce(new Error('evaluation failed on purpose'))
    const err = await runBudgetAlertJob(NOW_MS).then(() => undefined, (e: unknown) => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(PgBootError)
    expect(String((err as Error).message)).toBe('evaluation failed on purpose')
    // the app role holds zero connections after the failed run: the pool the boot opened is closed on this path too
    expect(await settlesTo(db, 0)).toBe(0)
    expect(notify).not.toHaveBeenCalled()
  })

  it('the script run returns 1 when the job fails, and logs the failure', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'global-monthly', scope: 'global', amount: 1000 })
    await addRaw(db, 'default', 'agent-a', 600, 0)
    const error = vi.spyOn(logger, 'error')
    const stdout = vi.spyOn(process.stdout, 'write')
    vi.mocked(evaluateBudgets).mockRejectedValueOnce(new Error('evaluation failed on purpose'))

    expect(await runBudgetAlertCli(NOW_MS)).toBe(1)
    expect(stdout).not.toHaveBeenCalled() // the script prints nothing on stdout, failure or not
    expect(error.mock.calls.some((c) => c[1] === 'budget-alert-check failed')).toBe(true)
    expect(notify).not.toHaveBeenCalled()
  })

  it('an alert that does not reach the channel makes the script run exit 1 with a stderr line, and the next run retries it', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'global-monthly', scope: 'global', amount: 1000 })
    await addRaw(db, 'default', 'agent-a', 1200, 0) // over the limit: a hard alert is due
    notify.mockResolvedValueOnce(false)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    expect(await runBudgetAlertCli(NOW_MS)).toBe(1)
    expect(stderr.mock.calls.some((c) => String(c[0]).includes('1 alert(s) not delivered, the next run retries: global-monthly'))).toBe(true)
    stderr.mockRestore()
    expect(notify).toHaveBeenCalledTimes(1)

    // the second run must SEND again: a cooldown set by the failed first run would make it quiet and still exit 0
    notify.mockResolvedValueOnce(true)
    expect(await runBudgetAlertCli(NOW_MS)).toBe(0)
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it('an undelivered WARNING (the soft branch) makes the run exit 1 and names the budget; the next run sends the warning again', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'global-monthly', scope: 'global', amount: 1000 })
    await addRaw(db, 'default', 'agent-a', 600, 0)
    await addRaw(db, 'tenant-t1', 'agent-b', 300, 0) // 900 of 1000: the warning, not the hard alert
    notify.mockResolvedValueOnce(false)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    expect(await runBudgetAlertCli(NOW_MS)).toBe(1)
    expect(stderr.mock.calls.some((c) => String(c[0]).includes('the next run retries: global-monthly'))).toBe(true)
    stderr.mockRestore()
    expect(String(notify.mock.calls[0]?.[0])).toContain('Havi tokenkeret riasztás')

    // no cooldown was set by the failed delivery: the warning goes out again
    expect(await runBudgetAlertCli(NOW_MS)).toBe(0)
    expect(notify).toHaveBeenCalledTimes(2)
    expect(String(notify.mock.calls[1]?.[0])).toContain('Havi tokenkeret riasztás')
  })

  it('a throw after one budget was delivered keeps that budget\'s cooldown: the next run sends only the one that was not', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'agent-a-monthly', scope: 'agent', scope_ref: 'agent-a', amount: 1000 })
    await addBudget(db, { id: 'agent-b-monthly', scope: 'agent', scope_ref: 'agent-b', amount: 500 })
    await addRaw(db, 'default', 'agent-a', 1200, 0) // hard
    await addRaw(db, 'tenant-t1', 'agent-b', 800, 0) // hard
    // the first delivery is confirmed, the second throws (the channel call rejects, not false): the loop is cut short
    notify.mockResolvedValueOnce(true)
    notify.mockRejectedValueOnce(new Error('channel down on purpose'))

    expect(await runBudgetAlertCli(NOW_MS)).toBe(1)
    const sentFirst = String(notify.mock.calls[0]?.[0])
    const failedSecond = String(notify.mock.calls[1]?.[0])
    expect(sentFirst).not.toBe(failedSecond)

    // the second run must send only the budget the first run did not deliver; the delivered one is still cooling down
    notify.mockClear()
    expect(await runBudgetAlertCli(NOW_MS)).toBe(0)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(String(notify.mock.calls[0]?.[0])).toBe(failedSecond)
  })

  it('the script run returns 0 on a clean PostgreSQL run, and a warning in it notifies once', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'global-monthly', scope: 'global', amount: 1000 })
    await addRaw(db, 'default', 'agent-a', 600, 0)
    await addRaw(db, 'tenant-t1', 'agent-b', 300, 0) // 900 of 1000: the warning

    const info = vi.spyOn(logger, 'info')
    const stdout = vi.spyOn(process.stdout, 'write')

    expect(await runBudgetAlertCli(NOW_MS)).toBe(0)
    expect(stdout).not.toHaveBeenCalled() // a clean run prints nothing on stdout
    // exit 0 is not enough: the run must have SEEN the budget (a blind run also exits 0), which the info line states
    const line = info.mock.calls.find((c) => c[1] === 'budget-alert-check: evaluated')
    expect(line?.[0]).toMatchObject({ backend: 'pg', budgets: 1, results: [{ id: 'global-monthly', level: 'warning' }] })
  })

  it('a connection that cannot be made refuses at the pool step, and the error holds no password', async () => {
    stubUnreachableDatabase()

    const err = await runBudgetAlertJob(NOW_MS).then(() => undefined, (e: unknown) => e)

    expect(err).toBeInstanceOf(PgBootError)
    expect((err as PgBootError).step).toBe('pool')
    expect(String((err as Error).message)).not.toContain('not-a-real-secret')
  })
})

describe('the weekly quota check inside the job: neither part takes the other down', () => {
  async function seeded(): Promise<PgTestDb> {
    const db = await seededDb()
    await addBudget(db, { id: 'global-monthly', scope: 'global', amount: 1000 })
    await addRaw(db, 'default', 'agent-a', 900, 0) // the budget warning is due in every cell
    return db
  }

  it('an undelivered quota alert is in the undelivered list and makes the run exit 1', async () => {
    await seeded()
    vi.mocked(runQuotaAlertCheck).mockResolvedValue({ outcome: 'undelivered', percent: 85, threshold: 80 })
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    expect(await runBudgetAlertCli(NOW_MS)).toBe(1)
    expect(stderr.mock.calls.some((c) => String(c[0]).includes('1 alert(s) not delivered, the next run retries: claude-weekly-quota'))).toBe(true)
    stderr.mockRestore()
    expect(notify).toHaveBeenCalledTimes(1) // the budget warning still went out
    vi.mocked(runQuotaAlertCheck).mockResolvedValue({ outcome: 'skipped', reason: 'no-reading' })
  })

  it('a quota check that throws does not stop the budgets, and fails the run', async () => {
    await seeded()
    vi.mocked(runQuotaAlertCheck).mockRejectedValueOnce(new Error('quota failed on purpose'))

    expect(await runBudgetAlertCli(NOW_MS)).toBe(1)
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('a database that cannot be reached still runs the quota check, and the run still fails on the boot', async () => {
    stubUnreachableDatabase()

    await expect(runBudgetAlertJob(NOW_MS)).rejects.toBeInstanceOf(PgBootError)
    expect(runQuotaAlertCheck).toHaveBeenCalledTimes(1)
    expect(runQuotaAlertCheck).toHaveBeenCalledWith(NOW_MS)
  })
})

describe('the boot is the coordinator boot: it never migrates', () => {
  it('a migrate URL in the environment is not used by the job (no applyPgMigrations call)', async () => {
    const db = await seededDb()
    await addBudget(db, { id: 'global-monthly', scope: 'global', amount: 1000 })
    await addRaw(db, 'default', 'agent-a', 600, 0)
    vi.stubEnv('MARVEEN_PG_MIGRATE_URL', db.ownerUrl)

    const out = await runBudgetAlertJob(NOW_MS)

    expect(out.backend).toBe('pg')
    expect(vi.mocked(applyPgMigrations)).not.toHaveBeenCalled()
  })
})
