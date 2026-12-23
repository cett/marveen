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
