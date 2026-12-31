// localStorage keys moved from the former "marveen" prefix to "fleet": read the old value, write the new key.
// A browser keeps its token and settings across the update; the first write moves the value over.

const TOKEN_KEY = 'fleet-dashboard-token'
const PREFIX = 'fleet.'

// The key the same value was stored under before, or null for a key that was never renamed.
export function legacyStorageKey(key) {
  if (key === TOKEN_KEY) return 'marveen-dashboard-token'
  return key.startsWith(PREFIX) ? 'marveen.' + key.slice(PREFIX.length) : null
}

export function storageGet(key) {
  const value = localStorage.getItem(key)
  if (value !== null) return value
  const legacy = legacyStorageKey(key)
  return legacy ? localStorage.getItem(legacy) : null
}

// Writes the new key and drops the old one, so there is at most one copy of a value (the token included).
export function storageSet(key, value) {
  localStorage.setItem(key, value)
  const legacy = legacyStorageKey(key)
  if (legacy) localStorage.removeItem(legacy)
}

// Removes both keys: a token removed on logout or on a 401 must not come back from the old key.
export function storageRemove(key) {
  localStorage.removeItem(key)
  const legacy = legacyStorageKey(key)
  if (legacy) localStorage.removeItem(legacy)
}
