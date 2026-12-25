// update.sh, build-failure rollback: once `npm ci` has installed the NEW lockfile, going back to the old source must
// install the OLD packages again, and "rolled-back" may only be reported when the way back really succeeded.
//
// The cells run the REAL update.sh against a throw-away git origin and clone (two commits). `npm` and `sleep` are stubs:
// the npm stub records every call with the commit that is checked out at that moment, so no network is used and a run
// never reaches a restart (the build of the new commit always fails).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')

let tmp: string
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'update-rollback-')) })
afterEach(() => { rmSync(tmp, { recursive: true, force: true }) })

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf-8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.invalid' },
  })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

function stub(dir: string, name: string, body: string): void {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}

/** An install cloned at commit 1; commit 2 changes `changedFile`. */
function setup(changedFile: string) {
  const origin = join(tmp, 'origin.git')
  const seed = join(tmp, 'seed')
  const install = join(tmp, 'install')
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin)
  mkdirSync(join(seed, 'scripts'), { recursive: true })
  git(seed, 'init', '-q', '-b', 'main')
  writeFileSync(join(seed, '.gitignore'), 'store/\ndist/\nnode_modules/\n')
  for (const f of ['update.sh', 'install-lang.sh', 'scripts/pg-configured.sh', 'scripts/pg-preflight.sh']) {
    copyFileSync(join(ROOT, f), join(seed, f))
  }
  writeFileSync(join(seed, 'package.json'), '{"version":"1"}\n')
  writeFileSync(join(seed, 'package-lock.json'), '{"version":"1"}\n')
  git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'one')
  git(seed, 'remote', 'add', 'origin', origin); git(seed, 'push', '-q', 'origin', 'main')
  const oldSha = git(seed, 'rev-parse', 'HEAD')
  git(tmp, 'clone', '-q', origin, install)
  writeFileSync(join(seed, changedFile), '{"version":"2"}\n')
  git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'two'); git(seed, 'push', '-q', 'origin', 'main')
  const newSha = git(seed, 'rev-parse', 'HEAD')

  mkdirSync(join(install, 'store'), { recursive: true })
  writeFileSync(join(install, 'store', '.pg-installed'), '')
  // the state a previous successful update leaves behind
  mkdirSync(join(install, 'dist'))
  writeFileSync(join(install, 'dist', '.built-commit'), `${oldSha}\n`)

  const bin = join(tmp, 'stub-bin')
  mkdirSync(bin)
  mkdirSync(join(tmp, 'home'))
  stub(bin, 'sleep', 'exit 0')
  stub(bin, 'npm', [
    'head=$(git rev-parse HEAD)',
    'echo "$head $1 $2" >> "$NPM_LOG"',
    'if [ "$head" = "$NEW_SHA" ]; then',
    '  [ "$1" = "ci" ] && [ "$FAIL_NEW_CI" = "1" ] && exit 1',
    '  [ "$1 $2" = "run build" ] && exit 1',
    '  exit 0',
    'fi',
    '[ "$1" = "ci" ] && [ "$FAIL_OLD_CI" = "1" ] && exit 1',
    '[ "$1 $2" = "run build" ] && [ "$FAIL_OLD_BUILD" = "1" ] && exit 1',
    'exit 0',
  ].join('\n'))
  return { install, bin, oldSha, newSha }
}

function runUpdate(env: ReturnType<typeof setup>, extra: NodeJS.ProcessEnv = {}) {
  const { install, bin, oldSha, newSha } = env
  const log = join(tmp, 'npm.log')
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env['PATH']}`,
    HOME: join(tmp, 'home'),
    MARVEEN_LANG: 'en',
    SECRET_MOUNT_DIR: join(tmp, 'no-secrets'),
    NPM_LOG: log,
    NEW_SHA: newSha,
    FAIL_NEW_CI: '',
    FAIL_OLD_CI: '',
    FAIL_OLD_BUILD: '',
    ...extra,
  }
  delete childEnv['MARVEEN_STORE_DIR']
  const r = spawnSync('bash', [join(install, 'update.sh')], { cwd: install, encoding: 'utf-8', timeout: 120_000, env: childEnv })
  const calls = readFileSync(log, 'utf-8').trim().split('\n').map((line) => {
    const [sha, ...cmd] = line.split(' ')
    return `${sha === oldSha ? 'old' : sha === newSha ? 'new' : 'other'} ${cmd.join(' ').trim()}`
  })
  const marker = join(install, 'dist', '.built-commit')
  return {
    status: r.status,
    output: `${r.stdout}\n${r.stderr}`,
    calls,
    result: JSON.parse(readFileSync(join(install, 'store', 'update.last-result'), 'utf-8')) as { status: string; message: string },
    marker: existsSync(marker) ? readFileSync(marker, 'utf-8').trim() : null,
    head: git(install, 'rev-parse', 'HEAD'),
  }
}

describe('update.sh: the build-failure rollback restores the old packages', () => {
  it.each(['package.json', 'package-lock.json'])('%s changed: npm ci runs again on the old commit, before the old build', (file) => {
    const env = setup(file)
    const r = runUpdate(env)
    expect(r.status, r.output).toBe(6)
    expect(r.head).toBe(env.oldSha)
    // the new tree was installed first, so there is something to undo
    expect(r.calls).toContain('new ci --silent')
    const oldCalls = r.calls.filter((c) => c.startsWith('old '))
    expect(oldCalls).toEqual(['old ci --silent', 'old rebuild better-sqlite3', 'old run build'])
    expect(r.result.status).toBe('rolled-back')
    expect(r.marker).toBe(env.oldSha)
  })

  it('no dependency change: the rollback does not run npm ci (it would empty a healthy node_modules)', () => {
    const env = setup('notes.json')
    const r = runUpdate(env)
    expect(r.status, r.output).toBe(6)
    expect(r.calls.filter((c) => c.includes(' ci '))).toEqual([])
    expect(r.result.status).toBe('rolled-back')
    expect(r.marker).toBe(env.oldSha)
  })

  it.each([
    ['the old npm ci', { FAIL_OLD_CI: '1' }],
    ['the old build', { FAIL_OLD_BUILD: '1' }],
  ] as Array<[string, NodeJS.ProcessEnv]>)('%s fails: reported as failed, not rolled-back, and no build marker is left', (_name, extra) => {
    const env = setup('package.json')
    const r = runUpdate(env, extra)
    expect(r.status, r.output).toBe(6)
    expect(r.head).toBe(env.oldSha)
    expect(r.result.status).toBe('failed')
    expect(r.result.message).toContain('npm ci && npm run build')
    expect(r.marker).toBeNull()
    // the terminal output names the failed npm ci, and only then
    expect(r.output.includes('az npm ci is sikertelen')).toBe(extra['FAIL_OLD_CI'] === '1')
  })
})

describe('update.sh: a failed npm ci of the new version puts the old packages back', () => {
  it('resets the source, installs the old packages, builds nothing and reports rolled-back', () => {
    const env = setup('package.json')
    const r = runUpdate(env, { FAIL_NEW_CI: '1' })
    expect(r.status, r.output).toBe(1)
    expect(r.head).toBe(env.oldSha)
    // three tries on the new tree, then the old packages; dist was never touched, so no build at all
    expect(r.calls).toEqual(['new ci --silent', 'new ci --silent', 'new ci --silent', 'old ci --silent', 'old rebuild better-sqlite3'])
    expect(r.result.status).toBe('rolled-back')
    expect(r.marker).toBe(env.oldSha)
  })

  it('the old npm ci fails too: reported as failed with the command to run', () => {
    const env = setup('package.json')
    const r = runUpdate(env, { FAIL_NEW_CI: '1', FAIL_OLD_CI: '1' })
    expect(r.status, r.output).toBe(1)
    expect(r.head).toBe(env.oldSha)
    expect(r.result.status).toBe('failed')
    expect(r.result.message).toContain('npm ci && npm run build')
    // the old dist was not rebuilt, so its marker still describes it
    expect(r.marker).toBe(env.oldSha)
  })

  it('gives an auto-stash back after the reset', () => {
    const env = setup('package.json')
    writeFileSync(join(env.install, 'install-lang.sh'), `${readFileSync(join(env.install, 'install-lang.sh'), 'utf-8')}\n# local edit\n`)
    const r = runUpdate(env, { FAIL_NEW_CI: '1', AUTO_STASH: '1' })
    expect(r.status, r.output).toBe(1)
    expect(r.head).toBe(env.oldSha)
    expect(readFileSync(join(env.install, 'install-lang.sh'), 'utf-8')).toContain('# local edit')
    expect(git(env.install, 'stash', 'list')).toBe('')
  })
})
