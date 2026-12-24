// The settings row: a read-only key (envOnly) gets no "restart required" badge and a disabled field; an editable key with
// requiresRestart gets the badge. The rule is the pure rowFlags() of the settings page, checked against the whole registry too.
// Neutral fixtures only (key names of the registry and two invented ones).
import { describe, it, expect } from 'vitest'
import { rowFlags } from '../../web/modules/settings-row-state.js'
import { SETTINGS_REGISTRY } from '../config-registry.js'

const base = { key: 'KEY-A', type: 'string', default: '', module: 'system', secret: false }

describe('rowFlags', () => {
  it('a read-only key with requiresRestart: no restart badge, the field is disabled', () => {
    expect(rowFlags({ ...base, envOnly: true, requiresRestart: true })).toEqual({ readOnly: true, restartBadge: false })
  })

  it('a read-only key without requiresRestart: neither', () => {
    expect(rowFlags({ ...base, envOnly: true, requiresRestart: false })).toEqual({ readOnly: true, restartBadge: false })
  })

  it('an editable key with requiresRestart: the restart badge, the field is editable', () => {
    expect(rowFlags({ ...base, requiresRestart: true })).toEqual({ readOnly: false, restartBadge: true })
  })

  it('an editable key without requiresRestart: no badge, editable', () => {
    expect(rowFlags({ ...base, requiresRestart: false })).toEqual({ readOnly: false, restartBadge: false })
  })

  it('a missing flag is false, not truthy by accident', () => {
    expect(rowFlags({ ...base })).toEqual({ readOnly: false, restartBadge: false })
  })
})

describe('rowFlags over the whole registry', () => {
  it('no read-only entry gets a restart badge, every editable requiresRestart entry does', () => {
    const readOnly = SETTINGS_REGISTRY.filter((d) => d.envOnly === true)
    expect(readOnly.length).toBeGreaterThan(0)
    for (const def of readOnly) expect(rowFlags(def).restartBadge, def.key).toBe(false)
    for (const def of SETTINGS_REGISTRY.filter((d) => d.envOnly !== true)) {
      expect(rowFlags(def).restartBadge, def.key).toBe(def.requiresRestart === true)
    }
  })
})
