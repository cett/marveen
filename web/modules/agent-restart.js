// The restart button of the agent detail page. One button serves every agent, the main agent included. The route
// is picked per agent (the main agent has its own channels route), the in-flight state is kept per agent name, so
// a restart still running for one agent never disables the button on another agent's detail page. No DOM lookups
// here except the button passed in, so the logic can be unit-tested with plain objects.

const inFlight = new Set()

/**
 * @param {string} agentName
 * @param {string} mainAgentId
 * @returns {{ url: string, isMain: boolean }}
 */
export function restartTargetOf(agentName, mainAgentId) {
  if (agentName === mainAgentId) return { url: '/api/v1/main-agent/restart', isMain: true }
  return { url: `/api/agents/${encodeURIComponent(agentName)}/restart`, isMain: false }
}

/**
 * True when restarting this agent drops the conversation in progress: a running sub-agent with a channel. A channel
 * agent always starts a fresh session (--continue does not load the channel plugin). The main agent is left out:
 * its own confirm already says so. A stopped agent has no conversation to lose. `hasChannel` is the server's own
 * rule (the launch decides with the same one), the page does not guess it from the per-provider flags.
 *
 * @param {{ name: string, running?: boolean, hasChannel?: boolean }} agent
 * @param {string} mainAgentId
 */
export function restartLosesConversation(agent, mainAgentId) {
  if (!agent || agent.name === mainAgentId || !agent.running) return false
  return !!agent.hasChannel
}

export function markRestarting(agentName) { inFlight.add(agentName) }
export function clearRestarting(agentName) { inFlight.delete(agentName) }
export function isRestarting(agentName) { return inFlight.has(agentName) }

/**
 * Shows the button for `agentName` and sets its loading state from the in-flight set: disabled and spinning while
 * that agent's restart runs, enabled otherwise. A stopped agent gets the button too (its restart starts it).
 *
 * @param {{ hidden: boolean, disabled: boolean, querySelector: (sel: string) => { hidden: boolean } | null }} btn
 * @param {string} agentName
 */
export function syncRestartButton(btn, agentName) {
  if (!btn) return
  const busy = inFlight.has(agentName)
  btn.hidden = false
  btn.disabled = busy
  const text = btn.querySelector('.btn-text')
  const spinner = btn.querySelector('.btn-loading')
  if (text) text.hidden = busy
  if (spinner) spinner.hidden = !busy
}

/**
 * A restart answer belongs to the agent it was sent for. The user may have opened another agent while the request
 * ran; only the agent still on screen may have its detail overwritten.
 *
 * @param {string|null|undefined} shownAgentName
 * @param {string} requestedAgentName
 */
export function isStillShown(shownAgentName, requestedAgentName) {
  return shownAgentName === requestedAgentName
}

/**
 * Writes the process-control block (status dot and label, Start, Stop, uptime line) for `agent`. The main agent is
 * always running and has no Start or Stop: its two buttons stay hidden and its status and uptime, which
 * openMainAgentDetail sets from the main agent's own data, are left alone. Its API record has `running: true` and no
 * `session`, so the sub-agent rule would show Stop (a 400 on the main agent) and blank the tmux line.
 *
 * @param {{ dot: { className: string }, label: { textContent: string }, uptime: { textContent: string },
 *           startBtn: { hidden: boolean }, stopBtn: { hidden: boolean } }} els
 * @param {{ name: string, running?: boolean, session?: string }} agent
 * @param {string} mainAgentId
 * @param {(key: string) => string} tFn
 */
export function applyProcessControl(els, agent, mainAgentId, tFn) {
  if (agent.name === mainAgentId) {
    els.startBtn.hidden = true
    els.stopBtn.hidden = true
    return
  }
  const running = agent.running || false
  // While this agent's restart runs, Start and Stop are disabled: a Stop pressed now would be undone by the restart
  // (which starts the agent and records it again).
  const busy = inFlight.has(agent.name)
  els.dot.className = 'process-dot ' + (running ? 'running' : 'stopped')
  els.label.textContent = tFn(running ? 'agents.status.running' : 'agents.status.stopped')
  els.startBtn.hidden = running
  els.stopBtn.hidden = !running
  els.startBtn.disabled = busy
  els.stopBtn.disabled = busy
  els.uptime.textContent = running && agent.session ? `tmux: ${agent.session}` : ''
}

/**
 * The restart click, without the DOM. `deps` carries the page's side effects: the posting (with the busy gate), the
 * confirm for the main agent, the toast, the detail refresh, the list reload and the control refresh. The controls
 * are refreshed when the restart starts and when it ends, whatever the outcome; the process-control refresh is the
 * one that must leave the main agent's Start and Stop hidden.
 *
 * @param {string} agentName the agent the button was clicked for
 * @param {{
 *   mainAgentId: string,
 *   losesConversation?: boolean,
 *   postGated: (url: string) => Promise<{ res: { ok: boolean }, data: unknown, cancelled: boolean }>,
 *   confirmFn: (message: string) => boolean,
 *   tFn: (key: string) => string,
 *   toast: (message: string) => void,
 *   errorText: (apiData: unknown) => string,
 *   refreshDetail: (agentName: string) => Promise<void>,
 *   reloadList: () => void,
 *   refreshControls: () => void,
 * }} deps
 */
export async function runAgentRestart(agentName, deps) {
  const { mainAgentId, postGated, confirmFn, tFn, toast, errorText, refreshDetail, reloadList, refreshControls, losesConversation } = deps
  if (isRestarting(agentName)) return
  const { url, isMain } = restartTargetOf(agentName, mainAgentId)
  // Every question and toast names the agent it is about: the operator may have opened another agent's page by the
  // time one of them appears. The name goes in as plain text (confirm and toast take text, never HTML).
  if (isMain && !confirmFn(tFn('agents.confirm.hard_restart', { agentId: agentName }))) return
  if (!isMain && losesConversation && !confirmFn(tFn('agents.confirm.restart_channel_context', { agent: agentName }))) return

  markRestarting(agentName)
  refreshControls()
  try {
    const { res, data, cancelled } = await postGated(url)
    if (cancelled) {
      toast(tFn('agents.toast.restart_cancelled', { agent: agentName }))
      return
    }
    // apiData carries the full response body for the error text; a bare network error has none
    if (!res.ok) throw Object.assign(new Error('api call failed'), { apiData: data })
    // The main agent's success toast names it through the brand token {bot} (its display name), not the agent id.
    toast(tFn(isMain ? 'agents.toast.main_agent_restarted' : 'agents.toast.agent_restarted', { agent: agentName }))
    if (!isMain) await refreshDetail(agentName).catch((err) => console.warn('agent detail refresh after restart failed', err))
    reloadList()
  } catch (err) {
    toast(tFn('agents.toast.restart_failed', { agent: agentName, msg: errorText(err?.apiData) }))
    // A failed restart can still have stopped the agent (the stop went through, the start did not): re-read it, or the
    // page keeps showing the state from before the click.
    if (!isMain) {
      await refreshDetail(agentName).catch((e) => console.warn('agent detail refresh after failed restart failed', e))
      reloadList()
    }
  } finally {
    clearRestarting(agentName)
    refreshControls()
  }
}
