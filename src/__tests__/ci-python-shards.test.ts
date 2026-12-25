// The Python tests of .github/workflows/ci.yml run as matrix shards (job python-tests), and the required context `test` needs every
// shard. These tests pin the shape of that split in the workflow: the shard number comes from the matrix, the shards run the same
// steps as the `gates` job's changed-paths decision, nothing at job level can skip or hide a shard, and the PostgreSQL matrix job
// has no job-level continue-on-error. The runner's own split rules are in scripts/__tests__/run-python-tests.test.sh.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { load as yamlLoad } from 'js-yaml'

const ROOT = path.resolve(__dirname, '..', '..')
const CI_TEXT = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf-8')

interface Step { name?: string; run?: string; if?: string; env?: Record<string, string>; with?: Record<string, unknown>; id?: string; 'continue-on-error'?: unknown }
interface Job {
  needs?: string | string[]
  if?: string
  'continue-on-error'?: unknown
  strategy?: { 'fail-fast'?: boolean; matrix?: { shard?: unknown[]; leg?: unknown[] } }
  steps?: Step[]
}
const doc = yamlLoad(CI_TEXT) as { jobs: Record<string, Job> }

const needsOf = (job: string): string[] => {
  const n = doc.jobs[job]?.needs
  return Array.isArray(n) ? [...n].sort() : typeof n === 'string' ? [n] : []
}
const stepNamed = (job: string, name: string): Step => {
  const step = (doc.jobs[job]?.steps ?? []).find((s) => s.name === name)
  expect(step, `job ${job} has the step "${name}"`).toBeDefined()
  return step!
}

describe('the python-tests shard job', () => {
  it('exists, needs build-checks like gates, and is a three-shard matrix with fail-fast off', () => {
    expect(doc.jobs['python-tests'], 'a job named python-tests exists').toBeDefined()
    expect(needsOf('python-tests')).toEqual(['build-checks'])
    expect(doc.jobs['python-tests'].strategy?.['fail-fast']).toBe(false)
    // the numbers 1..N: a repeated or missing number would leave a part of the files unrun
    expect(doc.jobs['python-tests'].strategy?.matrix?.shard).toEqual([1, 2, 3])
  })

  it('has no job-level if and no job-level continue-on-error, so no shard can be skipped or hidden as a whole', () => {
    expect(doc.jobs['python-tests'].if).toBeUndefined()
    expect(doc.jobs['python-tests']['continue-on-error']).toBeUndefined()
  })

  it('takes its shard from the matrix (its number of job-total), so the count is written once', () => {
    const step = stepNamed('python-tests', 'Python tests (shard)')
    expect(step.env?.SHARD).toBe('${{ matrix.shard }}/${{ strategy.job-total }}')
    expect(step.run).toContain('-s "$SHARD"')
  })

  it('no workflow expression does arithmetic: GitHub has no such operator and refuses the whole file, so no job starts', () => {
    const arithmetic = (text: string): string[] =>
      [...text.matchAll(/\$\{\{(.*?)\}\}/gs)].map((m) => m[1].replace(/'[^']*'/g, "''")).filter((e) => /[+/%]|\s[-*]\s/.test(e))
    expect(arithmetic('${{ strategy.job-index + 1 }}')).toHaveLength(1)
    expect(arithmetic(CI_TEXT)).toEqual([])
  })

  it('runs the Python tests with REQUIRE_ZSH=1, like gates did, and no continue-on-error on the step', () => {
    const step = stepNamed('python-tests', 'Python tests (shard)')
    expect(step.env?.REQUIRE_ZSH).toBe('1')
    expect(step).not.toHaveProperty('continue-on-error')
  })

  it('keeps the same changed-paths decision as gates, step for step (same run text, same fetch depth)', () => {
    expect(stepNamed('python-tests', 'Changed paths (scripts group)').run).toBe(stepNamed('gates', 'Changed paths (scripts group)').run)
    const fetchDepth = (job: string): unknown => (stepNamed(job, 'Checkout').with as Record<string, unknown>)['fetch-depth']
    expect(fetchDepth('python-tests')).toBe(fetchDepth('gates'))
  })

  it('a skipped python step is decided by the changed-paths answer, and only an explicit false skips it', () => {
    expect(stepNamed('python-tests', 'Python tests (shard)').if).toBe("steps.paths.outputs.python != 'false'")
  })
})

describe('gates and the aggregate', () => {
  it('gates no longer runs the Python tests, and keeps the source tree guards for the case the Python tests are skipped', () => {
    const names = (doc.jobs.gates.steps ?? []).map((s) => s.name)
    expect(names).not.toContain('Python tests')
    expect(names).not.toContain('Python tests (shard)')
    expect((doc.jobs.gates.steps ?? []).some((s) => (s.run ?? '').includes('run-python-tests.sh'))).toBe(false)
    expect(names).toContain('Source tree guards')
  })

  it('the test job runs always(), so a red or skipped shard reaches its check instead of skipping the required context', () => {
    expect(doc.jobs.test.if).toBe('always()')
  })

  it('the test job needs every shard and reads the shard result', () => {
    expect(needsOf('test')).toContain('python-tests')
    expect(CI_TEXT).toContain('PYTHON_TESTS_RESULT: ${{ needs.python-tests.result }}')
    expect(stepNamed('test', 'Both halves succeeded').run).toContain('if [ "$PYTHON_TESTS_RESULT" != "success" ]')
  })

  it('the required check names are still jobs of ci.yml (or of secret-gate.yml for scan): none was renamed', () => {
    for (const job of ['security', 'build-checks', 'test', 'qa-scanners', 'pg-decide', 'pg-parity']) {
      expect(doc.jobs[job], `ci.yml job ${job}`).toBeDefined()
    }
    const scanText = readFileSync(path.join(ROOT, '.github/workflows/secret-gate.yml'), 'utf-8')
    expect(scanText).toMatch(/^ {2}scan:$/m)
  })
})

describe('the PostgreSQL matrix job pg-suite', () => {
  it('has no job-level continue-on-error: a red leg is a red job that the gate pg-parity reads', () => {
    expect(doc.jobs['pg-suite']['continue-on-error']).toBeUndefined()
    const legs = (doc.jobs['pg-suite'].strategy?.matrix?.leg ?? []) as { name: string }[]
    expect(legs.map((l) => l.name)).toEqual(['baseline', 'app-1', 'app-2'])
  })

  it('the step-level continue-on-error of the RLS report stays on its step, not on the job', () => {
    const rls = (doc.jobs['pg-suite'].steps ?? []).find((s) => s.name === 'PostgreSQL RLS overhead (report only)')
    expect(rls?.['continue-on-error']).toBe(true)
  })
})
