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
 * Pure: is the box content a long enough literal END of the typed prompt? One character of anybody else's breaks the
 * match. An end alone does NOT prove that the run never started: its head, with the task in it, may have been submitted.
 */
export function isTypedTail(boxText: string, typed: string): boolean {
  const box = squash(boxText)
  return box.length >= PARKED_SUFFIX_MIN_CHARS && squash(typed).endsWith(box)
}

/**
 * Pure: does the box hold nothing but a part of the typed prompt with its task marker in it? The part has to cover the
 * FIRST occurrence of the marker: then whatever left the box before it did not name the task. A later copy of the marker
 * (in the body) proves nothing, and a draft that merely quotes the marker has text of its own around it.
 */
export function isTypedFragment(boxText: string, typed: string, marker: string): boolean {
  const box = squash(boxText)
  const whole = squash(typed)
  const named = squash(marker)
  const at = whole.indexOf(named)
  if (box === '' || named === '' || at < 0) return false
  // The leftmost place of the box that still reaches the end of the marker has to start at or before the marker.
  const start = whole.indexOf(box, Math.max(0, at + named.length - box.length))
  return start >= 0 && start <= at
}

// Is the whole typed prompt in the box, possibly among other text?
function holdsWholePrompt(boxText: string, typed: string): boolean {
  const wanted = squash(typed)
  return wanted !== '' && squash(boxText).includes(wanted)
}

/** Pure: was the cleared box content the prompt we typed, whole or the part of it that names the task? */
export function isClearedPrompt(cleared: string, typed: string, marker: string): boolean {
  return holdsWholePrompt(cleared, typed) || isTypedFragment(cleared, typed, marker)
}

/** Pure: is the box a bare end of the typed prompt, with nothing in it that shows the run never started? */
export function isUnprovenTail(boxText: string, typed: string, marker: string): boolean {
  return isTypedTail(boxText, typed) && !isClearedPrompt(boxText, typed, marker)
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
