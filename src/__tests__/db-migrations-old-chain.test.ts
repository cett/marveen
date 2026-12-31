// The old-chain refusal (classifyPgSchema, db-migrations-pg.ts): a database that holds the 15-file chain's applied rows, under
// a build that ships the new baseline at version 1, gets a named refusal instead of "a migration is immutable". The old
// chain's files are not in the repository any more: its applied rows (version and sha256 only) are the fixture
// fixtures/pg-old-chain-applied.json. Fixtures only; no database here (the PostgreSQL cell is pg/old-chain-refusal.pg.test.ts).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  classifyPgSchema,
  DEFAULT_PG_MIGRATIONS_DIR,
  loadPgMigrationFiles,
  OLD_CHAIN_V1_CHECKSUM,
  type AppliedRow,
} from '../db-migrations-pg.js'

const OLD_ROWS = fileURLToPath(new URL('./fixtures/pg-old-chain-applied.json', import.meta.url))

/** The applied rows of a database that ran the old 15-file chain (version and checksum only, from the fixture). */
function oldChainApplied(): Map<number, AppliedRow> {
  const { applied } = JSON.parse(readFileSync(OLD_ROWS, 'utf-8')) as { applied: AppliedRow[] }
  return new Map(applied.map((r) => [r.version, { version: r.version, checksum: r.checksum }]))
}

/** The applied rows of a database that ran the shipped baseline (checksums of the shipped files). */
function shippedApplied(): Map<number, AppliedRow> {
  return new Map(loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR).map((f) => [f.version, { version: f.version, checksum: f.checksum }]))
}

describe('classifyPgSchema: the old chain under the new baseline', () => {
  it('the fixture is the old chain: versions 1 to 15, version 1 is OLD_CHAIN_V1_CHECKSUM (a stale constant fails here)', () => {
    const applied = oldChainApplied()
    expect([...applied.keys()]).toEqual(Array.from({ length: 15 }, (_, i) => i + 1))
    expect(applied.get(1)!.checksum).toBe(OLD_CHAIN_V1_CHECKSUM)
  })

  it('the shipped baseline against its own applied rows is CURRENT (the refusal does not fire on a normal database)', () => {
    const c = classifyPgSchema(loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR), shippedApplied())
    expect(c.state).toBe('CURRENT')
    expect(c.problem).toBeUndefined()
  })

  it('the old chain against the new baseline is DIVERGED with the named refusal, and says do not start', () => {
    const c = classifyPgSchema(loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR), oldChainApplied())
    expect(c.state).toBe('DIVERGED')
    expect(c.problem).toContain('this database holds the old migration chain (15 applied migrations, up to 15)')
    expect(c.problem).toContain('Do not start this build on this database')
    expect(c.problem).toContain('No override applies')
    expect(c.problem).not.toContain('immutable')
    expect(c.orphans).toEqual(Array.from({ length: 14 }, (_, i) => i + 2))
  })

  it('C1, same version 1: a database whose version 1 is the shipped one starts, even with the old rows after it', () => {
    const applied = oldChainApplied()
    applied.set(1, { version: 1, checksum: loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR)[0]!.checksum })
    const c = classifyPgSchema(loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR), applied)
    expect(c.problem).not.toContain('old migration chain')
  })

  it('C1, old version 1 alone with a NEW version 1 shipped: refused by name (the rule is version 1 against version 1)', () => {
    const applied = new Map<number, AppliedRow>([[1, { version: 1, checksum: OLD_CHAIN_V1_CHECKSUM }]])
    const c = classifyPgSchema(loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR), applied)
    expect(c.state).toBe('DIVERGED')
    expect(c.problem).toContain('this database holds the old migration chain')
  })

  it('an edited first file with NO old-chain signature keeps the immutability message (it is not the old chain)', () => {
    const applied = shippedApplied()
    applied.set(1, { version: 1, checksum: 'sum-of-an-earlier-edit' })
    const c = classifyPgSchema(loadPgMigrationFiles(DEFAULT_PG_MIGRATIONS_DIR), applied)
    expect(c.state).toBe('DIVERGED')
    expect(c.problem).toContain('changed after it was applied')
    expect(c.problem).not.toContain('old migration chain')
  })
})
