// A failed PostgreSQL size read is null, never 0: an unknown size must not read as an empty database (the heartbeat and the
// summary treat null as "nincs adat").
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPgDbx } from '../../db/pg/index.js'
import { dbx, useDbxBackend as setBackend } from '../../db/facade.js'
import { getDatabaseSizeBytes } from '../../db/agents.js'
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

describe('the PostgreSQL size read: a failure is null, not 0', () => {
  it('a rejected size query gives null', async () => {
    const spy = vi.spyOn(dbx, 'get').mockRejectedValueOnce(new Error('connection lost'))
    expect(await getDatabaseSizeBytes()).toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })

  it('a working read is the server number, above zero, and not null', async () => {
    const size = await getDatabaseSizeBytes()
    expect(size).not.toBeNull()
    expect(size).toBeGreaterThan(0)
  })
})
