// Which task names count as a skill of an agent (web/schedule-skill-usage.ts). The write itself, through the real fire
// path and the database, is in schedule-skill-usage.test.ts (PostgreSQL).
//
// Privacy: neutral fixtures only (agent-a, skill-*).
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROJECT_ROOT, MAIN_AGENT_ID } from '../config.js'
import { isAgentSkill, skillRootsFor } from '../web/schedule-skill-usage.js'

const state = vi.hoisted(() => ({ root: '' }))

vi.mock('../web/agent-config.js', () => ({ agentDir: (name: string) => join(state.root, 'agents', name) }))

state.root = mkdtempSync(join(tmpdir(), 'skill-roots-'))

function writeSkill(dir: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: fixture\n---\n')
}

const agentRoot = () => join(state.root, 'agents', 'agent-a')
writeSkill(join(state.root, 'home', '.claude', 'skills', 'skill-global'))
writeSkill(join(agentRoot(), '.claude', 'skills', 'skill-local'))
writeSkill(join(agentRoot(), '.claude-config', 'skills', 'skill-alias'))
// a directory a traversing name would reach from the global root
writeSkill(join(state.root, 'home', '.claude', 'outside'))

beforeEach(() => {
  vi.stubEnv('HOME', join(state.root, 'home'))
  return () => vi.unstubAllEnvs()
})

afterAll(() => { rmSync(state.root, { recursive: true, force: true }) })

describe('isAgentSkill', () => {
  it.each(['skill-global', 'skill-local', 'skill-alias'])('finds %s', (name) => {
    expect(isAgentSkill('agent-a', name)).toBe(true)
  })

  it('does not give one agent the local skill of another', () => {
    expect(isAgentSkill('agent-b', 'skill-local')).toBe(false)
    expect(isAgentSkill('agent-b', 'skill-global')).toBe(true)
  })

  it.each(['missing', '', '..', '../outside', '.hidden', 'skill-global/..'])('refuses %j', (name) => {
    expect(isAgentSkill('agent-a', name)).toBe(false)
  })
})

describe('skillRootsFor', () => {
  it('the main agent works in the install root, a sub agent in its own directory', () => {
    expect(skillRootsFor(MAIN_AGENT_ID)).toContain(join(PROJECT_ROOT, '.claude-config', 'skills'))
    expect(skillRootsFor('agent-a')).toContain(join(agentRoot(), '.claude', 'skills'))
    expect(skillRootsFor('agent-a')).not.toContain(join(PROJECT_ROOT, '.claude-config', 'skills'))
  })
})
