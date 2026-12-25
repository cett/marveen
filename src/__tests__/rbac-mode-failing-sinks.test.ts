// A failing log line, audit row or notice must never change the RBAC mode. The mode is decided and stored
// first; the bookkeeping after it is best effort. The case that matters: a tightening (shadow -> enforce)
// or a read error while the logger throws must still end in enforce, never keep an older shadow in force.
//
// ISOLATION: a throwaway database per case (useTestDb). A shadow row in the install's database would loosen the live gate.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'main-agent',
}))

const sink = vi.hoisted(() => ({ down: false }))
vi.mock('../logger.js', () => {
  const log = () => {
    if (sink.down) throw new Error('log sink down')
  }
  return { logger: { info: log, warn: log, error: log, debug: log } }
})

import { setSystemConfig, logConfigChange } from '../db.js'
import { useTestDb, testDdl } from './helpers/with-test-db.js'
import {
  getRbacMode,
  describeRbacMode,
  refreshRbacMode,
  loadRbacMode,
  startRbacModeRefresh,
  stopRbacModeRefresh,
} from '../web/rbac-mode.js'

async function storeLogged(value: string): Promise<void> {
  await setSystemConfig('RBAC_MODE', value, 'db')
  await logConfigChange('RBAC_MODE', value === 'shadow' ? 'enforce' : 'shadow', value, 'dashboard')
}

async function shadowInForce(): Promise<void> {
  await storeLogged('shadow')
  expect(await refreshRbacMode(undefined)).toBe('shadow')
}

const { dbx } = useTestDb()

beforeEach(async () => {
  sink.down = false
  stopRbacModeRefresh()
  await refreshRbacMode(undefined)
})

afterEach(() => {
  sink.down = false
  stopRbacModeRefresh()
  vi.useRealTimers()
})

describe('refreshRbacMode with a failing log sink', () => {
  it('a tightening still takes effect, and the call does not throw', async () => {
    await shadowInForce()
    await storeLogged('enforce')
    sink.down = true
    await expect(refreshRbacMode(undefined)).resolves.toBeDefined()
    expect(getRbacMode()).toBe('enforce')
  })

  it('a read error still ends in enforce, with the reason, and does not throw', async () => {
    await shadowInForce()
    await testDdl(dbx, 'DROP TABLE system_config')
    sink.down = true
    await expect(refreshRbacMode(undefined)).resolves.toBeDefined()
    expect(getRbacMode()).toBe('enforce')
    expect(describeRbacMode().reason).toBe('read_error')
  })

  it('a row deleted by hand still ends in enforce', async () => {
    await shadowInForce()
    await dbx.run("DELETE FROM system_config WHERE key = 'RBAC_MODE'")
    sink.down = true
    await expect(refreshRbacMode(undefined)).resolves.toBeDefined()
    expect(getRbacMode()).toBe('enforce')
  })

  it('the env brake still takes effect', async () => {
    await shadowInForce()
    sink.down = true
    await expect(refreshRbacMode('enforce')).resolves.toBeDefined()
    expect(getRbacMode()).toBe('enforce')
  })

  it('an unlogged shadow stays enforce and still gets its audit row and notice when the log line fails', async () => {
    await setSystemConfig('RBAC_MODE', 'shadow', 'db')
    sink.down = true
    await expect(refreshRbacMode(undefined)).resolves.toBeDefined()
    expect(getRbacMode()).toBe('enforce')
    const audits = (await dbx.get("SELECT COUNT(*) AS n FROM agent_audit_log WHERE action = 'security.rbac_shadow_unlogged'")) as { n: number }
    const notices = (await dbx.get("SELECT COUNT(*) AS n FROM agent_messages WHERE to_agent = 'main-agent'")) as { n: number }
    expect(audits.n).toBe(1)
    expect(notices.n).toBe(1)
  })

  it('a legitimate loosening is applied even when the log line and the notice both fail', async () => {
    await storeLogged('shadow')
    await testDdl(dbx, 'DROP TABLE agent_messages')
    sink.down = true
    await expect(refreshRbacMode(undefined)).resolves.toBeDefined()
    expect(getRbacMode()).toBe('shadow')
  })
})

describe('loadRbacMode with a failing log sink', () => {
  it('seeds, reads and returns the mode without throwing', async () => {
    sink.down = true
    let mode: string | undefined
    mode = await loadRbacMode('shadow')
    expect(mode).toBe('shadow')
  })

  it('a failing seed with a failing log still ends in enforce', async () => {
    await testDdl(dbx, 'DROP TABLE system_config')
    sink.down = true
    await expect(loadRbacMode('shadow')).resolves.toBeDefined()
    expect(getRbacMode()).toBe('enforce')
  })
})

describe('the refresh timer with a failing log sink', () => {
  it('keeps running and applies a tightening and then a read error', async () => {
    // Only the interval is faked (the pool keeps real timers); the read behind a tick takes real time, so wait for it.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const tickAndExpectMode = async (mode: 'shadow' | 'enforce') => {
      await vi.advanceTimersByTimeAsync(5000)
      await vi.waitFor(() => expect(getRbacMode()).toBe(mode))
    }
    await shadowInForce()
    startRbacModeRefresh(undefined)
    sink.down = true
    await storeLogged('enforce')
    await tickAndExpectMode('enforce')
    await storeLogged('shadow')
    await tickAndExpectMode('shadow')
    await testDdl(dbx, 'DROP TABLE system_config')
    await tickAndExpectMode('enforce')
    expect(vi.getTimerCount()).toBe(1)
  })
})
