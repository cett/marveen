// The PostgreSQL gate in .github/workflows/ci.yml. The required name is `pg-parity` (develop names it), and it is a gate job
// that reads the matrix job `pg-suite` and decides: green only when pg-suite succeeded, or when pg-decide succeeded, answered
// false and pg-suite was skipped. The decision is run here as the real `run:` script, with the job results as environment,
// so a change to the decision table is red here. No network, no PostgreSQL.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { load as yamlLoad } from 'js-yaml'

const ROOT = path.resolve(__dirname, '..', '..')

interface Step { name?: string; run?: string }
interface Job { needs?: string | string[]; if?: string; steps?: Step[]; strategy?: { matrix?: { leg?: unknown[] } } }
const doc = yamlLoad(readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf-8')) as { jobs: Record<string, Job> }

function stepRun(job: string, stepName: string): string {
  const step = (doc.jobs[job]?.steps ?? []).find((s) => s.name === stepName)
  expect(step, `job ${job} has the step "${stepName}"`).toBeDefined()
  return step!.run ?? ''
}

/** Runs a `run:` script with the given environment and returns its exit status. */
function exitOf(script: string, env: Record<string, string>): number | null {
  const r = spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env }, encoding: 'utf-8' })
  return r.status
}

const needsOf = (job: string): string[] => {
  const n = doc.jobs[job]?.needs
  return Array.isArray(n) ? [...n].sort() : typeof n === 'string' ? [n] : []
}

describe('the PostgreSQL gate job pg-parity', () => {
  it('is the gate: it needs pg-decide and the matrix job pg-suite, and runs whatever their results are', () => {
    expect(doc.jobs['pg-parity'], 'a job named pg-parity exists').toBeDefined()
    expect(needsOf('pg-parity')).toEqual(['pg-decide', 'pg-suite'])
    expect(doc.jobs['pg-parity'].if).toBe('always()')
    expect(doc.jobs['pg-parity'].strategy, 'the gate has no matrix of its own').toBeUndefined()
  })

  it('has no continue-on-error on the gate job or on its decision step, and the decision step has no if of its own', () => {
    const gateJob = doc.jobs['pg-parity'] as unknown as { 'continue-on-error'?: unknown }
    expect(gateJob['continue-on-error']).toBeUndefined()
    const decide = (doc.jobs['pg-parity'].steps ?? []).find((s) => s.name === 'Decide the PostgreSQL gate') as unknown as Record<string, unknown>
    expect(decide).toBeDefined()
    expect(decide).not.toHaveProperty('continue-on-error')
    expect(decide).not.toHaveProperty('if')
  })

  it('the decision step spells out the green conditions: pg-decide success and (pg=true and pg-suite success, or pg=false and pg-suite skipped)', () => {
    const run = stepRun('pg-parity', 'Decide the PostgreSQL gate')
    expect(run).toContain('if [ "$PG_DECIDE_RESULT" != "success" ]; then')
    expect(run).toContain('if [ "$PG_DECIDE_OUTPUT" = "true" ] && [ "$PG_SUITE_RESULT" = "success" ]; then')
    expect(run).toContain('if [ "$PG_DECIDE_OUTPUT" = "false" ] && [ "$PG_SUITE_RESULT" = "skipped" ]; then')
  })

  it('the matrix job is pg-suite with its three PostgreSQL legs, and it is the job that decide skips', () => {
    expect(doc.jobs['pg-suite'], 'the matrix job is named pg-suite').toBeDefined()
    expect(doc.jobs['pg-suite'].strategy?.matrix?.leg).toHaveLength(3)
    expect(needsOf('pg-suite')).toEqual(['pg-decide'])
  })

  it('the test job needs the gate and reads its result', () => {
    expect(needsOf('test')).toContain('pg-parity')
    const test = doc.jobs.test
    expect(test.steps?.find((s) => s.name === 'Both halves succeeded')).toBeDefined()
    expect(readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf-8')).toContain("PG_PARITY_RESULT: ${{ needs.pg-parity.result }}")
  })
})

describe('the gate decides pg-parity from pg-decide and pg-suite', () => {
  const gate = stepRun('pg-parity', 'Decide the PostgreSQL gate')
  // [pg-decide result, pg-decide answer, pg-suite result, expected exit: 0 green, anything else red]
  const rows: Array<[string, string, string, number]> = [
    ['success', 'true', 'success', 0],
    ['success', 'true', 'failure', 1],
    ['success', 'true', 'cancelled', 1],
    ['success', 'true', 'skipped', 1],
    ['success', 'false', 'skipped', 0],
    ['success', 'false', 'success', 1],
    ['success', 'false', 'failure', 1],
    ['success', 'false', 'cancelled', 1],
    ['success', '', 'skipped', 1],
    ['success', '', 'success', 1],
    ['failure', 'true', 'success', 1],
    ['failure', 'false', 'skipped', 1],
    ['cancelled', 'false', 'skipped', 1],
    ['skipped', 'false', 'skipped', 1],
  ]
  for (const [decide, answer, suite, want] of rows) {
    it(`pg-decide ${decide} answer '${answer}', pg-suite ${suite} -> exit ${want}`, () => {
      expect(exitOf(gate, { PG_DECIDE_RESULT: decide, PG_DECIDE_OUTPUT: answer, PG_SUITE_RESULT: suite })).toBe(want)
    })
  }
})

describe('the test job is red unless the gate is green', () => {
  const test = stepRun('test', 'Both halves succeeded')
  const green = { VITEST_RESULT: 'success', GATES_RESULT: 'success', GATES_SLOW_RESULT: 'success', PYTHON_TESTS_RESULT: 'success', PG_DECIDE_RESULT: 'success', PG_DECIDE_OUTPUT: 'true', EVENT: 'pull_request', COVERAGE_RESULT: 'skipped' }
  it('green when the gate is success', () => {
    expect(exitOf(test, { ...green, PG_PARITY_RESULT: 'success' })).toBe(0)
  })
  for (const gateResult of ['failure', 'cancelled', 'skipped']) {
    it(`red when the gate is ${gateResult}`, () => {
      expect(exitOf(test, { ...green, PG_PARITY_RESULT: gateResult })).not.toBe(0)
    })
  }
  it('red when a needed job did not succeed, even with a green gate', () => {
    expect(exitOf(test, { ...green, GATES_RESULT: 'failure', PG_PARITY_RESULT: 'success' })).not.toBe(0)
  })
  for (const shardResult of ['failure', 'cancelled', 'skipped']) {
    it(`red when a python-tests shard is ${shardResult}, even with a green gate`, () => {
      expect(exitOf(test, { ...green, PYTHON_TESTS_RESULT: shardResult, PG_PARITY_RESULT: 'success' })).not.toBe(0)
    })
  }
})
