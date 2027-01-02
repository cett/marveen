// The dashboard's channel monitor on a first install with no bot token (marker store/.no-channel). channels.sh starts the
// main session with no channel plugin there, so the monitor must not read the missing plugin as an outage and respawn the
// session; with a token, and on an install without the marker, it watches as before. The monitor loop cannot be driven in a
// unit test, so the decision is tested as a function and its place in the loop is pinned on the source (the convention of
// the sibling channel-monitor tests).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { mainChannelConfigured } from '../web/channel-monitor.js'

let dir: string
let home: string
let install: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'monitor-no-token-'))
  home = join(dir, 'home')
  install = join(dir, 'install')
  mkdirSync(home)
  mkdirSync(install)
  // a developer shell or an agent session may point the plugin state dir at a real token file
  vi.stubEnv('TELEGRAM_STATE_DIR', '')
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const put = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

describe('mainChannelConfigured', () => {
  it('a token: configured, the monitor watches the plugin as before', () => {
    put(join(home, '.claude', 'channels', 'telegram', '.env'), 'TELEGRAM_BOT_TOKEN=fixture-value\n')
    expect(mainChannelConfigured(install, 'telegram', home)).toBe(true)
  })

  it('no token and no marker (an existing install): still watched', () => {
    expect(mainChannelConfigured(install, 'telegram', home)).toBe(true)
  })

  it('no token and the marker: not configured', () => {
    put(join(install, 'store', '.no-channel'), '')
    expect(mainChannelConfigured(install, 'telegram', home)).toBe(false)
  })

  it('extra channel plugins keep the watch even without a primary token, as channels.sh keeps --channels', () => {
    put(join(install, 'store', '.no-channel'), '')
    put(join(install, '.env'), 'CHANNEL_PLUGINS_EXTRA=discord@claude-plugins-official\n')
    expect(mainChannelConfigured(install, 'telegram', home)).toBe(true)
  })
})

describe('the monitor loop', () => {
  const src = readFileSync(resolve(__dirname, '..', 'web', 'channel-monitor.ts'), 'utf-8')
  const loop = src.slice(src.indexOf('export function startChannelPluginMonitor'))
  const guard = loop.indexOf('\n      if (t.isMainAgent && !mainChannelConfigured()) continue\n')

  it('skips the plugin probe and its recovery for the main agent only', () => {
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(loop.indexOf('probeChannelPluginLiveness('))
  })

  it('still recreates a main session that is gone altogether', () => {
    const recreate = loop.indexOf('createMainChannelsSession()')
    expect(recreate).toBeGreaterThan(-1)
    expect(recreate).toBeLessThan(guard)
  })
})
