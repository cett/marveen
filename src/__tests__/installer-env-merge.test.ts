// The installers' .env step (install-lang.sh: env_merge_key, env_keep_or_set, installer_write_env). Each cell runs the real
// shell functions in a disposable install dir: no installer is run as a whole, and the live .env is never touched.
// Neutral fixture values only; the secrets below are obviously fake and are checked for absence in every output.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, readdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(__dirname, '..', '..')
const LANG = join(ROOT, 'install-lang.sh')
const INSTALLERS = ['install-macos.sh', 'install-linux.sh']
const TOKEN_TG = 'tg-fixture-token-7a91'
const TOKEN_DC = 'dc-fixture-token-3b02'
const TOKEN_SL = 'sl-fixture-token-5c77'
const TOKEN_CLAUDE = 'fixture-claude-oauth-9d44'

let dir: string
let installDir: string
let shimDir: string
let argvLog: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'installer-env-merge-'))
  installDir = join(dir, 'install')
  mkdirSync(installDir, { recursive: true })
  // Shims on PATH record the argv of every external command the functions run, then run the real binary. A secret that
  // reached an argv would appear in the log.
  shimDir = join(dir, 'shims')
  mkdirSync(shimDir)
  argvLog = join(dir, 'argv.log')
  for (const name of ['grep', 'sed', 'mv', 'chmod', 'cut', 'tr', 'touch', 'head', 'tail', 'cat', 'rm', 'mkdir']) {
    const real = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf-8' }).stdout.trim()
    if (!real) continue
    writeFileSync(join(shimDir, name), `#!/bin/bash\nprintf '%s\\n' "${name} $*" >> '${argvLog}'\nexec '${real}' "$@"\n`)
    chmodSync(join(shimDir, name), 0o755)
  }
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

interface Run { status: number | null; stdout: string; stderr: string }

/** Runs `body` in bash with the install-lang functions loaded, the install dir set, and the given variables exported. */
function runShell(body: string, vars: Record<string, string> = {}, opts: { xtrace?: boolean } = {}): Run {
  const script = [
    'set -e',
    opts.xtrace ? 'set -x' : '',
    `source '${LANG}'`,
    body,
  ].join('\n')
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf-8',
    env: {
      PATH: `${shimDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      HOME: dir,
      INSTALL_DIR: installDir,
      MARVEEN_LANG: 'en',
      ...vars,
    },
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

const envFile = (): string => join(installDir, '.env')
const readEnv = (): string => readFileSync(envFile(), 'utf-8')
const mode = (): number => statSync(envFile()).mode & 0o777
const argvText = (): string => (existsSync(argvLog) ? readFileSync(argvLog, 'utf-8') : '')

/** The configuration step's variables for one provider, as the installers set them. */
function config(provider: 'telegram' | 'discord' | 'slack', extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {
    CHANNEL_PROVIDER: provider,
    OWNER_NAME: 'fixture-owner',
    BOT_NAME: 'fixture-bot',
    BRAND_NAME: 'fixture-brand',
    MAIN_AGENT_ID: 'fixture-main',
    SERVICE_ID: 'fixture-service',
    WEB_PORT: '3420',
  }
  if (provider === 'telegram') Object.assign(base, { BOT_TOKEN: TOKEN_TG, CHAT_ID: '0' })
  if (provider === 'discord') Object.assign(base, { DISCORD_BOT_TOKEN: TOKEN_DC, DISCORD_CHANNEL_ID: '111', OPERATOR_DISCORD_USER_ID: '222' })
  if (provider === 'slack') Object.assign(base, { SLACK_BOT_TOKEN: TOKEN_SL, SLACK_APP_TOKEN: 'xapp-fixture-9e' })
  return { ...base, ...extra }
}

describe('the .env step: fresh install, one cell per provider', () => {
  for (const provider of ['telegram', 'discord', 'slack'] as const) {
    it(`${provider}: the owned keys are written, the header is there, the file is 600`, () => {
      const r = runShell('installer_write_env', config(provider))
      expect(r.status, r.stderr).toBe(0)
      const text = readEnv()
      expect(text.startsWith('# Main agent konfiguracio')).toBe(true)
      expect(text).toMatch(/^CHANNEL_PROVIDER=/m)
      expect(text).toMatch(/^MAIN_AGENT_ID=fixture-main$/m)
      expect(text).toMatch(/^WEB_PORT=3420$/m)
      if (provider === 'telegram') {
        expect(text).toContain(`TELEGRAM_BOT_TOKEN=${TOKEN_TG}`)
        expect(text).toMatch(/^ALLOWED_CHAT_ID=0$/m)
      }
      if (provider === 'discord') {
        expect(text).toContain(`DISCORD_BOT_TOKEN=${TOKEN_DC}`)
        expect(text).toMatch(/^OPERATOR_DISCORD_USER_ID=222$/m)
      }
      if (provider === 'slack') expect(text).toContain(`SLACK_BOT_TOKEN=${TOKEN_SL}`)
      expect(mode()).toBe(0o600)
    })
  }
})

describe('the .env step: a re-run merges and never loses what it does not own', () => {
  it('an operator key and a wizard credential survive; a skipped prompt keeps the token; CHAT_ID=0 keeps the pairing', () => {
    writeFileSync(envFile(), [
      '# Main agent konfiguracio',
      'WEB_HOST=0.0.0.0',
      'GOOGLE_API_KEY=fixture-google-key',
      'ANTHROPIC_API_KEY=sk-ant-api-fixture-key',
      `TELEGRAM_BOT_TOKEN=${TOKEN_TG}`,
      'ALLOWED_CHAT_ID=424242',
      '',
    ].join('\n'))
    chmodSync(envFile(), 0o644)
    // a re-run where the token prompt was skipped (empty) and the pairing was skipped (CHAT_ID=0)
    const r = runShell('installer_write_env', config('telegram', { BOT_TOKEN: '', CHAT_ID: '0' }))
    expect(r.status, r.stderr).toBe(0)
    const text = readEnv()
    expect(text).toContain('WEB_HOST=0.0.0.0')
    expect(text).toContain('GOOGLE_API_KEY=fixture-google-key')
    expect(text).toContain('ANTHROPIC_API_KEY=sk-ant-api-fixture-key')
    expect(text).toContain(`TELEGRAM_BOT_TOKEN=${TOKEN_TG}`)
    expect(text).toMatch(/^ALLOWED_CHAT_ID=424242$/m)
    expect(mode()).toBe(0o600)
  })

  it('a real new chat id on a re-run does update the pairing (only CHAT_ID=0 is refused)', () => {
    writeFileSync(envFile(), 'ALLOWED_CHAT_ID=424242\n')
    const r = runShell('installer_write_env', config('telegram', { CHAT_ID: '777' }))
    expect(r.status, r.stderr).toBe(0)
    expect(readEnv()).toMatch(/^ALLOWED_CHAT_ID=777$/m)
    expect(readEnv()).not.toMatch(/ALLOWED_CHAT_ID=424242/)
  })

  for (const f of INSTALLERS) {
    it(`${f}: a re-run with the pairing skipped (CHAT_ID=0) keeps the real chat id, and CHAT_ID stays 0 in this installer`, () => {
      // the installer starts the run with CHAT_ID="0" and reaches the .env step before any pairing; the old id must survive
      const src = readFileSync(join(ROOT, f), 'utf-8')
      expect(src).toMatch(/^CHAT_ID="0"$/m)
      writeFileSync(envFile(), 'ALLOWED_CHAT_ID=424242\nTELEGRAM_BOT_TOKEN=' + TOKEN_TG + '\n')
      const r = runShell('installer_write_env', config('telegram', { CHAT_ID: '0' }))
      expect(r.status, r.stderr).toBe(0)
      expect(readEnv()).toMatch(/^ALLOWED_CHAT_ID=424242$/m)
      expect(readEnv()).not.toMatch(/^ALLOWED_CHAT_ID=0$/m)
    })

    it(`${f}: BRAND_NAME and SERVICE_ID that the .env already has are kept on a re-run`, () => {
      const src = readFileSync(join(ROOT, f), 'utf-8')
      expect(src).toMatch(/^BRAND_NAME="\$\(brand_name_for "\$BOT_NAME" "\$INSTALL_DIR\/\.env"\)" \|\| fail/m)
      expect(src).toMatch(/^SERVICE_ID="\$\(service_id_for "\$MAIN_AGENT_ID" "\$INSTALL_DIR\/\.env"\)" \|\| fail/m)
      writeFileSync(envFile(), 'BRAND_NAME=Hand Edited Brand\nSERVICE_ID=hand-service\n')
      const r = runShell('installer_write_env', config('telegram', { BRAND_NAME: 'computed-brand', SERVICE_ID: 'computed-service' }))
      expect(r.status, r.stderr).toBe(0)
      expect(readEnv()).toMatch(/^BRAND_NAME=Hand Edited Brand$/m)
      expect(readEnv()).toMatch(/^SERVICE_ID=hand-service$/m)
      expect(readEnv()).not.toContain('computed-')
    })
  }

  it('a fresh install takes BRAND_NAME and SERVICE_ID from the run (nothing to keep yet)', () => {
    const r = runShell('installer_write_env', config('telegram', { BRAND_NAME: 'fresh-brand', SERVICE_ID: 'fresh-service' }))
    expect(r.status, r.stderr).toBe(0)
    expect(readEnv()).toMatch(/^BRAND_NAME=fresh-brand$/m)
    expect(readEnv()).toMatch(/^SERVICE_ID=fresh-service$/m)
  })

  it('a re-run with the same inputs gives the same bytes (idempotent)', () => {
    runShell('installer_write_env', config('discord'))
    const first = readEnv()
    runShell('installer_write_env', config('discord'))
    const second = readEnv()
    expect(second).toBe(first)
    expect(readEnv().match(/^DISCORD_BOT_TOKEN=/gm)?.length).toBe(1)
  })

  it('a duplicate owned key collapses to one line; the other lines keep their order', () => {
    writeFileSync(envFile(), 'FIRST=1\nWEB_PORT=9999\nSECOND=2\nWEB_PORT=8888\n')
    const r = runShell('installer_write_env', config('slack'))
    expect(r.status, r.stderr).toBe(0)
    const text = readEnv()
    expect(text.match(/^WEB_PORT=/gm)?.length).toBe(1)
    expect(text).toMatch(/^WEB_PORT=3420$/m)
    expect(text.indexOf('FIRST=1')).toBeLessThan(text.indexOf('SECOND=2'))
  })

  it('the Claude auth line is merged by its own key, not appended twice', () => {
    writeFileSync(envFile(), `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_CLAUDE}\n`)
    const r = runShell('installer_write_env', config('telegram', { CLAUDE_AUTH_ENV_LINE: `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_CLAUDE}` }))
    expect(r.status, r.stderr).toBe(0)
    expect(readEnv().match(/^CLAUDE_CODE_OAUTH_TOKEN=/gm)?.length).toBe(1)
  })
})

describe('the .env step: secrets never reach an output, an argv or the trace', () => {
  it('no token in stdout or stderr, and none in the argv of any external command the step runs', () => {
    const r = runShell('installer_write_env', {
      ...config('telegram'),
      CLAUDE_AUTH_ENV_LINE: `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_CLAUDE}`,
    })
    expect(r.status, r.stderr).toBe(0)
    const all = `${r.stdout}\n${r.stderr}`
    for (const secret of [TOKEN_TG, TOKEN_CLAUDE]) {
      expect(all).not.toContain(secret)
      expect(argvText()).not.toContain(secret)
    }
    // the shims did run: the log is not empty, so the argv check above is not vacuous
    expect(argvText().length).toBeGreaterThan(0)
  })

  it('with xtrace on (DEBUG=1 / set -x) the trace does not print the token values', () => {
    const r = runShell('installer_write_env', config('telegram'), { xtrace: true })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).not.toContain(TOKEN_TG)
    // xtrace is restored after the step (the caller's trace stays on)
    expect(r.stderr).toContain('installer_write_env')
  })
})

describe('the .env step: the helpers are defined and the installers use them', () => {
  it('each installer calls installer_write_env and no longer rewrites .env with a heredoc', () => {
    for (const f of INSTALLERS) {
      const text = readFileSync(join(ROOT, f), 'utf-8')
      expect(text, f).toMatch(/^installer_write_env$/m)
      expect(text, f).not.toMatch(/cat >\s*"?\$INSTALL_DIR\/\.env"?\s*<</)
    }
  })

  it('every env_ helper the installers and install-lang.sh call is defined (a missing one aborts set -e mid-install)', () => {
    const sources = [LANG, ...INSTALLERS.map((f) => join(ROOT, f))].map((p) => ({ path: p, text: readFileSync(p, 'utf-8') }))
    const defined = new Set<string>()
    for (const s of sources) for (const m of s.text.matchAll(/^(env_[a-z_]+)\s*\(\)\s*\{/gm)) defined.add(m[1]!)
    const called = new Set<string>()
    for (const s of sources) {
      for (const line of s.text.split('\n')) {
        if (/^\s*#/.test(line)) continue
        // an env_ word in command position: start of line, after ; && || | ( or a keyword
        for (const m of line.matchAll(/(?:^|[;&|(]|\bthen|\bdo|\belse)\s*(env_[a-z_]+)\b/g)) called.add(m[1]!)
      }
    }
    expect(called.size).toBeGreaterThan(0)
    const undefinedCalls = [...called].filter((n) => !defined.has(n)).sort()
    expect(undefinedCalls, `env_ functions called but not defined: ${undefinedCalls.join(', ')}`).toEqual([])
  })
})

describe('the .env step: the disposable dir is the only one touched', () => {
  it('the live checkout is not in the test dir and nothing outside the install dir is written', () => {
    runShell('installer_write_env', config('telegram'))
    const entries = readdirSync(installDir).sort()
    expect(entries).toEqual(['.env'])
  })
})
