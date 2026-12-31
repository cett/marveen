// sendPromptToSession, a paste placeholder, and a scrolled input box.
//
// When the pane shows a `[Pasted text #N]` stub after the prompt was typed, the submit loop clears it with Ctrl-C and
// re-sends the prompt. Ctrl-C empties the whole box, including the hidden top of a scrolled box. Only the own fresh
// prompt's Enter and a ledger-backed requeue may act on a scrolled box, so on a scrolled box the Ctrl-C must not be
// sent: the loop gives up and the stub stays for the stuck-input recovery to decide. A box that is not scrolled keeps
// the Ctrl-C clear and re-send.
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

const IDLE_PANE = ['', RULE, `${CURSOR} `, RULE, FOOTER].join('\n')
const PLAIN_STUB_PANE = ['', RULE, `${CURSOR} [Pasted text #1 +40 lines]`, RULE, FOOTER].join('\n')
const SCROLLED_STUB_PANE = [
  '  (earlier output)',
  '',
  `${CH(0x2500, 3)} ${CH(0x2191)} 36 more ${CH(0x2500, 60)}`,
  '  [Pasted text #1 +40 lines]',
  RULE,
  FOOTER,
].join('\n')

let typed = false
let parkedPane = PLAIN_STUB_PANE
const ctrlCCount = (): number =>
  mockExecFileSync.mock.calls.filter(c => Array.isArray(c[1]) && c[1].includes('send-keys') && c[1].includes('C-c')).length

beforeEach(() => {
  mockExecFileSync.mockReset()
  __resetSessionSendLocks()
  typed = false
  mockExecFileSync.mockImplementation((_file: string, args: string[]) => {
    if (args.includes('capture-pane')) return typed ? parkedPane : IDLE_PANE
    if (args.includes('send-keys') && args.includes('-l')) typed = true
    return ''
  })
})

describe('sendPromptToSession: a paste placeholder in a scrolled box', () => {
  it('a scrolled box holding the stub gets no Ctrl-C (the whole box, hidden top included, is not emptied)', async () => {
    parkedPane = SCROLLED_STUB_PANE
    await sendPromptToSession(SESSION, PROMPT, null, { waitForIdle: false })
    expect(ctrlCCount()).toBe(0)
  }, 30_000)

  it('control: the same stub in a box that is not scrolled is cleared with Ctrl-C', async () => {
    parkedPane = PLAIN_STUB_PANE
    await sendPromptToSession(SESSION, PROMPT, null, { waitForIdle: false })
    expect(ctrlCCount()).toBeGreaterThan(0)
  }, 30_000)
})
