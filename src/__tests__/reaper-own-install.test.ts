// The reapers signal only processes of THIS install (src/web/process-ownership.ts): the same tmux socket AND a channel
// state dir of this install, and anything that cannot be established stays alive. Every cell injects ps, the
// environment, tmux and kill: no real signal is sent and no agent is started. Neutral fixture names only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

import { logger } from '../logger.js'
import { reapChannelOrphans, reapDetachedChannelClaudes, type ReapDeps } from '../web/channel-poller-reap.js'
import {
  AMBIGUOUS, judgeOwnership, ownTmuxSocket, parseEnviron, parsePsEnv, readProcessIdentity, type OwnershipDeps,
} from '../web/process-ownership.js'
import { runReapOwnCli } from '../web/reap-own-cli.js'

const ROOT = '/srv/inst-a'
const OTHER_ROOT = '/srv/inst-b'
const SOCKET = '/private/tmp/tmux-900/default'
const TMUX_VALUE = `${SOCKET},4242,0`
const SECRET = 'fixture-secret-never-printed'
const agentState = (name: string, root = ROOT) => `${root}/agents/${name}/.claude/channels/telegram`
const mainState = (root = ROOT) => `${root}/.claude/channels/telegram`
const CLAUDE = 'claude --dangerously-skip-permissions --channels plugin:telegram@fixture'

interface Fake {
  argv?: string
  /** undefined = the environment cannot be read (another user's process) */
  env?: Record<string, string>
}

function envText(env: Record<string, string>): string {
  return Object.entries({ HOME: '/home/u', ...env, API_TOKEN: SECRET }).map(([k, v]) => `${k}=${v}`).join(' ')
}

/** The extra environment of every `ps` call the fakes saw. */
const psEnvs: Array<Record<string, string> | undefined> = []

function ownershipDeps(procs: Record<number, Fake>, opts: { socket?: string | null; platform?: NodeJS.Platform } = {}): OwnershipDeps {
  const socket = opts.socket === undefined ? SOCKET : opts.socket
  return {
    platform: opts.platform ?? 'darwin',
    run: (file, args, env) => {
      if (file === '/bin/ps') psEnvs.push(env)
      if (file === '/fake/tmux') {
        if (socket === null) throw new Error('no server')
        return `${socket}\n`
      }
      const fake = procs[Number(args[args.length - 1])]
      if (!fake) throw new Error('no such process')
      const argv = fake.argv ?? CLAUDE
      return args[0] === 'eww' && fake.env ? `${argv} ${envText(fake.env)}\n` : `${argv}\n`
    },
    readFile: (path) => {
      const fake = procs[Number(path.split('/')[2])]
      if (!fake?.env) throw new Error('EACCES')
      return Object.entries(fake.env).map(([k, v]) => `${k}=${v}`).join('\0')
    },
    // the macOS alias of the temp dir
    realpath: (path) => path.replace(/^\/tmp(\/|$)/, '/private/tmp$1'),
  }
}

const OWN_AGENT: Fake = { env: { TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: agentState('agent-a') } }

/** Real signals are recorded, never sent. */
function reapDeps(procs: Record<number, Fake>, opts: {
  socket?: string | null; panes?: number[]; botPid?: number | null; pollers?: number[]; children?: Record<number, number[]>
} = {}) {
  const signals: Array<[number, NodeJS.Signals | 0]> = []
  const deps: ReapDeps = {
    snapshot: () => Object.entries(procs).map(([pid, f]) => ({ pid: Number(pid), ppid: 1, command: f.argv ?? CLAUDE })),
    pollerPids: () => opts.pollers ?? [],
    botPid: () => opts.botPid ?? null,
    livePanes: () => new Set(opts.panes ?? [999]),
    bunChildren: (pid) => opts.children?.[pid] ?? [],
    kill: (pid, signal) => { signals.push([pid, signal]) },
    grace: () => {},
    tmuxPath: () => '/fake/tmux',
    projectRoot: ROOT,
    ownership: ownershipDeps(procs, { socket: opts.socket }),
  }
  const killed = () => [...new Set(signals.filter(([, s]) => s !== 0).map(([pid]) => pid))].sort((a, b) => a - b)
  return { deps, signals, killed }
}

const warnings = () => vi.mocked(logger.warn).mock.calls
let realKill: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.mocked(logger.warn).mockClear()
  vi.mocked(logger.info).mockClear()
  realKill = vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('a test must not signal a process') })
})
afterEach(() => {
  expect(realKill).not.toHaveBeenCalled()
  realKill.mockRestore()
  // no environment text of another process reaches the log
  expect(JSON.stringify([...warnings(), ...vi.mocked(logger.info).mock.calls])).not.toContain(SECRET)
})

describe('detached channel claudes: only this install', () => {
  const reap = (procs: Record<number, Fake>, opts: Parameters<typeof reapDeps>[1] = {}) => {
    const r = reapDeps(procs, opts)
    const reaped = reapDetachedChannelClaudes({ tmuxPath: '/fake/tmux' }, r.deps)
    expect(r.killed().filter((p) => !Object.values(opts.children ?? {}).flat().includes(p))).toEqual(reaped)
    return { ...r, reaped }
  }

  it('kills a detached claude of an agent of ours, its bun child first', () => {
    const r = reap({ 101: OWN_AGENT }, { children: { 101: [201] } })
    expect(r.reaped).toEqual([101])
    expect(r.signals.slice(0, 2)).toEqual([[201, 'SIGTERM'], [101, 'SIGTERM']])
    expect(r.signals).toContainEqual([101, 'SIGKILL'])
  })

  it('kills a detached claude with the main state dir of ours', () => {
    expect(reap({ 101: { env: { TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: mainState() } } }).reaped).toEqual([101])
  })

  it('spares a claude attached to a live pane', () => {
    expect(reap({ 101: OWN_AGENT }, { panes: [101] }).reaped).toEqual([])
  })

  it('without a live pane nothing is killed', () => {
    expect(reap({ 101: OWN_AGENT }, { panes: [] }).reaped).toEqual([])
  })

  it('seen from another tmux socket every claude looks detached, and all of them stay', () => {
    const fleet = { 101: OWN_AGENT, 102: { env: { TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: agentState('agent-b') } } }
    const r = reap(fleet, { socket: '/private/tmp/tmux-900/throwaway' })
    expect(r.signals).toEqual([])
    expect(warnings()).toEqual([])
  })

  it.each([
    ['another install root', agentState('agent-a', OTHER_ROOT)],
    ['the main dir of another install', mainState(OTHER_ROOT)],
    ['a longer name of our dir', `${agentState('agent-a')}-old`],
    ['a longer name of the main dir', `${mainState()}-old`],
    ['a dir below our dir', `${agentState('agent-a')}/nested`],
    ['a root that only starts like ours', agentState('agent-a', `${ROOT}-copy`)],
    ['an install nested under an agent dir', agentState('agent-x', `${ROOT}/agents/agent-a/clone`)],
    ['a traversal in the agent name', `${ROOT}/agents/../../inst-b/.claude/channels/telegram`],
  ])('spares a claude whose state dir is %s', (_label, stateDir) => {
    expect(reap({ 101: { env: { TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: stateDir } } }).signals).toEqual([])
  })

  it.each([
    ['the environment cannot be read', {} as Fake],
    ['TMUX is missing', { env: { TELEGRAM_STATE_DIR: agentState('agent-a') } }],
    ['the state dir variable is missing', { env: { TMUX: TMUX_VALUE } }],
  ])('spares and reports once by pid when %s', (_label, fake) => {
    expect(reap({ 101: fake }).signals).toEqual([])
    expect(warnings()).toEqual([[{ pid: 101 }, expect.stringContaining('not killing')]])
  })

  it('spares everything when the socket query fails', () => {
    expect(reap({ 101: OWN_AGENT }, { socket: null }).signals).toEqual([])
    expect(warnings()).toEqual([[{ pid: 101 }, expect.stringContaining('not killing')]])
  })

  it('takes /tmp and /private/tmp as one socket', () => {
    const fake = { env: { TMUX: '/tmp/tmux-900/default,4242,0', TELEGRAM_STATE_DIR: agentState('agent-a') } }
    expect(reap({ 101: fake }).reaped).toEqual([101])
  })

  it('kills a detached claude with no state dir and our marker: the main session', () => {
    expect(reap({ 101: { env: { TMUX: TMUX_VALUE, MARVEEN_INSTALL_ROOT: ROOT } } }).reaped).toEqual([101])
  })

  it.each([
    ['a foreign state dir, even with our marker', { TMUX: TMUX_VALUE, MARVEEN_INSTALL_ROOT: ROOT, TELEGRAM_STATE_DIR: mainState(OTHER_ROOT) }],
    ['an empty state dir with our marker', { TMUX: TMUX_VALUE, MARVEEN_INSTALL_ROOT: ROOT, TELEGRAM_STATE_DIR: '' }],
    ['the marker of another install', { TMUX: TMUX_VALUE, MARVEEN_INSTALL_ROOT: OTHER_ROOT }],
    ['a marker that only starts like ours', { TMUX: TMUX_VALUE, MARVEEN_INSTALL_ROOT: `${ROOT}-copy` }],
    ['our marker on another socket', { TMUX: '/private/tmp/tmux-900/second,1,0', MARVEEN_INSTALL_ROOT: ROOT }],
    ['our marker and no TMUX', { MARVEEN_INSTALL_ROOT: ROOT }],
  ])('spares a claude with %s', (_label, env: Record<string, string>) => {
    expect(reap({ 101: { env } }).signals).toEqual([])
  })

  it('compares the marker with the real path of the install root', () => {
    const real = (p: string) => p.replace(/^\/tmp(\/|$)/, '/private/tmp$1')
    const identity = { TMUX: TMUX_VALUE, MARVEEN_INSTALL_ROOT: '/private/tmp/inst' }
    expect(judgeOwnership(identity, SOCKET, { kind: 'install', projectRoot: '/tmp/inst' }, real)).toBe('own')
  })

  it('does not take TMUX or a state dir from the command line for a variable', () => {
    const fake: Fake = { argv: `${CLAUDE} --note TMUX=${TMUX_VALUE} TELEGRAM_STATE_DIR=${agentState('agent-a')}`, env: {} }
    expect(reap({ 101: fake }).signals).toEqual([])
  })
})

describe('agent pollers: bot.pid and the env scan only nominate', () => {
  const AGENT_DIR = `${ROOT}/agents/agent-a`
  const POLLER: Fake = { argv: 'bun run start', env: OWN_AGENT.env! }

  it('reaps an orphan poller of ours', () => {
    const r = reapDeps({ 301: POLLER }, { pollers: [301] })
    expect(reapChannelOrphans('telegram', AGENT_DIR, r.deps).reaped).toEqual([301])
    expect(r.killed()).toEqual([301])
  })

  it('spares a reused bot.pid that now belongs to a foreign process', () => {
    const r = reapDeps({ 302: { argv: 'node server.js', env: { TMUX: TMUX_VALUE } }, 301: POLLER }, { botPid: 302, pollers: [301] })
    expect(reapChannelOrphans('telegram', AGENT_DIR, r.deps).reaped).toEqual([301])
    expect(r.killed()).toEqual([301])
  })

  it('spares a poller of the same checkout on another socket', () => {
    const other: Fake = { argv: 'bun run start', env: { TMUX: '/private/tmp/tmux-900/second,1,0', TELEGRAM_STATE_DIR: agentState('agent-a') } }
    const r = reapDeps({ 303: other }, { pollers: [303], botPid: 303 })
    expect(reapChannelOrphans('telegram', AGENT_DIR, r.deps).reaped).toEqual([])
    expect(r.signals).toEqual([])
  })

  it('the main marker counts for the main reaper only, not for an agent reaper', () => {
    const main: Fake = { argv: 'bun run start', env: { TMUX: TMUX_VALUE, MARVEEN_INSTALL_ROOT: ROOT } }
    const agent = reapDeps({ 306: main }, { botPid: 306 })
    expect(reapChannelOrphans('telegram', AGENT_DIR, agent.deps).reaped).toEqual([])
    expect(agent.signals).toEqual([])
    const own = reapDeps({ 306: main }, { botPid: 306 })
    expect(reapChannelOrphans('telegram', ROOT, own.deps).reaped).toEqual([306])
  })

  it('spares the poller of another agent of ours and a longer path the scan matched', () => {
    const r = reapDeps({
      304: { env: { TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: agentState('agent-b') } },
      305: { env: { TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: `${agentState('agent-a')}-old` } },
    }, { pollers: [304, 305] })
    expect(reapChannelOrphans('telegram', AGENT_DIR, r.deps).reaped).toEqual([])
    expect(r.signals).toEqual([])
  })
})

describe('reading the two values', () => {
  it('keeps a path with spaces whole and takes nothing else out of the environment', () => {
    const dir = '/srv/my installs/a b/.claude/channels/telegram'
    const found = parsePsEnv(`cmd --x HOME=/h TELEGRAM_STATE_DIR=${dir} TMUX=${TMUX_VALUE} API_TOKEN=${SECRET}\n`, 'cmd --x\n')
    expect(found).toEqual({ TELEGRAM_STATE_DIR: dir, TMUX: TMUX_VALUE })
  })

  it('a key that occurs twice is marked ambiguous, not dropped', () => {
    expect(parsePsEnv(`cmd NOTE=x TMUX=/a,1,0 TMUX=/b,1,0`, 'cmd')).toEqual({ TMUX: AMBIGUOUS })
    expect(parseEnviron(`TMUX=/a,1,0\0TMUX=/b,1,0\0TMUX=/c,1,0`)).toEqual({ TMUX: AMBIGUOUS })
  })

  it('a doubled state dir with our marker is unknown, from both parsers', () => {
    const entries = [`TMUX=${TMUX_VALUE}`, `MARVEEN_INSTALL_ROOT=${ROOT}`,
      `TELEGRAM_STATE_DIR=${mainState(OTHER_ROOT)}`, `TELEGRAM_STATE_DIR=${mainState()}`]
    for (const identity of [parseEnviron(entries.join('\0')), parsePsEnv(`cmd ${entries.join(' ')}`, 'cmd')]) {
      expect(judgeOwnership(identity, SOCKET, { kind: 'install', projectRoot: ROOT }, (p) => p)).toBe('unknown')
    }
  })

  it('no environment to read is undefined, not an empty one', () => {
    expect(parsePsEnv('cmd --x\n', 'cmd --x\n')).toBeUndefined()
    expect(parsePsEnv('other TMUX=/a', 'cmd')).toBeUndefined()
    expect(parsePsEnv('', '')).toBeUndefined()
  })

  it('Linux reads /proc/<pid>/environ, NUL separated', () => {
    const deps = ownershipDeps({ 401: { env: { TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: mainState(), API_TOKEN: SECRET } } }, { platform: 'linux' })
    expect(readProcessIdentity(401, deps)).toEqual({ TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: mainState() })
    expect(readProcessIdentity(402, deps)).toBeUndefined()
  })

  it('reads a real child process of this test (it ends on its own when its stdin closes)', async () => {
    const stateDir = '/srv/my installs/agents/agent-a/.claude/channels/telegram'
    const child = spawn(process.execPath, ['-e', 'process.stdin.on("end", () => {}).on("data", () => {}); process.stdout.write("up")'], {
      env: { TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: stateDir, API_TOKEN: SECRET }, stdio: ['pipe', 'pipe', 'ignore'],
    })
    await new Promise((resolve) => child.stdout.once('data', resolve))
    const found = readProcessIdentity(child.pid!)
    const ended = new Promise((resolve) => child.on('close', resolve))
    child.stdin.end()
    await ended
    expect(found).toEqual({ TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: stateDir })
  })

  it('asks the own server for its socket, also when no session is left', () => {
    const calls: string[][] = []
    const deps = { ...ownershipDeps({}), run: (file: string, args: string[]) => { calls.push([file, ...args]); return `${SOCKET}\n` } }
    expect(ownTmuxSocket('/fake/tmux', deps)).toBe(SOCKET)
    expect(calls).toEqual([['/fake/tmux', 'start-server', ';', 'display-message', '-p', '#{socket_path}']])
  })

  it('a socket directory that cannot be resolved is unknown', () => {
    const verdict = judgeOwnership({ TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: mainState() }, SOCKET, { kind: 'install', projectRoot: ROOT }, () => {
      throw new Error('ENOENT')
    })
    expect(verdict).toBe('unknown')
  })
})

describe('the shell path', () => {
  function cli(argv: string[], procs: Record<number, Fake>, socket?: string | null) {
    let out = ''
    let err = ''
    const code = runReapOwnCli(argv, { stdout: (t) => { out += t }, stderr: (t) => { err += t } }, ownershipDeps(procs, { socket }), ROOT)
    expect(out + err).not.toContain(SECRET)
    return { code, out, err }
  }
  const main = (env: Record<string, string>): Fake => ({ argv: 'bun run start', env })
  const procs = {
    501: main({ TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: mainState() }),
    502: main({ TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: mainState(OTHER_ROOT) }),
    503: main({ TMUX: '/private/tmp/tmux-900/second,1,0', TELEGRAM_STATE_DIR: mainState() }),
    504: main({ TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: agentState('agent-a') }),
    505: main({ TMUX: TMUX_VALUE }),
  }

  it('prints only the pids of the own main session', () => {
    const r = cli(['/fake/tmux', 'telegram', '501', '502', '503', '504', '505'], procs)
    expect(r).toMatchObject({ code: 0, out: '501\n' })
    expect(r.err).toBe('reap-own-cli: cannot tell whose process 505 is, not killing it\n')
  })

  it('prints a main poller that carries our marker and no state dir, not one of an agent or of another install', () => {
    const r = cli(['/fake/tmux', 'telegram', '511', '512', '513'], {
      511: main({ TMUX: TMUX_VALUE, MARVEEN_INSTALL_ROOT: ROOT }),
      512: main({ TMUX: TMUX_VALUE, MARVEEN_INSTALL_ROOT: ROOT, TELEGRAM_STATE_DIR: agentState('agent-a') }),
      513: main({ TMUX: TMUX_VALUE, MARVEEN_INSTALL_ROOT: OTHER_ROOT }),
    })
    expect(r.out).toBe('511\n')
    expect(r.err).toBe('')
  })

  it('given a foreign row it prints no pid', () => {
    expect(cli(['/fake/tmux', 'telegram', '502'], procs).out).toBe('')
  })

  it('prints nothing on bad arguments, a failed socket query or a pid that is no pid', () => {
    expect(cli(['/fake/tmux', '../telegram', '501'], procs)).toMatchObject({ code: 2, out: '' })
    expect(cli([], procs)).toMatchObject({ code: 2, out: '' })
    expect(cli(['/fake/tmux', 'telegram', '501'], procs, null).out).toBe('')
    expect(cli(['/fake/tmux', 'telegram', '1', '-501', 'x'], procs).out).toBe('')
  })

  it('runs as an entry point (a tmux that does not exist: nothing printed, nothing read)', () => {
    const repo = join(__dirname, '..', '..')
    const r = spawnSync(join(repo, 'node_modules', '.bin', 'tsx'), ['src/web/reap-own-cli.ts', '/nonexistent/tmux', 'telegram', '999999'],
      { cwd: repo, encoding: 'utf-8', timeout: 60_000 })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('cannot tell whose process 999999 is')
  }, 70_000)
})

// The two passes of scripts/channels.sh, run for real in bash with ps, kill and sleep replaced by recorders.
describe('channels.sh kills only what the ownership CLI returns', () => {
  const channelsSh = readFileSync(join(__dirname, '..', '..', 'scripts', 'channels.sh'), 'utf-8')
  const block = channelsSh.slice(channelsSh.indexOf('MAIN_CHAN_DIR="$INSTALL_DIR'), channelsSh.indexOf('# P1 FIX'))
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'reap-shell-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function run(opts: { cli?: string } = {}) {
    mkdirSync(join(dir, 'dist', 'web'), { recursive: true })
    if (opts.cli !== undefined) writeFileSync(join(dir, 'dist', 'web', 'reap-own-cli.js'), opts.cli)
    const rows = [
      `601 ?? S 0:01 bun TELEGRAM_STATE_DIR=${dir}/.claude/channels/telegram CLAUDE_PLUGIN_ROOT=/c/telegram`,
      '602 ?? S 0:01 bun CLAUDE_PLUGIN_ROOT=/c/telegram',
    ]
    writeFileSync(join(dir, 'ps.txt'), `${rows.join('\n')}\n`)
    const script = [
      `INSTALL_DIR='${dir}'`, "CHANNEL_PROVIDER='telegram'", "TMUX='/fake/tmux'",
      `fake_ps() { cat '${dir}/ps.txt'; }`, `fake_kill() { echo "$*" >> '${dir}/kill.log'; }`,
      block.replaceAll('/bin/ps', 'fake_ps').replaceAll('/bin/kill', 'fake_kill').replaceAll('/bin/sleep', ':'),
    ].join('\n')
    writeFileSync(join(dir, 'run.sh'), script)
    chmodSync(join(dir, 'run.sh'), 0o700)
    execFileSync('/bin/bash', [join(dir, 'run.sh')], { encoding: 'utf-8', stdio: 'pipe' })
    return existsSync(join(dir, 'kill.log')) ? readFileSync(join(dir, 'kill.log'), 'utf-8').trim().split('\n') : []
  }

  it('the block was found, and it has no other kill than the two passes', () => {
    expect(block).toContain('own_main_pids()')
    expect(block.match(/\/bin\/kill /g)).toHaveLength(4)
  })

  it('kills exactly the returned pids, in both passes', () => {
    // records its arguments and answers 602 only
    const cli = `require('fs').appendFileSync(${JSON.stringify('__LOG__')}, process.argv.slice(2).join(' ') + '\\n')
if (process.argv.includes('602')) process.stdout.write('602\\n')`
    const kills = run({ cli: cli.replace('__LOG__', join(dir, 'cli.log')) })
    expect(kills).toEqual(['-TERM 602', '-KILL 602'])
    expect(readFileSync(join(dir, 'cli.log'), 'utf-8').trim().split('\n')).toEqual(['/fake/tmux telegram 601', '/fake/tmux telegram 601 602'])
  })

  it.each([
    ['there is no build', undefined],
    ['the CLI returns nothing', ''],
    ['the CLI crashes', 'process.exit(1)'],
    ['the CLI prints something that is no pid', "process.stdout.write('-1 all\\nkill them\\n')"],
  ])('kills nothing when %s', (_label, cli) => {
    expect(run({ cli })).toEqual([])
  })
})
