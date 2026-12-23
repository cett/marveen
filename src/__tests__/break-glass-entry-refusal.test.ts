// The entry refusal of scripts/dashboard-url.ts and scripts/remote-access-enroll.ts (src/break-glass-entry-refusal.ts): inside an agent
// session the script exits 77 at its entry, with ONE stderr line and ONE audit row that names the script, before its body is imported;
// an owner terminal is unchanged. The decision is pure (fake process table), the script cells run the real file in a child process
// with a throw-away store and a throw-away ssh dir (neutral fixture names only).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { AGENT_SESSION_ENV, type GuardDeps, type PaneInfo, type ProcInfo } from '../agent-session-guard.js'
import { entryRefusalFor, refuseScriptInAgentSession, type EntryRefusalIo } from '../break-glass-entry-refusal.js'
import { skipOwnerOnlyCell } from './helpers/inside-agent-session.js'

function deps(env: Record<string, string | undefined>, procs: ProcInfo[] = [], panes: PaneInfo[] = [], pid = 300): GuardDeps {
  const byPid = new Map(procs.map((p) => [p.pid, p]))
  return { env, pid, proc: (n) => byPid.get(n), panes: () => panes }
}
const agentChain: ProcInfo[] = [
  { pid: 300, ppid: 200, comm: 'zsh' }, { pid: 200, ppid: 100, comm: 'claude' }, { pid: 100, ppid: 1, comm: 'tmux' }, { pid: 1, ppid: 0, comm: 'launchd' },
]
const agentPanes: PaneInfo[] = [{ pane_pid: 200, session_name: 'agent-a' }]
const SCRIPTS = ['dashboard-url', 'remote-access-enroll'] as const

describe('entryRefusalFor: the decision (injected process facts)', () => {
  it('refuses with the environment marker, whatever the process table says', () => {
    expect(entryRefusalFor(deps({ [AGENT_SESSION_ENV]: 'agent-a' }))).toContain('marker')
  })
  it('refuses a process under the pane process of an agent session', () => {
    expect(entryRefusalFor(deps({}, agentChain, agentPanes))).toContain('agent session')
  })
  it('does not refuse the owner: no marker, no agent pane, an empty or blank marker', () => {
    expect(entryRefusalFor(deps({}))).toBeUndefined()
    expect(entryRefusalFor(deps({ [AGENT_SESSION_ENV]: '  ' }))).toBeUndefined()
    expect(entryRefusalFor(deps({}, agentChain, []))).toBeUndefined()
  })
  it('an unreadable process table is no signal (the owner is not locked out)', () => {
    const broken: GuardDeps = { env: {}, pid: 300, proc: () => { throw new Error('ps failed') }, panes: () => agentPanes }
    expect(entryRefusalFor(broken)).toBeUndefined()
  })
})

describe('refuseScriptInAgentSession: the line, the audit row, the exit code', () => {
  function recorder(auditFails = false): { io: EntryRefusalIo; lines: string[]; audited: string[] } {
    const lines: string[] = []
    const audited: string[] = []
    return {
      lines, audited,
      io: {
        stderr: (t) => { lines.push(t) },
        // not `async`: a rejected / resolved promise returned by hand, so the interface contract (Promise<void>) holds with no await
        audit: (s) => {
          if (auditFails) return Promise.reject(new Error('db down'))
          audited.push(s)
          return Promise.resolve()
        },
      },
    }
  }

  it.each(SCRIPTS)('%s: refused is 77, one line that names the script, one audit row that names only the script', async (script) => {
    const r = recorder()
    expect(await refuseScriptInAgentSession(script, deps({ [AGENT_SESSION_ENV]: 'agent-a' }), r.io)).toBe(77)
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0]).toMatch(new RegExp(`^${script}: refused: .*\\. Run it from a normal terminal\\.\\n$`))
    expect(r.audited).toEqual([script])
  })

  it('the owner path: undefined, no line, no audit row', async () => {
    const r = recorder()
    expect(await refuseScriptInAgentSession('dashboard-url', deps({}), r.io)).toBeUndefined()
    expect(r.lines).toEqual([])
    expect(r.audited).toEqual([])
  })

  it('an audit row that cannot be written does not turn the refusal into a run (the line is out first)', async () => {
    const r = recorder(true)
    expect(await refuseScriptInAgentSession('remote-access-enroll', deps({ [AGENT_SESSION_ENV]: 'agent-a' }), r.io)).toBe(77)
    expect(r.lines).toHaveLength(1)
  })
})

describe('the real scripts: exit 77 at the entry, a throw-away store and ssh dir', () => {
  let storeDir: string
  let sshDir: string
  beforeEach(() => {
    storeDir = mkdtempSync(join(tmpdir(), 'bg-entry-store-'))
    sshDir = mkdtempSync(join(tmpdir(), 'bg-entry-ssh-'))
  })
  afterEach(() => {
    rmSync(storeDir, { recursive: true, force: true })
    rmSync(sshDir, { recursive: true, force: true })
  })

  function run(script: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    const env: NodeJS.ProcessEnv = {
      ...process.env, MARVEEN_STORE_DIR: storeDir, CLAUDECLAW_ENV_DIR: storeDir, MARVEEN_SSH_DIR: sshDir, DASHBOARD_TOKEN: '', WEB_PORT: '1', ...extraEnv,
    }
    delete env['MARVEEN_PG_URL']
    // the client reads these two BEFORE WEB_PORT: inherited from the shell, they would point the owner-path run at a live dashboard
    delete env['DASHBOARD_BASE_URL']
    delete env['MARVEEN_WEB_PORT']
    delete env[AGENT_SESSION_ENV]
    Object.assign(env, extraEnv)
    return spawnSync(join(__dirname, '..', '..', 'node_modules', '.bin', 'tsx'), [`scripts/${script}.ts`, ...args],
      { cwd: join(__dirname, '..', '..'), encoding: 'utf-8', env, timeout: 120_000 })
  }

  it.each(SCRIPTS)('%s with the marker: exit 77, one refused line, nothing printed on stdout', (script) => {
    const r = run(script, [], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status, r.stderr).toBe(77)
    expect(r.stdout).toBe('')
    expect(r.stderr.split('\n').filter((l) => l.includes(`${script}: refused`))).toHaveLength(1)
  }, 130_000)

  it.each(SCRIPTS)('%s with the marker: one audit row that names the script only (config_change_log, actor cli)', (script) => {
    const r = run(script, ['--name', 'device-x', 'ssh-ed25519 AAAAexample marveen-remote:fixture'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status, r.stderr).toBe(77)
    const db = new Database(join(storeDir, 'claudeclaw.db'), { readonly: true })
    try {
      const rows = db.prepare("SELECT key, old_value, new_value, actor FROM config_change_log WHERE key = 'security.cli_refused'").all()
      expect(rows).toEqual([{ key: 'security.cli_refused', old_value: null, new_value: script, actor: 'cli' }])
      expect(JSON.stringify(rows)).not.toContain('device-x')
      expect(JSON.stringify(rows)).not.toContain('AAAAexample')
    } finally {
      db.close()
    }
  }, 130_000)

  it('remote-access-enroll with the marker writes no authorized_keys and creates nothing in the ssh dir', () => {
    const r = run('remote-access-enroll', ['ssh-ed25519 AAAAexample marveen-remote:fixture'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status, r.stderr).toBe(77)
    expect(existsSync(join(sshDir, 'authorized_keys'))).toBe(false)
    expect(readdirSync(sshDir)).toEqual([])
    expect(r.stderr).not.toContain('AAAAexample')
  }, 130_000)

  // an owner-only cell: inside an agent session the real script refuses by design, so it is skipped there by name (and an error in CI)
  it.skipIf(skipOwnerOnlyCell('break-glass entry refusal, owner path of the real scripts'))('the owner path is unchanged: no marker, no refusal line, not exit 77', () => {
    for (const script of SCRIPTS) {
      const r = run(script, [])
      expect(r.status, `${script}: ${r.stderr}`).not.toBe(77)
      expect(r.stderr).not.toContain(': refused')
    }
  }, 130_000)

  it('the decision comes BEFORE the body is imported (source check: no static import of config, the client or the enrollment modules)', () => {
    for (const script of SCRIPTS) {
      const src = readFileSync(join(__dirname, '..', '..', 'scripts', `${script}.ts`), 'utf-8')
      const guardAt = src.indexOf('refuseScriptInAgentSession(')
      expect(guardAt, script).toBeGreaterThan(0)
      // every value import of the body is a dynamic import that comes after the guard call
      const staticValueImports = src.split('\n').filter((l) => /^import (?!type)/.test(l) && !l.includes('break-glass-entry-refusal'))
      expect(staticValueImports.filter((l) => /src\/|\.mjs/.test(l)), script).toEqual([])
      for (const body of ['../src/config.js', 'agent-api.mjs']) {
        const at = src.indexOf(`await import('${body.startsWith('..') ? body : './lib/' + body}')`)
        if (at >= 0) expect(at, `${script} ${body}`).toBeGreaterThan(guardAt)
      }
      expect(src).toContain('if (refused !== undefined) process.exit(refused)')
    }
  })
})
