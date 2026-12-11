// X2/B e1: the agent-session guard of the break-glass CLIs. The decision is pure (a fake process table and a fake tmux pane list),
// and the CLI cells run the real script in a child process with a throw-away store: a mutating verb with the marker is refused
// (exit 77, one line, no file), and a read verb is never refused.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import {
  AGENT_SESSION_ENV, AGENT_TOKENS_MUTATING_VERBS, DASHBOARD_USER_MUTATING_VERBS, MAX_ANCESTOR_DEPTH, agentSessionGuard,
  isAgentSessionName, type GuardDeps, type PaneInfo, type ProcInfo,
} from '../agent-session-guard.js'
import { buildMainSessionRespawnCmd } from '../web/channel-monitor.js'
import { refusalFor } from '../dashboard-user/cli.js'
import { MAIN_CHANNELS_SESSION } from '../web/main-agent.js'

/** A fake process table: pid -> process. A missing pid is undefined (the process does not exist). */
function table(procs: ProcInfo[]): (pid: number) => ProcInfo | undefined {
  const byPid = new Map(procs.map((p) => [p.pid, p]))
  return (pid) => byPid.get(pid)
}

/** Deps for one process: the table, the panes, no marker. */
function deps(pid: number, procs: ProcInfo[], panes: PaneInfo[], env: Record<string, string | undefined> = {}): GuardDeps {
  return { env, pid, proc: table(procs), panes: () => panes }
}

/** The Bash child of an agent: shell (300) -> claude (200, the pane process of agent-a) -> tmux server (100) -> launchd (1). */
const agentChain: ProcInfo[] = [
  { pid: 300, ppid: 200, comm: 'zsh' },
  { pid: 200, ppid: 100, comm: 'claude' },
  { pid: 100, ppid: 1, comm: 'tmux' },
  { pid: 1, ppid: 0, comm: 'launchd' },
]
const agentPanes: PaneInfo[] = [{ pane_pid: 200, session_name: 'agent-a' }]

/** The owner's shell in a normal terminal: shell (300) -> terminal app (200) -> launchd (1). No tmux. */
const ownerChain: ProcInfo[] = [
  { pid: 300, ppid: 500, comm: 'zsh' },
  { pid: 500, ppid: 1, comm: 'Terminal' },
  { pid: 1, ppid: 0, comm: 'launchd' },
]

/** The owner's own shell in a tmux pane of a NON-agent session, on the same tmux server as the agent (100). */
const ownerTmuxChain: ProcInfo[] = [
  { pid: 310, ppid: 100, comm: 'zsh' },
  { pid: 100, ppid: 1, comm: 'tmux' },
  { pid: 1, ppid: 0, comm: 'launchd' },
]
const ownerTmuxPanes: PaneInfo[] = [{ pane_pid: 310, session_name: 'owner-probe' }, { pane_pid: 200, session_name: 'agent-a' }]

describe('agentSessionGuard: the environment marker (signal 1)', () => {
  it('refuses when the marker is set, whatever the process table says', () => {
    const r = agentSessionGuard(deps(300, [], [], { [AGENT_SESSION_ENV]: 'agent-a' }))
    expect(r.refuse).toBe(true)
  })

  it('is no marker when it is empty or blank', () => {
    for (const v of ['', '   ']) {
      expect(agentSessionGuard(deps(300, ownerChain, [], { [AGENT_SESSION_ENV]: v })).refuse).toBe(false)
    }
  })
})

describe('agentSessionGuard: the pane process of an agent- session (signal 2)', () => {
  it('refuses a process under the pane process of session agent-a (the measured agent chain)', () => {
    expect(agentSessionGuard(deps(300, agentChain, agentPanes)).refuse).toBe(true)
  })

  it('does not refuse the owner shell in a normal terminal', () => {
    expect(agentSessionGuard(deps(300, ownerChain, agentPanes)).refuse).toBe(false)
  })

  it('a tmux server is no signal: the owner shell in a non-agent pane on the same server is not refused', () => {
    expect(agentSessionGuard(deps(310, ownerTmuxChain, ownerTmuxPanes)).refuse).toBe(false)
  })

  it('a claude process that is no agent pane (a normal terminal) is not refused', () => {
    const chain: ProcInfo[] = [
      { pid: 300, ppid: 250, comm: 'zsh' }, { pid: 250, ppid: 150, comm: 'claude' }, { pid: 150, ppid: 1, comm: 'Terminal' },
      { pid: 1, ppid: 0, comm: 'launchd' },
    ]
    expect(agentSessionGuard(deps(300, chain, agentPanes)).refuse).toBe(false)
  })

  // pid 1000 is the CLI (position 0 of the walk); `depth` parent steps above it is the agent pane process (pid 1000 + depth),
  // then tmux, then launchd
  const chainWithPaneAt = (depth: number): ProcInfo[] => {
    const procs: ProcInfo[] = []
    for (let i = 0; i < depth; i++) procs.push({ pid: 1000 + i, ppid: 1001 + i, comm: 'sh' })
    procs.push({ pid: 1000 + depth, ppid: 1001 + depth, comm: 'claude' })
    procs.push({ pid: 1001 + depth, ppid: 1, comm: 'tmux' })
    procs.push({ pid: 1, ppid: 0, comm: 'launchd' })
    return procs
  }
  const paneAt = (depth: number): PaneInfo[] => [{ pane_pid: 1000 + depth, session_name: 'agent-a' }]

  it('finds the agent pane process inside the bound and not beyond it', () => {
    expect(agentSessionGuard(deps(1000, chainWithPaneAt(MAX_ANCESTOR_DEPTH - 3), paneAt(MAX_ANCESTOR_DEPTH - 3))).refuse).toBe(true)
    expect(agentSessionGuard(deps(1000, chainWithPaneAt(MAX_ANCESTOR_DEPTH + 5), paneAt(MAX_ANCESTOR_DEPTH + 5))).refuse).toBe(false)
  })

  it('the bound is the literal 16 (the walk examines 16 processes, the CLI first)', () => {
    expect(MAX_ANCESTOR_DEPTH).toBe(16)
  })

  it('the pane process at the 16th examined process (15 parent steps) is found; at the 17th (16 steps) it is not', () => {
    // literal positions, not MAX_ANCESTOR_DEPTH arithmetic: a changed constant must move these cells, not follow it
    expect(agentSessionGuard(deps(1000, chainWithPaneAt(15), paneAt(15))).refuse).toBe(true)
    expect(agentSessionGuard(deps(1000, chainWithPaneAt(16), paneAt(16))).refuse).toBe(false)
  })

  it('an unreadable process table is no signal (the owner is not locked out)', () => {
    const r = agentSessionGuard({ env: {}, pid: 300, proc: () => { throw new Error('ps failed') }, panes: () => agentPanes })
    expect(r.refuse).toBe(false)
  })

  it('an unreadable tmux listing is no signal (no tmux, no server)', () => {
    const r = agentSessionGuard({ env: {}, pid: 300, proc: table(agentChain), panes: () => { throw new Error('no server') } })
    expect(r.refuse).toBe(false)
  })

  it('no agent- session on the server is no signal', () => {
    expect(agentSessionGuard(deps(310, ownerTmuxChain, [{ pane_pid: 310, session_name: 'owner-probe' }])).refuse).toBe(false)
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
    const r = cli(['issue-operator'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).toBe(77)
    const refusals = r.stderr.split('\n').filter((l) => l.includes('agent-tokens: refused'))
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toContain('refused (issue-operator)')
    expect(existsSync(join(storeDir, '.operator-token'))).toBe(false)
  })

  it('every mutating verb of the CLI is refused with the marker (the real script, one spawn per verb)', () => {
    const args: Record<string, string[]> = { issue: [], 'issue-operator': [], 'rotate-shared': [], revoke: ['agent-a'] }
    for (const verb of AGENT_TOKENS_MUTATING_VERBS) {
      const r = cli([verb, ...(args[verb] ?? [])], { [AGENT_SESSION_ENV]: 'agent-a' })
      expect(r.status, `${verb}: ${r.stderr}`).toBe(77)
      expect(r.stderr, verb).toContain(`refused (${verb})`)
    }
  }, 300_000)

  it('the refusal writes one audit row with the verb only (config_change_log, actor cli, no value)', () => {
    const r = cli(['issue-operator'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).toBe(77)
    const db = new Database(join(storeDir, 'claudeclaw.db'), { readonly: true })
    try {
      const rows = db.prepare("SELECT key, old_value, new_value, actor FROM config_change_log WHERE key = 'security.cli_refused'").all() as
        Array<{ key: string; old_value: string | null; new_value: string | null; actor: string }>
      expect(rows).toHaveLength(1)
      expect(rows[0]).toEqual({ key: 'security.cli_refused', old_value: null, new_value: 'issue-operator', actor: 'cli' })
    } finally {
      db.close()
    }
  })

  it('a read verb with the marker is never refused', () => {
    const r = cli(['check'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).not.toBe(77)
    expect(r.stderr).not.toContain('agent-tokens: refused')
  })

  it('archive-shared-age is read-only: with the marker it is not refused (its last line is read by verify-restore.sh)', () => {
    const r = cli(['archive-shared-age', join(storeDir, 'no-such-archive.db')], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).not.toBe(77)
    expect(r.stderr).not.toContain('agent-tokens: refused')
  })

  it('a positive signal and a database that cannot be opened: no mutation, no token file', () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env, MARVEEN_STORE_DIR: storeDir, CLAUDECLAW_ENV_DIR: storeDir, DASHBOARD_TOKEN: '',
      [AGENT_SESSION_ENV]: 'agent-a', MARVEEN_PG_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
    }
    const r = spawnSync(join(__dirname, '..', '..', 'node_modules', '.bin', 'tsx'), ['scripts/agent-tokens.ts', 'issue-operator'],
      { cwd: join(__dirname, '..', '..'), encoding: 'utf-8', env, timeout: 120_000 })
    expect(r.status).not.toBe(0)
    expect(existsSync(join(storeDir, '.operator-token'))).toBe(false)
  }, 130_000)
})

describe('dashboard-user CLI: the refusal of the mutating verbs (the real script, a throw-away store)', () => {
  let storeDir: string
  beforeEach(() => { storeDir = mkdtempSync(join(tmpdir(), 'du-guard-')) })
  afterEach(() => { rmSync(storeDir, { recursive: true, force: true }) })

  function cli(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    const env: NodeJS.ProcessEnv = {
      ...process.env, MARVEEN_STORE_DIR: storeDir, CLAUDECLAW_ENV_DIR: storeDir, DASHBOARD_TOKEN: '', ...extraEnv,
    }
    delete env['MARVEEN_PG_URL']
    return spawnSync(join(__dirname, '..', '..', 'node_modules', '.bin', 'tsx'), ['scripts/dashboard-user.ts', ...args],
      { cwd: join(__dirname, '..', '..'), encoding: 'utf-8', env, timeout: 120_000 })
  }

  it('a mutating verb with the agent-session marker exits 77, writes one line, and creates no user', () => {
    const r = cli(['add', 'alice'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).toBe(77)
    const refusals = r.stderr.split('\n').filter((l) => l.includes('dashboard-user: refused'))
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toContain('refused (add)')
    const after = cli(['list'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(after.status, after.stderr).toBe(0)
    expect(after.stdout).not.toContain('alice')
  }, 130_000)

  it('the read verb list with the marker is never refused', () => {
    const r = cli(['list'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).not.toContain('dashboard-user: refused')
  }, 130_000)

  it('the refusal writes one audit row with the verb only, never the username (config_change_log, actor cli)', () => {
    const r = cli(['add', 'alice'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).toBe(77)
    const db = new Database(join(storeDir, 'claudeclaw.db'), { readonly: true })
    try {
      const rows = db.prepare("SELECT key, old_value, new_value, actor FROM config_change_log WHERE key = 'security.cli_refused'").all() as
        Array<{ key: string; old_value: string | null; new_value: string | null; actor: string }>
      expect(rows).toHaveLength(1)
      expect(rows[0]).toEqual({ key: 'security.cli_refused', old_value: null, new_value: 'add', actor: 'cli' })
      expect(JSON.stringify(rows)).not.toContain('alice')
    } finally {
      db.close()
    }
  }, 130_000)

  it('the entry hands the guard to the body, so the refusal is decided before any write (source check)', () => {
    expect(readFileSync(join(__dirname, '..', 'dashboard-user', 'cli.ts'), 'utf-8')).toContain('const refusal = refusalFor(argv[0], guard)')
  })
})

describe('dashboard-user: the refusal decision (injected process facts, the owner path and the signals)', () => {
  it('the verb lists are pinned by name: a removed or renamed verb fails here, not silently', () => {
    expect(DASHBOARD_USER_MUTATING_VERBS).toEqual(['add', 'reset-password', 'remove', 'sessions:clear', 'security:reset'])
    expect(AGENT_TOKENS_MUTATING_VERBS).toEqual(['issue', 'issue-operator', 'rotate-shared', 'revoke'])
  })

  it('each dashboard-user verb, by its literal name, is refused under the marker', () => {
    for (const v of ['add', 'reset-password', 'remove', 'sessions:clear', 'security:reset']) {
      expect(refusalFor(v, deps(300, ownerChain, [], { [AGENT_SESSION_ENV]: 'agent-a' })), v).toBeDefined()
    }
  })

  it('the owner path: every mutating verb with no signal is allowed', () => {
    for (const v of DASHBOARD_USER_MUTATING_VERBS) {
      expect(refusalFor(v, deps(300, ownerChain, []))).toBeUndefined()
    }
  })

  it('every mutating verb with the environment marker is refused, whatever the process table says', () => {
    for (const v of DASHBOARD_USER_MUTATING_VERBS) {
      expect(refusalFor(v, deps(300, ownerChain, [], { [AGENT_SESSION_ENV]: 'agent-a' })), v).toBeDefined()
    }
  })

  it('every mutating verb under an agent pane (signal 2) is refused', () => {
    for (const v of DASHBOARD_USER_MUTATING_VERBS) {
      expect(refusalFor(v, deps(300, agentChain, agentPanes)), v).toBeDefined()
    }
  })

  it('the read verb list is never refused, with either signal', () => {
    expect(refusalFor('list', deps(300, agentChain, agentPanes))).toBeUndefined()
    expect(refusalFor('list', deps(300, ownerChain, [], { [AGENT_SESSION_ENV]: 'agent-a' }))).toBeUndefined()
  })

  it('an unknown verb or no verb is no mutating verb: not refused by this rule', () => {
    expect(refusalFor(undefined, deps(300, agentChain, agentPanes))).toBeUndefined()
    expect(refusalFor('no-such-verb', deps(300, agentChain, agentPanes))).toBeUndefined()
  })

  it('an unreadable process table with no marker is no signal: the owner is not locked out of recovery', () => {
    const guard: GuardDeps = { env: {}, pid: 300, proc: () => { throw new Error('ps failed') }, panes: () => agentPanes }
    expect(refusalFor('remove', guard)).toBeUndefined()
  })
})

describe('launch sites carry the marker (a source check: the launch strings are built inside non-exported functions)', () => {
  const src = (rel: string) => readFileSync(join(__dirname, '..', rel), 'utf-8')
  const root = (rel: string) => readFileSync(join(__dirname, '..', '..', rel), 'utf-8')
  it('the channel session launches (channels.sh, both new-session sites) export MARVEEN_AGENT_SESSION', () => {
    const s = root('scripts/channels.sh')
    expect(s.split('export MARVEEN_AGENT_SESSION=\\"$SESSION\\"').length - 1).toBe(2)
  })
  it('the watchdog respawn (watchdog.sh) and the channel respawn (channel-watchdog.sh) export it', () => {
    expect(root('scripts/watchdog.sh')).toContain('export MARVEEN_AGENT_SESSION=\\"$SESSION_NAME\\"')
    expect(root('scripts/channel-watchdog.sh')).toContain('export MARVEEN_AGENT_SESSION=\\"$SESSION\\"')
  })
  it('the stuck-modal respawn-pane (stuck-modal-guard.sh) exports it: respawn-pane starts a new process', () => {
    expect(root('scripts/stuck-modal-guard.sh')).toContain('export MARVEEN_AGENT_SESSION=\\"$SESSION\\"; export PATH=')
  })
  it('the main channels respawn builder (resume, fresh restart, respawn-fresh) exports it first, for the main channels session', () => {
    const cmd = buildMainSessionRespawnCmd({ claudePath: 'claude', pluginId: 'p', model: '', continueSession: false })
    expect(cmd.startsWith(`export MARVEEN_AGENT_SESSION='${MAIN_CHANNELS_SESSION}' &&`)).toBe(true)
    const resumed = buildMainSessionRespawnCmd({ claudePath: 'claude', pluginId: 'p', model: '', continueSession: true })
    expect(resumed.startsWith(`export MARVEEN_AGENT_SESSION='${MAIN_CHANNELS_SESSION}' &&`)).toBe(true)
  })
  it('the channel-monitor source gives each builder caller the marker, not only the resume path', () => {
    expect(src('web/channel-monitor.ts')).toContain('export MARVEEN_AGENT_SESSION=${shSingleQuote(MAIN_CHANNELS_SESSION)} &&')
  })
  it('the background headless claude -p (background-tasks) exports it', () => {
    expect(src('web/routes/background-tasks.ts')).toContain('export MARVEEN_AGENT_SESSION=')
  })
  it('the agent session command (startAgentProcess) exports MARVEEN_AGENT_SESSION', () => {
    expect(src('web/agent-process-spawn.ts')).toContain('${AGENT_SESSION_ENV}=${shSingleQuote(name)}')
  })
})

describe('agentSessionGuard: the session-name patterns (one list, AGENT_SESSION_NAME_PATTERNS)', () => {
  it('the agent, worker, worker-fast and channel names are agent sessions', () => {
    for (const n of ['agent-a', 'agent-b', 'bob-worker', 'carol-worker', 'bob-worker-fast', 'alpha-channels']) {
      expect(isAgentSessionName(n), n).toBe(true)
    }
  })

  it('a name that starts with the word agent but has no hyphen is no agent session; agent-x is', () => {
    for (const n of ['agentx', 'agents', 'agent']) {
      expect(isAgentSessionName(n), n).toBe(false)
      // as a tmux pane name the process under it is not refused either
      expect(agentSessionGuard(deps(300, agentChain, [{ pane_pid: 200, session_name: n }])).refuse, n).toBe(false)
    }
    expect(isAgentSessionName('agent-x')).toBe(true)
  })

  it('a name with agent, worker or channels in the middle, not at the anchor, is no agent session', () => {
    // the anchors: ^agent- (start) and -worker$, -worker-fast$, -channels$ (end). Without an anchor these names would match.
    for (const n of ['my-agent-a', 'xagent-a', 'bob-workers', 'bob-worker-x', 'bob-worker-fast-x', 'my-channels-x']) {
      expect(isAgentSessionName(n), n).toBe(false)
      expect(agentSessionGuard(deps(300, agentChain, [{ pane_pid: 200, session_name: n }])).refuse, n).toBe(false)
    }
  })

  it('the owner probe name and a bare worker word are no agent session', () => {
    for (const n of ['owner-probe-x2b', 'owner-probe', 'worker', 'channels', 'delta']) {
      expect(isAgentSessionName(n), n).toBe(false)
    }
  })

  it('a process under the pane of each agent-named session is refused; under owner-probe-x2b it is not', () => {
    for (const name of ['bob-worker', 'bob-worker-fast', 'alpha-channels', 'agent-a']) {
      const panes: PaneInfo[] = [{ pane_pid: 200, session_name: name }]
      expect(agentSessionGuard(deps(300, agentChain, panes)).refuse, name).toBe(true)
    }
    expect(agentSessionGuard(deps(300, agentChain, [{ pane_pid: 200, session_name: 'owner-probe-x2b' }])).refuse).toBe(false)
  })
})

describe('agentSessionGuard: the owner shells and the pane shells (no signal)', () => {
  it('a shell in a tmux pane of a NON-agent session, no claude in the chain: no signal', () => {
    expect(agentSessionGuard(deps(310, ownerTmuxChain, ownerTmuxPanes)).refuse).toBe(false)
  })

  it('claude started from a shell in a NON-agent pane (the owner runs Claude Code in tmux): no signal', () => {
    const chain: ProcInfo[] = [
      { pid: 320, ppid: 330, comm: 'claude' },   // claude
      { pid: 330, ppid: 100, comm: 'zsh' },      // the owner's pane shell, pane_pid of session owner-probe
      { pid: 100, ppid: 1, comm: 'tmux' },
      { pid: 1, ppid: 0, comm: 'launchd' },
    ]
    const panes: PaneInfo[] = [{ pane_pid: 330, session_name: 'owner-probe' }, { pane_pid: 200, session_name: 'agent-a' }]
    expect(agentSessionGuard(deps(320, chain, panes)).refuse).toBe(false)
  })
})
