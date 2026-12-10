/**
 * The opt-in tmux call-site counter (MARVEEN_TMUX_CALLSITE_STATS=1): per (tmux subcommand, first stack frame
 * outside agent-process-session.ts) count, one `tmux call sites` log line per 60 s with the top entries, then reset.
 * Unset: no collector, no timer, no stack capture (a boolean test on the hot path).
 *
 * The env is read once at module load, so each cell loads a fresh module graph (vi.resetModules) after setting it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockExecFileSync = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFileSync: mockExecFileSync }
})

const ENV = 'MARVEEN_TMUX_CALLSITE_STATS'
const saved = process.env[ENV]

beforeEach(() => {
  mockExecFileSync.mockReset()
  mockExecFileSync.mockReturnValue('')
  vi.resetModules()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.doUnmock('../web/tmux-callsite-stats.js')
  if (saved === undefined) delete process.env[ENV]
  else process.env[ENV] = saved
})

// Two distinct call sites: the frame the counter must name is the one in THIS file, not the wrapper's.
type Session = typeof import('../web/agent-process-session.js')
function siteOne(s: Session) { return s.captureTmux(null, ['capture-pane', '-p', '-t', 'agent-a']) }
function siteTwo(s: Session) { return s.captureTmux(null, ['list-sessions', '-F', '#{session_name}']) }
function siteThree(s: Session) { s.runTmux(null, ['send-keys', '-t', 'agent-a', 'Enter']) }

async function load(env: string | undefined) {
  if (env === undefined) delete process.env[ENV]
  else process.env[ENV] = env
  const logger = (await import('../logger.js')).logger
  const info = vi.spyOn(logger, 'info').mockImplementation((() => undefined) as never)
  const session = await import('../web/agent-process-session.js')
  return { session, info }
}

type StatLine = { top: Array<{ sub: string; site: string; count: number; perSec: number }>; distinct: number }
const statLines = (info: { mock: { calls: unknown[][] } }): StatLine[] =>
  info.mock.calls.filter((c: unknown[]) => c[1] === 'tmux call sites').map((c: unknown[]) => c[0] as StatLine)

describe('tmux call-site counter, env set', () => {
  it('counts per (subcommand, caller frame) for both wrappers and logs the top entries once per 60 s', async () => {
    const { session, info } = await load('1')
    for (let i = 0; i < 3; i++) siteOne(session)
    siteTwo(session)
    siteThree(session)
    expect(statLines(info)).toHaveLength(0) // nothing is logged before the window is over

    vi.advanceTimersByTime(60_000)
    const lines = statLines(info)
    expect(lines).toHaveLength(1)
    const top = lines[0].top
    expect(top).toHaveLength(3)
    // Sorted by count, the busiest first; the site is the caller in this file, never the wrapper module.
    expect(top[0]).toMatchObject({ sub: 'capture-pane', count: 3 })
    expect(top[0].site).toMatch(/^src\/__tests__\/tmux-callsite-stats\.test\.ts:\d+$/)
    expect(top[0].perSec).toBeCloseTo(3 / 60, 2)
    expect(top.map((e) => e.sub).sort()).toEqual(['capture-pane', 'list-sessions', 'send-keys'])
    expect(new Set(top.map((e) => e.site)).size).toBe(3) // three different lines = three keys
    for (const e of top) expect(e.site).not.toContain('agent-process-session')
  })

  it('resets after the log: the next window starts from zero', async () => {
    const { session, info } = await load('1')
    siteOne(session)
    siteOne(session)
    vi.advanceTimersByTime(60_000)
    siteTwo(session)
    vi.advanceTimersByTime(60_000)
    const lines = statLines(info)
    expect(lines).toHaveLength(2)
    expect(lines[1].top).toHaveLength(1)
    expect(lines[1].top[0]).toMatchObject({ sub: 'list-sessions', count: 1 })
    // A window without any tmux call logs nothing.
    vi.advanceTimersByTime(120_000)
    expect(statLines(info)).toHaveLength(2)
  })

  it('the log line carries no pane text and no tmux argument beyond the subcommand', async () => {
    const { session, info } = await load('1')
    mockExecFileSync.mockReturnValue('SECRET-PANE-TEXT')
    session.captureTmux(null, ['capture-pane', '-p', '-t', 'agent-sensitive-target'])
    vi.advanceTimersByTime(60_000)
    const logged = JSON.stringify(info.mock.calls)
    expect(logged).not.toContain('SECRET-PANE-TEXT')
    expect(logged).not.toContain('agent-sensitive-target')
  })

  it('still runs the command and returns its output (the counter observes, it does not change the call)', async () => {
    const { session } = await load('1')
    mockExecFileSync.mockReturnValue('out')
    expect(siteOne(session)).toBe('out')
    expect(mockExecFileSync).toHaveBeenCalledTimes(1)
  })

  it('only the value 1 enables it', async () => {
    const stats = await import('../web/tmux-callsite-stats.js')
    expect(stats.callSiteStatsEnabled('1')).toBe(true)
    for (const v of [undefined, '', '0', 'true', 'yes', ' 1']) expect(stats.callSiteStatsEnabled(v)).toBe(false)
  })
})

describe('tmux call-site counter, env unset', () => {
  it('never creates the collector: no stats function entered, no timer', async () => {
    delete process.env[ENV]
    const create = vi.fn()
    vi.doMock('../web/tmux-callsite-stats.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../web/tmux-callsite-stats.js')>()
      return { ...actual, createCallSiteStats: (...a: Parameters<typeof actual.createCallSiteStats>) => { create(); return actual.createCallSiteStats(...a) } }
    })
    const { session } = await load(undefined)
    siteOne(session)
    siteTwo(session)
    siteThree(session)
    expect(mockExecFileSync).toHaveBeenCalledTimes(3)
    expect(create).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('caller-frame reduction', () => {
  it('a long but real path still reduces, a hostile line is bounded and answers fast', async () => {
    const { reduceFrame } = await import('../web/tmux-callsite-stats.js')
    // a deep path (900 characters) is well inside the bound
    expect(reduceFrame(`    at fn (/${'d/'.repeat(450)}src/web/x.ts:7:1)`)?.where).toBe('src/web/x.ts:7')
    // a megabyte of openers with no valid end, and one with a valid end after the junk: no hang, and the tail is still read
    const junk = '(x:1:'.repeat(200_000)
    const t0 = Date.now()
    expect(reduceFrame(junk)).toBeNull()
    expect(reduceFrame(`${junk} (/a/src/web/y.ts:3:4)`)?.where).toBe('src/web/y.ts:3')
    expect(Date.now() - t0).toBeLessThan(1000)
  })

  it('reduces V8 frames to relative/path.ts:line and skips the wrapper module', async () => {
    const { callerSite, reduceFrame } = await import('../web/tmux-callsite-stats.js')
    expect(reduceFrame('    at fn (/Users/x/marveen/src/web/routes/agents-helpers.ts:68:14)')?.where).toBe('src/web/routes/agents-helpers.ts:68')
    expect(reduceFrame('    at file:///opt/m/dist/web/stuck-input-watcher.js:244:9')?.where).toBe('dist/web/stuck-input-watcher.js:244')
    expect(reduceFrame('    at async Promise.all (index 0)')).toBeNull()
    const stack = [
      'Error',
      '    at Object.record (/a/src/web/tmux-callsite-stats.ts:99:9)',
      '    at captureTmux (/a/src/web/agent-process-session.ts:90:20)',
      '    at capturePane (/a/src/web/agent-process-session.ts:550:12)',
      '    at handler (/a/src/web/routes/agents-crud.ts:321:5)',
    ].join('\n')
    expect(callerSite(stack, 'agent-process-session')).toBe('src/web/routes/agents-crud.ts:321')
    expect(callerSite('Error\n    at x (/a/src/web/agent-process-session.ts:1:1)', 'agent-process-session')).toBe('unknown')
    expect(callerSite(undefined, 'agent-process-session')).toBe('unknown')
  })
})
