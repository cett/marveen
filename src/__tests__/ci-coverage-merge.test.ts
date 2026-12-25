// The coverage gate of a push: two part runs write a blob report (the default suite and the PostgreSQL module run), the
// job `coverage` merges them and enforces the thresholds, and the required context `test` is red unless that passed.
// The `run:` scripts of ci.yml are executed here as they are, and the merge itself is run on a small fixture project, so
// "a missing blob or a failed merge is red" is shown and not only read off the YAML. No network, no PostgreSQL.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { load as yamlLoad } from 'js-yaml'
import { COVERAGE_BLOB_DIR, COVERAGE_PARTS, isCoveragePart } from './helpers/coverage-part.js'

const ROOT = path.resolve(__dirname, '..', '..')
const CI_TEXT = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf-8')

interface Step {
  name?: string
  run?: string
  if?: string
  uses?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
  'continue-on-error'?: unknown
}
interface Job { needs?: string | string[]; if?: string; steps?: Step[]; 'continue-on-error'?: unknown }
const doc = yamlLoad(CI_TEXT) as { jobs: Record<string, Job> }

const stepsOf = (job: string): Step[] => doc.jobs[job]?.steps ?? []
function stepNamed(job: string, name: string): Step {
  const step = stepsOf(job).find((s) => s.name === name)
  expect(step, `job ${job} has the step "${name}"`).toBeDefined()
  return step!
}

/** Runs a `run:` script with the given environment in `cwd` and returns its exit status. */
function exitOf(script: string, env: Record<string, string>, cwd: string = ROOT): number | null {
  return spawnSync('bash', ['-c', script], { cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env }, encoding: 'utf-8' }).status
}

describe('the part switch MARVEEN_COVERAGE_PART', () => {
  it('unset and empty are no part', () => {
    expect(isCoveragePart('default', {})).toBe(false)
    expect(isCoveragePart('default', { MARVEEN_COVERAGE_PART: '' })).toBe(false)
  })

  it('a run is its own part only, and the two PG shards are two parts', () => {
    expect(isCoveragePart('default', { MARVEEN_COVERAGE_PART: 'default' })).toBe(true)
    expect(isCoveragePart('default', { MARVEEN_COVERAGE_PART: 'pg-modules-1' })).toBe(false)
    expect(isCoveragePart('pg-modules-1', { MARVEEN_COVERAGE_PART: 'pg-modules-1' })).toBe(true)
    expect(isCoveragePart('pg-modules-2', { MARVEEN_COVERAGE_PART: 'pg-modules-1' })).toBe(false)
  })

  it('an unknown name is an error, not a run that silently writes no blob (the unsharded name is unknown now)', () => {
    for (const name of ['modules', 'pg-modules']) {
      expect(() => isCoveragePart('default', { MARVEEN_COVERAGE_PART: name }), name).toThrow(/must be one of default, pg-modules-1, pg-modules-2/)
    }
  })
})

const PG_PARTS = COVERAGE_PARTS.filter((p) => p !== 'default')

interface CoverageCfg {
  provider?: string
  enabled?: boolean
  include?: string[]
  exclude?: string[]
  reporter?: string[]
  thresholds?: Record<string, number>
}
interface Cfg { test: { reporters?: unknown[]; coverage?: CoverageCfg } }

/** Loads a vitest config of the repository as it evaluates with the given part name in the environment. */
async function loadConfig(file: string, part: string): Promise<Cfg> {
  vi.stubEnv('MARVEEN_COVERAGE_PART', part)
  vi.resetModules()
  return ((await import(/* @vite-ignore */ pathToFileURL(path.join(ROOT, file)).href)) as { default: Cfg }).default
}

const blobReporter = (part: string): unknown => ['blob', { outputFile: `${COVERAGE_BLOB_DIR}/${part}.json` }]
// The floor at the time the measurement was split. Raising it is fine, lowering it is not.
const FLOOR = { statements: 69, branches: 68, functions: 68, lines: 71 }

describe('the vitest configs', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('without a part the default config enforces the floor itself and writes no blob', async () => {
    const cfg = await loadConfig('vitest.config.ts', '')
    for (const [metric, floor] of Object.entries(FLOOR)) {
      expect(cfg.test.coverage?.thresholds?.[metric], metric).toBeGreaterThanOrEqual(floor)
    }
    expect(cfg.test.reporters).toBeUndefined()
    expect(cfg.test.coverage?.reporter).toContain('json-summary')
  })

  it('as the default part it writes the blob and leaves the thresholds to the merge', async () => {
    const cfg = await loadConfig('vitest.config.ts', 'default')
    expect(cfg.test.coverage?.thresholds).toBeUndefined()
    expect(cfg.test.reporters).toContainEqual(blobReporter('default'))
  })

  it.each(PG_PARTS)('the part name %s does not switch the thresholds of the default config off', async (part) => {
    const cfg = await loadConfig('vitest.config.ts', part)
    expect(cfg.test.coverage?.thresholds).toBeDefined()
    expect(cfg.test.reporters).toBeUndefined()
  })

  it('the PG module run measures the same files as the default suite', async () => {
    const def = await loadConfig('vitest.config.ts', '')
    const pg = await loadConfig('vitest.pg-modules.config.ts', '')
    expect(pg.test.coverage?.provider).toBe(def.test.coverage?.provider)
    expect(pg.test.coverage?.include).toEqual(def.test.coverage?.include)
    expect(pg.test.coverage?.exclude).toEqual(def.test.coverage?.exclude)
  })

  it('without a part the PG module run is not instrumented and writes no blob', async () => {
    const pg = await loadConfig('vitest.pg-modules.config.ts', '')
    expect(pg.test.coverage?.enabled).toBeUndefined()
    expect(pg.test.reporters).toBeUndefined()
  })

  it.each(PG_PARTS)('as the %s part it is instrumented and writes the blob of that name', async (part) => {
    const pg = await loadConfig('vitest.pg-modules.config.ts', part)
    expect(pg.test.coverage?.enabled).toBe(true)
    expect(pg.test.reporters).toContainEqual(blobReporter(part))
    expect(pg.test.coverage?.thresholds).toBeUndefined()
  })
})

describe('the part runs in ci.yml', () => {
  const legs = (doc.jobs['pg-suite'] as unknown as { strategy: { matrix: { leg: Array<{ name: string; command: string; coverage?: string }> } } }).strategy.matrix.leg

  it('the vitest job is the default part', () => {
    expect(stepNamed('vitest', 'Coverage').env?.MARVEEN_COVERAGE_PART).toBe('default')
  })

  it('on a push each superuser module shard is its own part, and the matrix names every PG part exactly once', () => {
    const step = stepsOf('pg-suite').find((s) => s.run === '${{ matrix.leg.command }}')
    expect(step?.env?.MARVEEN_COVERAGE_PART).toBe("${{ github.event_name == 'push' && matrix.leg.coverage || '' }}")
    expect(legs.flatMap((l) => (l.coverage ? [l.coverage] : []))).toEqual(PG_PARTS)
    // the part of a leg is the one of its shard number, and only the superuser module run is measured
    for (const leg of legs) {
      const shard = /^npm run test:pg-modules -- --shard=(\d+)\//.exec(leg.command)?.[1]
      expect(leg.coverage, leg.name).toBe(shard === undefined ? undefined : `pg-modules-${shard}`)
    }
  })

  it('each part uploads its blob under its own name, a missing file fails the upload, and the download takes all', () => {
    const download = stepNamed('coverage', 'Download the coverage blobs')
    expect(download.with).toEqual({ pattern: 'coverage-blob-*', path: COVERAGE_BLOB_DIR, 'merge-multiple': true })

    const own = stepNamed('vitest', 'Upload the coverage blob')
    expect(own.with?.name).toBe('coverage-blob-default')
    expect(own.with?.path).toBe(`${COVERAGE_BLOB_DIR}/default.json`)

    // the PG legs share one step: its name and path come from the leg, so two shards cannot overwrite each other
    const shared = stepNamed('pg-suite', 'Upload the coverage blob')
    expect(shared.if).toBe("github.event_name == 'push' && matrix.leg.coverage")
    expect(shared.with?.name).toBe('coverage-blob-${{ matrix.leg.coverage }}')
    expect(shared.with?.path).toBe(`${COVERAGE_BLOB_DIR}/\${{ matrix.leg.coverage }}.json`)

    for (const upload of [own, shared]) {
      expect(upload.with?.['if-no-files-found']).toBe('error')
      expect(upload['continue-on-error']).toBeUndefined()
    }
  })

  it('no step overrides a threshold on the command line', () => {
    expect(CI_TEXT).not.toContain('coverage.thresholds')
  })
})

describe('the merge job coverage', () => {
  it('waits for every part, runs on a push, and nothing in it may fail quietly', () => {
    expect(doc.jobs.coverage?.needs).toEqual(['vitest', 'pg-suite'])
    expect(doc.jobs.coverage?.if).toBe("github.event_name == 'push'")
    expect(doc.jobs.coverage?.['continue-on-error']).toBeUndefined()
    for (const step of stepsOf('coverage')) expect(step['continue-on-error'], step.name).toBeUndefined()
  })

  it('checks the blobs, then merges with the default config, both unconditionally', () => {
    const names = stepsOf('coverage').map((s) => s.name)
    const at = ['Download the coverage blobs', 'All coverage blobs are there', 'Merged coverage against the thresholds'].map((n) => names.indexOf(n))
    expect(at[0]).toBeGreaterThanOrEqual(0)
    expect(at).toEqual([...at].sort((a, b) => a - b))
    const merge = stepNamed('coverage', 'Merged coverage against the thresholds')
    expect(merge.run).toBe(`npm run coverage -- --merge-reports=${COVERAGE_BLOB_DIR} --silent`)
    expect(merge.if).toBeUndefined()
    expect(merge.env).toBeUndefined()
    expect(stepNamed('coverage', 'All coverage blobs are there').if).toBeUndefined()
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf-8')) as { scripts: Record<string, string> }
    expect(pkg.scripts.coverage).toBe('vitest run --coverage')
  })

  describe('the blob check', () => {
    const script = stepNamed('coverage', 'All coverage blobs are there').run ?? ''
    const made: string[] = []
    afterAll(() => {
      for (const dir of made) rmSync(dir, { recursive: true, force: true })
    })
    const withBlobs = (blobs: Record<string, string>): number | null => {
      const dir = mkdtempSync(path.join(tmpdir(), 'coverage-check-'))
      made.push(dir)
      mkdirSync(path.join(dir, COVERAGE_BLOB_DIR))
      for (const [part, body] of Object.entries(blobs)) writeFileSync(path.join(dir, COVERAGE_BLOB_DIR, `${part}.json`), body)
      return exitOf(script, {}, dir)
    }

    const all = Object.fromEntries(COVERAGE_PARTS.map((part) => [part, 'x']))

    it('is green with all three blobs', () => {
      expect(withBlobs(all)).toBe(0)
    })
    it.each([
      ['no default blob', { 'pg-modules-1': 'x', 'pg-modules-2': 'x' }],
      ['no blob of the first PG shard', { default: 'x', 'pg-modules-2': 'x' }],
      ['no blob of the second PG shard', { default: 'x', 'pg-modules-1': 'x' }],
      ['an empty blob', { default: 'x', 'pg-modules-1': 'x', 'pg-modules-2': '' }],
      ['no blob at all', {}],
      ['a fourth blob next to the three', { default: 'x', 'pg-modules-1': 'x', 'pg-modules-2': 'x', extra: 'x' }],
      ['three blobs of which one is not a part', { default: 'x', 'pg-modules-1': 'x', extra: 'x' }],
    ] as Array<[string, Record<string, string>]>)('is red with %s', (_label, blobs) => {
      expect(withBlobs(blobs)).toBe(1)
    })
  })
})

describe('the required context test reads the merge job', () => {
  const run = stepNamed('test', 'Both halves succeeded').run ?? ''
  const green = {
    VITEST_RESULT: 'success', GATES_RESULT: 'success', GATES_SLOW_RESULT: 'success', PYTHON_TESTS_RESULT: 'success',
    PG_DECIDE_RESULT: 'success', PG_DECIDE_OUTPUT: 'true', PG_PARITY_RESULT: 'success',
  }

  it('needs the job and passes its result and the event to the decision', () => {
    expect(doc.jobs.test.needs).toContain('coverage')
    const step = stepNamed('test', 'Both halves succeeded')
    expect(step.env?.COVERAGE_RESULT).toBe('${{ needs.coverage.result }}')
    expect(step.env?.EVENT).toBe('${{ github.event_name }}')
  })

  it.each([
    ['push', 'success', 0],
    ['push', 'failure', 1],
    ['push', 'cancelled', 1],
    ['push', 'skipped', 1],
    ['push', '', 1],
    ['pull_request', 'skipped', 0],
    ['pull_request', 'failure', 1],
    ['pull_request', 'cancelled', 1],
    ['pull_request', '', 1],
    ['', 'skipped', 1],
  ] as Array<[string, string, number]>)("event '%s', coverage '%s' -> exit %i", (event, result, want) => {
    expect(exitOf(run, { ...green, EVENT: event, COVERAGE_RESULT: result })).toBe(want)
  })
})

// The merge itself, on a fixture: two part runs with their own test lists, each covering one of two functions, merged
// under a threshold only the union reaches. A vitest that stopped enforcing the thresholds on a merge is red here.
describe('merging the blob reports of two parts', () => {
  let dir: string

  const vitest = (...args: string[]): { status: number | null; output: string } => {
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? dir, NO_COLOR: '1' }
    const r = spawnSync(process.execPath, [path.join(dir, 'node_modules/vitest/vitest.mjs'), 'run', '--coverage', ...args], {
      cwd: dir, env, encoding: 'utf-8', timeout: 60000,
    })
    return { status: r.status, output: `${r.stdout}${r.stderr}` }
  }

  const config = (body: string): string => `export default { test: { ${body} } }\n`
  const coverage = "coverage: { provider: 'v8', include: ['src/**/*.js'], reporter: ['text-summary']"

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'coverage-merge-'))
    symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'))
    mkdirSync(path.join(dir, 'src'))
    writeFileSync(path.join(dir, 'package.json'), '{ "name": "fixture", "type": "module" }\n')
    writeFileSync(path.join(dir, 'src/two.js'), 'export function first() {\n  return 1\n}\nexport function second() {\n  return 2\n}\n')
    for (const [part, fn, value] of [['a', 'first', 1], ['b', 'second', 2]] as const) {
      writeFileSync(
        path.join(dir, `${part}.test.js`),
        `import { expect, it } from 'vitest'\nimport { ${fn} } from './src/two.js'\nit('${fn}', () => expect(${fn}()).toBe(${value}))\n`,
      )
      writeFileSync(path.join(dir, `vitest.${part}.config.mjs`), config(`include: ['${part}.test.js'], ${coverage} }`))
    }
    writeFileSync(path.join(dir, 'vitest.config.mjs'), config(`include: ['a.test.js'], ${coverage}, thresholds: { functions: 100 } }`))
    for (const part of ['a', 'b']) {
      const r = vitest('--config', `vitest.${part}.config.mjs`, '--reporter=blob', `--outputFile.blob=blobs/${part}.json`)
      expect(r.status, r.output).toBe(0)
    }
  }, 120000)

  afterAll(() => {
    // the node_modules entry is a link: remove it first, so the recursive delete can not follow it
    if (!dir) return
    rmSync(path.join(dir, 'node_modules'), { force: true })
    rmSync(dir, { recursive: true, force: true })
  })

  it('passes on the union of the two', () => {
    const r = vitest('--merge-reports=blobs')
    expect(r.status, r.output).toBe(0)
    expect(r.output).toMatch(/Functions\s*:\s*100% \( 2\/2 \)/)
  }, 90000)

  it('is red when one part is missing from the merge', () => {
    mkdirSync(path.join(dir, 'one'))
    writeFileSync(path.join(dir, 'one/a.json'), readFileSync(path.join(dir, 'blobs/a.json')))
    const r = vitest('--merge-reports=one')
    expect(r.status, r.output).not.toBe(0)
    expect(r.output).toMatch(/threshold/i)
  }, 90000)

  it('is red on a blob it can not read', () => {
    mkdirSync(path.join(dir, 'broken'))
    writeFileSync(path.join(dir, 'broken/a.json'), readFileSync(path.join(dir, 'blobs/a.json')))
    writeFileSync(path.join(dir, 'broken/b.json'), 'not a blob')
    const r = vitest('--merge-reports=broken')
    expect(r.status, r.output).not.toBe(0)
  }, 90000)
})
