// What one settings row shows, decided from its registry entry alone (a pure function: the settings page and its tests
// use the same answer).
//
// A read-only key (envOnly) is read from the .env file and the API refuses a saved value for it: its field is disabled
// and it never gets the "restart required" badge, because a save does nothing for it. Only an editable key that the
// registry marks requiresRestart gets that badge.

export function rowFlags(def) {
  const readOnly = def.envOnly === true
  return {
    readOnly,
    restartBadge: def.requiresRestart === true && !readOnly,
  }
}
