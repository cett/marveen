import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

// The SQLite database packages (better-sqlite3, sqlite-vec) are retired: package.json no longer lists them, and no product
// code or script may name them again. The files in ALLOWED are the only exceptions, each with the reason it keeps the name.
// An exception that no longer names a package is stale and fails the second cell, so the list only shrinks.

const ROOT = join(__dirname, '..', '..')
const PACKAGE_NAME = /better-sqlite3|sqlite-vec/
const SCANNED_DIRS = ['src', 'scripts']
const SCANNED_FILE = /\.(ts|tsx|js|mjs|cjs|sh|py|ps1|json)$/

const ALLOWED: Record<string, string> = {
  'src/__tests__/no-sqlite-package-refs.test.ts': 'this guard names the packages it looks for',
  'src/__tests__/pg/backup-keep-script.pg.test.ts': 'blocked-package list: the backup script must not load either package',
  'scripts/__tests__/approval-consume.test.py': 'needle string of a guard test in the hook tests (kept)',
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((rel) => SCANNED_FILE.test(rel) && !rel.split(sep).includes('node_modules'))
    .map((rel) => join(dir, rel))
    .filter((abs) => statSync(abs).isFile())
}

function posixRel(abs: string): string {
  return relative(ROOT, abs).split(sep).join('/')
}

const FILES = ['package.json', ...SCANNED_DIRS.flatMap((d) => filesUnder(join(ROOT, d)).map(posixRel))]

describe('the retired SQLite packages are not named in package.json, src or scripts', () => {
  it('walks the real tree, not an empty one', () => {
    expect(FILES.length).toBeGreaterThan(100)
  })

  it('no file outside ALLOWED names better-sqlite3 or sqlite-vec', () => {
    const hits = FILES.filter((rel) => !(rel in ALLOWED) && PACKAGE_NAME.test(readFileSync(join(ROOT, rel), 'utf-8')))
    expect(hits).toEqual([])
  })

  it('every ALLOWED entry exists and still names a package (no stale exception)', () => {
    for (const rel of Object.keys(ALLOWED)) {
      expect(existsSync(join(ROOT, rel)), rel).toBe(true)
      expect(PACKAGE_NAME.test(readFileSync(join(ROOT, rel), 'utf-8')), rel).toBe(true)
    }
  })
})
