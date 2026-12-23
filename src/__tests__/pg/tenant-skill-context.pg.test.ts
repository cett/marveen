// A tenant skill regen started from a tenant's request. PostgreSQL run, the backend booted as the APP role under forced
// row-level security; the cells are in helpers/tenant-skill-context-cells.ts, shared with the SQLite run. What keeps
// them green: every entry point of web/skill-regen.ts opens its own system context, so the caller's does not reach the
// reads of the served set.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { getServedTenantIds } from '../../db.js'
import { runAs } from '../../db/context.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { defineTenantSkillContextCells, CONTEXT_CELL_AGENTS } from '../helpers/tenant-skill-context-cells.js'

const fake = vi.hoisted(() => ({ root: '/nonexistent-tenant-skill-context' }))
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => `${fake.root}/home` }))
vi.mock('../../config.js', async (importOriginal) => {
  const actual = { ...(await importOriginal<typeof import('../../config.js')>()), MAIN_AGENT_ID: 'agent-main', SKILL_SQL_REGEN: true, TENANT_SKILL_FILES: 'single' }
  Object.defineProperty(actual, 'PROJECT_ROOT', { get: () => `${fake.root}/project`, enumerable: true })
  return actual
})
vi.mock('../../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../web/agent-config.js')>()
  const mocked = { ...actual, listAgentNames: () => CONTEXT_CELL_AGENTS, agentDir: (name: string) => `${fake.root}/project/agents/${name}` }
  Object.defineProperty(mocked, 'AGENTS_BASE_DIR', { get: () => `${fake.root}/project/agents`, enumerable: true })
  return mocked
})
vi.mock('../../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

let db: PgTestDb
beforeAll(async () => {
  fake.root = mkdtempSync(join(tmpdir(), 'tenant-skill-context-pg-'))
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})
afterAll(async () => { setBackend(null); await db.close(); rmSync(fake.root, { recursive: true, force: true }) })

defineTenantSkillContextCells(
  () => fake.root,
  async () => {
    for (const table of ['api_tokens', 'skill_revisions', 'skill_files', 'skills', 'agent_tenant_context', 'tenant_agent_availability']) await db.pool.query(`DELETE FROM ${table}`)
    await db.pool.query("DELETE FROM tenants WHERE id IN ('co-a','co-b')")
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default','Default',1), ('fleet','Fleet',1) ON CONFLICT DO NOTHING")
  },
)

// The hazard the cells stand on: without the system context a co-a caller takes a shared agent for a co-a-only one.
it('row-level security hides the other tenant of a shared agent from a co-a context', async () => {
  await runAs.system('context-cells', async () => {
    await db.pool.query("INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES ('co-b', 'agent-s', 1)")
    await db.pool.query("UPDATE tenants SET main_agent_id = 'agent-a' WHERE id = 'co-b'")
  })
  expect(await runAs.tenant('co-a', () => getServedTenantIds('agent-s'))).toEqual(['co-a'])
  expect(await runAs.tenant('co-a', () => getServedTenantIds('agent-a'))).toEqual(['co-a'])
  expect(await runAs.system('context-cells', () => getServedTenantIds('agent-s'))).toHaveLength(2)
  expect(await runAs.system('context-cells', () => getServedTenantIds('agent-a'))).toHaveLength(2)
})
