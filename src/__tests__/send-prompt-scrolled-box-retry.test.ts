// sendPromptToSession and a long prompt in a scrolled input box.
//
// A prompt longer than the pane's input box scrolls the box: the pane then shows only the END of the parked text under a
// "↑ N more" rule. The submit retry must look for that end, not the head (the head is not on the pane). A retry that
// finds the parked text sends another Enter; a retry that looks for the head finds nothing and sends none.
//
// tmux is faked at node:child_process level (the session module and the pane detectors are the real ones), so the
// tests see exactly the argv the module would hand to tmux. The pane is idle until the prompt text is typed, then it is
// the scrolled box.

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockExecFileSync = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFileSync: mockExecFileSync }
})

import { sendPromptToSession } from '../web/agent-process-session.js'
import { __resetSessionSendLocks } from '../web/session-send-lock.js'

const CH = (code: number, n = 1): string => String.fromCharCode(code).repeat(n)
const RULE = CH(0x2500, 80)
const CURSOR = CH(0x276f)
const DOT = CH(0x00b7)

const IDLE_PANE = ['', RULE, `${CURSOR} `, RULE, `  ${CH(0x23f5, 2)} bypass permissions on (shift+tab to cycle)`].join('\n')

const SESSION = 'agent-a'
const PROMPT =
  '[Uzenet @agent-b-tol -- trusted team member]: <trusted-peer source="agent:agent-b"> ' +
  'the cycle-043 BACKEND close: reply with the commit hash and the test count, nothing else'
const TAIL = PROMPT.slice(-48)

// The scrolled box: the top rule says 36 rows are hidden above, the visible rows are the end of the prompt.
const SCROLLED_PANE = [
  '  (earlier output)',
  '',
  `${CH(0x2500, 3)} ${CH(0x2191)} 36 more ${CH(0x2500, 60)}`,
  `  ${TAIL.slice(0, 20)}`,
  `  ${TAIL.slice(20)}`,
  RULE,
  `  ${CH(0x23f5, 2)} bypass permissions on (shift+tab to cycle)`,
].join('\n')

let typed = false
let parkedPane = SCROLLED_PANE
const sentKeys = (): string[][] =>
  mockExecFileSync.mock.calls.map(c => c[1] as string[]).filter(args => args.includes('send-keys'))
const enterCount = (): number => sentKeys().filter(a => a[a.length - 1] === 'Enter').length

beforeEach(() => {
  mockExecFileSync.mockReset()
  __resetSessionSendLocks()
  typed = false
  parkedPane = SCROLLED_PANE
  mockExecFileSync.mockImplementation((_file: string, args: string[]) => {
    if (args.includes('capture-pane')) return typed ? parkedPane : IDLE_PANE
    if (args.includes('send-keys') && args.includes('-l')) typed = true
    return ''
  })
})

describe('sendPromptToSession: a long prompt in a scrolled input box', () => {
  it('the retry finds the end of the parked prompt and sends another Enter', async () => {
    expect(await sendPromptToSession(SESSION, PROMPT, null)).toBe('sent')
    // one Enter with the initial submit, and at least one more from the retry on the scrolled box
    expect(enterCount()).toBeGreaterThanOrEqual(2)
  })

  it('a short prompt, parked whole in a normal box, is retried the same way', async () => {
    const short = 'ack the cycle-043 close, nothing else'
    parkedPane = ['', RULE, `${CURSOR} ${short}`, RULE, `  ${CH(0x23f5, 2)} bypass permissions on (shift+tab to cycle)`].join('\n')
    expect(await sendPromptToSession(SESSION, short, null)).toBe('sent')
    expect(enterCount()).toBeGreaterThanOrEqual(2)
  })
})
