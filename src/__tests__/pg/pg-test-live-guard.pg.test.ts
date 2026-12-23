// Pins the live-cluster guard of the PG test harness: a server that holds the live database is refused at the first admin
// call, before any CREATE ROLE, ALTER ROLE, CREATE DATABASE, DROP or advisory lock. The decision is one read-only SELECT on
// pg_database.
//
// The entry-point cells spy on pg.Client.prototype (connect, query, end) and answer "the live database is there" to the
// guard SELECT. Nothing is created on any server, no database named like the live one is needed, and no other test file
// can see the imitation. A refused call must issue exactly the guard SELECT: a removed guard call issues the next statement
// (a lock, a role query) and the cell goes red.
//
// The last cell runs the same check on the real server the run was given (MARVEEN_PG_TEST_URL, the throwaway one): it
// passes there, and it is the reason a run pointed at the live cluster stops in globalSetup, before the sweep.
//
// The end-to-end check on a server with a database named like the live one stays a manual run, documented in
// docs/db-facade.md (PostgreSQL test harness, checking the guard by hand).
import pg from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import setup from './global-setup.js'
import {
  LIVE_DATABASE,
  PgTestLiveClusterError,
  assertNotLiveCluster,
  createPgTestDb,
  dropPgTemplate,
  ensurePgTestRoles,
  pgTestUrl,
} from '../helpers/pg-test-db.js'

const GUARD_SQL = 'SELECT 1 FROM pg_database WHERE datname = $1'
const FAKE_URL = 'postgres://fake-admin@127.0.0.1:1/postgres' // never connected: connect is spied

interface FakeCall { sql: string; params: unknown[] }

function fakeServer(liveDatabasePresent: boolean): { client: pg.Client; calls: FakeCall[] } {
  const calls: FakeCall[] = []
  const client = {
    query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params })
      return Promise.resolve({ rowCount: liveDatabasePresent ? 1 : 0, rows: [] })
    },
  } as unknown as pg.Client
  return { client, calls }
}

// Spies every Client the harness creates. Returns the list of SQL text sent, in order.
function spyOnClients(liveDatabasePresent: boolean): string[] {
  const sent: string[] = []
  vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined)
  vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined)
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(((sql: string) => {
    sent.push(sql)
    if (sql === GUARD_SQL) return Promise.resolve({ rowCount: liveDatabasePresent ? 1 : 0, rows: [] })
    if (sql === 'SELECT 1') return Promise.resolve({ rowCount: 1, rows: [{ '?column?': 1 }] })
    // any other statement: a lock, a role or database statement. A refused call must never reach one.
    return Promise.resolve({ rowCount: 0, rows: [] })
  }) as never)
  return sent
}

describe('live-cluster guard (assertNotLiveCluster)', () => {
  it('refuses a server that holds the live database, with the named error', async () => {
    const { client } = fakeServer(true)
    await expect(assertNotLiveCluster(client)).rejects.toBeInstanceOf(PgTestLiveClusterError)
    await expect(assertNotLiveCluster(client)).rejects.toThrow(`"${LIVE_DATABASE}"`)
  })

  it('asks the server with one read-only SELECT on pg_database, nothing else', async () => {
    const { client, calls } = fakeServer(false)
    await assertNotLiveCluster(client)
    expect(calls).toHaveLength(1)
    expect(calls[0].sql).toMatch(/^SELECT 1 FROM pg_database WHERE datname = \$1$/)
    expect(calls[0].params).toEqual([LIVE_DATABASE])
    expect(calls[0].sql).not.toMatch(/CREATE|ALTER|DROP|GRANT/i)
  })

  it('lets a server without the live database through', async () => {
    const { client } = fakeServer(false)
    await expect(assertNotLiveCluster(client)).resolves.toBeUndefined()
  })

  it('pins the live database name to the literal "marveen", so a changed constant turns red', () => {
    expect(LIVE_DATABASE).toBe('marveen')
  })
})

describe('entry points refuse a server that holds the live database before any DDL', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('ensurePgTestRoles issues only the guard SELECT', async () => {
    const sent = spyOnClients(true)
    await expect(ensurePgTestRoles(FAKE_URL)).rejects.toBeInstanceOf(PgTestLiveClusterError)
    expect(sent).toEqual([GUARD_SQL])
  })

  it('createPgTestDb issues only the guard SELECT', async () => {
    const sent = spyOnClients(true)
    await expect(createPgTestDb({ url: FAKE_URL })).rejects.toBeInstanceOf(PgTestLiveClusterError)
    expect(sent).toEqual([GUARD_SQL])
  })

  it('dropPgTemplate issues only the guard SELECT', async () => {
    const sent = spyOnClients(true)
    await expect(dropPgTemplate('marveen_tpl_0000000000000000', FAKE_URL)).rejects.toBeInstanceOf(PgTestLiveClusterError)
    expect(sent).toEqual([GUARD_SQL])
  })

  it('the global setup refuses before the sweep (only its server check and the guard SELECT)', async () => {
    const before = process.env.MARVEEN_PG_TEST_URL
    process.env.MARVEEN_PG_TEST_URL = FAKE_URL
    try {
      const sent = spyOnClients(true)
      await expect(setup()).rejects.toBeInstanceOf(PgTestLiveClusterError)
      expect(sent).toEqual(['SELECT 1', GUARD_SQL])
    } finally {
      if (before === undefined) delete process.env.MARVEEN_PG_TEST_URL
      else process.env.MARVEEN_PG_TEST_URL = before
    }
  })
})

describe('the run server', () => {
  it('the run server (the throwaway one) does not hold the live database', async () => {
    const client = new pg.Client({ connectionString: pgTestUrl(), connectionTimeoutMillis: 10000 })
    await client.connect()
    try {
      await expect(assertNotLiveCluster(client)).resolves.toBeUndefined()
    } finally {
      await client.end().catch(() => undefined)
    }
  })
})
