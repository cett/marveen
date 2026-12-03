// worker-hooks.ts: the PreToolUse gate entries of the background worker sessions (pure part).
//
// Rows: the entry set (one per gate script, onFailure block, no file-test wrapper), the fail direction, the temporary-root
// refusal, idempotence, a stale / unsafe / duplicate entry replaced, every non-gate hook kept, and the two parities that
// keep the table of worker-hooks.ts equal to its sources (the injectors of agent-scaffold-hooks.ts, the tracked project
// settings). Fixture names are neutral.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const warn = vi.fn()
vi.mock('../logger.js', () => ({ logger: { warn: (...a: unknown[]) => warn(...a), debug: vi.fn(), info: vi.fn(), error: vi.fn() } }))

import { SCRIPTS_DIR } from '../config.js'
import {
  GATE_HOOK_SCRIPTS,
  GATE_ON_FAILURE,
  injectAuthAdminGate,
  injectBashEgressParser,
  injectDestructiveGate,
  injectEgressGate,
  injectEmailSendGate,
  injectSelfPaceGate,
  injectShellRescanGuard,
  injectTenantHooks,
  isGateHookCommand,
} from '../web/agent-scaffold-hooks.js'
import {
  HOOK_DISABLING_SETTINGS_KEYS,
  IN_PROCESS_GATE_SCRIPTS,
  WORKER_GATE_ENTRY_SCRIPTS,
  applyWorkerGateHooks,
  perlGuardedGateCommand,
  workerGateEntries,
} from '../web/worker-hooks.js'

type Group = { matcher?: string; hooks: { type: string; command: string; timeout?: number; onFailure?: string }[] }
const REAL = { register: true } as const
const ptuOf = (s: Record<string, unknown>): Group[] => ((s.hooks as Record<string, unknown>).PreToolUse as Group[])
const gateGroups = (s: Record<string, unknown>) => ptuOf(s).filter((g) => g.hooks.some((h) => isGateHookCommand(h.command)))
const scriptOf = (g: Group) => WORKER_GATE_ENTRY_SCRIPTS.find((n) => g.hooks[0].command.includes(`/${n}`))

// the Artifact store sync entry of a worker and a foreign PreToolUse hook, as ensureWorkerCwd finds them
const ARTIFACT_POST = { matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'python3 /opt/example/artifact-store-sync.py' }] }
const FOREIGN_PRE = { matcher: 'Read', hooks: [{ type: 'command', command: 'bash /opt/example/foreign-read-hook.sh', timeout: 15 }] }

beforeEach(() => warn.mockClear())

describe('the gate set', () => {
  it('every GATE_HOOK_SCRIPTS script has one entry, except the in-process one', () => {
    expect(IN_PROCESS_GATE_SCRIPTS).toEqual(['outgoing-copy-gate.py'])
    expect([...WORKER_GATE_ENTRY_SCRIPTS, ...IN_PROCESS_GATE_SCRIPTS].sort()).toEqual([...GATE_HOOK_SCRIPTS].sort())
    const s: Record<string, unknown> = {}
    expect(applyWorkerGateHooks(s, { decision: REAL }).registered).toBe(true)
    const groups = gateGroups(s)
    expect(groups.map(scriptOf)).toEqual([...WORKER_GATE_ENTRY_SCRIPTS])
    expect(groups).toHaveLength(WORKER_GATE_ENTRY_SCRIPTS.length)
  })

  it('every entry is a command hook with onFailure block and the 10 s timeout', () => {
    for (const g of workerGateEntries()) {
      expect(g.hooks).toHaveLength(1)
      expect(g.hooks![0]).toMatchObject({ type: 'command', timeout: 10, onFailure: GATE_ON_FAILURE })
      expect(GATE_ON_FAILURE).toBe('block')
    }
  })

  it('fails closed: no entry wraps its script in a file test, a missing script is a block', () => {
    for (const g of workerGateEntries()) {
      const c = g.hooks![0].command as string
      // "[ -f x ] && ..." and "test -f x || ..." would skip a missing script (fail open); "test -x <interpreter> || exit 2" is the opposite
      expect(c).not.toMatch(/\[ -[a-zA-Z] /)
      expect(c).not.toMatch(/\btest -[a-wyzA-Z] /)
    }
    // the entry is written whether the script exists or not: a path that does not exist still yields the entry
    const missing = workerGateEntries('/nonexistent-root')
    expect(missing).toHaveLength(WORKER_GATE_ENTRY_SCRIPTS.length)
    for (const g of missing) expect(g.hooks![0].command).toContain('/nonexistent-root/scripts/')
  })

  it('the commands carry no unquoted path and every one names its script under the scripts directory', () => {
    for (const g of workerGateEntries()) {
      const c = g.hooks![0].command as string
      const name = WORKER_GATE_ENTRY_SCRIPTS.find((n) => c.includes(`/${n}`))
      expect(name, c).toBeTruthy()
      expect(c).toContain(`"${join(SCRIPTS_DIR, 'scripts')}`)
    }
  })
})

describe('the temporary root', () => {
  it('writes no entry, leaves hooks as they are and logs one warning line', () => {
    const s: Record<string, unknown> = { hooks: { PostToolUse: [ARTIFACT_POST] }, other: 1 }
    const before = JSON.stringify(s)
    const r = applyWorkerGateHooks(s, { decision: { register: false, reason: 'project root is under a temp dir (transient second instance)' }, label: 'worker-a' })
    expect(r.registered).toBe(false)
    expect(r.reason).toContain('temp dir')
    expect(JSON.stringify(s)).toBe(before)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('decides from the scripts directory by default: a temp or worktree scripts directory registers nothing', () => {
    for (const dir of ['/tmp/some-instance', '/private/tmp/x', '/var/folders/ab/cd', '/home/example/repo/.claude/worktrees/agent-1']) {
      const s: Record<string, unknown> = {}
      expect(applyWorkerGateHooks(s, { scriptsDir: dir }).registered, dir).toBe(false)
      expect(s.hooks).toBeUndefined()
    }
    expect(warn).toHaveBeenCalledTimes(4)
  })
})

describe('idempotence and replacement', () => {
  it('a second call on its own output changes nothing, byte for byte', () => {
    const s: Record<string, unknown> = { hooks: { PostToolUse: [ARTIFACT_POST], PreToolUse: [FOREIGN_PRE] } }
    applyWorkerGateHooks(s, { decision: REAL })
    const once = JSON.stringify(s)
    applyWorkerGateHooks(s, { decision: REAL })
    expect(JSON.stringify(s)).toBe(once)
  })

  it('a stale gate entry (old form, no onFailure, another path) is replaced, never duplicated', () => {
    const s: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 /old/install/scripts/hooks/destructive-gate.py' }] },
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 /old/install/scripts/hooks/destructive-gate.py', onFailure: 'continue' }] },
        ],
      },
    }
    applyWorkerGateHooks(s, { decision: REAL })
    const destructive = ptuOf(s).filter((g) => g.hooks[0].command.includes('/destructive-gate.py'))
    expect(destructive).toHaveLength(1)
    expect(destructive[0].hooks[0].command).not.toContain('/old/install')
    expect(destructive[0].hooks[0].onFailure).toBe('block')
    expect(JSON.stringify(s)).not.toContain('/old/install')
  })

  it('an unsafe gate command (a temp path) is removed and the current entry takes its place', () => {
    const s: Record<string, unknown> = {
      hooks: { PreToolUse: [{ matcher: 'WebFetch', hooks: [{ type: 'command', command: 'node "/tmp/gone-checkout/scripts/hooks/egress-gate.mjs"', onFailure: 'block' }] }] },
    }
    applyWorkerGateHooks(s, { decision: REAL })
    expect(JSON.stringify(s)).not.toContain('/tmp/gone-checkout')
    expect(gateGroups(s).filter((g) => g.hooks[0].command.includes('/egress-gate.mjs'))).toHaveLength(1)
  })

  it('a group that mixes a gate command with another hook is replaced as a whole (the gate must not survive stale)', () => {
    const s: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: 'python3 /old/destructive-gate.py' },
              { type: 'command', command: 'python3 /old/other.py' },
            ],
          },
        ],
      },
    }
    applyWorkerGateHooks(s, { decision: REAL })
    expect(JSON.stringify(s)).not.toContain('/old/')
  })
})

describe('what is kept', () => {
  it('keeps the Artifact PostToolUse entry, a foreign PreToolUse entry (in front, in order) and every unknown key', () => {
    const s: Record<string, unknown> = {
      enabledPlugins: { 'plugin-a': false },
      skipDangerousModePermissionPrompt: true,
      custom: { nested: [1, 2] },
      hooks: { PostToolUse: [ARTIFACT_POST], Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }], PreToolUse: [FOREIGN_PRE] },
    }
    applyWorkerGateHooks(s, { decision: REAL })
    expect(s.enabledPlugins).toEqual({ 'plugin-a': false })
    expect(s.skipDangerousModePermissionPrompt).toBe(true)
    expect(s.custom).toEqual({ nested: [1, 2] })
    const hooks = s.hooks as Record<string, unknown>
    expect(hooks.PostToolUse).toEqual([ARTIFACT_POST])
    expect(hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'echo stop' }] }])
    expect(ptuOf(s)[0]).toEqual(FOREIGN_PRE)
    expect(ptuOf(s)).toHaveLength(1 + WORKER_GATE_ENTRY_SCRIPTS.length)
  })

  it('a settings object with a malformed hooks value (array, string) is rebuilt around the gate entries', () => {
    for (const bad of [[], 'x', 5, null]) {
      const s: Record<string, unknown> = { hooks: bad, keep: true }
      expect(applyWorkerGateHooks(s, { decision: REAL }).registered).toBe(true)
      expect(gateGroups(s)).toHaveLength(WORKER_GATE_ENTRY_SCRIPTS.length)
      expect(s.keep).toBe(true)
    }
  })

  it('a malformed PreToolUse value (not an array) is replaced by the gate entries, junk entries inside an array are kept', () => {
    const s1: Record<string, unknown> = { hooks: { PreToolUse: 'x' } }
    applyWorkerGateHooks(s1, { decision: REAL })
    expect(ptuOf(s1)).toHaveLength(WORKER_GATE_ENTRY_SCRIPTS.length)
    const s2: Record<string, unknown> = { hooks: { PreToolUse: [null, 7, { matcher: 'Read' }] } }
    applyWorkerGateHooks(s2, { decision: REAL })
    expect(ptuOf(s2).slice(0, 3)).toEqual([null, 7, { matcher: 'Read' }])
    expect(ptuOf(s2)).toHaveLength(3 + WORKER_GATE_ENTRY_SCRIPTS.length)
  })
})

describe('parity with the sources of the entries', () => {
  const entryFor = (script: string): Group => workerGateEntries().find((g) => g.hooks![0].command!.includes(`/${script}`)) as Group

  it('each injector of agent-scaffold-hooks.ts produces the same entry as the worker table', () => {
    const injectors: [string, (s: Record<string, unknown>) => void][] = [
      ['email-send-gate.mjs', injectEmailSendGate],
      ['self-pace-gate.mjs', injectSelfPaceGate],
      ['egress-gate.mjs', injectEgressGate],
      ['bash-egress-parser.mjs', injectBashEgressParser],
      ['destructive-gate.py', injectDestructiveGate],
      ['auth-admin-gate.py', injectAuthAdminGate],
      ['shell-rescan-guard.py', injectShellRescanGuard],
      ['tenant-skill-gate.py', injectTenantHooks],
    ]
    for (const [script, inject] of injectors) {
      const s: Record<string, unknown> = {}
      inject(s)
      const produced = ptuOf(s).find((g) => g.hooks[0].command.includes(`/${script}`))
      expect(produced, script).toBeTruthy()
      expect(entryFor(script), script).toEqual(produced)
    }
  })

  it('secret-read and email-approval: the tracked project settings entry, with the portable dir variable resolved', () => {
    const tracked = JSON.parse(readFileSync(join(SCRIPTS_DIR, '.claude', 'settings.json'), 'utf-8')) as { hooks: { PreToolUse: Group[] } }
    for (const script of ['secret-read-gate.py', 'email-approval-gate.py']) {
      const t = tracked.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command.includes(`/${script}`)))!
      expect(t, script).toBeTruthy()
      const resolved = t.hooks[0].command.replaceAll('$CLAUDE_PROJECT_DIR', SCRIPTS_DIR)
      expect(entryFor(script).matcher).toBe(t.matcher)
      expect(entryFor(script).hooks[0].command).toBe(resolved)
      expect(entryFor(script).hooks[0].onFailure).toBe(t.hooks[0].onFailure)
      expect(entryFor(script).hooks[0].timeout).toBe(t.hooks[0].timeout)
    }
  })

  it('perlGuardedGateCommand names its own script in both deny messages', () => {
    const c = perlGuardedGateCommand('/x/scripts/hooks/some-gate.py')
    expect(c).toContain("some-gate: python3 not found -- DENY")
    expect(c).toContain("some-gate: perl not found -- DENY")
    expect(c).toContain('some-gate: hiba rc=$rc -- DENY')
    expect(c).toContain('python3 "/x/scripts/hooks/some-gate.py"')
  })
})

describe('the default registration decision (the production path)', () => {
  // Every other cell injects the decision or runs under a temp root, so a change of the default itself (for example the
  // WEB_ONLY flag passed as true: the whole PR silently off on every real install) would leave the suite green. This cell
  // runs with NO injected decision on a normal install root.
  it('a normal install root registers the full entry set, pointing into that root, with no decision injected', () => {
    const s: Record<string, unknown> = { other: 1 }
    const r = applyWorkerGateHooks(s, { scriptsDir: '/opt/example-install/scripts' })
    expect(r.registered).toBe(true)
    expect(r.reason).toBeUndefined()
    expect(gateGroups(s)).toHaveLength(WORKER_GATE_ENTRY_SCRIPTS.length)
    for (const g of gateGroups(s)) {
      expect(g.hooks[0].command).toContain('/opt/example-install/scripts/')
      expect(g.hooks[0].onFailure).toBe(GATE_ON_FAILURE)
    }
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('the settings keys that switch hooks off', () => {
  const KEYS = ['disableAllHooks', 'allowManagedHooksOnly']

  it('the list is exactly the two measured keys, and the check script keeps the same list', () => {
    expect([...HOOK_DISABLING_SETTINGS_KEYS]).toEqual(KEYS)
    // the script of THIS checkout (next to this test), not the one under SCRIPTS_DIR (which may be another install)
    const py = readFileSync(fileURLToPath(new URL('../../scripts/gate-onfailure-check.py', import.meta.url)), 'utf-8')
    const block = /^HOOK_DISABLING_SETTINGS_KEYS = \((.*?)\)$/m.exec(py)![1]
    expect([...block.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(KEYS)
  })

  for (const key of KEYS) {
    for (const value of [true, false, 'yes', 0, null]) {
      it(`${key}: ${JSON.stringify(value)} is deleted whatever its value, the entries are written and the other keys stay`, () => {
        const s: Record<string, unknown> = { [key]: value, enabledPlugins: { 'p@example': false }, skipDangerousModePermissionPrompt: true, foreign: { a: 1 } }
        const r = applyWorkerGateHooks(s, { decision: REAL, label: 'worker-a' })
        expect(r).toEqual({ registered: true, removedKeys: [key] })
        expect(s).not.toHaveProperty(key)
        expect(s.enabledPlugins).toEqual({ 'p@example': false })
        expect(s.skipDangerousModePermissionPrompt).toBe(true)
        expect(s.foreign).toEqual({ a: 1 })
        expect(gateGroups(s)).toHaveLength(WORKER_GATE_ENTRY_SCRIPTS.length)
        expect(warn).toHaveBeenCalledTimes(1)
      })
    }
  }

  it('both keys together are deleted and both are reported', () => {
    const s: Record<string, unknown> = { disableAllHooks: true, allowManagedHooksOnly: true }
    expect(applyWorkerGateHooks(s, { decision: REAL }).removedKeys).toEqual(KEYS)
    expect(Object.keys(s)).toEqual(['hooks'])
  })

  it('a temporary or worktree root deletes them too, writes no entry and logs the removal and the temporary-root line', () => {
    const s: Record<string, unknown> = { disableAllHooks: true, foreign: 1 }
    const r = applyWorkerGateHooks(s, { decision: { register: false, reason: 'temp dir' } })
    expect(r).toEqual({ registered: false, reason: 'temp dir', removedKeys: ['disableAllHooks'] })
    expect(s).toEqual({ foreign: 1 })
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('only a top-level key counts: the same name nested in another object is left alone', () => {
    const s: Record<string, unknown> = { foreign: { disableAllHooks: true }, hooks: { disableAllHooks: true } }
    const r = applyWorkerGateHooks(s, { decision: REAL })
    expect(r.removedKeys).toEqual([])
    expect((s.foreign as Record<string, unknown>).disableAllHooks).toBe(true)
    expect((s.hooks as Record<string, unknown>).disableAllHooks).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it('a second call finds nothing to delete and logs nothing; a settings object without them is not touched', () => {
    const s: Record<string, unknown> = { disableAllHooks: true }
    applyWorkerGateHooks(s, { decision: REAL })
    warn.mockClear()
    const bytes = JSON.stringify(s)
    expect(applyWorkerGateHooks(s, { decision: REAL }).removedKeys).toEqual([])
    expect(JSON.stringify(s)).toBe(bytes)
    expect(warn).not.toHaveBeenCalled()
  })
})
