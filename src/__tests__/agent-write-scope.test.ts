// A caller may write an agent's skills only if it may write that agent. SQLite run: there is no row-level security
// here, so the route check is the only thing between a tenant admin and another tenant's agent. The cells are in
// helpers/agent-write-scope-cells.ts, shared with the PostgreSQL run.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, vi } from 'vitest'
import { initDatabase } from '../db.js'
import { defineAgentWriteScopeCells, WRITE_SCOPE_AGENTS, WRITE_SCOPE_MAIN } from './helpers/agent-write-scope-cells.js'

const fake = vi.hoisted(() => ({ root: '/nonexistent-agent-write-scope' }))
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => `${fake.root}/home` }))
vi.mock('../config.js', async (importOriginal) => {
  const actual = { ...(await importOriginal<typeof import('../config.js')>()), MAIN_AGENT_ID: 'agent-main', SKILL_SQL_REGEN: true }
  Object.defineProperty(actual, 'PROJECT_ROOT', { get: () => `${fake.root}/project`, enumerable: true })
  Object.defineProperty(actual, 'STORE_DIR', { get: () => `${fake.root}/store`, enumerable: true })
  return actual
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  const mocked = { ...actual, listAgentNames: () => WRITE_SCOPE_AGENTS, agentDir: (name: string) => `${fake.root}/project/agents/${name}` }
  Object.defineProperty(mocked, 'AGENTS_BASE_DIR', { get: () => `${fake.root}/project/agents`, enumerable: true })
  return mocked
})
vi.mock('../web/agent-scaffold.js', () => ({ generateSkillMd: vi.fn((name: string) => Promise.resolve(`---\nname: ${name}\ndescription: d\n---\ngenerated\n`)) }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

beforeAll(() => { fake.root = mkdtempSync(join(tmpdir(), 'agent-write-scope-')) })
afterAll(() => { rmSync(fake.root, { recursive: true, force: true }) })

if (WRITE_SCOPE_MAIN !== 'agent-main') throw new Error('the config mock and the cells disagree on the main agent id')

defineAgentWriteScopeCells(() => fake.root, () => { initDatabase(':memory:'); return Promise.resolve() })
