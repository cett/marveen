// The shared-roots consent stamp (stampFableOverageConsentSharedRoots) writes into the two worker config dirs. Those dirs
// must follow MAIN_AGENT_ID (workerHomeFor), not a fixed default path. The HOME is a throw-away dir, so
// no live worker dir is touched.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'agent-a',
}))
vi.mock('../settings-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../settings-store.js')>()),
  getEffectiveSettingValue: () => '0',
}))

import { stampFableOverageConsentSharedRoots } from '../web/agent-process-config.js'
import { workerHomeFor } from '../web/worker-home.js'

const ORG = '238d7fa8-0000-4000-8000-000000000000'
const OAUTH = JSON.stringify({ oauthAccount: { organizationUuid: ORG } })
const CONFIG_SUBDIR = '.claude-config'
const CONFIG_FILE = '.claude.json'

describe('stampFableOverageConsentSharedRoots uses the worker home of MAIN_AGENT_ID', () => {
  let home: string
  const saved = { HOME: process.env.HOME, FLEET_WORKER_DIR: process.env.FLEET_WORKER_DIR, FLEET_WORKER_DIR_FAST: process.env.FLEET_WORKER_DIR_FAST }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'shared-roots-home-'))
    process.env.HOME = home
    delete process.env.FLEET_WORKER_DIR
    delete process.env.FLEET_WORKER_DIR_FAST
  })
  afterEach(() => {
    process.env.HOME = saved.HOME
    if (saved.FLEET_WORKER_DIR === undefined) delete process.env.FLEET_WORKER_DIR; else process.env.FLEET_WORKER_DIR = saved.FLEET_WORKER_DIR
    if (saved.FLEET_WORKER_DIR_FAST === undefined) delete process.env.FLEET_WORKER_DIR_FAST; else process.env.FLEET_WORKER_DIR_FAST = saved.FLEET_WORKER_DIR_FAST
    rmSync(home, { recursive: true, force: true })
  })

  function seedConfig(dir: string): string {
    const cfg = join(dir, CONFIG_SUBDIR)
    mkdirSync(cfg, { recursive: true })
    const file = join(cfg, CONFIG_FILE)
    writeFileSync(file, OAUTH)
    return file
  }

  it('the worker dirs of a non-default id are the ones workerHomeFor derives, and they get the stamp', () => {
    expect(workerHomeFor('agent-a', 'slow')).toBe(join(home, '.agent-a-worker'))
    expect(workerHomeFor('agent-a', 'fast')).toBe(join(home, '.agent-a-worker-fast'))
    const slow = seedConfig(workerHomeFor('agent-a', 'slow'))
    const fast = seedConfig(workerHomeFor('agent-a', 'fast'))
    stampFableOverageConsentSharedRoots()
    expect(JSON.parse(readFileSync(slow, 'utf-8')).fableOverageConsentV2[ORG]).toBe(true)
    expect(JSON.parse(readFileSync(fast, 'utf-8')).fableOverageConsentV2[ORG]).toBe(true)
  })

  it('FLEET_WORKER_DIR overrides the derived slow dir, as before', () => {
    const override = join(home, 'custom-slow')
    process.env.FLEET_WORKER_DIR = override
    const file = seedConfig(override)
    stampFableOverageConsentSharedRoots()
    expect(JSON.parse(readFileSync(file, 'utf-8')).fableOverageConsentV2[ORG]).toBe(true)
    expect(existsSync(join(home, '.agent-a-worker'))).toBe(false)
  })
})
