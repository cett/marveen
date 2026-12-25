// A command-line tool that opens the database logs at startup (every migration it applies, the schema
// report). Those lines belong on stderr: shell scripts and tests read the tool's stdout. doctor.sh splits
// `agent-tokens check` into tab-separated fields, and `dashboard-user list` is read by a person or a script.
// scripts/lib/log-to-stderr.ts is the switch; this test pins that every such tool imports it first, and
// that the two stdout formats a script depends on stay clean.
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')

/**
 * Every non-test TypeScript file under scripts/ (not scripts/lib) that opens the database: the file calls initDatabase, or it
 * hands the database work to a body in src/ (runDashboardUserCli, runAgentTokensCli, runRegenSkillsCli: the script boots the backend inside that body).
 */
function dbOpeningTools(dir = join(ROOT, 'scripts')): string[] {
  const found: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === 'lib' || name === 'node_modules') continue
      found.push(...dbOpeningTools(path))
    } else if (name.endsWith('.ts') && /\binitDatabase\(|\brunDashboardUserCli\(|\brunAgentTokensCli\(|\brunRegenSkillsCli\(/.test(readFileSync(path, 'utf-8'))) {
      found.push(path)
    }
  }
  return found
}

describe('tools that open the database import the stderr switch first', () => {
  const tools = dbOpeningTools()

  it('finds the known tools (the scan is not empty)', () => {
    const names = tools.map(t => relative(ROOT, t))
    for (const known of ['scripts/dashboard-user.ts', 'scripts/agent-tokens.ts']) expect(names).toContain(known)
  })

  it.each(tools.map(t => [relative(ROOT, t), t]))('%s', (_name, path) => {
    const firstImport = readFileSync(path, 'utf-8').split('\n').find(l => /^import\s/.test(l))
    expect(firstImport).toMatch(/^import '(\.\/|\.\.\/)lib\/log-to-stderr\.js'$/)
  })
})

describe('agent-tokens stdout is only its result', () => {
  let storeDir: string
  beforeEach(() => { storeDir = mkdtempSync(join(tmpdir(), 'at-stdout-')) })
  afterEach(() => { rmSync(storeDir, { recursive: true, force: true }) })

  // No PostgreSQL URL in the child: the tool is PostgreSQL-only, so it refuses before it reads anything. The rows
  // themselves (the tab-separated check lines, the list) are pinned on PostgreSQL in pg/agent-tokens-cli.pg.test.ts.
  function cli(args: string[]) {
    const env: NodeJS.ProcessEnv = { ...process.env, MARVEEN_STORE_DIR: storeDir }
    delete env.MARVEEN_PG_URL
    return spawnSync(TSX, ['scripts/agent-tokens.ts', ...args], { cwd: ROOT, encoding: 'utf-8', env })
  }

  it('check without a PostgreSQL URL refuses: nothing on stdout, the reason on stderr', () => {
    const r = cli(['check'])
    expect(r.status, r.stderr).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('MARVEEN_PG_URL')
  })

  it('list without a PostgreSQL URL refuses: nothing on stdout, the reason on stderr', () => {
    const r = cli(['list'])
    expect(r.status, r.stderr).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('MARVEEN_PG_URL')
  })
})
