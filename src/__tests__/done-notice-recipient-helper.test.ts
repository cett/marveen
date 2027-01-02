// scripts/done-notice-recipient.mjs, run as the Python sender runs it (a node process with a clean environment) against
// a throwaway install: src/ compiled into <install>/dist, and web/keychain.js REPLACED by a stub, so no run of this
// file can read or write the login Keychain of the machine.

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { transformWithOxc } from 'vite'

const ROOT = resolve(__dirname, '..', '..')
const INSTALL = realpathSync(mkdtempSync(join(tmpdir(), 'done-notice-helper-')))
const HELPER = join(INSTALL, 'scripts', 'done-notice-recipient.mjs')
const STORE = join(INSTALL, 'store')
const KEYCHAIN_MARKER = join(INSTALL, 'keychain-on')
const ADDRESS = 'notify-recipient@example.invalid'

const KEYCHAIN_STUB = `// test stub: never the real Keychain
import { existsSync } from 'node:fs'
export const isKeychainAvailable = () => existsSync(${JSON.stringify(KEYCHAIN_MARKER)})
export const keychainStore = () => {}
export const keychainRetrieveStatus = () => ({ status: 'empty', value: null })
`

/** src/ to <install>/dist, file by file (types stripped, no type check). */
async function compile(from: string, to: string): Promise<void> {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue
    const source = join(from, entry.name)
    if (entry.isDirectory()) await compile(source, join(to, entry.name))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      const out = await transformWithOxc(readFileSync(source, 'utf-8'), source)
      writeFileSync(join(to, entry.name.replace(/\.ts$/, '.js')), out.code)
    }
  }
}

beforeAll(async () => {
  await compile(join(ROOT, 'src'), join(INSTALL, 'dist'))
  writeFileSync(join(INSTALL, 'dist', 'web', 'keychain.js'), KEYCHAIN_STUB)
  mkdirSync(join(INSTALL, 'scripts'))
  copyFileSync(join(ROOT, 'scripts', 'done-notice-recipient.mjs'), HELPER)
  writeFileSync(join(INSTALL, 'package.json'), '{"type":"module"}')
  symlinkSync(join(ROOT, 'node_modules'), join(INSTALL, 'node_modules'))
}, 120_000)

beforeEach(() => {
  rmSync(STORE, { recursive: true, force: true })
  rmSync(KEYCHAIN_MARKER, { force: true })
  rmSync(join(INSTALL, '.env'), { force: true })
  mkdirSync(STORE)
})
afterAll(() => rmSync(INSTALL, { recursive: true, force: true }))

const node = (args: string[]) => spawnSync(process.execPath, args, {
  cwd: join(INSTALL, 'scripts'),
  env: { PATH: '/usr/bin:/bin', HOME: INSTALL },
  encoding: 'utf-8',
  timeout: 60_000,
})

/** Writes entries with the compiled vault of the install (the stubbed keychain is off, so the key is a file). */
function seed(statements: string): void {
  const vault = JSON.stringify(join(INSTALL, 'dist', 'web', 'vault.js'))
  const run = node(['--input-type=module', '-e', `const v = await import(${vault}); ${statements}`])
  expect([run.status, run.stderr]).toEqual([0, expect.any(String)])
}

describe('done-notice-recipient.mjs', () => {
  it('runs against the stub, never the real keychain module', () => {
    expect(readFileSync(join(INSTALL, 'dist', 'web', 'keychain.js'), 'utf-8')).toBe(KEYCHAIN_STUB)
  })

  it('exits 3 and prints nothing when there is no vault, or no such entry', () => {
    const empty = node([HELPER])
    expect([empty.status, empty.stdout]).toEqual([3, ''])
    seed(`v.setSecret('other-secret', 'x', 'value-1')`)
    const other = node([HELPER])
    expect([other.status, other.stdout]).toEqual([3, ''])
  })

  it('prints the address and nothing else, whatever argument it is given', () => {
    seed(`v.setSecret('other-secret', 'x', 'value-1'); v.setDoneNoticeRecipient(${JSON.stringify(ADDRESS)})`)
    for (const args of [[], ['other-secret'], ['--id', 'other-secret']]) {
      const run = node([HELPER, ...args])
      expect([args, run.status, run.stdout]).toEqual([args, 0, ADDRESS])
    }
  })

  it('keeps what the vault logs out of stdout', () => {
    seed(`v.setDoneNoticeRecipient(${JSON.stringify(ADDRESS)})`)
    writeFileSync(KEYCHAIN_MARKER, '') // the reader now moves the key file to the (stub) keychain, and logs it
    const run = node([HELPER])
    expect([run.status, run.stdout]).toEqual([0, ADDRESS])
    expect(run.stderr).toContain('Keychain')
    expect(run.stderr).not.toContain(ADDRESS)
    expect(existsSync(join(STORE, '.vault-key.migrated'))).toBe(true)
  })

  it('exits 1 on a vault it cannot read, without a value', () => {
    writeFileSync(join(STORE, 'vault.json'), '{not json')
    const run = node([HELPER])
    expect([run.status, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('VaultKeyError')
  })

  it('is not moved to another store by a .env file of the install', () => {
    seed(`v.setDoneNoticeRecipient(${JSON.stringify(ADDRESS)})`)
    const elsewhere = join(INSTALL, 'elsewhere')
    mkdirSync(elsewhere, { recursive: true })
    writeFileSync(join(INSTALL, '.env'), `FLEET_STORE_DIR=${elsewhere}\n`)
    const run = node([HELPER])
    expect([run.status, run.stdout]).toEqual([0, ADDRESS])
  })
})
