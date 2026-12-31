// Unit cells of the catalog comparison that need no database: the comparison rules, the rename map and the partition
// normalization. The PostgreSQL cells (the chain against itself, the controls) are in pg-catalog-compare.pg.test.ts.
import { describe, expect, it } from 'vitest'
import {
  compareSnapshots,
  formatReport,
  SECTIONS,
  type CatalogReading,
  type CatalogRow,
  type SectionName,
} from '../pg-catalog-compare/compare.js'
import { parseRenameMap } from '../pg-catalog-compare/rename-map.js'
import { normalizePartitionName, normalizePartitionRow } from '../pg-catalog-compare/queries.js'

/** A reading where every section has one row, so no section is empty (the guard passes by itself). */
function full(overrides: Partial<Record<SectionName, CatalogRow[]>> = {}): CatalogReading {
  const base = Object.fromEntries(SECTIONS.map((s) => [s, [{ key: `${s} one`, value: 'v' }]])) as Record<SectionName, CatalogRow[]>
  return { ...base, ...overrides }
}

const NO_EMPTY = {}

describe('compareSnapshots: the rules', () => {
  it('identical readings are OK, with every section counted', () => {
    const r = compareSnapshots(full(), full(), { expectedEmpty: NO_EMPTY })
    expect(r.ok).toBe(true)
    expect(r.problems).toEqual([])
    expect(r.sections.every((s) => s.countA === 1 && s.countB === 1 && s.onlyA.length === 0 && s.onlyB.length === 0)).toBe(true)
  })

  it('a row only in A is a difference, named by key and value', () => {
    const b = full({ policies: [] })
    const r = compareSnapshots(full(), b, { expectedEmpty: NO_EMPTY })
    expect(r.ok).toBe(false)
    const pol = r.sections.find((s) => s.section === 'policies')!
    expect(pol.onlyA).toEqual([{ key: 'policies one', value: 'v', count: 1 }])
    expect(pol.onlyB).toEqual([])
  })

  it('a row only in B is a difference too (the reverse control must go red)', () => {
    const b = full({ tables: [{ key: 'table public.extra', value: 'kind=r' }, { key: 'tables one', value: 'v' }] })
    const r = compareSnapshots(full(), b, { expectedEmpty: NO_EMPTY })
    expect(r.ok).toBe(false)
    const t = r.sections.find((s) => s.section === 'tables')!
    expect(t.onlyB).toEqual([{ key: 'table public.extra', value: 'kind=r', count: 1 }])
  })

  it('the comparison is a multiset: a missing copy of a duplicate row is a difference', () => {
    const dup = [{ key: 'seed public.t', value: 'h1' }, { key: 'seed public.t', value: 'h1' }]
    const b = full({ 'seed-rows': [{ key: 'seed public.t', value: 'h1' }] })
    const r = compareSnapshots(full({ 'seed-rows': dup }), b, { expectedEmpty: NO_EMPTY })
    const s = r.sections.find((x) => x.section === 'seed-rows')!
    expect(s.onlyA).toEqual([{ key: 'seed public.t', value: 'h1', count: 1 }])
  })

  it('an empty section fails unless it is declared empty', () => {
    const a = full({ types: [] })
    const undeclared = compareSnapshots(a, a, { expectedEmpty: NO_EMPTY })
    expect(undeclared.ok).toBe(false)
    expect(undeclared.problems.join('\n')).toContain('section types is empty in A and not declared empty')

    const declared = compareSnapshots(a, a, { expectedEmpty: { types: 'the chain has no types' } })
    expect(declared.ok).toBe(true)
  })

  it('a section declared empty that has rows in A fails: the declaration is stale', () => {
    const r = compareSnapshots(full(), full(), { expectedEmpty: { views: 'no views' } })
    expect(r.ok).toBe(false)
    expect(r.problems.join('\n')).toContain('section views is declared empty (no views) but has 1 row(s) in A')
  })

  it('an empty B against a filled A is a difference, not a pass', () => {
    const b = full({ columns: [] })
    const r = compareSnapshots(full(), b, { expectedEmpty: NO_EMPTY })
    expect(r.ok).toBe(false)
    expect(r.sections.find((s) => s.section === 'columns')!.onlyA.length).toBe(1)
  })
})

describe('compareSnapshots: declared renames', () => {
  it('a rename maps A to B names: the same object under the new name is OK', () => {
    const a = full({ grants: [{ key: 'grant schema marveen_app USAGE', value: '' }] })
    const b = full({ grants: [{ key: 'grant schema fleet_app USAGE', value: '' }] })
    const r = compareSnapshots(a, b, {
      expectedEmpty: NO_EMPTY,
      renames: [{ section: 'grants', from: 'marveen_app', to: 'fleet_app', reason: 'role renamed by the stage-2 plan' }],
    })
    expect(r.ok).toBe(true)
    expect(r.renameUses[0]!.occurrences).toBe(1)
  })

  it('a rename matches whole identifiers only: "app" does not change "application"', () => {
    const a = full({ grants: [{ key: 'grant table application SELECT', value: '' }] })
    const b = full({ grants: [{ key: 'grant table application SELECT', value: '' }] })
    const r = compareSnapshots(a, b, {
      expectedEmpty: NO_EMPTY,
      renames: [{ section: 'grants', from: 'app', to: 'fleet', reason: 'test' }],
    })
    expect(r.problems.join('\n')).toContain('matched nothing in A')
    expect(r.ok).toBe(false)
  })

  it('a rename that matches nothing in A is stale and fails the run', () => {
    const r = compareSnapshots(full(), full(), {
      expectedEmpty: NO_EMPTY,
      renames: [{ section: 'grants', from: 'no_such_role', to: 'x', reason: 'old entry' }],
    })
    expect(r.ok).toBe(false)
    expect(r.problems.join('\n')).toContain('stale entry, remove it')
  })

  it('a rename with a name that is not a plain identifier is refused', () => {
    const r = compareSnapshots(full(), full(), {
      expectedEmpty: NO_EMPTY,
      renames: [{ section: '*', from: 'a b', to: 'c', reason: 'bad' }],
    })
    expect(r.ok).toBe(false)
    expect(r.problems.join('\n')).toContain('plain identifiers')
  })

  it('a rename to the same name is refused', () => {
    const r = compareSnapshots(full(), full(), {
      expectedEmpty: NO_EMPTY,
      renames: [{ section: '*', from: 'tables', to: 'tables', reason: 'noop' }],
    })
    expect(r.ok).toBe(false)
    expect(r.problems.join('\n')).toContain('nothing to declare')
  })

  it('an unmapped difference stays a difference when a rename is declared for another name', () => {
    const a = full({ grants: [{ key: 'grant schema marveen_app USAGE', value: '' }] })
    const b = full({ grants: [{ key: 'grant schema fleet_app USAGE', value: '' }, { key: 'grant schema fleet_app CREATE', value: '' }] })
    const r = compareSnapshots(a, b, {
      expectedEmpty: NO_EMPTY,
      renames: [{ section: 'grants', from: 'marveen_app', to: 'fleet_app', reason: 'role' }],
    })
    expect(r.ok).toBe(false)
    expect(r.sections.find((s) => s.section === 'grants')!.onlyB.map((d) => d.key)).toEqual(['grant schema fleet_app CREATE'])
  })
})

describe('parseRenameMap', () => {
  it('accepts an empty map and a valid entry', () => {
    expect(parseRenameMap({ renames: [] })).toEqual({ renames: [], replacements: [], removed: [] })
    expect(parseRenameMap({ renames: [{ section: 'grants', from: 'a', to: 'b', reason: 'why' }] }).renames).toEqual([
      { section: 'grants', from: 'a', to: 'b', reason: 'why' },
    ])
  })

  it('accepts a declared replacement and refuses one without a key, one with equal values, or one for every section', () => {
    const ok = parseRenameMap({ renames: [], replacements: [{ section: 'columns', key: 'column public.t.c', from: 'a', to: 'b', reason: 'default removed' }] })
    expect(ok.replacements).toHaveLength(1)
    expect(() => parseRenameMap({ renames: [], replacements: [{ section: 'columns', from: 'a', to: 'b', reason: 'x' }] })).toThrow('"key" must be a string')
    expect(() => parseRenameMap({ renames: [], replacements: [{ section: 'columns', key: 'k', from: 'a', to: 'a', reason: 'x' }] })).toThrow('nothing to declare')
    expect(() => parseRenameMap({ renames: [], replacements: [{ section: '*', key: 'k', from: 'a', to: 'b', reason: 'x' }] })).toThrow('unknown section')
  })

  it('refuses a document without a renames array, an unknown section and a missing reason', () => {
    expect(() => parseRenameMap([])).toThrow('must be a JSON object')
    expect(() => parseRenameMap({})).toThrow('"renames" must be an array')
    expect(() => parseRenameMap({ renames: [{ section: 'nope', from: 'a', to: 'b', reason: 'x' }] })).toThrow('unknown section')
    expect(() => parseRenameMap({ renames: [{ section: 'grants', from: 'a', to: 'b', reason: ' ' }] })).toThrow('"reason" must not be empty')
  })
})

describe('declared replacements (T2): exact on both sides', () => {
  const key = 'column public.memories.agent_id'
  const A_VALUE = "pos=8 type=text notnull=true default='marveen'::text"
  const B_VALUE = 'pos=8 type=text notnull=true default=-'

  it('a declared value change matches when A has the declared value and B the declared target', () => {
    const a = full({ columns: [{ key, value: A_VALUE }] })
    const b = full({ columns: [{ key, value: B_VALUE }] })
    const r = compareSnapshots(a, b, {
      expectedEmpty: NO_EMPTY,
      replacements: [{ section: 'columns', key, from: A_VALUE, to: B_VALUE, reason: 'default removed (option C)' }],
    })
    expect(r.problems).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('an undeclared value change stays red', () => {
    const a = full({ columns: [{ key, value: A_VALUE }] })
    const b = full({ columns: [{ key, value: B_VALUE }] })
    const r = compareSnapshots(a, b, { expectedEmpty: NO_EMPTY })
    expect(r.ok).toBe(false)
    expect(r.sections.find((s) => s.section === 'columns')!.onlyB.map((d) => d.value)).toEqual([B_VALUE])
  })

  it('a declaration whose from does not match A is a problem, not a silent pass', () => {
    const a = full({ columns: [{ key, value: 'pos=8 type=text notnull=true default=other' }] })
    const r = compareSnapshots(a, a, {
      expectedEmpty: NO_EMPTY,
      replacements: [{ section: 'columns', key, from: A_VALUE, to: B_VALUE, reason: 'stale' }],
    })
    expect(r.ok).toBe(false)
    expect(r.problems.join('\n')).toContain('need exactly 1')
  })

  it('a declared target that B does not have stays a difference', () => {
    const a = full({ columns: [{ key, value: A_VALUE }] })
    const b = full({ columns: [{ key, value: 'pos=8 type=text notnull=true default=x' }] })
    const r = compareSnapshots(a, b, {
      expectedEmpty: NO_EMPTY,
      replacements: [{ section: 'columns', key, from: A_VALUE, to: B_VALUE, reason: 'target differs' }],
    })
    expect(r.ok).toBe(false)
    expect(r.sections.find((s) => s.section === 'columns')!.onlyB.length).toBe(1)
  })
})

describe('full-name renames (T3): the underscore is part of a name', () => {
  it('"marveen" does not rename "marveen_owner"; the full name does', () => {
    const a = full({ grants: [{ key: 'grant schema marveen_owner USAGE', value: '' }] })
    const b = full({ grants: [{ key: 'grant schema fleet_owner USAGE', value: '' }] })
    const short = compareSnapshots(a, b, { expectedEmpty: NO_EMPTY, renames: [{ section: 'grants', from: 'marveen', to: 'fleet', reason: 'short' }] })
    expect(short.ok).toBe(false)
    const full_ = compareSnapshots(a, b, { expectedEmpty: NO_EMPTY, renames: [{ section: 'grants', from: 'marveen_owner', to: 'fleet_owner', reason: 'full' }] })
    expect(full_.ok).toBe(true)
  })

  it('a function body text is renamed inside the value, so a renamed body compares equal', () => {
    const bodyA = 'CREATE FUNCTION marveen_x() RETURNS trigger ... marveen_x'
    const bodyB = 'CREATE FUNCTION fleet_x() RETURNS trigger ... fleet_x'
    const a = full({ functions: [{ key: 'function public.marveen_x()', value: `def=${bodyA}` }] })
    const b = full({ functions: [{ key: 'function public.fleet_x()', value: `def=${bodyB}` }] })
    const r = compareSnapshots(a, b, {
      expectedEmpty: NO_EMPTY,
      renames: [{ section: 'functions', from: 'marveen_x', to: 'fleet_x', reason: 'function renamed' }],
    })
    expect(r.ok).toBe(true)
  })
})

describe('partition normalization (rule P1)', () => {
  it('the period suffix of a child name is normalized, the parent is not', () => {
    expect(normalizePartitionName('public.events_2026_12')).toBe('public.events_<period>')
    expect(normalizePartitionName('public.events_202612')).toBe('public.events_<period>')
    expect(normalizePartitionName('public.events_archive')).toBe('public.events_archive')
  })

  it('two months of the same range partition normalize to one row, so a month boundary is no difference', () => {
    const dec = normalizePartitionRow({
      key: 'partition public.events public.events_2026_12',
      value: "FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00')",
    })
    const jan = normalizePartitionRow({
      key: 'partition public.events public.events_2027_01',
      value: "FOR VALUES FROM ('2027-01-01 00:00:00+00') TO ('2027-02-01 00:00:00+00')",
    })
    expect(dec).toEqual(jan)
    expect(dec.value).toBe("FOR VALUES FROM ('<date>') TO ('<date>')")
  })

  it('a different bound shape is still a difference (only the dates are normalized)', () => {
    const range = normalizePartitionRow({ key: 'partition public.ev public.ev_2026_12', value: "FOR VALUES FROM ('2026-12-01') TO ('2027-01-01')" })
    const list = normalizePartitionRow({ key: 'partition public.ev public.ev_2027_01', value: "FOR VALUES IN ('2027-01-01')" })
    expect(range.value).not.toBe(list.value)
  })
})

describe('formatReport', () => {
  it('says RESULT: OK for a same comparison and lists each difference and each problem for a red one', () => {
    expect(formatReport(compareSnapshots(full(), full(), { expectedEmpty: NO_EMPTY }))).toContain('RESULT: OK')
    const red = formatReport(compareSnapshots(full(), full({ policies: [] }), { expectedEmpty: NO_EMPTY }))
    expect(red).toContain('only in A (x1): policies one | v')
    expect(red).toContain('RESULT: FAILED')
  })
})
