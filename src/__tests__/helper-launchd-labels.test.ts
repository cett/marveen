// The macOS helper installers key their launchd label off the install's own SERVICE_ID
// (scripts/launchd-label.sh), like the main units com.${SERVICE_ID}.*: a fixed label would be
// shared by two installs under one user, and the last installer to run would take the job over.
// A job under another label is not the installer's to touch.
//
// Every case runs real code: the installers' --print-label, and a full installer run with
// stubbed uname/launchctl.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(__dirname, '..', '..')
const HELPERS = {
  'install-channel-keepalive-probe': 'channel-keepalive-probe',
  'install-channel-watchdog': 'channel-watchdog',
  'install-channel-coordinator': 'channel-coordinator',
} as const

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'helperlabel-'))
}
function bash(args: string[], env: Record<string, string>): { out: string; err: string; code: number | null } {
  const r = spawnSync('bash', args, {
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: env.HOME ?? tmpdir(), ...env },
  })
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status }
}
/** Stubs for launchctl (calls recorded into <dir>/launchctl.log) and uname (Darwin). */
function stubBin(dir: string): string {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'launchctl'), `#!/bin/bash\necho "launchctl $*" >> "${dir}/launchctl.log"\nexit 0\n`)
  chmodSync(join(bin, 'launchctl'), 0o755)
  writeFileSync(join(bin, 'uname'), '#!/bin/bash\necho Darwin\n')
  chmodSync(join(bin, 'uname'), 0o755)
  return bin
}
const plistFor = (label: string, workdir: string) =>
  `<?xml version="1.0"?>\n<plist version="1.0"><dict>\n<key>Label</key>\n<string>${label}</string>\n<key>WorkingDirectory</key>\n<string>${workdir}</string>\n</dict></plist>\n`

describe('--print-label: com.<SERVICE_ID>.<name>, from the install .env (all three installers)', () => {
  const cases: Array<[string, string | null, (n: string) => string, boolean]> = [
    ['no .env value: the default, unchanged', null, (n) => `com.marveen.${n}`, false],
    ['SERVICE_ID', 'SERVICE_ID=foo\n', (n) => `com.foo.${n}`, false],
    ['MAIN_AGENT_ID when SERVICE_ID is absent', 'MAIN_AGENT_ID=bar\n', (n) => `com.bar.${n}`, false],
    ['SERVICE_ID wins over MAIN_AGENT_ID, last line wins, quotes stripped', 'MAIN_AGENT_ID=bar\nSERVICE_ID=x\nSERVICE_ID="foo"\n', (n) => `com.foo.${n}`, false],
    ['an id that is not a label part: the default, and a warning', 'SERVICE_ID=../evil\n', (n) => `com.marveen.${n}`, true],
  ]
  for (const [installer, name] of Object.entries(HELPERS)) {
    for (const [label, env, want, warns] of cases) {
      it(`${installer}: ${label}`, () => {
        const d = tmp()
        try {
          const envFile = join(d, '.env')
          if (env !== null) writeFileSync(envFile, env)
          const r = bash([join(ROOT, 'scripts', `${installer}.sh`), '--print-label'], {
            HOME: d,
            MARVEEN_ENV_FILE: env === null ? join(d, 'absent.env') : envFile,
          })
          expect(r.code).toBe(0)
          expect(r.out.trim()).toBe(want(name))
          expect(r.err.includes('WARN')).toBe(warns)
          expect(existsSync(join(d, 'Library'))).toBe(false) // --print-label writes nothing
        } finally {
          rmSync(d, { recursive: true, force: true })
        }
      })
    }
  }
})

describe('a full installer run (throw-away tree and HOME, stubbed uname and launchctl)', () => {
  // The installers run from a copy, so the plists they could touch all live in the temp HOME and
  // no live launchd is reached. Each one refuses without the script or build it schedules, and the
  // coordinator also wants a bot token: the empty files and the fixture value satisfy that.
  function install(installer: string, name: string) {
    const d = tmp()
    const project = join(d, 'project')
    const home = join(d, 'home')
    const agents = join(home, 'Library', 'LaunchAgents')
    for (const dir of [join(project, 'scripts'), join(project, 'dist'), agents]) mkdirSync(dir, { recursive: true })
    for (const f of [`${installer}.sh`, 'launchd-label.sh']) copyFileSync(join(ROOT, 'scripts', f), join(project, 'scripts', f))
    for (const f of ['scripts/channel-keepalive-probe.sh', 'scripts/channel-watchdog.sh', 'dist/channel-coordinator.js']) {
      writeFileSync(join(project, f), '')
    }
    writeFileSync(join(project, '.env'), 'SERVICE_ID=foo\nTELEGRAM_BOT_TOKEN=fixture-token\n')
    // a job under the old fixed label that points at THIS tree: the one the installers used to remove
    const old = join(agents, `com.marveen.${name}.plist`)
    const before = plistFor(`com.marveen.${name}`, project)
    writeFileSync(old, before)

    const r = bash([join(project, 'scripts', `${installer}.sh`)], { HOME: home, PATH: `${stubBin(d)}:${process.env.PATH}` })

    const neu = join(agents, `com.foo.${name}.plist`)
    const res = {
      r,
      project,
      newPlist: existsSync(neu) ? readFileSync(neu, 'utf-8') : '',
      oldPlist: existsSync(old) ? readFileSync(old, 'utf-8') : null,
      before,
      calls: existsSync(join(d, 'launchctl.log')) ? readFileSync(join(d, 'launchctl.log'), 'utf-8') : '',
    }
    rmSync(d, { recursive: true, force: true })
    return res
  }

  for (const [installer, name] of Object.entries(HELPERS)) {
    it(`${installer}: writes com.foo.<name> and leaves the com.marveen job of this tree alone`, () => {
      const res = install(installer, name)
      expect(res.r.code, res.r.err).toBe(0)
      expect(res.newPlist).toContain(`<string>com.foo.${name}</string>`)
      expect(res.newPlist).toContain(`<string>${res.project}</string>`)
      expect(res.oldPlist).toBe(res.before)
      expect(res.calls).toBe('') // without --load an installer has no business calling launchctl
    })
  }
})

describe('the binding', () => {
  it('no helper installer carries a fixed com.marveen label', () => {
    for (const installer of Object.keys(HELPERS)) {
      const src = readFileSync(join(ROOT, 'scripts', `${installer}.sh`), 'utf-8')
      expect(src, installer).not.toMatch(/^LABEL="com\.marveen\./m)
      expect(src, installer).toContain('. "$SCRIPT_DIR/launchd-label.sh"')
    }
  })
})
