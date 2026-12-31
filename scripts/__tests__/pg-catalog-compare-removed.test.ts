// Unit cells of the declared removals of seed rows (the `removed` entries of the rename map), and of what keeps a private
// row from hiding: no database, the readings are fixtures. A removal takes exactly one row of A out, found by its key and
// the sha16 of its text; a stale or ambiguous declaration fails the run; a row that B keeps is a difference; a catalog-only
// run does not check the declarations of a section it did not read.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  applyRemovals,
  applyReplacements,
  compareSnapshots,
  formatReport,
  sha16,
  SECTIONS,
  type CatalogReading,
  type CatalogRow,
  type SectionName,
} from '../pg-catalog-compare/compare.js'
import { parseRenameMap } from '../pg-catalog-compare/rename-map.js'

const EGRESS = 'seed public.egress_allowlist'
const KEEP: CatalogRow = { key: EGRESS, value: '{"id":1,"value":"agent-a.example"}' }
const DROP: CatalogRow = { key: EGRESS, value: '{"id":2,"value":"private-a.example"}' }

function reading(seedRows: CatalogRow[]): CatalogReading {
  return Object.fromEntries(SECTIONS.map((s) => [s, s === 'seed-rows' ? seedRows : []])) as unknown as CatalogReading
}

// every section but seed-rows is empty on purpose in these fixtures
const EXPECTED_EMPTY: Partial<Record<SectionName, string>> = Object.fromEntries(
  SECTIONS.filter((s) => s !== 'seed-rows').map((s) => [s, 'fixture: empty on purpose']),
) as Partial<Record<SectionName, string>>

const REMOVAL = { section: 'seed-rows' as const, key: EGRESS, sha16: sha16(DROP.value), reason: 'private row, not carried over' }

describe('parseRenameMap: removed entries', () => {
  it('accepts a removal with a 16-hex hash and a reason', () => {
    const map = parseRenameMap({ renames: [], removed: [{ section: 'seed-rows', key: EGRESS, sha16: sha16(DROP.value), reason: 'why' }] })
    expect(map.removed).toEqual([{ section: 'seed-rows', key: EGRESS, sha16: sha16(DROP.value), reason: 'why' }])
  })

  it('refuses another section, a malformed hash and an empty reason', () => {
    expect(() => parseRenameMap({ renames: [], removed: [{ section: 'columns', key: EGRESS, sha16: '0123456789abcdef', reason: 'x' }] })).toThrow('section "seed-rows"')
    expect(() => parseRenameMap({ renames: [], removed: [{ section: 'seed-rows', key: EGRESS, sha16: 'ABC', reason: 'x' }] })).toThrow('16 lowercase hex')
    expect(() => parseRenameMap({ renames: [], removed: [{ section: 'seed-rows', key: EGRESS, sha16: '0123456789abcdef', reason: ' ' }] })).toThrow('"reason" must not be empty')
  })
})

describe('applyRemovals', () => {
  it('takes exactly the declared row out of A', () => {
    const r = applyRemovals(reading([KEEP, DROP]), [REMOVAL])
    expect(r.problems).toEqual([])
    expect(r.reading['seed-rows']).toEqual([KEEP])
    expect(r.applied).toHaveLength(1)
  })

  it('is stale when no row of A has the declared hash (a changed row cannot hide behind an old entry)', () => {
    const r = applyRemovals(reading([KEEP]), [REMOVAL])
    expect(r.problems).toHaveLength(1)
    expect(r.problems[0]).toContain('stale or wrong declaration')
  })

  it('is a problem when two rows match (one declaration removes one row)', () => {
    const r = applyRemovals(reading([DROP, DROP]), [REMOVAL])
    expect(r.problems).toHaveLength(1)
    expect(r.reading['seed-rows']).toHaveLength(2)
  })

  it('a catalog-only run (section not read) does not check it: unchecked, never stale', () => {
    const r = applyRemovals(reading([]), [REMOVAL], ['seed-rows'])
    expect(r.problems).toEqual([])
    expect(r.applied).toEqual([])
    expect(r.unchecked).toEqual([REMOVAL])
  })
})

describe('applyReplacements in a catalog-only run', () => {
  const CHANGE = { section: 'seed-rows' as const, key: 'seed public.schema_version', from: 'old', to: 'new', reason: 'r' }

  it('a replacement in a section that was not read is unchecked, not stale', () => {
    const r = applyReplacements(reading([]), [CHANGE], ['seed-rows'])
    expect(r.problems).toEqual([])
    expect(r.unchecked).toEqual([CHANGE])
  })
})

describe('compareSnapshots with a declared removal', () => {
  it('passes when A has one more row and that row is the declared one', () => {
    const report = compareSnapshots(reading([KEEP, DROP]), reading([KEEP]), { removed: [REMOVAL], expectedEmpty: EXPECTED_EMPTY })
    expect(report.ok).toBe(true)
    expect(report.removed).toHaveLength(1)
    expect(formatReport(report)).toContain('removed seed public.egress_allowlist (sha16')
    // the content is never printed: only the key and the hash
    expect(formatReport(report)).not.toContain('private-a.example')
  })

  it('still fails when the extra row is not declared', () => {
    const report = compareSnapshots(reading([KEEP, DROP]), reading([KEEP]), { expectedEmpty: EXPECTED_EMPTY })
    expect(report.ok).toBe(false)
  })

  it('a private row that B keeps is a difference even when it is declared removed from A (the declaration cannot hide it)', () => {
    const report = compareSnapshots(reading([KEEP, DROP]), reading([KEEP, DROP]), { removed: [REMOVAL], expectedEmpty: EXPECTED_EMPTY })
    expect(report.ok).toBe(false)
    const seed = report.sections.find((s) => s.section === 'seed-rows')!
    expect(seed.onlyB).toEqual([{ key: EGRESS, value: DROP.value, count: 1 }])
    expect(formatReport(report)).toContain('only in B (x1): seed public.egress_allowlist | row sha256:')
  })

  it('a catalog-only run is not a full match: skipped section, unchecked declaration, no problem', () => {
    const report = compareSnapshots(reading([]), reading([]), { removed: [REMOVAL], skipped: ['seed-rows'], expectedEmpty: EXPECTED_EMPTY })
    expect(report.problems).toEqual([])
    expect(report.skipped).toEqual(['seed-rows'])
    expect(report.unchecked).toHaveLength(1)
    expect(formatReport(report)).toContain('not checked: removal seed public.egress_allowlist')
    expect(formatReport(report)).toContain('DECLARED: 0 rename(s), 0 replacement(s), 1 removal(s); removals applied to A: 0')
  })
})

describe('the shipped rename map is pinned (a change to it is a review decision)', () => {
  const MAP = fileURLToPath(new URL('../pg-catalog-compare/rename-map.json', import.meta.url))
  const map = parseRenameMap(JSON.parse(readFileSync(MAP, 'utf-8')))

  it('holds 9 renames, 3 replacements and 16 removals', () => {
    expect(map.renames).toHaveLength(9)
    expect(map.replacements).toHaveLength(3)
    expect(map.removed).toHaveLength(16)
  })

  it('removes 2 private egress rows and 14 history rows of schema_version, each with a reason', () => {
    const egress = map.removed.filter((r) => r.key === EGRESS)
    const history = map.removed.filter((r) => r.key === 'seed public.schema_version')
    expect(egress).toHaveLength(2)
    expect(history).toHaveLength(14)
    for (const r of map.removed) expect(r.reason.length).toBeGreaterThan(20)
  })

  it('has no stale role rename: the drill role is cluster-level and is not in the per-database catalog', () => {
    expect(map.renames.map((r) => r.from)).not.toContain('marveen_drill')
  })

  it('the idea_box source reason names the writer that sets the source', () => {
    const r = map.replacements.find((x) => x.key === 'column public.idea_box.source')
    expect(r?.reason).toContain('src/db/misc.ts')
  })
})
