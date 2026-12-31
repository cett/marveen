import { describe, it, expect } from 'vitest'
import { isScheduledPromptStuck, decideScheduledResubmitAction } from '../web/schedule-runner.js'

const MARKER = '[Utemezett feladat: deli-kutatas]'

// The measured field case: the prompt was SUBMITTED and the session was
// actively working on it. The marker is visible in the transcript echo,
// the pane is busy, and the input box is empty. The old busy-blind check
// judged this stuck and pressed keystrokes into a working session.
const WORKING_PANE = `
  ${MARKER}
  Vegezd el a deli kutatast a szokasos forrasokbol.
  ✻ Baking… (12s · esc to interrupt)
─────────────────────────────────────────────
❯
─────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`

// The genuine swallowed-Enter case the ladder exists for: OUR prompt text is
// parked IN the input box (marker at/after the last ❯), session idle.
const PARKED_PANE = `
  Previous turn output above.
─────────────────────────────────────────────
❯ ${MARKER} Vegezd el a deli kutatast.
─────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`

// Input-pollution scenario (the harm class SCHEDDUP1 is really about): some
// OTHER message parked in the input box while our submitted prompt's echo is
// still on screen above. A bare Enter here would submit a message nobody
// meant to send. The marker is NOT in the input region -> no keystroke.
const OTHER_PARKED_PANE = `
  ${MARKER}
  Vegezd el a deli kutatast a szokasos forrasokbol.
─────────────────────────────────────────────
❯ [Uzenet @marveen-tol]: fontos kerdes, ne kuldd el veletlenul
─────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`

// A long prompt as typed, and the box shapes the marker search alone cannot read.
const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const FILLER = Array.from({ length: 80 }, (_, i) => `filler${i}`).join(' ')
const TYPED = `SCHEDULED TASK NOTICE -- wrapper words.\n${MARKER} <scheduled-task> ${FILLER} </scheduled-task>`
const FLAT = TYPED.replace(/\n/g, ' ')

function rowsOf(text: string, width = 70): string[] {
  const rows: string[] = []
  for (let i = 0; i < text.length; i += width) rows.push(text.slice(i, i + width))
  return rows
}
/** A box that shows its start: the prompt sign on the first row. */
function openBox(text: string): string {
  const [first, ...rest] = rowsOf(text)
  return ['', SEP, `❯ ${first}`, ...rest.map((r) => `  ${r}`), SEP, FOOTER].join('\n')
}
/** A box scrolled out of view: the top rule counts the hidden rows and no prompt sign is left. */
function scrolledBox(rows: string[], footer = FOOTER): string {
  return ['', `─── ↑ 12 more ${'─'.repeat(60)}`, ...rows.map((r) => `  ${r}`), SEP, footer].join('\n')
}
const TAIL_ROWS = rowsOf(FLAT.slice(-280))

describe('isScheduledPromptStuck: a long prompt that wraps or scrolls the box', () => {
  // The marker is cut in two by the wrap: the first row ends inside it.
  const SPLIT = openBox(`SCHEDULED TASK NOTICE -- wrapper words. ${MARKER} <scheduled-task>`.slice(0, 200))
    .replace(MARKER, `${MARKER.slice(0, 12)}\n  ${MARKER.slice(12)}`)

  it('finds a marker the wrap split, but only with the typed prompt to compare', () => {
    expect(SPLIT).not.toContain(MARKER)
    expect(isScheduledPromptStuck(SPLIT, MARKER, TYPED)).toBe(true)
    expect(isScheduledPromptStuck(SPLIT, MARKER)).toBe(false)
  })

  it('does not take a draft that quotes a split marker for its own prompt', () => {
    const draft = SPLIT.replace('wrapper words.', 'why did this')
    expect(isScheduledPromptStuck(draft, MARKER, TYPED)).toBe(false)
  })

  it('finds a scrolled box that shows the end of the typed prompt', () => {
    expect(isScheduledPromptStuck(scrolledBox(TAIL_ROWS), MARKER, TYPED)).toBe(true)
    expect(isScheduledPromptStuck(scrolledBox(TAIL_ROWS), MARKER)).toBe(false)
  })

  it('one character of somebody else in a scrolled box breaks the match', () => {
    const typedInto = [...TAIL_ROWS.slice(0, -1), `${TAIL_ROWS.at(-1)}x`]
    expect(isScheduledPromptStuck(scrolledBox(typedInto), MARKER, TYPED)).toBe(false)
    expect(isScheduledPromptStuck(scrolledBox([`x${TAIL_ROWS[0]}`, ...TAIL_ROWS.slice(1)]), MARKER, TYPED)).toBe(false)
  })

  it('a short visible end is not enough', () => {
    expect(isScheduledPromptStuck(scrolledBox([FLAT.slice(-60)]), MARKER, TYPED)).toBe(false)
  })

  it('never trusts a marker quoted in a scrolled box', () => {
    const quoting = scrolledBox(['notes of my own', `❯ ${MARKER} pasted to ask about it`])
    expect(isScheduledPromptStuck(quoting, MARKER, TYPED)).toBe(false)
    expect(isScheduledPromptStuck(quoting, MARKER)).toBe(false)
  })

  it('a running turn is never stuck, scrolled box or not', () => {
    const busy = scrolledBox(TAIL_ROWS, `${FOOTER} · esc to interrupt`)
    expect(isScheduledPromptStuck(busy, MARKER, TYPED)).toBe(false)
  })
})

describe('isScheduledPromptStuck (SCHEDDUP1 invariants)', () => {
  // INVARIANT 1: a busy pane is NEVER stuck. If this test starts failing
  // because the busy exclusion was "simplified" away, the recovery ladder is
  // back to pressing keystrokes into working sessions -- do not remove the
  // guard, fix the detector.
  it('busy pane is never stuck, even with the marker on screen', () => {
    expect(isScheduledPromptStuck(WORKING_PANE, MARKER)).toBe(false)
  })

  // INVARIANT 2: the marker must be IN the input region (at/after the last
  // prompt box), not merely anywhere in the pane. Scrollback echo of a
  // submitted prompt is the running/finished case, not the parked case.
  it('marker only in scrollback is not stuck', () => {
    const idleEcho = WORKING_PANE.replace('✻ Baking… (12s · esc to interrupt)\n', '')
    expect(isScheduledPromptStuck(idleEcho, MARKER)).toBe(false)
  })

  // INVARIANT 3 -- the bare-Enter safety argument: an UNRELATED parked
  // message never triggers the ladder, so the ladder's Enter can only ever
  // submit our own scheduled prompt.
  it('an unrelated parked message never counts as stuck', () => {
    expect(isScheduledPromptStuck(OTHER_PARKED_PANE, MARKER)).toBe(false)
  })

  it('detects the genuine parked-own-prompt case', () => {
    expect(isScheduledPromptStuck(PARKED_PANE, MARKER)).toBe(true)
  })

  it('null and empty panes are not stuck', () => {
    expect(isScheduledPromptStuck(null, MARKER)).toBe(false)
    expect(isScheduledPromptStuck('', MARKER)).toBe(false)
    expect(isScheduledPromptStuck('   \n  ', MARKER)).toBe(false)
  })

  it('a pane with no prompt box is not stuck', () => {
    expect(isScheduledPromptStuck(`  ${MARKER}\n  some output`, MARKER)).toBe(false)
  })
})

describe('decideScheduledResubmitAction ladder (unchanged semantics)', () => {
  it('not stuck -> none at any attempt', () => {
    for (const a of [0, 1, 2, 5, 6, 10]) expect(decideScheduledResubmitAction(a, false)).toBe('none')
  })
  it('escalates enter -> reinject -> giveup', () => {
    expect(decideScheduledResubmitAction(0, true)).toBe('enter')
    expect(decideScheduledResubmitAction(1, true)).toBe('enter')
    expect(decideScheduledResubmitAction(2, true)).toBe('reinject')
    expect(decideScheduledResubmitAction(5, true)).toBe('reinject')
    expect(decideScheduledResubmitAction(6, true)).toBe('giveup')
  })
})
