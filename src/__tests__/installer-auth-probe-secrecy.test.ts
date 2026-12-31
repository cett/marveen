// The installers' service-side auth probe and the macOS token steps: the credential reaches claude's environment and
// nothing else. The blocks are cut out of the real installers and run with a fake token, a stub claude and a stub `env`
// that records its own command line, both untraced and under `bash -x`.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..')
const LANG = join(ROOT, 'install-lang.sh')
const source = (f: string) => readFileSync(join(ROOT, f), 'utf-8')
const TOKEN = 'sk-ant-oat01-' + 'fixture0'.repeat(6)
const API_KEY = 'sk-ant-api03-' + 'fixture1'.repeat(6)

// From the line `from` starts to the end of the line `to` starts (searched after `from`).
function slice(src: string, from: string, to: string): string {
  const start = src.indexOf(from)
  if (start < 0) throw new Error(`not found: ${from}`)
  const end = src.indexOf(to, start + from.length)
  if (end < 0) throw new Error(`not found: ${to}`)
  const eol = src.indexOf('\n', end + to.length - 1)
  return src.slice(start, eol)
}

const probeBlock = (file: string) => slice(source(file), 'INSTALL_AUTH_STATE="BROKEN"\n', '\ncase "$INSTALL_AUTH_STATE" in').replace(/\ncase "\$INSTALL_AUTH_STATE" in$/, '')

let dir: string
let bin: string
let seen: string

function stub(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'auth-probe-'))
  bin = join(dir, 'bin')
  seen = join(dir, 'seen')
  for (const d of [bin, seen, join(dir, 'install', 'store'), join(dir, 'home')]) mkdirSync(d, { recursive: true })
  // `env` logs its argv (what the process list would show), then does the real thing.
  stub('env', `printf '%s\\n' "$*" >> "${seen}/env.argv"\nexec /usr/bin/env "$@"`)
  // claude logs its argv, its environment and the parent command lines; the answer is configurable.
  stub('claude', [
    `printf '%s\\n' "$*" >> "${seen}/claude.argv"`,
    `/usr/bin/env >> "${seen}/claude.env"`,
    `ps -o args= -p $$ -p $PPID >> "${seen}/ps" 2>/dev/null`,
    `if [ -f "${seen}/reject" ]; then echo "401 unauthorized"; exit 1; fi`,
    'echo pong',
  ].join('\n'))
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

const read = (name: string) => (existsSync(join(seen, name)) ? readFileSync(join(seen, name), 'utf-8') : '')

function run(script: string, opts: { trace: boolean; input?: string; env?: Record<string, string> }) {
  const prelude = [
    'set -euo pipefail',
    `source "${LANG}"`,
    `INSTALL_DIR="${join(dir, 'install')}"`,
    'ok() { echo "ok $*"; }',
    'warn() { echo "warn $*"; }',
    'service_auth_present() { return 0; }',
  ].join('\n')
  const full = `${prelude}\n${opts.trace ? 'set -x' : ''}\n${script}\n`
  const r = spawnSync('bash', ['-c', full], {
    encoding: 'utf-8',
    input: opts.input,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: join(dir, 'home'), ...opts.env },
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

describe.each(['install-macos.sh', 'install-linux.sh'])('%s -- service auth probe', (file) => {
  describe.each([
    ['CLAUDE_CODE_OAUTH_TOKEN', TOKEN],
    ['ANTHROPIC_API_KEY', API_KEY],
  ])('with %s', (key, secret) => {
    it.each([false, true])('hands it to claude by environment only (bash -x: %s)', (trace) => {
      writeFileSync(join(dir, 'install', '.env'), `${key}=${secret}\n`)
      const r = run(`${probeBlock(file)}\necho "STATE=$INSTALL_AUTH_STATE"\ncase $- in *x*) echo TRACE_ON ;; esac`, {
        trace,
        env: { OPERATOR_VARIABLE: 'from-the-installer-shell' },
      })

      expect(r.code, r.err).toBe(0)
      expect(r.out).toContain('STATE=OK')
      expect(read('claude.env')).toContain(`${key}=${secret}\n`)
      expect(read('claude.env')).toContain('CLAUDE_CONFIG_DIR=')
      expect(read('claude.env')).not.toContain('OPERATOR_VARIABLE')
      expect(read('claude.argv')).toBe('--print ping\n')
      expect(read('env.argv')).toContain('CLAUDE_CONFIG_DIR=')
      expect(read('ps')).toContain('--print ping') // the process-list snapshot is not empty
      for (const visible of [read('env.argv'), read('claude.argv'), read('ps'), r.out, r.err]) expect(visible).not.toContain(secret)
      expect(r.out.includes('TRACE_ON')).toBe(trace)
    })
  })

  it('a rejected credential is BROKEN, and the installer goes on', () => {
    writeFileSync(join(dir, 'install', '.env'), `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`)
    writeFileSync(join(seen, 'reject'), '')
    const r = run(`${probeBlock(file)}\necho "STATE=$INSTALL_AUTH_STATE"`, { trace: false })
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain('STATE=BROKEN')
  })
})

describe('install-macos.sh -- the typed setup token under bash -x', () => {
  const MACOS = source('install-macos.sh')

  it('the prompt block does not trace it', () => {
    const block = slice(MACOS, '  read -rsp "  OAuth token: " MACOS_OAUTH_TOKEN_INPUT', '\nfi\n')
    const r = run(`BOLD= BLUE= DIM= NC=\nif true; then\n${block}\necho "LEN=\${#MACOS_OAUTH_TOKEN_INPUT}"`, { trace: true, input: `${TOKEN}\n` })
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain(`LEN=${TOKEN.length}`)
    expect(r.out + r.err).not.toContain(TOKEN)
  })

  it('the save block stores it without tracing it', () => {
    const block = slice(MACOS, '_env_quiet_begin  # the token passes through printf and grep', '\n_env_quiet_end')
    const r = run(block, { trace: true, env: { MACOS_OAUTH_TOKEN_INPUT: TOKEN } })
    expect(r.code, r.err).toBe(0)
    expect(readFileSync(join(dir, 'install', '.env'), 'utf-8')).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`)
    expect(readFileSync(join(dir, 'install', 'store', '.claude-oauth-token'), 'utf-8')).toBe(TOKEN)
    expect(r.out + r.err).not.toContain(TOKEN)
  })
})

// A typed credential on a real terminal. A pipe never echoes, so each prompt line (and the line after it) runs on a
// pseudo terminal: the driver types the value once the prompt is out and the terminal echo is off. A prompt that leaves
// the echo on is still fed after a second, and the value then shows in the output.
const PTY_DRIVER = `
import os, select, subprocess, sys, termios, time
script, prompt, typed = sys.argv[1], sys.argv[2].encode(), sys.stdin.read()
master, slave = os.openpty()
child = subprocess.Popen(['bash', '-c', script], stdin=slave, stdout=slave, stderr=slave)
out = b''
def pump(wait):
    global out
    if not select.select([master], [], [], wait)[0]:
        return False
    out += os.read(master, 4096)
    return True
deadline = time.time() + 10
while prompt not in out and time.time() < deadline:
    pump(0.05)
limit = time.time() + 1
while termios.tcgetattr(slave)[3] & termios.ECHO and time.time() < limit:
    time.sleep(0.01)
os.write(master, (typed + '\\n').encode())
while child.poll() is None and time.time() < deadline:
    pump(0.05)
while pump(0.1):
    pass
if child.poll() is None:
    child.kill()
    sys.exit('timeout')
sys.stdout.write(out.decode('utf-8', 'replace'))
sys.exit(child.returncode)
`

// [file, variable, how often the variable is prompted for in that file]
const SECRET_PROMPTS: [string, string, number][] = [
  ['install-macos.sh', 'MACOS_OAUTH_TOKEN_INPUT', 1],
  ['install-macos.sh', 'BOT_TOKEN', 1],
  ['install-macos.sh', 'DISCORD_BOT_TOKEN', 1],
  ['install-macos.sh', 'SLACK_BOT_TOKEN', 1],
  ['install-macos.sh', 'SLACK_APP_TOKEN', 1],
  ['install-linux.sh', 'ANTHROPIC_API_KEY_INPUT', 1],
  ['install-linux.sh', 'OAUTH_TOKEN_INPUT', 1],
  ['install-linux.sh', 'BOT_TOKEN', 1],
  ['install-linux.sh', 'DISCORD_BOT_TOKEN', 1],
  ['install-linux.sh', 'SLACK_BOT_TOKEN', 1],
  ['install-linux.sh', 'SLACK_APP_TOKEN', 1],
  ['scripts/auth.sh', 'AUTH_VAL', 2],
]

it.each(SECRET_PROMPTS)('%s: the value typed into %s does not show on the terminal', (file, name, count) => {
  const prompts = source(file).match(new RegExp(`^[ \\t]*read [^\\n]* ${name}\\n[^\\n]*$`, 'gm')) ?? []
  expect(prompts).toHaveLength(count)
  for (const lines of prompts) {
    // The prompt text is a fixed marker: the real one may come from the language table or hold parentheses.
    const script = `set -euo pipefail\n${lines.replace(/(read -[a-z]+ )"[^"]*"/, '$1"ASK "')}\necho "LEN=\${#${name}}"`
    const r = spawnSync('python3', ['-c', PTY_DRIVER, script, 'ASK '], {
      encoding: 'utf-8',
      input: TOKEN,
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: join(dir, 'home') },
      timeout: 30_000,
    })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toContain(TOKEN)
    // the value arrived, and the next output starts on its own line
    expect(r.stdout.replaceAll('\r', '')).toContain(`ASK \nLEN=${TOKEN.length}\n`)
  }
})
