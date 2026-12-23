// An agent's own skills follow its first tenant. SQLite run; the cells are in helpers/skill-home-move-cells.ts, shared
// with the PostgreSQL run.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { db, dbx, initDatabase, setTenantAgentAvailability } from '../db.js'
import { runAsRequest } from '../db/background-jobs.js'
import { runAs } from '../db/context.js'
import { defineSkillHomeMoveCells, MOVE_AGENTS } from './helpers/skill-home-move-cells.js'

const fake = vi.hoisted(() => ({ root: '/nonexistent-skill-home-move' }))
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => `${fake.root}/home` }))
vi.mock('../config.js', async (importOriginal) => {
  const actual = { ...(await importOriginal<typeof import('../config.js')>()), MAIN_AGENT_ID: 'agent-main', SKILL_SQL_REGEN: true }
  Object.defineProperty(actual, 'PROJECT_ROOT', { get: () => `${fake.root}/project`, enumerable: true })
  return actual
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  const mocked = { ...actual, listAgentNames: () => MOVE_AGENTS, agentDir: (name: string) => `${fake.root}/project/agents/${name}` }
  Object.defineProperty(mocked, 'AGENTS_BASE_DIR', { get: () => `${fake.root}/project/agents`, enumerable: true })
  return mocked
})
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

beforeAll(() => { fake.root = mkdtempSync(join(tmpdir(), 'skill-home-move-')) })
afterAll(() => { rmSync(fake.root, { recursive: true, force: true }) })

defineSkillHomeMoveCells(
  () => fake.root,
  () => { initDatabase(':memory:'); return Promise.resolve() },
  () => { db.exec("CREATE TRIGGER refuse_move BEFORE UPDATE ON skills BEGIN SELECT RAISE(ABORT, 'move refused'); END"); return Promise.resolve() },
)

// A token of a global admin (dashboard token, main agent, operator) carries the tenant 'default', so it runs in a tenant
// context. SQLite only: PostgreSQL row-level security refuses a 'default' context the write for another tenant.
it('a global admin calling with a token (tenant default) moves the skills like a session does', async () => {
  await runAsRequest({ authenticated: true, role: 'admin', tenantId: 'default' }, () => setTenantAgentAvailability('co-a', 'agent-a', true))
  const row = await runAs.system('move-test', () => dbx.get<{ tenant_id: string }>('SELECT tenant_id FROM skills WHERE id = ?', 'agent/agent-a/notes'))
  expect(row?.tenant_id).toBe('co-a')
})
