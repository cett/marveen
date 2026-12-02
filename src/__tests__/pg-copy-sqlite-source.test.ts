// The SQLite table reader on a live database that holds a real vec0 index (P-G1 c1 fixup). The copy opens its snapshot
// without sqlite-vec, so the vec0 table must not be PRAGMA-read ("no such module: vec0"). Its shadow tables are ordinary
// tables named vec_*, and skipReason skips both by name. No PostgreSQL needed.
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load as loadSqliteVec } from 'sqlite-vec'
import { afterAll, describe, expect, it } from 'vitest'
import { planSchema, skipReason } from '../db/pg-copy/schema.js'
import { readSqliteTables } from '../db/pg-copy/sqlite-source.js'

const dirs: string[] = []

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** A live database with one regular table and a real vec0 index; the extension is loaded only to build it. */
function buildLive(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pgcopy-vec0-'))
  dirs.push(dir)
  const file = join(dir, 'live.db')
  const db = new Database(file)
  loadSqliteVec(db)
  db.exec('CREATE TABLE kanban_cards (id TEXT PRIMARY KEY, title TEXT NOT NULL)')
  db.exec("INSERT INTO kanban_cards (id, title) VALUES ('kanban-one', 'first card')")
  db.exec('CREATE VIRTUAL TABLE vec_memories USING vec0(embedding float[4])')
  db.prepare('INSERT INTO vec_memories (rowid, embedding) VALUES (1, ?)').run(Buffer.from(new Float32Array([1, 2, 3, 4]).buffer))
  db.close()
  return file
}

describe('the table reader on a vec0 index: the vec0 table is not read, its vec_* tables are skipped by name', () => {
  it('reads the regular tables with their columns; the vec0 table and each shadow table are named vec_* and have a skip reason', () => {
    // opened the way the copy opens its snapshot: no sqlite-vec loaded
    const db = new Database(buildLive(), { readonly: true, fileMustExist: true })
    try {
      const tables = readSqliteTables(db)
      const byName = new Map(tables.map((t) => [t.name, t]))
      expect(byName.get('kanban_cards')?.columns.map((c) => c.name)).toEqual(['id', 'title'])
      expect(byName.get('vec_memories')?.columns).toEqual([])
      const vecNames = tables.map((t) => t.name).filter((n) => n.startsWith('vec_'))
      expect(vecNames).toContain('vec_memories')
      expect(vecNames.length).toBeGreaterThan(1) // the shadow tables of the index are listed as ordinary tables
      for (const n of vecNames) expect(skipReason(n), n).toBeDefined()
    } finally {
      db.close()
    }
  })
})

// A ghost virtual table: a vec0 table (sqlite-vec) that the copy's snapshot reads WITHOUT the module loaded, which is how the copy
// opens its source. A writable_schema insert of an unknown module is not possible here (better-sqlite3 refuses sqlite_master writes),
// so the module is real and simply not loaded at read time. The copy must not map it silently: it is listed with no columns and no
// skip reason (it is not a vec_* shadow), and the schema plan refuses it, also when a PostgreSQL table of the same name exists.
function buildGhost(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pgcopy-ghost-'))
  dirs.push(dir)
  const file = join(dir, 'live.db')
  const db = new Database(file)
  loadSqliteVec(db)
  db.exec('CREATE TABLE kanban_cards (id TEXT PRIMARY KEY, title TEXT NOT NULL)')
  db.exec('CREATE VIRTUAL TABLE ghost_mod USING vec0(embedding float[4])')
  db.close()
  return file
}

// The skip list comes before the zero-column refusal: a vec_* shadow table of a real vec0 index is skipped by name, not refused. A
// guard placed in front of the skip list would refuse every virtual table of the schema (memories_fts, artifacts_fts, vec_*).
describe('the skip list is checked before the zero-column refusal: a vec0 index is skipped, not refused', () => {
  it('a vec0 table named vec_x is listed as skipped with its reason, and the plan has no refusal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pgcopy-skip-'))
    dirs.push(dir)
    const file = join(dir, 'live.db')
    const live = new Database(file)
    loadSqliteVec(live)
    live.exec('CREATE TABLE kanban_cards (id TEXT PRIMARY KEY, title TEXT NOT NULL)')
    live.exec('CREATE VIRTUAL TABLE vec_x USING vec0(embedding float[4])')
    live.close()
    // opened the way the copy opens its snapshot: no sqlite-vec loaded
    const db = new Database(file, { readonly: true, fileMustExist: true })
    try {
      const tables = readSqliteTables(db)
      // the regular table has its PostgreSQL twin, so the only SQLite tables left to judge are the skip-listed ones
      const twin = [{ name: 'kanban_cards', columns: [
        { name: 'id', type: 'text', identity: false, generated: false, hasDefault: false },
        { name: 'title', type: 'text', identity: false, generated: false, hasDefault: false },
      ], references: [] }]
      const plan = planSchema(tables, twin as never)
      expect(plan.skipped.map((x) => x.table)).toContain('vec_x')
      expect(plan.skipped.find((x) => x.table === 'vec_x')?.reason).toMatch(/vec/i)
      expect(plan.refusals.map((r) => r.table)).not.toContain('vec_x')
      expect(plan.refusals).toEqual([])
    } finally {
      db.close()
    }
  })
})

describe('a ghost virtual table (its module is not loaded): it is never copied silently', () => {
  it('the table reader lists it with no columns and no skip reason, and the schema plan refuses it', () => {
    const db = new Database(buildGhost(), { readonly: true, fileMustExist: true })
    try {
      const tables = readSqliteTables(db)
      const ghost = tables.find((t) => t.name === 'ghost_mod')
      expect(ghost).toBeDefined()
      expect(ghost?.columns).toEqual([])
      expect(skipReason('ghost_mod')).toBeUndefined()
      const plan = planSchema(tables, [])
      expect(plan.refusals.map((r) => r.table)).toContain('ghost_mod')
    } finally {
      db.close()
    }
  })

  it('a PostgreSQL twin whose every column has a default (nothing to copy into) does not make the ghost copy silently either', () => {
    const db = new Database(buildGhost(), { readonly: true, fileMustExist: true })
    try {
      const tables = readSqliteTables(db)
      const twin = [{ name: 'ghost_mod', columns: [{ name: 'id', type: 'bigint', identity: true, generated: false, hasDefault: true }], references: [] }]
      const plan = planSchema(tables, twin as never)
      expect(plan.refusals.map((r) => r.table)).toContain('ghost_mod')
      expect(plan.mappings.map((m) => m.name)).not.toContain('ghost_mod')
    } finally {
      db.close()
    }
  })

  it('a PostgreSQL table of the same name does not make the ghost copy silently: the plan still refuses it', () => {
    const db = new Database(buildGhost(), { readonly: true, fileMustExist: true })
    try {
      const tables = readSqliteTables(db)
      const pgSame = [{ name: 'ghost_mod', columns: [{ name: 'id', type: 'text', nullable: true }] }] as never
      const plan = planSchema(tables, pgSame)
      expect(plan.refusals.map((r) => r.table)).toContain('ghost_mod')
      expect(plan.mappings.map((m) => m.name)).not.toContain('ghost_mod')
    } finally {
      db.close()
    }
  })
})
