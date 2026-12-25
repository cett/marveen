// The test files that open their database with useTestDb(), derived from the tree: the file list of the app-role run
// (vitest.pg-app-role.config.ts). There is no hand-kept list, so a new database test cannot be left out of that run.
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** A file uses useTestDb when it imports the helper AND calls useTestDb( (a file that only imports resetDbTestState does not). */
const IMPORT = /from\s+['"][^'"]*helpers\/with-test-db(\.js)?['"]/
const CALL = /\buseTestDb\s*\(/

function walk(dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue
      walk(p, out)
    } else if (e.name.endsWith('.test.ts') && !e.name.endsWith('.pg.test.ts')) {
      out.push(p)
    }
  }
}

/** Every `*.test.ts` under src/ that imports the with-test-db helper and calls useTestDb (`/` separators), sorted. */
export function listUseTestDbFiles(root: string): string[] {
  const all: string[] = []
  walk(path.join(root, 'src'), all)
  return all
    .filter((f) => {
      const src = readFileSync(f, 'utf-8')
      return IMPORT.test(src) && CALL.test(src)
    })
    .map((f) => path.relative(root, f).split(path.sep).join('/'))
    .sort()
}
