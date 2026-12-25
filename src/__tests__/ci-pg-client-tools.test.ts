// The pg-suite job runs the restore-drill test (scripts/__tests__/pg-restore-drill.pg.test.ts), which needs the REAL
// pg_dump / pg_restore / psql of the SERVER's major and treats a missing client as an error, never a skip. The runner has no such
// client in a place the test looks, so the job installs it. This file pins that wiring: the step exists, it runs before the PG
// tests, it installs the major of the service image, and it refuses a client of any other major. No network, no PostgreSQL.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { load as yamlLoad } from 'js-yaml'
import { listUseTestDbFiles } from './helpers/use-test-db-files.js'

const ROOT = path.resolve(__dirname, '..', '..')

// The app-role legs run a file list derived from the tree. A broken marker would empty it, and a leg that runs nothing
// must not be able to look green.
describe('the file list of the app-role run', () => {
  const files = listUseTestDbFiles(ROOT)
  interface Cfg { test: { include?: string[]; env?: Record<string, string>; globalSetup?: string[]; passWithNoTests?: boolean } }
  const load = async (): Promise<Cfg> =>
    (await import(/* @vite-ignore */ pathToFileURL(path.join(ROOT, 'vitest.pg-app-role.config.ts')).href) as { default: Cfg }).default

  it('is not empty: it finds the database tests, one of them by name, and not a file that only imports the helper', () => {
    expect(files.length).toBeGreaterThan(350)
    expect(files).toContain('src/__tests__/approval-vault-statements.test.ts')
    expect(files).not.toContain('src/__tests__/cache-owner.test.ts')
  })

  it('is what the config runs, as the app role, behind the strict server check, and red when empty', async () => {
    const cfg = await load()
    expect(cfg.test.include).toEqual(files)
    expect(cfg.test.env?.MARVEEN_TEST_PG_ROLE).toBe('app')
    expect(cfg.test.globalSetup).toEqual(['./src/__tests__/pg/global-setup.ts'])
    expect(cfg.test.passWithNoTests).toBe(false)
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf-8')) as { scripts: Record<string, string> }
    expect(pkg.scripts['test:app-role']).toBe('vitest run --config vitest.pg-app-role.config.ts')
  })
})

interface Step { name?: string; run?: string }
interface Job { steps?: Step[]; services?: Record<string, { image?: string }> }
const doc = yamlLoad(readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf-8')) as { jobs: Record<string, Job> }
const job = doc.jobs['pg-suite']
const steps = job.steps ?? []
const indexOfRun = (needle: string): number => steps.findIndex((s) => (s.run ?? '').includes(needle))

/** The server major, from the service image tag (pgvector/pgvector:<ver>-pg<major>@sha256:...). */
function serverMajor(): number {
  const m = /-pg(\d+)(?:@|$)/.exec(job.services?.postgres?.image ?? '')
  expect(m, 'the service image tag names its PostgreSQL major (-pg<N>)').not.toBeNull()
  return Number(m![1])
}

describe('pg-suite installs the PostgreSQL client tools the restore drill needs', () => {
  const at = indexOfRun('postgresql-client-')
  const install = steps[at]?.run ?? ''

  it('has an install step, and it runs before the PG tests that include the drill', () => {
    expect(at, 'an install step with postgresql-client-<major>').toBeGreaterThan(-1)
    // the suite step runs the matrix leg's command (baseline: npm run test:pg, which the restore drill is part of)
    expect(indexOfRun('matrix.leg.command')).toBeGreaterThan(at)
  })

  it('runs the three PostgreSQL suites as matrix legs that cannot be skipped and do not cancel each other', () => {
    const strategy = (doc.jobs['pg-suite'] as unknown as { strategy: { 'fail-fast': boolean; matrix: { leg: Array<{ name: string; command: string; if?: string }> } } }).strategy
    expect(strategy['fail-fast']).toBe(false)
    expect(strategy.matrix.leg.map((l) => l.command)).toEqual([
      'npm run test:pg',
      'npm run test:app-role -- --shard=1/2 --passWithNoTests=false',
      'npm run test:app-role -- --shard=2/2 --passWithNoTests=false',
    ])
    expect(strategy.matrix.leg.every((l) => l.if === undefined)).toBe(true)
    expect((doc.jobs['pg-suite'] as unknown as { if?: string }).if).toBe("needs.pg-decide.outputs.pg == 'true'")
  })

  // A shard that is not in the list is a part of the test files nobody runs, in a job that stays green. Independent of the
  // exact list above: whatever the number of shards becomes, every 1..N has to be there, once.
  describe('every shard of the app-role script is in the matrix', () => {
    const commands = (doc.jobs['pg-suite'] as unknown as { strategy: { matrix: { leg: Array<{ command: string }> } } }).strategy.matrix.leg.map((l) => l.command)

    /** null when the legs of `script` are the shards 1..N of one N, each once and each red on an empty run; else why not. */
    function shardGap(list: string[], script: string): string | null {
      const legs = list.filter((c) => c === `npm run ${script}` || c.startsWith(`npm run ${script} `))
      if (legs.length === 0) return 'no leg runs the script'
      const shape = new RegExp(`^npm run ${script} -- --shard=([1-9]\\d*)/([1-9]\\d*) --passWithNoTests=false$`)
      const shards: number[] = []
      const totals = new Set<number>()
      for (const leg of legs) {
        const m = shape.exec(leg)
        if (!m) return `not a shard command: ${leg}`
        shards.push(Number(m[1]))
        totals.add(Number(m[2]))
      }
      if (totals.size !== 1) return 'the legs do not agree on the number of shards'
      const [total] = totals
      const want = Array.from({ length: total }, (_, i) => i + 1)
      shards.sort((a, b) => a - b)
      return shards.join(',') === want.join(',') ? null : `shards ${shards.join(',')} of ${total}`
    }

    const scripts = ['test:app-role']

    it.each(scripts)('%s', (script) => {
      expect(shardGap(commands, script)).toBeNull()
    })

    it.each(scripts)('%s: the check is red when any one of its rows is deleted or doubled', (script) => {
      const rows = commands.flatMap((c, i) => (c.startsWith(`npm run ${script} `) ? [i] : []))
      expect(rows.length).toBeGreaterThan(1)
      for (const row of rows) {
        expect(shardGap(commands.filter((_, i) => i !== row), script), `without row ${row}`).not.toBeNull()
        expect(shardGap([...commands, commands[row]], script), `row ${row} twice`).not.toBeNull()
      }
    })

    it.each([
      ['no leg at all', ['npm run test:pg']],
      ['one shard of two', ['npm run s -- --shard=1/2 --passWithNoTests=false']],
      ['two different totals', ['npm run s -- --shard=1/2 --passWithNoTests=false', 'npm run s -- --shard=2/3 --passWithNoTests=false']],
      ['a shard above the total', ['npm run s -- --shard=1/1 --passWithNoTests=false', 'npm run s -- --shard=2/1 --passWithNoTests=false']],
      ['an empty shard allowed to pass', ['npm run s -- --shard=1/1']],
      ['a file filter on a shard', ['npm run s -- --shard=1/1 --passWithNoTests=false one-file']],
    ])('the check is red on %s', (_label, list) => {
      expect(shardGap(list, 's')).not.toBeNull()
    })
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
