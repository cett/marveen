// The admin role is accepted only for a global account: the shared cells against real PostgreSQL with forced row-level
// security, the backend booted as the APP role. One database per test.

import { afterEach, beforeEach } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { adminGlobalCells } from '../helpers/admin-global-cells.js'

let db: PgTestDb | undefined
beforeEach(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})

// Registered before the cells: after-hooks run in reverse order, so the server of the cells is closed first.
afterEach(async () => {
  setBackend(null)
  await db?.close()
  db = undefined
})

adminGlobalCells()
