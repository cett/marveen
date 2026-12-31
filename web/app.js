// ES module imports (issue #3 modularization). app.js is type="module".
import { showToast } from './modules/toast.js'
import { t, setLang, getLang, onLangChange } from './modules/i18n.js'
import { registerPage, registerAlias, switchPage, boot, renderNav, renderStaticI18n, setPageSwitchHook, setPageGuard, getCurrentPage } from './modules/app-core.js'
import { loadKanban, startKanbanRefresh, stopKanbanRefresh, initKanban, kanbanState } from './modules/kanban.js'
import { wireKanbanColumnDnD, wireKanbanCardTouchDnD } from './modules/kanban-dnd.js'
import {
  initAgents, loadAgents, startAgentsBusyPoll, stopAgentsBusyPoll, openMarveenDetail,
  setAgentsView, getAgentsActiveView, setAgentsActiveView, hideAgentsLiveView,
  getFederatedPeerStatus, setFederatedPeerStatus, federatedAgentEntries,
  avatarBust, agentApiName, populateAvatarGrid, loadAvailableModels,
} from './modules/agents.js'
// Static: clearSkillModalScope needed in closeModal handler; loadSkills+initSkills injected at boot.
import { initSkills, loadSkills, loadGlobalSkills, clearSkillModalScope } from './modules/skills.js'
// Static: getChatSelectedAgent/setChatSelectedAgent/renderTeamEditor injected into initAgents at boot.
import { loadMessagesPage, getChatSelectedAgent, setChatSelectedAgent, renderTeamEditor } from './modules/messages.js'
import { loadOverview } from './modules/overview.js'
import { openTerminalModal, openConversationModal, initAgentModals } from './modules/agent-modals.js'
// Static: wireBranchDriftBanner called at boot; initUpdates starts badge polling at boot.
import { wireBranchDriftBanner, initUpdates, loadUpdates } from './modules/updates.js'
// Static: showSudoModal/dismissOnboarding/initChannelSetup used at boot.
import { initOnboarding, dismissOnboarding, showSudoModal, initChannelSetup } from './modules/onboarding.js'
import { can } from './modules/rbac-client.js'
import { isPageAllowed, isTabAllowed, initNavGating, STATUS_BLOCK_PERMISSION } from './modules/nav-gate.js'
import { renderPaginator } from './modules/paginator.js'
import { initGlobalKanbanSearch } from './modules/kanban-search.js'
import { enrollUnlessSession, adoptUrlTokenUnlessSession } from './modules/auth-entry.js'

// ── Lazy-load helper ──────────────────────────────────────────────────────────
// Deduplicates module loads: the Promise is stored on first call, subsequent calls
// return the same Promise (ES module registry also caches, but this tracks init state).
const _moduleCache = new Map()
function lazyLoad(key, loader) {
  if (!_moduleCache.has(key)) _moduleCache.set(key, loader())
  return _moduleCache.get(key)
}

// avatarBust() is imported from ./modules/agents.js (avatar epoch owned there).

// t(), setLang(), getLang(), onLangChange() are imported from web/modules/i18n.js

// === Modal helpers ===
// Global open/close for ALL overlay modals in this app (agents, skills,
// schedule, memory, connectors). Injected into agents.js via initAgents so the
// agents module does not re-define them.
function openModal(overlay) {
  overlay.classList.add('active')
  document.body.style.overflow = 'hidden'
}
function closeModal(overlay) {
  overlay.classList.remove('active')
  document.body.style.overflow = ''
  // Skill modal is used by two distinct callers (Agent detail + Skills
  // page). Reset the scope on every close path so the next opener cannot
  // inherit a stale 'global' flag from an earlier Skills-page open.
  if (overlay && overlay.id === 'skillModalOverlay') clearSkillModalScope()
}


// === Dashboard auth bootstrap ===
// The server prints an URL like http://127.0.0.1:3420/?enroll=CODE on startup
// (`npm run dashboard-url` prints a fresh one). CODE is single-use and short-lived: on first
// visit we strip it from the visible URL, trade it at POST /api/auth/enroll-browser for this
// browser's OWN revocable token, store that in localStorage, and inject it into every /api/*
// fetch as a Bearer header so the server lets us through. A browser that already holds a token
// (or arrives with a legacy ?token=XXX link) keeps working the same way.

// The main (channels) agent's real id. The backend /api/marveen route returns
// the configured MAIN_AGENT_ID (NOT the literal "marveen") in window._marveen;
// use this everywhere an agent id is sent to /api/agents/... or compared to a
// fleet name, so the dashboard works on non-"marveen" installs. Falls back to
// "marveen" only before /api/marveen has resolved (or on a legacy backend).
function mainAgentId() {
  return window._marveen?.agentId || 'marveen'
}

(() => {
  const TOKEN_KEY = 'marveen-dashboard-token'
  const urlParams = new URLSearchParams(window.location.search)
  const urlToken = urlParams.get('token')
  // Keep the token in memory for the whole session in addition to localStorage.
  // Some iOS/Safari privacy modes purge or block localStorage (especially over
  // plain http / non-primary origins); an in-memory copy keeps the session
  // authenticated even when the persisted copy is unavailable.
  let sessionToken = ''
  const originalFetch = window.fetch.bind(window)

  // Asks who the browser is WITHOUT the bearer header, so the answer is for the session cookie alone.
  // A failed probe is null ("no session"), which keeps the old behaviour of adopting a token.
  async function probeCookieStatus() {
    const r = await originalFetch('/api/auth/status')
    return r.ok ? r.json() : null
  }

  // A legacy ?token= link leaves the address bar at once. The token is adopted only after the probe
  // says the browser holds no login session: an adopted token beats the session cookie at the auth
  // gate, so a signed-in person could no longer decide a human-only approval. Requests wait for the
  // decision (urlTokenPromise), so the first API calls already carry the right credential.
  let urlTokenPromise = null
  if (urlToken) {
    urlParams.delete('token')
    const clean = window.location.pathname + (urlParams.toString() ? '?' + urlParams : '') + window.location.hash
    window.history.replaceState({}, '', clean)
    urlTokenPromise = adoptUrlTokenUnlessSession({ token: urlToken, probeStatus: probeCookieStatus }).then((token) => {
      if (!token) return
      sessionToken = token
      try { localStorage.setItem(TOKEN_KEY, token) } catch { /* storage blocked */ }
    })
  } else {
    try { sessionToken = localStorage.getItem(TOKEN_KEY) || '' } catch { /* storage blocked */ }
  }

  // Trades a one-time enrollment code for this browser's own token. Resolves to the token, or ''
  // when the code is spent/expired/throttled (the caller then falls back to whatever it had).
  async function enrollWithCode(code) {
    try {
      const r = await originalFetch('/api/auth/enroll-browser', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      })
      if (!r.ok) return ''
      const body = await r.json()
      return body && typeof body.token === 'string' ? body.token : ''
    } catch { return '' }
  }

  // The code leaves the address bar at once (a reload or a bookmark must not replay a spent code).
  // Requests wait for the exchange, so the first API calls already carry the new token.
  let enrollPromise = null
  const urlEnroll = urlParams.get('enroll')
  if (urlEnroll) {
    urlParams.delete('enroll')
    const clean = window.location.pathname + (urlParams.toString() ? '?' + urlParams : '') + window.location.hash
    window.history.replaceState({}, '', clean)
    // A browser that already holds a login session keeps it: the token the code would buy beats the
    // session cookie at the auth gate, so a person who is signed in could no longer decide a
    // human-only approval. The probe goes out without the bearer header, so it answers for the cookie.
    enrollPromise = enrollUnlessSession({
      code: urlEnroll,
      probeStatus: probeCookieStatus,
      exchange: enrollWithCode,
    }).then((token) => {
      if (!token) return
      sessionToken = token
      try { localStorage.setItem(TOKEN_KEY, token) } catch { /* storage blocked */ }
    })
  }
  window.__marveenEnrollWithCode = enrollWithCode

  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input instanceof Request ? input.url : String(input))
    // Only attach the token to same-origin API calls. Relative paths always
    // resolve to same-origin; absolute URLs must match the current origin.
    const isSameOriginApi =
      url.startsWith('/api/') ||
      (url.startsWith(window.location.origin + '/api/'))
    if (isSameOriginApi) {
      if (urlTokenPromise) await urlTokenPromise
      if (enrollPromise) await enrollPromise
      let token = sessionToken
      if (!token) { try { token = localStorage.getItem(TOKEN_KEY) } catch { token = '' } }
      if (token) {
        init = init || {}
        const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined))
        headers.set('Authorization', 'Bearer ' + token)
        init.headers = headers
      }
    }
    const res = await originalFetch(input, init)
    if (res.status === 401 && isSameOriginApi) {
      // Token missing, wrong, or revoked. Wipe and prompt once per page load.
      // Keep a URL-provided session token so a transient 401 does not lock out
      // a session whose localStorage copy was purged.
      try { localStorage.removeItem(TOKEN_KEY) } catch { /* storage blocked */ }
      if (!urlToken) sessionToken = ''
      if (!window.__marveenAuthPrompted) {
        window.__marveenAuthPrompted = true
        handleAuthFailure()
      }
    }
    return res
  }

  // On a 401, ask the public status probe whether a username+password login is
  // available on this instance. If so, show the login overlay; otherwise fall
  // back to the existing token flows (PWA paste field or the console-URL alert).
  async function handleAuthFailure() {
    let status = null
    try {
      const r = await originalFetch('/api/auth/status')
      if (r.ok) status = await r.json()
    } catch { /* offline or probe failed -- fall through to token flows */ }
    if (status && status.login_available) {
      showLoginOverlay()
      return
    }
    // An installed (home-screen) PWA has its own localStorage, separate from
    // Safari's, and the manifest start_url has no ?token=, so the very first
    // standalone launch is token-less and 401s. There is no address bar to paste
    // a ?token= URL into either. Offer an in-app paste field that writes the
    // token to the app's own storage, then reload.
    const isStandalone = window.navigator.standalone === true ||
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
    if (isStandalone) {
      showStandaloneTokenPrompt(TOKEN_KEY)
    } else {
      alert(
        'Dashboard authentication failed. Run "npm run dashboard-url" on the server for a ' +
        'fresh single-use login link (the server log also prints one at startup), then open it in your browser.'
      )
    }
  }

  // Full-screen username+password login overlay. Posts to /api/auth/login; on
  // success the browser has the mv_session cookie and we reload authenticated.
  function showLoginOverlay() {
    if (document.getElementById('mv-login-overlay')) return
    const tr = (k, fallback) => (typeof window.t === 'function' ? window.t(k) : fallback) || fallback
    const overlay = document.createElement('div')
    overlay.id = 'mv-login-overlay'
    overlay.className = 'mv-auth-overlay'
    overlay.innerHTML =
      '<form class="mv-auth-card" id="mv-login-form">' +
        '<h2>' + tr('auth.login.title', 'Sign in') + '</h2>' +
        '<p class="mv-auth-desc">' + tr('auth.login.desc', 'Enter your dashboard username and password.') + '</p>' +
        '<input id="mv-login-user" type="text" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="' + tr('auth.login.username', 'Username') + '">' +
        '<input id="mv-login-pass" type="password" autocomplete="current-password" placeholder="' + tr('auth.login.password', 'Password') + '">' +
        '<button type="submit" id="mv-login-submit">' + tr('auth.login.submit', 'Sign in') + '</button>' +
        '<div class="mv-auth-err" id="mv-login-err"></div>' +
      '</form>'
    document.body.appendChild(overlay)
    const form = overlay.querySelector('#mv-login-form')
    const userEl = overlay.querySelector('#mv-login-user')
    const passEl = overlay.querySelector('#mv-login-pass')
    const errEl = overlay.querySelector('#mv-login-err')
    const submitEl = overlay.querySelector('#mv-login-submit')
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      errEl.textContent = ''
      const username = (userEl.value || '').trim()
      const password = passEl.value || ''
      if (!username || !password) { errEl.textContent = tr('auth.login.err_empty', 'Enter a username and password.'); return }
      submitEl.disabled = true
      try {
        const r = await originalFetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        })
        if (r.ok) {
          // Clear both the in-memory token and localStorage so the fetch-patch
          // stops injecting a Bearer on subsequent /api/ calls. Without this,
          // the bearer lane (auth-gate step 2) beats the session cookie (step 6)
          // and role=null is returned even after login. sessionToken is the
          // in-memory copy used first (line 97); localStorage is the persisted
          // fallback -- both must be cleared.
          sessionToken = ''
          try { localStorage.removeItem(TOKEN_KEY) } catch { /* storage blocked */ }
          window.location.reload(); return
        }
        if (r.status === 429) {
          let retry = 0
          try { retry = (await r.json()).retry_after_s || 0 } catch { /* ignore */ }
          errEl.textContent = tr('auth.login.err_throttled', 'Too many attempts. Try again later.') + (retry ? ' (' + retry + 's)' : '')
        } else {
          errEl.textContent = tr('auth.login.err_invalid', 'Invalid credentials.')
        }
      } catch {
        errEl.textContent = tr('auth.login.err_network', 'Network error.')
      } finally {
        submitEl.disabled = false
      }
    })
    setTimeout(() => userEl.focus(), 50)
  }

  // Expose so settings.js can trigger the overlay (e.g., from token-mode panel).
  window.showLoginOverlay = showLoginOverlay

  // Full-screen, one-time token paste for installed PWAs (see the 401 handler).
  // The user pastes the login link (or code) from the server's startup output or
  // `npm run dashboard-url`, or a token from the dashboard mobile-login QR; it is
  // saved to this app instance's localStorage and the page reloads authenticated.
  function showStandaloneTokenPrompt(tokenKey) {
    if (document.getElementById('mv-token-overlay')) return
    // Lang files are not yet loaded here; use a local inline lookup so EN mode works.
    const _lang = localStorage.getItem('marveen.lang') || 'hu'
    const _pwa = {
      hu: {
        title: 'Hozzáférés szükséges',
        desc: 'A home-screen app saját tárhelye még üres. Illeszd be a belépő linket (a szerver indításakor vagy az `npm run dashboard-url` parancs írja ki; egyszer használható, 10 percig érvényes), és az app kap egy saját tokent.',
        btn: 'Mentés és újratöltés',
        empty_token: 'Üres token.',
        enroll_failed: 'A link lejárt vagy már felhasználták. Kérj újat: npm run dashboard-url'
      },
      en: {
        title: 'Access Required',
        desc: "The home-screen app's own storage is empty. Paste the login link (printed at server startup or by `npm run dashboard-url`; single use, valid 10 minutes) and this app gets its own token.",
        btn: 'Save & Reload',
        empty_token: 'Empty token.',
        enroll_failed: 'The link expired or was already used. Get a new one: npm run dashboard-url'
      }
    }
    const _p = _pwa[_lang] || _pwa.hu
    const overlay = document.createElement('div')
    overlay.id = 'mv-token-overlay'
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#1a1917;color:#faf9f5;' +
      'display:flex;align-items:center;justify-content:center;padding:24px;' +
      'font-family:system-ui,-apple-system,sans-serif'
    overlay.innerHTML =
      '<div style="max-width:420px;width:100%;display:flex;flex-direction:column;gap:14px">' +
        '<h2 style="margin:0;font-size:18px;text-align:center">' + _p.title + '</h2>' +
        '<p style="margin:0;font-size:14px;opacity:0.8;line-height:1.5;text-align:center">' +
          _p.desc + '</p>' +
        '<textarea id="mv-token-input" rows="3" autocapitalize="off" autocorrect="off" spellcheck="false" ' +
          'style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #555;' +
          'background:#0f0e0d;color:#faf9f5;font-size:14px;font-family:monospace" placeholder="token..."></textarea>' +
        '<button id="mv-token-save" style="padding:12px;border:0;border-radius:8px;background:#10b981;' +
          'color:#fff;font-size:15px;font-weight:600">' + _p.btn + '</button>' +
        '<div id="mv-token-err" style="color:#f87171;font-size:13px;min-height:16px;text-align:center"></div>' +
      '</div>'
    document.body.appendChild(overlay)
    const input = overlay.querySelector('#mv-token-input')
    const errEl = overlay.querySelector('#mv-token-err')
    const submit = async () => {
      const raw = (input.value || '').trim()
      if (!raw) { errEl.textContent = _p.empty_token; return }
      // A pasted enrollment link: trade its one-time code for this app's own token.
      if (raw.includes('enroll=')) {
        let code = null
        try { code = new URL(raw).searchParams.get('enroll') } catch { /* not a full URL */ }
        if (!code) {
          const m = raw.match(/[?&#]enroll=([^&#\s]+)/)
          if (m) { try { code = decodeURIComponent(m[1]) } catch { code = m[1] } }
        }
        const enrolled = code ? await window.__marveenEnrollWithCode(code) : ''
        if (!enrolled) { errEl.textContent = _p.enroll_failed; return }
        localStorage.setItem(tokenKey, enrolled)
        window.location.reload()
        return
      }
      // Accept either a bare token or the whole startup URL (the user often
      // pastes the full https://host/?token=... link). Pull just the token out.
      let token = raw
      if (raw.includes('token=')) {
        let extracted = null
        try { extracted = new URL(raw).searchParams.get('token') } catch { /* not a full URL */ }
        if (!extracted) {
          // covers ?token=, &token=, and the hash form (/#...?token=...)
          const m = raw.match(/[?&#]token=([^&#\s]+)/)
          if (m) extracted = m[1]
        }
        if (extracted) { try { token = decodeURIComponent(extracted) } catch { token = extracted } }
      }
      token = token.trim()
      if (!token) { errEl.textContent = _p.empty_token; return }
      localStorage.setItem(tokenKey, token)
      window.location.reload()
    }
    overlay.querySelector('#mv-token-save').addEventListener('click', submit)
    setTimeout(() => input.focus(), 50)
  }
})()

// === Theme ===
const html = document.documentElement
const themeToggle = document.getElementById('themeToggle')
const savedTheme = localStorage.getItem('cc-theme')
if (savedTheme) {
  html.setAttribute('data-theme', savedTheme)
} else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
  html.setAttribute('data-theme', 'dark')
}
themeToggle.addEventListener('click', () => {
  const next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'
  html.setAttribute('data-theme', next)
  localStorage.setItem('cc-theme', next)
})

// === Language toggle ===
;(() => {
  const btn = document.getElementById('langToggle')
  if (!btn) return
  function syncLangBtn() {
    btn.textContent = getLang().toUpperCase()
  }
  syncLangBtn()
  btn.addEventListener('click', () => {
    setLang(getLang() === 'hu' ? 'en' : 'hu')
  })
  // Keep button in sync when language changes from any source (DASHBOARD_LANG, etc.).
  // onLangChange fires after setLang() and after the async DASHBOARD_LANG update.
  onLangChange(syncLangBtn)
})()

// === Page switching ===
// switchPage, registerPage, registerAlias are imported from web/modules/app-core.js.
// Page lifecycle hooks are registered at the bottom of this file, just before boot().

// === Collapsible sidebar groups ===
// Open/closed state lives in localStorage (marveen.sidebarGroups) as a JSON
// array of open group keys. Missing or corrupt state means everything starts
// collapsed -- that is the designed default, not an error.
const SIDEBAR_GROUPS_LS_KEY = 'marveen.sidebarGroups'
// Declarative single source of truth for the group -> pages mapping. The markup
// order is only the default snapshot: at boot the static links are re-parented
// into their group containers per this map, so regrouping a page (say, moving
// naplo under system) or relabeling a group is a one-line change right here.
const SIDEBAR_GROUPS = [
  { key: 'team',        labelKey: 'nav.group.team',        pages: ['agents', 'messages', 'tasks'] },
  { key: 'knowledge',   labelKey: 'nav.group.knowledge',   pages: ['memories', 'skills', 'ideas', 'artifacts'] },
  { key: 'stats',       labelKey: 'nav.group.stats',       pages: ['tokenUsage'] },
  { key: 'system',      labelKey: 'nav.group.system',      pages: ['updates', 'settings', 'vault'] },
  { key: 'connections', labelKey: 'nav.group.connections', pages: ['connectors', 'federation', 'import'] },
]
const sidebarGroupEls = document.querySelectorAll('.sb-group[data-group]')
// data-page -> group key, derived from the map (not the DOM) so the map wins.
const PAGE_SIDEBAR_GROUP = {}
SIDEBAR_GROUPS.forEach((def) => def.pages.forEach((p) => { PAGE_SIDEBAR_GROUP[p] = def.key }))
// Re-parent the static links to match the map. Moving an existing DOM node
// does not invalidate the navLinks refs captured by querySelectorAll at boot.
SIDEBAR_GROUPS.forEach((def) => {
  const group = document.querySelector(`.sb-group[data-group="${def.key}"]`)
  if (!group) return
  const label = group.querySelector('.sb-group-label')
  if (label) label.dataset.i18n = def.labelKey
  const items = group.querySelector('.sb-group-items')
  if (!items) return
  def.pages.forEach((p) => {
    const link = document.querySelector(`.sb-link[data-page="${p}"]`)
    if (link) items.appendChild(link)
  })
})

function loadSidebarGroupState() {
  try {
    const arr = JSON.parse(localStorage.getItem(SIDEBAR_GROUPS_LS_KEY))
    return Array.isArray(arr) ? arr.filter((k) => typeof k === 'string') : []
  } catch { return [] }
}

function setSidebarGroupOpen(groupEl, open, persist = true) {
  groupEl.classList.toggle('open', open)
  const btn = groupEl.querySelector('.sb-group-header')
  if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false')
  if (persist) {
    const key = groupEl.dataset.group
    const state = loadSidebarGroupState().filter((k) => k !== key)
    if (open) state.push(key)
    try { localStorage.setItem(SIDEBAR_GROUPS_LS_KEY, JSON.stringify(state)) } catch {}
  }
}

// Called on every switchPage: the active page's group must always be visible so
// the "where am I" highlight is never hidden inside a collapsed group.
function openSidebarGroupForPage(pageId) {
  const key = PAGE_SIDEBAR_GROUP[pageId]
  if (!key) return
  sidebarGroupEls.forEach((g) => {
    // persist=false: only user clicks may be remembered. Persisting the
    // auto-open would let everyday navigation accumulate all 5 groups as
    // saved-open and quietly bring back the flat 23-item menu.
    if (g.dataset.group === key && !g.classList.contains('open')) setSidebarGroupOpen(g, true, false)
  })
}
setPageSwitchHook(openSidebarGroupForPage)
// Role-based nav gating (modules/nav-gate.js): the router sends a gated page to the overview
// for a role that cannot use it. UX layer only, the server's 403 stays the last word.
setPageGuard(isPageAllowed)

{
  const openKeys = loadSidebarGroupState()
  sidebarGroupEls.forEach((g) => setSidebarGroupOpen(g, openKeys.includes(g.dataset.group), false))
}
sidebarGroupEls.forEach((g) => {
  const btn = g.querySelector('.sb-group-header')
  if (btn) btn.addEventListener('click', () => setSidebarGroupOpen(g, !g.classList.contains('open')))
})

// ============================================================

// Wire DnD (kanban-dnd.js) + modal helpers + ideas callback into the kanban module.
initKanban({
  openModal, closeModal, wireColumn: wireKanbanColumnDnD, wireCardTouch: wireKanbanCardTouchDnD,
  // ideas.js is lazy -- pass a thunk so the kanban module can call it without requiring eager load.
  loadIdeasPage: (...args) => lazyLoad('ideas', () => import('./modules/ideas.js')).then(m => m.loadIdeasPage(...args)),
})

// Wire modal helpers + DI callbacks into the agents module.
initAgents({
  openModal, closeModal, loadSkills,
  openTerminalModal, openConversationModal,
  setChatSelectedAgent, showSudoModal, renderTeamEditor,
})

// Wire modal helpers into skills (static module, clearSkillModalScope needed globally).
initSkills({ openModal, closeModal })
// Wire branch-drift banner dismiss at startup.
wireBranchDriftBanner()
initAgentModals({ openModal, closeModal, loadAgents })
// Badge polling starts immediately so the nav badge reflects update status on any tab.
initUpdates()
// Approvals badge mirrors the updates badge: poll at boot and every 5 min so
// the nav badge reflects the pending count on any tab, not just after the
// (lazy) Approvals page has been opened. lazyLoad() dedupes with the page's
// own load, so opening the page later reuses this same module fetch.
lazyLoad('approvals', () => import('./modules/approvals.js')).then(m => m.pollApprovalsBadge())
setInterval(() => lazyLoad('approvals', () => import('./modules/approvals.js')).then(m => m.pollApprovalsBadge()), 5 * 60_000)
// Scheduled-task review badge: same pattern (boot + every 5 min, dedupes with the page's own load).
lazyLoad('schedules', () => import('./modules/schedules.js')).then(m => m.pollSchedulesBadge())
setInterval(() => lazyLoad('schedules', () => import('./modules/schedules.js')).then(m => m.pollSchedulesBadge()), 5 * 60_000)
initChannelSetup()
// Sidebar user block: populate asynchronously for session callers (non-fatal if token-auth).
import('./modules/profile.js').then(m => m.initSidebarUser()).catch(() => {})

// Stored after first settings lazy-load; allows the leave guard to call isSettingsDirty
// synchronously even though the settings module is lazy.
let _isSettingsDirty = null

// === Helpers ===
function escapeHtml(str) {
  const d = document.createElement('div')
  d.textContent = str
  // textContent->innerHTML escapes & < > but NOT quotes. Encode quotes too so
  // the result is safe in ATTRIBUTE contexts as well as text nodes -- several
  // renderers interpolate escapeHtml() output into data-*/title/value="..."
  // attributes, where a surviving " would allow an attribute breakout.
  return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}
const esc = escapeHtml

// loadOverview, formatRelative, fmtTokensShort moved to web/modules/overview.js (S-13a)

// Brand mark + product-brand chrome: pull the configured brand from
// /api/marveen and apply it to the dashboard chrome (tab title, mobile topbar,
// sidebar name, updates subtitle). brandName is the product/system name and is
// distinct from the main agent's display name; the backend defaults brandName to
// BOT_NAME, so a brand-unaware install keeps showing the agent name. If the
// field is absent (legacy backend) the existing HTML default text is kept.
async function initSidebarBrand() {
  try {
    const img = document.createElement('img')
    img.src = '/api/marveen/avatar' + avatarBust()
    img.onload = () => {
      const mark = document.getElementById('sidebarBrandMark')
      if (mark) { mark.textContent = ''; mark.appendChild(img) }
    }
    const res = await fetch('/api/marveen')
    if (res.ok) {
      const m = await res.json()
      const brand = m.brandName || m.name
      // Publish the brand tokens so every t() call ({brand}/{bot}/{agentId})
      // renders the configured names, then re-apply the static i18n so any
      // label painted before this fetch resolved picks up the real brand.
      const baked = window._brandTokens.brand
      window._brandTokens = {
        brand: brand || baked,
        bot: m.name || brand || baked,
        agentId: m.agentId || 'marveen',
      }
      renderStaticI18n()
      if (brand) {
        document.title = brand
        const appleTitle = document.querySelector('meta[name="apple-mobile-web-app-title"]')
        if (appleTitle) appleTitle.setAttribute('content', brand)
        const topbar = document.getElementById('mobileTopbarTitle')
        if (topbar) topbar.textContent = brand
        const name = document.getElementById('sidebarBrandName')
        if (name) name.textContent = brand
        const subtitle = document.getElementById('updatesSubtitle')
        if (subtitle) subtitle.textContent = `${brand} ` + t('overview.updates_subtitle')
      }
    }
  } catch {}
}
initSidebarBrand()

// Reveal the B2B admin nav link as soon as auth status is known, without waiting
// for the user to navigate to #adminB2b first (which required the hidden link).
;(async function revealAdminNav() {
  try {
    const r = await fetch('/api/auth/status')
    if (!r.ok) return
    const auth = await r.json()
    if (auth?.role === 'admin' && auth?.tenant_id === null) {
      const navLink = document.getElementById('navAdminB2b')
      if (navLink) navLink.hidden = false
    }
  } catch {}
})()

// Reveal the Vault nav link the same way -- Vault holds fleet-wide secrets and
// SSH keys, not something a tenant-scoped (b2b) user should see or reach via
// nav even though the API itself already denies cross-tenant access.
;(async function revealVaultNav() {
  try {
    const r = await fetch('/api/auth/status')
    if (!r.ok) return
    const auth = await r.json()
    if (auth?.role === 'admin' && auth?.tenant_id === null) {
      const navLink = document.getElementById('navVault')
      if (navLink) navLink.hidden = false
    }
  } catch {}
})()

// Reveal the B2B admin nav link the same way for the RBAC tabs it now also
// carries (tokens/partner-senders/skill access, folded in by
// reveal below) -- mirrors revealAdminNav above but goes through rbac-client so
// it also unhides for the legacy store/.dashboard-token bearer caller (null
// role resolves can() to true), which revealAdminNav's strict role check
// above does not cover.
;(async function revealAdminRbacNav() {
  if (await can('admin:all')) {
    const navLink = document.getElementById('navAdminB2b')
    if (navLink) navLink.hidden = false
  }
})()

// Reveal the Audit trail nav link the same way as Vault -- fleet-wide agent
// and hook activity, not something a tenant-scoped (b2b) user should reach.
;(async function revealAuditLogNav() {
  try {
    const r = await fetch('/api/auth/status')
    if (!r.ok) return
    const auth = await r.json()
    if (auth?.role === 'admin' && auth?.tenant_id === null) {
      const navLink = document.getElementById('navAuditLog')
      if (navLink) navLink.hidden = false
    }
  } catch {}
})()

// Role-based nav gating: hide the sidebar links, tabs and blocks the session's role cannot use
// ([data-rbac-perm] in index.html) and leave a gated page that was opened by a deep link before
// the role was known. Runs once the same auth status the reveal functions above read is in.
initNavGating({ currentPage: getCurrentPage, switchPage })

// In an installed (standalone) PWA, lock the zoom: iOS otherwise auto-zooms when
// a small-text input is focused and allows stray pinch-zoom, neither of which
// suits an app-like control panel. Left untouched in a normal browser tab so
// page zoom / accessibility still work there.
if (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone) {
  const vp = document.querySelector('meta[name="viewport"]')
  if (vp) vp.setAttribute('content', 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover')
}

// initOnboarding, dismissOnboarding, showSudoModal, initChannelSetup imported from ./modules/onboarding.js (S-14g)

// === Init ===
populateAvatarGrid()
initGlobalKanbanSearch()
// Overview is the default-visible page (no `hidden` in index.html), so it never
// goes through switchPage()'s registerPage('overview').enter() on a fresh load
// with no hash -- call the same enter function (loadOverviewPage, hoisted below)
// directly here so the merged-in Rendszer/status section loads on first paint too.
loadOverviewPage()
loadAvailableModels()
{
  const onbClose = document.getElementById('onboardingClose')
  if (onbClose) onbClose.addEventListener('click', dismissOnboarding)
}
initOnboarding()

// "DeepSeek API kulcs hozzáadása" link az agent edit panel-en --
// a Vault page-re visz, ahol a felhasználó egy DEEPSEEK_API_KEY
// secret-et tud felvenni, és visszatérve frissítjük a model listát.
document.getElementById('deepseekConfigLink')?.addEventListener('click', (e) => {
  e.preventDefault()
  location.hash = 'vault'
})

// showSudoModal, fallbackCopyToClipboard, showSlackManifestModal, initChannelSetup imported from ./modules/onboarding.js (S-14g)

// === connectors.hu install banner ===
;(function () {
  const DISMISSED_KEY = 'cxhu_banner_dismissed'
  const banner = document.getElementById('cxhuBanner')
  const closeBtn = document.getElementById('cxhuBannerClose')
  if (!banner || !closeBtn) return
  if (localStorage.getItem(DISMISSED_KEY) === '1') { banner.hidden = true; return }

  // dismiss with animation
  closeBtn.addEventListener('click', () => {
    banner.style.transition = 'opacity 0.2s ease, max-height 0.3s ease'
    banner.style.overflow = 'hidden'
    banner.style.opacity = '0'
    banner.style.maxHeight = banner.offsetHeight + 'px'
    requestAnimationFrame(() => { banner.style.maxHeight = '0' })
    setTimeout(() => { banner.hidden = true }, 300)
    localStorage.setItem(DISMISSED_KEY, '1')
  })

  // --- state machine ---
  const states = ['Loading','Done','Install','Installing','Token','Configuring','Error']
  function showState(name) {
    states.forEach(s => {
      const el = document.getElementById('cxhuState' + s)
      if (el) el.hidden = (s !== name)
    })
  }

  let lastError = null

  async function checkStatus() {
    showState('Loading')
    try {
      const res = await fetch('/api/connectors-hu/status')
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const data = await res.json()
      if (data.installed && data.configured) {
        showState('Done')
      } else if (data.installed) {
        showState('Token')
      } else {
        showState('Install')
      }
    } catch (e) {
      showError(e.message || t('status.error.fetch'), checkStatus)
    }
  }

  function showError(msg, retryFn) {
    document.getElementById('cxhuErrorMsg').textContent = msg
    showState('Error')
    const retryBtn = document.getElementById('cxhuRetryBtn')
    retryBtn.onclick = retryFn || checkStatus
  }

  // Telepítés gomb
  const installBtn = document.getElementById('cxhuInstallBtn')
  if (installBtn) {
    installBtn.addEventListener('click', async () => {
      showState('Installing')
      try {
        const res = await fetch('/api/connectors-hu/install', { method: 'POST' })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data.ok) throw new Error(data.error || t('connectors.error.install'))
        showState('Token')
      } catch (e) {
        showError(e.message, () => { showState('Install') })
      }
    })
  }

  // Mentés és szinkron gomb
  const configureBtn = document.getElementById('cxhuConfigureBtn')
  if (configureBtn) {
    configureBtn.addEventListener('click', async () => {
      const token = (document.getElementById('cxhuTokenInput') || {}).value || ''
      if (!token.trim()) {
        document.getElementById('cxhuTokenInput').focus()
        return
      }
      showState('Configuring')
      try {
        const res = await fetch('/api/connectors-hu/configure', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: token.trim() }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data.ok) throw new Error(data.error || t('connectors.error.configure'))
        showState('Done')
      } catch (e) {
        showError(e.message, () => { showState('Token') })
      }
    })
  }

  // Enter key a token inputban
  const tokenInput = document.getElementById('cxhuTokenInput')
  if (tokenInput) {
    tokenInput.addEventListener('keydown', e => { if (e.key === 'Enter') configureBtn && configureBtn.click() })
  }

  // The banner installs/configures an MCP connector (admin:all endpoints): a role without it neither sees it nor fires its status call.
  can('admin:all').then((ok) => { if (ok) checkStatus(); else banner.hidden = true })
})()

// ── Page registration + boot ──────────────────────────────────────────────────
// Alias: '#team' hash -> 'agents' page, tree view. Must be registered before boot()
// so the alias is available when routeFromHash() resolves the initial URL.
registerAlias('team', 'agents', () => setAgentsActiveView('live'))

// The Status page (Claude service status) merged into Overview as its
// "Rendszer" section. 'status' stays as an alias so old #status links still
// land on the overview page (same pattern as the 'team' -> 'agents' alias
// above and the 'bgTasks'/'migrate' aliases below).
registerAlias('status', 'overview')

async function loadOverviewPage() {
  loadOverview()
  // The Claude-status block calls GET /api/status (admin:all): skip the call, and the module, for a role without it.
  if (!(await can(STATUS_BLOCK_PERMISSION))) return
  const m = await lazyLoad('status-costs', () => import('./modules/status-costs.js'))
  if (!_moduleCache.get('status_inited')) {
    m.initStatus()
    _moduleCache.set('status_inited', true)
  }
  m.loadStatus()
}

// Static pages (modules loaded at boot).
registerPage('overview',  { enter: loadOverviewPage })
registerPage('kanban',    { enter: () => { window._initGanttViewSwitcher?.(); loadKanban(); startKanbanRefresh() }, leave: stopKanbanRefresh })
registerPage('agents',    { enter: () => { loadAgents().then(() => setAgentsView(getAgentsActiveView() || 'grid')); startAgentsBusyPoll() }, leave: () => { stopAgentsBusyPoll(); hideAgentsLiveView() } })
registerPage('skills',    { enter: loadGlobalSkills })
registerPage('messages',  { enter: loadMessagesPage })
registerPage('updates',   { enter: loadUpdates })

// Lazy pages: module loads on first navigation; init runs once via _moduleCache flag.
// lazy: true tells switchPage to apply the loading overlay + timeout -- it must NOT
// be set on static pages whose enter() is already async (data-fetch, fire-and-forget).
registerPage('memories', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('memories', () => import('./modules/memories.js'))
    if (!_moduleCache.get('memories_inited')) {
      m.initMemories({ openModal, closeModal })
      _moduleCache.set('memories_inited', true)
    }
    m.loadMemAgents(); m.loadMemStats(); m.loadMemories()
  }
})
// The 'Feladatok' page merges the old separate Schedules and Background Tasks
// pages into two tabs. 'bgTasks' stays as an alias so old #bgTasks links still
// land on the right tab (mirrors the 'team' -> 'agents' alias above).
let _tasksPendingTab = null
registerAlias('bgTasks', 'tasks', () => { _tasksPendingTab = 'once' })

async function loadTasksOnceTab() {
  const m = await lazyLoad('recall-bgtasks', () => import('./modules/recall-bgtasks.js'))
  if (!_moduleCache.get('recall_inited')) {
    m.initRecallBgTasks()
    _moduleCache.set('recall_inited', true)
  }
  m.loadBgTasksPage()
}

function activateTasksTab(tabName) {
  document.querySelectorAll('#tasksTabNav .tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabName)
  })
  document.querySelectorAll('#tasksTabPanels .tab-panel').forEach(panel => {
    panel.hidden = panel.id !== `tasks-panel-${tabName}`
  })
}

registerPage('tasks', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('schedules', () => import('./modules/schedules.js'))
    if (!_moduleCache.get('schedules_inited')) {
      m.initSchedules({ openModal, closeModal })
      _moduleCache.set('schedules_inited', true)
    }
    m.loadSchedules()

    if (!_moduleCache.get('tasksTabs_wired')) {
      document.querySelectorAll('#tasksTabNav .tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const tab = btn.dataset.tab
          activateTasksTab(tab)
          if (tab === 'once') loadTasksOnceTab()
        })
      })
      _moduleCache.set('tasksTabs_wired', true)
    }

    // The "once" tab (background tasks, GET /api/background-tasks) needs admin:all: a #bgTasks link
    // lands on the scheduled tab for a role without it.
    let targetTab = _tasksPendingTab || 'scheduled'
    if (!isTabAllowed('tasks', targetTab)) targetTab = 'scheduled'
    _tasksPendingTab = null
    activateTasksTab(targetTab)
    if (targetTab === 'once') await loadTasksOnceTab()
  }
})
registerPage('connectors', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('connectors', () => import('./modules/connectors.js'))
    if (!_moduleCache.get('connectors_inited')) {
      m.initConnectors({ openModal, closeModal })
      _moduleCache.set('connectors_inited', true)
    }
    m.loadConnectors()
  }
})
registerPage('vault', {
  lazy: true,
  enter: async () => {
    // Page guard: direct #vault navigation (typed hash, bookmark) bypasses the
    // hidden nav link, and the scoped Vault API would otherwise just render an
    // empty/404-riddled page for a non-admin -- redirect to overview instead.
    let auth = null
    try {
      const r = await fetch('/api/auth/status')
      auth = r.ok ? await r.json() : null
    } catch { /* treat as unauthenticated -- guard below denies */ }
    if (!(auth?.role === 'admin' && auth?.tenant_id === null)) {
      switchPage('overview')
      return
    }
    const m = await lazyLoad('connectors', () => import('./modules/connectors.js'))
    if (!_moduleCache.get('connectors_inited')) {
      m.initConnectors({ openModal, closeModal })
      _moduleCache.set('connectors_inited', true)
    }
    m.loadVaultPage()
  }
})
registerPage('auditLog', {
  lazy: true,
  enter: async () => {
    // Page guard: mirrors the Vault guard above -- direct #auditLog navigation
    // bypasses the hidden nav link, and this view surfaces fleet-wide agent
    // and hook activity that a tenant-scoped user should not see.
    let auth = null
    try {
      const r = await fetch('/api/auth/status')
      auth = r.ok ? await r.json() : null
    } catch { /* treat as unauthenticated -- guard below denies */ }
    if (!(auth?.role === 'admin' && auth?.tenant_id === null)) {
      switchPage('overview')
      return
    }
    const m = await lazyLoad('audit-log', () => import('./modules/audit-log.js'))
    if (!_moduleCache.get('audit-log_inited')) {
      m.initAuditLog()
      _moduleCache.set('audit-log_inited', true)
    }
    m.loadAuditLogPage()
  }
})
// Import & Migráció merge: two tabs on the 'import' page. 'migrate' stays as
// an alias so old #migrate links still land on the right tab (same pattern
// as the 'team' -> 'agents' and 'bgTasks' -> 'tasks' aliases above).
let _importPendingTab = null
registerAlias('migrate', 'import', () => { _importPendingTab = 'migrate' })

async function loadMigrateTab() {
  const m = await lazyLoad('migrate', () => import('./modules/migrate.js'))
  if (!_moduleCache.get('migrate_inited')) {
    m.initMigrate()
    _moduleCache.set('migrate_inited', true)
  }
}

function activateImportTab(tabName) {
  document.querySelectorAll('#importTabNav .tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabName)
  })
  document.querySelectorAll('#importTabPanels .tab-panel').forEach(panel => {
    panel.hidden = panel.id !== `import-panel-${tabName}`
  })
}

registerPage('import', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('import-memories', () => import('./modules/import-memories.js'))
    if (!_moduleCache.get('import_inited')) {
      m.initImportMemories()
      _moduleCache.set('import_inited', true)
    }
    m.loadImportSources()

    if (!_moduleCache.get('importTabs_wired')) {
      document.querySelectorAll('#importTabNav .tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const tab = btn.dataset.tab
          activateImportTab(tab)
          if (tab === 'migrate') loadMigrateTab()
        })
      })
      _moduleCache.set('importTabs_wired', true)
    }

    let targetTab = _importPendingTab || 'sources'
    if (!isTabAllowed('import', targetTab)) targetTab = 'sources'
    _importPendingTab = null
    activateImportTab(targetTab)
    if (targetTab === 'migrate') await loadMigrateTab()
  }
})
registerPage('recall',    { lazy: true, enter: async () => { const m = await lazyLoad('recall-bgtasks', () => import('./modules/recall-bgtasks.js')); if (!_moduleCache.get('recall_inited')) { m.initRecallBgTasks(); _moduleCache.set('recall_inited', true) }; m.loadRecallPage() } })
registerPage('approvals', { lazy: true, enter: async () => { const m = await lazyLoad('approvals', () => import('./modules/approvals.js')); if (!_moduleCache.get('approvals_inited')) { m.initApprovals(); _moduleCache.set('approvals_inited', true) }; m.loadApprovalsPage() } })
registerPage('settings',  {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('settings', () => import('./modules/settings.js'))
    if (!_moduleCache.get('settings_inited')) {
      m.initSettings({ wireBranchDriftBanner })
      _isSettingsDirty = m.isSettingsDirty
      _moduleCache.set('settings_inited', true)
    }
    m.loadSettings()
  },
  // Before first visit _isSettingsDirty is null -> no unsaved changes possible.
  leave: () => !_isSettingsDirty?.() || window.confirm(t('settings.unsaved_warning')) || false,
})
registerPage('tokenUsage',{ lazy: true, enter: async () => { const m = await lazyLoad('token-usage', () => import('./modules/token-usage.js')); if (!_moduleCache.get('token-usage_inited')) { m.initTokenUsage(); _moduleCache.set('token-usage_inited', true) }; m.loadTokenUsage() } })
registerPage('ideas', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('ideas', () => import('./modules/ideas.js'))
    if (!_moduleCache.get('ideas_inited')) {
      m.initIdeas({ openModal, closeModal })
      _moduleCache.set('ideas_inited', true)
    }
    m.loadIdeasPage()
  }
})
registerPage('archived',  { enter: () => loadArchivedPage() })
registerPage('federation', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('federation', () => import('./modules/federation.js'))
    if (!_moduleCache.get('federation_inited')) {
      m.initFederation({ openModal, closeModal })
      _moduleCache.set('federation_inited', true)
    }
    m.loadFederationPage()
  }
})
registerPage('artifacts', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('artifacts', () => import('./modules/artifacts.js'))
    if (!_moduleCache.get('artifacts_inited')) {
      m.initArtifacts()
      _moduleCache.set('artifacts_inited', true)
    }
    m.loadArtifacts()
  }
})
registerPage('backups', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('backups', () => import('./modules/backups.js'))
    if (!_moduleCache.get('backups_inited')) {
      m.initBackups()
      _moduleCache.set('backups_inited', true)
    }
    m.refreshBackups()
  }
})

// The former standalone RBAC admin page (tokens/partner-senders/skill
// access) merged into the B2B admin page ("Felhasználók") as three more
// tabs. 'adminRbac' stays as an alias so old #adminRbac deep links and the
// '/admin' path (see PATH_PAGE_MAP in app-core.js) still land on the right
// tab, mirroring the bgTasks/migrate aliases above.
let _adminB2bPendingTab = null
registerAlias('adminRbac', 'adminB2b', () => { _adminB2bPendingTab = 'tokens' })

registerPage('adminB2b', {
  lazy: true,
  domId: 'page-admin-b2b',
  enter: async () => {
    const m = await lazyLoad('admin-b2b', () => import('./modules/admin-b2b.js'))
    if (!_moduleCache.get('admin-b2b_inited')) {
      await m.initAdminB2b()
      _moduleCache.set('admin-b2b_inited', true)
    }
    await m.loadAdminB2b()
    if (_adminB2bPendingTab) {
      m.switchTab(_adminB2bPendingTab)
      _adminB2bPendingTab = null
    }
  }
})

registerPage('profile', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('profile', () => import('./modules/profile.js'))
    if (!_moduleCache.get('profile_inited')) {
      await m.initProfile()
      _moduleCache.set('profile_inited', true)
    }
    await m.loadProfilePage()
  }
})

registerPage('help', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('help', () => import('./modules/help.js'))
    if (!_moduleCache.get('help_inited')) {
      m.initHelp()
      _moduleCache.set('help_inited', true)
    }
    await m.loadHelpPage()
  }
})

registerPage('workspaceDocs', {
  lazy: true,
  enter: async () => {
    const m = await lazyLoad('workspace-docs', () => import('./modules/workspace-docs.js'))
    if (!_moduleCache.get('workspaceDocs_inited')) {
      await m.initWorkspaceDocs()
      _moduleCache.set('workspaceDocs_inited', true)
    }
    await m.loadWorkspaceDocs()
  }
})

// Boot: wires up DOM (nav clicks, sidebar, hashchange listener), translates nav/static
// elements, and performs the initial URL-hash route. Must run after DOM is ready.
document.addEventListener('DOMContentLoaded', boot, { once: true })
if (document.readyState !== 'loading') boot();


// === Mobile login (QR of a one-time ?enroll= URL) ===
// The desktop is already authenticated. It asks the server for a single-use enrollment code,
// renders the URL as a QR purely client-side and shows it in a modal; the phone scans it and
// trades the code for its OWN token (revocable on its own). This browser's token never leaves it.
(function setupMobileLogin() {
  const btn = document.getElementById('mobileLoginBtn')
  const overlay = document.getElementById('mobileLoginOverlay')
  if (!btn || !overlay) return
  const qrBox = document.getElementById('mobileLoginQr')
  const closeBtn = document.getElementById('mobileLoginClose')

  async function render() {
    const token = localStorage.getItem('marveen-dashboard-token')
    if (!token) {
      qrBox.innerHTML = `<p class="muted">${t('mobile_login.no_token')}</p>`
      return
    }
    if (typeof qrcode !== 'function') {
      qrBox.innerHTML = `<p class="muted">${t('mobile_login.cdn_error')}</p>`
      return
    }
    // The QR must encode a URL the phone can reach. If the desktop opened the
    // dashboard on localhost/127.0.0.1, window.location.origin would put
    // "localhost" in the QR and the phone would hit its OWN localhost. In that
    // case ask the server for its LAN IP and build the QR from that. If the
    // dashboard is already open on a LAN IP or a tunnel host, the origin works
    // as-is.
    let base = window.location.origin
    const host = window.location.hostname
    if (host === 'localhost' || host === '127.0.0.1') {
      qrBox.innerHTML = `<p class="muted">${t('mobile_login.generating')}</p>`
      try {
        const r = await fetch('/api/network-info', { headers: { 'Authorization': 'Bearer ' + token } })
        const info = r.ok ? await r.json() : {}
        if (info.lan_ip) {
          base = 'http://' + info.lan_ip + ':' + (info.port || window.location.port || '3420')
        } else {
          qrBox.innerHTML = `<p class="mobile-login-warn">${t('mobile_login.localhost_warn')}</p>`
          return
        }
      } catch (e) {
        qrBox.innerHTML = `<p class="mobile-login-warn">${t('mobile_login.lan_error')}</p>`
        return
      }
    }
    let url
    try {
      const r = await fetch('/api/admin/browser-enroll-codes', { method: 'POST', headers: { 'Authorization': 'Bearer ' + token } })
      const issued = r.ok ? await r.json() : null
      if (!issued || !issued.code) throw new Error('HTTP ' + r.status)
      url = base + '/?enroll=' + encodeURIComponent(issued.code)
    } catch (e) {
      qrBox.innerHTML = `<p class="muted">${t('mobile_login.qr_error', { msg: escapeHtml(String(e && e.message || e)) })}</p>`
      return
    }
    try {
      const qr = qrcode(0, 'M') // typeNumber 0 = auto-fit, ECC level M
      qr.addData(url)
      qr.make()
      qrBox.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true })
    } catch (e) {
      qrBox.innerHTML = `<p class="muted">${t('mobile_login.qr_error', { msg: escapeHtml(String(e && e.message || e)) })}</p>`
    }
  }

  btn.addEventListener('click', () => { render(); openModal(overlay) })
  if (closeBtn) closeBtn.addEventListener('click', () => closeModal(overlay))
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(overlay) })
})()

// === Archivalt kartyak ===
;(() => {
  let archivedInit = false
  // Bumped on every doArchivedSearch() call so an in-flight fetch that
  // resolves after a newer one started (e.g. the page's own enter-hook
  // search racing openArchivedCard's id-specific search) discards its
  // stale result instead of overwriting the newer render.
  let archivedSearchSeq = 0
  // Client-side pagination (#862): the backend still returns the whole
  // filtered result in one shot (capped by KANBAN_ARCHIVED_MAX_ROWS, same as
  // before), a fetch per filter/search change, not per page turn -- the same
  // model approvals.js already used, now wired through the shared
  // web/modules/paginator.js component instead of a hand-rolled pager.
  const ARCHIVED_PAGE_LIMIT = 50
  let archivedCards = []
  let archivedOffset = 0
  let archivedFetchLimit = 0

  const STATUS_LABELS = {
    planned:     () => t('kanban.status.planned'),
    in_progress: () => t('kanban.status.in_progress'),
    waiting:     () => t('kanban.status.waiting'),
    done:        () => t('kanban.status.done')
  }
  const STATUS_COLORS = { planned: '#6b7280', in_progress: '#3b82f6', waiting: '#f59e0b', done: '#10b981' }
  const PRIORITY_LABELS = {
    low:    () => t('kanban.priority.low'),
    normal: () => t('kanban.priority.normal'),
    high:   () => t('kanban.priority.high'),
    urgent: () => t('kanban.priority.urgent')
  }
  const PRIORITY_COLORS = { low: '#9ca3af', normal: '#6b7280', high: '#f59e0b', urgent: '#ef4444' }

  function fmtDate(unix) {
    if (!unix) return ''
    return new Date(unix * 1000).toLocaleString('hu-HU', { dateStyle: 'short', timeStyle: 'short' })
  }

  // Render an archived card with the same visual language as the live board:
  // project pill + #seq title + colored rounded priority/label chips, wrapped in
  // the .kanban-card frame. The whole card opens a read-only detail modal on
  // click; the restore button stops propagation so it doesn't also open it.
  function renderArchivedCard(card) {
    const prioColor = PRIORITY_COLORS[card.priority] || '#6b7280'
    const prioLabel = PRIORITY_LABELS[card.priority]?.() ?? card.priority
    const seqHtml = card.seq != null
      ? `<span class="kanban-card-seq" style="font-family:monospace;font-size:11px;color:var(--text-muted);margin-right:5px">#${card.seq}</span>`
      : ''
    const projectHtml = card.project
      ? `<span class="kanban-card-project">${esc(card.project)}</span>`
      : ''
    let labelsHtml = ''
    if (Array.isArray(card.labels) && card.labels.length > 0) {
      const pills = card.labels
        .map(l => `<span class="kanban-card-label-pill" style="--label-color:${esc(l.color)}">#${esc(l.name)}</span>`)
        .join('')
      labelsHtml = `<div class="kanban-card-labels">${pills}</div>`
    }
    const prioPill = `<span class="archived-prio-pill" style="--prio-color:${prioColor}">${prioLabel}</span>`
    return `<div class="kanban-card archived-card" data-id="${esc(card.id)}" data-priority="${esc(card.priority)}">
      ${projectHtml}
      <div class="kanban-card-title">${seqHtml}${esc(card.title)}</div>
      <div class="kanban-card-footer">${prioPill}</div>
      ${labelsHtml}
      <div class="archived-card-foot">
        <span class="archived-date">${t('archived.label.archived_at', {date: fmtDate(card.archived_at)})}</span>
        <button class="btn archived-restore-btn" data-variant="secondary" data-size="compact" data-id="${esc(card.id)}" title="${t('archived.btn.restore_to_board')}" style="white-space:nowrap;flex-shrink:0;">${t('archived.btn.restore')}</button>
      </div>
    </div>`
  }

  // Read-only detail modal for an archived card: meta grid, labels, description,
  // comments -- no editing affordances. Restore button mirrors the card button.
  async function showArchivedDetail(card) {
    const seqPrefix = card.seq != null ? `#${card.seq} ` : ''
    document.getElementById('archivedDetailTitle').textContent = `${seqPrefix}${card.title}`
    const meta = document.getElementById('archivedDetailMeta')
    const idLabel = (card.seq != null ? `#${card.seq} · ` : '') + card.id
    meta.innerHTML = `
      <div class="meta-item"><span class="meta-label">${t('kanban.meta.id')}</span><span class="meta-value" style="font-family:monospace">${esc(idLabel)}</span></div>
      <div class="meta-item"><span class="meta-label">${t('kanban.meta.status')}</span><span class="meta-value">${STATUS_LABELS[card.status]?.() ?? card.status}</span></div>
      <div class="meta-item"><span class="meta-label">${t('kanban.meta.assignee')}</span><span class="meta-value">${card.assignee ? esc(card.assignee) : t('kanban.meta.none')}</span></div>
      <div class="meta-item"><span class="meta-label">${t('kanban.meta.priority')}</span><span class="meta-value">${PRIORITY_LABELS[card.priority]?.() ?? card.priority}</span></div>
      <div class="meta-item"><span class="meta-label">${t('kanban.meta.project')}</span><span class="meta-value">${card.project ? esc(card.project) : t('kanban.meta.none')}</span></div>
      <div class="meta-item"><span class="meta-label">${t('archived.meta.archived_at')}</span><span class="meta-value">${fmtDate(card.archived_at)}</span></div>
    `
    const labelsWrap = document.getElementById('archivedDetailLabelsWrap')
    const labelsBox = document.getElementById('archivedDetailLabels')
    if (Array.isArray(card.labels) && card.labels.length > 0) {
      labelsBox.innerHTML = card.labels
        .map(l => `<span class="kanban-card-label-pill" style="--label-color:${esc(l.color)}">#${esc(l.name)}</span>`)
        .join('')
      labelsWrap.style.display = ''
    } else {
      labelsWrap.style.display = 'none'
    }
    document.getElementById('archivedDetailDesc').textContent = card.description || ''

    const commentsWrap = document.getElementById('archivedDetailCommentsWrap')
    const commentsBox = document.getElementById('archivedDetailComments')
    commentsBox.innerHTML = ''
    try {
      const res = await fetch(`/api/kanban/${encodeURIComponent(card.id)}/comments`)
      const comments = res.ok ? await res.json() : []
      if (Array.isArray(comments) && comments.length > 0) {
        for (const c of comments) {
          const date = new Date(c.created_at * 1000).toLocaleString('hu-HU')
          const div = document.createElement('div')
          div.className = 'comment-item'
          div.innerHTML = `<div><span class="comment-author">${esc(c.author)}</span><span class="comment-date">${date}</span></div><div class="comment-body">${esc(c.content)}</div>`
          commentsBox.appendChild(div)
        }
        commentsWrap.style.display = ''
      } else {
        commentsWrap.style.display = 'none'
      }
    } catch { commentsWrap.style.display = 'none' }

    const restoreBtn = document.getElementById('archivedDetailRestoreBtn')
    restoreBtn.disabled = false
    restoreBtn.textContent = t('archived.btn.restore_to_board')
    restoreBtn.onclick = async () => {
      restoreBtn.disabled = true
      restoreBtn.textContent = t('archived.btn.restoring')
      try {
        const resp = await fetch(`/api/kanban/${encodeURIComponent(card.id)}/unarchive`, { method: 'POST' })
        if (resp.ok) {
          closeModal(document.getElementById('archivedDetailOverlay'))
          doArchivedSearch()
        } else {
          restoreBtn.disabled = false
          restoreBtn.textContent = t('archived.btn.restore_to_board')
          showToast(t('archived.restore_error'))
        }
      } catch {
        restoreBtn.disabled = false
        restoreBtn.textContent = t('archived.btn.restore_to_board')
      }
    }
    openModal(document.getElementById('archivedDetailOverlay'))
  }

  async function populateArchivedProjects() {
    try {
      const r = await fetch('/api/kanban-projects')
      if (!r.ok) return
      const projects = await r.json()
      const sel = document.getElementById('archivedProject')
      const cur = sel.value
      sel.innerHTML = '<option value="">' + t('archived.filter.all_projects') + '</option>'
      for (const p of projects) {
        const opt = document.createElement('option')
        opt.value = p
        opt.textContent = p
        if (p === cur) opt.selected = true
        sel.appendChild(opt)
      }
    } catch { /* best-effort */ }
  }

  // Renders the current page slice of archivedCards (client-side, no fetch) --
  // called on initial search and on every paginator Prev/Next click.
  function renderArchivedPage() {
    const list = document.getElementById('archivedList')
    const summary = document.getElementById('archivedSummary')
    const total = archivedCards.length
    summary.textContent = t('archived.summary', {count: total, limit: archivedFetchLimit})
    if (total === 0) {
      list.className = ''
      list.innerHTML = '<p class="naplo-empty">' + t('archived.empty') + '</p>'
      document.getElementById('archivedPagination')?.replaceChildren()
      return
    }
    const page = archivedCards.slice(archivedOffset, archivedOffset + ARCHIVED_PAGE_LIMIT)
    list.className = 'archived-grid'
    list.innerHTML = page.map(renderArchivedCard).join('')
    const byId = new Map(page.map(c => [c.id, c]))
    // Whole card opens the read-only detail; restore button acts on its own.
    list.querySelectorAll('.archived-card').forEach(el => {
      el.addEventListener('click', () => {
        const card = byId.get(el.dataset.id)
        if (card) showArchivedDetail(card)
      })
    })
    list.querySelectorAll('.archived-restore-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation()
        const id = btn.dataset.id
        btn.disabled = true
        btn.textContent = '...'
        try {
          const resp = await fetch(`/api/kanban/${id}/unarchive`, { method: 'POST' })
          if (resp.ok) {
            const cardEl = btn.closest('.archived-card')
            if (cardEl) cardEl.style.opacity = '0.4'
            btn.textContent = t('archived.btn.restored')
          } else {
            btn.disabled = false
            btn.textContent = t('archived.btn.restore')
            showToast(t('archived.restore_error'))
          }
        } catch {
          btn.disabled = false
          btn.textContent = t('archived.btn.restore')
        }
      })
    })
    renderPaginator(document.getElementById('archivedPagination'), {
      offset: archivedOffset,
      limit: ARCHIVED_PAGE_LIMIT,
      total,
      onPrev: () => { archivedOffset = Math.max(0, archivedOffset - ARCHIVED_PAGE_LIMIT); renderArchivedPage() },
      onNext: () => { archivedOffset += ARCHIVED_PAGE_LIMIT; renderArchivedPage() },
    })
  }

  async function doArchivedSearch() {
    const seq = ++archivedSearchSeq
    const list = document.getElementById('archivedList')
    const summary = document.getElementById('archivedSummary')
    list.className = ''
    list.innerHTML = '<p class="naplo-empty">' + t('common.loading') + '</p>'
    summary.textContent = ''
    document.getElementById('archivedPagination')?.replaceChildren()

    const q = document.getElementById('archivedQ').value.trim()
    const project = document.getElementById('archivedProject').value
    const from = document.getElementById('archivedFrom').value
    const to = document.getElementById('archivedTo').value

    try {
      let cards, limit
      if (q) {
        // Free-text/ID search now goes through the unified search endpoint
        // (shared with the sidebar global search) instead of the old
        // archived-only text search -- project/date filters do not combine
        // with q, the unified endpoint has no such filters.
        const r = await fetch('/api/kanban/search?' + new URLSearchParams({ q, limit: '200' }))
        if (seq !== archivedSearchSeq) return
        if (!r.ok) { list.innerHTML = '<p class="naplo-empty error">' + t('archived.error.http', {status: r.status}) + '</p>'; return }
        const data = await r.json()
        if (seq !== archivedSearchSeq) return
        cards = (data.cards || []).filter(c => c.archived)
        limit = cards.length
      } else {
        const params = new URLSearchParams()
        if (project) params.set('project', project)
        if (from) params.set('from', Math.floor(new Date(from).getTime() / 1000))
        if (to) params.set('to', Math.floor(new Date(to + 'T23:59:59').getTime() / 1000))
        const r = await fetch('/api/kanban/archived?' + params.toString())
        if (seq !== archivedSearchSeq) return
        if (!r.ok) { list.innerHTML = '<p class="naplo-empty error">' + t('archived.error.http', {status: r.status}) + '</p>'; return }
        const data = await r.json()
        if (seq !== archivedSearchSeq) return
        cards = data.cards || []
        limit = data.limit
      }
      archivedCards = cards
      archivedFetchLimit = limit
      archivedOffset = 0
      renderArchivedPage()
    } catch (err) {
      if (seq !== archivedSearchSeq) return
      list.innerHTML = '<p class="naplo-empty error">' + t('common.error_network', {msg: err.message}) + '</p>'
    }
  }

  function loadArchivedPage() {
    if (!archivedInit) {
      archivedInit = true
      // Back button mirrors the kanban row's Archivaltak entry point; explicit
      // switchPage (not history.back) so it works on direct-link arrivals too.
      const backBtn = document.getElementById('archivedBackToKanban')
      if (backBtn) backBtn.addEventListener('click', () => switchPage('kanban'))
      document.getElementById('archivedSearchBtn').addEventListener('click', doArchivedSearch)
      document.getElementById('archivedRefreshBtn').addEventListener('click', doArchivedSearch)
      document.getElementById('archivedQ').addEventListener('keydown', e => { if (e.key === 'Enter') doArchivedSearch() })
      const adOverlay = document.getElementById('archivedDetailOverlay')
      document.getElementById('archivedDetailClose').addEventListener('click', () => closeModal(adOverlay))
      adOverlay.addEventListener('click', e => { if (e.target === adOverlay) closeModal(adOverlay) })
    }
    populateArchivedProjects()
    doArchivedSearch()
  }

  window.loadArchivedPage = loadArchivedPage

  // Entry point from the global sidebar search (kanban-search.js): jump to
  // the archived view pre-filtered to one card and highlight it, mirroring
  // window.loadArchivedPage's cross-module wiring style.
  window.openArchivedCard = async function openArchivedCard(id) {
    if (!archivedInit) loadArchivedPage()
    document.getElementById('archivedQ').value = id
    await doArchivedSearch()
    const el = document.querySelector(`.archived-card[data-id="${CSS.escape(id)}"]`)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      el.classList.add('archived-card-highlight')
      setTimeout(() => el.classList.remove('archived-card-highlight'), 2500)
    }
  }
})()

// === Kanban Gantt / timeline view ===
;(function () {
  // --- State ---
  let ganttPeriod = 'week'  // 'week' | 'month' | 'quarter'
  let ganttPeriodOffset = 0  // periods stepped from the current one (0 = current, -1 = prev, +1 = next)
  let ganttOverdueOnly = false
  let _initialized = false

  // --- Color map by status (vars from theme) ---
  const STATUS_COLOR = {
    planned:     { bg: 'var(--accent)',  border: 'var(--accent)' },
    in_progress: { bg: '#4f8ef7',        border: '#3a7be0' },
    waiting:     { bg: '#e8a838',        border: '#c88c20' },
    done:        { bg: '#3dbf79',        border: '#28a560' },
  }

  // Period window: returns { rangeStart: Date, rangeEnd: Date } (midnight boundaries)
  function periodWindow() {
    const now = new Date()
    const start = new Date(now)
    start.setHours(0, 0, 0, 0)
    const end = new Date(start)
    if (ganttPeriod === 'week') {
      // Mon..Sun of current week, shifted by ganttPeriodOffset weeks
      const dow = (start.getDay() + 6) % 7  // Mon=0
      start.setDate(start.getDate() - dow + ganttPeriodOffset * 7)
      end.setTime(start.getTime())
      end.setDate(start.getDate() + 7)
    } else if (ganttPeriod === 'month') {
      start.setDate(1)
      start.setMonth(start.getMonth() + ganttPeriodOffset)
      end.setFullYear(start.getFullYear(), start.getMonth() + 1, 1)
    } else {  // quarter
      const qStart = Math.floor(start.getMonth() / 3) * 3 + ganttPeriodOffset * 3
      start.setMonth(qStart, 1)
      end.setFullYear(start.getFullYear(), start.getMonth() + 3, 1)
    }
    return { rangeStart: start, rangeEnd: end }
  }

  // Format date as short label (e.g. "jún 15" / "Jun 15")
  function fmtDateShort(d) {
    return d.toLocaleDateString(typeof _lang !== 'undefined' && _lang === 'en' ? 'en-US' : 'hu-HU', { month: 'short', day: 'numeric' })
  }

  // Return header tick labels for the visible range
  function buildHeaderTicks(rangeStart, rangeEnd) {
    const ticks = []
    const totalMs = rangeEnd - rangeStart
    // Aim for ~5-8 ticks; snap to day boundaries
    let stepDays = 1
    if (ganttPeriod === 'month') stepDays = 7
    else if (ganttPeriod === 'quarter') stepDays = 14
    const cur = new Date(rangeStart)
    while (cur < rangeEnd) {
      ticks.push({
        date: new Date(cur),
        pct: (cur - rangeStart) / totalMs * 100,
      })
      cur.setDate(cur.getDate() + stepDays)
    }
    return ticks
  }

  // Group visible cards by project (or 'Nincs projekt' for null)
  function groupCardsByProject(cards) {
    const map = new Map()
    for (const c of cards) {
      const key = c.project || t('kanban.gantt.no_project')
      if (!map.has(key)) map.set(key, [])
      map.get(key).push(c)
    }
    return map
  }

  // Build and inject the Gantt DOM into #kanbanGanttView
  function renderGantt() {
    const container = document.getElementById('kanbanGanttView')
    if (!container) return
    container.innerHTML = ''

    const { rangeStart, rangeEnd } = periodWindow()
    const totalMs = rangeEnd - rangeStart
    const nowMs = Date.now()
    const todayPct = Math.max(0, Math.min(100, (nowMs - rangeStart) / totalMs * 100))

    // Filter: cards that have a due_date
    let cards = (Array.isArray(kanbanState.cards) ? kanbanState.cards : []).filter(c => c.due_date)

    if (ganttOverdueOnly) {
      // Keep cards that are overdue OR due within 7 days
      const cutoff = (nowMs + 7 * 86400000) / 1000
      cards = cards.filter(c => c.due_date <= cutoff / 1 && c.status !== 'done')
    }

    // Exclude cards whose entire bar lies outside the window
    cards = cards.filter(c => {
      const barStart = c.created_at ? c.created_at * 1000 : rangeStart.getTime()
      const barEnd   = c.due_date * 1000
      return barEnd >= rangeStart && barStart <= rangeEnd
    })

    if (cards.length === 0) {
      container.innerHTML = `<p style="color:var(--muted);padding:24px 0;text-align:center;">${t('kanban.gantt.no_cards')}</p>`
      return
    }

    const grouped = groupCardsByProject(cards)

    // --- Outer layout ---
    const wrap = document.createElement('div')
    wrap.className = 'gantt-wrap'
    wrap.style.cssText = 'display:flex;flex-direction:column;overflow:hidden;'

    // --- Header row: left label + tick strip ---
    const headerRow = document.createElement('div')
    headerRow.style.cssText = 'display:flex;border-bottom:1px solid var(--border);margin-bottom:4px;'

    const headerLabel = document.createElement('div')
    headerLabel.style.cssText = 'width:220px;min-width:220px;font-size:12px;color:var(--muted);padding:4px 8px;border-right:1px solid var(--border);'
    headerLabel.textContent = t('kanban.gantt.col_label')
    headerRow.appendChild(headerLabel)

    const headerTrack = document.createElement('div')
    headerTrack.style.cssText = 'flex:1;position:relative;height:28px;overflow:hidden;'
    const ticks = buildHeaderTicks(rangeStart, rangeEnd)
    for (const tick of ticks) {
      const el = document.createElement('div')
      el.style.cssText = `position:absolute;left:${tick.pct.toFixed(2)}%;transform:translateX(-50%);font-size:11px;color:var(--muted);top:6px;white-space:nowrap;`
      el.textContent = fmtDateShort(tick.date)
      headerTrack.appendChild(el)
    }
    // Today marker in header
    if (todayPct >= 0 && todayPct <= 100) {
      const todayHead = document.createElement('div')
      todayHead.style.cssText = `position:absolute;left:${todayPct.toFixed(2)}%;top:0;bottom:0;width:2px;background:var(--danger,#e05252);opacity:0.6;`
      headerTrack.appendChild(todayHead)
    }
    headerRow.appendChild(headerTrack)
    wrap.appendChild(headerRow)

    // --- Body rows ---
    const body = document.createElement('div')
    body.style.cssText = 'overflow-y:auto;max-height:70vh;'

    for (const [project, projCards] of grouped) {
      // Group header
      const groupHeader = document.createElement('div')
      groupHeader.style.cssText = 'display:flex;align-items:center;background:var(--bg2,var(--sidebar-bg));border-bottom:1px solid var(--border);'
      const ghLabel = document.createElement('div')
      ghLabel.style.cssText = 'width:220px;min-width:220px;font-size:12px;font-weight:600;color:var(--fg);padding:5px 8px;border-right:1px solid var(--border);'
      ghLabel.textContent = `${project} (${projCards.length})`
      groupHeader.appendChild(ghLabel)
      const ghStripe = document.createElement('div')
      ghStripe.style.cssText = 'flex:1;height:26px;background:var(--bg2,var(--sidebar-bg));'
      groupHeader.appendChild(ghStripe)
      body.appendChild(groupHeader)

      // Card rows
      for (const card of projCards) {
        const barStartMs = card.created_at ? card.created_at * 1000 : rangeStart.getTime()
        const barEndMs   = card.due_date * 1000
        const isOverdue  = card.status !== 'done' && barEndMs < nowMs

        // Clamp to window
        const clampedStart = Math.max(barStartMs, rangeStart.getTime())
        const clampedEnd   = Math.min(barEndMs,   rangeEnd.getTime())
        const leftPct  = (clampedStart - rangeStart) / totalMs * 100
        const widthPct = Math.max(0.5, (clampedEnd - clampedStart) / totalMs * 100)

        const col = isOverdue ? { bg: 'var(--danger,#e05252)', border: '#b83030' }
                              : (STATUS_COLOR[card.status] || STATUS_COLOR.planned)

        const row = document.createElement('div')
        row.style.cssText = 'display:flex;align-items:center;border-bottom:1px solid var(--border);min-height:32px;'

        const rowLabel = document.createElement('div')
        rowLabel.style.cssText = 'width:220px;min-width:220px;font-size:12px;color:var(--fg);padding:4px 8px;border-right:1px solid var(--border);overflow:hidden;white-space:nowrap;text-overflow:ellipsis;cursor:pointer;'
        rowLabel.title = card.title
        // Show the running display number (#N, card.seq) like the board, not the hex id.
        const seqLabel = card.seq != null ? `#${card.seq}` : `#${card.id}`
        rowLabel.textContent = `${seqLabel} ${card.title}`
        rowLabel.addEventListener('click', () => { if (typeof openCardDetail === 'function') openCardDetail(card.id) })

        const rowTrack = document.createElement('div')
        rowTrack.style.cssText = 'flex:1;position:relative;height:32px;overflow:hidden;'

        // Today line (in each row)
        if (todayPct >= 0 && todayPct <= 100) {
          const tl = document.createElement('div')
          tl.style.cssText = `position:absolute;left:${todayPct.toFixed(2)}%;top:0;bottom:0;width:2px;background:var(--danger,#e05252);z-index:1;pointer-events:none;`
          rowTrack.appendChild(tl)
        }

        const bar = document.createElement('div')
        bar.style.cssText = [
          `position:absolute`,
          `left:${leftPct.toFixed(2)}%`,
          `width:${widthPct.toFixed(2)}%`,
          `top:5px`,
          `bottom:5px`,
          `background:${col.bg}`,
          `border:1px solid ${col.border}`,
          `border-radius:4px`,
          `overflow:hidden`,
          `white-space:nowrap`,
          `font-size:11px`,
          `color:#fff`,
          `display:flex`,
          `align-items:center`,
          `padding:0 6px`,
          `box-sizing:border-box`,
          `cursor:pointer`,
          `z-index:2`,
          isOverdue ? 'background-image:repeating-linear-gradient(45deg,rgba(0,0,0,.12) 0px,rgba(0,0,0,.12) 4px,transparent 4px,transparent 8px)' : '',
        ].filter(Boolean).join(';')
        bar.title = `${seqLabel} ${card.title}\n${fmtDateShort(new Date(barStartMs))} - ${fmtDateShort(new Date(barEndMs))}`
        bar.textContent = `${seqLabel} ${card.title}`
        bar.addEventListener('click', () => { if (typeof openCardDetail === 'function') openCardDetail(card.id) })
        rowTrack.appendChild(bar)
        row.appendChild(rowLabel)
        row.appendChild(rowTrack)
        body.appendChild(row)
      }
    }

    wrap.appendChild(body)

    // --- Legend ---
    const legend = document.createElement('div')
    legend.style.cssText = 'display:flex;align-items:center;gap:16px;margin-top:10px;font-size:12px;flex-wrap:wrap;'
    const legendItems = [
      { key: 'planned',     color: STATUS_COLOR.planned.bg },
      { key: 'in_progress', color: STATUS_COLOR.in_progress.bg },
      { key: 'waiting',     color: STATUS_COLOR.waiting.bg },
      { key: 'done',        color: STATUS_COLOR.done.bg },
      { key: 'overdue',     color: 'var(--danger,#e05252)' },
    ]
    for (const item of legendItems) {
      const dot = document.createElement('span')
      dot.innerHTML = `<span style="display:inline-block;width:12px;height:12px;border-radius:2px;background:${item.color};vertical-align:middle;margin-right:4px;"></span>${t('kanban.gantt.legend.' + item.key)}`
      legend.appendChild(dot)
    }
    const todayLegend = document.createElement('span')
    todayLegend.style.cssText = 'margin-left:auto;color:var(--muted);'
    todayLegend.innerHTML = `<span style="display:inline-block;width:12px;height:2px;background:var(--danger,#e05252);vertical-align:middle;margin-right:4px;"></span>${t('kanban.gantt.legend.today')}`
    legend.appendChild(todayLegend)
    wrap.appendChild(legend)

    container.appendChild(wrap)

    // --- Period stepper (below the timeline): step back/forward by one period unit ---
    const nav = document.createElement('div')
    nav.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:10px;margin-top:12px;'
    const prevBtn = document.createElement('button')
    prevBtn.className = 'view-btn'
    prevBtn.style.cssText = 'width:auto;padding:0 14px;'
    prevBtn.textContent = '‹ ' + t('kanban.gantt.nav_prev')
    prevBtn.addEventListener('click', () => { ganttPeriodOffset--; renderGantt() })
    const rangeLbl = document.createElement('span')
    rangeLbl.style.cssText = 'font-size:12px;color:var(--muted);min-width:130px;text-align:center;'
    rangeLbl.textContent = `${fmtDateShort(rangeStart)} - ${fmtDateShort(new Date(rangeEnd.getTime() - 1))}`
    const nextBtn = document.createElement('button')
    nextBtn.className = 'view-btn'
    nextBtn.style.cssText = 'width:auto;padding:0 14px;'
    nextBtn.textContent = t('kanban.gantt.nav_next') + ' ›'
    nextBtn.addEventListener('click', () => { ganttPeriodOffset++; renderGantt() })
    nav.append(prevBtn, rangeLbl, nextBtn)
    container.appendChild(nav)
  }

  // --- View switcher init (called once after DOM ready) ---
  function initGanttViewSwitcher() {
    if (_initialized) return
    _initialized = true

    const boardBtn  = document.getElementById('kanbanViewBoard')
    const ganttBtn  = document.getElementById('kanbanViewGantt')
    const boardFilters = document.getElementById('kanbanBoardFilters')
    const ganttFilters = document.getElementById('kanbanGanttFilters')
    const boardEls  = [document.getElementById('kanbanBoard'), document.getElementById('kanbanSwimlaneBoard')]
    const ganttEl   = document.getElementById('kanbanGanttView')

    function activateBoard() {
      boardBtn.classList.add('active')
      ganttBtn.classList.remove('active')
      boardFilters.style.display = 'flex'
      ganttFilters.style.display = 'none'
      boardEls.forEach(el => { if (el) el.style.removeProperty('display') })
      ganttEl.style.display = 'none'
    }

    function activateGantt() {
      ganttBtn.classList.add('active')
      boardBtn.classList.remove('active')
      ganttFilters.style.display = 'flex'
      boardFilters.style.display = 'none'
      boardEls.forEach(el => { if (el) el.style.display = 'none' })
      ganttEl.style.display = 'block'
      renderGantt()
    }

    boardBtn.addEventListener('click', activateBoard)
    ganttBtn.addEventListener('click', activateGantt)

    // Archived button: navigates AWAY to the archived page (its sidebar entry
    // was removed -- this button is now the entry point). It never takes the
    // 'active' state here because leaving the kanban page hides the row.
    const archivedBtn = document.getElementById('kanbanViewArchived')
    if (archivedBtn) archivedBtn.addEventListener('click', () => switchPage('archived'))

    // Period buttons
    document.querySelectorAll('#kanbanGanttFilters [data-period]').forEach(btn => {
      btn.addEventListener('click', () => {
        ganttPeriod = btn.dataset.period
        ganttPeriodOffset = 0  // recenter on the current period when switching granularity
        document.querySelectorAll('#kanbanGanttFilters [data-period]').forEach(b => b.classList.remove('active'))
        btn.classList.add('active')
        renderGantt()
      })
    })

    // Overdue toggle
    const overdueChk = document.getElementById('ganttOverdueOnly')
    if (overdueChk) {
      overdueChk.addEventListener('change', () => {
        ganttOverdueOnly = overdueChk.checked
        renderGantt()
      })
    }

    // Re-render whenever loadKanban() completes (fires window._onKanbanRefresh).
    // The old window.renderKanban hook was broken since S-1 made app.js a module
    // (function declarations in modules are NOT on window).
    window._onKanbanRefresh = () => {
      if (ganttEl.style.display !== 'none') renderGantt()
    }
  }

  window._initGanttViewSwitcher = initGanttViewSwitcher
  window.renderGantt = renderGantt
})()
