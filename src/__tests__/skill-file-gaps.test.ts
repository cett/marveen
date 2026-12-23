import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

// findSkillFileGaps(): DB rows whose generated files are missing on disk (the
// state right after a restore). Real filesystem under a temp project, DB faked.

const { FAKE_HOME, FAKE_PROJECT, store, files, grants, avail } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os')
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-file-gaps-'))
  return {
    FAKE_HOME: fakeHome,
    FAKE_PROJECT: path.join(fakeHome, 'project'),
    store: new Map<string, any>(),
    files: new Map<string, Array<{ rel_path: string; content: Buffer; mode: number }>>(),
    grants: new Map<string, string[]>(),
    avail: new Map<string, string[]>(),
  }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => FAKE_HOME }
})
vi.mock('../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config.js')>()
  return { ...actual, PROJECT_ROOT: FAKE_PROJECT, MAIN_AGENT_ID: 'marveen', SKILL_SQL_REGEN: true, TENANT_SKILL_FILES: 'single' }
})
vi.mock('../web/agent-config.js', () => ({ AGENTS_BASE_DIR: join(FAKE_PROJECT, 'agents'), listAgentNames: () => ['ann'] }))
vi.mock('../logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('../db.js', () => ({
  getSkill: vi.fn((id: string) => Promise.resolve(store.get(id))),
  listAllSkills: vi.fn(() => Promise.resolve([...store.values()])),
  listSkillAccess: vi.fn((id: string) => Promise.resolve((grants.get(id) ?? []).map(t => ({ skill_id: id, tenant_id: t })))),
  getEnabledAgentsForTenant: vi.fn((t: string) => Promise.resolve(avail.get(t) ?? [])),
  getTenantsForAgent: vi.fn((a: string) => Promise.resolve([...avail.entries()].filter(([, agents]) => agents.includes(a)).map(([t]) => t))),
  getServedTenantIds: vi.fn((a: string) => Promise.resolve([...avail.entries()].filter(([, agents]) => agents.includes(a)).map(([t]) => t))),
  listSkillFiles: vi.fn((id: string) => Promise.resolve(files.get(id) ?? [])),
  seedSkillFileIfAbsent: vi.fn(),
}))

import { findSkillFileGaps, findSkillFileGapItems, findMissingSkillFiles, regenSkillFilesFromSQL, SkillFileGapCheckError } from '../web/skill-regen.js'
import { listAllSkills, listSkillFiles } from '../db.js'
import { logger } from '../logger.js'

afterAll(() => { rmSync(FAKE_HOME, { recursive: true, force: true }) })

const row = (id: string, tenant = 'fleet') => store.set(id, { id, name: id, description: '', content: '---\nname: x\n---\nbody\n', tenant_id: tenant, is_global: 0, status: 'live' })
const globalDir = (n: string) => join(FAKE_HOME, '.claude', 'skills', n)

beforeEach(() => {
  rmSync(FAKE_HOME, { recursive: true, force: true })
  mkdirSync(join(FAKE_PROJECT, 'agents', 'ann'), { recursive: true })
  store.clear(); files.clear(); grants.clear(); avail.clear()
})

describe('findSkillFileGaps', () => {
  it('is empty for an empty DB', async () => {
    expect(await findSkillFileGaps()).toEqual({ skillFiles: [], companionFiles: [], tenantCopies: [] })
  })

  it('reports a fleet skill, its companion file and a tenant copy that are all missing (fresh restore)', async () => {
    row('global/demo')
    files.set('global/demo', [{ rel_path: 'scripts/run.sh', content: Buffer.from('x'), mode: 0o755 }])
    row('acme-t', 'acme'); avail.set('acme', ['ann'])
    expect(await findSkillFileGaps()).toEqual({
      skillFiles: ['global/demo'],
      companionFiles: ['global/demo:scripts/run.sh'],
      tenantCopies: ['acme-t@ann'],
    })
  })

  it('reports only the companion file when SKILL.md is there but the companion is not', async () => {
    row('global/demo')
    files.set('global/demo', [{ rel_path: 'references/a.md', content: Buffer.from('x'), mode: 0o644 }])
    mkdirSync(globalDir('demo'), { recursive: true })
    writeFileSync(join(globalDir('demo'), 'SKILL.md'), 'anything')
    expect(await findSkillFileGaps()).toEqual({ skillFiles: [], companionFiles: ['global/demo:references/a.md'], tenantCopies: [] })
  })

  it('reports an unsafe companion path as missing instead of probing outside the skill dir', async () => {
    row('global/demo')
    files.set('global/demo', [{ rel_path: '../escape', content: Buffer.from('x'), mode: 0o644 }])
    mkdirSync(globalDir('demo'), { recursive: true })
    writeFileSync(join(globalDir('demo'), 'SKILL.md'), 'anything')
    expect((await findSkillFileGaps()).companionFiles).toEqual(['global/demo:../escape'])
  })

  it('is empty again after the regen has written everything', async () => {
    row('global/demo')
    files.set('global/demo', [{ rel_path: 'scripts/run.sh', content: Buffer.from('x'), mode: 0o755 }])
    row('acme-t', 'acme'); avail.set('acme', ['ann'])
    expect((await regenSkillFilesFromSQL()).errors).toBe(0)
    expect(await findSkillFileGaps()).toEqual({ skillFiles: [], companionFiles: [], tenantCopies: [] })
  })

  it('does not count a tenant with no agent (DB-only by design)', async () => {
    row('acme-t', 'acme')
    expect((await findSkillFileGaps()).tenantCopies).toEqual([])
  })

  it('does not write anything', async () => {
    row('global/demo')
    await findSkillFileGaps()
    expect(existsSync(globalDir('demo'))).toBe(false)
  })
})

// A gap check that could not look is not "no gaps". The write paths keep their tolerance (safeListSkillFiles): only the CHECK is honest.
describe('findSkillFileGaps / findMissingSkillFiles: a check that could not be made says so', () => {
  const SECRETS = ['acme-t', 'acme', 'global/demo', 'ann']
  const listFromMap = (id: string) => Promise.resolve((files.get(id) ?? []) as never)

  it('an unreadable skills table is an error (not an empty gap list), and the message names no skill, tenant or agent', async () => {
    row('global/demo')
    vi.mocked(listAllSkills).mockRejectedValueOnce(new Error('connection refused for acme-t'))
    const err = await findSkillFileGaps().then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(SkillFileGapCheckError)
    for (const s of SECRETS) expect((err as Error).message).not.toContain(s)
    expect((err as Error).message).toMatch(/skills table could not be read/)
  })

  it('findSkillFileGapItems too, and findMissingSkillFiles', async () => {
    vi.mocked(listAllSkills).mockRejectedValueOnce(new Error('x'))
    await expect(findSkillFileGapItems()).rejects.toBeInstanceOf(SkillFileGapCheckError)
    vi.mocked(listAllSkills).mockRejectedValueOnce(new Error('x'))
    await expect(findMissingSkillFiles()).rejects.toBeInstanceOf(SkillFileGapCheckError)
  })

  it('a companion listing that fails for ONE skill is an error, not "0 files" and not a partial answer', async () => {
    row('global/demo'); row('global/other')
    mkdirSync(globalDir('demo'), { recursive: true }); writeFileSync(join(globalDir('demo'), 'SKILL.md'), 'x')
    mkdirSync(globalDir('other'), { recursive: true }); writeFileSync(join(globalDir('other'), 'SKILL.md'), 'x')
    vi.mocked(listSkillFiles).mockImplementation((id: string) => (id === 'global/other' ? Promise.reject(new Error('read failed')) : Promise.resolve([])))
    try {
      await expect(findSkillFileGaps()).rejects.toBeInstanceOf(SkillFileGapCheckError)
    } finally {
      vi.mocked(listSkillFiles).mockImplementation(listFromMap)
    }
  })

  it('the error names no tenant skill (the message is fixed), and the log names an id only for a global skill', async () => {
    row('acme-t', 'acme'); avail.set('acme', ['ann'])
    vi.mocked(listSkillFiles).mockImplementation(() => Promise.reject(new Error('read failed')))
    vi.mocked(logger.error).mockClear()
    try {
      const err = await findSkillFileGaps().then(() => null, (e: unknown) => e)
      expect(err).toBeInstanceOf(SkillFileGapCheckError)
      for (const s of SECRETS) expect((err as Error).message).not.toContain(s)
      expect(vi.mocked(logger.error).mock.calls.some((c) => 'id' in (c[0] as object))).toBe(false) // no id for a non-fleet skill
      store.clear(); avail.clear() // the tenant skill would fail first: look at the global one alone
      row('global/demo')
      vi.mocked(logger.error).mockClear()
      await findSkillFileGaps().catch(() => undefined)
      expect(vi.mocked(logger.error).mock.calls.some((c) => (c[0] as { id?: string }).id === 'global/demo')).toBe(true)
    } finally {
      vi.mocked(listSkillFiles).mockImplementation(listFromMap)
    }
  })

  it('the write path still tolerates a failing companion listing (regen goes on, no throw)', async () => {
    row('global/demo')
    vi.mocked(listSkillFiles).mockImplementation(() => Promise.reject(new Error('read failed')))
    try {
      await expect(regenSkillFilesFromSQL()).resolves.toBeDefined()
    } finally {
      vi.mocked(listSkillFiles).mockImplementation(listFromMap)
    }
  })

  it('a readable table and readable listings still answer as before (the honest check is not an always-throwing one)', async () => {
    row('global/demo')
    expect(await findSkillFileGaps()).toEqual({ skillFiles: ['global/demo'], companionFiles: [], tenantCopies: [] })
  })
})
