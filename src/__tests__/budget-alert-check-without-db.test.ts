// The weekly quota check reads files only, so `budget-alert-check` runs it with the database down too. Run as the scheduler
// runs it, through scripts/with-config.ts, from a throwaway copy of the tree: the project root, the store, .env and HOME
// are all inside it, so nothing of this checkout or of this machine is read and no message can leave (no channel is set).
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PG_URL_KEY } from '../db/pg/url.js'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const UNREACHABLE = 'postgres://user:placeholder-password@127.0.0.1:1/placeholder'

let tree: string

beforeAll(() => {
  tree = mkdtempSync(join(tmpdir(), 'budget-check-tree-'))
  const skipTests = (p: string) => !p.endsWith('__tests__')
  cpSync(join(ROOT, 'src'), join(tree, 'src'), { recursive: true, filter: skipTests })
  cpSync(join(ROOT, 'scripts'), join(tree, 'scripts'), { recursive: true, filter: skipTests })
  for (const f of ['package.json', 'product.json', 'tsconfig.json']) cpSync(join(ROOT, f), join(tree, f))
  symlinkSync(join(ROOT, 'node_modules'), join(tree, 'node_modules'))
  for (const d of ['store', 'home']) mkdirSync(join(tree, d))
  // 85% of the weekly window, the reset two days ahead: an alert is due
  const nowSec = Math.floor(Date.now() / 1000)
  writeFileSync(join(tree, 'store', '.claude-rate-limits.json'), JSON.stringify({
    written_at: nowSec - 60,
    rate_limits: { seven_day: { used_percentage: 85, resets_at: nowSec + 2 * 86_400 } },
  }))
})

afterAll(() => rmSync(tree, { recursive: true, force: true }))

function run(script: string): { status: number | null; output: string } {
  const r = spawnSync(join(tree, 'node_modules', '.bin', 'tsx'), [join(tree, 'scripts', 'with-config.ts'), script], {
    cwd: tree,
    encoding: 'utf8',
    timeout: 90_000,
    // nothing inherited: no channel token, chat id or store override of the environment that runs the suite
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: join(tree, 'home'), [PG_URL_KEY]: UNREACHABLE },
  })
  // the log lines are coloured: the codes go, so a field and its value read as one
  return { status: r.status, output: `${r.stdout ?? ''}\n${r.stderr ?? ''}`.replace(/\u001b\[[0-9;]*m/g, '') }
}

describe('budget-alert-check through the runner with an unreachable database', () => {
  it('still evaluates the weekly quota, then fails the run', () => {
    const { status, output } = run('budget-alert-check')

    expect(output).toContain('with-config: ')
    expect(output).toContain('budget-alert-check: weekly quota')
    expect(output).toMatch(/outcome\W+undelivered/) // the alert was due and there is no channel to take it
    expect(output).toContain('budget-alert-check failed') // the database failure is still the result of the run
    expect(status).toBe(1) // exits by itself: a hung pool would end in the spawn timeout (status null)
    expect(existsSync(join(tree, 'store', 'quota-alert-state.json'))).toBe(false) // nothing counted as sent
  })

  it('every other script still stops at the snapshot step', () => {
    const { status, output } = run('tenant-count')

    expect(status).toBe(1)
    expect(output.trim().split('\n').filter((l) => l.trim() !== '')).toHaveLength(1)
    expect(output).toContain('with-config: ')
  })
})
