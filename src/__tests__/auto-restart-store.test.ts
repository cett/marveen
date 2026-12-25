// DB-backed since migration 0058 (#985 group 3/8). Every test starts on a fresh database (useTestDb), so no
// cleanup of the agent_settings rows is needed between tests.
import { describe, it, expect } from 'vitest'
import { loadAgentSettingsCacheAsync } from '../db/agent-settings-cache.js'
import {
  readAutoRestartConfig,
  readAllAutoRestartConfigs,
  writeAutoRestartConfig,
} from '../web/auto-restart-store.js'
import { DEFAULT_AUTO_RESTART } from '../auto-restart.js'
import { seedDbx, useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

describe('readAutoRestartConfig', () => {
  it('returns disabled defaults when no row exists', () => {
    const cfg = readAutoRestartConfig('test-ar-agent-a')
    expect(cfg).toEqual(DEFAULT_AUTO_RESTART)
  })

  it('returns disabled defaults for an agent with no entry', async () => {
    await writeAutoRestartConfig('test-ar-other', { enabled: true })
    const cfg = readAutoRestartConfig('test-ar-agent-a')
    expect(cfg).toEqual(DEFAULT_AUTO_RESTART)
  })

  it('returns normalized config after write', async () => {
    await writeAutoRestartConfig('test-ar-agent-a', { enabled: true, cooldownSeconds: 60 })
    const cfg = readAutoRestartConfig('test-ar-agent-a')
    expect(cfg.enabled).toBe(true)
  })
})

describe('writeAutoRestartConfig', () => {
  it('normalizes and persists a config', async () => {
    const saved = await writeAutoRestartConfig('test-ar-agent-d', { enabled: true })
    expect(saved.enabled).toBe(true)
    const readBack = readAutoRestartConfig('test-ar-agent-d')
    expect(readBack.enabled).toBe(true)
  })

  it('overwrites an existing entry without affecting others', async () => {
    await writeAutoRestartConfig('test-ar-agent-a', { enabled: true })
    await writeAutoRestartConfig('test-ar-agent-d', { enabled: false })
    await writeAutoRestartConfig('test-ar-agent-a', { enabled: false })
    expect(readAutoRestartConfig('test-ar-agent-a').enabled).toBe(false)
    expect(readAutoRestartConfig('test-ar-agent-d').enabled).toBe(false)
  })

  it('survives a row whose setting_value is not valid JSON', async () => {
    // the raw INSERT bypasses the write-through cache (agent-settings-cache.ts): the cache is reloaded after it
    await seedDbx(dbx).run(
      `INSERT INTO agent_settings (agent_id, setting_key, setting_value, tenant_id) VALUES (?, 'auto_restart', '{not valid json}', 'default')`,
      'test-ar-agent-a',
    )
    await loadAgentSettingsCacheAsync()
    const cfg = readAutoRestartConfig('test-ar-agent-a')
    expect(cfg).toEqual(DEFAULT_AUTO_RESTART)
  })

  it('stamps the given tenant_id on the row', async () => {
    await writeAutoRestartConfig('test-ar-agent-t', { enabled: true }, 'tenant-a')
    const row = await seedDbx(dbx).get<{ tenant_id: string }>(
      `SELECT tenant_id FROM agent_settings WHERE agent_id = ? AND setting_key = 'auto_restart'`,
      'test-ar-agent-t',
    )
    expect(row?.tenant_id).toBe('tenant-a')
  })
})

describe('readAllAutoRestartConfigs', () => {
  it('returns every persisted agent normalized', async () => {
    await writeAutoRestartConfig('test-ar-agent-a', { enabled: true })
    await writeAutoRestartConfig('test-ar-agent-d', { enabled: false })
    const all = readAllAutoRestartConfigs()
    expect(all['test-ar-agent-a']!.enabled).toBe(true)
    expect(all['test-ar-agent-d']!.enabled).toBe(false)
  })
})
