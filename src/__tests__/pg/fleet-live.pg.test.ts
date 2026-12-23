// The fleet live view against real PostgreSQL with forced row-level security, the backend booted as the APP role: the
// shared cells (the PG twin of the two new queries of src/db/fleet-live.ts), and what the policies add.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../web/agent-config.js')>()
  return {
    ...actual,
    listAgentNames: () => ['agent-a', 'agent-b', 'agent-f', 'agent-s'],
    readAgentDisplayName: (name: string) => name,
  }
})

import { useDbxBackend as setBackend } from '../../db/facade.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { fleetLiveCells, fleetLiveServer, seedFleet, sessionHeaders } from '../helpers/fleet-live-cells.js'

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

fleetLiveCells()

describe('row-level security under the route', () => {
  const api = fleetLiveServer()
  beforeEach(seedFleet)

  // The route reads in the request's own db context and lifts nothing. A global admin of the 'default' tenant runs as
  // that tenant, so the policies keep the other tenants' rows from it; the tenant-less admin session sees them.
  it("a 'default' tenant admin session gets no other tenant's row", async () => {
    const r = await api.get('/api/fleet-live', await sessionHeaders('user-default', 'admin', 'default'))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const text = JSON.stringify(r.body)
    expect(text).not.toContain('summary of agent-a')
    expect(text).not.toContain('ap-b')
    expect(r.body.edges).toEqual([])
  })
})
