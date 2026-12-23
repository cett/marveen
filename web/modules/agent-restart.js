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
  if (agentName === mainAgentId) return { url: '/api/marveen/restart', isMain: true }
  return { url: `/api/agents/${encodeURIComponent(agentName)}/restart`, isMain: false }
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
