// Pins the live-cluster guard of the PG test harness: a server that holds the live database is refused at the
// first admin call, before any CREATE ROLE, ALTER ROLE, CREATE DATABASE or DROP. The decision is one read-only SELECT on
// pg_database, so the cells here run it against a fake client that answers "the live database is there" or "it is not":
// nothing is created on any server, and the live cluster is never a target of this file.
//
// The last cell runs the same check on the real server the run was given (MARVEEN_PG_TEST_URL, the throwaway one): it
// passes there, and it is the reason a run pointed at the live cluster stops in globalSetup, before the sweep.
//
// Entry-point coverage (ensurePgTestRoles, createPgTestDb, dropPgTemplate) is a manual run on a throwaway server with a
// database named like the live one, documented in docs/db-facade.md (PostgreSQL test harness, checking the guard by hand).
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { LIVE_DATABASE, PgTestLiveClusterError, assertNotLiveCluster, pgTestUrl } from '../helpers/pg-test-db.js'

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
