// The agent detail page's restart button: which route an agent gets, the loading state per agent name, and whether a
// late answer may overwrite the detail page. Plain objects stand in for the DOM button.

import { describe, it, expect, afterEach } from 'vitest'
import {
  clearRestarting, isRestarting, isStillShown, markRestarting, restartTargetOf, syncRestartButton,
} from '../../web/modules/agent-restart.js'

const MAIN = 'main-agent'

function fakeButton() {
  const text = { hidden: false }
  const spinner = { hidden: true }
  return {
    hidden: true,
    disabled: false,
    text,
    spinner,
    querySelector(selector: string) {
      if (selector === '.btn-text') return text
      if (selector === '.btn-loading') return spinner
      return null
    },
  }
}

afterEach(() => {
  for (const name of ['agent-a', 'agent-b', MAIN]) clearRestarting(name)
})

describe('restartTargetOf', () => {
  it('sends the main agent to its channels route and flags it', () => {
    expect(restartTargetOf(MAIN, MAIN)).toEqual({ url: '/api/marveen/restart', isMain: true })
  })

  it('sends a sub-agent to its own route, with the name URL-encoded', () => {
    expect(restartTargetOf('agent-a', MAIN)).toEqual({ url: '/api/agents/agent-a/restart', isMain: false })
    expect(restartTargetOf('agent a/x', MAIN)).toEqual({ url: '/api/agents/agent%20a%2Fx/restart', isMain: false })
  })
})

describe('syncRestartButton', () => {
  it('shows the button for a stopped sub-agent too, enabled and without the spinner', () => {
    const btn = fakeButton()
    syncRestartButton(btn, 'agent-a')
    expect(btn.hidden).toBe(false)
    expect(btn.disabled).toBe(false)
    expect(btn.text.hidden).toBe(false)
    expect(btn.spinner.hidden).toBe(true)
  })

  it('shows the button for the main agent as well', () => {
    const btn = fakeButton()
    syncRestartButton(btn, MAIN)
    expect(btn.hidden).toBe(false)
    expect(btn.disabled).toBe(false)
  })

  it('while that agent restarts: disabled, label hidden, spinner shown; back to normal when done', () => {
    const btn = fakeButton()
    markRestarting('agent-a')
    syncRestartButton(btn, 'agent-a')
    expect(btn.disabled).toBe(true)
    expect(btn.text.hidden).toBe(true)
    expect(btn.spinner.hidden).toBe(false)

    clearRestarting('agent-a')
    syncRestartButton(btn, 'agent-a')
    expect(btn.disabled).toBe(false)
    expect(btn.text.hidden).toBe(false)
    expect(btn.spinner.hidden).toBe(true)
  })

  it('a restart running for one agent does not disable the button on another agent', () => {
    const btn = fakeButton()
    markRestarting('agent-a')
    syncRestartButton(btn, 'agent-b')
    expect(btn.disabled).toBe(false)
    expect(btn.spinner.hidden).toBe(true)
  })

  it('tolerates a missing button', () => {
    expect(() => syncRestartButton(null, 'agent-a')).not.toThrow()
  })
})

describe('in-flight state', () => {
  it('tracks each agent name on its own', () => {
    expect(isRestarting('agent-a')).toBe(false)
    markRestarting('agent-a')
    expect(isRestarting('agent-a')).toBe(true)
    expect(isRestarting('agent-b')).toBe(false)
    clearRestarting('agent-a')
    expect(isRestarting('agent-a')).toBe(false)
  })
})

describe('isStillShown', () => {
  it('lets the answer write only into the detail page of the agent it was sent for', () => {
    expect(isStillShown('agent-a', 'agent-a')).toBe(true)
    expect(isStillShown('agent-b', 'agent-a')).toBe(false)
    expect(isStillShown(null, 'agent-a')).toBe(false)
    expect(isStillShown(undefined, 'agent-a')).toBe(false)
  })
})
