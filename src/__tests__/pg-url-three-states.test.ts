// G2d: every layer that feeds the PostgreSQL URL answers one of three states, found, absent or unreadable.
//  - found: a non-empty value wins at once.
//  - absent: go on to the next layer (the key file missing while its mount directory exists, an empty file, no .env, no key).
//  - unreadable: STOP. The lower layers are not read, because their URL may name another database. Exit 75 (EX_TEMPFAIL):
//    the boot waits (dashboard and coordinator, about 30 s) and the operator CLIs exit at once. A refusal (absent, 78) is never retried.
// The error names the layer and the errno code only: never a path, a value or a byte of a file.
//
// The unit cells load the modules in a fresh graph (the mount directory is read when secret-resolver.ts loads). The process
// cells run the three operator CLIs as child processes with a clean environment and no MARVEEN_STORE_DIR (naming a store is the
// caller-named exemption, a different rule). They run from a private copy of the sources: its install store must not appear.
//
// Privacy: neutral fixtures only (host-a, user-a, secret-a, db-a).
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')
const URL_ENV = 'postgresql://user-a:secret-a@host-a:5432/db-a'
const URL_FILE = 'postgresql://user-a:secret-b@host-b:5432/db-b'
const IS_ROOT = process.getuid?.() === 0

let root: string
let mount: string
let envDir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pg-url-states-'))
  mount = join(root, 'secrets')
  envDir = join(root, 'env')
  mkdirSync(mount)
  mkdirSync(envDir)
  vi.stubEnv('CLAUDECLAW_ENV_DIR', envDir)
  vi.stubEnv('SECRET_MOUNT_DIR', mount)
  vi.stubEnv('MARVEEN_PG_URL', '')
  vi.stubEnv('MARVEEN_PG_MIGRATE_URL', '')
  vi.stubEnv('MARVEEN_PG_CONFIGURED', '')
  vi.stubEnv('MARVEEN_STORE_DIR', join(root, 'store'))
  mkdirSync(join(root, 'store'))
})

afterEach(() => {
  if (existsSync(mount)) chmodSync(mount, 0o755)
  rmSync(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function load() {
  vi.resetModules()
  const secret = await import('../secret-resolver.js')
  const env = await import('../env.js')
  const url = await import('../db/pg/url.js')
  return { secret, env, url }
}

const putSecret = (key: string, value: string) => writeFileSync(join(mount, key), value)
const putEnvFile = (text: string) => writeFileSync(join(envDir, '.env'), text)

describe('the secret layer: found, absent, unreadable', () => {
  it('found: the trimmed content of the key file', async () => {
    putSecret('MARVEEN_PG_URL', `  ${URL_FILE}\n`)
    const { secret } = await load()
    expect(secret.readSecretLayer('MARVEEN_PG_URL')).toEqual({ state: 'found', value: URL_FILE })
  })

  it('absent: the key file is missing while its mount directory exists', async () => {
    const { secret } = await load()
    expect(secret.readSecretLayer('MARVEEN_PG_URL')).toEqual({ state: 'absent' })
  })

  it('absent: an empty key file (a non-atomic write in progress is not a reason to loop)', async () => {
    putSecret('MARVEEN_PG_URL', '  \n')
    const { secret } = await load()
    expect(secret.readSecretLayer('MARVEEN_PG_URL')).toEqual({ state: 'absent' })
  })

  it('unreadable: the configured mount directory does not exist (the mount is not ready), code ENOENT', async () => {
    rmSync(mount, { recursive: true, force: true })
    const { secret } = await load()
    expect(secret.readSecretLayer('MARVEEN_PG_URL')).toEqual({ state: 'unreadable', code: 'ENOENT' })
  })

  it('unreadable: the key path is a directory (EISDIR)', async () => {
    mkdirSync(join(mount, 'MARVEEN_PG_URL'))
    const { secret } = await load()
    expect(secret.readSecretLayer('MARVEEN_PG_URL')).toEqual({ state: 'unreadable', code: 'EISDIR' })
  })

  it('unreadable: the mount path is a file (ENOTDIR)', async () => {
    rmSync(mount, { recursive: true, force: true })
    writeFileSync(mount, 'not a directory')
    const { secret } = await load()
    expect(secret.readSecretLayer('MARVEEN_PG_URL')).toEqual({ state: 'unreadable', code: 'ENOTDIR' })
  })

  it.skipIf(IS_ROOT)('unreadable: the key file exists and is not readable (EACCES)', async () => {
    putSecret('MARVEEN_PG_URL', URL_FILE)
    chmodSync(join(mount, 'MARVEEN_PG_URL'), 0o000)
    const { secret } = await load()
    expect(secret.readSecretLayer('MARVEEN_PG_URL')).toEqual({ state: 'unreadable', code: 'EACCES' })
  })

  it('no configured mount at all: a missing default directory is absent, so the .env layer answers as before', async () => {
    rmSync(mount, { recursive: true, force: true })
    vi.stubEnv('SECRET_MOUNT_DIR', '')
    delete process.env['SECRET_MOUNT_DIR']
    if (existsSync('/run/secrets')) return
    const { secret } = await load()
    expect(secret.readSecretLayer('MARVEEN_PG_URL')).toEqual({ state: 'absent' })
  })

  it('resolveSecret (the config snapshot reader) answers undefined for both absent and unreadable, as before', async () => {
    rmSync(mount, { recursive: true, force: true })
    const { secret } = await load()
    expect(secret.resolveSecret('MARVEEN_PG_URL')).toBeUndefined()
  })
})

describe('the .env layer: found, absent, unreadable', () => {
  it('found: the key is in the file', async () => {
    putEnvFile(`MARVEEN_PG_URL=${URL_FILE}\n`)
    const { env } = await load()
    expect(env.readEnvFileLayer('MARVEEN_PG_URL')).toEqual({ state: 'found', value: URL_FILE })
  })

  it('absent: no .env file, a missing key, or an empty value', async () => {
    const { env } = await load()
    expect(env.readEnvFileLayer('MARVEEN_PG_URL')).toEqual({ state: 'absent' })
    putEnvFile('OTHER=1\nMARVEEN_PG_URL=\n')
    expect(env.readEnvFileLayer('MARVEEN_PG_URL')).toEqual({ state: 'absent' })
  })

  it('unreadable: the .env path cannot be read (EISDIR), and the errno code is all the answer carries', async () => {
    mkdirSync(join(envDir, '.env'))
    const { env } = await load()
    expect(env.readEnvFileLayer('MARVEEN_PG_URL')).toEqual({ state: 'unreadable', code: 'EISDIR' })
  })
})

describe('precedence: the secret mount, then the environment, then .env; an unreadable layer stops the lookup', () => {
  it('the secret mount unreadable and a URL in .env: UNREADABLE, never the .env URL', async () => {
    rmSync(mount, { recursive: true, force: true })
    putEnvFile(`MARVEEN_PG_URL=${URL_ENV}\n`)
    const { url } = await load()
    let caught: unknown
    try { url.resolvePgUrl() } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(url.PgUnreadableError)
    expect((caught as InstanceType<typeof url.PgUnreadableError>).layer).toBe('secret mount')
    expect(url.refusalExitCode(caught)).toBe(75)
  })

  it('the error names the layer and the code only: no URL, no secret path, no file content', async () => {
    rmSync(mount, { recursive: true, force: true })
    putEnvFile(`MARVEEN_PG_URL=${URL_ENV}\n`)
    const { url } = await load()
    let message = ''
    try { url.resolvePgUrl() } catch (err) { message = (err as Error).message }
    expect(message).toContain('secret mount')
    expect(message).toContain('ENOENT')
    expect(message).not.toContain(URL_ENV)
    expect(message).not.toContain(mount)
    expect(message).not.toContain('secret-a')
  })

  it('the secret mount absent and a URL in .env: the .env URL wins', async () => {
    putEnvFile(`MARVEEN_PG_URL=${URL_ENV}\n`)
    const { url } = await load()
    expect(url.resolvePgUrl()).toBe(URL_ENV)
  })

  it('the secret mount found wins over the environment and .env', async () => {
    putSecret('MARVEEN_PG_URL', URL_FILE)
    vi.stubEnv('MARVEEN_PG_URL', URL_ENV)
    putEnvFile(`MARVEEN_PG_URL=${URL_ENV}\n`)
    const { url } = await load()
    expect(url.resolvePgUrl()).toBe(URL_FILE)
  })

  it('an environment variable that is set wins over .env, whatever .env holds', async () => {
    vi.stubEnv('MARVEEN_PG_URL', URL_ENV)
    putEnvFile(`MARVEEN_PG_URL=${URL_FILE}\n`)
    const { url } = await load()
    expect(url.resolvePgUrl()).toBe(URL_ENV)
  })

  it('an environment variable that is set stops the lookup before an unreadable .env is read', async () => {
    vi.stubEnv('MARVEEN_PG_URL', URL_ENV)
    mkdirSync(join(envDir, '.env'))
    const { url } = await load()
    expect(url.resolvePgUrl()).toBe(URL_ENV)
  })

  it('the .env file unreadable and nothing above it: UNREADABLE, layer .env file, exit 75', async () => {
    mkdirSync(join(envDir, '.env'))
    const { url } = await load()
    let caught: unknown
    try { url.resolvePgUrl() } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(url.PgUnreadableError)
    expect((caught as InstanceType<typeof url.PgUnreadableError>).layer).toBe('.env file')
    expect(url.refusalExitCode(caught)).toBe(75)
  })

  it('every layer absent: no URL (undefined), and the PostgreSQL-only entry refuses with 78 and creates nothing in the store', async () => {
    const { url } = await load()
    expect(url.resolvePgUrl()).toBeUndefined()
    let caught: unknown
    try { url.assertPgOnlyEntry('the test entry') } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(url.PgOnlyRefusedError)
    expect(url.refusalExitCode(caught)).toBe(78)
    expect(readdirSync(join(root, 'store'))).toEqual([])
  })

  it('an unreadable layer at the entry is 75, never the 78 refusal', async () => {
    rmSync(mount, { recursive: true, force: true })
    const { url } = await load()
    let caught: unknown
    try { url.assertPgOnlyEntry('the test entry') } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(url.PgUnreadableError)
    expect(url.refusalExitCode(caught)).toBe(75)
    expect(readdirSync(join(root, 'store'))).toEqual([])
  })
})

describe('the boot wait for an unreadable layer (dashboard and coordinator)', () => {
  it('unreadable for two attempts, then the secret arrives: the boot goes on, with a backoff between the tries', async () => {
    rmSync(mount, { recursive: true, force: true })
    const { url } = await load()
    let clock = 0
    let tries = 0
    const sleeps: number[] = []
    await url.assertPgOnlyEntryWithRetry('dashboard boot', {
      now: () => clock,
      sleep: (ms) => {
        sleeps.push(ms)
        clock += ms
        tries += 1
        if (tries === 2) {
          mkdirSync(mount)
          putSecret('MARVEEN_PG_URL', URL_FILE)
        }
        return Promise.resolve()
      },
    })
    expect(sleeps.length).toBe(2)
    expect(sleeps[1]).toBeGreaterThan(sleeps[0])
    expect(url.resolvePgUrl()).toBe(URL_FILE)
  })

  it('unreadable for the whole budget: rejects with the unreadable error (exit 75) after about 30 s, never earlier', async () => {
    rmSync(mount, { recursive: true, force: true })
    const { url } = await load()
    let clock = 0
    let slept = 0
    let caught: unknown
    try {
      await url.assertPgOnlyEntryWithRetry('channel coordinator', {
        now: () => clock,
        sleep: (ms) => { slept += ms; clock += ms; return Promise.resolve() },
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(url.PgUnreadableError)
    expect(url.refusalExitCode(caught)).toBe(75)
    expect(slept).toBe(url.PG_UNREADABLE_RETRY_MS)
    expect(url.PG_UNREADABLE_RETRY_MS).toBe(30_000)
  })

  it('a refusal (absent, 78) is never retried: rejects at once with no sleep', async () => {
    const { url } = await load()
    const sleep = vi.fn(() => Promise.resolve())
    let caught: unknown
    try { await url.assertPgOnlyEntryWithRetry('dashboard boot', { sleep }) } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(url.PgOnlyRefusedError)
    expect(url.refusalExitCode(caught)).toBe(78)
    expect(sleep).not.toHaveBeenCalled()
  })
})

// The operator CLIs (agent-tokens, dashboard-user, regen-skills) refuse before their bodies, and exit at once when a layer is
// unreadable. Clean environment: no URL, the caller's HOME and .env directory are empty, no MARVEEN_STORE_DIR.
//
// They run from a private copy of the sources, so their install store is <copy>/store and nobody else writes there. The
// checkout's own store/ is shared by every test file running in parallel (some create and remove it on purpose), so a
// before/after comparison of it can fail on another file's work.
let treeDir: string | undefined

function cliTree(): string {
  if (treeDir) return treeDir
  treeDir = mkdtempSync(join(tmpdir(), 'pg-url-states-tree-'))
  for (const dir of ['src', 'scripts']) {
    cpSync(join(ROOT, dir), join(treeDir, dir), { recursive: true, filter: (src) => !/^(__tests__|__pycache__)$/.test(basename(src)) })
  }
  for (const file of ['package.json', 'tsconfig.json']) copyFileSync(join(ROOT, file), join(treeDir, file))
  symlinkSync(join(ROOT, 'node_modules'), join(treeDir, 'node_modules'))
  return treeDir
}

afterAll(() => {
  if (treeDir) rmSync(treeDir, { recursive: true, force: true })
})

function runCli(script: string, secretDir: string) {
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', HOME: home, CLAUDECLAW_ENV_DIR: envDir, SECRET_MOUNT_DIR: secretDir }
  const tree = cliTree()
  // every run starts without a store, so a failure names the CLI that made one
  rmSync(join(tree, 'store'), { recursive: true, force: true })
  return spawnSync(TSX, [join(tree, script), '--main-agent-id', 'probe-agent'], { cwd: tree, encoding: 'utf-8', env, timeout: 120_000 })
}

/** The install store of the copy the CLI ran from: removed before each run, and a refusal must not create it. */
const installStoreExists = () => existsSync(join(cliTree(), 'store'))

describe.each([
  ['agent-tokens', 'scripts/agent-tokens.ts'],
  ['dashboard-user', 'scripts/dashboard-user.ts'],
  ['regen-skills', 'scripts/regen-skills.ts'],
  ['budget-alert-check', 'scripts/budget-alert-check.ts'],
])('the %s CLI as a real process, clean environment', (name, script) => {
  it('an unreadable mount exits 75 at once (no retry) and names the layer', () => {
    const r = runCli(script, join(root, 'no-mount-here'))
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(75)
    expect(`${r.stdout}${r.stderr}`).toContain('secret mount')
    // a named refusal, not a raw stack from the body
    expect(r.stderr).not.toMatch(/^\s+at /m)
    expect(installStoreExists()).toBe(false)
  })

  it('an absent URL with an existing empty mount exits 78 with the refusal text, and creates nothing in the store', () => {
    const r = runCli(script, mount)
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(78)
    expect(r.stderr).toContain('this build is PostgreSQL-only')
    expect(installStoreExists()).toBe(false)
  })
})

describe('config.ts under an unreadable layer: a named refusal, no fall-through to a lower layer', () => {
  it('an unreadable secret mount with a URL in .env: reading a config key throws PgUnreadableError, and the .env URL is not used', async () => {
    rmSync(mount, { recursive: true, force: true })
    putEnvFile(`MARVEEN_PG_URL=${URL_ENV}\n`)
    vi.resetModules()
    // config.ts reads the system config when it loads, so the refusal comes out of the import itself
    let caught: unknown
    try { await import('../config.js') } catch (err) { caught = err }
    // compared by name: resetModules gives the config graph its own copy of the class
    expect((caught as Error).name).toBe('PgUnreadableError')
    expect((caught as Error).message).toContain('secret mount')
    expect((caught as Error).message).not.toContain(URL_ENV)
  })
})

describe('an empty secret mount directory fails closed', () => {
  it('SECRET_MOUNT_DIR set to an empty string: UNREADABLE (EMPTY_MOUNT_DIR), the .env URL is not used', async () => {
    vi.stubEnv('SECRET_MOUNT_DIR', '')
    putEnvFile(`MARVEEN_PG_URL=${URL_ENV}\n`)
    const { url } = await load()
    let caught: unknown
    try { url.resolvePgUrl() } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(url.PgUnreadableError)
    expect((caught as Error).message).toContain('EMPTY_MOUNT_DIR')
    expect(url.refusalExitCode(caught)).toBe(75)
  })
})

