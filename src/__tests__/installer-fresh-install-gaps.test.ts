// What a fresh install lacked: no token for the main agent and none for the operator (so no login link), no word about the
// missing backup passfile, a morning timer that was enabled but never started, no zstd on a minimal image, and two names of
// before the rename in install-linux.sh. The cells run the REAL shell text with stubbed npm / systemctl / git.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(__dirname, '..', '..')
const LANG = join(ROOT, 'install-lang.sh')
const LINUX = readFileSync(join(ROOT, 'install-linux.sh'), 'utf-8')
const MACOS = readFileSync(join(ROOT, 'install-macos.sh'), 'utf-8')

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fresh-gaps-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function run(script: string, env: Record<string, string> = {}): { out: string; code: number | null } {
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, FLEET_LANG: 'en', ...env },
  })
  return { out: (r.stdout ?? '') + (r.stderr ?? ''), code: r.status }
}

function slice(text: string, from: string, to: string): string {
  const start = text.indexOf(from)
  expect(start, `anchor not found: ${from}`).toBeGreaterThan(-1)
  const end = text.indexOf(to, start)
  expect(end, `end anchor not found: ${to}`).toBeGreaterThan(start)
  return text.slice(start, end)
}

describe('installer_issue_tokens', () => {
  /** An npm that records its argv and fails the first `failures` calls with `rc`. */
  const issue = (failures: number, rc = 1, tries = '4') => {
    const log = join(dir, 'npm.log')
    const r = run(
      [
        'set -e',
        `. "${LANG}"`,
        'sleep() { :; }',
        `npm() { echo "$*" >> "${log}"; [ "$(wc -l < "${log}")" -le ${failures} ] && return ${rc}; return 0; }`,
        `if installer_issue_tokens "${dir}" agent-a; then echo RESULT=ok; else echo RESULT=failed; fi`,
      ].join('\n'),
      { INSTALLER_TOKEN_TRIES: tries },
    )
    const calls = existsSync(log) ? readFileSync(log, 'utf-8').trim().split('\n') : []
    return { ...r, calls }
  }

  it('issues the main agent token and then the operator token', () => {
    const r = issue(0)
    expect(r.out).toContain('RESULT=ok')
    expect(r.calls).toEqual(['run --silent agent-tokens -- issue agent-a', 'run --silent agent-tokens -- issue-operator'])
  })

  it('tries again while the database is not ready yet', () => {
    const r = issue(2)
    expect(r.out).toContain('RESULT=ok')
    expect(r.calls).toHaveLength(4)
  })

  it('gives up after the bound, prints both commands and does not abort the installer', () => {
    const r = issue(99, 1, '3')
    expect(r.code).toBe(0)
    expect(r.out).toContain('RESULT=failed')
    expect(r.out).toContain('NOT issued')
    expect(r.out).toContain('npm run agent-tokens -- issue agent-a && npm run agent-tokens -- issue-operator')
    expect(r.calls).toHaveLength(3)
  })

  it('does not retry the refusal of an agent session (exit 77)', () => {
    const r = issue(99, 77)
    expect(r.out).toContain('RESULT=failed')
    expect(r.calls).toHaveLength(1)
  })
})

describe('installer_backup_passfile_notice', () => {
  const notice = (env: Record<string, string> = {}) => run(`set -e\n. "${LANG}"\ninstaller_backup_passfile_notice "${dir}"`, env)
  const passfile = () => join(dir, '.pgpass-fleet-backup')

  it('a missing passfile is reported with its path, the line to write, the mode and the check', () => {
    const r = notice()
    expect(r.code).toBe(0)
    expect(r.out).toContain('BACKUP IS NOT SET UP')
    expect(r.out).toContain(passfile())
    expect(r.out).toContain('127.0.0.1:5432:*:fleet_backup:<password of the fleet_backup role>')
    expect(r.out).toContain(`chmod 600 "${passfile()}"`)
    expect(r.out).toContain('bash scripts/backup.sh')
  })

  it('a passfile with an open mode is reported, without printing its content', () => {
    writeFileSync(passfile(), 'fixture-secret-line\n')
    chmodSync(passfile(), 0o644)
    const r = notice()
    expect(r.out).toContain('must have mode 0600')
    expect(r.out).not.toContain('fixture-secret-line')
  })

  it('a 0600 passfile is silent', () => {
    writeFileSync(passfile(), 'fixture-secret-line\n')
    chmodSync(passfile(), 0o600)
    expect(notice()).toEqual({ out: '', code: 0 })
  })

  it('follows PG_DRILL_BACKUP_PASSFILE, the override backup.sh reads', () => {
    const other = join(dir, 'elsewhere')
    expect(notice({ PG_DRILL_BACKUP_PASSFILE: other }).out).toContain(other)
  })
})

describe('both installers call the two steps', () => {
  it.each([['install-linux.sh', LINUX], ['install-macos.sh', MACOS]])('%s: tokens before pairing, the backup notice at the end', (_name, text) => {
    const tokens = text.indexOf('\ninstaller_issue_tokens "$INSTALL_DIR" "$MAIN_AGENT_ID" || true')
    expect(tokens).toBeGreaterThan(-1)
    expect(tokens).toBeLessThan(text.indexOf('read -rp "$(_t prompt_pair_code)"'))
    expect(tokens).toBeLessThan(text.indexOf('npm run --silent dashboard-url'))
    expect(text.indexOf('\ninstaller_backup_passfile_notice "$INSTALL_DIR"')).toBeGreaterThan(text.indexOf('npm run --silent dashboard-url'))
  })

  it.each([['install-linux.sh', LINUX], ['install-macos.sh', MACOS]])('%s: only an install that had no .env can be marked channel-less', (_name, text) => {
    const capture = slice(text, '\nFIRST_INSTALL=0', '\n[ -f "$INSTALL_DIR/.env" ] || FIRST_INSTALL=1')
    const read = () => run(`INSTALL_DIR="${dir}"${capture}\n[ -f "$INSTALL_DIR/.env" ] || FIRST_INSTALL=1\necho "$FIRST_INSTALL"`).out.trim()
    expect(read()).toBe('1')
    writeFileSync(join(dir, '.env'), '')
    expect(read()).toBe('0')
    // read before the installer writes .env, and used before the services start
    const captured = text.indexOf('\nFIRST_INSTALL=0')
    expect(captured).toBeLessThan(text.indexOf('installer_write_env "$INSTALL_DIR"'))
    const marked = text.indexOf('\nmain_channel_mark_first_install "$INSTALL_DIR" "$CHANNEL_PROVIDER" "$FIRST_INSTALL"')
    expect(marked).toBeGreaterThan(captured)
    expect(marked).toBeLessThan(text.indexOf('\nif main_channel_dropped "$INSTALL_DIR" "$CHANNEL_PROVIDER"; then CHANNEL_STATE=none; fi'))
    const start = text.includes('systemctl --user start "${DASH_UNIT}"') ? 'systemctl --user start "${DASH_UNIT}"' : 'start_launchd_unit "$CHANNELS_PLIST"'
    expect(marked).toBeLessThan(text.indexOf(start))
  })
})

describe('install-linux.sh', () => {
  it('installs zstd with the other prerequisites', () => {
    const loop = slice(LINUX, 'MISSING_PKGS=""', '\ndone\n') + '\ndone\necho "[$MISSING_PKGS]"'
    const r = run(`command() { [ "$2" != zstd ]; }\n${loop}`)
    expect(r.out.trim()).toBe('[ zstd]')
  })

  it('starts the morning timer, not only enables it', () => {
    const log = join(dir, 'systemctl.log')
    const block = slice(LINUX, '  systemctl --user daemon-reload', '  sleep 2\n')
    const r = run(
      ['set -e', 'ok() { :; }', 'warn() { echo "WARN $*"; }', `systemctl() { echo "$*" >> "${log}"; }`,
        'DASH_UNIT=d CHAN_UNIT=c MORN_UNIT=m SERVICE_ID=s', block].join('\n'),
    )
    expect(r.code).toBe(0)
    const calls = readFileSync(log, 'utf-8').trim().split('\n')
    expect(calls).toContain('--user start m.timer')
    expect(calls.indexOf('--user start m.timer')).toBeGreaterThan(calls.findIndex((c) => c.startsWith('--user enable')))
  })

  it('an rc file with the block under its old name gets no second block; a fresh one gets the new name', () => {
    const fn = slice(LINUX, 'ensure_block_in_rc() {', '\n}\n') + '\n}\n'
    const marker = /ensure_block_in_rc '([^']+)' "\$XDG_BLOCK"/.exec(LINUX)?.[1] ?? ''
    const head = /XDG_BLOCK='(# [^\n]+)\n/.exec(LINUX)?.[1] ?? ''
    expect(head).toContain('fleet-user-bus')
    const add = () => run([`warn() { :; }`, fn, `ensure_block_in_rc '${marker}' '${head}'`].join('\n'))
    const rc = join(dir, '.bashrc')

    // any earlier prefix: the marker is the part after it
    writeFileSync(rc, '# earlier-user-bus: XDG_RUNTIME_DIR + DBUS headless szerveren\n')
    add()
    expect(readFileSync(rc, 'utf-8')).not.toContain('fleet-user-bus')

    writeFileSync(rc, 'alias ll="ls -l"\n')
    add()
    add()
    expect(readFileSync(rc, 'utf-8').split('fleet-user-bus')).toHaveLength(2)
  })

  describe('the bootstrap target directory', () => {
    const choice = () => slice(LINUX, '  TARGET_DIR="$HOME/', '  if [ -f "$TARGET_DIR/package.json" ]; then')
    const target = (existing: string[]) => {
      for (const name of existing) {
        mkdirSync(join(dir, name), { recursive: true })
        writeFileSync(join(dir, name, 'package.json'), '{}')
      }
      return run(`${choice()}\necho "$TARGET_DIR"`).out.trim()
    }

    it('a new bootstrap clones into ~/fleetward', () => {
      expect(target([])).toBe(join(dir, 'fleetward'))
    })
    it('a checkout under another name is not taken over', () => {
      expect(target(['other-checkout'])).toBe(join(dir, 'fleetward'))
      // one assignment only: a fallback to any other name would have to add a second one
      expect(choice().match(/TARGET_DIR=/g)).toHaveLength(1)
    })
    it('an existing ~/fleetward checkout is the target', () => {
      expect(target(['other-checkout', 'fleetward'])).toBe(join(dir, 'fleetward'))
    })
  })
})
