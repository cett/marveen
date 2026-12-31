// The weekly Claude quota alert (costops/quota-alert.ts): the real readers over files in a throw-away install. Only the
// channel and the two settings-backed login resolvers are stubbed.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { ROOT, STORE, notify, login } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync, mkdirSync: mkdirp, realpathSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join: joinPath } = require('node:path')
  const root = realpathSync(mkdtempSync(joinPath(tmpdir(), 'quota-alert-')))
  mkdirp(joinPath(root, 'store'), { recursive: true })
  return {
    ROOT: root as string,
    STORE: joinPath(root, 'store') as string,
    notify: vi.fn((_text: string) => Promise.resolve(true)),
    login: { explicit: null as string | null, rotated: null as string | null },
  }
})

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  PROJECT_ROOT: ROOT,
  STORE_DIR: STORE,
}))
vi.mock('../notify.js', () => ({ deliverToChannel: notify, notifyChannel: vi.fn() }))
vi.mock('../web/agent-process-config.js', () => ({
  resolveMainAgentConfigDir: () => login.explicit,
  resolveMainAgentRotatedConfigDir: () => login.rotated,
}))

import { runQuotaAlertCheck } from '../costops/quota-alert.js'
import { configDirHash } from '../web/plan-config-hash.js'

const NOW_MS = new Date('2026-09-10T12:00:00').getTime()
const NOW_SEC = Math.floor(NOW_MS / 1000)
const RESET = NOW_SEC + 3 * 86400
const WEEK = 7 * 86400
const FLEET_FILE = join(STORE, '.claude-rate-limits.json')
const STATE_FILE = join(STORE, 'quota-alert-state.json')
const PLANS_FILE = join(STORE, 'claude-plans.json')
const SNAPSHOTS = join(STORE, '.claude-rate-limits.d')

function fleet(used: number, opts: { resetsAt?: number | null; writtenAt?: number } = {}): void {
  const resetsAt = opts.resetsAt === undefined ? RESET : opts.resetsAt
  writeFileSync(FLEET_FILE, JSON.stringify({
    written_at: opts.writtenAt ?? NOW_SEC - 60,
    rate_limits: { seven_day: { used_percentage: used, ...(resetsAt !== null && { resets_at: resetsAt }) } },
  }))
}

function planDir(id: string): string {
  const dir = join(ROOT, `login-${id}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function planSnapshot(id: string, used: number, opts: { resetsAt?: number; writtenAt?: number } = {}): void {
  const dir = planDir(id)
  mkdirSync(SNAPSHOTS, { recursive: true })
  writeFileSync(join(SNAPSHOTS, `${configDirHash(dir, ROOT)}.json`), JSON.stringify({
    written_at: opts.writtenAt ?? NOW_SEC - 60,
    config_dir: dir,
    config_dir_source: 'env',
    rate_limits: { seven_day: { used_percentage: used, resets_at: opts.resetsAt ?? RESET } },
  }))
}

function registerPlans(...ids: string[]): void {
  writeFileSync(PLANS_FILE, JSON.stringify(ids.map((id) => ({
    id, label: `Plan ${id.toUpperCase()}`, configDir: planDir(id), planType: 'personal', channelsAllowed: true,
  }))))
}

const sent = (): string[] => notify.mock.calls.map((c) => c[0])

beforeEach(() => {
  for (const f of [FLEET_FILE, STATE_FILE, PLANS_FILE, SNAPSHOTS]) rmSync(f, { recursive: true, force: true })
  notify.mockReset()
  notify.mockResolvedValue(true)
  login.explicit = null
  login.rotated = null
  vi.unstubAllEnvs()
})

afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

describe('the two thresholds', () => {
  it('79.9 is silent; 80 alerts once with the name of the quota, the percent and the local reset time', async () => {
    fleet(79.9)
    expect(await runQuotaAlertCheck(NOW_MS)).toEqual({ outcome: 'not-due', percent: 79.9 })
    expect(notify).not.toHaveBeenCalled()

    fleet(80)
    expect(await runQuotaAlertCheck(NOW_MS)).toMatchObject({ outcome: 'sent', threshold: 80 })
    const when = new Date(RESET * 1000).toLocaleString('hu-HU', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    expect(sent()).toEqual([`⚠️ Heti Claude-keret: 80% elhasználva. Visszaállás: ${when}.`])

    fleet(93)
    expect(await runQuotaAlertCheck(NOW_MS)).toEqual({ outcome: 'not-due', percent: 93 })
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('99.9 is still the 80 alert and reads 99%; 100 sends its own, once', async () => {
    fleet(99.9)
    expect(await runQuotaAlertCheck(NOW_MS)).toMatchObject({ outcome: 'sent', threshold: 80 })
    expect(sent()[0]).toContain('99% elhasználva')

    fleet(100)
    expect(await runQuotaAlertCheck(NOW_MS)).toMatchObject({ outcome: 'sent', threshold: 100 })
    expect(sent()[1]).toContain('Heti Claude-keret elfogyott (100%). Visszaállás: ')
    await runQuotaAlertCheck(NOW_MS)
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it('a first reading of 100 sends only the 100 alert, and the 80 one is not owed after it', async () => {
    fleet(100)
    await runQuotaAlertCheck(NOW_MS)
    fleet(85)
    expect(await runQuotaAlertCheck(NOW_MS)).toEqual({ outcome: 'not-due', percent: 85 })
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('elfogyott')
  })
})

describe('sent means confirmed', () => {
  it.each([85, 100])('at %s%: an unconfirmed message records nothing and the next run sends it again', async (used) => {
    fleet(used)
    notify.mockResolvedValueOnce(false)
    expect(await runQuotaAlertCheck(NOW_MS)).toMatchObject({ outcome: 'undelivered' })
    expect(existsSync(STATE_FILE)).toBe(false)

    expect(await runQuotaAlertCheck(NOW_MS)).toMatchObject({ outcome: 'sent' })
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it('a damaged state file starts over instead of silencing the alert', async () => {
    writeFileSync(STATE_FILE, '{not json')
    fleet(85)
    expect(await runQuotaAlertCheck(NOW_MS)).toMatchObject({ outcome: 'sent' })
  })
})

describe('the period', () => {
  it('a reset time that moves by seconds is the same window; the next week alerts again and the old entry goes', async () => {
    fleet(85)
    await runQuotaAlertCheck(NOW_MS)
    fleet(86, { resetsAt: RESET + 30 })
    await runQuotaAlertCheck(NOW_MS)
    expect(notify).toHaveBeenCalledTimes(1)

    const laterMs = NOW_MS + WEEK * 1000
    fleet(82, { resetsAt: RESET + WEEK, writtenAt: NOW_SEC + WEEK - 60 })
    expect(await runQuotaAlertCheck(laterMs)).toMatchObject({ outcome: 'sent' })
    expect(JSON.parse(readFileSync(STATE_FILE, 'utf-8')).windows).toEqual([
      { key: 'fleet', resetsAt: RESET + WEEK, warnSentAt: laterMs },
    ])
  })
})

describe('data that cannot be trusted alerts nothing', () => {
  it.each([
    ['no file', () => {}, 'no-reading'],
    ['older than six hours', () => fleet(95, { writtenAt: NOW_SEC - 6 * 3600 - 1 }), 'stale'],
    ['a window that has ended', () => fleet(95, { resetsAt: NOW_SEC }), 'expired'],
    ['no reset time', () => fleet(95, { resetsAt: null }), 'no-reset-time'],
  ])('%s', async (_name, arrange, reason) => {
    arrange()
    expect(await runQuotaAlertCheck(NOW_MS)).toEqual({ outcome: 'skipped', reason })
    expect(notify).not.toHaveBeenCalled()
  })

  it('QUOTA_MAX_AGE_SEC narrows the freshness limit, as for the dashboard', async () => {
    vi.stubEnv('QUOTA_MAX_AGE_SEC', '30')
    fleet(95)
    expect(await runQuotaAlertCheck(NOW_MS)).toEqual({ outcome: 'skipped', reason: 'stale' })
  })

  it.each([
    ['older than six hours', { writtenAt: NOW_SEC - 7 * 3600 }, 'stale'],
    ['from the future', { writtenAt: NOW_SEC + 3600 }, 'from-the-future'],
    ['a window that has ended', { resetsAt: NOW_SEC - 1 }, 'expired'],
  ])('a per-login record %s', async (_name, opts, reason) => {
    login.explicit = planDir('a')
    planSnapshot('a', 95, opts)
    expect(await runQuotaAlertCheck(NOW_MS)).toEqual({ outcome: 'skipped', reason })
  })
})

describe('more than one subscription', () => {
  it.each([[85, 80], [100, 100]])('at %s%: the active login counts, not the last renderer, and the message names it', async (used, threshold) => {
    registerPlans('a', 'b')
    login.rotated = planDir('b')
    planSnapshot('a', 10)
    planSnapshot('b', used)
    fleet(10)

    expect(await runQuotaAlertCheck(NOW_MS)).toMatchObject({ outcome: 'sent', threshold })
    expect(sent()[0]).toContain('\nElőfizetés: Plan B')
  })

  it('MAIN_AGENT_CONFIG_DIR goes before the rotation plan', async () => {
    registerPlans('a', 'b')
    login.explicit = planDir('a')
    login.rotated = planDir('b')
    planSnapshot('a', 85)
    planSnapshot('b', 10)
    await runQuotaAlertCheck(NOW_MS)
    expect(sent()[0]).toContain('Előfizetés: Plan A')
  })

  it.each([85, 100])('at %s%: with no known active login the fleet file counts and the message says so', async (used) => {
    registerPlans('a', 'b')
    fleet(used)
    await runQuotaAlertCheck(NOW_MS)
    expect(sent()[0]).toContain('\nElőfizetés: nem azonosítható')
  })

  it('a known login with no record of its own stays silent: another login\'s numbers are not read', async () => {
    registerPlans('a', 'b')
    login.rotated = planDir('b')
    fleet(95)
    expect(await runQuotaAlertCheck(NOW_MS)).toEqual({ outcome: 'skipped', reason: 'no-reading' })
  })

  it('each subscription is told once per window, switching back and forth does not repeat it', async () => {
    registerPlans('a', 'b')
    planSnapshot('a', 85)
    planSnapshot('b', 90)
    for (const id of ['a', 'b', 'a', 'b']) {
      login.rotated = planDir(id)
      await runQuotaAlertCheck(NOW_MS)
    }
    expect(sent()).toHaveLength(2)
  })

  it('one subscription: no subscription line', async () => {
    registerPlans('a')
    fleet(85)
    await runQuotaAlertCheck(NOW_MS)
    expect(sent()[0]).not.toContain('Előfizetés')
  })
})

describe('the seeded task', () => {
  it('is a command task on the old cron that runs the check without an agent', () => {
    const seed = JSON.parse(readFileSync(join(__dirname, '..', '..', 'seed-scheduled-tasks', 'budget-plafon-monitor', 'task-config.json'), 'utf-8'))
    expect(seed).toMatchObject({
      type: 'command',
      schedule: '0 */6 * * *',
      command: "cd '{{INSTALL_DIR}}' && node_modules/.bin/tsx scripts/with-config.ts budget-alert-check",
      timeoutMs: 120000,
      failThreshold: 1,
    })
    expect(seed).not.toHaveProperty('skipIfBusy')
  })
})
