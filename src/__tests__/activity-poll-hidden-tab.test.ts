// Contract guard: the two browser polls of /api/agents/activity ask nothing while the tab is hidden.
//
// Every request is a pass over the fleet's tmux sessions on the server; a background tab that keeps polling every few
// seconds is pure load. web/ has no jsdom/happy-dom execution harness in this repo, so this is a SOURCE PIN (the same
// approach as kanban-agent-state.test.ts and kanban-archive-pagination.test.ts), made precise by cutting out the one
// function each poll runs and checking the order inside it: the hidden check must come BEFORE the fetch.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel: string) => readFileSync(join(root, rel), 'utf-8')

/** The source of `[export ][async ]function <name>(...) { ... }`, cut out by brace matching. */
function functionSource(src: string, name: string): string {
  const m = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(src)
  if (!m) throw new Error(`function ${name} not found`)
  const open = src.indexOf('{', src.indexOf(')', m.index))
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1)
  }
  throw new Error(`function ${name} is not closed`)
}

describe('Agents page busy poll (web/modules/agents.js)', () => {
  const js = read('web/modules/agents.js')

  it('refreshAgentTerminalBusy returns before its fetch while the tab is hidden', () => {
    const body = functionSource(js, 'refreshAgentTerminalBusy')
    const hidden = body.indexOf('document.hidden')
    const fetchAt = body.indexOf("fetch('/api/agents/activity')")
    expect(hidden).toBeGreaterThan(-1)
    expect(fetchAt).toBeGreaterThan(-1)
    expect(hidden).toBeLessThan(fetchAt)
    expect(body).toMatch(/if \(document\.hidden\) return/)
  })

  it('the interval is 5 s and the old 3 s is gone from the poll', () => {
    expect(js).toContain('const AGENTS_BUSY_POLL_MS = 5000')
    expect(functionSource(js, 'startAgentsBusyPoll')).toContain('setInterval(refreshAgentTerminalBusy, AGENTS_BUSY_POLL_MS)')
    expect(functionSource(js, 'startAgentsBusyPoll')).not.toMatch(/\b3000\b/)
  })

  it('one refresh the moment the tab is visible again, and only while the poll runs', () => {
    expect(functionSource(js, 'onAgentsBusyVisibility')).toMatch(/!document\.hidden && agentsBusyTimer/)
    expect(functionSource(js, 'onAgentsBusyVisibility')).toContain('refreshAgentTerminalBusy()')
  })

  it('the listener lives and dies with the poll: added once on start (never doubled), removed on stop', () => {
    const start = functionSource(js, 'startAgentsBusyPoll')
    const stop = functionSource(js, 'stopAgentsBusyPoll')
    expect(start).toContain("document.removeEventListener('visibilitychange', onAgentsBusyVisibility)")
    expect(start).toContain("document.addEventListener('visibilitychange', onAgentsBusyVisibility)")
    expect(start.indexOf('removeEventListener')).toBeLessThan(start.indexOf('addEventListener'))
    expect(stop).toContain("document.removeEventListener('visibilitychange', onAgentsBusyVisibility)")
  })
})

describe('Kanban card-detail agent state poll (web/modules/kanban.js)', () => {
  const js = read('web/modules/kanban.js')

  it('refreshAgentLiveState returns before its fetch while the tab is hidden', () => {
    const body = functionSource(js, 'refreshAgentLiveState')
    const hidden = body.indexOf('if (document.hidden) return')
    const fetchAt = body.indexOf("fetch('/api/agents/activity')")
    expect(hidden).toBeGreaterThan(-1)
    expect(fetchAt).toBeGreaterThan(-1)
    expect(hidden).toBeLessThan(fetchAt)
  })

  it('the hidden check does not stop the poll: the timer is only cleared by the modal closing', () => {
    const body = functionSource(js, 'refreshAgentLiveState')
    const afterHidden = body.slice(body.indexOf('if (document.hidden) return'), body.indexOf('if (document.hidden) return') + 40)
    expect(afterHidden).not.toContain('stopAgentLivePoll')
  })
})
