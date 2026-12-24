// The alerting threshold of the scheduled-task retry queue is read on every call: a stored value applies without a restart,
// the order is stored or .env > process environment > one-hour default, and nothing goes below the one-minute floor.
// Neutral fixtures only (plain millisecond values).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const stored = vi.hoisted(() => ({ values: {} as Record<string, string | undefined> }))
vi.mock('../settings-store.js', () => ({
  getConfiguredSettingValue: (key: string) => stored.values[key],
}))

import { alertThresholdMs, shouldSendAlert, toPendingRetryView, ALERT_THRESHOLD_DEFAULT_MS, ALERT_THRESHOLD_FLOOR_MS } from '../pending-retries.js'

const savedEnv = process.env['ALERT_THRESHOLD_MS']

beforeEach(() => {
  stored.values = {}
  delete process.env['ALERT_THRESHOLD_MS']
})

afterEach(() => {
  if (savedEnv === undefined) delete process.env['ALERT_THRESHOLD_MS']
  else process.env['ALERT_THRESHOLD_MS'] = savedEnv
})

describe('alertThresholdMs', () => {
  it('the one-hour default when neither the stored value, .env nor the process environment sets it', () => {
    expect(alertThresholdMs()).toBe(ALERT_THRESHOLD_DEFAULT_MS)
    expect(ALERT_THRESHOLD_DEFAULT_MS).toBe(3_600_000)
  })

  it('a stored value applies at the next call, with no restart in between', () => {
    stored.values['ALERT_THRESHOLD_MS'] = '120000'
    expect(alertThresholdMs()).toBe(120_000)
    stored.values['ALERT_THRESHOLD_MS'] = '300000'
    expect(alertThresholdMs()).toBe(300_000)
  })

  it('the process environment is the next layer, after the stored and .env value', () => {
    process.env['ALERT_THRESHOLD_MS'] = '90000'
    expect(alertThresholdMs()).toBe(90_000)
    stored.values['ALERT_THRESHOLD_MS'] = '240000'
    expect(alertThresholdMs()).toBe(240_000)
  })

  it('below the floor the threshold is raised to the floor, never lower', () => {
    stored.values['ALERT_THRESHOLD_MS'] = '5000'
    expect(alertThresholdMs()).toBe(ALERT_THRESHOLD_FLOOR_MS)
    stored.values['ALERT_THRESHOLD_MS'] = '1'
    expect(alertThresholdMs()).toBe(ALERT_THRESHOLD_FLOOR_MS)
  })

  it.each([['0'], ['abc'], [''], ['-5']])('a value that is not a positive number (%s) gives the default', (raw) => {
    stored.values['ALERT_THRESHOLD_MS'] = raw
    expect(alertThresholdMs()).toBe(ALERT_THRESHOLD_DEFAULT_MS)
  })
})

describe('the decision follows the live threshold', () => {
  const first = 1_000_000

  it('shouldSendAlert without an explicit threshold reads the current value', () => {
    stored.values['ALERT_THRESHOLD_MS'] = '120000'
    expect(shouldSendAlert(first + 100_000, first, null)).toBe(false)
    stored.values['ALERT_THRESHOLD_MS'] = '60000'
    expect(shouldSendAlert(first + 100_000, first, null)).toBe(true)
  })

  it('the view of a pending row flags the alert when the current threshold is passed', () => {
    const row = {
      id: 1, task_name: 'task-a', agent_name: 'agent-a', first_attempt: first, last_attempt: first,
      attempt_count: 2, last_reason: null, alert_sent_at: null,
    }
    stored.values['ALERT_THRESHOLD_MS'] = '600000'
    expect(toPendingRetryView(row, first + 100_000).alertDue).toBe(false)
    stored.values['ALERT_THRESHOLD_MS'] = '60000'
    expect(toPendingRetryView(row, first + 100_000).alertDue).toBe(true)
  })
})
