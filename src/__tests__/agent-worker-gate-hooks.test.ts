// ensureWorkerCwd (agent-worker.ts) writes the PreToolUse gate entries of worker-hooks.ts into the worker's settings file.
//
// Same isolation as agent-worker-cwd-io.test.ts: homedir() is a temp dir, the tmux and keychain calls are stubbed, so the
// test never reads or writes this host's real Claude Code config. The registration decision is injected through the guard
// module: this test runs from a git worktree, which the real guard would (correctly) refuse.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerCtx } from '../web/agent-worker.js'

const warn = vi.fn()
vi.mock('../logger.js', () => ({ logger: { warn: (...a: unknown[]) => warn(...a), debug: vi.fn(), info: vi.fn(), error: vi.fn() } }))
vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(() => { throw new Error('no such keychain entry') }),
}))

let fakeHomeDir: string
let ctxHome: string
let register: boolean
let mod: typeof import('../web/agent-worker.js')
let hooksMod: typeof import('../web/worker-hooks.js')
let scaffold: typeof import('../web/agent-scaffold-hooks.js')

beforeEach(async () => {
  fakeHomeDir = mkdtempSync(join(tmpdir(), 'worker-gate-realhome-'))
  ctxHome = mkdtempSync(join(tmpdir(), 'worker-gate-ctxhome-'))
  register = true
  warn.mockClear()
  vi.resetModules()
  vi.doMock('node:os', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:os')>()
    return { ...actual, homedir: () => fakeHomeDir }
  })
  vi.doMock('../web/claude-credentials.js', () => ({ readClaudeCodeOauthJson: () => null }))
  vi.doMock('../web/agent-process.js', () => ({
    capturePane: vi.fn(() => ''),
    isSessionReadyForPrompt: vi.fn(() => false),
    sendPromptToSession: vi.fn(() => Promise.resolve(undefined)),
    sessionExistsOnHost: vi.fn(() => false),
    hasFleetOauthToken: () => false,
    FLEET_OAUTH_TOKEN_PATH: join(fakeHomeDir, 'fleet-token'),
  }))
  vi.doMock('../web/hook-registration-guard.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../web/hook-registration-guard.js')>()
    return { ...actual, shouldRegisterHooks: () => (register ? { register: true } : { register: false, reason: 'temporary root' }) }
  })
  mod = await import('../web/agent-worker.js')
  hooksMod = await import('../web/worker-hooks.js')
  scaffold = await import('../web/agent-scaffold-hooks.js')
})

afterEach(() => {
  vi.doUnmock('node:os')
  vi.doUnmock('../web/claude-credentials.js')
  vi.doUnmock('../web/agent-process.js')
  vi.doUnmock('../web/hook-registration-guard.js')
  rmSync(fakeHomeDir, { recursive: true, force: true })
  rmSync(ctxHome, { recursive: true, force: true })
})

const ctxOf = (session: string, home = ctxHome): WorkerCtx => mod.makeWorkerCtx(session, home)
const read = (ctx: WorkerCtx) => readFileSync(join(ctx.configDir, 'settings.json'), 'utf-8')
type Group = { matcher?: string; hooks: { command: string; onFailure?: string }[] }
const ptu = (ctx: WorkerCtx): Group[] => JSON.parse(read(ctx)).hooks.PreToolUse
const ARTIFACT_POST = { matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'python3 /opt/example/artifact-store-sync.py' }] }

describe('ensureWorkerCwd: the gate entries', () => {
  it('a fresh worker file has every gate entry with onFailure block, the plugin switch-off and the skip flag', () => {
    const ctx = ctxOf('example-worker')
    mod.ensureWorkerCwd(ctx)
    const s = JSON.parse(read(ctx))
    expect(s.skipDangerousModePermissionPrompt).toBe(true)
    expect(s.enabledPlugins).toBeTypeOf('object')
    const groups = ptu(ctx)
    expect(groups).toHaveLength(hooksMod.WORKER_GATE_ENTRY_SCRIPTS.length)
    for (const script of hooksMod.WORKER_GATE_ENTRY_SCRIPTS) {
      const g = groups.find((x) => x.hooks[0].command.includes(`/${script}`))
      expect(g, script).toBeTruthy()
      expect(g!.hooks[0].onFailure).toBe(scaffold.GATE_ON_FAILURE)
    }
  })

  it('every worker the context factory builds gets the same entries (slow, fast and a QA-style name)', () => {
    const sets: string[] = []
    for (const name of ['example-worker', 'example-worker-fast', 'qa-example-worker']) {
      const home = mkdtempSync(join(tmpdir(), 'worker-gate-home-'))
      try {
        const ctx = ctxOf(name, home)
        mod.ensureWorkerCwd(ctx)
        sets.push(JSON.stringify(ptu(ctx)))
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    }
    expect(new Set(sets).size).toBe(1)
    expect(JSON.parse(sets[0])).toHaveLength(hooksMod.WORKER_GATE_ENTRY_SCRIPTS.length)
  })

  it('is idempotent: the file has the same bytes after a second and a third call', () => {
    const ctx = ctxOf('example-worker')
    mod.ensureWorkerCwd(ctx)
    const first = read(ctx)
    mod.ensureWorkerCwd(ctx)
    mod.ensureWorkerCwd(ctx)
    expect(read(ctx)).toBe(first)
  })

  it('a restart re-writes the entries: a file that lost its hooks gets them back on the next call', () => {
    const ctx = ctxOf('example-worker')
    mod.ensureWorkerCwd(ctx)
    const s = JSON.parse(read(ctx))
    delete s.hooks
    writeFileSync(join(ctx.configDir, 'settings.json'), JSON.stringify(s))
    expect(JSON.parse(read(ctx)).hooks).toBeUndefined()
    mod.ensureWorkerCwd(ctx)
    expect(ptu(ctx)).toHaveLength(hooksMod.WORKER_GATE_ENTRY_SCRIPTS.length)
  })

  it('replaces a stale gate entry on the next call and keeps the Artifact PostToolUse entry and the other keys', () => {
    const ctx = ctxOf('example-worker')
    mkdirSync(ctx.configDir, { recursive: true })
    writeFileSync(
      join(ctx.configDir, 'settings.json'),
      JSON.stringify({
        keepMe: 'yes',
        enabledPlugins: { other: true },
        hooks: {
          PostToolUse: [ARTIFACT_POST],
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 /old/install/destructive-gate.py' }] }],
        },
      }),
    )
    mod.ensureWorkerCwd(ctx)
    const s = JSON.parse(read(ctx))
    expect(s.keepMe).toBe('yes')
    expect(s.enabledPlugins.other).toBe(true)
    expect(s.hooks.PostToolUse).toEqual([ARTIFACT_POST])
    expect(read(ctx)).not.toContain('/old/install')
    expect(s.hooks.PreToolUse).toHaveLength(hooksMod.WORKER_GATE_ENTRY_SCRIPTS.length)
  })

  it('a symlinked settings file is replaced by a regular file that carries the entries', () => {
    const ctx = ctxOf('example-worker')
    const realClaude = join(fakeHomeDir, '.claude')
    mkdirSync(realClaude, { recursive: true })
    writeFileSync(join(realClaude, 'settings.json'), '{"hooks":{"PreToolUse":[]}}')
    mkdirSync(ctx.configDir, { recursive: true })
    symlinkSync(join(realClaude, 'settings.json'), join(ctx.configDir, 'settings.json'))
    mod.ensureWorkerCwd(ctx)
    expect(lstatSync(join(ctx.configDir, 'settings.json')).isSymbolicLink()).toBe(false)
    expect(ptu(ctx)).toHaveLength(hooksMod.WORKER_GATE_ENTRY_SCRIPTS.length)
    // the shared file the link pointed to is untouched
    expect(readFileSync(join(realClaude, 'settings.json'), 'utf-8')).toBe('{"hooks":{"PreToolUse":[]}}')
  })

  it('malformed JSON on disk is rewritten with the entries, not thrown', () => {
    const ctx = ctxOf('example-worker')
    mkdirSync(ctx.configDir, { recursive: true })
    writeFileSync(join(ctx.configDir, 'settings.json'), '{not valid json')
    mod.ensureWorkerCwd(ctx)
    expect(ptu(ctx)).toHaveLength(hooksMod.WORKER_GATE_ENTRY_SCRIPTS.length)
  })

  it('a temporary or worktree root writes NO gate entry and logs one warning line; the rest of the file is as before', () => {
    register = false
    const ctx = ctxOf('example-worker')
    mod.ensureWorkerCwd(ctx)
    const s = JSON.parse(read(ctx))
    expect(s.hooks).toBeUndefined()
    expect(s.skipDangerousModePermissionPrompt).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][1])).toContain('worker-hooks')
  })

  // A settings key that switches hooks off, written into the worker file by anyone, would make the 10 entries worth nothing.
  // Every ensureWorkerCwd call (a restart) deletes it; the other foreign keys stay.
  it('a worker file carrying disableAllHooks and allowManagedHooksOnly loses both on the next call and keeps the other keys and every entry', () => {
    const ctx = ctxOf('example-worker')
    mod.ensureWorkerCwd(ctx)
    const s = JSON.parse(read(ctx))
    s.disableAllHooks = true
    s.allowManagedHooksOnly = true
    s.someForeignKey = { keep: 'me' }
    writeFileSync(join(ctx.configDir, 'settings.json'), JSON.stringify(s))
    warn.mockClear()
    mod.ensureWorkerCwd(ctx)
    const after = JSON.parse(read(ctx))
    expect(after).not.toHaveProperty('disableAllHooks')
    expect(after).not.toHaveProperty('allowManagedHooksOnly')
    expect(after.someForeignKey).toEqual({ keep: 'me' })
    expect(after.skipDangerousModePermissionPrompt).toBe(true)
    expect(ptu(ctx)).toHaveLength(hooksMod.WORKER_GATE_ENTRY_SCRIPTS.length)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][1])).toContain('switches hooks off')
  })

  it('a temporary or worktree root still deletes the key that switches hooks off (and writes no entry)', () => {
    register = false
    const ctx = ctxOf('example-worker')
    mod.ensureWorkerCwd(ctx)
    const s = JSON.parse(read(ctx))
    s.disableAllHooks = true
    writeFileSync(join(ctx.configDir, 'settings.json'), JSON.stringify(s))
    mod.ensureWorkerCwd(ctx)
    const after = JSON.parse(read(ctx))
    expect(after).not.toHaveProperty('disableAllHooks')
    expect(after.hooks).toBeUndefined()
  })
})
