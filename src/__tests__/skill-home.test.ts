import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The home tenant of an agent and invariant I1 (a canonical file is generated only from a 'fleet' row or a row of the
// home tenant of the agent in the id). Real database (useTestDb), real skill-regen, real files under a temp project.
// Row-level security has its own cells under __tests__/pg/.

const { FAKE_HOME, FAKE_PROJECT } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os')
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-home-'))
  return { FAKE_HOME: fakeHome, FAKE_PROJECT: path.join(fakeHome, 'project') }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => FAKE_HOME }
})
vi.mock('../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config.js')>()
  return { ...actual, PROJECT_ROOT: FAKE_PROJECT, MAIN_AGENT_ID: 'marveen', SKILL_SQL_REGEN: true }
})
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  AGENTS_BASE_DIR: join(FAKE_PROJECT, 'agents'),
  listAgentNames: () => ['agent-a', 'agent-b'],
  agentDir: (n: string) => join(FAKE_PROJECT, 'agents', n),
}))
vi.mock('../logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { createSkill, createTenant, getSkill, setTenantAgentAvailability } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { resolveNewSkillRowTenant, resolveSkillHomeTenant, skillRowExistsAnywhere, splitByHomeTenant } from '../db/skill-home.js'
import { isInstallSkill, parseCanonicalSkillId } from '../skill-class.js'
import { findSkillFileGaps, regenSingleSkillFile, regenSkillFilesFromSQL, removeGeneratedSkillFile } from '../web/skill-regen.js'
import { quarantineStagedSkills } from '../web/skill-import-quarantine.js'
import { isSkillIdTakenError } from '../web/skill-write-refusal.js'

const SYSTEM = { kind: 'system' as const, id: null }
const BODY = '---\nname: s\ndescription: d\n---\nbody\n'
const fileOf = (agent: string, dir: string) => join(FAKE_PROJECT, 'agents', agent, '.claude', 'skills', dir, 'SKILL.md')
const row = (id: string, tenant: string, isGlobal = false) =>
  createSkill({ id, name: id.slice(id.lastIndexOf('/') + 1), content: BODY, tenant_id: tenant, is_global: isGlobal }, SYSTEM)

useTestDb()

beforeEach(async () => {
  rmSync(FAKE_PROJECT, { recursive: true, force: true })
  mkdirSync(join(FAKE_PROJECT, 'agents', 'agent-a'), { recursive: true })
  mkdirSync(join(FAKE_PROJECT, 'agents', 'agent-b'), { recursive: true })
  await createTenant('co-x', 'Co X')
  await createTenant('co-y', 'Co Y')
})

afterAll(() => { rmSync(FAKE_HOME, { recursive: true, force: true }) })

describe('the class of a row comes from its id', () => {
  it('a canonical id is an install skill whatever its owner; any other id is one only as fleet', () => {
    expect(parseCanonicalSkillId('global/x')).toEqual({ scope: 'global' })
    expect(parseCanonicalSkillId('agent/agent-a/x')).toEqual({ scope: 'agent', agentId: 'agent-a', dir: 'x' })
    for (const id of ['agent/x', 'agent/agent-a/x/y', 'global/', 'agent/../x', 'co-x-helper', 'other/x']) {
      expect(parseCanonicalSkillId(id), id).toBeNull()
    }
    expect(isInstallSkill({ id: 'agent/agent-a/x', tenant_id: 'co-x' })).toBe(true)
    expect(isInstallSkill({ id: 'co-x-helper', tenant_id: 'co-x' })).toBe(false)
    expect(isInstallSkill({ id: 'co-x-helper', tenant_id: 'fleet' })).toBe(true)
  })
})

describe('the home tenant of an agent', () => {
  it('is default with no served tenant, the tenant with one, and none with two', async () => {
    expect(await resolveSkillHomeTenant('agent-a')).toBe('default')
    await setTenantAgentAvailability('co-x', 'agent-a', true)
    expect(await resolveSkillHomeTenant('agent-a')).toBe('co-x')
    await setTenantAgentAvailability('co-y', 'agent-a', true)
    expect(await resolveSkillHomeTenant('agent-a')).toBeNull()
  })

  // macOS: agents/Agent-A IS agents/agent-a. Another spelling must not fall into the "no served tenant" branch.
  it('has none for another spelling of an agent name, so no row of it is stamped or generated', async () => {
    await setTenantAgentAvailability('co-x', 'agent-a', true)
    for (const id of ['Agent-A', 'AGENT-A', 'agent-a ', 'agent_a', 'agént-a']) {
      expect(await resolveSkillHomeTenant(id), id).toBeNull()
    }
    expect(await resolveNewSkillRowTenant('agent/Agent-A/x')).toBeNull()
    expect((await splitByHomeTenant([{ id: 'agent/Agent-A/x', tenant_id: 'default' }])).home).toEqual([])
  })

  it('stamps an agent row with it and every other new row as fleet', async () => {
    await setTenantAgentAvailability('co-x', 'agent-a', true)
    expect(await resolveNewSkillRowTenant('agent/agent-a/x')).toBe('co-x')
    expect(await resolveNewSkillRowTenant('global/x')).toBe('fleet')
  })

  it('tells whether a row exists in any tenant', async () => {
    expect(await skillRowExistsAnywhere('agent/agent-a/x')).toBe(false)
    await row('agent/agent-a/x', 'co-y')
    expect(await skillRowExistsAnywhere('agent/agent-a/x')).toBe(true)
  })
})

describe('I1: who may have its canonical file generated', () => {
  beforeEach(async () => { await setTenantAgentAvailability('co-x', 'agent-a', true) })

  it('keeps the fleet and the home rows, and leaves out a row of any other tenant', async () => {
    const rows = [
      { id: 'agent/agent-a/home', tenant_id: 'co-x' },
      { id: 'agent/agent-a/old', tenant_id: 'fleet' },
      { id: 'agent/agent-a/planted', tenant_id: 'co-y' },
      { id: 'global/planted', tenant_id: 'co-x' },
      { id: 'global/real', tenant_id: 'fleet' },
    ]
    const split = await splitByHomeTenant(rows)
    expect(split.home.map((r) => r.id)).toEqual(['agent/agent-a/home', 'agent/agent-a/old', 'global/real'])
    expect(split.foreign.map((r) => r.id)).toEqual(['agent/agent-a/planted', 'global/planted'])
  })

  it('a single regen writes the home row and refuses the planted one', async () => {
    await row('agent/agent-a/home', 'co-x')
    await row('agent/agent-a/planted', 'co-y')
    expect((await regenSingleSkillFile('agent/agent-a/home')).written).toBe(true)
    expect(await regenSingleSkillFile('agent/agent-a/planted')).toEqual({ written: false, skipped: true, reason: 'not_home_tenant' })
    expect(existsSync(fileOf('agent-a', 'home'))).toBe(true)
    expect(existsSync(fileOf('agent-a', 'planted'))).toBe(false)
  })

  it('the full regen does the same, and the gap check names the planted row without counting it as missing', async () => {
    await row('agent/agent-a/home', 'co-x')
    await row('agent/agent-a/planted', 'co-y')
    await regenSkillFilesFromSQL()
    expect(existsSync(fileOf('agent-a', 'home'))).toBe(true)
    expect(existsSync(fileOf('agent-a', 'planted'))).toBe(false)
    const gaps = await findSkillFileGaps()
    expect(gaps.foreignRows).toEqual(['agent/agent-a/planted'])
    expect(gaps.skillFiles).toEqual([])
  })

  it('a deleted agent row of any tenant takes its file away, a tenant row with a global id never does', async () => {
    mkdirSync(join(FAKE_PROJECT, 'agents', 'agent-a', '.claude', 'skills', 'moved'), { recursive: true })
    await row('agent/agent-a/moved', 'co-x')
    await regenSingleSkillFile('agent/agent-a/moved')
    // the agent moved to another tenant afterwards: the row is no longer of its home tenant
    await setTenantAgentAvailability('co-x', 'agent-a', false)
    await setTenantAgentAvailability('co-y', 'agent-a', true)
    expect((await removeGeneratedSkillFile('agent/agent-a/moved', BODY, 'co-x')).removed).toBe(true)
    expect(existsSync(fileOf('agent-a', 'moved'))).toBe(false)

    await row('global/real', 'fleet', true)
    await regenSingleSkillFile('global/real')
    const globalFile = join(FAKE_HOME, '.claude', 'skills', 'real', 'SKILL.md')
    expect(existsSync(globalFile)).toBe(true)
    expect((await removeGeneratedSkillFile('global/real', BODY, 'co-x')).removed).toBe(false)
    expect(existsSync(globalFile)).toBe(true)
  })
})

describe('writers', () => {
  const stage = () => {
    const root = join(FAKE_HOME, 'stage')
    rmSync(root, { recursive: true, force: true })
    mkdirSync(join(root, 'imported'), { recursive: true })
    writeFileSync(join(root, 'imported', 'SKILL.md'), BODY)
    return { root, skills: ['imported'] }
  }
  const importFor = (agent: string) => quarantineStagedSkills(stage(), {
    idFor: (dir) => `agent/${agent}/${dir}`, isGlobal: false, describe: () => 'd', actor: { kind: 'import', id: null },
  })

  it('an archive import stamps the home tenant', async () => {
    await setTenantAgentAvailability('co-x', 'agent-a', true)
    expect((await importFor('agent-a')).quarantined.map((q) => q.name)).toEqual(['imported'])
    expect(await getSkill('agent/agent-a/imported')).toMatchObject({ tenant_id: 'co-x', status: 'pending_review' })
  })

  it('an archive import for a shared agent records nothing', async () => {
    await setTenantAgentAvailability('co-x', 'agent-a', true)
    await setTenantAgentAvailability('co-y', 'agent-a', true)
    const out = await importFor('agent-a')
    expect(out.shared).toBe(true)
    expect(out.quarantined).toEqual([])
    expect(await getSkill('agent/agent-a/imported')).toBeUndefined()
  })

  it('a second create of the same id is recognised as a taken id, another failure is not', async () => {
    await row('agent/agent-a/twice', 'default')
    const err = await row('agent/agent-a/twice', 'default').then(() => null, (e: unknown) => e)
    expect(isSkillIdTakenError(err)).toBe(true)
    expect(isSkillIdTakenError(Object.assign(new Error('duplicate key value violates unique constraint "skills_name_key"'), { code: '23505', constraint: 'skills_name_key', table: 'skills' }))).toBe(false)
  })
})
