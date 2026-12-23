// Agents page: grid / live fleet view toggle (split out of agents.js).
// Page-level view-toggle, not a modal tab. The live view REPLACED the radial org chart: it shows the fleet as a graph of
// state, the last tool, messages in transit and context use, with a card and a feed (see fleet-live.js). Who reports to
// whom is edited on the Team tab of the agent card.
//
// The live view opens its stream only while it is shown: leaving the agents page or switching to the grid closes it.

import { setAgentsActiveView } from './agents.js'
import { openAgentDetail } from './agents-detail.js'
import { mountFleetLive } from './fleet-live.js'

let live = null

function liveRoot() {
  return document.getElementById('agentsLiveView')
}

function mountLive() {
  if (live) return live
  const root = liveRoot()
  if (!root) return null
  // ?fleetFixture=1 shows the test data instead of the server stream, for looking at the view before the stream exists
  const fixture = new URLSearchParams(window.location.search).has('fleetFixture')
  live = mountFleetLive(root, { openAgentDetail, fixture })
  return live
}

// === Agents page: grid / live view toggle ===
// 'radial' (the name the #team alias and an old in-memory choice may carry) and 'tree' (removed earlier) fall back to live.
export function setAgentsView(view) {
  const active = view === 'grid' ? 'grid' : 'live'
  setAgentsActiveView(active)
  const views = { grid: 'agentsGridView', live: 'agentsLiveView' }
  const buttons = { grid: 'agentsViewGrid', live: 'agentsViewLive' }
  if (!document.getElementById(views.grid) || !document.getElementById(views.live)) return
  for (const key of Object.keys(views)) {
    document.getElementById(views[key]).hidden = key !== active
    const btn = document.getElementById(buttons[key])
    if (btn) btn.classList.toggle('active', key === active)
  }
  if (active === 'live') {
    mountLive()?.show()
  } else {
    live?.hide()
  }
}

/** Close the live view's stream and hide it: called when the agents page is left. */
export function hideAgentsLiveView() {
  live?.hide()
}

for (const [id, view] of [['agentsViewGrid', 'grid'], ['agentsViewLive', 'live']]) {
  const btn = document.getElementById(id)
  if (btn) btn.addEventListener('click', () => setAgentsView(view))
}
