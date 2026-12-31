// start.sh, stop.sh and auth.sh address the service units that EXIST: the installers name them after SERVICE_ID, an
// older install only has MAIN_AGENT_ID. The scripts run for real, in a throw-away install, with a PATH that holds
// ONLY the stub directory: the machine's own service manager and terminal multiplexer are not reachable by name.
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const REPO = join(__dirname, '..', '..')
const FILES = [
  'install-lang.sh',
  'product.json',
  'scripts/start.sh',
  'scripts/stop.sh',
  'scripts/auth.sh',
  'scripts/service-unit.sh',
  'scripts/launchd-unit.sh',
  'scripts/lib/portable.sh',
]
// Real tools the scripts need. Deliberately a closed list: anything that touches services is a stub below.
const TOOLS = ['bash', 'cat', 'grep', 'head', 'tail', 'cut', 'tr', 'sed', 'dirname', 'id', 'awk', 'mktemp', 'chmod', 'mv', 'mkdir', 'touch', 'rm']
const STUBBED = ['launchctl', 'systemctl', 'tmux', 'pidof', 'uname', 'sleep', 'claude']

let root: string
let home: string
let bin: string
let log: string

function stub(name: string, body: string): void {
  const file = join(bin, name)
  writeFileSync(file, `#!/bin/bash\n${body}\n`)
  chmodSync(file, 0o755)
}

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'unit-names-'))
  root = join(base, 'install')
  home = join(base, 'home')
  bin = join(base, 'bin')
  log = join(base, 'calls.log')
  for (const dir of [join(root, 'scripts', 'lib'), join(root, 'store'), home, bin]) mkdirSync(dir, { recursive: true })
  for (const f of FILES) copyFileSync(join(REPO, f), join(root, f))
  chmodSync(join(root, 'scripts', 'start.sh'), 0o755)
  chmodSync(join(root, 'scripts', 'stop.sh'), 0o755)
  writeFileSync(log, '')
  for (const tool of TOOLS) {
    const real = [`/bin/${tool}`, `/usr/bin/${tool}`].find((p) => existsSync(p))
    if (!real) throw new Error(`missing tool: ${tool}`)
    symlinkSync(real, join(bin, tool))
  }
  const record = (name: string) => `echo "${name} $*" >> "${log}"`
  stub('launchctl', `${record('launchctl')}\n[ "$1" = print ] && printf '\\tpid = 4242\\n'\nexit 0`)
  stub('systemctl', `${record('systemctl')}\nexit 0`)
  stub('tmux', `${record('tmux')}\nexit 0`)
  stub('pidof', 'exit 0')
  stub('uname', 'echo "${FAKE_OS:-Darwin}"')
  stub('sleep', 'exit 0')
  stub('claude', 'exit 0')
})

afterEach(() => {
  rmSync(join(root, '..'), { recursive: true, force: true })
})

const env = (os: string) => ({ PATH: bin, HOME: home, TMUX_TMPDIR: home, FAKE_OS: os })

function run(script: string, os: string, input?: string) {
  // Guard before every run: each stubbed command must resolve inside the stub directory.
  const resolved = execFileSync(join(bin, 'bash'), ['-c', `command -v ${STUBBED.join(' ')}`], { env: env(os), encoding: 'utf-8' })
  expect(resolved.trim().split('\n')).toEqual(STUBBED.map((s) => join(bin, s)))
  const r = spawnSync(join(bin, 'bash'), [join(root, 'scripts', script)], { env: env(os), input, encoding: 'utf-8', timeout: 30_000 })
  return { code: r.status, out: r.stdout, err: r.stderr, calls: readFileSync(log, 'utf-8').split('\n').filter(Boolean) }
}

function dotenv(lines: string[]): void {
  writeFileSync(join(root, '.env'), lines.join('\n') + '\n')
}

function installUnits(id: string, os: string): void {
  const dir = os === 'Darwin' ? join(home, 'Library', 'LaunchAgents') : join(home, '.config', 'systemd', 'user')
  mkdirSync(dir, { recursive: true })
  for (const svc of ['dashboard', 'channels']) {
    writeFileSync(join(dir, os === 'Darwin' ? `com.${id}.${svc}.plist` : `${id}-${svc}.service`), '')
  }
}

// The unit ids the service manager was asked to act on.
function addressed(calls: string[]): string[] {
  const ids = new Set<string>()
  for (const call of calls) {
    if (call.startsWith('tmux')) continue
    for (const m of call.matchAll(/(?:com\.|\s)([A-Za-z0-9_-]+?)[.-](?:dashboard|channels)\b/g)) ids.add(m[1]!)
  }
  return [...ids].sort()
}

const SPLIT = ['MAIN_AGENT_ID=agent-a', 'SERVICE_ID=svc-b']

describe.each(['Darwin', 'Linux'])('service unit names on %s', (os) => {
  it.each(['start.sh', 'stop.sh'])('%s addresses the SERVICE_ID units when they are installed', (script) => {
    dotenv(SPLIT)
    installUnits('svc-b', os)
    const r = run(script, os)
    expect(r.code).toBe(0)
    expect(addressed(r.calls)).toEqual(['svc-b'])
  })

  it.each(['start.sh', 'stop.sh'])('%s keeps the MAIN_AGENT_ID units when only those are installed', (script) => {
    dotenv(SPLIT)
    installUnits('agent-a', os)
    const r = run(script, os)
    expect(r.code).toBe(0)
    expect(addressed(r.calls)).toEqual(['agent-a'])
  })

  it('prefers SERVICE_ID when both sets are installed', () => {
    dotenv(SPLIT)
    installUnits('agent-a', os)
    installUnits('svc-b', os)
    expect(addressed(run('stop.sh', os).calls)).toEqual(['svc-b'])
  })

  it('reads a quoted SERVICE_ID the way the installer does', () => {
    dotenv(['MAIN_AGENT_ID=agent-a', 'SERVICE_ID="svc-b"'])
    installUnits('svc-b', os)
    expect(addressed(run('start.sh', os).calls)).toEqual(['svc-b'])
  })

  it('start.sh fails with a message and starts nothing when no unit is installed', () => {
    dotenv(SPLIT)
    const r = run('start.sh', os)
    expect(r.code).toBe(1)
    expect(r.err).toContain('Keresett azonosítók: svc-b agent-a')
    expect(r.out).not.toContain('✓')
    expect(addressed(r.calls)).toEqual([])
  })

  it('stop.sh still ends the channel session, then fails, when no unit is installed', () => {
    dotenv(SPLIT)
    const r = run('stop.sh', os)
    expect(r.code).toBe(1)
    expect(r.err).toContain('Keresett azonosítók: svc-b agent-a')
    expect(r.out).not.toContain('✓')
    expect(r.calls.filter((c) => c.startsWith('tmux'))).toEqual(['tmux kill-session -t agent-a-channels'])
  })

  it('never turns a value outside the identifier alphabet into a unit name', () => {
    dotenv(['MAIN_AGENT_ID=agent-a', 'SERVICE_ID=../x'])
    const r = run('start.sh', os)
    expect(r.code).toBe(1)
    expect(r.err).toContain('Keresett azonosítók: agent-a')
    expect(r.err).not.toContain('../x')
  })

  it('the channel session stays keyed by MAIN_AGENT_ID', () => {
    dotenv(SPLIT)
    installUnits('svc-b', os)
    expect(run('stop.sh', os).calls.filter((c) => c.startsWith('tmux'))).toEqual(['tmux kill-session -t agent-a-channels'])
  })
})

describe('a refused systemctl start on Linux', () => {
  // `status` still answers, so the script takes the systemd branch; only `start` is refused.
  beforeEach(() => {
    stub('systemctl', `echo "systemctl $*" >> "${log}"\n[ "$2" = start ] && exit 1\nexit 0`)
    dotenv(SPLIT)
    installUnits('agent-a', 'Linux')
  })

  it('start.sh exits with an error, names the units and prints no success line', () => {
    const r = run('start.sh', 'Linux')
    expect(r.calls).toContain('systemctl --user start agent-a-dashboard agent-a-channels')
    expect(r.code).toBe(1)
    expect(r.err).toContain('systemctl --user status agent-a-dashboard agent-a-channels')
    expect(r.out).not.toContain('✓')
  })

  it('auth.sh reports that the restart failed', () => {
    const r = run('auth.sh', 'Linux', '1\nfixture-token-value\n')
    expect(r.calls).toContain('systemctl --user start agent-a-dashboard agent-a-channels')
    expect(r.code).toBe(1)
    expect(r.out).toContain('ujrainditasa nem sikerult')
    expect(r.out).not.toContain('Szolgaltatasok ujrainditva')
  })
})

describe('auth.sh restart report', () => {
  const ANSWERS = '1\nfixture-token-value\n'

  it('names the installed units after a successful restart', () => {
    dotenv(SPLIT)
    installUnits('agent-a', 'Darwin')
    const r = run('auth.sh', 'Darwin', ANSWERS)
    expect(r.code).toBe(0)
    expect(r.out).toContain('Szolgaltatasok ujrainditva (agent-a-dashboard / agent-a-channels)')
    expect(addressed(r.calls)).toEqual(['agent-a'])
  })

  it('fails instead of claiming a restart when no unit is installed', () => {
    dotenv(SPLIT)
    const r = run('auth.sh', 'Darwin', ANSWERS)
    expect(r.code).toBe(1)
    expect(r.out).not.toContain('Kesz.')
    expect(r.out).toContain('ujrainditasa nem sikerult')
    expect(r.out).not.toContain('Szolgaltatasok ujrainditva')
    expect(r.err).toContain('Keresett azonosítók: svc-b agent-a')
  })
})
