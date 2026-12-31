// Unit cells of the catalog-only switch (no database): a skipped section is never reported as the same, a rename that
// reaches only a skipped section is not a stale entry, and the report says the run is not a full match.
import { describe, expect, it } from 'vitest'
import {
  compareSnapshots,
  formatReport,
  SECTIONS,
  type CatalogReading,
  type CatalogRow,
  type SectionName,
} from '../pg-catalog-compare/compare.js'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { USAGE } from '../pg-catalog-compare.js'

describe('an unknown switch starts no run', () => {
  it('--catalog_only (a typo) is exit 2 with no run: no RESULT line, and the typed argument is not echoed', () => {
    const script = fileURLToPath(new URL('../pg-catalog-compare.ts', import.meta.url))
    // the URL argument carries a password on purpose: it must not appear in any output
    const r = spawnSync('npx', ['tsx', script, '--catalog_only', 'postgres://u:catcmp-argv-pw-5@127.0.0.1:1/x'], {
      env: { ...process.env, CATALOG_COMPARE_A_URL: 'postgres://u:p@127.0.0.1:1/a', CATALOG_COMPARE_B_URL: 'postgres://u:p@127.0.0.1:1/b' },
      encoding: 'utf-8',
      timeout: 120_000,
    })
    const out = `${r.stdout}\n${r.stderr}`
    expect(r.status, out).toBe(2)
    expect(r.stderr).toContain('no run started')
    expect(r.stdout).not.toContain('RESULT')
    expect(out).not.toContain('catcmp-argv-pw-5')
    expect(out).not.toContain('--catalog_only')
  }, 120_000)
})

describe('the help text names the privileges the role needs', () => {
  it('catalog-only: SELECT on the sequences, NO SELECT on any table; a missing privilege is an error, not a skip', () => {
    expect(USAGE).toContain('SELECT on the SEQUENCES of public')
    expect(USAGE).toContain('NO SELECT on any table')
    expect(USAGE).toContain('a missing privilege stops the run with an error (exit 2)')
    expect(USAGE).toContain('3 the catalogs the same, but rows NOT compared (catalog-only)')
  })
})

/** A reading where every section has one row, so no section is empty (the guard passes by itself). */
function full(overrides: Partial<Record<SectionName, CatalogRow[]>> = {}): CatalogReading {
  const base = Object.fromEntries(SECTIONS.map((s) => [s, [{ key: `${s} one`, value: 'v' }]])) as Record<SectionName, CatalogRow[]>
  return { ...base, ...overrides }
}

const NO_EMPTY = {}
/** The reading of a catalog-only run: seed-rows is not read, so it is empty on both sides. */
const CATALOG_ONLY: CatalogReading = full({ 'seed-rows': [] })

describe('catalog-only: a skipped section', () => {
  it('is skipped, not an empty-section problem, and the run is not a full match', () => {
    const r = compareSnapshots(CATALOG_ONLY, CATALOG_ONLY, { expectedEmpty: NO_EMPTY, skipped: ['seed-rows'] })
    expect(r.problems).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.skipped).toEqual(['seed-rows'])
    const s = r.sections.find((x) => x.section === 'seed-rows')!
    expect(s.skipped).toBe(true)
    expect(s.onlyA.concat(s.onlyB)).toEqual([])
    const text = formatReport(r)
    expect(text).toMatch(/seed-rows\s+SKIPPED \(catalog-only: rows not read, not compared\)/)
    expect(text).toContain('RESULT: CATALOG OK, ROWS NOT COMPARED (not a full match)')
    expect(text).not.toContain('RESULT: OK')
  })

  it('a catalog difference is still red while the rows are skipped', () => {
    const b = full({ 'seed-rows': [], policies: [] })
    const r = compareSnapshots(CATALOG_ONLY, b, { expectedEmpty: NO_EMPTY, skipped: ['seed-rows'] })
    expect(r.ok).toBe(false)
    const text = formatReport(r)
    expect(text).toContain('RESULT: FAILED')
    expect(text).not.toContain('RESULT: CATALOG OK')
  })

  it('a run with nothing skipped is still RESULT: OK, with no skipped line', () => {
    const r = compareSnapshots(full(), full(), { expectedEmpty: NO_EMPTY })
    expect(r.skipped).toEqual([])
    const text = formatReport(r)
    expect(text).toContain('RESULT: OK')
    expect(text).not.toContain('SKIPPED')
  })

  it('a rename that reaches only a skipped section is not stale: it is reported as not checked', () => {
    const r = compareSnapshots(CATALOG_ONLY, CATALOG_ONLY, {
      expectedEmpty: NO_EMPTY,
      skipped: ['seed-rows'],
      renames: [{ section: 'seed-rows', from: 'role_a', to: 'fleet_a', reason: 'unit cell' }],
    })
    expect(r.problems).toEqual([])
    expect(r.renameUses[0]!.unchecked).toBe(true)
    expect(formatReport(r)).toContain('not checked: its section was skipped')
  })

  it('a rename into a section that IS read and matches nothing is still stale', () => {
    const r = compareSnapshots(CATALOG_ONLY, CATALOG_ONLY, {
      expectedEmpty: NO_EMPTY,
      skipped: ['seed-rows'],
      renames: [{ section: 'tables', from: 'nowhere_x', to: 'fleet_x', reason: 'unit cell' }],
    })
    expect(r.ok).toBe(false)
    expect(r.problems.join('\n')).toContain('matched nothing in A: stale entry')
  })
})
