// A tenant skill regen started from a tenant's request. SQLite run (no row-level security: it guards the served-set
// rule on the same routes); the cells are in helpers/tenant-skill-context-cells.ts, shared with the PostgreSQL run.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, vi } from 'vitest'
import { initDatabase } from '../db.js'
import { defineTenantSkillContextCells, CONTEXT_CELL_AGENTS } from './helpers/tenant-skill-context-cells.js'

const fake = vi.hoisted(() => ({ root: '/nonexistent-tenant-skill-context' }))
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => `${fake.root}/home` }))
vi.mock('../config.js', async (importOriginal) => {
  const actual = { ...(await importOriginal<typeof import('../config.js')>()), MAIN_AGENT_ID: 'agent-main', SKILL_SQL_REGEN: true, TENANT_SKILL_FILES: 'single' }
  Object.defineProperty(actual, 'PROJECT_ROOT', { get: () => `${fake.root}/project`, enumerable: true })
  return actual
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  const mocked = { ...actual, listAgentNames: () => CONTEXT_CELL_AGENTS, agentDir: (name: string) => `${fake.root}/project/agents/${name}` }
  Object.defineProperty(mocked, 'AGENTS_BASE_DIR', { get: () => `${fake.root}/project/agents`, enumerable: true })
  return mocked
})
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

beforeAll(() => { fake.root = mkdtempSync(join(tmpdir(), 'tenant-skill-context-')) })
afterAll(() => { rmSync(fake.root, { recursive: true, force: true }) })

defineTenantSkillContextCells(
  () => fake.root,
  () => { initDatabase(':memory:'); return Promise.resolve() },
)
