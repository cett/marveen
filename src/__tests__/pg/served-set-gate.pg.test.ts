// Only a global admin changes which tenant an agent serves. PostgreSQL run, the backend booted as the APP role under
// forced row-level security; the cells are in helpers/served-set-gate-cells.ts, shared with the SQLite run.
import { afterAll, beforeAll, vi } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { defineServedSetGateCells, gateHumanSessionOf, GATE_AGENTS } from '../helpers/served-set-gate-cells.js'

vi.mock('../../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../config.js')>()), MAIN_AGENT_ID: 'agent-main' }))
vi.mock('../../web/approval-human-only.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../web/approval-human-only.js')>()),
  humanSessionOf: (req: unknown) => gateHumanSessionOf(req),
}))
vi.mock('../../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../web/agent-config.js')>()),
  listAgentNames: () => GATE_AGENTS,
  isKnownAgent: (name: string) => GATE_AGENTS.includes(name),
}))
vi.mock('../../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

let db: PgTestDb
beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})
afterAll(async () => { setBackend(null); await db.close() })

defineServedSetGateCells(async () => {
  for (const table of ['tenant_agent_availability', 'agent_tenant_context']) await db.pool.query(`DELETE FROM ${table}`)
  await db.pool.query("DELETE FROM tenants WHERE id IN ('co-a','co-b')")
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default','Default',1), ('fleet','Fleet',1) ON CONFLICT DO NOTHING")
})
