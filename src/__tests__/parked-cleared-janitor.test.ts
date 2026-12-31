// The stale-parked-input janitor (clearStaleParkedInput) hands a cleared prompt back only when the box is verifiably
// empty, and never when the caller types the same prompt again itself. Only tmux is mocked.
//
// Privacy: neutral fixtures only.

import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ pane: '', after: '', cleared: false }))

vi.mock('../logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../notify.js', () => ({ notifyChannel: vi.fn(async () => {}), notifyTelegram: vi.fn(async () => {}) }))
vi.mock('node:child_process', async (orig) => ({
  ...(await orig() as object),
  execFileSync: vi.fn((_file: string, args?: string[]) => {
    if (!Array.isArray(args)) return ''
    if (args.includes('capture-pane')) return h.cleared ? h.after : h.pane
    if (args.includes('send-keys')) h.cleared = true
    return ''
  }),
}))

import { clearStaleParkedInput } from '../web/agent-process.js'
import { setParkedClearedHandler } from '../web/parked-cleared.js'

const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const box = (text: string, footer = FOOTER) => ['', SEP, `❯ ${text}`, SEP, footer].join('\n')
const PARKED = box('parked words of a prompt')

const seen: Array<{ session: string; host: string | null; text: string }> = []
let n = 0
// A fresh session name per cell: the janitor keeps a per-session cooldown.
const session = () => `session-${++n}`

beforeEach(() => {
  seen.length = 0
  h.pane = PARKED
  h.after = box('')
  h.cleared = false
  setParkedClearedHandler((s, host, text) => { seen.push({ session: s, host, text }); return Promise.resolve() })
})

describe('clearStaleParkedInput and the parked-cleared hand-over', () => {
  it('hands the removed text over once the box is empty', async () => {
    const s = session()

    expect(await clearStaleParkedInput(s)).toBe(true)

    expect(seen).toEqual([{ session: s, host: null, text: 'parked words of a prompt' }])
  }, 15_000)

  it('hands nothing over when the caller types the prompt again', async () => {
    expect(await clearStaleParkedInput(session(), null, { callerRetypes: true })).toBe(true)

    expect(seen).toHaveLength(0)
  }, 15_000)

  it('hands nothing over after a partial clear, although the clear counts as done', async () => {
    h.after = box('of a prompt')

    expect(await clearStaleParkedInput(session())).toBe(true)

    expect(seen).toHaveLength(0)
  }, 20_000)

  it('hands nothing over when a turn is running after the clear keys', async () => {
    h.after = box('', `${FOOTER} · esc to interrupt`)

    await clearStaleParkedInput(session())

    expect(seen).toHaveLength(0)
  }, 15_000)
})
