// Tenant skill files and the coordinator of another tenant. PostgreSQL run, the backend booted as the APP role under
// forced row-level security; the cells are in helpers/tenant-skill-coordinator-cells.ts, shared with the SQLite run.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, vi } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { defineTenantSkillCoordinatorCells, COORDINATOR_CELL_AGENTS } from '../helpers/tenant-skill-coordinator-cells.js'

const fake = vi.hoisted(() => ({ root: '/nonexistent-tenant-skill-coordinator' }))
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => `${fake.root}/home` }))
vi.mock('../../config.js', async (importOriginal) => {
  const actual = { ...(await importOriginal<typeof import('../../config.js')>()), MAIN_AGENT_ID: 'agent-main', SKILL_SQL_REGEN: true, TENANT_SKILL_FILES: 'single' }
  Object.defineProperty(actual, 'PROJECT_ROOT', { get: () => `${fake.root}/project`, enumerable: true })
  return actual
})
vi.mock('../../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../web/agent-config.js')>()
  const mocked = { ...actual, listAgentNames: () => COORDINATOR_CELL_AGENTS, agentDir: (name: string) => `${fake.root}/project/agents/${name}` }
  Object.defineProperty(mocked, 'AGENTS_BASE_DIR', { get: () => `${fake.root}/project/agents`, enumerable: true })
  return mocked
})
vi.mock('../../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

let db: PgTestDb
beforeAll(async () => {
  fake.root = mkdtempSync(join(tmpdir(), 'tenant-skill-coordinator-pg-'))
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})
afterAll(async () => { setBackend(null); await db.close(); rmSync(fake.root, { recursive: true, force: true }) })

defineTenantSkillCoordinatorCells(
  () => fake.root,
  async () => {
    for (const table of ['skill_revisions', 'skill_files', 'skills', 'agent_tenant_context', 'tenant_agent_availability']) await db.pool.query(`DELETE FROM ${table}`)
    await db.pool.query("DELETE FROM tenants WHERE id IN ('co-a','co-b')")
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default','Default',1), ('fleet','Fleet',1) ON CONFLICT DO NOTHING")
  },
)
