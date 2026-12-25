// The job `vitest` and the coverage gate of a push: the default suite runs in shards, each with its own PostgreSQL, each
// writes a blob report, the job `coverage` merges them and enforces the thresholds, and the required context `test` is
// red unless that passed.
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
    expect(isCoveragePart('default-1', {})).toBe(false)
    expect(isCoveragePart('default-1', { MARVEEN_COVERAGE_PART: '' })).toBe(false)
  })

  it('a run is its own part only, the two shards are two parts', () => {
    expect(isCoveragePart('default-1', { MARVEEN_COVERAGE_PART: 'default-1' })).toBe(true)
    expect(isCoveragePart('default-2', { MARVEEN_COVERAGE_PART: 'default-1' })).toBe(false)
  })

  it('an unknown name is an error, not a run that silently writes no blob (the unsharded name is unknown now)', () => {
    for (const name of ['default', 'pg-modules-1']) {
      expect(() => isCoveragePart('default-1', { MARVEEN_COVERAGE_PART: name }), name).toThrow(/must be one of default-1, default-2/)
    }
  })
})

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

  it.each(COVERAGE_PARTS)('as the %s part it writes the blob of that name and leaves the thresholds to the merge', async (part) => {
    const cfg = await loadConfig('vitest.config.ts', part)
    expect(cfg.test.coverage?.thresholds).toBeUndefined()
    expect(cfg.test.reporters).toContainEqual(blobReporter(part))
  })
})

describe('the vitest job in ci.yml', () => {
  interface VitestJob {
    'timeout-minutes'?: number
    'continue-on-error'?: unknown
    if?: string
    strategy: { 'fail-fast': boolean; matrix: { shard: number[] } }
    env?: Record<string, string>
    services?: Record<string, { image?: string }>
  }
  const job = doc.jobs.vitest as unknown as VitestJob
  const shards = job.strategy.matrix.shard

  it('runs shards 1..N, each once, none of them skippable, and a red one does not cancel the others', () => {
    expect(shards.length).toBeGreaterThan(1)
    expect(shards).toEqual(Array.from({ length: shards.length }, (_, i) => i + 1))
    expect(job.strategy['fail-fast']).toBe(false)
    expect(job.if).toBeUndefined()
    expect(job['continue-on-error']).toBeUndefined()
    for (const step of stepsOf('vitest')) expect(step['continue-on-error'], step.name).toBeUndefined()
  })

  it('has a PostgreSQL server of the same image as pg-suite, and names it for the tests', () => {
    const suite = doc.jobs['pg-suite'] as unknown as VitestJob
    expect(job.services?.postgres?.image).toBe(suite.services?.postgres?.image)
    expect(job.env?.MARVEEN_PG_TEST_URL).toBe(suite.env?.MARVEEN_PG_TEST_URL)
    expect(job.env?.MARVEEN_PG_TEST_URL).toMatch(/^postgres:\/\//)
  })

  it('both the pull request step and the push step pass their shard, and only the event decides which one runs', () => {
    const related = stepNamed('vitest', 'Vitest on the changed files')
    expect(related.if).toBe("github.event_name == 'pull_request'")
    expect(related.env?.SHARD).toBe('${{ matrix.shard }}/${{ strategy.job-total }}')
    expect(related.run).toBe('bash scripts/ci-vitest-related.sh "$BASE_SHA" "--shard=$SHARD"')
    const full = stepNamed('vitest', 'Coverage')
    expect(full.if).toBe("github.event_name == 'push'")
    expect(full.env?.SHARD).toBe('${{ matrix.shard }}/${{ strategy.job-total }}')
    expect(full.run).toBe('npm run coverage -- "--shard=$SHARD"')
  })

  it('each shard is the coverage part of its number, and the parts are exactly the shards', () => {
    expect(stepNamed('vitest', 'Coverage').env?.MARVEEN_COVERAGE_PART).toBe('default-${{ matrix.shard }}')
    expect(shards.map((n) => `default-${n}`)).toEqual([...COVERAGE_PARTS])
  })

  it('each shard uploads its blob under its own name, a missing file fails the upload, and the download takes all', () => {
    const download = stepNamed('coverage', 'Download the coverage blobs')
    expect(download.with).toEqual({ pattern: 'coverage-blob-*', path: COVERAGE_BLOB_DIR, 'merge-multiple': true })
    const upload = stepNamed('vitest', 'Upload the coverage blob')
    expect(upload.with?.name).toBe('coverage-blob-default-${{ matrix.shard }}')
    expect(upload.with?.path).toBe(`${COVERAGE_BLOB_DIR}/default-\${{ matrix.shard }}.json`)
    expect(upload.with?.['if-no-files-found']).toBe('error')
  })

  it('no step overrides a threshold on the command line', () => {
    expect(CI_TEXT).not.toContain('coverage.thresholds')
  })
})

describe('the merge job coverage', () => {
  it('waits for every part, runs on a push, and nothing in it may fail quietly', () => {
    expect(doc.jobs.coverage?.needs).toEqual(['vitest'])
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

    it('is green with both blobs', () => {
      expect(withBlobs(all)).toBe(0)
    })
    it.each([
      ['no blob of the first shard', { 'default-2': 'x' }],
      ['no blob of the second shard', { 'default-1': 'x' }],
      ['an empty blob', { 'default-1': 'x', 'default-2': '' }],
      ['no blob at all', {}],
      ['a third blob next to the two', { 'default-1': 'x', 'default-2': 'x', extra: 'x' }],
      ['two blobs of which one is not a part', { 'default-1': 'x', extra: 'x' }],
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
