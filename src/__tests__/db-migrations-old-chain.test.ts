// The old-chain refusal (classifyPgSchema, db-migrations-pg.ts): a database that holds the 15-file chain, under a build that
// ships a new baseline at version 1, gets a named refusal instead of "a migration is immutable". Fixtures and the real
// chain directory only; no database here (the PostgreSQL cell is pg/old-chain-refusal.pg.test.ts).
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  classifyPgSchema,
  DEFAULT_PG_MIGRATIONS_DIR,
  loadPgMigrationFiles,
  OLD_CHAIN_V1_CHECKSUM,
  type AppliedRow,
} from '../db-migrations-pg.js'

const CANDIDATE_DIR = fileURLToPath(new URL('./fixtures/pg-baseline-candidate', import.meta.url))

/** The applied rows of a database that ran the real chain (checksums of the chain's own files). */
function chainApplied(): Map<number, AppliedRow> {
  return new Map(loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR).map((f) => [f.version, { version: f.version, checksum: f.checksum }]))
}

describe('classifyPgSchema: the old chain under a new baseline', () => {
  it('the chain against the chain is CURRENT (the refusal does not fire on a normal database)', () => {
    const c = classifyPgSchema(loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR), chainApplied())
    expect(c.state).toBe('CURRENT')
  })

  it('the old chain against a new baseline is DIVERGED with the named refusal, and says do not start', () => {
    const c = classifyPgSchema(loadPgMigrationFiles(CANDIDATE_DIR), chainApplied())
    expect(c.state).toBe('DIVERGED')
    expect(c.problem).toContain('this database holds the old migration chain (15 applied migrations, up to 15)')
    expect(c.problem).toContain('Do not start this build on this database')
    expect(c.problem).toContain('No override applies')
    expect(c.problem).not.toContain('immutable')
    expect(c.orphans).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
  })

  it('C1, case 1: old v1 applied and old v1 shipped (the live situation): the database starts, no refusal', () => {
    const c = classifyPgSchema(loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR), chainApplied())
    expect(c.state).toBe('CURRENT')
    expect(c.problem).toBeUndefined()
  })

  it('C1, case 2: old v1 applied and a NEW v1 shipped, with no other applied row: refused by name (the rule is v1 vs v1)', () => {
    const applied = new Map<number, AppliedRow>([[1, { version: 1, checksum: OLD_CHAIN_V1_CHECKSUM }]])
    const c = classifyPgSchema(loadPgMigrationFiles(CANDIDATE_DIR), applied)
    expect(c.state).toBe('DIVERGED')
    expect(c.problem).toContain('this database holds the old migration chain')
  })

  it('the old constant is the checksum of the chain\'s 0001 (a stale constant fails here; transitional, with the old chain)', () => {
    expect(loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR)[0]!.checksum).toBe(OLD_CHAIN_V1_CHECKSUM)
  })

  it('an edited first file with NO applied orphans keeps the immutability message (it is not the old chain)', () => {
    const applied = chainApplied()
    applied.set(1, { version: 1, checksum: 'sum-of-an-earlier-edit' })
    const files = loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR)
    const c = classifyPgSchema(files, applied)
    expect(c.state).toBe('DIVERGED')
    expect(c.problem).toContain('changed after it was applied')
    expect(c.problem).not.toContain('old migration chain')
  })
})
