// The single entry point of a test that needs the database.
//
//   const { dbx } = useTestDb()
//   it('...', async () => { await dbx.run(...) })
//
// It runs on PostgreSQL and needs a throwaway server: MARVEEN_PG_TEST_URL (an admin URL), or `npm run test:local`.
// Without one every test of a file that calls useTestDb() FAILS (createPgTestDb throws); nothing is skipped.
//
// Before each test: every piece of state the db layer keeps outside the connection is reset (the db context carrier,
// the backend behind `dbx`), a database is cloned from the baseline
// template (pg-test-db.ts) and `dbx` is pointed at the PG adapter on a pool of that database (useDbxBackend). After
// the test the pool is closed and the database dropped. One clone per test, not one per file with a TRUNCATE: the
// measured cost of the two is the same (about 0.2 s a test on the development machine) and a clone cannot leak a row
// or a sequence value.
//
// There is no SQLite handle (`db` stays unset), so a test or a module that still reads the raw handle fails loudly
// instead of quietly running against a second database. The three synchronous caches (system_config,
// model_profile_map, agent_settings) ARE filled, through the facade (load*Async), right after the switch and outside
// any transaction; they belong to the backend epoch (cache-owner.ts), so the next test never reads this test's cache.

import { beforeEach, afterEach, expect, vi, type MockInstance } from 'vitest'
import { dbx, type Dbx } from '../../db.js'
import { useDbxBackend } from '../../db/facade.js'
import { createPgDbx } from '../../db/pg/index.js'
import { STRICT_OUTSIDE_CALL_MESSAGE } from '../../db/pg/dbx.js'
import { loadSystemConfigCacheAsync } from '../../db/config-cache.js'
import { loadModelProfileMapCacheAsync } from '../../db/model-profile-map-cache.js'
import { loadAgentSettingsCacheAsync } from '../../db/agent-settings-cache.js'
import { noteDbCall, resetDbContextForTest } from '../../db/context.js'
import type { PgTestDb } from './pg-test-db.js'
import { testPgRole, withDefaultSystemContext } from './pg-app-role.js'
import { PG_TEST_APP_ROLE } from './pg-app-role.js'

/** Every useTestDb test runs on PostgreSQL. Kept for the callers that still ask; they are cleaned up together with it later. */
export function testDbMode(): 'sqlite' | 'pg' {
  return 'pg'
}

/** The error of the PG adapter's strict transaction rule (db/pg/dbx.ts): an ambient `dbx` call inside a transaction body. */
export const STRICT_TX_ERROR = /use the tx handle inside a transaction body/

/**
 * Runs a positive control: a test that makes an AMBIENT `dbx` call inside a `dbx.tx` body on purpose, to prove that the
 * spy of the test sees such a call. PostgreSQL refuses it with the strict-tx error (the call would run on another
 * connection, outside the transaction), so the control expects the refusal. The spy records the call before the guard
 * throws, so what the test asserts on stays.
 */
export async function ambientInTx(run: () => Promise<unknown>): Promise<void> {
  await expect(run()).rejects.toThrow(STRICT_TX_ERROR)
}

/** One plain facade call (outer dbx, not a tx handle) that PostgreSQL refused because it was made inside a transaction body. */
export interface StrictFacadeCall {
  op: 'run' | 'get' | 'all' | 'exec' | 'tx'
  /** The first 70 characters of the SQL text (empty for a `tx`, which has no SQL). */
  sql: string
}

export interface StrictFacadeWatch {
  /** The refused calls recorded since the watch started, in the order they were refused. */
  calls(): StrictFacadeCall[]
  /** The spy of one facade method (the call still goes through to the real method). */
  spy(op: StrictFacadeCall['op']): MockInstance
  /** Puts every facade method back. */
  restore(): void
}

/**
 * Watches the outer `dbx` methods (get, all, run, exec, tx) and records every call that the strict rule refuses: a plain
 * facade call made inside a transaction body (db/pg/dbx.ts, STRICT_OUTSIDE_CALL_MESSAGE). The record is taken when the
 * call's promise REJECTS, not when it is called, so a caller that swallows the error is still seen. The error is passed
 * on unchanged, so the behaviour is the same as without the watch. A refused `tx` that carries an error already recorded
 * from inside its body (the same Error object) is not recorded twice.
 *
 * `failWhen` (optional) makes a call whose SQL matches fail with 'lookup down' after the real call: a strict refusal
 * still wins, so the watch records it and the caller sees the refusal, as without the failure injection.
 *
 * A zero list is only a claim when the watch can see a call: the harness test of each file asserts the call is recorded.
 */
export function watchStrictFacadeCalls(opts: { failWhen?: RegExp } = {}): StrictFacadeWatch {
  const calls: StrictFacadeCall[] = []
  const refused = new WeakSet<Error>()
  const spies = new Map<StrictFacadeCall['op'], MockInstance>()
  for (const op of ['run', 'get', 'all', 'exec', 'tx'] as const) {
    const real = dbx[op] as unknown as (...a: unknown[]) => Promise<unknown>
    const spy = vi.spyOn(dbx, op).mockImplementation(((...a: unknown[]) => {
      const sql = typeof a[0] === 'string' ? a[0].slice(0, 70) : ''
      const failing = opts.failWhen !== undefined && opts.failWhen.test(sql)
      return real.apply(dbx, a).then(
        (value) => {
          if (failing) throw new Error('lookup down')
          return value
        },
        (err: unknown) => {
          if (err instanceof Error && err.message === STRICT_OUTSIDE_CALL_MESSAGE && !refused.has(err)) {
            refused.add(err)
            calls.push({ op, sql })
          }
          throw err
        },
      )
    }) as never)
    spies.set(op, spy as unknown as MockInstance)
  }
  return {
    calls: () => calls,
    spy: (op) => spies.get(op)!,
    restore: () => { for (const s of spies.values()) s.mockRestore() },
  }
}

/**
 * Reset the db layer state that lives outside the connection. This includes the backend behind `dbx`: a test that
 * pointed it at another implementation must not leave it there for the next test (a context leak between tests).
 */
export function resetDbTestState(): void {
  useDbxBackend(null)
  resetDbContextForTest()
}

// The admin (superuser) view of the same test database, for seeding rows the app role could not write.
let seedAdminDbx: Dbx | undefined

/**
 * The Dbx a test SEEDS a row through when the row is one the policies would refuse to the context of the call, on
 * purpose: an orphan child (a log row whose parent never existed, to test a retention sweep or a search on the log
 * alone). In the app-role run (pg-app-role.ts) it is the superuser's view, which no policy applies to; everywhere else
 * it is the test's own `dbx`, unchanged. The code under test still runs as the app role; only the fixture bypasses.
 */
export function seedDbx(dbx: Dbx): Dbx {
  return seedAdminDbx && testPgRole() === 'app' ? seedAdminDbx : dbx
}

// The pool a test's own DDL runs on in the app-role run (a trigger, a function, ALTER TABLE: the app role owns nothing).
let ownerDdlPool: { query(sql: string): Promise<unknown> } | undefined

/**
 * DDL a test runs for its own setup (a failure-injection trigger, a dropped column). In the app-role run (see
 * pg-app-role.ts) it goes through the OWNER pool, because the app role cannot create or alter anything; the trigger or
 * the change then applies to the app role's statements all the same. Everywhere else it is `dbx.exec`, as before.
 */
export async function testDdl(dbx: Dbx, sql: string, opts: { tables?: string[] } = {}): Promise<void> {
  if (ownerDdlPool && testPgRole() === 'app') {
    // a table the owner creates carries no right for the app role: `tables` names the ones the test then reads and writes
    const grants = (opts.tables ?? []).map((t) => `; GRANT SELECT, INSERT, UPDATE, DELETE ON ${t} TO ${PG_TEST_APP_ROLE}`).join('')
    // the statement is not a facade call here, but the one it replaces was: a test that counts the calls (db-context) sees the same number
    noteDbCall()
    await ownerDdlPool.query(sql + grants)
  } else await dbx.exec(sql)
}

export function useTestDb(): { dbx: Dbx } {
  let current: PgTestDb | undefined
  beforeEach(async () => {
    resetDbTestState()
    // loaded here, not at the top: a file that only imports resetDbTestState must not pull the PG harness in
    const { createPgTestDb } = await import('./pg-test-db.js')
    current = await createPgTestDb()
    // MARVEEN_TEST_PG_ROLE=app: the same tests as the role the dashboard runs as (pg-app-role.ts), the admin pool otherwise
    useDbxBackend(createPgDbx(testPgRole() === 'app' ? withDefaultSystemContext(current.appPool) : current.pool))
    ownerDdlPool = current.ownerPool
    seedAdminDbx = createPgDbx(current.pool) as unknown as Dbx
    // Open the pool's connections before the test starts. On a cold pool the second transaction of a `Promise.all` waits
    // for its connection to be set up and often begins after the first one has committed, so the cell stays green with
    // the lock removed. A floor, not a guarantee: a cell that must overlap every time holds a lock or a barrier itself.
    await Promise.all(Array.from({ length: 4 }, () => dbx.get('SELECT pg_sleep(0.02)')))
    // outside any transaction, after the clone: the three synchronous caches are filled for THIS backend (the epoch
    // the switch above just started), the counterpart of the cache loads at the end of initDatabase()
    await loadSystemConfigCacheAsync()
    await loadModelProfileMapCacheAsync()
    await loadAgentSettingsCacheAsync()
    // the loads above are db calls without a db context, and the context counters are something tests assert on
    // (db-context-route): the test starts with zero
    resetDbContextForTest()
  })
  afterEach(async () => {
    resetDbTestState()
    const toClose = current
    current = undefined
    ownerDdlPool = undefined
    seedAdminDbx = undefined
    await toClose?.close()
  })
  return { dbx }
}
