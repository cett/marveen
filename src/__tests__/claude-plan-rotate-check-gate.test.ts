// The heartbeat gate of scripts/claude-plan-rotate-check.ts reads its two switches from the database on PostgreSQL.
// Before the boot was added, the read ran without it and saw only the file defaults: a switch turned on in the dashboard
// was invisible, and the rotation never ran. The cells write the switches through the same path the dashboard uses
// (setSystemConfig, which refreshes the synchronous cache the boot fills) and check what the gate sees.
// PostgreSQL only (useTestDb): the database is the subject.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { useTestDb } from './helpers/with-test-db.js'
import { deleteSystemConfig, setSystemConfig } from '../db/system-config.js'
import { rotationGateOpen, settingIsOn } from '../claude-plan-rotate-gate.js'

useTestDb()

const ROTATION = 'CLAUDE_ROTATION_ENABLED'
const ISOLATED = 'MAIN_AGENT_ISOLATED_CONFIG'

describe('claude-plan-rotate-check: the gate reads the database', () => {
  it('both switches on in the database: the gate opens', async () => {
    await setSystemConfig(ROTATION, '1')
    await setSystemConfig(ISOLATED, '1')
    expect(settingIsOn(ROTATION)).toBe(true)
    expect(rotationGateOpen()).toBe(true)
  })

  it('one switch off in the database: the gate stays closed', async () => {
    await setSystemConfig(ROTATION, '1')
    await setSystemConfig(ISOLATED, '0')
    expect(settingIsOn(ISOLATED)).toBe(false)
    expect(rotationGateOpen()).toBe(false)
  })

  it('a switch removed from the database falls back to its default, which is off: the gate stays closed', async () => {
    await setSystemConfig(ROTATION, '1')
    await setSystemConfig(ISOLATED, '1')
    expect(rotationGateOpen()).toBe(true)
    await deleteSystemConfig(ROTATION)
    await deleteSystemConfig(ISOLATED)
    expect(rotationGateOpen()).toBe(false)
  })

  // The cells above run on the test database, which fills the caches itself. The boot of the real script is what the fix
  // added, so it is pinned by its text: the boot comes before the check runs (remove it and this cell turns red).
  it('the script boots the database before it runs the check', () => {
    const src = readFileSync(path.resolve(__dirname, '..', '..', 'scripts', 'claude-plan-rotate-check.ts'), 'utf-8')
    const boot = src.indexOf("await bootPgBackend({ migrateUrl: '' })")
    const check = src.indexOf('    runCheck()\n')
    expect(boot).toBeGreaterThan(-1)
    expect(check).toBeGreaterThan(boot)
  })
})
