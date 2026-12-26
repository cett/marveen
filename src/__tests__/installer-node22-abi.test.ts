import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The 2026-08-03 bug: `install.sh` printed "Marveen sikeresen telepitve!" and the
// dashboard never came up. Two steps of the same script disagreed about which
// Node this install targets:
//
//   * step "npm-install" ran `npm install` under WHATEVER `node` was on the
//     operator's PATH -- v25/v26 on a current machine;
//   * step "launchagent" then deliberately pinned the launchd units to brew
//     node@22, because the generic `node` symlink auto-upgrades to new majors.
//
// So the pin worked exactly as designed and the dependencies were still prepared
// for the wrong runtime. The resolution of the service Node must therefore happen
// BEFORE the dependency step, and that step must run under that Node.

const ROOT = join(__dirname, '..', '..')
const MACOS = readFileSync(join(ROOT, 'install-macos.sh'), 'utf-8')

/**
 * Pull a shell function out of the script. Returns '' when absent, so the
 * harness reproduces the pre-fix script rather than blowing up on it.
 */
function sliceShellFn(src: string, name: string): string {
  const start = src.indexOf(`${name}() {`)

  if (start < 0) return ''

  let i = src.indexOf('{', start) + 1
  let depth = 1

  while (i < src.length && depth > 0) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') depth--
    i++
  }

  return src.slice(start, i)
}

function stepBlock(src: string, step: string, nextStep: string): string {
  const start = src.indexOf(`INSTALL_STEP="${step}"`)
  const end = src.indexOf(`INSTALL_STEP="${nextStep}"`)

  if (start < 0 || end < 0 || end <= start) throw new Error(`step ${step} not found`)

  return src.slice(start, end)
}

/**
 * Run the REAL npm-install step with `npm` stubbed by a script that records the
 * `node` it would resolve. Returns whichever node each npm invocation saw.
 * `failOn` makes the stub exit 1 for that npm subcommand.
 */
function runNpmInstallStep(failOn = ''): { code: number; out: string; nodes: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'marveen-nodeabi-'))
  const log = join(dir, 'resolved-node.log')

  // A fake `node@22` keg and a fake generic `node`, both on PATH. The generic
  // one comes FIRST, exactly like an operator with a current Node installed.
  const keg = join(dir, 'opt', 'node@22', 'bin')
  const generic = join(dir, 'generic', 'bin')
  mkdirSync(keg, { recursive: true })
  mkdirSync(generic, { recursive: true })

  for (const [d, label] of [[keg, 'node22'], [generic, 'generic-node26']] as const) {
    const p = join(d, 'node')
    writeFileSync(p, `#!/bin/bash\necho ${label}\n`)
    chmodSync(p, 0o755)
  }

  // `npm` records which node it resolves through the PATH it was handed.
  const npm = join(generic, 'npm')
  writeFileSync(npm, `#!/bin/bash\necho "$* -> $(node)" >> ${log}\n[ "$1" = "${failOn}" ] && exit 1\nexit 0\n`)
  chmodSync(npm, 0o755)

  const script = [
    'set -e',
    'on_error() { echo "TRAP_FIRED line $1"; exit 1; }',
    'trap \'on_error $LINENO\' ERR',
    'GREEN=""; ORANGE=""; RED=""; NC=""; DIM=""; BOLD=""',
    '_t() { echo "$1"; }',
    'ok() { echo "ok: $*"; }',
    'warn() { echo "warn: $*"; }',
    'fail() { echo "fail: $*"; exit 9; }',
    `INSTALL_DIR="${dir}"`,
    `PATH="${generic}:/usr/bin:/bin"`,
    // brew reports the fake keg, the way it does on a machine that has node@22.
    `brew() { if [ "$1" = "--prefix" ] && [ "$2" = "node@22" ]; then echo "${join(dir, 'opt', 'node@22')}"; return 0; fi; return 0; }`,
    'git() { echo 0000000000000000000000000000000000000000; }',
    // The helper lives just above the step in the script; the slice starts at
    // the step marker, so carry it in explicitly.
    sliceShellFn(MACOS, 'resolve_service_node'),
    // ends where the PostgreSQL step begins (it sits between the build and the configuration, and is not this test's subject)
    stepBlock(MACOS, 'npm-install', 'postgresql'),
    'echo REACHED_THE_END',
  ].join('\n')

  const file = join(dir, 'step.sh')
  writeFileSync(file, script)

  let code = 0
  let out = ''

  try {
    out = execFileSync('/bin/bash', [file], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e: unknown) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    code = err.status ?? -1
    out = `${err.stdout ?? ''}${err.stderr ?? ''}`
  }

  let nodes: string[] = []
  try {
    nodes = readFileSync(log, 'utf-8').trim().split('\n').filter(Boolean)
  } catch {
    nodes = []
  }

  return { code, out, nodes }
}

describe('install-macos.sh: the install must run under the SERVICE node', () => {
  it('installs dependencies under the same node the services will run', () => {
    const { nodes } = runNpmInstallStep()

    const install = nodes.find((l) => l.startsWith('install'))

    expect(install, `npm install never ran; saw: ${JSON.stringify(nodes)}`).toBeDefined()
    expect(install).toContain('node22')
  })

  it('runs no native rebuild, only the install and the build', () => {
    const { nodes } = runNpmInstallStep()

    expect(nodes.map((l) => l.split(' ')[0])).toEqual(['install', 'run'])
  })

  it('stops the install when npm install fails, before anything is built', () => {
    const { code, out, nodes } = runNpmInstallStep('install')

    expect(code).toBe(9)
    expect(out).toContain('fail: npm install sikertelen')
    expect(nodes.map((l) => l.split(' ')[0])).toEqual(['install'])
  })

  it('completes the step without tripping the ERR trap', () => {
    const { code, out } = runNpmInstallStep()

    expect(out).not.toContain('TRAP_FIRED')
    expect(out).toContain('REACHED_THE_END')
    expect(code).toBe(0)
  })

  it('resolves the service node BEFORE it installs the dependencies', () => {
    // Source-level guard on the ordering itself: the launchagent step already
    // pins the units to node@22, and that pin is worthless if the dependencies
    // were installed earlier under something else.
    const resolve = MACOS.indexOf('resolve_service_node() {')
    const install = MACOS.indexOf('npm install --loglevel warn')

    expect(resolve, 'no resolve_service_node helper').toBeGreaterThan(-1)
    expect(install).toBeGreaterThan(-1)
    expect(resolve).toBeLessThan(install)
  })
})
