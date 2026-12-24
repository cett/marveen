// The description text of one Settings row. Kept out of settings.js so that the rule
// (translation first, then the registry description, never the raw key) can be tested
// without the rest of the settings view.
import { tOr } from './i18n.js'

/** @param {{ key: string, description: string }} def a registry entry */
export function settingDescText(def) {
  return tOr('settings.desc.' + def.key, def.description)
}
