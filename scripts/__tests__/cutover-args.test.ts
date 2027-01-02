// The argument guards of scripts/cutover/cutover.sh, with a stub psql: what reaches the database client, and what is
// refused before it is called at all. The SQL itself runs in scripts/cutover/rehearsal.sh on a throwaway cluster
// (roles are cluster wide, so it cannot be a cell of the parallel PG suite). These cells leave with the folder.
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OLD_CHAIN_V1_CHECKSUM } from '../../src/db-migrations-pg.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

// Records its arguments and the PG* variables it sees; writes the CSV when told to; ends as told.
const STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" >> "$STUB_DIR/args"
echo "--call--" >> "$STUB_DIR/args"
env | grep '^PG' >> "$STUB_DIR/env" || true
for a in "$@"; do
  case "$a" in csv=*) if [ -n "\${STUB_WRITE_CSV:-}" ]; then seq "$STUB_WRITE_CSV" > "\${a#csv=}"; fi ;; esac
done
printf '%s' "\${STUB_OUTPUT:-}"
exit "\${STUB_EXIT:-0}"
`

let root: string
let stubDir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cutover-args-'))
  stubDir = join(root, 'stub')
  mkdirSync(stubDir)
  writeFileSync(join(stubDir, 'psql'), STUB)
  chmodSync(join(stubDir, 'psql'), 0o755)
  mkdirSync(join(root, 'scripts', 'pg-catalog-compare'), { recursive: true })
  mkdirSync(join(root, 'src', 'migrations-pg'), { recursive: true })
  cpSync(join(repo, 'scripts', 'cutover'), join(root, 'scripts', 'cutover'), { recursive: true })
  copyFileSync(
    join(repo, 'scripts', 'pg-catalog-compare', 'rename-map.json'),
    join(root, 'scripts', 'pg-catalog-compare', 'rename-map.json'),
  )
  // any text that is not the old chain's first file: the wrapper only hashes it
  writeFileSync(join(root, 'src', 'migrations-pg', '0001_baseline.sql'), '-- a new baseline\n')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const TARGET = ['--host', '127.0.0.1', '--port', '55999', '--database', 'marveen', '--superuser', 'admin']
const ID = ['--system-id', '7000000000000000001']

function run(args: string[], env: Record<string, string> = {}) {
  const res = spawnSync('bash', [join(root, 'scripts', 'cutover', 'cutover.sh'), ...args], {
    encoding: 'utf-8',
    env: { PATH: `${stubDir}:/usr/bin:/bin`, STUB_DIR: stubDir, HOME: root, ...env },
  })
  return { status: res.status, out: `${res.stdout}${res.stderr}` }
}

const read = (name: string) => (existsSync(join(stubDir, name)) ? readFileSync(join(stubDir, name), 'utf-8') : '')
const called = () => read('args') !== ''
const without = (args: string[], option: string) => args.filter((_, i) => args[i] !== option && args[i - 1] !== option)

describe('the names the SQL guards use', () => {
  it('the old chain is the one the migration runner refuses', () => {
    const names = JSON.parse(readFileSync(join(repo, 'scripts', 'cutover', 'cluster-names.json'), 'utf-8')) as {
      old_chain_v1_checksum: string
    }
    expect(names.old_chain_v1_checksum).toBe(OLD_CHAIN_V1_CHECKSUM)
  })
})

// Step 7's baseline script, before it connects anywhere; the database it accepts is a cell of rehearsal.sh.
describe('reference-baseline.ts refuses before it connects', () => {
  const baseline = (env: Record<string, string>, args: string[] = ['src/migrations-pg']) => {
    const res = spawnSync(join(repo, 'node_modules', '.bin', 'tsx'), [join(repo, 'scripts', 'cutover', 'reference-baseline.ts'), ...args], {
      cwd: repo,
      encoding: 'utf-8',
      env: { PATH: process.env.PATH ?? '', HOME: root, ...env },
    })
    return { status: res.status, out: `${res.stdout}${res.stderr}` }
  }
  const URL_OK = 'postgres://owner@db.invalid:5999/fleet_ref'

  it('without the directory of the migration files', () => {
    const res = baseline({ CUTOVER_REFERENCE_URL: URL_OK }, [])
    expect(res.status).toBe(2)
    expect(res.out).toContain('is the one argument')
  })

  it('without the URL', () => {
    const res = baseline({})
    expect(res.status).toBe(2)
    expect(res.out).toContain('CUTOVER_REFERENCE_URL is not set')
  })

  it.each([
    'postgres://owner:invented-secret@db.invalid:5999/fleet_ref',
    'postgres://owner@db.invalid:5999/fleet_ref?password=invented-secret',
  ])('a password in the URL, without echoing it: %s', (url) => {
    const res = baseline({ CUTOVER_REFERENCE_URL: url })
    expect(res.status).toBe(2)
    expect(res.out).toContain('a password does not go into the URL')
    expect(res.out).not.toContain('invented-secret')
  })

  it('a text that is not a URL, without echoing it', () => {
    const res = baseline({ CUTOVER_REFERENCE_URL: 'host=db.invalid password=invented-secret' })
    expect(res.status).toBe(2)
    expect(res.out).toContain('is not a URL')
    expect(res.out).not.toContain('invented-secret')
  })
})

describe('cutover.sh refuses before it calls psql', () => {
  it.each(['--host', '--port', '--database', '--superuser'])('has no default for %s', (option) => {
    const res = run(['preflight', ...without(TARGET, option)])
    expect(res.status).toBe(2)
    expect(res.out).toContain(`${option} is required`)
    expect(called()).toBe(false)
  })

  it.each([
    'dbname=marveen host=db.invalid',
    'postgres://db.invalid/marveen',
    'postgresql://admin@db.invalid:5432/marveen',
    'marveen?host=db.invalid',
  ])('a connection string as the database: %s', (database) => {
    const res = run(['preflight', ...without(TARGET, '--database'), '--database', database])
    expect(res.status).toBe(2)
    expect(called()).toBe(false)
  })

  it.each([['--url', 'postgres://admin:invented-secret@db.invalid/x'], ['--password', 'invented-secret']])(
    'an option it does not take (%s), without echoing the value',
    (option, value) => {
      const res = run(['preflight', ...TARGET, option, value])
      expect(res.status).toBe(2)
      expect(res.out).not.toContain('invented-secret')
      expect(called()).toBe(false)
    },
  )

  it('an option given twice', () => {
    const res = run(['preflight', ...TARGET, '--port', '55998'])
    expect(res.status).toBe(2)
    expect(called()).toBe(false)
  })

  it.each(['convert', 'revert'])('%s without the system id', (command) => {
    const res = run([command, ...TARGET])
    expect(res.status).toBe(2)
    expect(res.out).toContain('--system-id is required')
    expect(called()).toBe(false)
  })

  it('--apply without a state directory', () => {
    const res = run(['convert', ...TARGET, ...ID, '--apply'])
    expect(res.status).toBe(2)
    expect(called()).toBe(false)
  })

  it('revert without the saved file, or with an empty one', () => {
    expect(run(['revert', ...TARGET, ...ID]).status).toBe(2)
    writeFileSync(join(root, 'empty.csv'), '')
    expect(run(['revert', ...TARGET, ...ID, '--csv', join(root, 'empty.csv')]).status).toBe(1)
    expect(called()).toBe(false)
  })

  it('a checkout whose first migration is still the old chain', () => {
    const names = JSON.parse(readFileSync(join(root, 'scripts', 'cutover', 'cluster-names.json'), 'utf-8')) as {
      old_chain_v1_checksum: string
    }
    // make the recorded old checksum that of the fake file, as on a checkout without the new baseline
    const sum = spawnSync('shasum', ['-a', '256', join(root, 'src', 'migrations-pg', '0001_baseline.sql')], { encoding: 'utf-8' })
    names.old_chain_v1_checksum = sum.stdout.split(' ')[0]!
    writeFileSync(join(root, 'scripts', 'cutover', 'cluster-names.json'), JSON.stringify(names))
    const res = run(['convert', ...TARGET, ...ID])
    expect(res.status).toBe(1)
    expect(res.out).toContain('wrong checkout')
    expect(called()).toBe(false)
  })
})

describe('cutover.sh, what reaches psql', () => {
  it('clears the variables that would move the target or bring a password, and reads no psqlrc', () => {
    const res = run(['preflight', ...TARGET], {
      PGSERVICE: 'elsewhere', PGSERVICEFILE: '/invented', PGSYSCONFDIR: '/invented', PGHOST: 'db.invalid',
      PGHOSTADDR: '192.0.2.1', PGPORT: '1', PGDATABASE: 'other', PGUSER: 'other', PGOPTIONS: '-c x=y',
      PGPASSWORD: 'invented-secret', PGPASSFILE: join(root, 'passfile'),
    })
    expect(res.status).toBe(0)
    expect(read('env')).toBe(`PGPASSFILE=${join(root, 'passfile')}\n`)
    expect(read('args').split('\n')).toContain('-X')
  })

  it('a dry run sends apply=0 and writes nothing into the state directory', () => {
    const res = run(['convert', ...TARGET, ...ID, '--state-dir', join(root, 'state')], { STUB_WRITE_CSV: '15' })
    expect(res.status).toBe(0)
    expect(read('args').split('\n')).toContain('apply=0')
    expect(read('args').split('\n')).toContain('csv=/dev/null')
    expect(existsSync(join(root, 'state'))).toBe(false)
  })

  it('every applied run writes into a new directory', () => {
    const args = ['convert', ...TARGET, ...ID, '--apply', '--state-dir', join(root, 'state')]
    const first = run(args, { STUB_WRITE_CSV: '15' })
    const second = run(args, { STUB_WRITE_CSV: '15' })
    expect(read('args').split('\n')).toContain('apply=1')
    const csvOf = (out: string) => /^CSV: (.+)$/m.exec(out)?.[1]
    expect(csvOf(first.out)).toBeDefined()
    expect(csvOf(second.out)).toBeDefined()
    expect(csvOf(second.out)).not.toBe(csvOf(first.out))
    expect(readdirSync(join(root, 'state'))).toHaveLength(2)
  })

  it('a saved file that is short is reported at once', () => {
    const res = run(['convert', ...TARGET, ...ID, '--apply', '--state-dir', join(root, 'state')], { STUB_WRITE_CSV: '14' })
    expect(res.status).toBe(1)
    expect(res.out).toContain('does not hold 15 lines')
  })

  it('a run that saved nothing leaves no directory behind', () => {
    const res = run(['convert', ...TARGET, ...ID, '--apply', '--state-dir', join(root, 'state')], { STUB_EXIT: '3' })
    expect(res.status).toBe(1)
    expect(readdirSync(join(root, 'state'))).toEqual([])
  })

  it('keeps the saved file and names it when the run fails after the save', () => {
    const res = run(['convert', ...TARGET, ...ID, '--apply', '--state-dir', join(root, 'state')], {
      STUB_WRITE_CSV: '15', STUB_EXIT: '2',
    })
    expect(res.status).toBe(2)
    expect(res.out).toMatch(/^CSV: /m)
    expect(res.out).toContain('run preflight')
  })

  it.each([['3', 1], ['2', 2], ['1', 2]])('psql exit %s is exit %i', (stub, status) => {
    expect(run(['preflight', ...TARGET], { STUB_EXIT: stub }).status).toBe(status)
  })

  it('a preflight blocker is exit 1', () => {
    expect(run(['preflight', ...TARGET], { STUB_OUTPUT: 'state: OLD\nBLOCKER: invented\n' }).status).toBe(1)
    expect(run(['preflight', ...TARGET], { STUB_OUTPUT: 'state: OLD\nNOTE: BLOCKER: not at the line start\n' }).status).toBe(0)
  })
})
