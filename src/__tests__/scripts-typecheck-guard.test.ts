// The root tsconfig covers src/ only, so a command-line script that imports the database layer was never
// type-checked: when a db function became asynchronous, the script kept using the Promise as the row and nothing
// failed (an `await` was missing, a property was read off a Promise). tsconfig.scripts.json lists exactly the
// scripts that import src/db, and this guard has two parts:
//   1. the list is complete: a script that imports the database layer must be in it (a new one fails here). A script
//      imports it in one of three ways: a static import, a dynamic `import('../src/db.js')` (the entries that must not
//      load the database module before a refusal or before the config snapshot), or a THIN ENTRY: the script
//      dynamically imports a src module (`import('../src/agent-tokens/cli.js')`) and that module imports the database
//      layer. The thin entries are the shape of agent-tokens and regen-skills; a detector that read only the static
//      import of the script would lose them, which is how this guard went red;
//   2. the type-check of the list reports no error outside KNOWN_BROKEN. KNOWN_BROKEN is the warning mode: the
//      scripts that are known to be wrong today. It may only shrink: a listed script that type-checks clean
//      fails the guard until it is taken off the list.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** Scripts whose type-check fails today (a Promise used as a row after the facade went asynchronous). */
const KNOWN_BROKEN: readonly string[] = []

/** Every relative module specifier of a source text: `from '...'` and `import('...')`. */
function relativeSpecifiers(text: string): string[] {
  const found: string[] = []
  for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) found.push(m[1]!)
  return found
}

/** Does the file (a path under ROOT) import src/db or src/db/... by a relative specifier, resolved from the file's own folder? */
function importsTheDbLayer(rel: string): boolean {
  return textImportsTheDbLayer(readFileSync(join(ROOT, rel), 'utf8'), dirname(join(ROOT, rel)))
}

/** The same, on a source text and the absolute folder it lives in (so a cell can feed it a string). */
function textImportsTheDbLayer(text: string, dir: string): boolean {
  const dbRoot = join(ROOT, 'src', 'db')
  return relativeSpecifiers(text).some((spec) => {
    const target = resolve(dir, spec).replace(/\.js$/, '')
    return target === dbRoot || target.startsWith(dbRoot + '/')
  })
}

/**
 * The body of a thin entry: the src/<x>/cli.ts a script loads by a dynamic `import('../src/<x>/cli.js')` (the call may span
 * several lines). Only that shape is a thin entry; a dynamic import of any other src module (`../src/web/x.js`) is not.
 */
function dynamicSrcTargets(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/import\s*\(\s*['"]\.\.\/(src\/[A-Za-z0-9_-]+\/cli)\.js['"]\s*\)/g)) out.push(`${m[1]!}.ts`)
  return out
}

// LIMITS, pinned by the cells at the end of this file (not widened on purpose): a db import reached through ANOTHER src module is
// not seen (one hop only); existsSync resolves the .ts source only (a thin entry whose cli exists only as .js is not followed);
// only the shape import('../src/<x>/cli.js') is a thin entry (a dynamic import of any other src module is not followed).
function importsTheDb(rel: string): boolean {
  if (importsTheDbLayer(rel)) return true
  // a thin entry: one hop, into the src module it loads
  return dynamicSrcTargets(readFileSync(join(ROOT, rel), 'utf8')).some((t) => existsSync(join(ROOT, t)) && importsTheDbLayer(t))
}

function scriptsImportingTheDb(): string[] {
  return readdirSync(join(ROOT, 'scripts'))
    .filter((f) => f.endsWith('.ts'))
    .map((f) => `scripts/${f}`)
    .filter(importsTheDb)
    .sort()
}

function typecheckErrorFiles(): string[] {
  let out = ''
  try {
    out = execFileSync(join(ROOT, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.scripts.json'], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 })
  } catch (err) {
    out = String((err as { stdout?: string }).stdout ?? '')
    if (!out) throw err // tsc itself did not run
  }
  const files = new Set<string>()
  for (const line of out.split('\n')) {
    const m = /^(\S+?)\(\d+,\d+\): error TS\d+/.exec(line)
    if (m) files.add(m[1]!)
  }
  return [...files].sort()
}

describe('scripts that import the database layer are type-checked', () => {
  it('the detector sees the real scripts (a guard over zero files passes vacuously)', () => {
    expect(scriptsImportingTheDb().length).toBeGreaterThan(4)
    // the thin entries (the body is src/<x>/cli.ts, loaded by a dynamic import) and the dynamic db imports are seen too
    for (const entry of ['scripts/agent-tokens.ts', 'scripts/regen-skills.ts', 'scripts/install-seed-tenant.ts', 'scripts/materialize-skills.ts']) {
      expect(scriptsImportingTheDb()).toContain(entry)
    }
  })

  it('tsconfig.scripts.json lists every script that imports src/db, and nothing else', () => {
    const cfg = JSON.parse(readFileSync(join(ROOT, 'tsconfig.scripts.json'), 'utf8')) as { include: string[] }
    expect([...cfg.include].sort()).toEqual(scriptsImportingTheDb())
  })

  it('a runner script that imports no database module is not in the list (the negative case at script level)', () => {
    // not fixed here: a script that reaches src/db through another src module is only caught one hop away (see the cell below)
    expect(scriptsImportingTheDb()).not.toContain('scripts/with-config.ts')
  })

  it('the type-check reports no error outside the known broken scripts, and the known list only shrinks', () => {
    const failing = typecheckErrorFiles()
    expect(failing.filter((f) => !KNOWN_BROKEN.includes(f))).toEqual([])
    expect(KNOWN_BROKEN.filter((f) => !failing.includes(f))).toEqual([])
  })

  it('the detector finds a db import and ignores other imports', () => {
    const dir = join(ROOT, 'scripts')
    expect(textImportsTheDbLayer("import { x } from '../src/db.js'", dir)).toBe(true)
    expect(textImportsTheDbLayer("import { x } from '../src/db/workspace.js'", dir)).toBe(true)
    expect(textImportsTheDbLayer("import { x } from '../src/dbx-like.js'", dir)).toBe(false)
    expect(textImportsTheDbLayer("import { x } from '../src/web/auth-sessions.js'", dir)).toBe(false)
    expect(textImportsTheDbLayer("const { x } = await import('../src/db.js')", dir)).toBe(true)
    expect(textImportsTheDbLayer("const { x } = await import('../src/dbx-like.js')", dir)).toBe(false)
  })

  it('a thin entry is followed one hop into the src module it loads; a module without the db is not a db module', () => {
    expect(dynamicSrcTargets("const { run } = await import('../src/agent-tokens/cli.js')")).toEqual(['src/agent-tokens/cli.ts'])
    expect(dynamicSrcTargets("import { run } from '../src/agent-tokens/cli.js'")).toEqual([]) // a static import is read on its own
    // the call may span several lines
    expect(dynamicSrcTargets("const { run } = await import(\n  '../src/regen-skills/cli.js'\n)")).toEqual(['src/regen-skills/cli.ts'])
    // negative: a dynamic import of another src module is NOT a thin entry
    expect(dynamicSrcTargets("const { x } = await import('../src/web/skill-regen.js')")).toEqual([])
    expect(dynamicSrcTargets("const { x } = await import('../src/web/deep/cli.js')")).toEqual([]) // one level of folder only: src/<x>/cli
    expect(dynamicSrcTargets("const { x } = await import('../src/cli-helpers/other.js')")).toEqual([])
    expect(importsTheDbLayer('src/agent-tokens/cli.ts')).toBe(true)
    expect(importsTheDbLayer('src/regen-skills/cli.ts')).toBe(true)
    expect(importsTheDbLayer('src/logger.ts')).toBe(false)
    // the db layer as a script and as a src module reaches it (specifiers resolved from the file's own folder), static AND dynamic
    const scriptsDir = join(ROOT, 'scripts')
    expect(textImportsTheDbLayer("import { x } from '../src/db.js'", scriptsDir)).toBe(true)
    expect(textImportsTheDbLayer("const { x } = await import('../src/db.js')", scriptsDir)).toBe(true)
    expect(textImportsTheDbLayer("const { x } = await import(\n  '../src/db/pg-boot.js'\n)", scriptsDir)).toBe(true)
    expect(textImportsTheDbLayer("import { x } from '../db.js'", join(ROOT, 'src', 'regen-skills'))).toBe(true)
    expect(textImportsTheDbLayer("const { x } = await import('../src/dbx-like.js')", scriptsDir)).toBe(false)
    expect(textImportsTheDbLayer("const { x } = await import('../src/web/skill-regen.js')", scriptsDir)).toBe(false)
  })
})

// The limits of the detector, each stated as "not detected, on purpose": a reader of this guard knows what it does not see.
describe('the detector limits (not detected, on purpose; widening them is a separate decision)', () => {
  it('a db import reached through another src module (two hops) is NOT detected: one hop only', () => {
    const script = "import { run } from '../src/web/helper.js'\nrun()\n"
    expect(textImportsTheDbLayer(script, join(ROOT, 'scripts'))).toBe(false)
  })

  it('a thin entry is followed only in the cli.js shape: a dynamic import of another src module is NOT followed', () => {
    const script = "const m = await import('../src/web/helper.js')\nm.run()\n"
    expect(dynamicSrcTargets(script)).toEqual([])
  })

  it('a thin entry target is named with the .ts extension (the name the existsSync check looks for); a .js-only cli is not a target', () => {
    const script = "await import('../src/costops/cli.js')\n"
    const targets = dynamicSrcTargets(script)
    expect(targets).toEqual(['src/costops/cli.ts'])
    expect(targets.every((t) => t.endsWith('.ts'))).toBe(true)
  })
})

