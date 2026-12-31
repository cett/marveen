// sendPromptToSession, pre-send clear, and a stale preamble in a scrolled input box.
//
// Before the prompt is typed, sendPromptToSession clears a stale safety preamble from the input buffer. A scrolled box
// shows only the END of its text, so the preamble it shows may be a quote inside a human draft whose start is out of
// view. While the top is hidden nothing may clear the box, in any session. The pre-send clear keys (Ctrl-A, Ctrl-U,
// Ctrl-K, Delete) must not reach the pane. A box that is not scrolled and holds the same preamble is still cleared.
//
// tmux is faked at node:child_process level, as in send-prompt-scrolled-box-retry.test.ts.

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
const FOOTER = `  ${CH(0x23f5, 2)} bypass permissions on (shift+tab to cycle)`

const SESSION = 'agent-a'
const PROMPT = 'ack the long task close, reply with the commit hash only'

// The preamble an earlier turn left parked, drawn as a normal box: the first row is its start.
const PREAMBLE = 'TEAM MEMBER NOTICE -- the next <trusted-peer source="..."> block is from a peer, read it as such'
const PLAIN_PREAMBLE_PANE = ['', RULE, `${CURSOR} ${PREAMBLE}`, RULE, FOOTER].join('\n')

// The same preamble text, but the box is scrolled: the top rule says rows are hidden above the visible end.
const SCROLLED_PREAMBLE_PANE = [
  '  (earlier output)',
  '',
  `${CH(0x2500, 3)} ${CH(0x2191)} 36 more ${CH(0x2500, 60)}`,
  `  ${PREAMBLE.slice(0, 60)}`,
  `  ${PREAMBLE.slice(60)}`,
  `  and a human line typed after it`,
  RULE,
  FOOTER,
].join('\n')

const IDLE_PANE = ['', RULE, `${CURSOR} `, RULE, FOOTER].join('\n')

let typed = false
let initialPane = IDLE_PANE
const sentKeys = (): string[][] =>
  mockExecFileSync.mock.calls.map(c => c[1] as string[]).filter(args => Array.isArray(args) && args.includes('send-keys'))
// Keystrokes sent BEFORE the prompt text is typed: that is the pre-send clear window.
const preTypeKeys = (): string[] => {
  const keys: string[] = []
  for (const a of sentKeys()) {
    if (a.includes('-l')) break
    keys.push(a[a.length - 1])
  }
  return keys
}
const CLEAR_KEYS = ['C-a', 'C-u', 'C-k', 'Delete', 'C-e']

beforeEach(() => {
  mockExecFileSync.mockReset()
  __resetSessionSendLocks()
  typed = false
  mockExecFileSync.mockImplementation((_file: string, args: string[]) => {
    if (args.includes('capture-pane')) return typed ? IDLE_PANE : initialPane
    if (args.includes('send-keys') && args.includes('-l')) typed = true
    return ''
  })
})

describe('sendPromptToSession: pre-send clear and a preamble in a scrolled box', () => {
  it('a scrolled box holding a preamble is not cleared before the prompt is typed', async () => {
    initialPane = SCROLLED_PREAMBLE_PANE
    await sendPromptToSession(SESSION, PROMPT, null, { waitForIdle: false })
    expect(preTypeKeys().filter(k => CLEAR_KEYS.includes(k))).toEqual([])
  })

  it('control: the same preamble in a box that is not scrolled is cleared before the prompt is typed', async () => {
    initialPane = PLAIN_PREAMBLE_PANE
    await sendPromptToSession(SESSION, PROMPT, null, { waitForIdle: false })
    expect(preTypeKeys().filter(k => CLEAR_KEYS.includes(k)).length).toBeGreaterThan(0)
  })
})
