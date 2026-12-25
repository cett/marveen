// The two switches that gate the plan rotation heartbeat (scripts/claude-plan-rotate-check.ts). They are read from the
// settings store: on PostgreSQL that is the system_config row, so the caller must have booted the database first.
import { getEffectiveSettingValue } from './settings-store.js'

/** A switch is on when its effective value is `1`. */
export function settingIsOn(key: string): boolean {
  try { return String(getEffectiveSettingValue(key)) === '1' } catch { return false }
}

/** Both switches on: the rotation may run. */
export function rotationGateOpen(): boolean {
  return settingIsOn('CLAUDE_ROTATION_ENABLED') && settingIsOn('MAIN_AGENT_ISOLATED_CONFIG')
}
