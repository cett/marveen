// The installers' configuration keys on a re-run (install-lang.sh and both installers): a spaced "KEY = value" line is the
// same key as "KEY=value"; WEB_PORT keeps the .env's own port unless --port or the env var says otherwise; SERVICE_ID and
// BRAND_NAME that the .env already has are read into the variables the installers use; the Claude auth values are traced
// off under DEBUG=1. Shell functions run in a disposable install dir; no installer is run as a whole.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(__dirname, '..', '..')
const LANG = join(ROOT, 'install-lang.sh')
const INSTALLERS = ['install-macos.sh', 'install-linux.sh']
let dir: string
let installDir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'installer-config-keys-'))
  installDir = join(dir, 'install')
  mkdirSync(installDir, { recursive: true })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function runShell(body: string, vars: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('bash', ['-c', `set -e\nsource '${LANG}'\n${body}`], {
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, INSTALL_DIR: installDir, MARVEEN_LANG: 'en', ...vars },
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}
const envPath = (): string => join(installDir, '.env')

describe('a spaced KEY line is the same key on both sides', () => {
  it('env_merge_key replaces "KEY = value" in place, so the app and the installer read one value', () => {
    writeFileSync(envPath(), 'OWNER_NAME=x\nSERVICE_ID = old-service\nLAST=1\n')
    const r = runShell('env_merge_key SERVICE_ID new-service')
    expect(r.status, r.stderr).toBe(0)
    const text = readFileSync(envPath(), 'utf-8')
    expect(text.match(/SERVICE_ID/g)?.length).toBe(1)
    expect(text).toMatch(/^SERVICE_ID=new-service$/m)
    expect(text.indexOf('OWNER_NAME=x')).toBeLessThan(text.indexOf('SERVICE_ID='))
    expect(text).toContain('LAST=1')
  })

  it('the value read back for a spaced line is the one the merge then keeps (env_keep_existing)', () => {
    writeFileSync(envPath(), 'BRAND_NAME =  Kezi Marka  \n')
    const r = runShell('env_keep_existing BRAND_NAME computed; printf "%s" "$(env_bare_value BRAND_NAME "$INSTALL_DIR/.env")"')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('Kezi Marka')
    expect(readFileSync(envPath(), 'utf-8')).toMatch(/^BRAND_NAME =  Kezi Marka  $/m)
  })
})

describe('WEB_PORT: --port or env var, then the .env value, then 3420', () => {
  it('no explicit value and no .env value: 3420', () => {
    const r = runShell('web_port_for "" "$INSTALL_DIR/.env"')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('3420')
  })

  it('a re-run keeps the .env custom port (the old default line overwrote it)', () => {
    writeFileSync(envPath(), 'WEB_PORT=5555\n')
    const r = runShell('web_port_for "" "$INSTALL_DIR/.env"')
    expect(r.stdout).toBe('5555')
  })

  it('an explicit value (--port / env var) wins over the .env value', () => {
    writeFileSync(envPath(), 'WEB_PORT=5555\n')
    const r = runShell('web_port_for "4000" "$INSTALL_DIR/.env"')
    expect(r.stdout).toBe('4000')
  })

  for (const bad of ['0', '65536', 'abc', '70000', '-1']) {
    it(`refuses ${bad} with a message and no default (exit non-zero)`, () => {
      const r = runShell('web_port_for "$BAD" "$INSTALL_DIR/.env"', { BAD: bad })
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain('port number between 1 and 65535')
      expect(r.stdout).toBe('')
    })
  }

  it('both installers resolve WEB_PORT with web_port_for and no longer default it before the .env is read', () => {
    for (const f of INSTALLERS) {
      const src = readFileSync(join(ROOT, f), 'utf-8')
      expect(src, f).toMatch(/^WEB_PORT="\$\(web_port_for "\$\{WEB_PORT:-\}" "\$INSTALL_DIR\/\.env"\)" \|\| exit 1$/m)
      expect(src, f).not.toMatch(/^WEB_PORT="\$\{WEB_PORT:-3420\}"$/m)
    }
  })
})

describe('SERVICE_ID and BRAND_NAME: the kept value is the one the units are named with', () => {
  it('a kept SERVICE_ID is read into the variable (service_id_for), so the units match the .env', () => {
    writeFileSync(envPath(), 'SERVICE_ID=kept-service\n')
    const r = runShell('service_id_for "computed" "$INSTALL_DIR/.env"')
    expect(r.stdout).toBe('kept-service')
  })

  it('a SERVICE_ID with a character outside the identifier alphabet is refused, not rewritten', () => {
    writeFileSync(envPath(), 'SERVICE_ID=bad/name\n')
    const r = runShell('service_id_for "computed" "$INSTALL_DIR/.env" || echo REFUSED')
    expect(r.stdout).toContain('REFUSED')
  })

  it('a kept BRAND_NAME that fails the bot-name check is refused', () => {
    writeFileSync(envPath(), 'BRAND_NAME=bad"name\n')
    const r = runShell('brand_name_for "computed" "$INSTALL_DIR/.env" || echo REFUSED')
    expect(r.stdout).toContain('REFUSED')
  })

  it('both installers assign the kept values into the variables and refuse an invalid one', () => {
    for (const f of INSTALLERS) {
      const src = readFileSync(join(ROOT, f), 'utf-8')
      expect(src, f).toMatch(/^BRAND_NAME="\$\(brand_name_for "\$BOT_NAME" "\$INSTALL_DIR\/\.env"\)" \|\| fail "\$\(_t brand_name_invalid\)"$/m)
      expect(src, f).toMatch(/^SERVICE_ID="\$\(service_id_for "\$MAIN_AGENT_ID" "\$INSTALL_DIR\/\.env"\)" \|\| fail "\$\(_t service_id_invalid\)"$/m)
    }
  })
})

describe('DEBUG=1 (xtrace): the Claude auth values are not traced', () => {
  it('the Linux installer brackets each auth assignment with the quiet pair', () => {
    const src = readFileSync(join(ROOT, 'install-linux.sh'), 'utf-8')
    for (const marker of ['CLAUDE_AUTH_ENV_LINE="ANTHROPIC_API_KEY=', 'CLAUDE_AUTH_ENV_LINE="CLAUDE_CODE_OAUTH_TOKEN=']) {
      const at = src.indexOf(marker)
      expect(at, marker).toBeGreaterThan(-1)
      const begin = src.lastIndexOf('_env_quiet_begin', at)
      const end = src.indexOf('_env_quiet_end', at)
      expect(begin, marker).toBeGreaterThan(src.lastIndexOf('read -p', at))
      expect(end, marker).toBeGreaterThan(at)
      expect(end - at, marker).toBeLessThan(200)
    }
  })

  it('the OAuth token store step is bracketed too (printf and grep see the token)', () => {
    const src = readFileSync(join(ROOT, 'install-linux.sh'), 'utf-8')
    const at = src.indexOf('store/.claude-oauth-token")')
    expect(at).toBeGreaterThan(-1)
    expect(src.lastIndexOf('_env_quiet_begin', at)).toBeGreaterThan(src.lastIndexOf('fi', src.lastIndexOf('_env_quiet_begin', at) - 1) - 1)
    expect(src.indexOf('_env_quiet_end', at)).toBeGreaterThan(at)
  })

  it('a value passed through the quiet pair leaves xtrace as it was (a runtime cell)', () => {
    const r = spawnSync('bash', ['-c', `set -x\nsource '${LANG}'\nwriteval() { _env_quiet_begin; X=1; _env_quiet_end; }\nwriteval\nprintf 'after\\n'`], {
      encoding: 'utf-8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, INSTALL_DIR: installDir },
    })
    expect(r.stdout).toContain('after')
    expect(r.stderr).toContain('printf')
  })
})

// Runtime cells for the secret-bearing blocks of install-linux.sh. Each block is cut out of the installer by its markers and
// run in bash with a stub ok/warn and a stub claude on PATH; the whole installer is never run. The fake key and token are
// test fixtures: they only ever go to the disposable install dir.
// NOT RUN here: the token store step (store/.claude-oauth-token). Its shape check needs an sk-ant-oat01 fixture, which the
// secret gate blocks, and the gate list is not changed for it. Its quiet pair is checked only by the structural cell above.
const LINUX = join(ROOT, 'install-linux.sh')
const FAKE_KEY = 'FAKEAPIKEY-0123456789abcdef'
const FAKE_TOKEN = 'FAKEOAUTHTOKEN-0123456789abcdef'

function functionBody(src: string, name: string): string {
  const a = src.indexOf(`${name}() {`)
  expect(a, name).toBeGreaterThan(-1)
  const b = src.indexOf('\n}\n', a)
  expect(b, name).toBeGreaterThan(a)
  return src.slice(a, b + 3)
}
function block(src: string, from: string, to: string): string {
  const a = src.indexOf(from)
  expect(a, from).toBeGreaterThan(-1)
  const b = src.indexOf(to, a)
  expect(b, to).toBeGreaterThan(a)
  return src.slice(a, b + to.length)
}

function runInstallerBlock(name: string, body: string, opts: { xtrace: boolean; input?: string; vars?: string[] }) {
  mkdirSync(join(dir, 'bin'), { recursive: true })
  writeFileSync(join(dir, 'bin', 'claude'), '#!/bin/sh\necho pong\n', { mode: 0o755 })
  writeFileSync(join(dir, '.bashrc'), '')
  const file = join(dir, `${name}.sh`)
  writeFileSync(file, [
    'set -e',
    `source '${LANG}'`,
    'DIM= NC= ORANGE= BLUE= BOLD= GREEN=',
    'ok() { echo "  ok $*"; }',
    'warn() { echo "  warn $*"; }',
    ...(opts.vars ?? []),
    opts.xtrace ? 'set -x' : '',
    body,
    "printf 'END\\n'",
  ].join('\n'))
  return spawnSync('bash', [file], {
    encoding: 'utf-8',
    input: opts.input ?? '',
    env: { PATH: `${dir}/bin:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: dir, INSTALL_DIR: installDir },
  })
}

describe('install-linux.sh: no secret value reaches the output (DEBUG=1 traces every command)', () => {
  const src = readFileSync(LINUX, 'utf-8')
  const keyBlock = () => block(src, 'read -rsp "  ANTHROPIC_API_KEY', 'warn "API key nem lett megadva, kihagyas."\n    fi\n')
  const tokenBlock = () => block(src, 'read -rsp "  OAuth token: "', 'warn "Token nem lett megadva, kihagyas."\n    fi\n')
  const probeBlock = () => block(src, 'INSTALL_AUTH_STATE="BROKEN"\n_env_quiet_begin', 'unset _svc_token _svc_apikey\n_env_quiet_end')
  // the control: the same block with the quiet pair removed must leak, or the cell below proves nothing
  const unquiet = (s: string) => s.replace(/^.*_env_quiet_(begin|end).*$/gm, ':')

  it('ensure_in_rc writes the line into the rc file but warns only the marker', () => {
    const r = runInstallerBlock('rc-line', `${functionBody(src, 'ensure_in_rc')}\nensure_in_rc 'ANTHROPIC_API_KEY' 'export ANTHROPIC_API_KEY="${FAKE_KEY}"'`, { xtrace: false })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('RC frissitve (.bashrc): ANTHROPIC_API_KEY')
    expect(r.stdout + r.stderr).not.toContain(FAKE_KEY)
    expect(readFileSync(join(dir, '.bashrc'), 'utf-8')).toContain(FAKE_KEY)
  })

  it('DEBUG=1: the API key prompt, its rc line and the .env assignment print no key value', () => {
    const r = runInstallerBlock('key-prompt', `${functionBody(src, 'ensure_in_rc')}\n${keyBlock()}`,
      { xtrace: true, input: `${FAKE_KEY}\n` })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).toContain('+ _env_quiet_begin')
    expect(r.stdout).toContain('ANTHROPIC_API_KEY beallitva')
    expect(r.stdout + r.stderr).not.toContain(FAKE_KEY)
    expect(readFileSync(join(dir, '.bashrc'), 'utf-8')).toContain(FAKE_KEY)
  })

  it('control: the API key prompt without the quiet pair does leak the key under DEBUG=1', () => {
    const r = runInstallerBlock('key-prompt-control', `${functionBody(src, 'ensure_in_rc')}\n${unquiet(keyBlock())}`,
      { xtrace: true, input: `${FAKE_KEY}\n` })
    expect(r.stderr).toContain(FAKE_KEY)
  })

  it('DEBUG=1: the OAuth token prompt, its rc line and the claude auth check print no token value', () => {
    const r = runInstallerBlock('token-prompt', `${functionBody(src, 'ensure_in_rc')}\n${tokenBlock()}`,
      { xtrace: true, input: `${FAKE_TOKEN}\n` })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('OAuth token elfogadva')
    expect(r.stdout + r.stderr).not.toContain(FAKE_TOKEN)
    expect(readFileSync(join(dir, '.bashrc'), 'utf-8')).toContain(FAKE_TOKEN)
  })

  it('control: the OAuth token prompt without the quiet pair does leak the token under DEBUG=1', () => {
    const r = runInstallerBlock('token-prompt-control', `${functionBody(src, 'ensure_in_rc')}\n${unquiet(tokenBlock())}`,
      { xtrace: true, input: `${FAKE_TOKEN}\n` })
    expect(r.stderr).toContain(FAKE_TOKEN)
  })

  it('DEBUG=1: the auth probe reads the stored credentials and prints no value; it still reports OK', () => {
    mkdirSync(join(installDir, 'store'), { recursive: true })
    writeFileSync(join(installDir, 'store', '.claude-oauth-token'), FAKE_TOKEN)
    writeFileSync(join(installDir, '.env'), `ANTHROPIC_API_KEY=${FAKE_KEY}\n`)
    const r = runInstallerBlock('probe', `${functionBody(src, 'service_auth_present')}\n${probeBlock()}\nprintf 'STATE=%s\\n' "$INSTALL_AUTH_STATE"`,
      { xtrace: true, vars: [`INSTALL_DIR='${installDir}'`] })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('STATE=OK')
    expect(r.stdout + r.stderr).not.toContain(FAKE_TOKEN)
    expect(r.stdout + r.stderr).not.toContain(FAKE_KEY)
  })

  it('control: the auth probe without the quiet pair does leak the token under DEBUG=1', () => {
    mkdirSync(join(installDir, 'store'), { recursive: true })
    writeFileSync(join(installDir, 'store', '.claude-oauth-token'), FAKE_TOKEN)
    writeFileSync(join(installDir, '.env'), `ANTHROPIC_API_KEY=${FAKE_KEY}\n`)
    const r = runInstallerBlock('probe-control', `${functionBody(src, 'service_auth_present')}\n${unquiet(probeBlock())}`,
      { xtrace: true, vars: [`INSTALL_DIR='${installDir}'`] })
    expect(r.stderr).toContain(FAKE_TOKEN)
  })
})

describe('OWNER_NAME on a re-run: an empty answer keeps the name (installer_write_env, shared by both installers)', () => {
  // installer_write_env is the one .env writer of both installers (install-macos.sh and install-linux.sh call it)
  const writeEnv = (owner: string) => [
    'CHANNEL_PROVIDER=telegram', 'BOT_NAME=Bot', 'BRAND_NAME=Brand', 'MAIN_AGENT_ID=main', 'SERVICE_ID=svc', 'WEB_PORT=3420', 'CHAT_ID=0',
    `OWNER_NAME='${owner}'`, 'installer_write_env',
  ].join('\n')

  it('an empty answer keeps the OWNER_NAME the .env already has', () => {
    writeFileSync(envPath(), 'OWNER_NAME=Kept Name\nLAST=1\n')
    const r = runShell(writeEnv(''))
    expect(r.status, r.stderr).toBe(0)
    const text = readFileSync(envPath(), 'utf-8')
    expect(text).toMatch(/^OWNER_NAME=Kept Name$/m)
    expect(text.match(/OWNER_NAME/g)?.length).toBe(1)
  })

  it('a non-empty answer replaces it, in place', () => {
    writeFileSync(envPath(), 'OWNER_NAME=Old Name\nLAST=1\n')
    const r = runShell(writeEnv('New Name'))
    expect(r.status, r.stderr).toBe(0)
    const text = readFileSync(envPath(), 'utf-8')
    expect(text).toMatch(/^OWNER_NAME=New Name$/m)
    expect(text.match(/OWNER_NAME/g)?.length).toBe(1)
    expect(text).toContain('LAST=1')
  })

  it('a first run with an empty answer writes an empty OWNER_NAME line and nothing else is lost', () => {
    const r = runShell(writeEnv(''))
    expect(r.status, r.stderr).toBe(0)
    expect(readFileSync(envPath(), 'utf-8')).toMatch(/^OWNER_NAME=$/m)
  })

  it('both installers read the answer into OWNER_NAME and then call installer_write_env', () => {
    for (const f of INSTALLERS) {
      const src = readFileSync(join(ROOT, f), 'utf-8')
      expect(src, f).toContain('read -rp "$(_t prompt_your_name)" OWNER_NAME')
      expect(src, f).toMatch(/^installer_write_env$/m)
    }
  })
})
