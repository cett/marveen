// The synchronous write-through cache of agent_settings (migration 0058, #985 group 3/8), mirroring
// db-model-profile-map-cache.test.ts: reads come from memory (no db call at all), an (async) write is visible at once,
// and a direct table write is picked up only after an explicit reload. PostgreSQL only (PORTED): the cache is filled
// through the facade, and an unloaded cache is a loud error on that backend, not a silent table read.
//
// Cells that left this file: the importAgentSettingsFromFile cells (the boot-sync twin, SQLite only) moved to
// db-agent-settings-migration.test.ts, unchanged. The three SQLite connection-handle cells were dropped: initDatabase
// again gives an empty cache; a cache loaded for a closed connection is never served; without a loaded cache a read
// fails loudly on PostgreSQL. Their PostgreSQL counterpart is the backend epoch and the unloaded-reader cells of
// cache-owner.test.ts.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { useTestDb } from './helpers/with-test-db.js'
import { getAgentSetting, setAgentSetting, listAgentSettingsByKey } from '../db.js'
import { loadAgentSettingsCacheAsync } from '../db/agent-settings-cache.js'

const { dbx } = useTestDb()

const dbRow = (agentId: string, key: string) =>
  dbx.get('SELECT agent_id, setting_key, setting_value, tenant_id, updated_at FROM agent_settings WHERE agent_id = ? AND setting_key = ?', agentId, key)

afterEach(() => {
  vi.restoreAllMocks()
})

describe('reads come from the cache', () => {
  it('getAgentSetting and listAgentSettingsByKey make no db call', async () => {
    await setAgentSetting('agent-a', 'auto_restart', { enabled: true })
    const spies = [vi.spyOn(dbx, 'get'), vi.spyOn(dbx, 'all'), vi.spyOn(dbx, 'run'), vi.spyOn(dbx, 'exec')]
    expect(getAgentSetting('agent-a', 'auto_restart')?.setting_value).toBe(JSON.stringify({ enabled: true }))
    expect(getAgentSetting('agent-a', 'context_guard')).toBeUndefined()
    expect(listAgentSettingsByKey('auto_restart')).toEqual({ 'agent-a': { enabled: true } })
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('a returned row is a copy: changing it does not change the cache', async () => {
    await setAgentSetting('agent-a', 'auto_restart', { enabled: true })
    const row = getAgentSetting('agent-a', 'auto_restart')!
    row.setting_value = 'tampered'
    expect(getAgentSetting('agent-a', 'auto_restart')?.setting_value).not.toBe('tampered')
  })

  it('keys by (agent_id, setting_key): the same agent under two different keys does not collide', async () => {
    await setAgentSetting('agent-a', 'auto_restart', { enabled: true })
    await setAgentSetting('agent-a', 'context_guard', { enabled: false })
    expect(getAgentSetting('agent-a', 'auto_restart')?.setting_value).toBe(JSON.stringify({ enabled: true }))
    expect(getAgentSetting('agent-a', 'context_guard')?.setting_value).toBe(JSON.stringify({ enabled: false }))
  })
})

describe('write-through', () => {
  it('a write is visible at once, and is in the database with the same row', async () => {
    await setAgentSetting('agent-a', 'auto_restart', { enabled: true }, 'eszter')
    expect(getAgentSetting('agent-a', 'auto_restart')).toEqual(await dbRow('agent-a', 'auto_restart'))
    await setAgentSetting('agent-a', 'auto_restart', { enabled: false }, 'eszter')
    expect(getAgentSetting('agent-a', 'auto_restart')?.setting_value).toBe(JSON.stringify({ enabled: false }))
    expect(getAgentSetting('agent-a', 'auto_restart')).toEqual(await dbRow('agent-a', 'auto_restart'))
  })

  it('listAgentSettingsByKey reflects a write at once too', async () => {
    await setAgentSetting('agent-a', 'auto_restart', { enabled: true })
    await setAgentSetting('agent-b', 'auto_restart', { enabled: false })
    expect(listAgentSettingsByKey('auto_restart')).toEqual({ 'agent-a': { enabled: true }, 'agent-b': { enabled: false } })
  })
})

describe('the cache is loaded explicitly', () => {
  it('a row written straight into the table is seen after loadAgentSettingsCacheAsync()', async () => {
    await setAgentSetting('agent-a', 'auto_restart', { enabled: true })
    await dbx.run(`UPDATE agent_settings SET setting_value = '{"enabled":false}' WHERE agent_id = 'agent-a' AND setting_key = 'auto_restart'`)
    expect(getAgentSetting('agent-a', 'auto_restart')?.setting_value).toBe(JSON.stringify({ enabled: true })) // stale on purpose
    await loadAgentSettingsCacheAsync()
    expect(getAgentSetting('agent-a', 'auto_restart')?.setting_value).toBe('{"enabled":false}')
  })
})
