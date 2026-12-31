// Unit cells of the declared removals of seed rows (the `removed` entries of the rename map). No database: the readings are
// fixtures. A removal takes exactly one row of A out, found by its key and the sha16 of its text; a stale or ambiguous
// declaration fails the run; a row that is not declared is still a difference.
import { describe, expect, it } from 'vitest'
import {
  applyRemovals,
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
    const r = applyRemovals(reading([KEEP, DROP]), [{ section: 'seed-rows', key: EGRESS, sha16: sha16(DROP.value), reason: 'r' }])
    expect(r.problems).toEqual([])
    expect(r.reading['seed-rows']).toEqual([KEEP])
    expect(r.applied).toHaveLength(1)
  })

  it('is stale when no row of A has the declared hash (a changed row cannot hide behind an old entry)', () => {
    const r = applyRemovals(reading([KEEP]), [{ section: 'seed-rows', key: EGRESS, sha16: sha16(DROP.value), reason: 'r' }])
    expect(r.problems).toHaveLength(1)
    expect(r.problems[0]).toContain('stale or wrong declaration')
  })

  it('is a problem when two rows match (one declaration removes one row)', () => {
    const r = applyRemovals(reading([DROP, DROP]), [{ section: 'seed-rows', key: EGRESS, sha16: sha16(DROP.value), reason: 'r' }])
    expect(r.problems).toHaveLength(1)
    expect(r.reading['seed-rows']).toHaveLength(2)
  })
})

describe('compareSnapshots with a declared removal', () => {
  const removal = [{ section: 'seed-rows' as const, key: EGRESS, sha16: sha16(DROP.value), reason: 'private row, not carried over' }]

  it('passes when A has one more row and that row is the declared one', () => {
    const report = compareSnapshots(reading([KEEP, DROP]), reading([KEEP]), { removed: removal, expectedEmpty: EXPECTED_EMPTY })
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
})
