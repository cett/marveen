// The pg-parity job runs the restore-drill test (scripts/__tests__/pg-restore-drill.pg.test.ts), which needs the REAL
// pg_dump / pg_restore / psql of the SERVER's major and treats a missing client as an error, never a skip. The runner has no such
// client in a place the test looks, so the job installs it. This file pins that wiring: the step exists, it runs before the PG
// tests, it installs the major of the service image, and it refuses a client of any other major. No network, no PostgreSQL.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { load as yamlLoad } from 'js-yaml'

const ROOT = path.resolve(__dirname, '..', '..')

interface Step { name?: string; run?: string }
interface Job { steps?: Step[]; services?: Record<string, { image?: string }> }
const doc = yamlLoad(readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf-8')) as { jobs: Record<string, Job> }
const job = doc.jobs['pg-parity']
const steps = job.steps ?? []
const indexOfRun = (needle: string): number => steps.findIndex((s) => (s.run ?? '').includes(needle))

/** The server major, from the service image tag (pgvector/pgvector:<ver>-pg<major>@sha256:...). */
function serverMajor(): number {
  const m = /-pg(\d+)(?:@|$)/.exec(job.services?.postgres?.image ?? '')
  expect(m, 'the service image tag names its PostgreSQL major (-pg<N>)').not.toBeNull()
  return Number(m![1])
}

describe('pg-parity installs the PostgreSQL client tools the restore drill needs', () => {
  const at = indexOfRun('postgresql-client-')
  const install = steps[at]?.run ?? ''

  it('has an install step, and it runs before the PG tests that include the drill', () => {
    expect(at, 'an install step with postgresql-client-<major>').toBeGreaterThan(-1)
    // the suite step runs the matrix leg's command (baseline: npm run test:pg, which the restore drill is part of)
    expect(indexOfRun('matrix.leg.command')).toBeGreaterThan(at)
  })

  it('runs the three PostgreSQL suites as matrix legs that cannot be skipped and do not cancel each other', () => {
    const strategy = (doc.jobs['pg-parity'] as unknown as { strategy: { 'fail-fast': boolean; matrix: { leg: Array<{ name: string; command: string; if?: string }> } } }).strategy
    expect(strategy['fail-fast']).toBe(false)
    expect(strategy.matrix.leg.map((l) => l.command)).toEqual(['npm run test:pg', 'npm run test:pg-modules', 'npm run test:pg-modules-app'])
    expect(strategy.matrix.leg.every((l) => l.if === undefined)).toBe(true)
    expect((doc.jobs['pg-parity'] as unknown as { if?: string }).if).toBe("needs.pg-decide.outputs.pg == 'true'")
  })

  it('the matrix suite step runs exactly the leg command, with no if and no continue-on-error (a leg must not pass by skipping)', () => {
    const suite = steps.find((s) => s.run === '${{ matrix.leg.command }}') as Record<string, unknown> | undefined
    expect(suite, 'a step that runs the matrix leg command').toBeDefined()
    expect(suite).not.toHaveProperty('if')
    expect(suite).not.toHaveProperty('continue-on-error')
  })

  it('installs the major of the service image (a client of another major makes the drill refuse to run)', () => {
    expect(install).toContain(`postgresql-client-${serverMajor()}`)
    expect(install).not.toMatch(new RegExp(`postgresql-client-(?!${serverMajor()}\\b)\\d+`))
  })

  it('gets the client from the PostgreSQL project repository (the distribution one does not reliably carry that major)', () => {
    expect(install).toContain('/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh')
  })

  it('refuses a client that is not that major, for all three tools, in the directory the drill looks in', () => {
    for (const tool of ['pg_dump', 'pg_restore', 'psql']) expect(install).toContain(tool)
    expect(install).toContain(`/usr/lib/postgresql/${serverMajor()}/bin/`)
    expect(install).toContain(`*" ${serverMajor()}."*) ;;`)
    expect(install).toMatch(/\*\) echo .*exit 1/)
  })

  it('retries the install (the job is part of the required context) but ends red after the last failed attempt', () => {
    expect(install).toMatch(/for attempt in 1 2 3/)
    expect(install).toMatch(/\[ "\$attempt" -eq 3 \]; then\s+exit 1/)
  })
})
