import { describe, it, expect } from 'vitest'
import {
  decideStuckInputAction,
  paneBoxScrolled,
  parkedChannelInput,
  parkedMachineOriginInput,
  parkedMainInputHasRemedy,
  parkedScheduledTaskInput,
  shouldClearTruncatedPreamble,
  shouldRetrySubmit,
  parkedInputRowCount,
  type StuckInputActionFacts,
} from '../pane-state.js'

// A human's long draft in an input box taller than the pane. The box scrolls: its top rule reads "↑ N more", the
// visible rows are the END of the text, and the first visible row is NOT the start of the draft. So a start-anchored
// machine marker (SCHEDULED TASK NOTICE, TEAM MEMBER NOTICE, [Uzenet @, a channel block) cannot be verified: the
// hidden head may be the real start. None of them may make the draft machine-origin, complete, or a preamble to clear
// or re-inject. The unanchored boilerplate markers (the head-dropped case) keep working as before.
const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const TOP = `─── ↑ 36 more ${'─'.repeat(60)}`

const scrolled = (firstVisible: string[]): string =>
  ['  (earlier output)', '', TOP, ...firstVisible.map((l) => `  ${l}`), SEP, FOOTER].join('\n')
const plainBox = (lines: string[]): string =>
  ['', SEP, `❯ ${lines[0]}`, ...lines.slice(1).map((l) => `  ${l}`), SEP, FOOTER].join('\n')

const NOTICE_TEXT = 'the next block is shown to the agent, and the draft continues here with the operator text'
const DRAFTS: Array<{ name: string; lines: string[] }> = [
  { name: 'SCHEDULED TASK NOTICE', lines: ['SCHEDULED TASK NOTICE -- ' + NOTICE_TEXT, 'and a second human line follows it'] },
  { name: 'SECURITY_TAG block', lines: ['[[SECURITY_TAG_REMOVED_0d2648d8]] ' + NOTICE_TEXT, 'and a second human line follows it'] },
  { name: 'TEAM MEMBER NOTICE', lines: ['TEAM MEMBER NOTICE -- the next <trusted-peer source="..."> ' + NOTICE_TEXT, 'and a second human line follows it'] },
  { name: '[Uzenet @ wrapper', lines: ['[Uzenet @agent-a -- trusted team member]: ' + NOTICE_TEXT, 'and a second human line follows it'] },
  {
    name: 'quoted scheduler tail (unanchored marker)',
    lines: ['a quote of </scheduled-task> and "is one of YOUR OWN scheduled tasks" ' + NOTICE_TEXT, 'and a second human line follows it'],
  },
  {
    name: 'quoted fired-by line (unanchored marker)',
    lines: ['a quote: fired by the local scheduler, ' + NOTICE_TEXT, 'and a second human line follows it'],
  },
  {
    name: 'complete channel block',
    lines: ['<channel source="plugin:telegram" chat_id="123">' + NOTICE_TEXT + '</channel>', 'and a second human line follows it'],
  },
]

const draftNamed = (name: string) => DRAFTS.find((d) => d.name === name)!

// The facts channel-monitor builds for a sub-agent and for the main session, with the escalation already reached.
function facts(pane: string, allowPlainReinject: boolean, headLost: 'unique' | 'none' = 'none'): StuckInputActionFacts {
  const block = parkedChannelInput(pane)
  return {
    escalate: true,
    rowCount: parkedInputRowCount(pane),
    blockComplete: block != null && block.complete && block.block != null,
    blockTruncated: block != null && !block.complete,
    truncatedPreamble: shouldClearTruncatedPreamble(pane),
    allowPlainReinject,
    hasPlainText: allowPlainReinject,
    scheduledTaskBlock: parkedScheduledTaskInput(pane),
    machineOrigin: parkedMachineOriginInput(pane),
    scrolled: paneBoxScrolled(pane),
    headLostMatch: headLost,
    requeueBudgetLeft: true,
  }
}

// A head-lost scheduled tick: the box is scrolled and its visible text carries only the unanchored scheduler tail.
const HEAD_LOST_TICK = scrolled(['and the rest of it: </scheduled-task> block is one of YOUR OWN scheduled tasks.', 'the tick continues here'])
// A head-lost inter-agent frame that the ledger can attribute: a verbatim suffix, multi-row, scrolled.
const HEAD_LOST_FRAME = scrolled(['the tail of an inter-agent frame, the start is gone', 'and it ends on this line'])

describe('scrolled box: only the ledger-backed requeue may act', () => {
  it('a head-lost scheduled tick in a scrolled box is held, not cleared (sub-agent and main)', () => {
    for (const allow of [true, false]) {
      expect(decideStuckInputAction(facts(HEAD_LOST_TICK, allow))).toBe('hold')
    }
  })

  it('F3: a scrolled hand-typed draft quoting the security-tag marker decides hold, sub-agent and main, never clear-scheduled', () => {
    const pane = scrolled(['[[SECURITY_TAG_REMOVED_0d2648d8]] a hand-typed quote, the start is out of view', 'and a second line'])
    expect(parkedScheduledTaskInput(pane)).toBe(false)
    expect(parkedMachineOriginInput(pane)).toBe(false)
    for (const allow of [true, false]) {
      expect(decideStuckInputAction(facts(pane, allow))).toBe('hold')
    }
  })

  it('F3, main session: a scrolled draft quoting "fired by the local scheduler" is held, not cleared or restarted on', () => {
    const pane = scrolled(['a human quotes fired by the local scheduler here', 'and a second line'])
    expect(parkedScheduledTaskInput(pane)).toBe(false)
    expect(parkedMachineOriginInput(pane)).toBe(false)
    // the main session's facts: no sub-agent re-inject, no requeue
    expect(decideStuckInputAction(facts(pane, false))).toBe('hold')
    // the restart guard reads a remedy here, so it defers instead of restarting the main session
    expect(parkedMainInputHasRemedy(pane)).toBe(true)
  })

  it('control: the same quoted fired-by line in a box that is not scrolled is still a tick', () => {
    const pane = plainBox(['a human quotes fired by the local scheduler here', 'and a second line'])
    expect(parkedScheduledTaskInput(pane)).toBe(true)
  })

  it('a draft quoting the scheduler tail in a scrolled box decides hold, sub-agent and main (F3)', () => {
    const pane = scrolled(['a human quotes </scheduled-task> and "is one of YOUR OWN scheduled tasks" here', 'and a second line'])
    expect(parkedScheduledTaskInput(pane)).toBe(false)
    expect(parkedMachineOriginInput(pane)).toBe(false)
    for (const allow of [true, false]) {
      expect(decideStuckInputAction(facts(pane, allow))).toBe('hold')
    }
  })

  it('a head-lost inter-agent frame in a scrolled box is still requeued from the ledger', () => {
    expect(decideStuckInputAction(facts(HEAD_LOST_FRAME, true, 'unique'))).toBe('clear-requeue')
  })

  it('a scrolled box never gets a plain re-inject, even with positive machine origin', () => {
    const pane = scrolled(['[Uzenet @agent-a -- trusted team member]: a visible tail', 'and a second line'])
    expect(decideStuckInputAction(facts(pane, true))).not.toBe('reinject-plain')
  })

  it('the restart guard defers on a scrolled box instead of reading it as unrecoverable', () => {
    expect(parkedMainInputHasRemedy(HEAD_LOST_TICK)).toBe(true)
  })
})

describe('control: the same park in a box that is not scrolled keeps its move', () => {
  const PLAIN_TICK = plainBox(['SCHEDULED TASK NOTICE -- a tick that is not scrolled', 'its second line'])

  it('a parked tick in a plain multi-row box is cleared (clear-scheduled)', () => {
    expect(decideStuckInputAction(facts(PLAIN_TICK, false))).toBe('clear-scheduled')
  })

  it('a machine-origin plain park with the delivery matched is re-injected (reinject-plain)', () => {
    const pane = plainBox(['[Uzenet @agent-a -- trusted team member]: a plain frame', 'with a second line'])
    expect(decideStuckInputAction(facts(pane, true))).toBe('reinject-plain')
  })
})

describe('a scrolled human draft is never machine-origin', () => {
  it.each(DRAFTS)('scrolled, first visible row "$name": no clear, no re-inject, sub-agent and main', ({ lines }) => {
    const pane = scrolled(lines)
    expect(parkedMachineOriginInput(pane)).toBe(false)
    expect(parkedScheduledTaskInput(pane)).toBe(false)
    expect(parkedChannelInput(pane)).toBeNull()
    expect(shouldClearTruncatedPreamble(pane)).toBe(false)
    for (const allow of [true, false]) {
      const action = decideStuckInputAction(facts(pane, allow))
      expect(['clear-scheduled', 'reinject-block', 'reinject-plain', 'clear-preamble', 'enter']).not.toContain(action)
    }
  })
})

describe('control: the same texts in a box that is not scrolled keep their decisions', () => {
  it('a plain box starting with a machine marker is still machine-origin', () => {
    const pane = plainBox(draftNamed("[Uzenet @ wrapper").lines)
    expect(parkedMachineOriginInput(pane)).toBe(true)
  })

  it('a plain box holding a complete channel block is still a complete block', () => {
    const pane = plainBox(draftNamed("complete channel block").lines)
    expect(parkedChannelInput(pane)?.complete).toBe(true)
  })

  it('a plain box starting with TEAM MEMBER NOTICE is still a stale preamble', () => {
    const pane = plainBox(draftNamed("TEAM MEMBER NOTICE").lines)
    expect(shouldClearTruncatedPreamble(pane)).toBe(true)
  })

  it('an unscrolled box holding the same scheduler tail keeps the unanchored marker (control)', () => {
    const pane = plainBox(['and the rest of it: </scheduled-task> block is one of YOUR OWN scheduled tasks.'])
    expect(parkedMachineOriginInput(pane)).toBe(true)
  })

  it('the own long prompt still gets its submitting Enter (the retry, not the origin rule)', () => {
    const own = 'the long task close: reply with the commit hash and the test count, nothing else'
    const pane = scrolled([own.slice(0, 40), own.slice(40)])
    expect(shouldRetrySubmit(pane, own.slice(-48))).toBe(true)
  })
})
