// An agent's own skills follow its first tenant. PostgreSQL run, the backend booted as the APP role under forced
// row-level security; the cells are in helpers/skill-home-move-cells.ts.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { dbx, setTenantAgentAvailability } from '../../db.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { runAs } from '../../db/context.js'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { defineSkillHomeMoveCells, MOVE_AGENTS } from '../helpers/skill-home-move-cells.js'

const fake = vi.hoisted(() => ({ root: '/nonexistent-skill-home-move' }))
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => `${fake.root}/home` }))
vi.mock('../../config.js', async (importOriginal) => {
  const actual = { ...(await importOriginal<typeof import('../../config.js')>()), MAIN_AGENT_ID: 'agent-main', SKILL_SQL_REGEN: true }
  Object.defineProperty(actual, 'PROJECT_ROOT', { get: () => `${fake.root}/project`, enumerable: true })
  return actual
})
vi.mock('../../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../web/agent-config.js')>()
  const mocked = { ...actual, listAgentNames: () => MOVE_AGENTS, agentDir: (name: string) => `${fake.root}/project/agents/${name}` }
  Object.defineProperty(mocked, 'AGENTS_BASE_DIR', { get: () => `${fake.root}/project/agents`, enumerable: true })
  return mocked
})
vi.mock('../../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

let db: PgTestDb
beforeAll(async () => {
  fake.root = mkdtempSync(join(tmpdir(), 'skill-home-move-pg-'))
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg')
})
afterAll(async () => { setBackend(null); await db.close(); rmSync(fake.root, { recursive: true, force: true }) })

defineSkillHomeMoveCells(
  () => fake.root,
  async () => {
    await db.pool.query('DROP TRIGGER IF EXISTS refuse_move ON skills')
    for (const table of ['skill_revisions', 'skill_files', 'skills', 'agent_tenant_context', 'tenant_agent_availability']) await db.pool.query(`DELETE FROM ${table}`)
    await db.pool.query("DELETE FROM tenants WHERE id IN ('co-a','co-b')")
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('default','Default',1), ('fleet','Fleet',1) ON CONFLICT DO NOTHING")
  },
  async () => {
    await db.pool.query("CREATE OR REPLACE FUNCTION refuse_move() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'move refused'; END $$")
    await db.pool.query('CREATE TRIGGER refuse_move BEFORE UPDATE ON skills FOR EACH ROW EXECUTE FUNCTION refuse_move()')
  },
)

// A token of a global admin (dashboard token, main agent, operator) carries the tenant 'default', so it runs in a tenant
// context. PostgreSQL row-level security refuses that context a write for another tenant: the move is refused, and the skill
// keeps its tenant. (The SQLite run had the opposite expectation, which is why the file is not ported as it was.)
it('a global admin calling with a token (tenant default) cannot move another tenant\'s agent: refused, the skill keeps its tenant', async () => {
  await expect(
    runAsRequest({ authenticated: true, role: 'admin', tenantId: 'default' }, () => setTenantAgentAvailability('co-a', 'agent-a', true)),
  ).rejects.toThrow(/row-level security/)
  const row = await runAs.system('move-test', () => dbx.get<{ tenant_id: string }>('SELECT tenant_id FROM skills WHERE id = ?', 'agent/agent-a/notes'))
  expect(row?.tenant_id).toBe('default')
})
