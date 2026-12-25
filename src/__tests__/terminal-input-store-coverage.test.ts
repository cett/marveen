import { describe, it, expect } from 'vitest'
import { setSystemConfig } from '../db.js'
import { readTerminalInputEnabled, writeTerminalInputEnabled } from '../web/terminal-input-store.js'
import { useTestDb } from './helpers/with-test-db.js'

// DB-fixture pattern (#985 group 5/8): terminal-input-store.ts reads and writes the system_config row
// 'terminal_input_enabled' instead of store/terminal-input.json. Every test starts on a fresh database (useTestDb),
// so the row of one test never reaches the next one.
useTestDb()

describe('terminal-input-store', () => {
  it('readTerminalInputEnabled returns false when no row exists (safe OFF default)', () => {
    expect(readTerminalInputEnabled()).toBe(false)
  })

  it('readTerminalInputEnabled returns true when the row value is 1', async () => {
    await setSystemConfig('terminal_input_enabled', '1')
    expect(readTerminalInputEnabled()).toBe(true)
  })

  it('readTerminalInputEnabled returns false when the row value is 0', async () => {
    await setSystemConfig('terminal_input_enabled', '0')
    expect(readTerminalInputEnabled()).toBe(false)
  })

  it('readTerminalInputEnabled returns false for a malformed stored value (fail-closed)', async () => {
    await setSystemConfig('terminal_input_enabled', 'not-a-flag')
    expect(readTerminalInputEnabled()).toBe(false)
  })

  it('writeTerminalInputEnabled sets enabled:true and returns true', async () => {
    const result = await writeTerminalInputEnabled(true)
    expect(result).toBe(true)
  })

  it('writeTerminalInputEnabled sets enabled:false and returns false', async () => {
    const result = await writeTerminalInputEnabled(false)
    expect(result).toBe(false)
  })

  it('writeTerminalInputEnabled persists state readable by readTerminalInputEnabled', async () => {
    await writeTerminalInputEnabled(true)
    expect(readTerminalInputEnabled()).toBe(true)
  })
})
