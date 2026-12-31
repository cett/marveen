// The declared map: a JSON file of
//   { "renames": [ { section, from, to, reason } ],
//     "replacements": [ { section, key, from, to, reason } ],
//     "removed": [ { section: "seed-rows", key, sha16, reason } ] }
// `renames` maps a name of A to B's name (whole identifiers). `replacements` declares one row's value change, exact on
// both sides (for a change a rename cannot express, such as a removed column default). `removed` declares one seed row of
// A that B does not carry (a row that must not reach the baseline): it is found by its key and the sha16 of its text, so
// the content is never written in the map. Entries are the only differences the run allows. The file is validated here,
// before any database is read.
import { SECTIONS, type DeclaredReplacement, type DeclaredRemoval, type RenameEntry } from './compare.js'

const SECTION_SET: ReadonlySet<string> = new Set<string>(SECTIONS)

export interface DeclaredMap {
  renames: RenameEntry[]
  replacements: DeclaredReplacement[]
  removed: DeclaredRemoval[]
}

function requireText(e: Record<string, unknown>, at: string, fields: string[]): void {
  for (const field of fields) {
    if (typeof e[field] !== 'string') throw new Error(`${at}: "${field}" must be a string`)
    if (field === 'reason' && (e[field] as string).trim() === '') throw new Error(`${at}: "reason" must not be empty`)
    if (field !== 'reason' && (e[field] as string).length === 0) throw new Error(`${at}: "${field}" must not be empty`)
  }
}

/** Parses and validates a parsed declared-map document. Throws with a message that names the bad entry. */
export function parseRenameMap(doc: unknown): DeclaredMap {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new Error('rename map: the document must be a JSON object with a "renames" array')
  }
  const d = doc as { renames?: unknown; replacements?: unknown }
  if (!Array.isArray(d.renames)) throw new Error('rename map: "renames" must be an array (use [] for no renames)')
  if (d.replacements !== undefined && !Array.isArray(d.replacements)) {
    throw new Error('rename map: "replacements" must be an array when present')
  }

  const renames: RenameEntry[] = d.renames.map((raw, i) => {
    const at = `rename map entry ${i}`
    if (typeof raw !== 'object' || raw === null) throw new Error(`${at}: must be an object`)
    const e = raw as Record<string, unknown>
    if (e.section !== '*' && (typeof e.section !== 'string' || !SECTION_SET.has(e.section))) {
      throw new Error(`${at}: unknown section ${JSON.stringify(e.section)}`)
    }
    requireText(e, at, ['from', 'to', 'reason'])
    return { section: e.section as RenameEntry['section'], from: e.from as string, to: e.to as string, reason: e.reason as string }
  })

  const replacements: DeclaredReplacement[] = ((d.replacements ?? []) as unknown[]).map((raw, i) => {
    const at = `replacement entry ${i}`
    if (typeof raw !== 'object' || raw === null) throw new Error(`${at}: must be an object`)
    const e = raw as Record<string, unknown>
    if (typeof e.section !== 'string' || !SECTION_SET.has(e.section)) {
      throw new Error(`${at}: unknown section ${JSON.stringify(e.section)} (a replacement names one section, not '*')`)
    }
    requireText(e, at, ['key', 'from', 'to', 'reason'])
    if (e.from === e.to) throw new Error(`${at}: "from" and "to" are equal, nothing to declare`)
    return {
      section: e.section as DeclaredReplacement['section'],
      key: e.key as string,
      from: e.from as string,
      to: e.to as string,
      reason: e.reason as string,
    }
  })

  const removed: DeclaredRemoval[] = (((d as { removed?: unknown }).removed ?? []) as unknown[]).map((raw, i) => {
    const at = `removed entry ${i}`
    if (typeof raw !== 'object' || raw === null) throw new Error(`${at}: must be an object`)
    const e = raw as Record<string, unknown>
    if (e.section !== 'seed-rows') throw new Error(`${at}: a removal names section "seed-rows" (got ${JSON.stringify(e.section)})`)
    requireText(e, at, ['key', 'sha16', 'reason'])
    if (!/^[0-9a-f]{16}$/.test(e.sha16 as string)) throw new Error(`${at}: "sha16" must be 16 lowercase hex characters`)
    return { section: 'seed-rows', key: e.key as string, sha16: e.sha16 as string, reason: e.reason as string }
  })

  return { renames, replacements, removed }
}
