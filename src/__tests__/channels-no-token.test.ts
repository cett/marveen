// channels.sh on a first install without a bot token (marker store/.no-channel): the main agent gets a session with no
// --channels plugin, the plugin watchdog does not run, and a token added later restarts it with the channel. Without the
// marker (an existing install) the channel stays on even when no token is found. The REAL script runs in a throwaway install
// dir against a stub tmux and claude; its PATH line is narrowed to the stubs and /usr/bin:/bin, so no real tmux server can
// be reached.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(__dirname, '..', '..')

let dir: string
let install: string
let bin: string
let log: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'channels-no-token-'))
  install = join(dir, 'install')
  bin = join(dir, 'bin')
  log = join(dir, 'tmux.log')
  mkdirSync(join(install, 'scripts'), { recursive: true })
  mkdirSync(bin)
  copyFileSync(join(ROOT, 'scripts', 'channel-token.sh'), join(install, 'scripts', 'channel-token.sh'))
  const script = readFileSync(join(ROOT, 'scripts', 'channels.sh'), 'utf-8')
  const pathLine = /^export PATH="\/opt\/homebrew\/bin.*$/m
  expect(script).toMatch(pathLine)
  writeFileSync(join(install, 'scripts', 'channels.sh'), script.replace(pathLine, `export PATH="${bin}:/usr/bin:/bin"`))
  writeFileSync(join(install, '.env'), 'MAIN_AGENT_ID=agent-a\n')
  stub('claude', 'exit 0')
  stub('sleep', 'exit 0')
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function stub(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}

/** has-session answers yes `alive` times per run of the script; `onSecond` runs at the second answer. */
function run(alive: number, onSecond = ':'): { launches: string[]; calls: string; code: number | null; err: string } {
  stub('tmux', [
    `echo "$*" >> "${log}"`,
    'case "$1" in',
    '  has-session)',
    `    n=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${dir}/n"`,
    `    [ "$n" = 2 ] && { ${onSecond}; }`,
    `    [ "$n" -le ${alive} ] || exit 1 ;;`,
    'esac',
    'exit 0',
  ].join('\n'))
  const r = spawnSync('bash', [join(install, 'scripts', 'channels.sh')], {
    encoding: 'utf-8',
    timeout: 60_000,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
  })
  const calls = existsSync(log) ? readFileSync(log, 'utf-8') : ''
  return { launches: calls.split('\n').filter((l) => l.startsWith('new-session')), calls, code: r.status, err: r.stderr ?? '' }
}

const marker = () => join(install, 'store', '.no-channel')
/** What the installer leaves behind after a first install without a token. */
function mark(): void {
  mkdirSync(join(install, 'store'), { recursive: true })
  writeFileSync(marker(), '')
}

describe('channels.sh without a bot token', () => {
  it('an existing install (no marker) keeps --channels although no token is found', () => {
    const r = run(1)
    expect(r.launches).toHaveLength(1)
    expect(r.launches[0]).toContain('--channels plugin:telegram@claude-plugins-official')
    expect(r.err).not.toContain('no telegram bot token')
  })

  it('a token seen at start removes a left-over marker for good', () => {
    mark()
    const tokenDir = join(dir, '.claude', 'channels', 'telegram')
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(join(tokenDir, '.env'), 'TELEGRAM_BOT_TOKEN=fixture-value\n')
    const r = run(1)
    expect(r.launches[0]).toContain('--channels')
    expect(existsSync(marker())).toBe(false)
  })

  it('starts the main session without --channels and says why', () => {
    mark()
    const r = run(2)
    expect(r.launches).toHaveLength(1)
    expect(r.launches[0]).toContain('-s agent-a-channels')
    expect(r.launches[0]).toContain('--dangerously-skip-permissions')
    expect(r.launches[0]).not.toContain('--channels')
    expect(r.err).toContain('no telegram bot token')
    // no plugin, so nothing goes looking for it in /mcp
    expect(r.calls).not.toContain('/mcp')
  })

  it('keeps the keep-alive file fresh while it waits', () => {
    mark()
    run(3)
    expect(statSync(join(install, 'store', '.channel-keepalive')).mtimeMs).toBeGreaterThan(Date.now() - 60_000)
  })

  it('a token added later restarts the session with the channel', () => {
    mark()
    const tokenDir = join(dir, '.claude', 'channels', 'telegram')
    const r = run(3, `mkdir -p "${tokenDir}"; echo TELEGRAM_BOT_TOKEN=fixture-value > "${tokenDir}/.env"`)
    expect(r.launches).toHaveLength(2)
    expect(r.launches[0]).not.toContain('--channels')
    expect(r.launches[1]).toContain('--channels plugin:telegram@claude-plugins-official')
    expect(r.err).toContain('token appeared')
    expect(r.err).not.toContain('fixture-value')
    expect(existsSync(marker())).toBe(false)
  })

  it('with a token the launch is what it was', () => {
    const tokenDir = join(dir, '.claude', 'channels', 'telegram')
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(join(tokenDir, '.env'), 'TELEGRAM_BOT_TOKEN=fixture-value\n')
    const r = run(1)
    expect(r.launches).toHaveLength(1)
    expect(r.launches[0]).toContain('--channels plugin:telegram@claude-plugins-official')
    expect(r.err).not.toContain('no telegram bot token')
  })
})
