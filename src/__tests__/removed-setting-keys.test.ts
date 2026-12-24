// Keys whose dashboard row was removed: no registry entry, no description in either language file, and still on the
// purge list so an old stored row is removed at boot. Only the keys removed so far are listed here.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { SETTINGS_REGISTRY } from '../config-registry.js'
import { INERT_PURGE_KEYS } from '../db/inert-settings-purge.js'

const REMOVED = ['DEFAULT_REVERT_AFTER_MINUTES', 'HEARTBEAT_INTERVAL_MS', 'HEARTBEAT_START_HOUR', 'HEARTBEAT_END_HOUR', 'HEARTBEAT_CALENDAR_ID']
const LANG_FILES = [
  new URL('../../web/lang/en.js', import.meta.url),
  new URL('../../web/lang/hu.js', import.meta.url),
]

describe('removed setting keys', () => {
  for (const key of REMOVED) {
    it(`${key}: not in the registry`, () => {
      expect(SETTINGS_REGISTRY.map((d) => d.key)).not.toContain(key)
    })

    it(`${key}: no description in either language file`, () => {
      for (const file of LANG_FILES) {
        expect(readFileSync(file, 'utf-8'), file.pathname).not.toContain(`'settings.desc.${key}'`)
      }
    })

    it(`${key}: still on the purge list, so an old stored row is removed`, () => {
      expect(INERT_PURGE_KEYS).toContain(key)
    })
  }
})
