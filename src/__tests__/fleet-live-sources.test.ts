// The real sources of the fleet live view: no synchronous subprocess, the transcript tail, the context percent, the
// caches. tmux is a fake behind execFile; execFileSync and execSync record and throw.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const spawned = vi.hoisted(() => ({
  sync: [] as string[],
  async: [] as string[][],
  tmux: undefined as undefined | ((args: string[]) => string),
  // ssh calls wait here until a test answers them: a host that is slow, dead or back again.
  ssh: [] as Array<{ command: string; answer(out: string): void; fail(exit: number): void }>,
}))
const state = vi.hoisted(() => ({ agents: [] as string[], remote: {} as Record<string, string>, configDir: '' }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const refuse = (what: string) => (file: string) => { spawned.sync.push(`${what} ${file}`); throw new Error('synchronous spawn') }
  return {
    ...actual,
    execFileSync: refuse('execFileSync'),
    execSync: refuse('execSync'),
    spawnSync: refuse('spawnSync'),
    execFile: (file: string, args: string[], _opts: unknown, cb: (err: unknown, stdout: string) => void) => {
      if (file === 'ssh') {
        spawned.ssh.push({
          command: String(args.at(-1)),
          answer: (out) => cb(null, out),
          fail: (code) => cb(Object.assign(new Error('ssh failed'), { code }), ''),
        })
        return
      }
      spawned.async.push(args)
      setImmediate(() => {
        try { cb(null, spawned.tmux!(args)) } catch (err) { cb(err, '') }
      })
    },
  }
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return {
    ...actual,
    listAgentNames: () => state.agents,
    readAgentRemoteHost: (name: string) => state.remote[name] ?? null,
    readAgentDisplayName: (name: string) => name,
  }
})
vi.mock('../web/claude-plans.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/claude-plans.js')>()
  return { ...actual, resolveAgentConfigDir: () => ({ configDir: state.configDir }) }
})

import { MAIN_AGENT_ID } from '../config.js'
import { dbx } from '../db.js'
import { runAs } from '../db/context.js'
import { readTranscriptTail, projectsDirFor, TRANSCRIPT_TAIL_MAX_BYTES, TRANSCRIPT_TAIL_START_BYTES } from '../web/active-model.js'
import { MAIN_CHANNELS_SESSION } from '../web/main-agent.js'
import {
  ACTIVITY_CACHE_TTL_MS, collectActivityPassAsync, REMOTE_PROBE_TTL_MS, resetActivityCache,
} from '../web/routes/agents-activity.js'
import { agentDir } from '../web/agent-config.js'
import { contextPercentOf, EDGE_TTL_MS, fleetLiveSources, resetFleetLiveCaches, RUNTIME_TTL_MS } from '../web/fleet-live/sources.js'
import { buildFleetSnapshot } from '../web/fleet-live/snapshot.js'
import { useTestDb } from './helpers/with-test-db.js'

const SEP = '─'.repeat(80)
const IDLE_PANE = ['', SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')

function fakeTmux(running: string[], commands: Record<string, string> = {}): void {
  const sessions = [...running.map((n) => `agent-${n}`), MAIN_CHANNELS_SESSION]
  spawned.tmux = (args) => {
    if (args[0] === 'list-sessions') return sessions.map((s) => `1700000000 ${s}`).join('\n') + '\n'
    if (args[0] === 'capture-pane') return IDLE_PANE
    if (args[0] === 'list-panes') return sessions.map((s) => `${s}\t1\t0\t${commands[s] ?? 'claude'}`).join('\n') + '\n'
    return ''
  }
}

useTestDb()

// The synchronous spawns that would recur. `which tmux` is the one-time lookup of the binary path, cached for the
// life of the process.
const blocking = () => spawned.sync.filter((s) => !s.endsWith(' which tmux'))

beforeEach(() => {
  spawned.sync = []
  spawned.async = []
  spawned.ssh = []
  state.agents = []
  state.remote = {}
  state.configDir = ''
  resetActivityCache()
  resetFleetLiveCaches()
})
afterEach(() => vi.useRealTimers())

describe('the activity pass without blocking', () => {
  it('reads state, dead panes and the start of each running session; one pass serves 2 s', async () => {
    state.agents = ['ag1', 'ag2', 'ag3']
    fakeTmux(['ag1', 'ag2'], { 'agent-ag2': 'zsh' })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_000_000)
    const first = collectActivityPassAsync()
    const [a, b] = await Promise.all([first, collectActivityPassAsync()])
    expect(a).toBe(b)
    expect(a.entries.map((e) => [e.name, e.state, e.running])).toEqual([
      [MAIN_AGENT_ID, 'idle', true], ['ag1', 'idle', true], ['ag2', 'dead', true], ['ag3', 'stopped', false],
    ])
    expect([...a.runningSince]).toEqual([[MAIN_AGENT_ID, 1700000000], ['ag1', 1700000000], ['ag2', 1700000000]])
    // 1 list-sessions + 1 list-panes + main and two running agents
    expect(spawned.async.map((x) => x[0]).sort()).toEqual(['capture-pane', 'capture-pane', 'capture-pane', 'list-panes', 'list-sessions'])
    vi.setSystemTime(1_000_000 + ACTIVITY_CACHE_TTL_MS - 1)
    await collectActivityPassAsync()
    expect(spawned.async).toHaveLength(5)
    vi.setSystemTime(1_000_000 + ACTIVITY_CACHE_TTL_MS)
    await collectActivityPassAsync()
    expect(spawned.async).toHaveLength(10)
    expect(blocking()).toEqual([])
  })

  it('no tmux server: every agent is stopped', async () => {
    state.agents = ['ag1']
    spawned.tmux = () => { throw Object.assign(new Error('no server running'), { code: 1 }) }
    const pass = await collectActivityPassAsync()
    expect(pass.entries.map((e) => e.state)).toEqual(['stopped', 'stopped'])
    expect(pass.runningSince.size).toBe(0)
  })
})

describe('a remote host never delays a pass', () => {
  const states = async () => Object.fromEntries((await collectActivityPassAsync()).entries.map((e) => [e.name, e.state]))
  const settle = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)))
  const START = 1_000_000

  beforeEach(() => {
    state.agents = ['ag1', 'ag-r']
    state.remote = { 'ag-r': 'host-1' }
    fakeTmux(['ag1'])
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(START)
  })

  const answerProbe = async (): Promise<void> => {
    spawned.ssh.at(-1)!.answer('1700000500 agent-ag-r\n')
    await settle()
    spawned.ssh.at(-1)!.answer(IDLE_PANE)
    await settle()
  }

  it('a host that does not answer: the pass resolves, its agent is unknown, and one probe stays in flight', async () => {
    expect(await states()).toMatchObject({ ag1: 'idle', 'ag-r': 'unknown' })
    vi.setSystemTime(START + 60_000)
    expect(await states()).toMatchObject({ ag1: 'idle', 'ag-r': 'unknown' })
    expect(spawned.ssh).toHaveLength(1)
  })

  it('the answer shows in the next pass, and stays while the following probe hangs', async () => {
    await states()
    await answerProbe()
    vi.setSystemTime(START + ACTIVITY_CACHE_TTL_MS)
    const pass = await collectActivityPassAsync()
    expect(pass.entries.find((e) => e.name === 'ag-r')).toMatchObject({ state: 'idle', running: true })
    expect(pass.runningSince.get('ag-r')).toBe(1700000500)
    expect(spawned.ssh).toHaveLength(2)
    vi.setSystemTime(START + 60_000)
    expect(await states()).toMatchObject({ 'ag-r': 'idle' })
    expect(spawned.ssh).toHaveLength(3)
  })

  it('the age of a remote answer counts from the end of the probe, not from its start', async () => {
    await states()
    vi.setSystemTime(START + 8000)
    await answerProbe()
    const calls = spawned.ssh.length
    vi.setSystemTime(START + 8000 + REMOTE_PROBE_TTL_MS - 1)
    await states()
    expect(spawned.ssh).toHaveLength(calls)
    vi.setSystemTime(START + 8000 + REMOTE_PROBE_TTL_MS + ACTIVITY_CACHE_TTL_MS)
    await states()
    expect(spawned.ssh).toHaveLength(calls + 1)
  })

  it('a failed ssh transport reads as unreachable', async () => {
    await states()
    spawned.ssh[0]!.fail(255)
    await settle()
    vi.setSystemTime(START + ACTIVITY_CACHE_TTL_MS)
    expect(await states()).toMatchObject({ 'ag-r': 'unreachable' })
  })
})

describe('the runtime cache', () => {
  let config: string
  const since = 1
  const say = (agent: string, model: string): void => {
    const dir = projectsDirFor(agentDir(agent), config)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 's.jsonl'), JSON.stringify({ timestamp: '2026-01-02T00:00:00Z', message: { model, usage: { input_tokens: 100 } } }) + '\n')
  }
  const modelOf = async (agent: string, runningSince: number) => (await fleetLiveSources.runtime(agent, true, runningSince)).model

  beforeEach(() => {
    config = mkdtempSync(join(tmpdir(), 'runtime-'))
    state.configDir = config
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_800_000_000_000)
  })
  afterEach(() => rmSync(config, { recursive: true, force: true }))

  it('expires after its TTL', async () => {
    say('ag1', 'model-1')
    expect(await modelOf('ag1', since)).toBe('model-1')
    say('ag1', 'model-2')
    vi.setSystemTime(1_800_000_000_000 + RUNTIME_TTL_MS - 1)
    expect(await modelOf('ag1', since)).toBe('model-1')
    vi.setSystemTime(1_800_000_000_000 + RUNTIME_TTL_MS)
    expect(await modelOf('ag1', since)).toBe('model-2')
  })

  it('is dropped at once when the session changes', async () => {
    say('ag1', 'model-1')
    expect(await modelOf('ag1', since)).toBe('model-1')
    say('ag1', 'model-2')
    expect(await modelOf('ag1', since + 1)).toBe('model-2')
  })

  it("never reads a remote agent's transcript from the local disk", async () => {
    state.remote = { 'ag-r': 'host-1' }
    say('ag-r', 'model-local')
    expect(await fleetLiveSources.runtime('ag-r', true, since)).toMatchObject({ model: null, contextPercent: null })
    // the same file is read for a local agent, so the cell is not passing on an unreadable transcript
    state.remote = {}
    resetFleetLiveCaches()
    expect(await modelOf('ag-r', since)).toBe('model-local')
  })
})

describe('the real sources', () => {
  it('a whole snapshot spawns nothing synchronously', async () => {
    state.agents = ['ag1', 'ag2']
    fakeTmux(['ag1'])
    const s = await runAs.admin('test', () => buildFleetSnapshot({ tenantId: null }, fleetLiveSources))
    expect(blocking()).toEqual([])
    expect(spawned.async.length).toBeGreaterThan(0)
    expect(s.nodes.map((n) => n.id)).toEqual([MAIN_AGENT_ID, 'ag1', 'ag2'])
    expect(s.nodes[2]).toMatchObject({ state: 'stopped', model: null, contextPercent: null })
  })

  it('message counts are read again after 60 s, and never handed from one db context to another', async () => {
    const insert = () => runAs.system('test', () => dbx.run(
      "INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, tenant_id) VALUES ('a', 'b', 'x', 'done', ?, 'default')",
      Math.floor(Date.now() / 1000),
    ))
    const count = async (as: 'admin' | 'tenant') => {
      const read = () => fleetLiveSources.messageEdges(0)
      const rows = await (as === 'admin' ? runAs.admin('test', read) : runAs.tenant('default', read))
      return rows.reduce((sum, r) => sum + Number(r.n), 0)
    }
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_800_000_000_000)
    await insert()
    expect(await count('admin')).toBe(1)
    await insert()
    expect(await count('tenant')).toBe(2)
    vi.setSystemTime(1_800_000_000_000 + EDGE_TTL_MS - 1)
    expect(await count('admin')).toBe(1)
    vi.setSystemTime(1_800_000_000_000 + EDGE_TTL_MS)
    expect(await count('admin')).toBe(2)
  })
})

describe('contextPercentOf', () => {
  it.each([
    ['unknown', null, null, 'model-x', null],
    ['zero is unknown', 0, null, 'model-x', null],
    ['a tiny context is 1, not 0', 500, null, 'model-x', 1],
    ['half of a 200k window', 100_000, null, 'model-x', 50],
    ['the 1m suffix', 100_000, null, 'model-x[1m]', 10],
    ['a pinned limit wins', 100_000, 400_000, 'model-x', 25],
    ['capped', 300_000, 200_000, 'model-x', 100],
    ['an observation that disproves 200k steps up', 400_000, null, 'model-x', 80],
  ])('%s', (_label, tokens, pinned, model, want) => {
    expect(contextPercentOf(tokens, pinned, model)).toBe(want)
  })
})

describe('readTranscriptTail', () => {
  let config: string
  const work = '/work/agent-x'
  const turn = (tokens: number, model: string, at = '2026-01-02T00:00:00Z') =>
    JSON.stringify({ timestamp: at, message: { model, usage: { input_tokens: tokens - 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 } } })
  const filler = (bytes: number) => JSON.stringify({ type: 'tool_result', text: 'y'.repeat(bytes) })
  const write = (lines: string[], name = 's.jsonl'): string => {
    const dir = projectsDirFor(work, config)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, name)
    writeFileSync(path, lines.join('\n') + '\n')
    return path
  }
  beforeEach(() => { config = mkdtempSync(join(tmpdir(), 'tail-')) })
  afterEach(() => rmSync(config, { recursive: true, force: true }))

  it('takes the newest turn of the newest file', async () => {
    utimesSync(write([turn(900, 'model-old')], 'old.jsonl'), 1000, 1000)
    write([turn(100, 'model-1'), 'not json', turn(200, 'model-2'), JSON.stringify({ message: { model: '<synthetic>' } })])
    expect(await readTranscriptTail(work, null, config)).toEqual({ model: 'model-2', tokens: 200 })
  })

  it('grows the window past a large last line', async () => {
    write([turn(300, 'model-1'), filler(TRANSCRIPT_TAIL_START_BYTES * 2)])
    expect(await readTranscriptTail(work, null, config)).toEqual({ model: 'model-1', tokens: 300 })
  })

  it('gives up at the cap: unknown, not an older guess and not 0', async () => {
    write([turn(300, 'model-1'), filler(TRANSCRIPT_TAIL_MAX_BYTES)])
    expect(await readTranscriptTail(work, null, config)).toEqual({ model: null, tokens: null })
  })

  it('a session started after the last write knows nothing', async () => {
    utimesSync(write([turn(300, 'model-1')]), 1000, 1000)
    expect(await readTranscriptTail(work, 2000, config)).toEqual({ model: null, tokens: null })
  })

  it('a continued session keeps the context and drops the model of the earlier run', async () => {
    write([turn(300, 'model-1', '2026-01-01T00:00:00Z'), filler(10)])
    const since = Date.parse('2026-01-01T12:00:00Z') / 1000
    expect(await readTranscriptTail(work, since, config)).toEqual({ model: null, tokens: 300 })
  })

  it('no directory: unknown', async () => {
    expect(await readTranscriptTail('/nowhere', null, config)).toEqual({ model: null, tokens: null })
  })
})
