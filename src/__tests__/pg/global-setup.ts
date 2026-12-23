// vitest.pg.config.ts globalSetup: the PG tests need a server, so a missing or unreachable one fails the run here
// with a clear message instead of failing every test (or, worse, skipping them).
// After the server check it sweeps the databases that runs which died before their teardown left behind
// (helpers/pg-test-sweep.ts): never fails the run, only a local server, one info line.
import pg from 'pg'
import { PG_TEST_URL_ENV, PgTestLiveClusterError, assertNotLiveCluster, pgTestUrl } from '../helpers/pg-test-db.js'
import { sweepStalePgTestDatabases, sweepSummary } from '../helpers/pg-test-sweep.js'

export default async function setup(): Promise<void> {
  const url = pgTestUrl()
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10000 })
  try {
    await client.connect()
    await client.query('SELECT 1')
    // before the sweep: the sweep drops databases, and a server that holds the live one is refused, not swept
    await assertNotLiveCluster(client)
  } catch (err) {
    if (err instanceof PgTestLiveClusterError) throw err
    throw new Error(`${PG_TEST_URL_ENV} is set but the server does not answer: ${(err as Error).message}`, { cause: err })
  } finally {
    await client.end().catch(() => undefined)
  }
  const swept = await sweepStalePgTestDatabases({ url })
  if (swept.skipped === null) console.info(sweepSummary(swept))
}
