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
