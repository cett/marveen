// globalSetup of the default suite (vitest.config.ts). The suite holds both the database tests and the tests that need
// none, so a missing server does not stop the run: it is announced here, and every useTestDb test then FAILS on its own
// (createPgTestDb throws), never skips. A server that is named but does not answer, or that holds the live database,
// stops the run before any test, as in the PostgreSQL runs (pg/global-setup.ts).
import requireServer from '../pg/global-setup.js'
import { PG_TEST_URL_ENV } from './pg-test-db.js'

export default async function setup(): Promise<void> {
  if (!process.env[PG_TEST_URL_ENV]) {
    console.warn(`${PG_TEST_URL_ENV} is not set: the database tests (useTestDb) will FAIL, the others run. Use \`npm run test:local\` for a throwaway server.`)
    return
  }
  await requireServer()
}
