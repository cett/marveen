// Parity of the store marker reader (P-E) across the three readers: the shell reference (scripts/pg-configured.sh, pg_store_marker_at),
// the hook side (scripts/hooks/hook_pg_mode.py, _marker_present) and the app (pgInstallMarkerPresentIn, src/db/pg/url.ts). One fixture
// set, one expectation table, written once here. The marker is present for ANY entry at its path (a dangling symlink and a symlink loop
// included), for a store that cannot be searched, and absent for a store that does not exist or a store with no entry at the path.
// Fixtures are neutral temp dirs; the test never touches the real store.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pgInstallMarkerPresentIn } from '../db/pg/url.js'
import { writePgInstalledMarker } from '../db/pg/store-marker.js'

const ROOT = resolve(__dirname, '..', '..')
const MARKER = '.pg-installed'

type Case = 'no-entry' | 'file' | 'symlink-to-file' | 'dangling-symlink' | 'symlink-loop' | 'unsearchable-store' | 'store-missing'
// The expectation table, written once: true = the marker is PRESENT for this reader.
const EXPECTED: Record<Case, boolean> = {
  'no-entry': false,
  'file': true,
  'symlink-to-file': true,
  'dangling-symlink': true,
  'symlink-loop': true,
  'unsearchable-store': true,
  'store-missing': false,
}
const CASES = Object.keys(EXPECTED) as Case[]

let base = ''
const dirFor = (c: Case): string => join(base, c, 'store')

function build(c: Case): void {
  const store = dirFor(c)
  if (c === 'store-missing') return
  mkdirSync(store, { recursive: true })
  const marker = join(store, MARKER)
  if (c === 'file') writeFileSync(marker, 'pg-installed\n')
  if (c === 'symlink-to-file') {
    writeFileSync(join(base, c, 'target'), 'pg-installed\n')
    symlinkSync(join(base, c, 'target'), marker)
  }
  if (c === 'dangling-symlink') symlinkSync(join(base, c, 'nowhere'), marker)
  if (c === 'symlink-loop') {
    symlinkSync(join(store, 'loop-b'), marker)
    symlinkSync(marker, join(store, 'loop-b'))
  }
  if (c === 'unsearchable-store') chmodSync(store, 0o000)
}

const shellPresent = (store: string): boolean => {
  try {
    execFileSync('bash', ['-c', 'source "$1"; pg_store_marker_at "$2"', '_', join(ROOT, 'scripts', 'pg-configured.sh'), store], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const pythonPresent = (store: string): boolean => {
  const code = [
    'import importlib.util, sys',
    "spec = importlib.util.spec_from_file_location('hook_pg_mode', sys.argv[1])",
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'print("PRESENT" if mod._marker_present(sys.argv[2]) else "ABSENT")',
  ].join('\n')
  const out = execFileSync('python3', ['-I', '-c', code, join(ROOT, 'scripts', 'hooks', 'hook_pg_mode.py'), join(store, MARKER)], { encoding: 'utf8' })
  return out.trim() === 'PRESENT'
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'marker-parity-'))
  for (const c of CASES) build(c)
})

afterAll(() => {
  // the unsearchable store must be searchable again before the removal
  try { chmodSync(dirFor('unsearchable-store'), 0o755) } catch { /* the store may be absent */ }
  rmSync(base, { recursive: true, force: true })
})

describe('the store marker, one fixture set, three readers', () => {
  it.each(CASES)('%s: the shell reader agrees with the table', (c) => {
    expect(shellPresent(dirFor(c))).toBe(EXPECTED[c])
  })

  it.each(CASES)('%s: the hook reader (Python) agrees with the table', (c) => {
    expect(pythonPresent(dirFor(c))).toBe(EXPECTED[c])
  })

  it.each(CASES)('%s: the app reader (TypeScript) agrees with the table', (c) => {
    expect(pgInstallMarkerPresentIn(dirFor(c))).toBe(EXPECTED[c])
  })
})

describe('the writer never writes through an entry that is there', () => {
  it('a dangling symlink at the marker path: not written, the link is still the link', () => {
    const store = dirFor('dangling-symlink')
    expect(writePgInstalledMarker(store)).toBe(false)
    expect(lstatSync(join(store, MARKER)).isSymbolicLink()).toBe(true)
    expect(existsSync(join(base, 'dangling-symlink', 'nowhere'))).toBe(false)
  })

  it('no entry at the marker path: written', () => {
    const store = dirFor('no-entry')
    expect(writePgInstalledMarker(store)).toBe(true)
    expect(pgInstallMarkerPresentIn(store)).toBe(true)
  })
})
