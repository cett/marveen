// The first start of the main session. The newer folder-trust dialog ("Trust this folder?") starts on "No, exit", so one
// blind Enter quits the session: the startup guard has to move to the Yes line first, and /name (which ends in Enter) may
// only go into a prompt with nothing open. Also: the rapid-failure counter of the same script counts failures, not log
// lines. The REAL channels.sh runs in a throwaway install dir; the stub tmux is a small model of the dialog, in which Enter
// on "No, exit" kills the session.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stampProjectTrustForDir } from '../web/agent-process-config.js'

const ROOT = resolve(__dirname, '..', '..')

// NEW_ON_NO is the layout of the installed CLI (2.1.358) as captured; the others are variations of it.
const NEW_TITLE = ' Trust this folder?\n\n /srv/install\n\n Files here can run code without asking.\n\n'
const FOOTER = '\n enter to confirm · esc to cancel\n'
const NEW_ON_NO = `${NEW_TITLE} ❯ No, exit\n   Yes, I trust this folder\n${FOOTER}`
const NEW_ON_YES = `${NEW_TITLE}   No, exit\n ❯ Yes, I trust this folder\n${FOOTER}`
const FLIPPED_ON_NO = `${NEW_TITLE}   1. Yes, I trust this folder\n ❯ 2. No, exit\n${FOOTER}`
const FLIPPED_ON_YES = `${NEW_TITLE} ❯ 1. Yes, I trust this folder\n   2. No, exit\n${FOOTER}`
const OLD_DIALOG = '│ Do you trust the files in this folder?   │\n│ ❯ 1. Yes, proceed                        │\n│   2. No, exit                            │\n   Enter to confirm · Esc to exit\n'
const READY = '❯ \n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n'

let dir: string
let install: string
let bin: string
let log: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'channels-dialogs-'))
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

/** `panes[state]` is what capture-pane shows; `moves` maps "state:key" to the next state; "exited" = the session is gone. */
function run(panes: Record<string, string>, moves: Record<string, string> = {}, alive = 1) {
  for (const [state, text] of Object.entries(panes)) writeFileSync(join(dir, `pane-${state}`), text)
  writeFileSync(join(dir, 'state'), `${Object.keys(panes)[0] ?? 'blank'}\n`)
  const table = Object.entries(moves).map(([on, next]) => `      "${on}") state=${next} ;;`).join('\n')
  stub('tmux', [
    `echo "$*" >> "${log}"`,
    `state=$(cat "${dir}/state")`,
    'case "$1" in',
    `  capture-pane) [ "$state" != exited ] || exit 1; cat "${dir}/pane-$state" 2>/dev/null ;;`,
    '  send-keys)',
    '    shift 3',
    '    for key in "$@"; do',
    '      case "$state:$key" in',
    table,
    '        *) : ;;',
    '      esac',
    '    done',
    `    echo "$state" > "${dir}/state" ;;`,
    '  has-session)',
    '    [ "$state" != exited ] || exit 1',
    `    n=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${dir}/n"`,
    `    [ "$n" -le ${alive} ] || exit 1 ;;`,
    'esac',
    'exit 0',
  ].join('\n'))
  const r = spawnSync('bash', [join(install, 'scripts', 'channels.sh')], {
    encoding: 'utf-8',
    timeout: 60_000,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
  })
  const calls = existsSync(log) ? readFileSync(log, 'utf-8').split('\n') : []
  const keys = calls.filter((l) => l.startsWith('send-keys ')).map((l) => l.replace(/^send-keys -t \S+ /, ''))
  // without the plugin probe of the detached post-init shell, which types into a prompt with no question open
  const startup = keys.filter((k) => k !== 'Escape' && k !== '/mcp Enter')
  const log_ = join(install, 'store', 'channels-failures.log')
  return {
    calls, keys, startup, code: r.status, err: r.stderr ?? '',
    state: readFileSync(join(dir, 'state'), 'utf-8').trim(),
    failuresLog: existsSync(log_) ? readFileSync(log_, 'utf-8') : '',
  }
}

describe('channels.sh and the folder-trust dialog', () => {
  it('new wording, cursor on "No, exit": moves to Yes, confirms, then names the session', () => {
    const r = run(
      { no: NEW_ON_NO, yes: NEW_ON_YES, ready: READY },
      { 'no:Down': 'yes', 'yes:Up': 'no', 'no:Enter': 'exited', 'yes:Enter': 'ready' },
    )
    expect(r.state).toBe('ready')
    expect(r.startup).toEqual(['Down', 'Enter', '/name agent-a Enter'])
  })

  it('Yes listed above No: moves up', () => {
    const r = run(
      { no: FLIPPED_ON_NO, yes: FLIPPED_ON_YES, ready: READY },
      { 'no:Up': 'yes', 'no:Enter': 'exited', 'yes:Enter': 'ready' },
    )
    expect(r.state).toBe('ready')
    expect(r.startup).toEqual(['Up', 'Enter', '/name agent-a Enter'])
  })

  it('old wording: answered as before', () => {
    const r = run({ old: OLD_DIALOG, ready: READY }, { 'old:Enter': 'ready' })
    expect(r.state).toBe('ready')
    expect(r.startup).toEqual(['1 Enter', '/name agent-a Enter'])
  })

  it('no cursor to be seen: no keystroke at all, and no /name', () => {
    const r = run({ blindfold: `${NEW_TITLE}   No, exit\n   Yes, I trust this folder\n` })
    expect(r.keys).toEqual([])
    expect(r.err).toContain('/name not sent')
  })

  it('a question the guard does not know: neither /name nor the later plugin probe types into it', () => {
    const r = run(
      { other: 'Pick one\n ❯ No, exit\n   Continue\n Enter to confirm\n' },
      { 'other:Enter': 'exited', 'other:Escape': 'exited', 'other:/mcp': 'exited' },
    )
    expect(r.state).toBe('other')
    expect(r.keys).toEqual([])
    expect(r.err).toContain('/name not sent')
    expect(r.failuresLog).toContain('skipping the /mcp probe')
  })

  it('a lowercase "enter to confirm" is an open question too', () => {
    const r = run({ other: `Pick one\n ❯ Continue\n${FOOTER}` })
    expect(r.keys).toEqual([])
    expect(r.failuresLog).toContain('skipping the /mcp probe')
  })

  it('a screen that has not painted yet gets no /name', () => {
    const r = run({ blank: '' })
    expect(r.startup).toEqual([])
    expect(r.err).toContain('/name not sent')
  })

  it('stamps the trust of the install dir before the session starts', () => {
    mkdirSync(join(install, 'dist', 'web'), { recursive: true })
    writeFileSync(join(install, 'dist', 'web', 'agent-process-config.js'), '')
    stub('node', `echo "node $*" >> "${log}"`)
    const r = run({ ready: READY })
    const stamp = r.calls.findIndex((l) => l.includes('main-agent-trust.mjs'))
    expect(stamp).toBeGreaterThan(-1)
    expect(r.calls[stamp]).toMatch(new RegExp(`main-agent-trust\\.mjs ${dir}/\\.claude\\.json \\S*/install$`))
    expect(stamp).toBeLessThan(r.calls.findIndex((l) => l.startsWith('new-session')))
  })
})

describe('the trust stamp of the main session', () => {
  it('the helper asks for the folder trust only', () => {
    copyFileSync(join(ROOT, 'scripts', 'main-agent-trust.mjs'), join(install, 'scripts', 'main-agent-trust.mjs'))
    mkdirSync(join(install, 'dist', 'web'), { recursive: true })
    writeFileSync(join(install, 'package.json'), '{"type":"module"}')
    writeFileSync(
      join(install, 'dist', 'web', 'agent-process-config.js'),
      'export function stampProjectTrustForDir(...args) { process.stdout.write(JSON.stringify(args)) }\n',
    )
    const r = spawnSync(process.execPath, [join(install, 'scripts', 'main-agent-trust.mjs'), '/cfg/.claude.json', '/proj'], { encoding: 'utf-8' })
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual(['/cfg/.claude.json', '/proj', { externalImports: false }])
  })

  it('externalImports false writes the folder trust and no import consent', () => {
    const file = join(dir, '.claude.json')
    expect(stampProjectTrustForDir(file, install, { externalImports: false })).toBe(true)
    const text = readFileSync(file, 'utf-8')
    expect(text).toContain('"hasTrustDialogAccepted": true')
    expect(text).not.toContain('hasClaudeMdExternalIncludesApproved')
  })
})

describe('the rapid-failure counter', () => {
  const failures = () => join(install, 'store', 'channels-failures.log')
  const noise = Array.from({ length: 20 }, (_, i) => `diagnostic line ${i}`).join('\n') + '\n'

  it('one quick exit is one failure, however long the log is', () => {
    mkdirSync(join(install, 'store'), { recursive: true })
    writeFileSync(failures(), noise)
    const r = run({ ready: READY }, {}, 0)
    expect(r.code).toBe(1)
    expect(r.err).not.toContain('rapid failures')
  })

  it('the third quick exit backs off, and says three', () => {
    mkdirSync(join(install, 'store'), { recursive: true })
    const earlier = '2027-01-01 10:00:00 rapid-exit after 1s\n'
    writeFileSync(failures(), noise + earlier + earlier)
    const r = run({ ready: READY }, {}, 0)
    expect(r.err).toContain('3 rapid failures. Waiting 60s.')
  })
})
