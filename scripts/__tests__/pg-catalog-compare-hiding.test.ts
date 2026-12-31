// What a declared removal must NOT be able to hide (round 2 of the review): no database, fixtures only. A removal takes out
// exactly one row of A, found by its key and the sha16 of its text. A row of A with other content, a different count, or
// a row that B still holds is a difference or a problem; a removal that finds nothing is an error, never a pass.
import { describe, expect, it } from 'vitest'
import {
  applyRemovals,
  compareSnapshots,
  formatReport,
  sha16,
  SECTIONS,
  type CatalogReading,
  type CatalogRow,
  type DeclaredRemoval,
  type SectionName,
} from '../pg-catalog-compare/compare.js'

const KEY = 'seed public.egress_allowlist'
const PRIVATE_ROW = '{"id":2,"value":"private-a.example"}'
const OTHER_PRIVATE_ROW = '{"id":2,"value":"private-b.example"}'
const KEEP: CatalogRow = { key: KEY, value: '{"id":1,"value":"agent-a.example"}' }
const DROP: CatalogRow = { key: KEY, value: PRIVATE_ROW }
const REMOVAL: DeclaredRemoval = { section: 'seed-rows', key: KEY, sha16: sha16(PRIVATE_ROW), reason: 'private row, not carried over' }
const EXPECTED_EMPTY: Partial<Record<SectionName, string>> = Object.fromEntries(
  SECTIONS.filter((s) => s !== 'seed-rows').map((s) => [s, 'fixture: empty on purpose']),
) as Partial<Record<SectionName, string>>

function reading(seedRows: CatalogRow[]): CatalogReading {
  return Object.fromEntries(SECTIONS.map((s) => [s, s === 'seed-rows' ? seedRows : []])) as unknown as CatalogReading
}

describe('a removal does not swallow a row with other content', () => {
  it('A holds the same key with other content, B holds nothing extra: the declaration finds nothing, the run fails', () => {
    const other: CatalogRow = { key: KEY, value: OTHER_PRIVATE_ROW }
    const report = compareSnapshots(reading([KEEP, other]), reading([KEEP]), { removed: [REMOVAL], expectedEmpty: EXPECTED_EMPTY })
    expect(report.ok).toBe(false)
    expect(report.problems.join('\n')).toContain('stale or wrong declaration')
    // the other-content row was not taken out: it shows as a difference on the A side
    const seed = report.sections.find((s) => s.section === 'seed-rows')!
    expect(seed.onlyA).toEqual([{ key: KEY, value: OTHER_PRIVATE_ROW, count: 1 }])
  })

  it('the removal takes the declared row out and leaves the other-content row in place (both in A, B has the other one)', () => {
    const other: CatalogRow = { key: KEY, value: OTHER_PRIVATE_ROW }
    const r = applyRemovals(reading([KEEP, DROP, other]), [REMOVAL])
    expect(r.problems).toEqual([])
    expect(r.reading['seed-rows']).toEqual([KEEP, other])
  })
})

describe('a removal does not hide a different count', () => {
  it('A holds the declared row twice, B once: one declaration removes one row, so the second copy is a difference', () => {
    const report = compareSnapshots(reading([KEEP, DROP, DROP]), reading([KEEP, DROP]), { removed: [REMOVAL], expectedEmpty: EXPECTED_EMPTY })
    expect(report.ok).toBe(false)
    const seed = report.sections.find((s) => s.section === 'seed-rows')!
    // nothing was taken out (the declaration failed), so A's extra copy is still there as a difference
    expect(seed.onlyA).toEqual([{ key: KEY, value: PRIVATE_ROW, count: 1 }])
    expect(seed.onlyB).toEqual([])
    // the duplicate is not removed silently: the declaration itself is a problem (2 rows match, 1 is needed)
    expect(report.problems.join('\n')).toContain('2 row(s) in A (need exactly 1)')
  })

  it('A holds it once, B holds it twice: the removal takes A\'s copy, so both of B\'s copies are differences', () => {
    const report = compareSnapshots(reading([KEEP, DROP]), reading([KEEP, DROP, DROP]), { removed: [REMOVAL], expectedEmpty: EXPECTED_EMPTY })
    expect(report.ok).toBe(false)
    const seed = report.sections.find((s) => s.section === 'seed-rows')!
    expect(seed.onlyB).toEqual([{ key: KEY, value: PRIVATE_ROW, count: 2 }])
  })
})

describe('a row that B still holds is never hidden by a removal', () => {
  it('B keeps the declared row: the run fails and the row is named as only in B, by hash', () => {
    const report = compareSnapshots(reading([KEEP, DROP]), reading([KEEP, DROP]), { removed: [REMOVAL], expectedEmpty: EXPECTED_EMPTY })
    expect(report.ok).toBe(false)
    const text = formatReport(report)
    expect(text).toContain(`only in B (x1): ${KEY} | row sha256:${sha16(PRIVATE_ROW)}`)
    expect(text).not.toContain('private-a.example')
    expect(text).toContain('RESULT: FAILED')
  })
})

describe('a declaration that finds nothing is an error', () => {
  it('no row of A has the declared hash: stale, and the run is not OK', () => {
    const report = compareSnapshots(reading([KEEP]), reading([KEEP]), { removed: [REMOVAL], expectedEmpty: EXPECTED_EMPTY })
    expect(report.ok).toBe(false)
    expect(report.problems.join('\n')).toContain('0 row(s) in A (need exactly 1)')
    expect(formatReport(report)).toContain('RESULT: FAILED')
  })
})
