import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The product runs on PostgreSQL only: installing, updating and starting it has no native database module to build.
// One file stays behind on purpose -- scripts/ensure-native-modules.sh, which systemd units written by earlier installs
// still run as ExecStartPre=. A unit whose ExecStartPre= target is missing does not start.

const ROOT = join(__dirname, '..', '..')
const STUB = join(ROOT, 'scripts', 'ensure-native-modules.sh')

const temps: string[] = []

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

describe('scripts/ensure-native-modules.sh: the leftover ExecStartPre target', () => {
  it('is executable, succeeds silently and calls neither node nor npm', () => {
    const dir = mkdtempSync(join(tmpdir(), 'marveen-native-stub-'))
    temps.push(dir)
    const log = join(dir, 'calls.log')

    for (const name of ['node', 'npm']) {
      writeFileSync(join(dir, name), `#!/bin/bash\necho "${name} $*" >> "${log}"\nexit 1\n`)
      chmodSync(join(dir, name), 0o755)
    }

    expect(statSync(STUB).mode & 0o111).not.toBe(0)

    // run the file itself, as systemd does, so the shebang line is part of the test
    const r = spawnSync(STUB, [], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf-8' })

    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toBe('')
    expect(existsSync(log)).toBe(false)
  })
})

// No script a user runs to install, check or start the product may build or name the retired packages.
function expectNoNativeDatabaseSteps(file: string): void {
  const src = readFileSync(join(ROOT, file), 'utf-8')

  expect(src).not.toMatch(/better[-_]sqlite|sqlite[-_]vec/i)
  expect(src).not.toMatch(/npm rebuild/)
  expect(src).not.toContain('ensure-native-modules.sh')
}

describe('install, check and start scripts', () => {
  it.each([
    'install.sh',
    'install-lang.sh',
    'install-linux.sh',
    'install-macos.sh',
    'install-windows.ps1',
    'update.sh',
    'scripts/doctor.sh',
    'scripts/start.sh',
    'scripts/stop.sh',
    'scripts/systemd/fleetward-channels.service',
  ])('%s has no native database step', expectNoNativeDatabaseSteps)
})

describe('new systemd units', () => {
  it.each(['install-linux.sh', 'scripts/systemd/fleetward-channels.service'])('%s writes no ExecStartPre= line', (file) => {
    const src = readFileSync(join(ROOT, file), 'utf-8')

    expect(src).toContain('ExecStart=')
    expect(src).not.toMatch(/^ExecStartPre=/m)
  })
})
