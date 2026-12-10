/**
 * What one stuck-input sweep spawns (src/web/stuck-input-watcher.ts): ONE list-sessions per host for every agent (the
 * shared snapshot) and ONE capture-pane per session, shared between the parked-paste check and the normal recovery,
 * instead of a list-sessions per agent plus about one and a half captures per agent (about 45 spawns for 14 agents).
 * The tmux functions and channel-monitor's recovery are the REAL ones; only execFileSync is a fake tmux that counts.
 * The decisions themselves (what is parked, when to press Enter) are covered by stuck-input-watcher.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockExecFileSync = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({ agents: [] as string[], failCapture: new Set<string>(), hosts: {} as Record<string, string>, recoverCalls: [] as unknown[][] }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFileSync: mockExecFileSync }
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return { ...actual, listAgentNames: () => state.agents, readAgentRemoteHost: (name: string) => state.hosts[name] ?? null }
})
// The real recovery, observed: which sessions the sweep handed to it, and with which pane.
vi.mock('../web/channel-monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/channel-monitor.js')>()
  return {
    ...actual,
    recoverStuckInputForSession: (...a: Parameters<typeof actual.recoverStuckInputForSession>) => {
      state.recoverCalls.push(a)
      return actual.recoverStuckInputForSession(...a)
    },
  }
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
  state.hosts = {}
  state.recoverCalls = []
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

// A parked paste: the TUI collapsed a long prompt into a placeholder stub in the input box.
const PASTE_PANE = ['', SEP, '❯ [Pasted text #1 +40 lines]', SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')

describe('a parked paste ends the tick for its session', () => {
  it('the normal recovery is not run in the same tick (and it still gets the shared pane for a session without a paste)', async () => {
    state.agents = ['ag0', 'ag1']
    const { capturesOf } = fakeTmux(state.agents)
    // ag0 shows a parked paste, ag1 and the main session an idle box
    const base = mockExecFileSync.getMockImplementation()!
    mockExecFileSync.mockImplementation((file: string, args: string[]) =>
      args[0] === 'capture-pane' && args[args.indexOf('-t') + 1] === 'agent-ag0' ? (base(file, args), PASTE_PANE) : base(file, args))
    await oneSweep()
    const sessionsHanded = state.recoverCalls.map((c) => c[0])
    expect(sessionsHanded).not.toContain('agent-ag0') // handled by the parked-paste path alone
    expect(sessionsHanded).toContain('agent-ag1')
    expect(sessionsHanded).toContain(MAIN_CHANNELS_SESSION)
    expect(state.recoverCalls.find((c) => c[0] === 'agent-ag1')![4]).toEqual({ pane: IDLE_PANE }) // the one capture is handed on
    expect(capturesOf['agent-ag0']).toBe(1)
  })
})

describe('the snapshot belongs to the agent\'s host', () => {
  /** A fake tmux for a local box with only the main session, and one remote host that answers over ssh. */
  function fakeLocalAndRemote(remote: { sessions: string[] } | { fails: number }) {
    const seen = { remoteList: 0, remoteCapture: 0, localList: 0, localCapture: 0 }
    mockExecFileSync.mockImplementation((file: string, args: string[]) => {
      if (file === 'ssh') {
        const cmd = String(args[args.length - 1])
        if (cmd.includes('list-sessions')) {
          seen.remoteList++
          if ('fails' in remote) throw Object.assign(new Error('ssh: connect failed'), { status: remote.fails })
          return remote.sessions.join('\n') + '\n'
        }
        if (cmd.includes('capture-pane')) { seen.remoteCapture++; return IDLE_PANE }
        return ''
      }
      if (args[0] === 'list-sessions') { seen.localList++; return `${MAIN_CHANNELS_SESSION}\n` }
      if (args[0] === 'capture-pane') { seen.localCapture++; return IDLE_PANE }
      return ''
    })
    return seen
  }

  it('a remote agent is decided from ITS host\'s sessions: running there (and absent locally) means its pane is read over ssh', async () => {
    state.agents = ['r0']
    state.hosts = { r0: 'laptop' }
    const seen = fakeLocalAndRemote({ sessions: ['agent-r0'] })
    await oneSweep()
    expect(seen.remoteList).toBe(1)
    expect(seen.remoteCapture).toBeGreaterThan(0)
  })

  it('an agent absent from the sessions of its own host is stopped: no pane is read', async () => {
    state.agents = ['r0']
    state.hosts = { r0: 'laptop' }
    const seen = fakeLocalAndRemote({ sessions: ['agent-other'] })
    await oneSweep()
    expect(seen.remoteList).toBe(1)
    expect(seen.remoteCapture).toBe(0)
  })

  it('an UNREACHABLE host (ssh exit 255) is not running: no pane is read', async () => {
    state.agents = ['r0']
    state.hosts = { r0: 'laptop' }
    const seen = fakeLocalAndRemote({ fails: 255 })
    await oneSweep()
    expect(seen.remoteList).toBe(1)
    expect(seen.remoteCapture).toBe(0)
  })
})
