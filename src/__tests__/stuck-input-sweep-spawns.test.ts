/**
 * What one stuck-input sweep spawns (src/web/stuck-input-watcher.ts): ONE list-sessions per host for every agent (the
 * shared snapshot) and ONE capture-pane per session, shared between the parked-paste check and the normal recovery,
 * instead of a list-sessions per agent plus about one and a half captures per agent (about 45 spawns for 14 agents).
 * The tmux functions and channel-monitor's recovery are the REAL ones; only execFileSync is a fake tmux that counts.
 * The decisions themselves (what is parked, when to press Enter) are covered by stuck-input-watcher.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockExecFileSync = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({ agents: [] as string[], failCapture: new Set<string>() }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFileSync: mockExecFileSync }
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return { ...actual, listAgentNames: () => state.agents, readAgentRemoteHost: () => null }
})
vi.mock('../web/channel-mcp-reconnect.js', () => ({ resolveAgentSession: (name: string) => `agent-${name}` }))

import { resetSessionsSnapshot } from '../web/agent-process.js'
import { recoverStuckInputForSession } from '../web/channel-monitor.js'
import { MAIN_CHANNELS_SESSION } from '../web/main-agent.js'
import { startStuckInputWatcher } from '../web/stuck-input-watcher.js'

const SEP = '─'.repeat(80)
const IDLE_PANE = ['', SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
const NO_STATE = { parkedSig: null, firstSeenAt: null, lastRecoverAt: null, attempts: 0 }
const THRESHOLDS = { confirmMs: 1000, retryMs: 1000, maxAttempts: 5, dedupMs: 1000 }
const names = (n: number) => Array.from({ length: n }, (_, i) => `ag${i}`)

/** A fake tmux with every listed session idle; counts spawns by subcommand and per capture target. */
function fakeTmux(running: string[]) {
  const spawns: Record<string, number> = {}
  const capturesOf: Record<string, number> = {}
  const sessions = [...running.map((n) => `agent-${n}`), MAIN_CHANNELS_SESSION]
  mockExecFileSync.mockImplementation((_file: string, args: string[]) => {
    const sub = args[0]
    spawns[sub] = (spawns[sub] ?? 0) + 1
    if (sub === 'list-sessions') return sessions.join('\n') + '\n'
    if (sub === 'capture-pane') {
      const target = args[args.indexOf('-t') + 1]
      capturesOf[target] = (capturesOf[target] ?? 0) + 1
      if (state.failCapture.has(target)) throw Object.assign(new Error('capture failed'), { status: 1 })
      return IDLE_PANE
    }
    return ''
  })
  return { spawns, capturesOf }
}

beforeEach(() => {
  mockExecFileSync.mockReset()
  resetSessionsSnapshot()
  state.agents = []
  state.failCapture.clear()
  vi.useFakeTimers()
  vi.setSystemTime(8_000_000)
})
afterEach(() => vi.useRealTimers())

async function oneSweep(): Promise<void> {
  const watcher = startStuckInputWatcher()
  // The interval (15 s) fires before the initial delay (20 s) is over: advance only to the FIRST tick, so exactly one
  // sweep has run (the pending initial-delay sweep is discarded with the fake timers).
  await vi.advanceTimersByTimeAsync(15_000)
  clearInterval(watcher)
}

describe('one sweep', () => {
  it('14 idle running local agents plus the main session: 1 list-sessions and 1 capture-pane per session, 16 spawns in all (was about 45)', async () => {
    state.agents = names(14)
    const { spawns, capturesOf } = fakeTmux(state.agents)
    await oneSweep()
    expect(spawns).toEqual({ 'list-sessions': 1, 'capture-pane': 15 })
    for (const n of state.agents) expect(capturesOf[`agent-${n}`], n).toBe(1)
    expect(capturesOf[MAIN_CHANNELS_SESSION]).toBe(1)
  })

  it('a stopped agent costs no capture: it is decided from the same snapshot', async () => {
    state.agents = ['ag0', 'ag1', 'ag2']
    const { spawns, capturesOf } = fakeTmux(['ag0'])
    await oneSweep()
    expect(spawns['list-sessions']).toBe(1)
    expect(capturesOf['agent-ag1']).toBeUndefined()
    expect(capturesOf['agent-ag2']).toBeUndefined()
    expect(capturesOf['agent-ag0']).toBe(1)
  })

  it('a FAILED first capture is not shared: the recovery then reads the pane itself, as it always did', async () => {
    state.agents = ['ag0']
    state.failCapture.add('agent-ag0')
    const { capturesOf } = fakeTmux(['ag0'])
    await oneSweep()
    expect(capturesOf['agent-ag0']).toBe(2)
  })
})

describe('recoverStuckInputForSession with a pane the caller already captured', () => {
  it('spawns no capture-pane when handed the pane, and one when it is not', async () => {
    const { spawns } = fakeTmux([])
    await recoverStuckInputForSession('agent-x', { ...NO_STATE }, THRESHOLDS, true, { pane: IDLE_PANE })
    expect(spawns['capture-pane']).toBeUndefined()
    await recoverStuckInputForSession('agent-x', { ...NO_STATE }, THRESHOLDS, true)
    expect(spawns['capture-pane']).toBe(1)
  })

  it('decides from the handed pane, not from a fresh capture: a parked input in the handed pane is seen even when tmux would now show an idle box', async () => {
    const { spawns } = fakeTmux([])
    const parked = ['', SEP, '❯ some stranded text', SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
    const next = await recoverStuckInputForSession('agent-x', { ...NO_STATE }, THRESHOLDS, true, { pane: parked })
    expect(next.parkedSig).not.toBeNull() // the box was read as parked from the handed pane
    expect(spawns['capture-pane']).toBeUndefined() // and not re-read (nothing acts yet inside the confirm window)
  })
})
