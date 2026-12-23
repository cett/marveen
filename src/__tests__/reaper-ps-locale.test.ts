// An accented install path and no UTF-8 locale: every `ps` call that reads environments still has to see the value as it
// is, or our own orphans never match. The real `ps` is asked ONLY about processes this test started with an environment
// of its own (they end when their stdin closes); kill is a recorder; no signal is sent. macOS only: the escaping is its.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync, execSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

import { listPollerPidsByStateDir } from '../web/channel-poller-reap.js'
import { psLocale, readProcessIdentity } from '../web/process-ownership.js'

const ROOT = '/srv/árvíztűrő install'
const MAIN_DIR = `${ROOT}/.claude/channels/telegram`
const TMUX_VALUE = '/private/tmp/tmux-900/default,1,0'

const children: ChildProcess[] = []
let savedLocale: string | undefined
beforeEach(() => { savedLocale = process.env['LC_ALL']; process.env['LC_ALL'] = 'C' })
afterEach(async () => {
  if (savedLocale === undefined) delete process.env['LC_ALL']
  else process.env['LC_ALL'] = savedLocale
  for (const child of children.splice(0)) {
    const ended = new Promise((resolve) => child.on('close', resolve))
    child.stdin!.end()
    await ended
  }
})

/** A process of this test with exactly this environment, and an accented argument. */
async function own(env: Record<string, string>): Promise<number> {
  const child = spawn(process.execPath,
    ['-e', 'process.stdin.on("data", () => {}); process.stdout.write("up")', `${ROOT}/plugin`],
    { env, stdio: ['pipe', 'pipe', 'ignore'] })
  children.push(child)
  await new Promise((resolve) => child.stdout!.once('data', resolve))
  return child.pid!
}

it('nothing is forced outside macOS: a locale missing there would break a working one', () => {
  expect(psLocale('linux')).toEqual({})
  expect(psLocale('darwin')).toEqual({ LC_ALL: 'en_US.UTF-8' })
})

describe.skipIf(process.platform !== 'darwin')('accented install path under LC_ALL=C', () => {
  it('the identity of a process is read whole (both ps calls)', async () => {
    const pid = await own({ TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: MAIN_DIR })
    expect(readProcessIdentity(pid)).toEqual({ TMUX: TMUX_VALUE, TELEGRAM_STATE_DIR: MAIN_DIR })
  })

  it('the poller scan of the dashboard nominates it', async () => {
    const pid = await own({ TELEGRAM_STATE_DIR: MAIN_DIR })
    // the scan asks for every process; here the same ps is asked for this one only, with the options the scan passes
    const found = listPollerPidsByStateDir('TELEGRAM_STATE_DIR', MAIN_DIR, (command, options) => {
      expect(command).toBe('/bin/ps eww -e')
      return execSync(`/bin/ps eww -p ${pid}`, options)
    })
    expect(found).toEqual([pid])
  })

  it('channels.sh: the first pass nominates it, the second still leaves the agents under the accented path out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reap-árvíz-'))
    try {
      const main = await own({ TELEGRAM_STATE_DIR: `${dir}/.claude/channels/telegram` })
      const agent = await own({ CLAUDE_PLUGIN_ROOT: '/c/telegram', TELEGRAM_STATE_DIR: `${dir}/agents/agent-a/.claude/channels/telegram` })
      // no agent path on it: what the second pass is for
      const orphan = await own({ CLAUDE_PLUGIN_ROOT: '/c/telegram' })
      const channelsSh = readFileSync(join(__dirname, '..', '..', 'scripts', 'channels.sh'), 'utf-8')
      const block = channelsSh.slice(channelsSh.indexOf('MAIN_CHAN_DIR="$INSTALL_DIR'), channelsSh.indexOf('# P1 FIX'))
      mkdirSync(join(dir, 'dist', 'web'), { recursive: true })
      // records what it is asked about and returns nothing, so nothing is even "killed"
      const log = join(dir, 'cli.log')
      writeFileSync(join(dir, 'dist', 'web', 'reap-own-cli.js'),
        `require('fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(4).join(' ') + '\\n')`)
      const script = [
        `INSTALL_DIR='${dir}'`, "CHANNEL_PROVIDER='telegram'", "TMUX='/fake/tmux'",
        `fake_ps() { /bin/ps eww -p ${main},${agent},${orphan}; }`, 'fake_kill() { exit 99; }',
        block.replaceAll('/bin/ps eww -e', 'fake_ps').replaceAll('/bin/kill', 'fake_kill').replaceAll('/bin/sleep', ':'),
      ].join('\n')
      writeFileSync(join(dir, 'run.sh'), script)
      execFileSync('/bin/bash', [join(dir, 'run.sh')], { env: { ...process.env, LC_ALL: 'C' }, stdio: 'pipe' })
      expect(existsSync(log) ? readFileSync(log, 'utf-8').trim().split('\n') : []).toEqual([String(main), String(orphan)])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
