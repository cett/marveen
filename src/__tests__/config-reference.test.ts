// scripts/generate-config-reference.mjs: the generated configuration reference and the check behind it. The scanner is
// tested on snippets (each read form, and each form that must NOT count as a read), the registry reader on literal
// values, and the whole check on a throwaway repository (every problem it reports is a named test) and on this repository
// (no problem, and docs/config-reference.md is what the generator writes).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
// @ts-expect-error -- plain .mjs tool script, no types
import * as gen from '../../scripts/generate-config-reference.mjs'
// @ts-expect-error -- plain .mjs tool script, no types
import { loadTypeScript } from '../../tools/qa/lib/common.mjs'

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const ts = loadTypeScript(REPO_ROOT)

const scan = (text: string): { names: string[]; dynamic: string[] } => {
  const r = gen.scanSource(ts, 'x.ts', text) as { names: { name: string }[]; dynamic: { expression: string }[] }
  return { names: r.names.map((n) => n.name), dynamic: r.dynamic.map((d) => d.expression) }
}

describe('the environment reads the scanner finds', () => {
  it('a static read, with a dot or a literal index', () => {
    expect(scan("const a = process.env.A_DOT; const b = process.env['A_IDX']; const c = process.env[\"A_DQ\"]").names)
      .toEqual(['A_DOT', 'A_IDX', 'A_DQ'])
  })

  it('an index with a variable is a dynamic read, named by its text', () => {
    expect(scan('const a = process.env[key]')).toEqual({ names: [], dynamic: ['process.env[key]'] })
  })

  it('a parameter typed NodeJS.ProcessEnv, or defaulting to process.env, is an alias: its named reads count', () => {
    expect(scan('function f(env: NodeJS.ProcessEnv = process.env) { return env.PARAM_READ }').names).toEqual(['PARAM_READ'])
    expect(scan('function g(env: NodeJS.ProcessEnv) { return env.TYPED_READ }').names).toEqual(['TYPED_READ'])
  })

  it('a whole-environment use (spread, passed on) is a dynamic read', () => {
    expect(scan('const e = { ...process.env }; f(process.env)').dynamic).toEqual(['process.env', 'process.env'])
  })

  it('destructuring process.env names the keys', () => {
    expect(scan('const { D_ONE, D_TWO: d2 } = process.env').names).toEqual(['D_ONE', 'D_TWO'])
  })

  it('an alias of the whole environment: its named reads count, a bare use is dynamic', () => {
    expect(scan("const env = readEnvFile(); const x = env['AL_ONE']; const y = env.AL_TWO; g(env)"))
      .toEqual({ names: ['AL_ONE', 'AL_TWO'], dynamic: ['env'] })
  })

  it('the .env reads: readEnvFile with literal keys, readEnvFileLayer with a literal key', () => {
    expect(scan("readEnvFile(['F_ONE', 'F_TWO']); readEnvFileLayer('F_THREE')").names).toEqual(['F_ONE', 'F_TWO', 'F_THREE'])
  })

  it('a .env read with a variable key is dynamic', () => {
    expect(scan('readEnvFile([key])[key]; readEnvFileLayer(key)').dynamic).toEqual(['readEnvFile([key])', 'readEnvFileLayer(key)'])
  })

  it('cfg with a literal key is a read', () => {
    expect(scan("const v = cfg('CFG_KEY')").names).toEqual(['CFG_KEY'])
  })

  it('a name inside a string or a comment is not a read', () => {
    expect(scan("const s = 'process.env.NOT_A_READ'; // process.env.NOT_EITHER\n/* process.env.NOR_THIS */")).toEqual({ names: [], dynamic: [] })
  })

  it('a property name called env is not an alias: an interface field and an object key are not reads', () => {
    expect(scan('interface I { env?: string }\nconst o = { env: 1 }\nconst v = o.env').names).toEqual([])
  })

  it('only non-test source under src/ is scanned', () => {
    expect(gen.isScannedSource('src/config.ts')).toBe(true)
    expect(gen.isScannedSource('src/__tests__/x.ts')).toBe(false)
    expect(gen.isScannedSource('src/foo.test.ts')).toBe(false)
    expect(gen.isScannedSource('scripts/x.ts')).toBe(false)
    expect(gen.isScannedSource('web/app.js')).toBe(false)
  })
})

describe('the registry reader', () => {
  it('reads literal values, constants of the same file, and the optional fields', () => {
    const text = [
      "const DEF = 'abc'",
      "export const SETTINGS_REGISTRY = [{ key: 'K_ONE', type: 'int', default: 5, min: 0, max: 9, description: 'd', module: 'm', secret: false, requiresRestart: true, envOnly: true }, { key: 'K_TWO', type: 'string', default: DEF, description: 'd', module: 'm', secret: true, requiresRestart: false }]",
    ].join('\n')
    const [one, two] = gen.parseRegistry(ts, text, 'r.ts')
    expect(one).toMatchObject({ key: 'K_ONE', type: 'int', default: 5, min: 0, max: 9, requiresRestart: true, envOnly: true })
    expect(two).toMatchObject({ key: 'K_TWO', default: 'abc', secret: true, envOnly: false, valueSet: null })
  })

  it('refuses a value that is not a literal', () => {
    const text = "const f = () => 1; export const SETTINGS_REGISTRY = [{ key: 'K', type: 'int', default: f(), description: 'd', module: 'm', secret: false, requiresRestart: false }]"
    expect(() => gen.parseRegistry(ts, text, 'r.ts')).toThrow(/only literal values/)
  })

  it('resolves PRODUCT.<field> from product.json, and nothing else of that shape', () => {
    const entry = (value: string) =>
      `export const SETTINGS_REGISTRY = [{ key: 'K', type: 'string', default: ${value}, description: 'd', module: 'm', secret: false, requiresRestart: false }]`
    const product = { displayName: 'Acme Suite' }
    expect(gen.parseRegistry(ts, entry('PRODUCT.displayName'), 'r.ts', product)[0]).toMatchObject({ default: 'Acme Suite' })
    for (const value of ['PRODUCT.missing', 'PRODUCT.constructor', 'other.displayName']) {
      expect(() => gen.parseRegistry(ts, entry(value), 'r.ts', product), value).toThrow(/only literal values/)
    }
    expect(() => gen.parseRegistry(ts, entry('PRODUCT.displayName'), 'r.ts')).toThrow(/only literal values/)
  })

  it('refuses a missing required field and a duplicate key', () => {
    const noDefault = "export const SETTINGS_REGISTRY = [{ key: 'K', type: 'int', description: 'd', module: 'm', secret: false, requiresRestart: false }]"
    expect(() => gen.parseRegistry(ts, noDefault, 'r.ts')).toThrow(/has no default/)
    const dup = "export const SETTINGS_REGISTRY = [{ key: 'K', type: 'int', default: 1, module: 'm', secret: false, requiresRestart: false }, { key: 'K', type: 'int', default: 1, module: 'm', secret: false, requiresRestart: false }]"
    expect(() => gen.parseRegistry(ts, dup, 'r.ts')).toThrow(/duplicate key K/)
  })
})

describe('the whole check on a throwaway repository', () => {
  let root: string
  const write = (rel: string, text: string): void => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
  const registry = "export const SETTINGS_REGISTRY = [{ key: 'KEEP_ME', type: 'int', default: 1, description: 'd', module: 'm', secret: false, requiresRestart: false }]\n"
  const english = "window._i18n.en = { 'settings.desc.KEEP_ME': 'Kept.' }\n"
  // The fixtures below are written with the reason-only shape; the helper adds the fields every entry now needs (a system
  // class for variables, an empty names list for dynamic reads), so each test keeps asserting only its own rule.
  const exceptions = (variables: Record<string, unknown>[], dynamic: Record<string, unknown>[] = []): string =>
    JSON.stringify({ variables: variables.map((v) => ({ class: 'system', ...v })), dynamic: dynamic.map((d) => ({ names: [], ...d })) })
  const problems = (): string[] => (gen.build(root, ts) as { problems: string[] }).problems

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'config-ref-'))
    write('src/config-registry.ts', registry)
    write('web/lang/en.js', english)
    write('src/a.ts', 'export const v = process.env.KEEP_ME\n')
    write('scripts/config-reference-exceptions.json', exceptions([]))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('a compiled Python cache directory with a MARVEEN_ name in it leaves the check clean', () => {
    write('scripts/__pycache__/hook.cpython-312.pyc', 'MARVEEN_CACHE_ONLY')
    expect(problems()).toEqual([])
  })

  it('a clean repository has no problem', () => {
    expect(problems()).toEqual([])
  })

  it('a read that is neither a registry key nor an exception is a problem, with its place', () => {
    write('src/b.ts', 'export const w = process.env.NEW_ONE\n')
    expect(problems().join('\n')).toMatch(/unexplained environment read NEW_ONE \(src\/b\.ts:1\)/)
  })

  it('an exception with a reason clears the read', () => {
    write('src/b.ts', 'export const w = process.env.NEW_ONE\n')
    write('scripts/config-reference-exceptions.json', exceptions([{ name: 'NEW_ONE', reason: 'system variable' }]))
    expect(problems()).toEqual([])
  })

  it('an exception that the source no longer reads is stale', () => {
    write('scripts/config-reference-exceptions.json', exceptions([{ name: 'GONE_ONE', reason: 'was read once' }]))
    expect(problems().join('\n')).toMatch(/stale exception GONE_ONE/)
  })

  it('an exception without a reason is a problem', () => {
    write('src/b.ts', 'export const w = process.env.NEW_ONE\n')
    write('scripts/config-reference-exceptions.json', exceptions([{ name: 'NEW_ONE', reason: '  ' }]))
    expect(problems().join('\n')).toMatch(/exception NEW_ONE has no reason/)
  })

  it('an exception that duplicates a registry key must be removed', () => {
    write('scripts/config-reference-exceptions.json', exceptions([{ name: 'KEEP_ME', reason: 'extra' }]))
    expect(problems().join('\n')).toMatch(/exception KEEP_ME duplicates a registry key/)
  })

  it('a duplicate exception name is a problem', () => {
    write('src/b.ts', 'export const w = process.env.NEW_ONE\n')
    write('scripts/config-reference-exceptions.json', exceptions([{ name: 'NEW_ONE', reason: 'a' }, { name: 'NEW_ONE', reason: 'b' }]))
    expect(problems().join('\n')).toMatch(/duplicate exception NEW_ONE/)
  })

  it('a dynamic read needs its dynamic exception, matched by file and expression', () => {
    write('src/b.ts', 'export const w = (k: string) => process.env[k]\n')
    expect(problems().join('\n')).toMatch(/unexplained dynamic read process\.env\[k\] in src\/b\.ts/)
    write(
      'scripts/config-reference-exceptions.json',
      exceptions([], [{ file: 'src/b.ts', expression: 'process.env[k]', reason: 'caller passes registry keys' }]),
    )
    expect(problems()).toEqual([])
  })

  it('a MARVEEN_ name in scripts/ must be documented or listed as a script variable, and a listed one must still occur', () => {
    write('scripts/helper.sh', 'echo "${MARVEEN_NEW_SCRIPT_VAR:-x}"\n')
    expect(problems().join('\n')).toMatch(/unexplained script variable MARVEEN_NEW_SCRIPT_VAR \(scripts\/helper\.sh\)/)
    write('scripts/config-reference-exceptions.json', JSON.stringify({ variables: [], dynamic: [], scripts: [{ name: 'MARVEEN_NEW_SCRIPT_VAR', class: 'operator', reason: 'x' }] }))
    expect(problems().join('\n')).not.toMatch(/MARVEEN_NEW_SCRIPT_VAR/)
    write('scripts/helper.sh', 'echo nothing\n')
    expect(problems().join('\n')).toMatch(/stale script exception MARVEEN_NEW_SCRIPT_VAR/)
    // compiled Python in a cache directory is not a script that reads a name
    write('scripts/__pycache__/cached.cpython-312.pyc', 'MARVEEN_CACHE_ONLY')
    expect(problems().join('\n')).not.toMatch(/MARVEEN_CACHE_ONLY/)
  })

  it('an operator variable needs its effect, default, allowed values and source, and a system one needs only a reason', () => {
    write('scripts/config-reference-exceptions.json', exceptions([{ name: 'NEW_ONE', class: 'operator', reason: 'x' }]))
    expect(problems().join('\n')).toMatch(/exception NEW_ONE has no effect/)
    expect(problems().join('\n')).toMatch(/exception NEW_ONE has no source/)
    write('scripts/config-reference-exceptions.json', exceptions([{ name: 'NEW_ONE', class: 'switch', effect: 'e', default: 'unset: off', allowed: '1 only', source: '.env file only' }]))
    expect(problems().join('\n')).not.toMatch(/has no/)
    expect(problems().join('\n')).toMatch(/stale exception NEW_ONE/)
  })

  it('an exception needs a known class', () => {
    write('scripts/config-reference-exceptions.json', exceptions([{ name: 'NEW_ONE', class: 'mystery', reason: 'x' }]))
    expect(problems().join('\n')).toMatch(/exception NEW_ONE needs a class/)
  })

  it('a dynamic exception names the variables it reads, and each name must be documented', () => {
    write('scripts/config-reference-exceptions.json', JSON.stringify({ variables: [], dynamic: [{ file: 'src/b.ts', expression: 'process.env', reason: 'r' }] }))
    expect(problems().join('\n')).toMatch(/needs names/)
    write('scripts/config-reference-exceptions.json', exceptions([], [{ file: 'src/b.ts', expression: 'process.env', reason: 'r', names: ['UNDOCUMENTED_ONE'] }]))
    expect(problems().join('\n')).toMatch(/names UNDOCUMENTED_ONE, which is not documented/)
  })

  it('a dynamic exception with no such read is stale, and one without a reason is a problem', () => {
    write('scripts/config-reference-exceptions.json', exceptions([], [{ file: 'src/a.ts', expression: 'process.env[gone]', reason: 'x' }]))
    expect(problems().join('\n')).toMatch(/stale dynamic exception src\/a\.ts process\.env\[gone\]/)
    write('scripts/config-reference-exceptions.json', exceptions([], [{ file: 'src/a.ts', expression: 'process.env', reason: '' }]))
    expect(problems().join('\n')).toMatch(/has no reason/)
  })

  it('a registry key without an English description is a problem', () => {
    write('web/lang/en.js', "window._i18n.en = {}\n")
    expect(problems().join('\n')).toMatch(/no English description for KEEP_ME/)
  })
})

describe('this repository', () => {
  it('the environment reads and the exceptions agree: no problem', () => {
    expect((gen.build(REPO_ROOT, ts) as { problems: string[] }).problems).toEqual([])
  })

  it('docs/config-reference.md is what the generator writes', () => {
    const { markdown } = gen.generate(REPO_ROOT, ts) as { markdown: string }
    expect(readFileSync(path.join(REPO_ROOT, 'docs/config-reference.md'), 'utf-8')).toBe(markdown)
  })
})
