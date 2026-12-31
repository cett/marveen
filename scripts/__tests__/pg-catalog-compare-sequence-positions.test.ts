// The sequence-position switch (--ignore-sequence-positions) of the catalog compare. A live database renamed in place has
// positions that differ from a fresh baseline's; the switch takes ONLY the position out. The fixtures are readings, no
// database. Each cell changes one thing: the position (the switch must absorb it), the definition (it must stay red), a
// sequence that exists on one side only (it must stay red), and the report (every ignored position is listed).
import { describe, expect, it } from 'vitest'
import {
  compareSnapshots,
  formatReport,
  SECTIONS,
  stripSequencePosition,
  type CatalogReading,
  type CatalogRow,
  type SectionName,
} from '../pg-catalog-compare/compare.js'

const DEF = 'type=bigint start=1 inc=1 min=1 max=9223372036854775807 cache=1 cycle=false'
const SEQ = 'sequence public.memories_id_seq'
const row = (position: string, def = DEF): CatalogRow => ({ key: SEQ, value: `${def} position=${position}` })

function reading(rows: Partial<Record<SectionName, CatalogRow[]>>): CatalogReading {
  return Object.fromEntries(SECTIONS.map((s) => [s, rows[s] ?? []])) as unknown as CatalogReading
}

const EXPECTED_EMPTY: Partial<Record<SectionName, string>> = Object.fromEntries(
  SECTIONS.filter((s) => s !== 'sequences').map((s) => [s, 'fixture: empty on purpose']),
) as Partial<Record<SectionName, string>>

describe('stripSequencePosition', () => {
  it('takes the position out and keeps the definition, for a called and for an uncalled sequence', () => {
    expect(stripSequencePosition(`${DEF} position=417`)).toBe(`${DEF} position=<not compared>`)
    expect(stripSequencePosition(`${DEF} position=not called`)).toBe(`${DEF} position=<not compared>`)
  })
})

describe('--ignore-sequence-positions', () => {
  it('a different position on the two sides is a difference WITHOUT the switch', () => {
    const r = compareSnapshots(reading({ sequences: [row('417')] }), reading({ sequences: [row('3')] }), { expectedEmpty: EXPECTED_EMPTY })
    expect(r.ok).toBe(false)
  })

  it('a different position is absorbed WITH the switch, and both sides are listed as not compared', () => {
    const r = compareSnapshots(reading({ sequences: [row('417')] }), reading({ sequences: [row('3')] }), {
      expectedEmpty: EXPECTED_EMPTY,
      ignoreSequencePositions: true,
    })
    expect(r.ok).toBe(true)
    expect(r.problems).toEqual([])
    expect(r.positionsNotCompared).toEqual(['A sequence public.memories_id_seq', 'B sequence public.memories_id_seq'])
  })

  it('a different DEFINITION stays red with the switch: the switch takes out the position only', () => {
    const r = compareSnapshots(reading({ sequences: [row('417')] }), reading({ sequences: [row('3', DEF.replace('inc=1', 'inc=2'))] }), {
      expectedEmpty: EXPECTED_EMPTY,
      ignoreSequencePositions: true,
    })
    expect(r.ok).toBe(false)
  })

  it('a sequence that exists on one side only stays red with the switch', () => {
    const r = compareSnapshots(reading({ sequences: [row('417')] }), reading({ sequences: [] }), {
      expectedEmpty: EXPECTED_EMPTY,
      ignoreSequencePositions: true,
    })
    expect(r.ok).toBe(false)
  })

  it('the report prints the list and the result says the run is not a full match, while the catalogs agree', () => {
    const r = compareSnapshots(reading({ sequences: [row('417')] }), reading({ sequences: [row('3')] }), {
      expectedEmpty: EXPECTED_EMPTY,
      ignoreSequencePositions: true,
    })
    const text = formatReport(r)
    expect(text).toContain('SEQUENCE POSITIONS NOT COMPARED (--ignore-sequence-positions): 2 row(s): A sequence public.memories_id_seq; B sequence public.memories_id_seq')
    expect(text).toContain('RESULT: OK, SEQUENCE POSITIONS NOT COMPARED (not a full match)')
  })

  it('without the switch the report has no positions line and the result is a plain OK for equal catalogs', () => {
    const r = compareSnapshots(reading({ sequences: [row('3')] }), reading({ sequences: [row('3')] }), { expectedEmpty: EXPECTED_EMPTY })
    const text = formatReport(r)
    expect(text).not.toContain('SEQUENCE POSITIONS NOT COMPARED')
    expect(text).toContain('RESULT: OK')
    expect(r.positionsNotCompared).toEqual([])
  })
})
