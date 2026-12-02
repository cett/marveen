// X2/B e1: the agent-session guard of the break-glass CLIs. The decision is pure (a fake process table), and the CLI cells run the
// real script in a child process with a throw-away store: a mutating verb with the marker is refused (exit 77, one line, no file),
// and a read verb is never refused.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGENT_SESSION_ENV, MAX_ANCESTOR_DEPTH, agentSessionGuard, type ProcInfo,
} from '../agent-session-guard.js'

/** A fake process table: pid -> process. A missing pid is undefined (the process does not exist). */
function table(procs: ProcInfo[]): (pid: number) => ProcInfo | undefined {
  const byPid = new Map(procs.map((p) => [p.pid, p]))
  return (pid) => byPid.get(pid)
}

/** The chain of an agent's Bash child: shell (pid 300) -> claude (200) -> tmux server (100) -> launchd (1). */
const agentChain: ProcInfo[] = [
  { pid: 300, ppid: 200, comm: 'zsh' },
  { pid: 200, ppid: 100, comm: 'claude' },
  { pid: 100, ppid: 1, comm: 'tmux' },
  { pid: 1, ppid: 0, comm: 'launchd' },
]

/** The owner's terminal: shell (300) -> terminal app (200) -> launchd (1). No claude, no tmux. */
const ownerChain: ProcInfo[] = [
  { pid: 300, ppid: 200, comm: 'zsh' },
  { pid: 200, ppid: 1, comm: 'Terminal' },
  { pid: 1, ppid: 0, comm: 'launchd' },
]

describe('agentSessionGuard: the environment marker (signal 1)', () => {
  it('refuses when the marker is set, with no process table needed', () => {
    const r = agentSessionGuard({ env: { [AGENT_SESSION_ENV]: 'carl' }, pid: 300, proc: () => { throw new Error('not read') } })
    expect(r.refuse).toBe(true)
  })

  it('is no marker when it is empty or blank', () => {
    for (const v of ['', '   ']) {
      const r = agentSessionGuard({ env: { [AGENT_SESSION_ENV]: v }, pid: 300, proc: table(ownerChain) })
      expect(r.refuse).toBe(false)
    }
  })
})

describe('agentSessionGuard: the process ancestry (signal 2)', () => {
  it('refuses a claude process whose parent is a tmux server (the measured agent chain)', () => {
    const r = agentSessionGuard({ env: {}, pid: 300, proc: table(agentChain) })
    expect(r.refuse).toBe(true)
  })

  it('does not refuse the owner terminal (no claude, no tmux in the chain)', () => {
    const r = agentSessionGuard({ env: {}, pid: 300, proc: table(ownerChain) })
    expect(r.refuse).toBe(false)
  })

  it('does not refuse a claude process started from a normal terminal', () => {
    const chain: ProcInfo[] = [
      { pid: 300, ppid: 200, comm: 'zsh' }, { pid: 200, ppid: 150, comm: 'claude' }, { pid: 150, ppid: 1, comm: 'Terminal' },
      { pid: 1, ppid: 0, comm: 'launchd' },
    ]
    expect(agentSessionGuard({ env: {}, pid: 300, proc: table(chain) }).refuse).toBe(false)
  })

  it('finds the claude process inside the bound and not beyond it', () => {
    const deep = (depth: number): ProcInfo[] => {
      // pid 1000 is the CLI; `depth` plain shells above it, then claude under a tmux server
      const procs: ProcInfo[] = []
      for (let i = 0; i < depth; i++) procs.push({ pid: 1000 + i, ppid: 1001 + i, comm: 'sh' })
      procs.push({ pid: 1000 + depth, ppid: 1001 + depth, comm: 'claude' })
      procs.push({ pid: 1001 + depth, ppid: 1, comm: 'tmux' })
      procs.push({ pid: 1, ppid: 0, comm: 'launchd' })
      return procs
    }
    expect(agentSessionGuard({ env: {}, pid: 1000, proc: table(deep(MAX_ANCESTOR_DEPTH - 3)) }).refuse).toBe(true)
    expect(agentSessionGuard({ env: {}, pid: 1000, proc: table(deep(MAX_ANCESTOR_DEPTH + 5)) }).refuse).toBe(false)
  })

  it('an unreadable process table is no signal (the owner is not locked out)', () => {
    const r = agentSessionGuard({ env: {}, pid: 300, proc: () => { throw new Error('ps failed') } })
    expect(r.refuse).toBe(false)
  })

  it('a process that does not exist is no signal', () => {
    expect(agentSessionGuard({ env: {}, pid: 999999, proc: table([]) }).refuse).toBe(false)
  })
})

describe('agent-tokens CLI: the refusal of the mutating verbs (the real script, a throw-away store)', () => {
  let storeDir: string
  beforeEach(() => { storeDir = mkdtempSync(join(tmpdir(), 'at-guard-')) })
  afterEach(() => { rmSync(storeDir, { recursive: true, force: true }) })

  function cli(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    const env: NodeJS.ProcessEnv = {
      ...process.env, MARVEEN_STORE_DIR: storeDir, CLAUDECLAW_ENV_DIR: storeDir, DASHBOARD_TOKEN: '', ...extraEnv,
    }
    delete env['MARVEEN_PG_URL']
    return spawnSync(join(__dirname, '..', '..', 'node_modules', '.bin', 'tsx'), ['scripts/agent-tokens.ts', ...args],
      { cwd: join(__dirname, '..', '..'), encoding: 'utf-8', env })
  }

  it('a mutating verb with the agent-session marker exits 77, writes one line, and creates no token file', () => {
    const r = cli(['issue-operator'], { [AGENT_SESSION_ENV]: 'carl' })
    expect(r.status).toBe(77)
    const refusals = r.stderr.split('\n').filter((l) => l.includes('agent-tokens: refused'))
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toContain('refused (issue-operator)')
    expect(existsSync(join(storeDir, '.operator-token'))).toBe(false)
  })

  it('a read verb with the marker is never refused', () => {
    const r = cli(['check'], { [AGENT_SESSION_ENV]: 'carl' })
    expect(r.status).not.toBe(77)
    expect(r.stderr).not.toContain('agent-tokens: refused')
  })
})
