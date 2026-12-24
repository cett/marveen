// The options of an enumerated setting in the dashboard: the allowed values, plus the value in force when that value is off the
// list (a .env value such as 7 for BACKUP_KEEP, whose choice is 10/30/60/180). It is shown and selected, never replaced by the
// first option. An all-numeric list stays in numeric order. Pure: no DOM, so the rule is unit-tested without a browser.

/** @param {string[]} valueSet the allowed values, in their order
 *  @param {string} current the value in force
 *  @returns {string[]} the options to show, in order */
export function enumOptions(valueSet, current) {
  if (current === '' || valueSet.includes(current)) return [...valueSet]
  const out = [...valueSet, current]
  if (out.every((v) => /^\d+$/.test(v))) out.sort((a, b) => Number(a) - Number(b))
  return out
}
