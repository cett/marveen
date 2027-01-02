// scripts/main-agent-trust.mjs runs on every install before the main session starts. The REAL script runs as a child
// process in a throwaway install that is marked as PostgreSQL and has no config snapshot, with a real compiled dist
// beside it: an import from dist/ that reaches config.ts throws there (ConfigSnapshotMissingError), and the trust is
// never written.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { transformWithOxc } from 'vite'

const ROOT = resolve(__dirname, '..', '..')
const INSTALL = realpathSync(mkdtempSync(join(tmpdir(), 'main-trust-')))
const SCRIPT = join(INSTALL, 'scripts', 'main-agent-trust.mjs')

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
  mkdirSync(join(INSTALL, 'scripts'))
  copyFileSync(join(ROOT, 'scripts', 'main-agent-trust.mjs'), SCRIPT)
  copyFileSync(join(ROOT, 'product.json'), join(INSTALL, 'product.json'))
  writeFileSync(join(INSTALL, 'package.json'), '{"type":"module"}')
  symlinkSync(join(ROOT, 'node_modules'), join(INSTALL, 'node_modules'))
  mkdirSync(join(INSTALL, 'store'))
  writeFileSync(join(INSTALL, 'store', '.pg-installed'), '')
  // nothing listens on port 1: no run of this file can reach a database
  writeFileSync(join(INSTALL, '.env'), 'FLEET_PG_URL=postgres://nobody@127.0.0.1:1/none\n')
}, 120_000)
afterAll(() => { rmSync(INSTALL, { recursive: true, force: true }) })

let cfg: string
let file: string
beforeEach(() => {
  cfg = realpathSync(mkdtempSync(join(INSTALL, 'cfg-')))
  file = join(cfg, '.claude.json')
})

function stamp(dotClaude = file, project = INSTALL) {
  return spawnSync(process.execPath, [SCRIPT, dotClaude, project], {
    encoding: 'utf-8', cwd: INSTALL, env: { PATH: '/usr/bin:/bin', HOME: cfg }, timeout: 60_000,
  })
}
const read = (path = file) => JSON.parse(readFileSync(path, 'utf-8'))
const leftovers = () => readdirSync(cfg).filter((name) => name.endsWith('.tmp'))

describe('main-agent-trust.mjs on a PostgreSQL install without a config snapshot', () => {
  it('control: config.js of this install really does throw', () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(join(INSTALL, 'dist', 'config.js'))})`], {
      encoding: 'utf-8', cwd: INSTALL, env: { PATH: '/usr/bin:/bin', HOME: cfg },
    })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('ConfigSnapshotMissingError')
  })

  it('writes the folder trust into a new file, mode 0600, and nothing else', () => {
    const r = stamp()
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    expect(read()).toEqual({ projects: { [INSTALL]: { hasTrustDialogAccepted: true } } })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(leftovers()).toEqual([])
  })

  it('leaves every other value as it was', () => {
    const before = {
      hasCompletedOnboarding: false,
      oauthAccount: { fixture: 'kept' },
      projects: {
        '/elsewhere': { hasTrustDialogAccepted: false, hasClaudeMdExternalIncludesApproved: false },
        [INSTALL]: { hasTrustDialogAccepted: false, allowedTools: ['a'], hasClaudeMdExternalIncludesApproved: false },
      },
    }
    writeFileSync(file, JSON.stringify(before))
    expect(stamp().status).toBe(0)
    expect(read()).toEqual({
      ...before,
      projects: { ...before.projects, [INSTALL]: { ...before.projects[INSTALL], hasTrustDialogAccepted: true } },
    })
  })

  it('a trusted folder is not rewritten', () => {
    const text = `{"projects":{${JSON.stringify(INSTALL)}:{"hasTrustDialogAccepted":true}}}`
    writeFileSync(file, text)
    expect(stamp().status).toBe(0)
    expect(readFileSync(file, 'utf-8')).toBe(text)
  })

  it('stamps the given spelling and the resolved path of a linked install dir', () => {
    const linked = join(cfg, 'linked-install')
    symlinkSync(INSTALL, linked)
    expect(stamp(file, linked).status).toBe(0)
    expect(Object.keys(read().projects).sort()).toEqual([INSTALL, linked].sort())
  })

  it.each([
    ['not JSON', '{"projects": {'],
    ['an empty file', ''],
    ['an array', '[1]'],
    ['a string', '"x"'],
    ['null', 'null'],
    ['"projects" that is not an object', '{"projects":[1]}'],
    ['a project entry that is not an object', `{"projects":{${JSON.stringify(INSTALL)}:"x"}}`],
  ])('does not write %s, and says so without its content', (_name, text) => {
    writeFileSync(file, text)
    const r = stamp()
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('left as it is')
    expect(readFileSync(file, 'utf-8')).toBe(text)
    expect(leftovers()).toEqual([])
  })

  it('a parser message with the content of the file does not reach the log', () => {
    writeFileSync(file, 'fixture-credential-value')
    const r = stamp()
    expect(r.status).toBe(1)
    expect(r.stderr).not.toContain('fixture-credential')
  })

  it.skipIf(process.getuid?.() === 0)('does not write a file it may not read', () => {
    writeFileSync(file, '{"kept":1}')
    chmodSync(file, 0o000)
    const r = stamp()
    chmodSync(file, 0o600)
    expect(r.status).toBe(1)
    expect(readFileSync(file, 'utf-8')).toBe('{"kept":1}')
  })

  it('writes through a link and keeps the link; a dangling one is left alone', () => {
    const real = join(cfg, 'real.json')
    writeFileSync(real, '{"kept":1}')
    symlinkSync(real, file)
    expect(stamp().status).toBe(0)
    expect(lstatSync(file).isSymbolicLink()).toBe(true)
    expect(read(real).projects[INSTALL].hasTrustDialogAccepted).toBe(true)
    expect(read(real).kept).toBe(1)

    const dangling = join(cfg, 'dangling.json')
    symlinkSync(join(cfg, 'absent.json'), dangling)
    expect(stamp(dangling).status).toBe(1)
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true)
    expect(existsSync(join(cfg, 'absent.json'))).toBe(false)
  })

  it.skipIf(process.getuid?.() === 0)('a directory that takes no new file leaves the old content', () => {
    writeFileSync(file, '{"kept":1}')
    chmodSync(cfg, 0o500)
    const r = stamp()
    chmodSync(cfg, 0o700)
    expect(r.status).toBe(1)
    expect(readFileSync(file, 'utf-8')).toBe('{"kept":1}')
  })

  it('imports Node built-ins only', () => {
    const imports = [...readFileSync(join(ROOT, 'scripts', 'main-agent-trust.mjs'), 'utf-8').matchAll(/(?:from\s+|import\s*\(\s*)(['"])([^'"]+)\1/g)]
    expect(imports.length).toBeGreaterThan(0)
    for (const m of imports) expect(m[2]).toMatch(/^node:/)
  })
})
