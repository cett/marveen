// Reads the card editor's percent field for a save.
//
// A number input holding text that is not a number (for example "5e" or "-") reports an empty value, so a
// plain value read would send null and silently clear the stored percent. The browser marks such a field
// with validity.badInput: the save must stop there, and an empty field that is NOT bad input stays a
// deliberate clear (null).

/**
 * @param {{ value: string, validity?: { badInput?: boolean } }} input the percent <input>
 * @returns {{ ok: true, value: number | null } | { ok: false }}
 *   ok false: the field holds text that is not a number, nothing may be saved.
 *   value null: the field is empty on purpose (not stated), value a number otherwise.
 */
export function progressFromInput(input) {
  if (input.validity && input.validity.badInput) return { ok: false }
  const raw = input.value
  if (raw === '') return { ok: true, value: null }
  return { ok: true, value: Number(raw) }
}

/**
 * The percent the board shows for a card. The stored value is never changed: a done card with a stated percent
 * shows 100% (the rule of the board), any other card shows its stated percent, and no stated percent shows nothing.
 * @param {{ status?: string, progress?: unknown }} card
 * @returns {number | null} null: show no percent
 */
export function displayedProgress(card) {
  if (card.status === 'done' && Number.isInteger(card.progress)) return 100
  return Number.isInteger(card.progress) ? card.progress : null
}
