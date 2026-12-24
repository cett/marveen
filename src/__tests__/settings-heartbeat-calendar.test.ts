import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SETTINGS_REGISTRY, getSettingDefinition, validateSettingValue } from '../config-registry.js'

describe('heartbeat calendar settings', () => {
  it('HEARTBEAT_CALENDAR_ACCOUNT is in the registry under the heartbeat module', () => {
    const def = getSettingDefinition('HEARTBEAT_CALENDAR_ACCOUNT')
    expect(def).toBeDefined()
    expect(def?.module).toBe('heartbeat')
    expect(def?.type).toBe('string')
    expect(def?.secret).toBe(false)
    expect(def?.requiresRestart).toBe(true)
    expect(def?.default).toBe('')
  })

  it('HEARTBEAT_CALENDAR_ACCOUNT accepts any string value including empty', () => {
    const def = getSettingDefinition('HEARTBEAT_CALENDAR_ACCOUNT')!
    expect(validateSettingValue(def, '').ok).toBe(true)
    expect(validateSettingValue(def, 'user@example.com').ok).toBe(true)
    expect(validateSettingValue(def, 'My Calendar Account').ok).toBe(true)
  })

  it('the removed heartbeat hour and calendar-id keys are no longer in the registry', () => {
    for (const key of ['HEARTBEAT_START_HOUR', 'HEARTBEAT_END_HOUR', 'HEARTBEAT_CALENDAR_ID']) {
      expect(getSettingDefinition(key), key).toBeUndefined()
    }
  })

  it('heartbeat module keeps the agent key before the calendar account key', () => {
    const heartbeatKeys = SETTINGS_REGISTRY
      .filter((s) => s.module === 'heartbeat')
      .map((s) => s.key)
    expect(heartbeatKeys).toContain('HEARTBEAT_AGENT_ENABLED')
    expect(heartbeatKeys).toContain('HEARTBEAT_CALENDAR_ACCOUNT')
    const agentIdx = heartbeatKeys.indexOf('HEARTBEAT_AGENT_ENABLED')
    const accountIdx = heartbeatKeys.indexOf('HEARTBEAT_CALENDAR_ACCOUNT')
    expect(accountIdx).toBeGreaterThan(agentIdx)
  })

  it('HEARTBEAT_AGENT_ENABLED defaults to off, the way the runtime reads an unset value', () => {
    // src/config.ts treats an empty/unset HEARTBEAT_AGENT_ENABLED as OFF. The registry default is what
    // /api/settings reports and what the doctor reads, so a default of '1' made both say "on" for an
    // agent that never starts.
    const def = getSettingDefinition('HEARTBEAT_AGENT_ENABLED')!
    expect(def.default).toBe('0')
    expect(['1', 'true', 'yes', 'on']).not.toContain(String(def.default).trim().toLowerCase())
    const configSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'config.ts'), 'utf-8')
    expect(configSrc).toMatch(/HEARTBEAT_AGENT_ENABLED =\s*\n?\s*\['1', 'true', 'yes', 'on'\]\.includes\(\(cfg\('HEARTBEAT_AGENT_ENABLED'\) \?\? ''\)/)
  })

  it('the calendar account key is not marked secret (UI must be able to show it)', () => {
    expect(getSettingDefinition('HEARTBEAT_CALENDAR_ACCOUNT')?.secret).toBe(false)
  })
})

// Wiring regression guard: the calendar account key is consumed as a boot-time
// const, so it MUST resolve through cfg() (the system_config DB layer) --
// a bare env[] read makes the Settings UI a dead control (the dashboard shows
// the saved value while the heartbeat never sees it).
describe('heartbeat calendar settings wiring (config.ts)', () => {
  it('the account key reads through cfg(), not bare env[]', () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
    const src = readFileSync(join(repoRoot, 'src', 'config.ts'), 'utf8')
    expect(src).toMatch(/HEARTBEAT_CALENDAR_ACCOUNT\s*=\s*\(cfg\('HEARTBEAT_CALENDAR_ACCOUNT'\)/)
    expect(src).not.toMatch(/env\['HEARTBEAT_CALENDAR_ACCOUNT'\]/)
  })
})
