import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  appServiceLabel,
  launchdStatusPattern,
  systemdStatusUnits,
} from '../config.js'

describe('appServiceLabel derives the standalone-installer service label from SERVICE_ID', () => {
  it('default install keeps the marveen-derived app label (byte-identical to the pre-change literal minus the legacy name)', () => {
    expect(appServiceLabel('marveen')).toBe('com.marveen.app')
  })

  it('a branded install names the app service after the brand slug', () => {
    expect(appServiceLabel('acme')).toBe('com.acme.app')
  })
})

describe('launchdStatusPattern matches every install shape (fixes the status false-negative)', () => {
  const re = new RegExp(launchdStatusPattern('marveen'))

  it('matches the standalone-installer app unit', () => {
    expect(re.test('com.marveen.app')).toBe(true)
  })

  it('matches the install-macos.sh dashboard unit -- the exact bug the old "grep claudeclaw" check missed', () => {
    expect(re.test('com.marveen.dashboard')).toBe(true)
  })

  it('a unit of another id does not count, the pre-rename app unit included', () => {
    expect(re.test('com.claudeclaw.app')).toBe(false)
  })

  it('does NOT count an ancillary com.<id>.* helper as the dashboard running', () => {
    // Regression guard for a real host: the broad "com.marveen." prefix wrongly
    // matched com.marveen.telegram-progress-watchdog and reported the dashboard
    // as running when it was not.
    expect(re.test('com.marveen.telegram-progress-watchdog')).toBe(false)
    expect(re.test('com.marveen.channels')).toBe(false)
    expect(re.test('com.marveen.channel-coordinator')).toBe(false)
  })

  it('is right-anchored: a longer segment that merely starts with app/dashboard does not match', () => {
    // Guards the boundary the comment claims: without the trailing `$` these
    // would false-positive.
    expect(re.test('com.marveen.dashboard-helper')).toBe(false)
    expect(re.test('com.marveen.appliance')).toBe(false)
    expect(re.test('com.marveen.app.helper')).toBe(false)
    expect(re.test('com.marveen.dashboardx')).toBe(false)
  })

  it('does not match an unrelated service or a prefix without the specific suffix', () => {
    expect(re.test('com.apple.somethingd')).toBe(false)
    expect(re.test('com.othertool.dashboard')).toBe(false)
    expect(re.test('com.marveenistnoise')).toBe(false)
  })

  it('a branded install matches its own dashboard/app only', () => {
    const reAcme = new RegExp(launchdStatusPattern('acme'))
    expect(reAcme.test('com.acme.dashboard')).toBe(true)
    expect(reAcme.test('com.acme.app')).toBe(true)
    expect(reAcme.test('com.claudeclaw.app')).toBe(false)
    expect(reAcme.test('com.marveen.dashboard')).toBe(false)
  })

  // The status command feeds the same string to `grep -E`, whose dialect is not the JS one.
  it('selects the same lines under grep -E', () => {
    const lines = ['1\t0\tcom.acme.dashboard', '2\t0\tcom.acme.app', '3\t0\tcom.acme.channels', '4\t0\tcom.claudeclaw.app']
    const r = spawnSync('grep', ['-E', launchdStatusPattern('acme')], { input: lines.join('\n') + '\n', encoding: 'utf-8' })
    expect(r.stdout).toBe(`${lines[0]}\n${lines[1]}\n`)
  })
})

describe('systemdStatusUnits probes the installer unit first, then the standalone one', () => {
  it('lists exactly the two units of the id', () => {
    expect(systemdStatusUnits('acme')).toEqual(['acme-dashboard', 'acme'])
  })
})
