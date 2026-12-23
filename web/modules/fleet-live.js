// Fleet live view: the page. It mounts the skeleton of index.html (the element with data-fl="root"), opens the stream
// while it is shown and closed when it is hidden or the tab is hidden, and keeps the graph, the card, the feed, the
// counters and the tenant selector in step with the view state (fleet-live-state.js).
//
// Pause freezes the motion and holds the incoming frames; resuming applies them at once without animating the old
// messages. 2x doubles the packet speed. A click on an agent pins the card to it, a second click releases it; a click on
// a packet or a feed line shows that message in full on the card.
//
// Every text from an agent is written with textContent. The skeleton's labels come from data-i18n; the dynamic texts
// come from t() on every refresh, so a language change shows at the next refresh (at most a second).

import { openFleetLive } from './fleet-live-stream.js'
import { applyFrame, contextTone, emptyView, formatAge, kpis, preview, toneOf, applySnapshot, toolLineText, tenantSelectorVisible, runningLine } from './fleet-live-state.js'
import { layoutFleet } from './fleet-live-layout.js'
import { createGraph } from './fleet-live-graph.js'
import { t, getLang } from './i18n.js'

/** the feed shows this many newest lines */
export const FEED_SHOWN = 60
/** the card shows the message text of a node this long at most when it is in the card's message row */
export const CARD_MESSAGE_MAX = 4000

function el(root, name) {
  return root.querySelector(`[data-fl="${name}"]`)
}

function setText(node, text) {
  if (node) node.textContent = text == null ? '' : String(text)
}

function clockOf(atSec) {
  const locale = getLang() === 'en' ? 'en-GB' : 'hu-HU'
  return new Date(atSec * 1000).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function units() {
  return { sec: t('fleet.live.unit.sec'), min: t('fleet.live.unit.min') }
}

/**
 * Mount the live view on its skeleton.
 * @param {HTMLElement} root the element with data-fl="root", in index.html
 * @param {{openAgentDetail?: (id: string) => void, reduced?: boolean}} deps
 * @returns {{show(): void, hide(): void, destroy(): void}}
 */
export function mountFleetLive(root, deps = {}) {
  // no skeleton (an older page, or a stub root): there is nothing to mount, and nothing must open
  if (!el(root, 'graph')) return { show() {}, hide() {}, destroy() {} }
  const openAgentDetail = deps.openAgentDetail ?? (() => {})
  const motion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false }
  const reducedNow = () => Boolean(deps.reduced ?? motion.matches)

  let view = emptyView()
  let tenant = ''
  let knownTenants = new Map()
  let stream = null
  let current = null
  let shown = false
  let paused = false
  let speed = 1
  let pinned = null
  let lastFocus = null
  let shownMessageKey = null
  let dirty = true
  let layoutKey = ''
  let feedKeysShown = ''
  let rafId = 0
  let secondTimer = 0
  let feedTimer = 0

  const graph = createGraph(el(root, 'graph'), {
    onNodeClick: (id) => {
      pinned = pinned === id ? null : id
      shownMessageKey = null
      dirty = true
    },
    onPacketClick: (key) => {
      shownMessageKey = key
      const item = view.feed.find((f) => f.key === key)
      if (item && item.from && view.nodes.has(item.from)) lastFocus = item.from
      dirty = true
    },
    reduced: reducedNow(),
  })

  const tenantSelect = el(root, 'tenant')
  const pauseBtn = el(root, 'pause')
  const speedBtn = el(root, 'speed')
  const openBtn = el(root, 'card-open')

  function ctx() {
    return { nowSec: Date.now() / 1000, nowMs: performance.now(), units: units(), t }
  }

  // --- layout: recomputed only when the set of agents changes ---
  function relayout() {
    const key = `${view.order.join(',')}|${view.mainId ?? ''}|${view.clusters.map((c) => c.id).join(',')}`
    if (key === layoutKey) return
    layoutKey = key
    const { positions, hidden, box } = layoutFleet({ order: view.order, clusters: view.clusters, mainId: view.mainId })
    graph.setPositions(positions)
    // the box grows with the ring (more agents), the SVG scales down to fit the panel
    const svg = el(root, 'graph')
    if (svg) svg.setAttribute('viewBox', `0 0 ${box.w} ${box.h}`)
    const note = el(root, 'hidden')
    if (note) {
      note.hidden = hidden.length === 0
      setText(note, hidden.length ? t('fleet.live.hidden', { n: hidden.length }) : '')
    }
  }

  function refreshTenants() {
    for (const c of view.clusters) knownTenants.set(c.id, c.name)
    if (!tenantSelect) return
    // one tenant (or none): nothing to choose, so the selector is not shown
    const wrap = tenantSelect.closest('.fleet-tenant')
    if (wrap) wrap.hidden = !tenantSelectorVisible(knownTenants.size)
    const want = [['', t('fleet.live.tenant_all')], ...knownTenants.entries()]
    const current = [...tenantSelect.options].map((o) => o.value + '\u0000' + o.textContent).join('|')
    const next = want.map(([v, label]) => v + '\u0000' + label).join('|')
    if (current === next) return
    tenantSelect.replaceChildren(...want.map(([value, label]) => {
      const option = document.createElement('option')
      option.value = value
      option.textContent = label
      return option
    }))
    tenantSelect.value = tenant
  }

  // --- one frame ---
  function process(frame, animate) {
    if (frame && frame.type === 'snapshot') {
      applySnapshot(view, frame.data || {})
      relayout()
      refreshTenants()
      dirty = true
      return
    }
    const effects = applyFrame(view, frame)
    for (const effect of effects) {
      if (effect.kind === 'packet') {
        const item = view.feed.find((f) => f.key === effect.key)
        if (animate && item) graph.spawnPacket({ from: effect.from, to: effect.to, key: effect.key, text: item.text }, performance.now(), speed, reducedNow())
        lastFocus = effect.from
      } else if (effect.kind === 'tool') {
        if (animate) graph.flashTool(effect.agentId, performance.now())
        lastFocus = effect.agentId
      }
    }
    if (effects.length) dirty = true
  }

  function onFrame(frame) {
    if (!frame) return
    process(frame, true)
  }

  function onStatus(status) {
    const node = el(root, 'status')
    if (node) {
      node.dataset.state = status
      setText(node, t(`fleet.live.status.${status}`))
    }
  }

  function startStream() {
    if (stream || paused) return // a paused view keeps its picture and no connection
    // a frame of a stream that was already replaced (tenant change, hidden tab) must not reach the new view
    const token = {}
    current = token
    const handlers = {
      tenant: tenant || null,
      onFrame: (frame) => {
        if (current === token) onFrame(frame)
      },
      onStatus: (status) => {
        if (current === token) onStatus(status)
      },
    }
    stream = openFleetLive(handlers)
  }

  function stopStream() {
    if (!stream) return
    const s = stream
    stream = null
    current = null
    s.close()
  }

  function resetForTenant(next) {
    stopStream()
    tenant = next
    view = emptyView()
    view.tenant = next || null
    pinned = null
    lastFocus = null
    shownMessageKey = null
    layoutKey = ''
    graph.setPositions(new Map())
    setText(el(root, 'hidden'), '')
    feedKeysShown = ''
    renderFeed(true)
    if (shown) startStream()
    dirty = true
  }

  // --- painting ---
  function paintKpis() {
    const k = kpis(view, Date.now() / 1000)
    setText(el(root, 'kpi-active'), k.active)
    setText(el(root, 'kpi-blocked'), k.blocked)
    setText(el(root, 'kpi-idle'), k.idle)
    setText(el(root, 'kpi-msg'), k.perMinute)
    setText(el(root, 'count'), t('fleet.live.count', { n: view.nodes.size }))
  }

  function focusId() {
    if (pinned && view.nodes.has(pinned)) return pinned
    if (lastFocus && view.nodes.has(lastFocus)) return lastFocus
    return view.mainId ?? view.order[0] ?? null
  }

  function paintCard() {
    const id = focusId()
    const node = id ? view.nodes.get(id) : null
    // the node the card shows is the one the graph highlights
    graph.setFocus(node ? id : null)
    const card = el(root, 'card')
    if (card) card.dataset.pinned = pinned ? 'true' : 'false'
    setText(el(root, 'card-mode'), pinned && node ? t('fleet.live.focus.pinned', { name: node.label }) : t('fleet.live.focus.follow'))
    if (!node) {
      setText(el(root, 'card-name'), t('fleet.live.card.empty'))
      return
    }
    const now = Date.now() / 1000
    const u = units()
    const tone = toneOf(node)
    setText(el(root, 'card-name'), node.label)
    setText(el(root, 'card-tone'), t(`fleet.live.tone.${tone}`))
    const pill = el(root, 'card-tone')
    if (pill) pill.dataset.tone = tone
    setText(el(root, 'card-model'), node.model || '-')
    const percent = node.contextPercent
    const bar = el(root, 'card-ctx-bar')
    if (bar) {
      bar.style.width = percent == null ? '0%' : `${percent}%`
      bar.dataset.tone = contextTone(percent)
    }
    setText(el(root, 'card-ctx'), percent == null ? t('fleet.live.ctx.unknown') : `${percent}%`)
    const tool = node.lastTool
    setText(
      el(root, 'card-tool'),
      tool ? toolLineText(tool, now, u, t('fleet.live.tool.error')) : t('fleet.live.tool.none'),
    )
    // the running call: its name, age and summary (textContent, a null summary is left out), or "none" only when the
    // server knows; an unknown state is never written as "none"
    const running = runningLine(node, now, u, { none: t('fleet.live.running.none'), unknown: t('fleet.live.running.unknown') })
    const runEl = el(root, 'card-running')
    setText(runEl, running.text)
    if (runEl) runEl.dataset.state = running.state
    // no flag from the server (absent): the row is hidden, the card looks as it did before the field existed
    const runLabel = runEl ? runEl.previousElementSibling : null
    if (runEl) runEl.hidden = running.state === 'absent'
    if (runLabel) runLabel.hidden = running.state === 'absent'
    const board = node.blackboard
    // the block reason is shown here only when it says something the summary does not
    const reason = board && board.status === 'blocked' && board.blockedReason !== board.summary ? board.blockedReason : null
    const taskText = board ? [board.summary, reason].filter(Boolean).join(' · ') : ''
    setText(el(root, 'card-task'), taskText || '-')
    const seen = Math.max(board ? board.updatedAt || 0 : 0, tool ? tool.at || 0 : 0, node.lastMessage ? node.lastMessage.at || 0 : 0)
    setText(el(root, 'card-seen'), seen > 0 ? t('fleet.live.seen', { age: formatAge(now - seen, u) }) : '-')
    const shownItem = shownMessageKey ? view.feed.find((f) => f.key === shownMessageKey) : null
    const message = shownItem
      ? { from: shownItem.from, to: shownItem.to, text: shownItem.text }
      : node.lastMessage
    setText(
      el(root, 'card-message'),
      message ? `${message.from} → ${message.to}: ${String(message.text).slice(0, CARD_MESSAGE_MAX)}` : '-',
    )
    setText(el(root, 'card-approvals'), node.approvals.length ? t('fleet.live.approvals', { n: node.approvals.length }) : '')
    if (openBtn) {
      openBtn.dataset.agent = node.id
      setText(openBtn, t('fleet.live.open'))
    }
  }

  function renderFeed(force) {
    const list = el(root, 'feed')
    if (!list) return
    const items = view.feed.slice(-FEED_SHOWN).reverse()
    const signature = items.map((f) => f.key).join('|')
    if (!force && signature === feedKeysShown) return
    feedKeysShown = signature
    if (items.length === 0) {
      const empty = document.createElement('li')
      empty.className = 'fleet-feed-empty'
      empty.textContent = t('fleet.live.feed.empty')
      list.replaceChildren(empty)
      return
    }
    list.replaceChildren(...items.map((item) => {
      const li = document.createElement('li')
      li.className = `fleet-feed-item fleet-feed-${item.kind}`
      if (item.kind === 'message') {
        li.dataset.key = item.key
        li.tabIndex = 0
      }
      const time = document.createElement('time')
      time.textContent = clockOf(item.at)
      const who = document.createElement('span')
      who.className = 'fleet-feed-who'
      who.textContent = item.kind === 'message' ? `${item.from} → ${item.to}` : `${item.from} · ${t('fleet.live.feed.tool')}`
      const text = document.createElement('span')
      text.className = 'fleet-feed-text'
      text.textContent = item.kind === 'message'
        ? preview(item.text, 140)
        : `${item.text}${item.ok === false ? ' · ' + t('fleet.live.tool.error') : ''}`
      li.append(time, who, text)
      return li
    }))
  }

  function render() {
    relayout()
    refreshTenants()
    graph.update(view, ctx())
    paintCard()
    paintKpis()
    renderFeed(false)
    dirty = false
  }

  // --- loops ---
  function frameLoop() {
    rafId = 0
    if (!shown) return
    graph.tick(performance.now(), paused)
    if (dirty && !paused) render()
    rafId = requestAnimationFrame(frameLoop)
  }

  function startLoops() {
    if (!rafId) rafId = requestAnimationFrame(frameLoop)
    if (!secondTimer) {
      secondTimer = window.setInterval(() => {
        if (!shown || paused) return
        render()
      }, 1000)
    }
  }

  function stopLoops() {
    if (rafId) cancelAnimationFrame(rafId)
    rafId = 0
    if (secondTimer) window.clearInterval(secondTimer)
    secondTimer = 0
    if (feedTimer) window.clearTimeout(feedTimer)
    feedTimer = 0
  }

  // --- controls ---
  // Pause closes the stream and keeps the picture; resume opens it again, and the server's snapshot replaces the picture.
  function setPaused(next) {
    paused = next
    if (pauseBtn) {
      pauseBtn.setAttribute('aria-pressed', String(paused))
      setText(pauseBtn, paused ? t('fleet.live.resume') : t('fleet.live.pause'))
    }
    if (paused) {
      stopStream()
      onStatus('closed')
    } else if (shown) {
      startStream()
    }
  }

  function setSpeed(next) {
    speed = next
    if (speedBtn) {
      speedBtn.setAttribute('aria-pressed', String(speed === 2))
      setText(speedBtn, speed === 2 ? t('fleet.live.speed.double') : t('fleet.live.speed.normal'))
    }
  }

  if (pauseBtn) pauseBtn.addEventListener('click', () => setPaused(!paused))
  if (speedBtn) speedBtn.addEventListener('click', () => setSpeed(speed === 2 ? 1 : 2))
  if (tenantSelect) tenantSelect.addEventListener('change', () => resetForTenant(tenantSelect.value))
  if (openBtn) openBtn.addEventListener('click', () => {
    if (openBtn.dataset.agent) openAgentDetail(openBtn.dataset.agent)
  })
  el(root, 'feed')?.addEventListener('click', (ev) => {
    const li = ev.target instanceof Element ? ev.target.closest('li[data-key]') : null
    if (!li) return
    shownMessageKey = li.dataset.key
    const item = view.feed.find((f) => f.key === shownMessageKey)
    if (item && view.nodes.has(item.from)) lastFocus = item.from
    dirty = true
    render()
  })
  el(root, 'feed')?.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return
    const li = ev.target instanceof Element ? ev.target.closest('li[data-key]') : null
    if (li) {
      ev.preventDefault()
      li.click()
    }
  })

  function onVisibility() {
    if (!shown) return
    if (document.hidden) {
      stopStream()
      onStatus('closed')
    } else {
      startStream()
    }
  }
  document.addEventListener('visibilitychange', onVisibility)

  // the tenant control keeps the choice of the user across a language change: the option labels are rebuilt on render
  render()

  return {
    show() {
      if (shown) return
      shown = true
      root.hidden = false
      startStream()
      startLoops()
      dirty = true
      render()
    },
    hide() {
      if (!shown) return
      shown = false
      root.hidden = true
      stopStream()
      stopLoops()
    },
    destroy() {
      shown = false
      stopStream()
      stopLoops()
      document.removeEventListener('visibilitychange', onVisibility)
      graph.destroy()
    },
  }
}
