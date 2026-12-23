// The agent detail page's restart button: which route an agent gets, the loading state per agent name, and whether a
// late answer may overwrite the detail page. Plain objects stand in for the DOM button.

import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  applyProcessControl, clearRestarting, isRestarting, isStillShown, markRestarting, restartLosesConversation,
  restartTargetOf, runAgentRestart, syncRestartButton,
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

// The process-control block (dot, label, Start, Stop, uptime line). The main agent's API record says running: true
// with no session, so the sub-agent rule would show Stop (a 400 on the main agent) and blank the tmux line.
function fakeControls() {
  return {
    dot: { className: '' },
    label: { textContent: '' },
    uptime: { textContent: '' },
    startBtn: { hidden: false, disabled: false },
    stopBtn: { hidden: true, disabled: false },
  }
}
const tFn = (key: string) => key

describe('applyProcessControl', () => {
  it('main agent: Start and Stop stay hidden, the status and the tmux line are left alone', () => {
    const els = fakeControls()
    els.startBtn.hidden = true
    els.stopBtn.hidden = true
    els.dot.className = 'process-dot running'
    els.label.textContent = 'Fut'
    els.uptime.textContent = 'tmux: main-session'
    applyProcessControl(els, { name: MAIN, running: true }, MAIN, tFn)
    expect(els.startBtn.hidden).toBe(true)
    expect(els.stopBtn.hidden).toBe(true)
    expect(els.dot.className).toBe('process-dot running')
    expect(els.label.textContent).toBe('Fut')
    expect(els.uptime.textContent).toBe('tmux: main-session')
  })

  it('running sub-agent: Stop shown, Start hidden, tmux line from the session', () => {
    const els = fakeControls()
    applyProcessControl(els, { name: 'agent-a', running: true, session: 'agent-agent-a' }, MAIN, tFn)
    expect(els.startBtn.hidden).toBe(true)
    expect(els.stopBtn.hidden).toBe(false)
    expect(els.dot.className).toBe('process-dot running')
    expect(els.label.textContent).toBe('agents.status.running')
    expect(els.uptime.textContent).toBe('tmux: agent-agent-a')
  })

  it('stopped sub-agent: Start shown, Stop hidden, no tmux line', () => {
    const els = fakeControls()
    applyProcessControl(els, { name: 'agent-a', running: false }, MAIN, tFn)
    expect(els.startBtn.hidden).toBe(false)
    expect(els.stopBtn.hidden).toBe(true)
    expect(els.dot.className).toBe('process-dot stopped')
    expect(els.label.textContent).toBe('agents.status.stopped')
    expect(els.uptime.textContent).toBe('')
  })
})

describe('applyProcessControl while a restart runs', () => {
  afterEach(() => clearRestarting('agent-a'))

  it('disables Start and Stop of that agent only, until its restart ends', () => {
    const a = fakeControls()
    const b = fakeControls()
    markRestarting('agent-a')
    applyProcessControl(a, { name: 'agent-a', running: true, session: 's' }, MAIN, tFn)
    applyProcessControl(b, { name: 'agent-b', running: true, session: 's' }, MAIN, tFn)
    expect(a.startBtn.disabled).toBe(true)
    expect(a.stopBtn.disabled).toBe(true)
    expect(b.startBtn.disabled).toBe(false)
    expect(b.stopBtn.disabled).toBe(false)
    clearRestarting('agent-a')
    applyProcessControl(a, { name: 'agent-a', running: true, session: 's' }, MAIN, tFn)
    expect(a.stopBtn.disabled).toBe(false)
  })
})

// A running sub-agent with a channel loses its conversation on restart: the restart asks first. A stopped agent,
// a channel-less agent and the main agent (its own confirm already says so) do not get the extra question.
describe('restartLosesConversation', () => {
  it('true for a running sub-agent with any channel', () => {
    for (const flag of ['hasTelegram', 'hasSlack', 'hasDiscord', 'hasTeams']) {
      expect(restartLosesConversation({ name: 'agent-a', running: true, [flag]: true }, MAIN)).toBe(true)
    }
  })

  it('false for a running sub-agent without a channel', () => {
    expect(restartLosesConversation({ name: 'agent-a', running: true }, MAIN)).toBe(false)
    expect(restartLosesConversation({ name: 'agent-a', running: true, hasTelegram: false }, MAIN)).toBe(false)
  })

  it('false for a stopped agent, even with a channel', () => {
    expect(restartLosesConversation({ name: 'agent-a', running: false, hasTelegram: true }, MAIN)).toBe(false)
  })

  it('false for the main agent, even running with a channel', () => {
    expect(restartLosesConversation({ name: MAIN, running: true, hasTelegram: true }, MAIN)).toBe(false)
  })
})

describe('runAgentRestart: channel confirm', () => {
  function run(name: string, losesConversation: boolean, confirmAnswer: boolean) {
    const postGated = vi.fn(() => Promise.resolve({ res: { ok: true }, data: {}, cancelled: false }))
    const confirmFn = vi.fn(() => confirmAnswer)
    const done = runAgentRestart(name, {
      mainAgentId: MAIN, losesConversation, postGated, confirmFn, tFn,
      toast: () => {}, errorText: () => '', refreshDetail: () => Promise.resolve(),
      reloadList: () => {}, refreshControls: () => {},
    })
    return { done, postGated, confirmFn }
  }

  it('running channel agent: asks the channel question, declined posts nothing', async () => {
    const h = run('agent-a', true, false)
    await h.done
    expect(h.confirmFn).toHaveBeenCalledWith('agents.confirm.restart_channel_context')
    expect(h.postGated).not.toHaveBeenCalled()
    expect(isRestarting('agent-a')).toBe(false)
  })

  it('running channel agent: accepted goes on to the restart', async () => {
    const h = run('agent-a', true, true)
    await h.done
    expect(h.confirmFn).toHaveBeenCalledWith('agents.confirm.restart_channel_context')
    expect(h.postGated).toHaveBeenCalledWith('/api/agents/agent-a/restart')
  })

  it('running agent without a channel: no channel question', async () => {
    const h = run('agent-a', false, true)
    await h.done
    expect(h.confirmFn).not.toHaveBeenCalled()
    expect(h.postGated).toHaveBeenCalledTimes(1)
  })

  it('main agent: only its own hard-restart confirm, never the channel question', async () => {
    const h = run(MAIN, true, true)
    await h.done
    expect(h.confirmFn).toHaveBeenCalledTimes(1)
    expect(h.confirmFn).toHaveBeenCalledWith('agents.confirm.hard_restart')
    expect(h.postGated).toHaveBeenCalledWith('/api/marveen/restart')
  })
})

// The restart click end to end, with the page's controls refresh wired as the page wires it. For the main agent
// the Start and Stop buttons must stay hidden through the start, a success, an error and a cancel.
describe('runAgentRestart', () => {
  function harness(opts: { name: string; running: boolean; post: () => Promise<unknown>; confirm?: boolean }) {
    const els = fakeControls()
    const agent = { name: opts.name, running: opts.running }
    // the main agent starts with Start and Stop hidden, as openMarveenDetail leaves them
    if (opts.name === MAIN) { els.startBtn.hidden = true; els.stopBtn.hidden = true }
    const toasts: string[] = []
    const calls = { reload: 0, detail: [] as string[] }
    const run = runAgentRestart(opts.name, {
      mainAgentId: MAIN,
      postGated: opts.post as never,
      confirmFn: () => opts.confirm ?? true,
      tFn,
      toast: (m) => { toasts.push(m) },
      errorText: () => 'error-text',
      refreshDetail: (n) => { calls.detail.push(n); return Promise.resolve() },
      reloadList: () => { calls.reload++ },
      refreshControls: () => applyProcessControl(els, agent, MAIN, tFn),
    })
    return { run, els, toasts, calls }
  }
  const ok = () => Promise.resolve({ res: { ok: true }, data: {}, cancelled: false })

  it('main agent, running, success: Start and Stop stay hidden and the tmux line stays', async () => {
    const h = harness({ name: MAIN, running: true, post: ok })
    h.els.uptime.textContent = 'tmux: main-session'
    await h.run
    expect(h.els.startBtn.hidden).toBe(true)
    expect(h.els.stopBtn.hidden).toBe(true)
    expect(h.els.uptime.textContent).toBe('tmux: main-session')
    expect(h.toasts).toEqual(['agents.toast.marveen_restarted'])
    expect(h.calls.detail).toEqual([])
    expect(h.calls.reload).toBe(1)
  })

  it('main agent, error: Start and Stop stay hidden, the error is shown, the list is not reloaded', async () => {
    const h = harness({ name: MAIN, running: true, post: () => Promise.resolve({ res: { ok: false }, data: { error: 'internal_error' }, cancelled: false }) })
    await h.run
    expect(h.els.startBtn.hidden).toBe(true)
    expect(h.els.stopBtn.hidden).toBe(true)
    expect(h.toasts).toEqual(['error-text'])
    expect(h.calls.reload).toBe(0)
    expect(h.calls.detail).toEqual([])
  })

  it('main agent, cancelled at the busy confirm: Start and Stop stay hidden, nothing reloads', async () => {
    const h = harness({ name: MAIN, running: true, post: () => Promise.resolve({ res: { ok: false }, data: {}, cancelled: true }) })
    await h.run
    expect(h.els.startBtn.hidden).toBe(true)
    expect(h.els.stopBtn.hidden).toBe(true)
    expect(h.toasts).toEqual(['agents.toast.restart_cancelled'])
    expect(h.calls.reload).toBe(0)
  })

  it('main agent, declined at the hard-restart confirm: nothing is posted, nothing changes', async () => {
    const post = vi.fn(ok)
    const h = harness({ name: MAIN, running: true, post, confirm: false })
    await h.run
    expect(post).not.toHaveBeenCalled()
    expect(isRestarting(MAIN)).toBe(false)
    expect(h.els.startBtn.hidden).toBe(true)
    expect(h.els.stopBtn.hidden).toBe(true)
  })

  it('stopped sub-agent, success: refreshes its detail and the list, the controls show Start', async () => {
    const h = harness({ name: 'agent-a', running: false, post: ok })
    await h.run
    expect(h.calls.detail).toEqual(['agent-a'])
    expect(h.calls.reload).toBe(1)
    expect(h.toasts).toEqual(['agents.toast.restarted'])
    expect(isRestarting('agent-a')).toBe(false)
  })

  it('running sub-agent, error: the in-flight mark is cleared and the controls are refreshed', async () => {
    const h = harness({ name: 'agent-a', running: true, post: () => Promise.resolve({ res: { ok: false }, data: {}, cancelled: false }) })
    await h.run
    expect(isRestarting('agent-a')).toBe(false)
    expect(h.els.stopBtn.hidden).toBe(false)
    expect(h.toasts).toEqual(['error-text'])
    // a failed restart can leave the agent stopped: the detail is re-read and the list reloaded
    expect(h.calls.detail).toEqual(['agent-a'])
    expect(h.calls.reload).toBe(1)
  })

  it('running sub-agent, error where the stop went through: the re-read shows the stopped state', async () => {
    const els = fakeControls()
    const agent = { name: 'agent-a', running: true }
    await runAgentRestart('agent-a', {
      mainAgentId: MAIN,
      postGated: () => Promise.resolve({ res: { ok: false }, data: {}, cancelled: false }),
      confirmFn: () => true, tFn, toast: () => {}, errorText: () => '',
      // the agent was stopped, the start failed: the fresh record says not running
      refreshDetail: () => { agent.running = false; return Promise.resolve() },
      reloadList: () => {},
      refreshControls: () => applyProcessControl(els, agent, MAIN, tFn),
    })
    expect(els.startBtn.hidden).toBe(false)
    expect(els.stopBtn.hidden).toBe(true)
  })

  it('a second click while one runs for the same agent posts nothing', async () => {
    let release: () => void = () => {}
    const post = vi.fn(() => new Promise<never>((resolve) => { release = () => resolve({ res: { ok: true }, data: {}, cancelled: false } as never) }))
    const h = harness({ name: 'agent-a', running: true, post })
    const second = runAgentRestart('agent-a', {
      mainAgentId: MAIN, postGated: post as never, confirmFn: () => true, tFn, toast: () => {},
      errorText: () => '', refreshDetail: () => Promise.resolve(), reloadList: () => {}, refreshControls: () => {},
    })
    await second
    expect(post).toHaveBeenCalledTimes(1)
    release()
    await h.run
  })
})
