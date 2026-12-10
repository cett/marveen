/**
 * The shared `list-sessions` snapshot for the read-only polls (sessionsSnapshot / agentRunStateFrom in
 * src/web/agent-process-session.ts): N agents decided from ONE spawn, a 1000 ms TTL, a failed query remembered too,
 * and the exact failure mapping of agentRunState (local "no server" = stopped, remote ssh failure = unreachable).
 * The uncached agentRunState stays what lifecycle code uses; the parity cell pins that both decide the same.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockExecFileSync = vi.hoisted(() => vi.fn())
const remoteHosts = vi.hoisted(() => new Map<string, string>())

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFileSync: mockExecFileSync }
})

vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return { ...actual, readAgentRemoteHost: (name: string) => remoteHosts.get(name) ?? null }
})

import {
  agentRunState,
  agentRunStateFrom,
  agentSessionName,
  resetSessionsSnapshot,
  SESSIONS_SNAPSHOT_TTL_MS,
  sessionsSnapshot,
} from '../web/agent-process-session.js'

const names = Array.from({ length: 14 }, (_, i) => `agent-n${i}`)
const sessionsOutput = (running: string[]) => running.map(agentSessionName).join('\n') + '\n'
const listSessionsCalls = () => mockExecFileSync.mock.calls.filter((c) => (c[1] as string[]).some((a) => a.includes('list-sessions'))).length

function failWith(status: number | undefined): never {
  const err = new Error('list-sessions failed') as Error & { status?: number }
  if (status !== undefined) err.status = status
  throw err
}

beforeEach(() => {
  mockExecFileSync.mockReset()
  remoteHosts.clear()
  resetSessionsSnapshot()
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => vi.useRealTimers())

describe('one list-sessions for N local agents', () => {
  it('14 agents decided from one snapshot cost exactly 1 spawn, and each gets the right state', () => {
    mockExecFileSync.mockReturnValue(sessionsOutput(names.slice(0, 5)))
    const snap = sessionsSnapshot(null)
    const states = names.map((n) => agentRunStateFrom(snap, n, null))
    expect(listSessionsCalls()).toBe(1)
    expect(states.filter((s) => s === 'running')).toHaveLength(5)
    expect(states.slice(0, 5).every((s) => s === 'running')).toBe(true)
    expect(states.slice(5).every((s) => s === 'stopped')).toBe(true)
  })

  it('a second call within the TTL costs 0 spawns, the first call after it costs 1 (boundary: 999 ms cached, 1000 ms fresh)', () => {
    mockExecFileSync.mockReturnValue(sessionsOutput(['a']))
    sessionsSnapshot(null)
    sessionsSnapshot(null)
    expect(listSessionsCalls()).toBe(1)
    vi.advanceTimersByTime(SESSIONS_SNAPSHOT_TTL_MS - 1)
    sessionsSnapshot(null)
    expect(listSessionsCalls()).toBe(1)
    vi.advanceTimersByTime(1)
    sessionsSnapshot(null)
    expect(listSessionsCalls()).toBe(2)
  })

  it('a new answer after the TTL is used (a stopped agent is not reported running from an old snapshot)', () => {
    mockExecFileSync.mockReturnValueOnce(sessionsOutput(['x']))
    expect(agentRunStateFrom(sessionsSnapshot(null), 'x', null)).toBe('running')
    vi.advanceTimersByTime(SESSIONS_SNAPSHOT_TTL_MS)
    mockExecFileSync.mockReturnValueOnce(sessionsOutput([]))
    expect(agentRunStateFrom(sessionsSnapshot(null), 'x', null)).toBe('stopped')
  })

  it('a clock step backwards never serves a snapshot from the future', () => {
    mockExecFileSync.mockReturnValue(sessionsOutput(['a']))
    sessionsSnapshot(null, 5000)
    sessionsSnapshot(null, 4000)
    expect(listSessionsCalls()).toBe(2)
  })

  it('local and remote hosts have separate snapshots', () => {
    mockExecFileSync.mockReturnValue(sessionsOutput(['a']))
    sessionsSnapshot(null)
    sessionsSnapshot('laptop')
    sessionsSnapshot('laptop')
    expect(listSessionsCalls()).toBe(2)
  })
})

describe('failure mapping (copy of the agentRunState contract)', () => {
  it('local: a failed query (no tmux server, status 1) is stopped for every agent, and costs one spawn for all', () => {
    mockExecFileSync.mockImplementation(() => failWith(1))
    const snap = sessionsSnapshot(null)
    expect(names.map((n) => agentRunStateFrom(snap, n, null)).every((s) => s === 'stopped')).toBe(true)
    sessionsSnapshot(null)
    expect(listSessionsCalls()).toBe(1) // the failure is remembered within the TTL
  })

  it('local: a failure without an exit status is stopped too', () => {
    mockExecFileSync.mockImplementation(() => failWith(undefined))
    expect(agentRunStateFrom(sessionsSnapshot(null), 'a', null)).toBe('stopped')
  })

  it('remote: exit 1 on a reachable host is stopped, exit 255 or no status is unreachable', () => {
    mockExecFileSync.mockImplementation(() => failWith(1))
    expect(agentRunStateFrom(sessionsSnapshot('laptop'), 'a', 'laptop')).toBe('stopped')
    resetSessionsSnapshot()
    mockExecFileSync.mockImplementation(() => failWith(255))
    expect(agentRunStateFrom(sessionsSnapshot('laptop'), 'a', 'laptop')).toBe('unreachable')
    resetSessionsSnapshot()
    mockExecFileSync.mockImplementation(() => failWith(undefined))
    expect(agentRunStateFrom(sessionsSnapshot('laptop'), 'a', 'laptop')).toBe('unreachable')
  })

  it('remote: a successful answer decides running or stopped from the list', () => {
    mockExecFileSync.mockReturnValue(sessionsOutput(['a']))
    const snap = sessionsSnapshot('laptop')
    expect(agentRunStateFrom(snap, 'a', 'laptop')).toBe('running')
    expect(agentRunStateFrom(snap, 'b', 'laptop')).toBe('stopped')
  })
})

describe('parity with the uncached agentRunState', () => {
  const cases: Array<{ label: string; host: string | null; exec: () => string }> = [
    { label: 'local, listed', host: null, exec: () => sessionsOutput(['p']) },
    { label: 'local, not listed', host: null, exec: () => sessionsOutput(['other']) },
    { label: 'local, no server', host: null, exec: () => failWith(1) },
    { label: 'remote, listed', host: 'laptop', exec: () => sessionsOutput(['p']) },
    { label: 'remote, not listed', host: 'laptop', exec: () => sessionsOutput(['other']) },
    { label: 'remote, exit 1', host: 'laptop', exec: () => failWith(1) },
    { label: 'remote, exit 255', host: 'laptop', exec: () => failWith(255) },
    { label: 'remote, no status', host: 'laptop', exec: () => failWith(undefined) },
  ]
  for (const c of cases) {
    it(`same state as agentRunState: ${c.label}`, () => {
      if (c.host) remoteHosts.set('p', c.host)
      mockExecFileSync.mockImplementation(c.exec)
      const direct = agentRunState('p')
      resetSessionsSnapshot()
      expect(agentRunStateFrom(sessionsSnapshot(c.host), 'p', c.host)).toBe(direct)
    })
  }
})
