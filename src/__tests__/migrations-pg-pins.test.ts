// The PostgreSQL migration files, pinned by sha256 (fixtures/migrations-pg.sha256). The runner stores each file's checksum
// when it applies the file; a shipped file whose text changes later makes every database that ran it report DIVERGED, and
// a file that is shipped without a pin is one nobody has reviewed as immutable. The runner only compares at run time, on an
// installed database: this cell is what a fresh checkout is judged by. Default suite: no database, no server.
//
// A pinned line never changes. A change is a new migration file, and the pin of that new file is added in the same commit.
import { afterAll, describe, expect, it } from 'vitest'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_PG_MIGRATIONS_DIR, loadPgMigrationFiles } from '../db-migrations-pg.js'

const PINS = fileURLToPath(new URL('./fixtures/migrations-pg.sha256', import.meta.url))

/** file name -> pinned sha256, from the pin file (comment lines skipped). */
function readPins(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue
    const m = /^([0-9a-f]{64})\s+(\S+)$/.exec(line)
    if (!m) throw new Error(`malformed pin line: ${line}`)
    if (out.has(m[2]!)) throw new Error(`duplicate pin for ${m[2]}`)
    out.set(m[2]!, m[1]!)
  }
  return out
}

/** Every difference between the pins and the files of a directory, as the runner reads them. Empty means pinned. */
function pinViolations(pins: Map<string, string>, dir: string): string[] {
  const out: string[] = []
  const files = loadPgMigrationFiles(dir)
  const names = new Set<string>()
  for (const f of files) {
    const name = basename(f.path)
    names.add(name)
    const pinned = pins.get(name)
    if (pinned === undefined) out.push(`${name} is not pinned: add a new migration, and pin the new file`)
    else if (pinned !== f.checksum) out.push(`${name} changed: checksum ${f.checksum}, pinned ${pinned}. Never change a pinned line, add a new migration`)
  }
  for (const name of pins.keys()) if (!names.has(name)) out.push(`${name} is pinned but missing`)
  return out
}

const pins = readPins(readFileSync(PINS, 'utf8'))
const copies: string[] = []

/** A scratch copy of the shipped directory, the only thing the mutants change. */
function scratchCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pg-pins-'))
  copies.push(dir)
  for (const name of readdirSync(DEFAULT_PG_MIGRATIONS_DIR)) copyFileSync(join(DEFAULT_PG_MIGRATIONS_DIR, name), join(dir, name))
  return dir
}

afterAll(() => {
  for (const dir of copies) rmSync(dir, { recursive: true, force: true })
})

describe('the PostgreSQL migration files are pinned', () => {
  it('every shipped file has its pin, and every pin has its file', () => {
    expect(pinViolations(pins, DEFAULT_PG_MIGRATIONS_DIR)).toEqual([])
  })

  it('the mutant: one appended byte in a pinned file is reported as changed, with the rule to follow', () => {
    const dir = scratchCopy()
    appendFileSync(join(dir, '0015_kanban_phase_progress.sql'), '\n')
    const v = pinViolations(pins, dir)
    expect(v).toEqual([expect.stringMatching(/^0015_kanban_phase_progress\.sql changed: .*never change a pinned line, add a new migration/i)])
  })

  it('the mutant: a new file without a pin is reported as not pinned', () => {
    const dir = scratchCopy()
    writeFileSync(join(dir, '9999_new_thing.sql'), 'SELECT 1;\n')
    expect(pinViolations(pins, dir)).toEqual([expect.stringMatching(/^9999_new_thing\.sql is not pinned/)])
  })

  it('the mutant: a pinned file that is removed is reported as missing', () => {
    const dir = scratchCopy()
    unlinkSync(join(dir, '0014_agent_skills_home_tenant.sql'))
    expect(pinViolations(pins, dir)).toEqual(['0014_agent_skills_home_tenant.sql is pinned but missing'])
  })
})
