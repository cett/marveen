// Two installer rules, both checked on the real install-lang.sh helpers and on the text of both shell installers.
//
// 1. MAIN_AGENT_ID is the key of the units, tmux sessions, DB agent_id and API routing. A re-run must keep the id
//    an install already has, whatever the bot name is now: a rename must not mint a second set of units and data.
//    An install whose .env has no id gets the app default "fleetward" (a legacy install with units installed keeps its id).
//    Only a fresh install derives the id from the name.
// 2. The bot name is written into .env and the generated files, and into sed replacements. A name with a character
//    that breaks one of those is refused before anything is written; a slash survives the sed replacement.
import { describe, it, expect, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { readEnvFile } from '../env.js'

const ROOT = resolve(__dirname, '..', '..')
const LANG= join(ROOT, 'install-lang.sh')
const INSTALLERS = ['install-macos.sh', 'install-linux.sh']

function bash(script: string, extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf-8', env: { ...process.env, ...extraEnv } })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

function run(script: string, extraEnv: Record<string, string> = {}): string {
  const r = bash(script, extraEnv)
  expect(r.status, r.stderr).toBe(0)
  return r.stdout
}

const SOURCE = `source "${LANG}" >/dev/null 2>&1`

function withEnvFile(content: string | null, fn: (envFile: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'main-agent-id-'))
  try {
    const envFile = join(dir, '.env')
    if (content !== null) writeFileSync(envFile, content)
    fn(envFile)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// HOME is the .env's throw-away directory: the helper looks for installed units there, never on this machine.
function mainAgentIdFor(name: string, envFile: string): string {
  return run(`${SOURCE}; main_agent_id_for "$NAME" "$ENVF"`, { NAME: name, ENVF: envFile, HOME: dirname(envFile) }).trim()
}

// An installed unit file of `id` under the stub HOME, running from `workDir`.
function installUnit(home: string, kind: 'launchd' | 'systemd', id: string, workDir: string): void {
  const dir = join(home, ...(kind === 'launchd' ? ['Library', 'LaunchAgents'] : ['.config', 'systemd', 'user']))
  mkdirSync(dir, { recursive: true })
  if (kind === 'launchd') {
    writeFileSync(join(dir, `com.${id}.channels.plist`), `  <key>WorkingDirectory</key>\n  <string>${workDir}</string>\n`)
  } else {
    writeFileSync(join(dir, `${id}-dashboard.service`), `[Service]\nWorkingDirectory=${workDir}\n`)
  }
}

describe('MAIN_AGENT_ID for a run', () => {
  it('a fresh install (no .env) derives the id from the bot name', () => {
    withEnvFile(null, (f) => {
      expect(mainAgentIdFor('Fixture Bot', f)).toBe('fixture-bot')
      expect(mainAgentIdFor('Árvíztűrő Tükörfúrógép', f)).toBe('arvizturo-tukorfurogep')
    })
  })

  it('a fresh install with no usable character takes the product name', () => {
    withEnvFile(null, (f) => {
      expect(mainAgentIdFor('!!! ', f)).toBe('fleetward')
    })
  })

  it.each(['launchd', 'systemd'] as const)('with a lost .env and %s "marveen" units elsewhere, an empty slug stays "marveen"', (kind) => {
    withEnvFile(null, (f) => {
      installUnit(dirname(f), kind, 'marveen', '/opt/elsewhere')
      expect(mainAgentIdFor('!!! ', f)).toBe('marveen')
      expect(mainAgentIdFor('Fixture Bot', f)).toBe('fixture-bot')
    })
  })

  it.each(['launchd', 'systemd'] as const)('%s "marveen" units running from THIS directory keep the id, whatever the name', (kind) => {
    withEnvFile(null, (f) => {
      installUnit(dirname(f), kind, 'marveen', dirname(f))
      expect(mainAgentIdFor('Fixture Bot', f)).toBe('marveen')
    })
  })

  it('units of another id do not count', () => {
    withEnvFile(null, (f) => {
      installUnit(dirname(f), 'launchd', 'agent-a', dirname(f))
      expect(mainAgentIdFor('!!! ', f)).toBe('fleetward')
      expect(mainAgentIdFor('Fixture Bot', f)).toBe('fixture-bot')
    })
  })

  it('reads the id the way the app does: blanks around "=", and the last of repeated lines', () => {
    const content = 'MAIN_AGENT_ID=first\n  MAIN_AGENT_ID = second \n'
    withEnvFile(content, (f) => {
      vi.stubEnv('CLAUDECLAW_ENV_DIR', dirname(f))
      try {
        expect(readEnvFile(['MAIN_AGENT_ID']).MAIN_AGENT_ID).toBe('second')
      } finally {
        vi.unstubAllEnvs()
      }
      expect(mainAgentIdFor('Other Name', f)).toBe('second')
    })
  })

  it('an install keeps the MAIN_AGENT_ID in its .env after a rename', () => {
    withEnvFile('CHANNEL_PROVIDER=telegram\nBOT_NAME=Old Name\nMAIN_AGENT_ID=agent-a\n', (f) => {
      expect(mainAgentIdFor('Renamed Bot', f)).toBe('agent-a')
    })
  })

  it('the same holds when the name that would derive a different id is the default', () => {
    withEnvFile('BOT_NAME=Renamed Bot\nMAIN_AGENT_ID=marveen\n', (f) => {
      expect(mainAgentIdFor('Renamed Bot', f)).toBe('marveen')
    })
  })

  it('a hand-quoted MAIN_AGENT_ID line is read as its bare value', () => {
    withEnvFile('MAIN_AGENT_ID="agent-a"\r\n', (f) => {
      expect(mainAgentIdFor('Renamed Bot', f)).toBe('agent-a')
    })
  })

  it('an install whose .env has no MAIN_AGENT_ID gets the app default "fleetward", not a slug of the name', () => {
    withEnvFile('CHANNEL_PROVIDER=telegram\nBOT_NAME=Renamed Bot\n', (f) => {
      expect(mainAgentIdFor('Renamed Bot', f)).toBe('fleetward')
    })
  })

  it('an install with a blank MAIN_AGENT_ID line gets "fleetward" when no legacy unit is installed', () => {
    withEnvFile('MAIN_AGENT_ID=\n', (f) => {
      expect(mainAgentIdFor('Renamed Bot', f)).toBe('fleetward')
    })
  })

  it('a running install whose .env has no MAIN_AGENT_ID keeps the legacy id while its legacy units are installed', () => {
    withEnvFile('CHANNEL_PROVIDER=telegram\nBOT_NAME=Renamed Bot\n', (f) => {
      installUnit(dirname(f), 'launchd', 'marveen', dirname(f))
      expect(mainAgentIdFor('Renamed Bot', f)).toBe('marveen')
    })
  })

  it('installer_write_env puts the derived MAIN_AGENT_ID into the .env, so the next run keeps it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'main-agent-write-'))
    try {
      run(`${SOURCE}; installer_write_env`, {
        INSTALL_DIR: dir, HOME: dir, CHANNEL_PROVIDER: 'telegram', BOT_NAME: 'Fleetward', OWNER_NAME: 'Owner',
        MAIN_AGENT_ID: 'fleetward', SERVICE_ID: 'fleetward', WEB_PORT: '3420', BOT_TOKEN: '', CHAT_ID: '0',
      })
      expect(readFileSync(join(dir, '.env'), 'utf-8')).toMatch(/^MAIN_AGENT_ID=fleetward$/m)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a kept MAIN_AGENT_ID outside the id alphabet is refused, and the .env value is not rewritten', () => {
    for (const value of ['a/b', '../x', 'a<b', 'a&b', 'a;b', 'a b', '-a']) {
      withEnvFile(`MAIN_AGENT_ID=${value}\n`, (f) => {
        const r = bash(`${SOURCE}; main_agent_id_for "$NAME" "$ENVF"`, { NAME: 'Renamed Bot', ENVF: f })
        expect(r.status, value).not.toBe(0)
        expect(r.stdout, value).toBe('')
        expect(readFileSync(f, 'utf-8'), value).toBe(`MAIN_AGENT_ID=${value}\n`)
      })
    }
  })

  it('both installers stop with the clear message when the kept id is refused', () => {
    for (const file of INSTALLERS) {
      const text = readFileSync(join(ROOT, file), 'utf-8')
      expect(text, file).toContain('|| fail "$(_t main_agent_id_invalid)"')
    }
    expect(run(`${SOURCE}; FLEET_LANG=en _t main_agent_id_invalid`)).toContain('not rewritten')
  })

  it('the unit key (SERVICE_ID) follows the kept id, as both installers set it', () => {
    withEnvFile('MAIN_AGENT_ID=agent-a\n', (f) => {
      const out = run(`${SOURCE}; MAIN_AGENT_ID="$(main_agent_id_for "$NAME" "$ENVF")"; SERVICE_ID="$MAIN_AGENT_ID"; printf '%s' "$SERVICE_ID"`, {
        NAME: 'Renamed Bot',
        ENVF: f,
      })
      expect(out).toBe('agent-a')
    })
  })
})

describe('bot name a shell installer can write safely', () => {
  it('accepts names with spaces, slashes, accents and punctuation that no writer breaks on', () => {
    for (const name of ['Fixture Bot', 'Fixture/Bot', 'fixture-old-bot', 'Árvíz Ügynök', 'a_b.c!', 'x (beta)']) {
      expect(run(`${SOURCE}; bot_name_is_safe "$NAME" && echo ok || echo no`, { NAME: name }).trim(), name).toBe('ok')
    }
  })

  it('refuses quotes, apostrophes, angle brackets, ampersand, dollar, backtick, backslash and control characters', () => {
    const refused = ['O"Bot', "O'Bot", 'Fixture & Bot', 'a<b', 'a>b', 'a$b', 'a`b`', 'a\\b', 'a\nb', 'a\tb', 'a\rb', 'a\n']
    for (const name of refused) {
      expect(run(`${SOURCE}; bot_name_is_safe "$NAME" && echo ok || echo no`, { NAME: name }).trim(), JSON.stringify(name)).toBe('no')
    }
  })

  it('the refusal has a clear message in both languages', () => {
    const en = run(`${SOURCE}; FLEET_LANG=en _t bot_name_invalid`)
    const hu = run(`${SOURCE}; FLEET_LANG=hu _t bot_name_invalid`)
    expect(en).toContain('bot name')
    expect(en).toContain('Pick another name')
    expect(hu).toContain('A bot neve')
    expect(hu).toContain('Válassz másik nevet')
  })
})

describe('bot name in a sed replacement', () => {
  it('a slash, an ampersand or a backslash in the value lands in the file as written', () => {
    for (const name of ['Fixture Bot', 'Fixture/Bot', 'a&b', 'a\\b', 'x/y&z\\w']) {
      const out = run(
        `${SOURCE}; printf 'X{{BOT_NAME}}Y\\n' | sed -e "s/{{BOT_NAME}}/$(sed_escape_value "$NAME")/g"`,
        { NAME: name },
      )
      expect(out, JSON.stringify(name)).toBe(`X${name}Y\n`)
    }
  })
})

describe('both shell installers use the same rules', () => {
  for (const file of INSTALLERS) {
    it(`${file}: the id comes from main_agent_id_for and SERVICE_ID follows it`, () => {
      const text = readFileSync(join(ROOT, file), 'utf-8')
      const derive = text.indexOf('MAIN_AGENT_ID="$(main_agent_id_for "$BOT_NAME" "$INSTALL_DIR/.env")"')
      // SERVICE_ID is the kept value of the .env, else the id (service_id_for); it is set after the id is derived
      const service = text.indexOf('SERVICE_ID="$(service_id_for "$MAIN_AGENT_ID" "$INSTALL_DIR/.env")"')
      expect(derive, file).toBeGreaterThan(-1)
      expect(service, file).toBeGreaterThan(derive)
      // The old inline derivation, which re-derived the id from the name on every run, is gone.
      expect(text, file).not.toContain("print(s or 'marveen')")
      // The "id is not the default" notice compares against the stock default, fleetward (the app's own default).
      expect(text, file).toContain('if [ "$MAIN_AGENT_ID" != "fleetward" ]; then')
    })

    it(`${file}: the name is checked before it is used, and the checked value is the one substituted`, () => {
      const text = readFileSync(join(ROOT, file), 'utf-8')
      const check = text.indexOf('bot_name_is_safe "$BOT_NAME" || fail "$(_t bot_name_invalid)"')
      const escaped = text.indexOf('BOT_NAME_SED="$(sed_escape_value "$BOT_NAME")"')
      const firstUse = text.indexOf('{{BOT_NAME}}/$BOT_NAME_SED/g"')
      expect(check, file).toBeGreaterThan(-1)
      expect(escaped, file).toBeGreaterThan(check)
      expect(firstUse, file).toBeGreaterThan(escaped)
      // No sed replacement takes the raw name any more.
      expect(text, file).not.toContain('{{BOT_NAME}}/$BOT_NAME/g"')
    })
  }
})
