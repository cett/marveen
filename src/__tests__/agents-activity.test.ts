/**
 * The activity pass behind GET /api/agents/activity (src/web/routes/agents-activity.ts): what it spawns, how long it is
 * shared, and the scoping that runs after the cache. The tmux functions are the REAL ones; only execFileSync is a fake
 * tmux that answers list-sessions, capture-pane and list-panes -a and counts every spawn by subcommand.
 * (The tenant-after-cache cells at route level are in agents-crud-routes-extended.test.ts.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockExecFileSync = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({ agents: [] as string[] }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFileSync: mockExecFileSync }
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return { ...actual, listAgentNames: () => state.agents, readAgentRemoteHost: () => null }
})

import { MAIN_AGENT_ID } from '../config.js'
import { resetSessionsSnapshot } from '../web/agent-process.js'
import { MAIN_CHANNELS_SESSION } from '../web/main-agent.js'
import {
  ACTIVITY_CACHE_TTL_MS,
  collectActivityEntries,
  resetActivityCache,
  scopeActivityEntries,
  type ActivityEntry,
} from '../web/routes/agents-activity.js'

const SEP = '─'.repeat(80)
const IDLE_PANE = ['', SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
const names = (n: number) => Array.from({ length: n }, (_, i) => `ag${i}`)

/** A fake tmux: which sessions exist, which command each pane runs; every spawn is counted by subcommand. */
function fakeTmux(opts: { running: string[]; mainRunning: boolean; commands?: Record<string, string> }) {
  const spawns: Record<string, number> = {}
  const sessions = [...opts.running.map((n) => `agent-${n}`), ...(opts.mainRunning ? [MAIN_CHANNELS_SESSION] : [])]
  mockExecFileSync.mockImplementation((_file: string, args: string[]) => {
    const sub = args[0]
    spawns[sub] = (spawns[sub] ?? 0) + 1
    if (sub === 'list-sessions') {
      if (sessions.length === 0) throw Object.assign(new Error('no server running'), { status: 1 })
      return sessions.join('\n') + '\n'
    }
    if (sub === 'capture-pane') {
      const target = args[args.indexOf('-t') + 1]
      if (!sessions.includes(target)) throw Object.assign(new Error("can't find session"), { status: 1 })
      return IDLE_PANE
    }
    if (sub === 'list-panes') {
      expect(args).toContain('-a') // the activity pass never asks one session at a time
      return sessions.map((s) => `${s}\t1\t0\t${opts.commands?.[s] ?? 'claude'}`).join('\n') + '\n'
    }
    return ''
  })
  return spawns
}
const total = (s: Record<string, number>) => Object.values(s).reduce((a, b) => a + b, 0)

beforeEach(() => {
  mockExecFileSync.mockReset()
  resetSessionsSnapshot()
  resetActivityCache()
  state.agents = []
  vi.useFakeTimers()
  vi.setSystemTime(5_000_000)
})
afterEach(() => vi.useRealTimers())

describe('spawns of one pass', () => {
  it('14 running local agents plus the main session cost 1 list-sessions + 1 list-panes + 15 capture-pane = 17 (was ~3 per agent)', () => {
    state.agents = names(14)
    const spawns = fakeTmux({ running: state.agents, mainRunning: true })
    const entries = collectActivityEntries()
    expect(spawns).toEqual({ 'list-sessions': 1, 'list-panes': 1, 'capture-pane': 15 })
    expect(total(spawns)).toBeLessThanOrEqual(17)
    expect(entries).toHaveLength(15)
    expect(entries.every((e) => e.running)).toBe(true)
  })

  it('a second request within 2 s costs 0 spawns, the first one after it costs a whole new pass (boundary 1999 / 2000 ms)', () => {
    state.agents = names(3)
    const spawns = fakeTmux({ running: state.agents, mainRunning: true })
    collectActivityEntries()
    const one = total(spawns)
    vi.advanceTimersByTime(ACTIVITY_CACHE_TTL_MS - 1)
    collectActivityEntries()
    expect(total(spawns)).toBe(one)
    vi.advanceTimersByTime(1)
    collectActivityEntries()
    expect(total(spawns)).toBe(2 * one)
  })

  it('nothing running: one list-sessions and the main capture, and no list-panes at all', () => {
    state.agents = names(14)
    const spawns = fakeTmux({ running: [], mainRunning: false })
    const entries = collectActivityEntries()
    expect(spawns).toEqual({ 'list-sessions': 1, 'capture-pane': 1 })
    expect(entries.every((e) => !e.running)).toBe(true)
  })

  it('no agents at all: only the main capture, no list-sessions', () => {
    const spawns = fakeTmux({ running: [], mainRunning: false })
    collectActivityEntries()
    expect(spawns).toEqual({ 'capture-pane': 1 })
  })

  it('a clock step backwards never serves a pass from the future', () => {
    state.agents = names(1)
    const spawns = fakeTmux({ running: state.agents, mainRunning: true })
    collectActivityEntries(9_000)
    expect(spawns['capture-pane']).toBe(2)
    // (the 1 s sessions snapshot has its own clock, so only the pane captures show the rebuilt pass)
    collectActivityEntries(8_000)
    expect(spawns['capture-pane']).toBe(4)
  })
})

describe('what the pass reports', () => {
  it('the main entry comes first, then the agents in listing order; the shell leftover is dead only for the agent whose pane runs a shell', () => {
    state.agents = ['ag0', 'ag1', 'ag2']
    fakeTmux({ running: state.agents, mainRunning: true, commands: { 'agent-ag1': 'zsh' } })
    const entries = collectActivityEntries()
    expect(entries.map((e) => e.name)).toEqual([MAIN_AGENT_ID, 'ag0', 'ag1', 'ag2'])
    expect(entries[0].isMain).toBe(true)
    expect(entries.map((e) => e.state)).toEqual(['idle', 'idle', 'dead', 'idle'])
  })

  it('an agent whose session is not listed is stopped with no tail, and its pane is never captured', () => {
    state.agents = ['ag0', 'ag1']
    const spawns = fakeTmux({ running: ['ag0'], mainRunning: false })
    const entries = collectActivityEntries()
    const ag1 = entries.find((e) => e.name === 'ag1')!
    expect(ag1).toMatchObject({ running: false, tail: [] })
    expect(spawns['capture-pane']).toBe(2) // the main session (not running) and ag0
  })
})

describe('scopeActivityEntries', () => {
  const entry = (name: string, isMain = false): ActivityEntry => ({ name, isMain, running: true, state: 'idle', mode: null, tail: [`tail of ${name}`] })
  const all = [entry(MAIN_AGENT_ID, true), entry('ag0'), entry('ag1'), entry('ag2')]

  it('an admin (visible null) gets everything, including the main session, in a NEW array', () => {
    const scoped = scopeActivityEntries(all, null)
    expect(scoped.map((e) => e.name)).toEqual(all.map((e) => e.name))
    expect(scoped).not.toBe(all)
  })

  it('a tenant caller gets only the agents in its set and never the main session, even when the set names it', () => {
    expect(scopeActivityEntries(all, new Set(['ag1'])).map((e) => e.name)).toEqual(['ag1'])
    expect(scopeActivityEntries(all, new Set([MAIN_AGENT_ID, 'ag2'])).map((e) => e.name)).toEqual(['ag2'])
    expect(scopeActivityEntries(all, new Set())).toEqual([])
  })

  it('scoping never changes what the cache holds: a caller that mutates its answer does not thin the next one', () => {
    state.agents = names(2)
    fakeTmux({ running: state.agents, mainRunning: true })
    const first = collectActivityEntries()
    const tenant = scopeActivityEntries(first, new Set(['ag0']))
    tenant.length = 0
    expect(collectActivityEntries().map((e) => e.name)).toEqual([MAIN_AGENT_ID, 'ag0', 'ag1'])
    expect(scopeActivityEntries(collectActivityEntries(), null)).toHaveLength(3)
  })
})
