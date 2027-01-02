// Every command that starts a channel claude of the MAIN agent carries FLEET_INSTALL_ROOT (the real path of the
// install), which the process reapers read (src/web/process-ownership.ts). The launch paths are enumerated here: a new
// one, or one that lost the marker, turns this red. Nothing is launched.
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { PROJECT_ROOT } from '../paths.js'
import { buildMainSessionRespawnCmd } from '../web/channel-monitor.js'

const REPO = PROJECT_ROOT
const MAIN_SHELL = { 'scripts/channels.sh': 2, 'scripts/channel-watchdog.sh': 1, 'scripts/stuck-modal-guard.sh': 1 }
/** Not the main agent's session: an agent launch sets its own state dir; the briefing is a one-shot outside tmux. */
const NOT_MAIN = { 'scripts/watchdog.sh': 1, 'scripts/morning-briefing.sh': 1, 'src/web/agent-process-spawn.ts': 1 }
const TS_BUILDER = { 'src/web/channel-monitor.ts': 1 }

function sources(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : sources(path, ext)
    return e.name.endsWith(ext) ? [path] : []
  })
}
// channels.sh passes the flag through CHANNEL_ARGS (empty on an install with no channel): its launch lines are the ones that
// expand it, and the assignment of the variable is not a launch.
const launchLines = (path: string) => readFileSync(path, 'utf-8').split('\n')
  .filter((l) => !/^\s*(#|\/\/|\*|CHANNEL_ARGS=)/.test(l) && /--channels (plugin:|\$)|\$\{CHANNEL_ARGS\}/.test(l))

describe('the launch paths of the main channel claude', () => {
  it('are the listed ones, and there is no other', () => {
    const found = Object.fromEntries([...sources(join(REPO, 'scripts'), '.sh'), ...sources(join(REPO, 'src'), '.ts')]
      .map((path) => [relative(REPO, path), launchLines(path).length] as const)
      .filter(([, n]) => n > 0))
    expect(found).toEqual({ ...MAIN_SHELL, ...NOT_MAIN, ...TS_BUILDER })
  })

  it.each(Object.keys(MAIN_SHELL))('%s puts the marker on every launch command', (file) => {
    for (const line of launchLines(join(REPO, file))) {
      expect(line).toContain('${INSTALL_ROOT_ENV}')
      // the binary stays a word of its own: an edit next to it must not glue a flag onto the path
      expect(line).toMatch(/\$CLAUDE(_Q)? --dangerously-skip-permissions /)
    }
  })

  // the assignment of each script, run for real: a symlinked install path with a space and a quote in it
  it.each(Object.keys(MAIN_SHELL))('%s builds the marker as the real path of the install', (file) => {
    const assignment = readFileSync(join(REPO, file), 'utf-8').split('\n')
      .filter((l) => /^\s*(local )?INSTALL_ROOT_ENV=/.test(l))
    expect(assignment).toHaveLength(1)
    const base = mkdtempSync(join(tmpdir(), 'launch-marker-'))
    try {
      const real = join(base, "it's a dir")
      mkdirSync(real)
      symlinkSync(real, join(base, 'link'))
      const script = `${assignment[0]!.replace(/^\s*(local )?/, '')}\nsh -c "\${INSTALL_ROOT_ENV}printf %s \\"\\$FLEET_INSTALL_ROOT\\""`
      const out = execFileSync('/bin/bash', ['-c', script], { encoding: 'utf-8', env: { PATH: '/usr/bin:/bin', INSTALL_DIR: join(base, 'link') } })
      expect(out).toBe(realpathSync(real))
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it.each([true, false])('the respawn command of the monitor carries the marker (continue: %s)', (continueSession) => {
    const cmd = buildMainSessionRespawnCmd({ claudePath: '/bin/claude', pluginId: 'telegram@fixture', model: '', continueSession })
    expect(cmd).toContain(`export FLEET_INSTALL_ROOT='${realpathSync(PROJECT_ROOT)}' && `)
  })
})
