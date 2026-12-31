// The text search configuration the runtime names (src/db/fts.ts) must be the one the baseline creates. A mismatch does not
// show at boot: the search fails on the first query, so this cell reads both sides as text (no database).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { PG_FTS_CONFIG } from '../db/fts.js'

const BASELINE = fileURLToPath(new URL('../migrations-pg/0001_baseline.sql', import.meta.url))
const FTS_SOURCE = fileURLToPath(new URL('../db/fts.ts', import.meta.url))

describe('the runtime text search configuration matches the baseline', () => {
  it('the runtime names public.fleet_fts', () => {
    expect(PG_FTS_CONFIG).toBe("'public.fleet_fts'")
  })

  it('the baseline creates that configuration, in the public schema', () => {
    const sql = readFileSync(BASELINE, 'utf-8')
    expect(sql).toMatch(/CREATE TEXT SEARCH CONFIGURATION public\.fleet_fts \(/)
  })

  it('the runtime source no longer names the old configuration (marveen_fts)', () => {
    expect(readFileSync(FTS_SOURCE, 'utf-8')).not.toContain('marveen_fts')
  })

  it('the baseline names no old configuration', () => {
    expect(readFileSync(BASELINE, 'utf-8')).not.toMatch(/\bmarveen_fts\b/)
  })
})
