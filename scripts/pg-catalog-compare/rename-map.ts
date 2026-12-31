// The declared rename map: a JSON file of `{ "renames": [ { section, from, to, reason } ] }`. Its entries are the only
// names that may differ between the two databases. The file is validated here, before any database is read.
import { SECTIONS, type RenameEntry } from './compare.js'

const SECTION_SET: ReadonlySet<string> = new Set<string>(SECTIONS)

/** Parses and validates a parsed rename-map document. Throws with a message that names the bad entry. */
export function parseRenameMap(doc: unknown): RenameEntry[] {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new Error('rename map: the document must be a JSON object with a "renames" array')
  }
  const renames = (doc as { renames?: unknown }).renames
  if (!Array.isArray(renames)) throw new Error('rename map: "renames" must be an array (use [] for no renames)')
  return renames.map((raw, i) => {
    const at = `rename map entry ${i}`
    if (typeof raw !== 'object' || raw === null) throw new Error(`${at}: must be an object`)
    const e = raw as Record<string, unknown>
    if (e.section !== '*' && (typeof e.section !== 'string' || !SECTION_SET.has(e.section))) {
      throw new Error(`${at}: unknown section ${JSON.stringify(e.section)}`)
    }
    for (const field of ['from', 'to', 'reason'] as const) {
      if (typeof e[field] !== 'string' || (e[field] as string).trim() === '') {
        throw new Error(`${at}: "${field}" must be a non-empty string`)
      }
    }
    return { section: e.section as RenameEntry['section'], from: e.from as string, to: e.to as string, reason: e.reason as string }
  })
}
