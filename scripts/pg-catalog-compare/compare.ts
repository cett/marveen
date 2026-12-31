// Pure comparison of two PostgreSQL catalog readings. No database here: the readings come from queries.ts; the unit
// tests feed fixtures straight in.
//
// Rules:
//   - a row is (key, value); a section is a MULTISET of rows, so a duplicate counts and a missing copy is a difference;
//   - a difference is any row that is not matched on both sides, EXCEPT where a declared rename maps A's name to B's name;
//   - renames are applied to A only, and only to whole identifiers (a name next to a letter, digit or underscore does not
//     match); a rename that matches nothing in A is stale and fails the run, so an old entry cannot hide later drift;
//   - an empty section fails the run unless it is declared empty with a reason (EXPECTED_EMPTY), so an empty comparison
//     cannot pass by accident; a declared-empty section that has rows also fails.
//
// The run is OK only when there are no problems and no differences.
import { createHash } from 'node:crypto'

/** Every section the comparison reads, in report order. */
export const SECTIONS = [
  'tables',
  'columns',
  'constraints',
  'indexes',
  'sequences',
  'types',
  'views',
  'functions',
  'triggers',
  'policies',
  'ownership',
  'grants',
  'default-privileges',
  'extensions',
  'text-search',
  'settings',
  'partitions',
  'seed-rows',
] as const

export type SectionName = (typeof SECTIONS)[number]

export interface CatalogRow {
  key: string
  value: string
}

export type CatalogReading = Record<SectionName, CatalogRow[]>

export interface RenameEntry {
  /** the section the rename applies to, or '*' for every section */
  section: SectionName | '*'
  /** a name as A has it */
  from: string
  /** the same name as B has it */
  to: string
  /** why the two databases carry different names (required, printed in the report) */
  reason: string
}

/**
 * Sections that are empty ON PURPOSE for the chain, with the reason. Each one is named: an empty section that is not
 * listed here fails the run, and a listed one that has rows fails it too.
 */
export const EXPECTED_EMPTY: Partial<Record<SectionName, string>> = {
  types: 'the chain creates no enum, domain or composite type (checked on the chain, 2026-12-31)',
  views: 'the chain creates no view or materialized view (checked on the chain, 2026-12-31)',
  settings: 'the chain sets no role or database setting (ALTER ROLE / DATABASE ... SET), checked 2026-12-31',
  partitions: 'the chain creates no partitioned table, so rule P1 has nothing to normalize yet',
}

export interface Multi {
  key: string
  value: string
  /** how many more copies one side has than the other */
  count: number
}

export interface SectionReport {
  section: SectionName
  countA: number
  countB: number
  onlyA: Multi[]
  onlyB: Multi[]
  /** not read (catalog-only run): not compared, never counted as same */
  skipped: boolean
}

export interface RenameUse {
  entry: RenameEntry
  occurrences: number
  /** the rename's section was skipped, so zero matches are not a stale entry (it was not checked) */
  unchecked: boolean
}

export interface CompareReport {
  /** no problems and no difference in the sections that were compared (a skipped section does not make this false) */
  ok: boolean
  sections: SectionReport[]
  renameUses: RenameUse[]
  /** stale renames, empty sections that are not declared, declared-empty sections with rows */
  problems: string[]
  /** sections that were not read: a run with any of them is not a full match, even when `ok` */
  skipped: SectionName[]
  /** seed rows of A that the declared removals took out (shown as a count and the hash, never as content) */
  removed: DeclaredRemoval[]
  /** declarations that were not checked because their section was not read (catalog-only): listed, never counted as applied */
  unchecked: string[]
  /** sequence positions that were not compared (the switch): "A sequence <name>" / "B sequence <name>", never a value */
  positionsNotCompared: string[]
  /** how many declarations the map held (the summary line of the report: what the run was allowed to differ by) */
  declared: { renames: number; replacements: number; removed: number }
}

/**
 * A declared change of one row's value (T2): the row is found by its key in A (after the renames), its value must be
 * exactly `from`, and it is compared as `to`. Used where a rename cannot express the change, e.g. a removed column
 * default. Exact on both sides: a `from` that does not match, or a `to` that B does not have, is a difference.
 */
export interface DeclaredReplacement {
  section: SectionName
  key: string
  from: string
  to: string
  reason: string
}

/**
 * A declared removal of one seed row of A (a row B must not carry, e.g. a private value). The row is found by its key
 * and the sha16 of its text in A; exactly one such row is removed. The content is never in the map, only its hash.
 */
export interface DeclaredRemoval {
  section: 'seed-rows'
  key: string
  sha16: string
  reason: string
}

export interface CompareOptions {
  renames?: RenameEntry[]
  replacements?: DeclaredReplacement[]
  removed?: DeclaredRemoval[]
  expectedEmpty?: Partial<Record<SectionName, string>>
  /** sections that were not read (catalog-only): skipped, not compared, not an empty-section problem */
  skipped?: SectionName[]
  /**
   * The sequence POSITIONS are not compared (--ignore-sequence-positions). A live database renamed in place has positions
   * that differ from a fresh baseline's, and that is not a difference in the schema. Only the position is removed: the
   * type, start, increment, bounds, cache and cycle are still compared. Every ignored position is listed in the report.
   */
  ignoreSequencePositions?: boolean
}

/**
 * Removes the declared seed rows from A's reading. A removal that matches no single row of A is a problem (stale). A
 * removal whose section was not read (catalog-only) is not checked: it is listed as unchecked, never as stale.
 */
export function applyRemovals(
  reading: CatalogReading,
  removals: DeclaredRemoval[],
  skipped: SectionName[] = [],
): { reading: CatalogReading; problems: string[]; applied: DeclaredRemoval[]; unchecked: DeclaredRemoval[] } {
  const problems: string[] = []
  const applied: DeclaredRemoval[] = []
  const unchecked: DeclaredRemoval[] = []
  let current: CatalogReading = reading
  for (const r of removals) {
    if (skipped.includes(r.section)) {
      unchecked.push(r)
      continue
    }
    const rows = current[r.section] ?? []
    const hits = rows.filter((row) => row.key === r.key && sha16(row.value) === r.sha16)
    if (hits.length !== 1) {
      problems.push(`declared removal ${r.section} ${r.key} (sha16 ${r.sha16}): ${hits.length} row(s) in A (need exactly 1): stale or wrong declaration`)
      continue
    }
    const first = rows.indexOf(hits[0]!)
    current = { ...current, [r.section]: rows.filter((_, i) => i !== first) }
    applied.push(r)
  }
  return { reading: current, problems, applied, unchecked }
}

/**
 * Applies the declared replacements to A's reading. A replacement that matches no single row of A is a problem. A
 * replacement in a section that was not read (catalog-only) is listed as unchecked, never as stale.
 */
export function applyReplacements(
  reading: CatalogReading,
  replacements: DeclaredReplacement[],
  skipped: SectionName[] = [],
): { reading: CatalogReading; problems: string[]; applied: DeclaredReplacement[]; unchecked: DeclaredReplacement[] } {
  const problems: string[] = []
  const applied: DeclaredReplacement[] = []
  const unchecked: DeclaredReplacement[] = []
  let current: CatalogReading = reading
  for (const r of replacements) {
    if (skipped.includes(r.section)) {
      unchecked.push(r)
      continue
    }
    const rows = current[r.section] ?? []
    const hits = rows.filter((row) => row.key === r.key && row.value === r.from)
    if (hits.length !== 1) {
      problems.push(`declared change ${r.section} ${r.key}: ${hits.length} row(s) in A with the declared value (need exactly 1): stale or wrong declaration`)
      continue
    }
    let replaced = false
    const next = rows.map((row) => {
      if (!replaced && row.key === r.key && row.value === r.from) {
        replaced = true
        return { key: row.key, value: r.to }
      }
      return row
    })
    current = { ...current, [r.section]: next }
    applied.push(r)
  }
  return { reading: current, problems, applied, unchecked }
}

const NAME_TOKEN = /^[A-Za-z0-9_.]+$/

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Applies the declared renames to A's reading. Returns the renamed reading, how many times each rename matched, and the
 * problems (a stale rename, a rename whose names are not plain identifiers).
 */
export function applyRenames(
  reading: CatalogReading,
  renames: RenameEntry[],
  skipped: SectionName[] = [],
): { reading: CatalogReading; uses: RenameUse[]; problems: string[] } {
  const problems: string[] = []
  const uses: RenameUse[] = []
  let current: CatalogReading = reading
  for (const entry of renames) {
    if (!NAME_TOKEN.test(entry.from) || !NAME_TOKEN.test(entry.to)) {
      problems.push(`rename ${entry.from} -> ${entry.to}: names must be plain identifiers (letters, digits, _ and .)`)
      continue
    }
    if (entry.from === entry.to) {
      problems.push(`rename ${entry.from} -> ${entry.to}: the two names are equal, nothing to declare`)
      continue
    }
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(entry.from)}(?![A-Za-z0-9_])`, 'g')
    // a skipped section is not read, so a rename that reaches it cannot be checked against it
    const sections: SectionName[] = (entry.section === '*' ? [...SECTIONS] : [entry.section]).filter((s) => !skipped.includes(s))
    const reachesSkipped = entry.section === '*' ? skipped.length > 0 : skipped.includes(entry.section)
    let occurrences = 0
    const next = { ...current } as CatalogReading
    for (const section of sections) {
      next[section] = current[section].map((row) => {
        occurrences += (row.key.match(re)?.length ?? 0) + (row.value.match(re)?.length ?? 0)
        return { key: row.key.replace(re, entry.to), value: row.value.replace(re, entry.to) }
      })
    }
    const unchecked = reachesSkipped && occurrences === 0
    uses.push({ entry, occurrences, unchecked })
    if (occurrences === 0 && !unchecked) {
      problems.push(`rename ${entry.from} -> ${entry.to} (${entry.section}) matched nothing in A: stale entry, remove it`)
    }
    current = next
  }
  return { reading: current, uses, problems }
}

function emptyReading(): CatalogReading {
  return Object.fromEntries(SECTIONS.map((s) => [s, []])) as unknown as CatalogReading
}

/** Compares A (renamed by the declared map) with B. Pure: the same inputs always give the same report. */
export function compareSnapshots(a: CatalogReading, b: CatalogReading, opts: CompareOptions = {}): CompareReport {
  const expectedEmpty = opts.expectedEmpty ?? EXPECTED_EMPTY
  const skipped = opts.skipped ?? []
  // removals first, on A's own text: their hash is the hash of the row as A holds it
  const removal = applyRemovals(a, opts.removed ?? [], skipped)
  const renamed0 = applyRenames(removal.reading, opts.renames ?? [], skipped)
  const replaced = applyReplacements(renamed0.reading, opts.replacements ?? [], skipped)
  const renamed = { reading: replaced.reading, uses: renamed0.uses, problems: [...renamed0.problems, ...replaced.problems] }
  const unchecked = [
    ...removal.unchecked.map((r) => `removal ${r.key} (sha16 ${r.sha16}): section ${r.section} was not read`),
    ...replaced.unchecked.map((r) => `change ${r.key}: section ${r.section} was not read`),
  ]
  const problems: string[] = [...removal.problems, ...renamed.problems]
  const sections: SectionReport[] = []
  const positionsNotCompared: string[] = []
  const bReading = b ?? emptyReading()

  for (const section of SECTIONS) {
    if (skipped.includes(section)) {
      // not read on either side: nothing is compared, and it is not reported as same or as an empty section
      sections.push({ section, countA: 0, countB: 0, onlyA: [], onlyB: [], skipped: true })
      continue
    }
    // the switch: a sequence's position is taken out of its value on both sides, and each one is listed as not compared
    const view = (rows: CatalogRow[], side: 'A' | 'B'): CatalogRow[] => {
      if (!opts.ignoreSequencePositions || section !== 'sequences') return rows
      return rows.map((r) => {
        if (POSITION_PART.test(r.value)) positionsNotCompared.push(`${side} sequence ${r.key.replace(/^sequence /, '')}`)
        return { key: r.key, value: stripSequencePosition(r.value) }
      })
    }
    const rowsA = view(renamed.reading[section] ?? [], 'A')
    const rowsB = view(bReading[section] ?? [], 'B')
    const counts = new Map<string, { key: string; value: string; a: number; b: number }>()
    for (const r of rowsA) {
      const id = `${r.key}\u0000${r.value}`
      const e = counts.get(id) ?? { key: r.key, value: r.value, a: 0, b: 0 }
      e.a++
      counts.set(id, e)
    }
    for (const r of rowsB) {
      const id = `${r.key}\u0000${r.value}`
      const e = counts.get(id) ?? { key: r.key, value: r.value, a: 0, b: 0 }
      e.b++
      counts.set(id, e)
    }
    const onlyA: Multi[] = []
    const onlyB: Multi[] = []
    for (const e of counts.values()) {
      if (e.a > e.b) onlyA.push({ key: e.key, value: e.value, count: e.a - e.b })
      if (e.b > e.a) onlyB.push({ key: e.key, value: e.value, count: e.b - e.a })
    }
    onlyA.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
    onlyB.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))

    const reason = expectedEmpty[section]
    if (rowsA.length === 0 && reason === undefined) {
      problems.push(`section ${section} is empty in A and not declared empty: an empty section must not pass silently`)
    }
    if (rowsA.length > 0 && reason !== undefined) {
      problems.push(`section ${section} is declared empty (${reason}) but has ${rowsA.length} row(s) in A: remove the declaration`)
    }
    sections.push({ section, countA: rowsA.length, countB: rowsB.length, onlyA, onlyB, skipped: false })
  }

  const diffs = sections.reduce((n, s) => n + s.onlyA.length + s.onlyB.length, 0)
  return {
    ok: problems.length === 0 && diffs === 0,
    sections,
    renameUses: renamed.uses,
    problems,
    skipped: [...skipped],
    positionsNotCompared,
    removed: removal.applied,
    unchecked,
    declared: {
      renames: (opts.renames ?? []).length,
      replacements: (opts.replacements ?? []).length,
      removed: (opts.removed ?? []).length,
    },
  }
}

/** The sequences section ends its value with " position=<last value or 'not called'>" (queries.ts). */
const POSITION_PART = / position=[\s\S]*$/

/** A sequence value with its position replaced by a fixed text: the rest of the definition is kept as it is. */
export function stripSequencePosition(value: string): string {
  return value.replace(POSITION_PART, ' position=<not compared>')
}

const MAX_VALUE = 240

/** Display only: a multi-line definition is shown on one line. The comparison itself uses the exact text. */
function clip(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > MAX_VALUE ? `${one.slice(0, MAX_VALUE)}...` : one
}

/** A short hash of a text: the seed rows are compared as text and shown as this hash, so their content is never printed. */
export function sha16(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 16)
}

/** What the report shows of a value: a seed row is its hash only (the content is not printed); anything else is clipped. */
function shown(section: SectionName, value: string): string {
  return section === 'seed-rows' ? `row sha256:${sha16(value)}` : clip(value)
}

/** The report as plain text lines: one line per section, then each difference and each problem. */
export function formatReport(report: CompareReport): string {
  const lines: string[] = []
  for (const s of report.sections) {
    if (s.skipped) {
      // a skipped section prints no counts: nothing was read, so a count would look like a comparison
      lines.push(`${s.section.padEnd(20)} SKIPPED (catalog-only: rows not read, not compared)`)
      continue
    }
    const diffs = s.onlyA.length + s.onlyB.length
    const status = diffs === 0 && s.countA > 0 ? 'same' : diffs === 0 ? 'same (empty, declared)' : `${diffs} difference(s)`
    lines.push(`${s.section.padEnd(20)} A=${String(s.countA).padStart(5)} B=${String(s.countB).padStart(5)}  ${status}`)
    for (const d of s.onlyA) lines.push(`    only in A (x${d.count}): ${d.key} | ${shown(s.section, d.value)}`)
    for (const d of s.onlyB) lines.push(`    only in B (x${d.count}): ${d.key} | ${shown(s.section, d.value)}`)
  }
  for (const u of report.renameUses) {
    const note = u.unchecked ? ' (not checked: its section was skipped)' : ''
    lines.push(`rename ${u.entry.from} -> ${u.entry.to} (${u.entry.section}): ${u.occurrences} match(es) in A${note}; reason: ${u.entry.reason}`)
  }
  for (const r of report.removed) lines.push(`removed ${r.key} (sha16 ${r.sha16}): declared, not carried over; reason: ${r.reason}`)
  for (const u of report.unchecked) lines.push(`not checked: ${u}`)
  lines.push(
    `DECLARED: ${report.declared.renames} rename(s), ${report.declared.replacements} replacement(s), ${report.declared.removed} removal(s); ` +
    `removals applied to A: ${report.removed.length}`,
  )
  for (const p of report.problems) lines.push(`PROBLEM: ${p}`)
  if (report.positionsNotCompared.length > 0) {
    lines.push(
      `SEQUENCE POSITIONS NOT COMPARED (--ignore-sequence-positions): ${report.positionsNotCompared.length} row(s): ` +
      report.positionsNotCompared.join('; '),
    )
  }
  if (!report.ok) lines.push('RESULT: FAILED')
  else if (report.skipped.length > 0 && report.positionsNotCompared.length === 0) lines.push('RESULT: CATALOG OK, ROWS NOT COMPARED (not a full match)')
  else if (report.skipped.length === 0 && report.positionsNotCompared.length > 0) lines.push('RESULT: OK, SEQUENCE POSITIONS NOT COMPARED (not a full match)')
  else if (report.skipped.length > 0) lines.push('RESULT: CATALOG OK, ROWS NOT COMPARED, SEQUENCE POSITIONS NOT COMPARED (not a full match)')
  else lines.push('RESULT: OK')
  return lines.join('\n')
}
