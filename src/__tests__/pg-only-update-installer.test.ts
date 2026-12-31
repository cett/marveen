// The shell side of the PostgreSQL-only build: scripts/pg-preflight.sh, the gate in update.sh, the installer step
// (scripts/pg-installer-step.sh + scripts/pg-probe.mjs) and the unit files.
//
// The update.sh cells run the REAL update.sh against a throw-away git origin and clone (a bare repo, two commits), with a
// stub `npm` that fails at once, so the run never reaches a restart. What they prove: a SQLite install is stopped AFTER the pull
// and BEFORE any build or restart, the source goes back to the old commit, and the SQLite file is byte-identical with no
// -wal/-shm; an install with a URL or the marker passes the gate (and then fails at the stubbed build, exit 6, which is how a
// cell tells "gate passed" from "gate stopped" (exit 7)).
//
// Privacy: neutral fixtures only (host-a, user-a, secret-a, db-a).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const SQLITE_BYTES = 'SQLite format 3\0sentinel-content-must-not-leak-77c1'
const URL_A = 'postgresql://user-a:secret-a@host-a:5432/db-a'

let tmp: string
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'pg-only-sh-')) })
afterEach(() => { rmSync(tmp, { recursive: true, force: true }) })

const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex')
const bash = (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}) =>
  spawnSync('bash', args, { cwd: opts.cwd ?? ROOT, encoding: 'utf-8', env: opts.env, input: opts.input, timeout: 90_000 })

/** An environment with no PostgreSQL layer anywhere (the three layers are pointed into the scratch dir). */
function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SECRET_MOUNT_DIR: join(tmp, 'no-secrets'),
    MARVEEN_PG_CONFIGURED: '',
    HOME: join(tmp, 'home'),
  }
  // the inherited PostgreSQL layers go first; the cell's own values (which may name MARVEEN_PG_URL) go after
  delete env['MARVEEN_PG_URL']
  delete env['MARVEEN_PG_MIGRATE_URL']
  delete env['MARVEEN_STORE_DIR']
  delete env['CLAUDECLAW_ENV_DIR']
  return { ...env, ...extra }
}

/** An install root: store/claudeclaw.db (unmarked SQLite install) unless `sqlite` is false. */
function makeRoot(name: string, sqlite = true): string {
  const root = join(tmp, name)
  mkdirSync(join(root, 'store'), { recursive: true })
  if (sqlite) writeFileSync(join(root, 'store', 'claudeclaw.db'), SQLITE_BYTES)
  return root
}

describe('scripts/pg-preflight.sh', () => {
  const run = (root: string, extra: NodeJS.ProcessEnv = {}) =>
    bash(['scripts/pg-preflight.sh', root], { env: cleanEnv(extra) })

  it('stops (78) on an unmarked SQLite install, names path/size/date and the way forward, never the content, and changes nothing', () => {
    const root = makeRoot('install-a')
    const db = join(root, 'store', 'claudeclaw.db')
    const before = { sum: sha(db), files: readdirSync(join(root, 'store')).sort() }
    const r = run(root)
    expect(r.status, r.stderr).toBe(78)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('PostgreSQL-only')
    expect(r.stderr).toContain(db)
    expect(r.stderr).toContain(`${statSync(db).size} bytes`)
    expect(r.stderr).toContain('docs/pg-provisioning.md')
    expect(r.stderr).toContain('the copy tool is in the build tagged last-sqlite-build')
    expect(r.stderr).toContain('To stay on SQLite, stay on the build tagged last-sqlite-build')
    expect(r.stderr).not.toContain('sentinel-content-must-not-leak')
    expect(sha(db)).toBe(before.sum)
    expect(readdirSync(join(root, 'store')).sort()).toEqual(before.files)
  })

  it('stops (78) when nothing is configured and no SQLite file exists either', () => {
    const root = makeRoot('install-b', false)
    const r = run(root)
    expect(r.status, r.stderr).toBe(78)
    expect(r.stderr).toContain('holds no SQLite install either')
    expect(readdirSync(join(root, 'store'))).toEqual([])
  })

  it.each([
    ['the install .env', (root: string) => writeFileSync(join(root, '.env'), `MARVEEN_PG_URL=${URL_A}\n`), {}],
    ['the process environment', () => undefined, { MARVEEN_PG_URL: URL_A }],
    ['the secret mount', () => { mkdirSync(join(tmp, 'no-secrets')); writeFileSync(join(tmp, 'no-secrets', 'MARVEEN_PG_URL'), URL_A) }, {}],
    ['the store marker', (root: string) => writeFileSync(join(root, 'store', '.pg-installed'), ''), {}],
  ] as Array<[string, (root: string) => void, NodeJS.ProcessEnv]>)('passes (0, silent) with a SQLite file beside it when the URL comes from %s', (_n, setup, extra) => {
    const root = makeRoot('install-c')
    setup(root)
    const r = run(root, extra)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).toBe('')
    expect(r.stdout).toBe('')
  })

  it('a blank URL line does not count (the same rule as the app): it still stops', () => {
    const root = makeRoot('install-d')
    writeFileSync(join(root, '.env'), 'MARVEEN_PG_URL=   \n')
    expect(run(root).status).toBe(78)
  })

  it('names the same last-SQLite-build ref as the boot refusal (one tag, two messages)', () => {
    const ts = readFileSync(join(ROOT, 'src/db/pg/url.ts'), 'utf-8').match(/LAST_SQLITE_BUILD_REF = '([^']+)'/)?.[1]
    const sh = readFileSync(join(ROOT, 'scripts/pg-preflight.sh'), 'utf-8').match(/PG_PREFLIGHT_LAST_SQLITE_REF="([^"]+)"/)?.[1]
    expect(ts).toBeDefined()
    expect(sh).toBe(ts)
  })
})

describe('update.sh: the PostgreSQL-only gate', () => {
  /**
   * origin.git with commit 1 (update.sh, install-lang.sh) and, optionally, commit 2 (the PostgreSQL-only tree: the preflight
   * script and its helper). The install is a clone at the commit the cell names.
   */
  function setup(opts: { cloneAt: 1 | 2 }) {
    const origin = join(tmp, 'origin.git')
    const seed = join(tmp, 'seed')
    const git = (cwd: string, ...a: string[]) => {
      const r = spawnSync('git', a, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.invalid' } })
      if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
      return r.stdout.trim()
    }
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    mkdirSync(seed)
    git(seed, 'init', '-q', '-b', 'main')
    writeFileSync(join(seed, '.gitignore'), 'store/\ndist/\nnode_modules/\n')
    copyFileSync(join(ROOT, 'update.sh'), join(seed, 'update.sh'))
    copyFileSync(join(ROOT, 'install-lang.sh'), join(seed, 'install-lang.sh'))
    git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'one')
    git(seed, 'remote', 'add', 'origin', origin); git(seed, 'push', '-q', 'origin', 'main')
    const c1 = git(seed, 'rev-parse', 'HEAD')

    const install = join(tmp, 'install')
    if (opts.cloneAt === 1) spawnSync('git', ['clone', '-q', origin, install])

    mkdirSync(join(seed, 'scripts'))
    copyFileSync(join(ROOT, 'scripts/pg-configured.sh'), join(seed, 'scripts/pg-configured.sh'))
    copyFileSync(join(ROOT, 'scripts/pg-preflight.sh'), join(seed, 'scripts/pg-preflight.sh'))
    git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'two'); git(seed, 'push', '-q', 'origin', 'main')
    const c2 = git(seed, 'rev-parse', 'HEAD')
    if (opts.cloneAt === 2) spawnSync('git', ['clone', '-q', origin, install])

    mkdirSync(join(install, 'store'), { recursive: true })
    // a stub npm that fails at once: a run that passes the gate stops at the build (exit 6) and never restarts anything
    const stubBin = join(tmp, 'stub-bin')
    mkdirSync(stubBin)
    writeFileSync(join(stubBin, 'npm'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(stubBin, 'npm'), 0o755)
    mkdirSync(join(tmp, 'home'), { recursive: true })
    return { install, c1, c2, stubBin, git }
  }

  const runUpdate = (install: string, stubBin: string, extra: NodeJS.ProcessEnv = {}) =>
    spawnSync('bash', [join(install, 'update.sh')], {
      cwd: install, encoding: 'utf-8', timeout: 120_000,
      env: cleanEnv({ PATH: `${stubBin}:${process.env['PATH']}`, MARVEEN_LANG: 'en', ...extra }),
    })
  const lastResult = (install: string) => JSON.parse(readFileSync(join(install, 'store', 'update.last-result'), 'utf-8')) as { status: string; phase: string; message: string }

  it('a SQLite install is stopped after the pull and before the build: exit 7, back on the old commit, the file byte-identical, no -wal/-shm', () => {
    const { install, c1, c2, stubBin, git } = setup({ cloneAt: 1 })
    const db = join(install, 'store', 'claudeclaw.db')
    writeFileSync(db, SQLITE_BYTES)
    const sum = sha(db)
    expect(git(install, 'rev-parse', 'HEAD')).toBe(c1)

    const r = runUpdate(install, stubBin)
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(7)
    // the rollback was taken: the old commit, and the new tree (with the preflight script) is gone again
    expect(git(install, 'rev-parse', 'HEAD')).toBe(c1)
    expect(git(install, 'rev-parse', 'origin/main')).toBe(c2)
    expect(existsSync(join(install, 'scripts', 'pg-preflight.sh'))).toBe(false)
    // nothing was built, nothing restarted
    expect(existsSync(join(install, 'dist'))).toBe(false)
    expect(r.stdout + r.stderr).not.toMatch(/Forditas|Fuggosegek/)
    // the data-loss rules
    expect(sha(db)).toBe(sum)
    expect(readdirSync(join(install, 'store')).filter((f) => /claudeclaw\.db(-wal|-shm)$/.test(f))).toEqual([])
    expect(r.stdout + r.stderr).not.toContain('sentinel-content-must-not-leak')
    const res = lastResult(install)
    expect(res.status).toBe('rolled-back')
    expect(res.phase).toBe('pg-preflight')
    expect(res.message).toContain('docs/pg-provisioning.md')
  })

  it('with nothing to pull (already on the new tree) a SQLite install is stopped too, and no reset happens', () => {
    const { install, c2, stubBin, git } = setup({ cloneAt: 2 })
    const db = join(install, 'store', 'claudeclaw.db')
    writeFileSync(db, SQLITE_BYTES)
    const sum = sha(db)
    const r = runUpdate(install, stubBin)
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(7)
    expect(git(install, 'rev-parse', 'HEAD')).toBe(c2)
    expect(existsSync(join(install, 'scripts', 'pg-preflight.sh'))).toBe(true)
    expect(sha(db)).toBe(sum)
    // no reset happened, so the report must not claim an older version it went back to
    const res = lastResult(install)
    expect(res.status).toBe('failed')
    expect(res.message).toContain('Nem volt mit visszaallitani')
    expect(res.message).not.toMatch(/visszaallt a korabbi|korabbi verzion/)
    expect(r.stdout + r.stderr).not.toMatch(/visszaall a korabbi/)
  })

  it('no URL and no SQLite file is stopped as well (the build could not boot)', () => {
    const { install, c1, stubBin, git } = setup({ cloneAt: 1 })
    const r = runUpdate(install, stubBin)
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(7)
    expect(git(install, 'rev-parse', 'HEAD')).toBe(c1)
  })

  it('a pull that brings a tree without the preflight script stops the update (exit 7), puts the source back on the old commit, and never builds', () => {
    const { install, c1, stubBin, git } = setup({ cloneAt: 1 })
    // origin moves on to a tree that has no preflight script (it was added in commit two; commit three removes it again)
    const seed = join(tmp, 'seed')
    git(seed, 'rm', '-q', 'scripts/pg-preflight.sh')
    git(seed, 'commit', '-q', '-m', 'three'); git(seed, 'push', '-q', 'origin', 'main')
    // a configured PostgreSQL install: without the missing script, the gate would pass and the build (the stub, exit 6) would run
    writeFileSync(join(install, '.env'), `MARVEEN_PG_URL=${URL_A}\n`)
    const r = runUpdate(install, stubBin)
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(7)
    expect(r.stdout + r.stderr).toContain('pg-preflight.sh')
    // the pull had moved HEAD: the source goes back to the commit the running service was built from, and the message says so
    expect(git(install, 'rev-parse', 'HEAD')).toBe(c1)
    expect(existsSync(join(install, 'dist'))).toBe(false)
    expect(r.stdout + r.stderr).not.toMatch(/Forditas|Fuggosegek/)
    const res = lastResult(install)
    expect(res.status).toBe('rolled-back')
    expect(res.phase).toBe('pg-preflight')
    expect(res.message).toContain('pg-preflight.sh')
    expect(res.message).toContain('visszaallt')
  })

  it.each([
    ['a URL in the .env', (install: string) => writeFileSync(join(install, '.env'), `MARVEEN_PG_URL=${URL_A}\n`)],
    ['the store marker', (install: string) => writeFileSync(join(install, 'store', '.pg-installed'), '')],
  ] as Array<[string, (install: string) => void]>)('passes the gate with %s (it then fails at the stubbed build, exit 6, never 7)', (_n, configure) => {
    const { install, stubBin } = setup({ cloneAt: 1 })
    writeFileSync(join(install, 'store', 'claudeclaw.db'), SQLITE_BYTES)
    configure(install)
    const r = runUpdate(install, stubBin)
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(6)
    expect(r.stdout + r.stderr).not.toContain('csak PostgreSQL-lel fut')
    expect(lastResult(install).phase).not.toBe('pg-preflight')
  })

  it('the gate sits after the pull and before the unit maintenance, the dependency install and the build', () => {
    const src = readFileSync(join(ROOT, 'update.sh'), 'utf-8')
    const at = (needle: string) => { const i = src.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i }
    const gate = at('scripts/pg-preflight.sh" "$INSTALL_DIR"')
    expect(gate).toBeGreaterThan(at('retry 3 3 git pull --ff-only'))
    expect(gate).toBeLessThan(at('\nrun_unit_maintenance\n'))
    expect(gate).toBeLessThan(at('npm ci --silent'))
    expect(gate).toBeLessThan(at('npm run build --silent'))
  })

  it('the unit repair adds RestartPreventExitStatus=78 once, only to a dashboard unit that lacks it', () => {
    const units = join(tmp, 'units')
    mkdirSync(units)
    writeFileSync(join(units, 'x-dashboard.service'), '[Service]\nExecStart=/bin/true\nRestart=on-failure\nRestartSec=5\n')
    writeFileSync(join(units, 'y-dashboard.service'), '[Service]\nRestart=on-failure\nRestartPreventExitStatus=78\n')
    writeFileSync(join(units, 'x-channels.service'), '[Service]\nRestart=always\n')
    // the function body, lifted from update.sh, run against the scratch unit directory
    const src = readFileSync(join(ROOT, 'update.sh'), 'utf-8')
    const start = src.indexOf('migrate_dashboard_refusal_exit() {')
    const end = src.indexOf('\nrun_unit_maintenance() {')
    const fn = src.slice(start, end)
    const script = `RED=''; NC=''\n${fn}\nmigrate_dashboard_refusal_exit "${units}"\nmigrate_dashboard_refusal_exit "${units}"\n`
    const r = bash(['-c', script], { env: cleanEnv() })
    expect(r.status, r.stderr).toBe(0)
    expect(readFileSync(join(units, 'x-dashboard.service'), 'utf-8')).toBe('[Service]\nExecStart=/bin/true\nRestart=on-failure\nRestartPreventExitStatus=78\nRestartSec=5\n')
    expect(readFileSync(join(units, 'y-dashboard.service'), 'utf-8')).toBe('[Service]\nRestart=on-failure\nRestartPreventExitStatus=78\n')
    expect(readFileSync(join(units, 'x-channels.service'), 'utf-8')).toBe('[Service]\nRestart=always\n')
  })
})

describe('the service units', () => {
  it('the Linux dashboard unit does not restart on the refusal exit (78); the macOS plists throttle the expected loop', () => {
    const linux = readFileSync(join(ROOT, 'install-linux.sh'), 'utf-8')
    const dash = linux.slice(linux.indexOf('${DASH_UNIT}.service\ncat'), linux.indexOf('# ${CHAN_UNIT}.service'))
    expect(dash).toMatch(/^RestartPreventExitStatus=78$/m)
    const mac = readFileSync(join(ROOT, 'install-macos.sh'), 'utf-8')
    const macDash = mac.slice(mac.indexOf('${DASHBOARD_PLIST}</string>'), mac.indexOf('# Channels service (Telegram bridge)'))
    expect(macDash).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/)
    const coord = readFileSync(join(ROOT, 'scripts/install-channel-coordinator.sh'), 'utf-8')
    expect(coord).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/)
  })

  it('the installers carry the PostgreSQL step before the .env is written, and no longer seed the tenant into SQLite', () => {
    for (const f of ['install-linux.sh', 'install-macos.sh']) {
      const src = readFileSync(join(ROOT, f), 'utf-8')
      const collect = src.indexOf('pg_installer_collect "$INSTALL_DIR"')
      const envWrite = src.indexOf('pg_installer_write_env "$INSTALL_DIR"')
      expect(collect, `${f} collect`).toBeGreaterThan(-1)
      expect(envWrite, `${f} write_env`).toBeGreaterThan(collect)
      // the .env is created after the probe: a failed probe leaves no half-written config
      // the .env is written (merged) by the shared step installer_write_env (install-lang.sh)
      const create = src.search(/installer_write_env\b/)
      expect(create, `${f} .env creation`).toBeGreaterThan(collect)
      expect(src, f).not.toMatch(/npx --no-install tsx scripts\/install-seed-tenant\.ts/)
    }
    // the Windows installer cannot take the step and fails closed before it clones or builds anything
    const win = readFileSync(join(ROOT, 'install-windows.ps1'), 'utf-8')
    expect(win.indexOf('exit 1')).toBeGreaterThan(-1)
    expect(win.indexOf('exit 1')).toBeLessThan(win.indexOf('[1/5] WSL'))
  })
})

describe('the installer step (scripts/pg-installer-step.sh)', () => {
  const dead = 'postgresql://user-a:secret-a-9d2f@127.0.0.1:1/db-a' // port 1: nothing listens
  // stdin is /dev/null: no terminal, so the step never prompts (the non-interactive branch)
  const step = (code: string, env: NodeJS.ProcessEnv, install: string) =>
    spawnSync('bash', ['-c', `. "${ROOT}/scripts/pg-installer-step.sh"\n${code}`], {
      cwd: install, encoding: 'utf-8', timeout: 90_000, stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv({ MARVEEN_LANG: 'en', ...env }),
    })
  // the probe script is looked up under the install dir: point it at this checkout through a scratch install
  function installDir(): string {
    const d = join(tmp, 'inst')
    mkdirSync(join(d, 'scripts'), { recursive: true })
    copyFileSync(join(ROOT, 'scripts/pg-probe.mjs'), join(d, 'scripts/pg-probe.mjs'))
    // resolve the `pg` driver from this checkout
    spawnSync('ln', ['-s', join(ROOT, 'node_modules'), join(d, 'node_modules')])
    return d
  }

  it('an unreachable server stops the install (non-zero), prints a code and no secret, and writes no .env', () => {
    const d = installDir()
    const r = step('pg_installer_collect "' + d + '"; echo "rc=$?"', { MARVEEN_PG_URL: dead }, d)
    expect(r.stdout).toContain('rc=1')
    expect(r.stdout).toContain('not reachable')
    expect(r.stdout).toContain('docs/pg-provisioning.md')
    for (const stream of [r.stdout, r.stderr]) {
      expect(stream).not.toContain('secret-a-9d2f')
      expect(stream).not.toContain(dead)
    }
    expect(existsSync(join(d, '.env'))).toBe(false)
  })

  it('a malformed URL is refused by shape before any connection, and names the problem without echoing the value', () => {
    const d = installDir()
    const r = step('pg_installer_collect "' + d + '"; echo "rc=$?"', { MARVEEN_PG_URL: 'mysql://user-a:secret-a-9d2f@host-a/db-a' }, d)
    expect(r.stdout).toContain('rc=1')
    expect(r.stdout).toContain('not a postgres:// or postgresql:// URL')
    expect(r.stdout).not.toContain('secret-a-9d2f')
  })

  it('with no URL and no terminal (non-interactive) it stops instead of installing a service that cannot boot', () => {
    const d = installDir()
    const r = step('pg_installer_collect "' + d + '"; echo "rc=$?"', {}, d)
    expect(r.stdout).toContain('rc=1')
    expect(r.stdout).toContain('not interactive')
  })

  it('the .env ends at mode 0600 with both keys, a rerun replaces them instead of stacking, and nothing is echoed', () => {
    const d = installDir()
    writeFileSync(join(d, '.env'), 'OWNER_NAME=owner-a\nMARVEEN_PG_URL=postgresql://old-user:old-secret@host-z:5432/old\n', { mode: 0o644 })
    const owner = 'postgresql://owner-a:owner-secret-5e1c@host-a:5432/db-a'
    const code = `_PG_STEP_URL='${URL_A}'; _PG_STEP_OWNER_URL='${owner}'; pg_installer_write_env "${d}"; pg_installer_write_env "${d}"`
    const r = step(code, {}, d)
    expect(r.status, r.stderr).toBe(0)
    const env = readFileSync(join(d, '.env'), 'utf-8')
    expect(statSync(join(d, '.env')).mode & 0o777).toBe(0o600)
    expect(env).toContain('OWNER_NAME=owner-a')
    expect(env.match(/^MARVEEN_PG_URL=/gm)).toHaveLength(1)
    expect(env.match(/^MARVEEN_PG_MIGRATE_URL=/gm)).toHaveLength(1)
    expect(env).toContain(`MARVEEN_PG_URL=${URL_A}`)
    expect(env).not.toContain('old-secret')
    for (const stream of [r.stdout, r.stderr]) {
      expect(stream).not.toContain('secret-a')
      expect(stream).not.toContain('owner-secret-5e1c')
    }
    // no leftover temp file next to the .env
    expect(readdirSync(d).filter((f) => f.includes('.pgstep.'))).toEqual([])
  })

  it('an .env that does not exist yet is created at 0600 (no 644 window)', () => {
    const d = installDir()
    const r = step(`_PG_STEP_URL='${URL_A}'; _PG_STEP_OWNER_URL=''; pg_installer_write_env "${d}"`, {}, d)
    expect(r.status, r.stderr).toBe(0)
    expect(statSync(join(d, '.env')).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(d, '.env'), 'utf-8')).not.toContain('MIGRATE')
  })

  it('refuses to write when no URL was collected', () => {
    const d = installDir()
    const r = step(`_PG_STEP_URL=''; pg_installer_write_env "${d}"; echo "rc=$?"`, {}, d)
    expect(r.stdout).toContain('rc=1')
    expect(existsSync(join(d, '.env'))).toBe(false)
  })

  it('a read error while the old .env is filtered (grep exit 2) leaves the .env byte-identical and writes no URL', () => {
    const d = installDir()
    const before = 'OWNER_NAME=owner-a\nTELEGRAM_BOT_TOKEN=token-a\n'
    writeFileSync(join(d, '.env'), before, { mode: 0o600 })
    // a grep that emits a truncated copy and fails the way a full disk or a read error does
    const stub = join(tmp, 'grep-fails')
    mkdirSync(stub)
    writeFileSync(join(stub, 'grep'), '#!/bin/sh\necho "OWNER_NAME=owner-a"\nexit 2\n', { mode: 0o755 })
    const r = step(`_PG_STEP_URL='${URL_A}'; pg_installer_write_env "${d}"; echo "rc=$?"`, { PATH: `${stub}:${process.env.PATH ?? ''}` }, d)
    expect(r.stdout).toContain('rc=1')
    expect(r.stdout).toContain('the .env is untouched')
    expect(readFileSync(join(d, '.env'), 'utf-8')).toBe(before)
    expect(readdirSync(d).filter((f) => f.includes('.pgstep.'))).toEqual([])
    expect(r.stdout + r.stderr).not.toContain('token-a')
  })

  it('an .env with no lines left to keep (grep exit 1) ends with the new URL line and nothing else', () => {
    const d = installDir()
    writeFileSync(join(d, '.env'), '', { mode: 0o644 })
    const r = step(`_PG_STEP_URL='${URL_A}'; _PG_STEP_OWNER_URL=''; pg_installer_write_env "${d}"`, {}, d)
    expect(r.status, r.stderr).toBe(0)
    const lines = readFileSync(join(d, '.env'), 'utf-8').split('\n').filter((l) => l !== '')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(URL_A)
    expect(statSync(join(d, '.env')).mode & 0o777).toBe(0o600)
  })

  describe('a traced run (bash -x) never prints a URL', () => {
    const URL_SERVING = 'postgresql://user-a:serving-secret-71ab@host-with-schema:5432/db-a'
    const URL_OWNER = 'postgresql://owner-a:owner-secret-c402@host-with-schema:5432/db-a'

    // A stand-in probe and a copy of the step. With `typed` the terminal check is off, so the piped lines answer the prompts.
    function tracedInstall(typed: boolean): string {
      const d = join(tmp, 'inst-trace')
      mkdirSync(join(d, 'scripts'), { recursive: true })
      writeFileSync(join(d, 'scripts/pg-probe.mjs'), "console.log('OK schema')\n")
      const src = readFileSync(join(ROOT, 'scripts/pg-installer-step.sh'), 'utf-8')
      writeFileSync(join(d, 'scripts/step.sh'), typed ? src.replaceAll('[ ! -t 0 ]', 'false') : src)
      return d
    }
    const traced = (d: string, env: NodeJS.ProcessEnv, input = '') =>
      spawnSync('bash', ['-c', `. "${d}/scripts/step.sh"\nset -x\nif pg_installer_collect "${d}" && pg_installer_write_env "${d}"; then echo done-ok; fi\ncase $- in *x*) echo trace-still-on ;; esac`], {
        cwd: d, encoding: 'utf-8', timeout: 90_000, input, env: cleanEnv({ MARVEEN_LANG: 'en', ...env }),
      })

    it.each(['environment', 'earlier .env', 'typed at the prompt'])('URLs from the %s', (source) => {
      const d = tracedInstall(source === 'typed at the prompt')
      if (source === 'earlier .env') writeFileSync(join(d, '.env'), `MARVEEN_PG_URL=${URL_SERVING}\nMARVEEN_PG_MIGRATE_URL=${URL_OWNER}\n`)
      const r = source === 'environment'
        ? traced(d, { MARVEEN_PG_URL: URL_SERVING, MARVEEN_PG_MIGRATE_URL: URL_OWNER })
        : traced(d, {}, source === 'typed at the prompt' ? `${URL_SERVING}\n${URL_OWNER}\n` : '')

      expect(r.stdout, r.stderr).toContain('done-ok')
      expect(r.stdout).toContain('trace-still-on')
      expect(r.stderr).toContain('+ echo done-ok') // the trace really was running around the two steps
      expect(readFileSync(join(d, '.env'), 'utf-8')).toContain(`MARVEEN_PG_MIGRATE_URL=${URL_OWNER}`)
      for (const stream of [r.stdout, r.stderr]) {
        expect(stream).not.toContain('serving-secret-71ab')
        expect(stream).not.toContain('owner-secret-c402')
      }
    })
  })

  describe('an empty database needs the owner URL (the first boot has no schema to check without it)', () => {
    // A stand-in probe, so the cells decide the shell logic without a server: the URL text says what the "server" answers.
    function fakeProbeInstall(): string {
      const d = join(tmp, 'inst-fake')
      mkdirSync(join(d, 'scripts'), { recursive: true })
      writeFileSync(join(d, 'scripts/pg-probe.mjs'), [
        "const u = process.env[process.argv[2]] ?? ''",
        "if (u.includes('no-schema')) { console.log('OK no-schema'); process.exit(0) }",
        "if (u.includes('with-schema')) { console.log('OK schema'); process.exit(0) }",
        "console.log('UNREACHABLE x'); process.exit(10)",
      ].join('\n'))
      return d
    }
    const serving = (kind: 'no-schema' | 'with-schema') => `postgresql://user-a:secret-a@host-${kind}:5432/db-a`
    const owner = 'postgresql://owner-a:owner-secret-a@host-with-schema:5432/db-a'
    const run = (d: string, env: NodeJS.ProcessEnv) =>
      step('pg_installer_collect "' + d + '"; echo "rc=$?"; [ -n "$_PG_STEP_OWNER_URL" ] && echo owner-collected || echo owner-empty', env, d)

    it('no schema and no owner URL: the install stops, says why, and collects nothing', () => {
      const d = fakeProbeInstall()
      const r = run(d, { MARVEEN_PG_URL: serving('no-schema') })
      expect(r.stdout).toContain('rc=1')
      expect(r.stdout).toContain('has no schema yet')
      expect(r.stdout).toContain('owner URL is required')
      expect(r.stdout).toContain('MARVEEN_PG_MIGRATE_URL')
      expect(r.stdout).toContain('owner-empty')
      expect(r.stdout + r.stderr).not.toContain('secret-a')
    })

    it('no schema and an owner URL: the step passes and keeps the owner URL', () => {
      const d = fakeProbeInstall()
      const r = run(d, { MARVEEN_PG_URL: serving('no-schema'), MARVEEN_PG_MIGRATE_URL: owner })
      expect(r.stdout).toContain('rc=0')
      expect(r.stdout).toContain('owner-collected')
    })

    it('a migrated database and no owner URL: the step passes (the owner URL is optional then)', () => {
      const d = fakeProbeInstall()
      const r = run(d, { MARVEEN_PG_URL: serving('with-schema') })
      expect(r.stdout).toContain('rc=0')
      expect(r.stdout).not.toContain('has no schema yet')
      expect(r.stdout).toContain('owner-empty')
    })

    it('the real probe asks for the table the baseline migration creates, in the schema the serving role reads', () => {
      const probe = readFileSync(join(ROOT, 'scripts/pg-probe.mjs'), 'utf-8')
      expect(probe).toContain("to_regclass('public.schema_version')")
      expect(probe).toMatch(/'OK schema'/)
      expect(probe).toMatch(/'OK no-schema'/)
      expect(readFileSync(join(ROOT, 'src/migrations-pg/0001_baseline.sql'), 'utf-8')).toMatch(/CREATE TABLE (IF NOT EXISTS )?schema_version/)
    })
  })

  it('the installers no longer ask for a tenant display name they cannot store, and say nothing false about the main agent', () => {
    for (const f of ['install-linux.sh', 'install-macos.sh', 'install-lang.sh']) {
      const src = readFileSync(join(ROOT, f), 'utf-8')
      expect(src, f).not.toContain('TENANT_DISPLAY_NAME')
      expect(src, f).not.toContain('prompt_tenant_display_name')
      expect(src, f).not.toContain('tenant_seed_')
      expect(src, f).not.toMatch(/main agent is set in the dashboard/)
    }
  })

  it('reads a URL from an earlier .env, so a rerun of the installer does not ask again (the probe then decides)', () => {
    const d = installDir()
    writeFileSync(join(d, '.env'), `MARVEEN_PG_URL=${dead}\n`)
    const r = step('pg_installer_collect "' + d + '"; echo "rc=$?"', {}, d)
    // dead server: stopped, but by the probe, not by a missing value
    expect(r.stdout).toContain('not reachable')
    expect(r.stdout).not.toContain('not interactive')
  })
})
