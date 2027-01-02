// "May the main agent run without its channel" is answered twice: scripts/channel-token.sh (channels.sh and the installers)
// and src/web/main-channel-token.ts (the dashboard). Every case below is put to both, so they cannot drift apart. The marker
// is written by the shell side only, on a first install.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { mainChannelDropped, mainChannelTokenPresent } from '../web/main-channel-token.js'

const SCRIPT = resolve(__dirname, '..', '..', 'scripts', 'channel-token.sh')

let home: string
let install: string
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'channel-token-'))
  home = join(dir, 'home')
  install = join(dir, 'install')
  mkdirSync(home)
  mkdirSync(install)
})
afterEach(() => { rmSync(dirname(home), { recursive: true, force: true }) })

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function both(provider: string, env: Record<string, string> = {}): { shell: boolean; ts: boolean; out: string } {
  const r = spawnSync('bash', ['-c', `. "${SCRIPT}"; main_channel_token_present "${install}" "${provider}"`], {
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ...env },
  })
  return {
    shell: r.status === 0,
    ts: mainChannelTokenPresent({ provider, installDir: install, home, env }),
    out: (r.stdout ?? '') + (r.stderr ?? ''),
  }
}

const homeEnv = (provider: string) => join(home, '.claude', 'channels', provider, '.env')

describe('main channel token', () => {
  it.each(['telegram', 'discord', 'slack'])('%s: no file means no channel', (provider) => {
    expect(both(provider)).toMatchObject({ shell: false, ts: false })
  })

  it.each([
    ['telegram', 'TELEGRAM_BOT_TOKEN'],
    ['discord', 'DISCORD_BOT_TOKEN'],
    ['slack', 'SLACK_BOT_TOKEN'],
  ])('%s: its own key in the user channel file counts, and is never printed', (provider, key) => {
    put(homeEnv(provider), `${key}=fixture-value\n`)
    expect(both(provider)).toEqual({ shell: true, ts: true, out: '' })
  })

  it.each([
    ['the install channel directory', () => join(install, '.claude', 'channels', 'telegram', '.env')],
    ['the install .env', () => join(install, '.env')],
  ])('a token in %s counts', (_name, path) => {
    put(path(), 'OTHER=1\nTELEGRAM_BOT_TOKEN="fixture-value"\n')
    expect(both('telegram')).toMatchObject({ shell: true, ts: true })
  })

  it('a token in the state dir override counts', () => {
    const state = join(install, 'state')
    put(join(state, '.env'), 'export TELEGRAM_BOT_TOKEN=fixture-value\n')
    expect(both('telegram', { TELEGRAM_STATE_DIR: state })).toMatchObject({ shell: true, ts: true })
  })

  it.each([
    ['an empty value', 'TELEGRAM_BOT_TOKEN=\n'],
    ['empty quotes', 'TELEGRAM_BOT_TOKEN=""\n'],
    ['a commented line', '# TELEGRAM_BOT_TOKEN=fixture-value\n'],
    ['another key that ends the same way', 'OLD_TELEGRAM_BOT_TOKEN=fixture-value\n'],
    ['the key of another provider', 'DISCORD_BOT_TOKEN=fixture-value\n'],
  ])('%s is no token', (_name, text) => {
    put(homeEnv('telegram'), text)
    expect(both('telegram')).toMatchObject({ shell: false, ts: false })
  })

  it('a provider that pairs without a token line always counts as configured', () => {
    expect(both('whatsapp')).toMatchObject({ shell: true, ts: true })
  })
})

describe('dropping the channel', () => {
  const marker = () => join(install, 'store', '.no-channel')
  const shell = (call: string): boolean =>
    spawnSync('bash', ['-c', `. "${SCRIPT}"; ${call}`], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home } }).status === 0
  /** The TS answer first: the shell rule removes a marker it has outgrown. */
  const dropped = () => {
    const ts = mainChannelDropped({ provider: 'telegram', installDir: install, home, env: {} })
    return { ts, shell: shell(`main_channel_dropped "${install}" telegram`) }
  }
  const markFirst = (first: string) => shell(`main_channel_mark_first_install "${install}" telegram ${first}`)

  it('no marker: the channel stays although no token is found', () => {
    expect(dropped()).toEqual({ ts: false, shell: false })
  })

  it('marker and no token: dropped', () => {
    put(marker(), '')
    expect(dropped()).toEqual({ ts: true, shell: true })
    expect(existsSync(marker())).toBe(true)
  })

  it('marker and a token: the channel stays and the marker is gone, so a token lost from sight later changes nothing', () => {
    put(marker(), '')
    put(homeEnv('telegram'), 'TELEGRAM_BOT_TOKEN=fixture-value\n')
    expect(dropped()).toEqual({ ts: false, shell: false })
    expect(existsSync(marker())).toBe(false)
    rmSync(homeEnv('telegram'))
    expect(dropped()).toEqual({ ts: false, shell: false })
  })

  it('a first install without a token is marked', () => {
    expect(markFirst('1')).toBe(true)
    expect(existsSync(marker())).toBe(true)
  })

  it('a re-run on an existing install is never marked', () => {
    expect(markFirst('0')).toBe(true)
    expect(existsSync(marker())).toBe(false)
  })

  it('a first install with a token is not marked', () => {
    put(homeEnv('telegram'), 'TELEGRAM_BOT_TOKEN=fixture-value\n')
    expect(markFirst('1')).toBe(true)
    expect(existsSync(marker())).toBe(false)
  })
})
