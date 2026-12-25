// DB-backed since migration 0058 (#985 group 3/8). Every test starts on a fresh database (useTestDb), so no
// cleanup of the agent_settings rows is needed between tests.
import { describe, it, expect } from 'vitest'
import { loadAgentSettingsCacheAsync } from '../db/agent-settings-cache.js'
import {
  readContextGuardConfig,
  readAllContextGuardConfigs,
  writeContextGuardConfig,
} from '../web/context-guard-store.js'
import { DEFAULT_CONTEXT_GUARD } from '../context-guard.js'
import { seedDbx, useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

describe('readContextGuardConfig', () => {
  it('returns disabled defaults when no row exists', () => {
    expect(readContextGuardConfig('test-cg-agent-a')).toEqual(DEFAULT_CONTEXT_GUARD)
  })

  it('returns disabled defaults for an agent with no entry', async () => {
    await writeContextGuardConfig('test-cg-other', { enabled: true })
    expect(readContextGuardConfig('test-cg-agent-a')).toEqual(DEFAULT_CONTEXT_GUARD)
  })

  it('returns the stored value after a write', async () => {
    await writeContextGuardConfig('test-cg-agent-a', { enabled: true })
    expect(readContextGuardConfig('test-cg-agent-a').enabled).toBe(true)
  })
})

describe('writeContextGuardConfig', () => {
  it('normalizes and persists a config', async () => {
    const saved = await writeContextGuardConfig('test-cg-agent-d', { enabled: true })
    expect(saved.enabled).toBe(true)
    expect(readContextGuardConfig('test-cg-agent-d').enabled).toBe(true)
  })

  it('overwrites an existing entry without affecting others', async () => {
    await writeContextGuardConfig('test-cg-agent-a', { enabled: true })
    await writeContextGuardConfig('test-cg-agent-d', { enabled: false })
    await writeContextGuardConfig('test-cg-agent-a', { enabled: false })
    expect(readContextGuardConfig('test-cg-agent-a').enabled).toBe(false)
    expect(readContextGuardConfig('test-cg-agent-d').enabled).toBe(false)
  })

  it('survives a row whose setting_value is not valid JSON', async () => {
    // the raw INSERT bypasses the write-through cache (agent-settings-cache.ts): the cache is reloaded after it
    await seedDbx(dbx).run(
      `INSERT INTO agent_settings (agent_id, setting_key, setting_value, tenant_id) VALUES (?, 'context_guard', 'INVALID', 'default')`,
      'test-cg-agent-a',
    )
    await loadAgentSettingsCacheAsync()
    expect(readContextGuardConfig('test-cg-agent-a')).toEqual(DEFAULT_CONTEXT_GUARD)
  })

  it('stamps the given tenant_id on the row', async () => {
    await writeContextGuardConfig('test-cg-agent-t', { enabled: true }, 'tenant-b')
    const row = await seedDbx(dbx).get<{ tenant_id: string }>(
      `SELECT tenant_id FROM agent_settings WHERE agent_id = ? AND setting_key = 'context_guard'`,
      'test-cg-agent-t',
    )
    expect(row?.tenant_id).toBe('tenant-b')
  })
})

describe('readAllContextGuardConfigs', () => {
  it('returns every persisted agent, normalized', async () => {
    await writeContextGuardConfig('test-cg-agent-a', { enabled: true })
    await writeContextGuardConfig('test-cg-agent-d', { enabled: false })
    const all = readAllContextGuardConfigs()
    expect(all['test-cg-agent-a']?.enabled).toBe(true)
    expect(all['test-cg-agent-d']?.enabled).toBe(false)
  })
})
