import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'

// clearStaleParkedInput on a sub-agent whose input box is scrolled out of view ("↑ N more" on its top rule).
// The clear keys (C-u, C-k, Delete) reach only the visible rows, so a clear would strip a fragment and leave the rest
// parked. The box is left alone: no keystroke goes to the pane, the call returns false (the caller falls back to a bare
// Enter), and the failed attempt is counted. A box that is not scrolled is still cleared (control case).
//
// capturePane (-p) and captureParkedInputView (-e) go through node:child_process execFileSync; the mock answers a
// 'capture-pane' call with the pane under test.

const h = vi.hoisted(() => {
  const SEP = '─'.repeat(80)
  const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
  const TAIL = 'the cycle-043 close: reply with the commit hash and the test count, nothing else'
  const PLAIN = ['', SEP, '❯ parked line', SEP, FOOTER].join('\n')
  const SCROLLED = [
    '  (earlier output)',
    '',
    `─── ↑ 36 more ${'─'.repeat(60)}`,
    `  ${TAIL.slice(0, 40)}`,
    `  ${TAIL.slice(40)}`,
    SEP,
    FOOTER,
  ].join('\n')
  return { PLAIN, SCROLLED, pane: PLAIN, calls: [] as string[][] }
})

vi.mock('node:child_process', async (orig) => ({
  ...(await orig() as object),
  execFileSync: vi.fn((_file: string, args?: string[]) => {
    if (Array.isArray(args)) {
      h.calls.push(args)
      if (args.includes('capture-pane')) return h.pane
    }
    return ''
  }),
}))
vi.mock('../notify.js', () => ({ notifyChannel: vi.fn(async () => {}), notifyTelegram: vi.fn(async () => {}) }))

import { clearStaleParkedInput } from '../web/agent-process-session.js'

const SESSION = 'agent-a' // a sub-agent session, not the main channels session

const sendKeystrokes = (): string[][] => h.calls.filter(a => a.includes('send-keys'))

beforeEach(() => {
  h.calls.length = 0
  h.pane = h.PLAIN
})

describe('clearStaleParkedInput on a scrolled sub-agent box', () => {
  it('does not clear a box scrolled out of view: no keystroke, returns false', async () => {
    h.pane = h.SCROLLED
    expect(await clearStaleParkedInput(SESSION, null)).toBe(false)
    expect(sendKeystrokes()).toEqual([]) // in particular no C-u, no C-k, no Delete
  }, 20_000)

  it('control: a box that is not scrolled is still cleared (the keys go out)', async () => {
    h.pane = h.PLAIN
    await clearStaleParkedInput(SESSION, null)
    expect(sendKeystrokes().some(a => a.includes('C-u') || a.includes('C-k') || a.includes('Delete'))).toBe(true)
  }, 20_000)
})
