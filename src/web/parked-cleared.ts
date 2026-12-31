// A scheduled prompt that stayed parked in an input box and was then CLEARED never ran. The two paths that clear a
// parked box (the stuck-input monitor and the stale-parked-input janitor) report the removed text here, and the schedule
// runner, which knows what it typed, puts the run back in its retry queue.
//
// This module holds only the hand-over and the pure matching rule, so the clearing paths need no import of the runner.

import { logger } from '../logger.js'

/** How long a visible tail has to be before it alone identifies a prompt whose head (with the marker) is gone. */
export const PARKED_SUFFIX_MIN_CHARS = 120

// Terminal wrapping splits words and drops or adds spaces, so both sides are compared with every whitespace removed.
function squash(text: string): string {
  return text.replace(/\s+/g, '')
}

/**
 * Pure: is the box content a long enough literal END of the typed prompt? This is all a scrolled box (start out of view)
 * can prove. One character of anybody else's breaks the match.
 */
export function isTypedTail(boxText: string, typed: string): boolean {
  const box = squash(boxText)
  return box.length >= PARKED_SUFFIX_MIN_CHARS && squash(typed).endsWith(box)
}

/**
 * Pure: does the box hold nothing but a part of the typed prompt that identifies it (the task marker, or a long end)? A
 * draft that merely quotes the marker has text of its own around it, so it is not a part of the typed prompt.
 */
export function isTypedFragment(boxText: string, typed: string, marker: string): boolean {
  const box = squash(boxText)
  if (box === '' || !squash(typed).includes(box)) return false
  return box.includes(squash(marker)) || isTypedTail(boxText, typed)
}

/** Pure: is the whole typed prompt in the box (possibly among other text)? */
export function holdsWholePrompt(boxText: string, typed: string): boolean {
  const prompt = squash(typed)
  return prompt !== '' && squash(boxText).includes(prompt)
}

/** Pure: was the cleared box content the prompt we typed, whole or an identifying part of it? */
export function isClearedPrompt(cleared: string, typed: string, marker: string): boolean {
  if (squash(typed) === '') return false
  return holdsWholePrompt(cleared, typed) || isTypedFragment(cleared, typed, marker)
}

export type ParkedClearedHandler = (session: string, host: string | null, clearedText: string) => Promise<unknown>

let handler: ParkedClearedHandler | null = null

export function setParkedClearedHandler(next: ParkedClearedHandler | null): void {
  handler = next
}

/** Report a box that is verified empty again. Never throws: the clearing path must not fail on the bookkeeping. */
export async function notifyParkedCleared(session: string, host: string | null, clearedText: string): Promise<void> {
  if (!handler) return
  try {
    await handler(session, host, clearedText)
  } catch (err) {
    logger.warn({ err, session }, 'parked-cleared: re-queueing the cleared scheduled prompt failed')
  }
}
