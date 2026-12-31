import { storageGet, storageSet } from './storage.js'
import { escapeHtml, mainAgentId } from './util.js'
import { showToast } from './toast.js'
import { t } from './i18n.js'
import { settingDescText } from './setting-desc.js'
import { switchPage } from './app-core.js'
import { getErrorMessage } from './error-message.js'
import { rowFlags } from './settings-row-state.js'
import { enumOptions } from './settings-enum-options.js'


let _wireBranchDriftBanner = null
let _authBannerWired = false
// Incremented on every loadSettings() call so that a stale in-flight run can
// detect that a newer call has taken over and abort before touching the DOM.
let _loadGen = 0
export function initSettings({ wireBranchDriftBanner } = {}) {
  _wireBranchDriftBanner = wireBranchDriftBanner
}

// === Autonomy ===
// ============================================================

export async function renderAutonomyContent(gridEl, footerEl) {
  gridEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">${t('autonomy.loading')}</p>`

  try {
    const res = await fetch('/api/autonomy')
    if (!res.ok) throw new Error('fetch failed')
    const config = await res.json()

    gridEl.innerHTML = ''
    for (const cat of config.categories) {
      const isCapped = !cat.locked && cat.maxLevel < 3
      const row = document.createElement('div')
      row.className = 'autonomy-row' + (cat.locked ? ' locked' : '') + (isCapped ? ' capped' : '')

      const label = document.createElement('div')
      label.className = 'autonomy-row-label'
      label.textContent = cat.label

      const levels = document.createElement('div')
      levels.className = 'autonomy-levels'

      for (let l = 1; l <= 3; l++) {
        const btn = document.createElement('button')
        const isOver = l > cat.maxLevel
        btn.className = 'autonomy-level-btn' + (l === cat.level ? ' active' : '') + (isOver ? ' over-cap' : '')
        btn.dataset.level = String(l)
        btn.textContent = String(l)
        btn.disabled = cat.locked || isOver
        if (!cat.locked && !isOver) {
          btn.addEventListener('click', () => setAutonomyLevel(cat.key, l))
        }
        levels.appendChild(btn)
      }

      row.appendChild(label)
      if (cat.locked) {
        const lock = document.createElement('div')
        lock.className = 'autonomy-row-lock'
        lock.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg> ${t('autonomy.lock_label')}`
        row.appendChild(lock)
      } else if (isCapped) {
        const cap = document.createElement('div')
        cap.className = 'autonomy-row-cap'
        cap.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg> ${t('autonomy.cap_label', { n: cat.maxLevel })}`
        row.appendChild(cap)
      }
      row.appendChild(levels)
      gridEl.appendChild(row)
    }

    if (footerEl) {
      if (config.updated_at > 0) {
        const d = new Date(config.updated_at * 1000)
        footerEl.textContent = t('autonomy.last_modified', { date: d.toLocaleString('hu-HU') })
      } else {
        footerEl.textContent = t('autonomy.not_modified')
      }
    }
  } catch (err) {
    gridEl.innerHTML = `<p style="color:var(--danger)">${t('autonomy.error')}</p>`
    if (footerEl) footerEl.textContent = ''
  }
}

async function setAutonomyLevel(key, level) {
  try {
    const res = await fetch('/api/autonomy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, level }),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      showToast(getErrorMessage(data, 'Hiba'))
      return
    }
    // Refresh the settings tab autonomy grid if it is visible
    const tabGrid = document.getElementById('settingsAutonomyGrid')
    const tabFooter = document.getElementById('settingsAutonomyUpdatedAt')
    if (tabGrid) renderAutonomyContent(tabGrid, tabFooter)
  } catch {
    showToast(t('kanban.toast.save_error'))
  }
}

// ============================================================

// === Model profiles ===
// ============================================================

const MODEL_PROFILE_IDS = ['premium_reasoning', 'build_strong', 'analysis_efficient', 'routine_lowcost']

export async function renderModelProfilesContent(gridEl, footerEl) {
  gridEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">${t('model-profiles.loading')}</p>`

  try {
    const res = await fetch('/api/model-profiles')
    if (!res.ok) throw new Error('fetch failed')
    const config = await res.json()
    const byId = new Map(config.profiles.map(p => [p.profileId, p]))

    gridEl.innerHTML = ''
    for (const profileId of MODEL_PROFILE_IDS) {
      const entry = byId.get(profileId)
      const row = document.createElement('div')
      row.className = 'settings-row'

      const info = document.createElement('div')
      info.className = 'settings-row-info'
      const key = document.createElement('div')
      key.className = 'settings-row-key'
      key.textContent = t(`model-profiles.label.${profileId}`)
      info.appendChild(key)
      row.appendChild(info)

      const editor = document.createElement('div')
      editor.className = 'settings-row-editor'

      const input = document.createElement('input')
      input.type = 'text'
      input.className = 'input'
      input.value = entry ? entry.modelId : ''
      input.dataset.profileId = profileId
      editor.appendChild(input)

      const saveBtn = document.createElement('button')
      saveBtn.className = 'btn'
      saveBtn.dataset.variant = 'secondary'
      saveBtn.dataset.size = 'compact'
      saveBtn.textContent = t('settings.save_btn.save')
      saveBtn.addEventListener('click', () => setModelProfileMapEntry(profileId, input.value, gridEl, footerEl))
      editor.appendChild(saveBtn)

      row.appendChild(editor)
      gridEl.appendChild(row)
    }

    if (footerEl) {
      if (config.updated_at > 0) {
        const d = new Date(config.updated_at * 1000)
        footerEl.textContent = t('autonomy.last_modified', { date: d.toLocaleString('hu-HU') })
      } else {
        footerEl.textContent = t('autonomy.not_modified')
      }
    }
  } catch (err) {
    gridEl.innerHTML = `<p style="color:var(--danger)">${t('model-profiles.error')}</p>`
    if (footerEl) footerEl.textContent = ''
  }
}

async function setModelProfileMapEntry(profileId, modelId, gridEl, footerEl) {
  if (!modelId || !modelId.trim()) {
    showToast(t('model-profiles.error.empty'))
    return
  }
  try {
    const res = await fetch('/api/model-profiles', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId, modelId: modelId.trim() }),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      showToast(getErrorMessage(data, 'Hiba'))
      return
    }
    showToast(t('model-profiles.saved'))
    if (gridEl) renderModelProfilesContent(gridEl, footerEl)
  } catch {
    showToast(t('kanban.toast.save_error'))
  }
}

// ============================================================

// ============================================================
// === Settings (central config registry) ===
// ============================================================

document.getElementById('refreshSettingsBtn')?.addEventListener('click', loadSettings)
window.addEventListener('beforeunload', (e) => {
  if (settingsDirty.size > 0) { e.preventDefault(); e.returnValue = '' }
})

// Human label for a registry "module" -- falls back to a capitalised key for
// any future module the UI doesn't know about yet, so adding a registry
// entry never requires a frontend change just to render a sane heading.
function settingsModuleLabel(mod) {
  const key = `settings.module.${mod}`
  const known = {
    kanban: true, system: true, heartbeat: true, audit: true, ideabox: true, channels: true, security: true, autonomy: true, 'model-profiles': true, observability: true, costops: true, 'claude-plans': true, 'model-fallback': true,
    // #953 section-tab ids (frontend-only grouping -- see SECTION_ORDER)
    rendszer: true, csatornak: true, agensek: true, memoria: true, 'fleet-monitor': true, adatmegorzs: true, 'budgetek-csomagok': true,
  }
  return known[mod] ? t(key) : (mod.charAt(0).toUpperCase() + mod.slice(1))
}

// Track dirty state: key -> { input, originalValue, type, errorEl }
const settingsDirty = new Map()
export function isSettingsDirty() { return settingsDirty.size > 0 }

function updateSettingsSaveBar() {
  const bar = document.getElementById('settingsSaveBar')
  const countEl = document.getElementById('settingsDirtyCount')
  if (!bar) return
  const n = settingsDirty.size
  bar.style.display = n > 0 ? 'flex' : 'none'
  if (countEl) countEl.textContent = t('settings.dirty_count', {n})
}

// Read the current editor value in the canonical form the API expects. A
// boolean setting renders as a checkbox, so its value is derived from .checked
// as the canonical "1"/"0" string (not the element's .value, which is "on").
function settingInputValue(input, type) {
  if (type === 'boolean') return input.checked ? '1' : '0'
  return input.value
}

function markSettingDirty(key, input, originalValue, type, errorEl) {
  const currentVal = settingInputValue(input, type)
  if (currentVal === String(originalValue)) {
    settingsDirty.delete(key)
  } else {
    settingsDirty.set(key, { input, originalValue, type, errorEl })
  }
  updateSettingsSaveBar()
}

const SETTINGS_ACTIVE_TAB_KEY = 'settings-active-tab'

// === Dashboard browser login (optional) ===
// The card in the Settings page lets the operator opt into a username+password
// login (in addition to the always-available access token). All copy is framed
// around the existing public remote-access surfaces (Tailscale Serve, LAN,
// mobile QR) -- no other transport is referenced.

async function fetchAuthStatus() {
  try {
    const r = await fetch('/api/auth/status')
    return r.ok ? await r.json() : null
  } catch {
    return null
  }
}

async function renderAuthCard() {
  const body = document.getElementById('authCardBody')
  if (!body) return
  const status = await fetchAuthStatus()
  if (!status) { body.innerHTML = `<p class="auth-muted">${t('auth.card.unavailable')}</p>`; return }
  if (status.setup_required) { renderCreateLoginForm(body) }
  else if (status.method === 'session') { renderSessionPanel(body, status) }
  else renderTokenModePanel(body)
  // Device keys are managed by token/session operators only (a device key
  // itself gets 403 from the management endpoints, so don't render the panel).
  if (status.method === 'token' || status.method === 'session') {
    renderDeviceKeysSection(body)
    renderBridgeEnrollSection(body)
  }
}

// === Per-device keys (mint/list/revoke) ===
// A device key is a revocable per-device credential (Bridge, phone). The raw
// key is displayed exactly once, right after minting.

function renderDeviceKeysSection(body) {
  const wrap = document.createElement('div')
  wrap.className = 'auth-device-keys'
  wrap.id = 'authDeviceKeys'
  wrap.innerHTML =
    `<div class="auth-sessions-title">${t('auth.devices.title')}</div>` +
    `<p class="auth-muted">${t('auth.devices.desc')}</p>` +
    `<div class="auth-form-msg err auth-device-warn" id="authDeviceKeyWarn" hidden></div>` +
    `<div id="authDeviceKeyList"></div>` +
    `<div class="auth-form auth-device-mint">` +
      `<input id="authDevName" type="text" autocapitalize="off" spellcheck="false" maxlength="64" placeholder="${t('auth.devices.name_placeholder')}">` +
      `<input id="authDevExpiry" type="number" min="1" max="3650" placeholder="${t('auth.devices.expiry_placeholder')}">` +
      `<button class="btn" data-variant="secondary" id="authDevMintBtn">${t('auth.devices.mint')}</button>` +
      `<div class="auth-form-msg" id="authDevMsg"></div>` +
      `<div id="authDevMinted" hidden></div>` +
    `</div>`
  body.appendChild(wrap)
  wrap.querySelector('#authDevMintBtn')?.addEventListener('click', mintDeviceKey)
  refreshDeviceKeyList()
}

async function refreshDeviceKeyList() {
  const el = document.getElementById('authDeviceKeyList')
  if (!el) return
  try {
    const r = await fetch('/api/auth/device-keys')
    if (!r.ok) { el.innerHTML = ''; return }
    const { keys } = await r.json()
    if (!keys || !keys.length) { el.innerHTML = `<p class="auth-muted">${t('auth.devices.empty')}</p>`; return }
    el.innerHTML = keys.map((k) => {
      const created = new Date(k.createdAt * 1000).toLocaleDateString()
      const lastUsed = k.lastUsedAt ? new Date(k.lastUsedAt * 1000).toLocaleString() : t('auth.devices.never_used')
      const expires = k.expiresAt ? ` &middot; ${t('auth.devices.expires', { date: new Date(k.expiresAt * 1000).toLocaleDateString() })}` : ''
      const bridge = k.installId ? ` <span class="auth-device-bridge-badge">${t('auth.devices.bridge_badge')}</span>` : ''
      return `<div class="auth-session-row auth-device-row" data-key-id="${k.id}">` +
        `<span class="auth-device-name">${escapeHtml(k.name)}${bridge}</span>` +
        `<span class="auth-device-meta">${created} &middot; ${t('auth.devices.last_used', { date: lastUsed })}${expires}</span>` +
        `<button class="btn auth-device-revoke" data-variant="secondary" data-size="compact" data-key-id="${k.id}">${t('auth.devices.revoke')}</button>` +
      `</div>`
    }).join('')
    el.querySelectorAll('.auth-device-revoke').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(t('auth.devices.revoke_confirm'))) return
        // A Bridge-paired revoke means BOTH halves (dashboard key + ssh line).
        // The key is dead either way, but ssh_removed:false means the
        // authorized_keys line survived (fs error) and the device can still
        // open the tunnel -- the ONE outcome the UI must never hide.
        const warnBefore = document.getElementById('authDeviceKeyWarn')
        if (warnBefore) warnBefore.hidden = true
        let sshWarn = false
        try {
          const r = await fetch(`/api/auth/device-keys/${btn.dataset.keyId}`, { method: 'DELETE' })
          const data = await r.json().catch(() => ({}))
          if (r.ok && data.ssh_removed === false) sshWarn = true
        } catch { /* ignore -- the list refresh below shows the real state */ }
        await refreshDeviceKeyList()
        const warnEl = document.getElementById('authDeviceKeyWarn')
        if (warnEl && sshWarn) {
          warnEl.hidden = false
          warnEl.textContent = t('auth.devices.revoke_ssh_warning')
        }
      })
    })
  } catch { el.innerHTML = '' }
}

async function mintDeviceKey() {
  const msg = document.getElementById('authDevMsg')
  const minted = document.getElementById('authDevMinted')
  const name = (document.getElementById('authDevName').value || '').trim()
  const expiryRaw = document.getElementById('authDevExpiry').value
  msg.className = 'auth-form-msg'
  minted.hidden = true
  if (!name) { msg.classList.add('err'); msg.textContent = t('auth.devices.err_name'); return }
  const payload = { name }
  if (expiryRaw) payload.expires_in_days = Number(expiryRaw)
  try {
    const r = await fetch('/api/auth/device-keys', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) { msg.classList.add('err'); msg.textContent = getErrorMessage(data, t('auth.card.err_generic')); return }
    document.getElementById('authDevName').value = ''
    document.getElementById('authDevExpiry').value = ''
    minted.hidden = false
    minted.innerHTML =
      `<p class="auth-muted">${t('auth.devices.minted_hint')}</p>` +
      `<div class="auth-form auth-device-minted-row">` +
        `<input id="authDevMintedKey" type="text" readonly value="${escapeHtml(data.key)}" onclick="this.select()">` +
        `<button class="btn" data-variant="secondary" data-size="compact" id="authDevCopyBtn">${t('auth.devices.copy')}</button>` +
      `</div>`
    document.getElementById('authDevCopyBtn').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(data.key)
        document.getElementById('authDevCopyBtn').textContent = t('auth.devices.copied')
      } catch { document.getElementById('authDevMintedKey').select() }
    })
    refreshDeviceKeyList()
  } catch { msg.classList.add('err'); msg.textContent = t('auth.login.err_network') }
}

// === Bridge pairing (AUTHPLAN1 #2) ===
// Paste the public-key line shown by the Bridge app -> one confirm -> the
// server writes the restricted SSH entry + mints a per-device key -> the
// returned bundle (shown once, copyable) goes back into the Bridge.

function renderBridgeEnrollSection(body) {
  const wrap = document.createElement('div')
  wrap.className = 'auth-device-keys auth-bridge-enroll'
  wrap.id = 'authBridgeEnroll'
  wrap.innerHTML =
    `<div class="auth-sessions-title">${t('auth.bridge.title')}</div>` +
    `<p class="auth-muted">${t('auth.bridge.desc')}</p>` +
    `<div class="auth-form">` +
      `<input id="authBridgeKeyLine" type="text" autocapitalize="off" spellcheck="false" placeholder="${t('auth.bridge.key_placeholder')}">` +
      `<input id="authBridgeName" type="text" autocapitalize="off" spellcheck="false" maxlength="64" placeholder="${t('auth.bridge.name_placeholder')}">` +
      `<input id="authBridgeHost" type="text" autocapitalize="off" spellcheck="false" maxlength="253" placeholder="${t('auth.bridge.host_placeholder')}">` +
      `<button class="btn" data-variant="secondary" id="authBridgeEnrollBtn">${t('auth.bridge.enroll')}</button>` +
      `<div class="auth-form-msg" id="authBridgeMsg"></div>` +
      `<div id="authBridgeBundle" hidden></div>` +
    `</div>`
  body.appendChild(wrap)
  document.getElementById('authBridgeEnrollBtn').addEventListener('click', bridgeEnrollFromUi)
}

async function bridgeEnrollFromUi() {
  const msg = document.getElementById('authBridgeMsg')
  const out = document.getElementById('authBridgeBundle')
  const keyLine = (document.getElementById('authBridgeKeyLine').value || '').trim()
  const name = (document.getElementById('authBridgeName').value || '').trim()
  const hostOverride = (document.getElementById('authBridgeHost').value || '').trim()
  msg.className = 'auth-form-msg'
  msg.textContent = ''
  out.hidden = true
  if (!keyLine || !name) { msg.classList.add('err'); msg.textContent = t('auth.bridge.err_empty'); return }
  // The confirm step: pairing grants the device SSH-tunnel + dashboard access.
  if (!confirm(t('auth.bridge.confirm', { name }))) return
  msg.textContent = t('auth.bridge.working')
  try {
    const r = await fetch('/api/security/bridge-enroll', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(hostOverride ? { key_line: keyLine, name, host: hostOverride } : { key_line: keyLine, name }),
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) { msg.classList.add('err'); msg.textContent = getErrorMessage(data, t('auth.card.err_generic')); return }
    msg.classList.add('ok')
    msg.textContent = (data.action === 'replaced' ? t('auth.bridge.repaired') : t('auth.bridge.paired')) +
      (data.warnings && data.warnings.length ? ` (${data.warnings.join('; ')})` : '')
    document.getElementById('authBridgeKeyLine').value = ''
    document.getElementById('authBridgeName').value = ''
    document.getElementById('authBridgeHost').value = ''
    out.hidden = false
    out.innerHTML =
      `<p class="auth-muted">${t('auth.bridge.bundle_hint', { host: escapeHtml(data.host || '') })}</p>` +
      `<div class="auth-form auth-device-minted-row">` +
        `<input id="authBridgeBundleVal" type="text" readonly value="${escapeHtml(data.bundle)}" onclick="this.select()">` +
        `<button class="btn" data-variant="secondary" data-size="compact" id="authBridgeCopyBtn">${t('auth.devices.copy')}</button>` +
      `</div>`
    document.getElementById('authBridgeCopyBtn').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(data.bundle)
        document.getElementById('authBridgeCopyBtn').textContent = t('auth.devices.copied')
      } catch { document.getElementById('authBridgeBundleVal').select() }
    })
    refreshDeviceKeyList()
  } catch { msg.classList.add('err'); msg.textContent = t('auth.login.err_network') }
}

function renderCreateLoginForm(body) {
  body.innerHTML =
    `<p class="auth-muted">${t('auth.card.setup_desc')}</p>` +
    `<div class="auth-form">` +
      `<input id="authNewUser" type="text" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="${t('auth.login.username')}">` +
      `<input id="authNewPass" type="password" autocomplete="new-password" placeholder="${t('auth.card.new_password')}">` +
      `<input id="authNewPass2" type="password" autocomplete="new-password" placeholder="${t('auth.card.repeat_password')}">` +
      `<button class="btn" data-variant="primary" id="authCreateBtn">${t('auth.card.create')}</button>` +
      `<div class="auth-form-msg" id="authCreateMsg"></div>` +
    `</div>`
  body.querySelector('#authCreateBtn')?.addEventListener('click', async () => {
    const msg = document.getElementById('authCreateMsg')
    const username = (document.getElementById('authNewUser').value || '').trim()
    const p1 = document.getElementById('authNewPass').value || ''
    const p2 = document.getElementById('authNewPass2').value || ''
    msg.className = 'auth-form-msg'
    if (!username || !p1) { msg.classList.add('err'); msg.textContent = t('auth.login.err_empty'); return }
    if (p1 !== p2) { msg.classList.add('err'); msg.textContent = t('auth.card.err_mismatch'); return }
    try {
      const r = await fetch('/api/auth/users', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: p1 }),
      })
      const data = await r.json().catch(() => ({}))
      if (r.ok) { msg.classList.add('ok'); msg.textContent = t('auth.card.created'); renderAuthCard(); initAuthBanner() }
      else { msg.classList.add('err'); msg.textContent = getErrorMessage(data, t('auth.card.err_generic')) }
    } catch { msg.classList.add('err'); msg.textContent = t('auth.login.err_network') }
  })
}

function renderSessionPanel(body, status) {
  body.innerHTML =
    `<p class="auth-muted">${t('auth.card.signed_in_as', { user: escapeHtml(status.user) })}</p>` +
    `<div class="auth-form">` +
      `<input id="authCurPass" type="password" autocomplete="current-password" placeholder="${t('auth.card.current_password')}">` +
      `<input id="authChgPass" type="password" autocomplete="new-password" placeholder="${t('auth.card.new_password')}">` +
      `<input id="authChgPass2" type="password" autocomplete="new-password" placeholder="${t('auth.card.repeat_password')}">` +
      `<button class="btn" data-variant="primary" id="authChgBtn">${t('auth.card.change_password')}</button>` +
      `<div class="auth-form-msg" id="authChgMsg"></div>` +
    `</div>` +
    `<div class="auth-sessions" id="authSessions"></div>` +
    `<div class="auth-actions">` +
      `<button class="btn" data-variant="secondary" data-size="compact" id="authLogoutAllBtn">${t('auth.card.logout_all')}</button>` +
      `<button class="btn" data-variant="secondary" data-size="compact" id="authLogoutBtn">${t('auth.card.logout')}</button>` +
    `</div>`
  document.getElementById('authChgBtn').addEventListener('click', async () => {
    const msg = document.getElementById('authChgMsg')
    const cur = document.getElementById('authCurPass').value || ''
    const p1 = document.getElementById('authChgPass').value || ''
    const p2 = document.getElementById('authChgPass2').value || ''
    msg.className = 'auth-form-msg'
    if (p1 !== p2) { msg.classList.add('err'); msg.textContent = t('auth.card.err_mismatch'); return }
    try {
      const r = await fetch('/api/auth/password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_password: cur, new_password: p1 }),
      })
      const data = await r.json().catch(() => ({}))
      if (r.ok) { msg.classList.add('ok'); msg.textContent = t('auth.card.password_changed') }
      else { msg.classList.add('err'); msg.textContent = getErrorMessage(data, t('auth.card.err_generic')) }
    } catch { msg.classList.add('err'); msg.textContent = t('auth.login.err_network') }
  })
  document.getElementById('authLogoutBtn').addEventListener('click', async () => {
    try { await fetch('/api/auth/logout', { method: 'POST' }) } catch { /* ignore */ }
    window.location.reload()
  })
  document.getElementById('authLogoutAllBtn').addEventListener('click', async () => {
    try { await fetch('/api/auth/logout-all', { method: 'POST' }) } catch { /* ignore */ }
    window.location.reload()
  })
  renderAuthSessions()
}

async function renderAuthSessions() {
  const el = document.getElementById('authSessions')
  if (!el) return
  try {
    const r = await fetch('/api/auth/sessions')
    if (!r.ok) { el.innerHTML = ''; return }
    const { sessions } = await r.json()
    if (!sessions || !sessions.length) { el.innerHTML = ''; return }
    el.innerHTML = `<div class="auth-sessions-title">${t('auth.card.active_sessions')}</div>` +
      sessions.map((s) => {
        const last = new Date(s.lastSeenAt * 1000).toLocaleString()
        const ua = escapeHtml(s.userAgent || '-')
        return `<div class="auth-session-row"><code>${escapeHtml(s.idHashPrefix)}</code><span>${last}</span><span class="auth-session-ua">${ua}</span></div>`
      }).join('')
  } catch { el.innerHTML = '' }
}

function renderTokenModePanel(body) {
  body.innerHTML =
    `<p class="auth-muted">${t('auth.card.token_mode')}</p>` +
    `<div class="auth-actions">` +
      `<button class="btn" data-variant="secondary" data-size="compact" id="authTokenModeSignIn">${t('auth.card.switch_to_login')}</button>` +
    `</div>`
  const btn = body.querySelector('#authTokenModeSignIn')
  if (btn) {
    // Token cleared only on successful login (handled by the login-success
    // handler in app.js). Opening the overlay here without pre-clearing means
    // a cancelled or failed login leaves the token intact and the user is not
    // accidentally locked out.
    btn.addEventListener('click', () => { window.showLoginOverlay?.() })
  }
}

// Dismissible setup banner: shown only when the operator is authed via the token
// and has not yet created a browser login. Dismissal persists per browser.
const AUTH_BANNER_DISMISS_KEY = 'fleet.auth-banner-dismissed'

async function initAuthBanner() {
  const banner = document.getElementById('authSetupBanner')
  if (!banner) return
  let dismissed = false
  try { dismissed = storageGet(AUTH_BANNER_DISMISS_KEY) === '1' } catch { /* storage blocked */ }
  const status = await fetchAuthStatus()
  const show = !!status && status.authenticated && status.method === 'token' && status.setup_required && !dismissed
  banner.hidden = !show
}

function wireAuthBanner() {
  if (_authBannerWired) return
  _authBannerWired = true
  const banner = document.getElementById('authSetupBanner')
  if (!banner) return
  const dismiss = document.getElementById('authBannerDismiss')
  const go = document.getElementById('authBannerGoBtn')
  if (dismiss) dismiss.addEventListener('click', () => {
    try { storageSet(AUTH_BANNER_DISMISS_KEY, '1') } catch { /* storage blocked */ }
    banner.hidden = true
  })
  if (go) go.addEventListener('click', () => {
    // Land on the Csatornák tab, where the auth card lives now (#953: the
    // former standalone Security tab merged into it).
    try { localStorage.setItem(SETTINGS_ACTIVE_TAB_KEY, 'csatornak') } catch { /* storage blocked */ }
    switchPage('settings')
    const link = document.querySelector('.sb-link[data-page="settings"]')
    if (link) { document.querySelectorAll('.sb-link').forEach((l) => l.classList.remove('active')); link.classList.add('active') }
  })
}


// === #953 settings UI grouping (frontend-only) ===
// Registry `module` values (config-registry.ts) are the sole source of truth
// for where a key lives and never change here. This table only decides which
// section TAB a module's keys render under, and how a few overflow sections
// split into labelled subgroups. A registry module this table doesn't know
// about still renders -- see the "extraSections" fallback in loadSettings --
// so extending the registry never silently drops a key from the UI.
const SECTION_ORDER = ['rendszer', 'csatornak', 'agensek', 'kanban', 'memoria', 'fleet-monitor', 'adatmegorzs']

const MODULE_TO_SECTION = {
  system: 'rendszer',
  channels: 'csatornak',
  agents: 'agensek',
  heartbeat: 'agensek',
  kanban: 'kanban',
  ideabox: 'kanban',
  memory: 'memoria',
  blackboard: 'fleet-monitor',
  audit: 'adatmegorzs',
  observability: 'adatmegorzs',
  backup: 'adatmegorzs',
}

// A handful of 'system'-module keys read better next to a different section
// than the rest of their module (OLLAMA_URL next to the other memory knobs,
// the three TOKEN_USAGE_* retention windows next to the other retention
// settings). Key-level, so it never touches the registry's module field.
const KEY_SECTION_OVERRIDE = {
  OLLAMA_URL: 'memoria',
  TOKEN_USAGE_RETENTION_DAYS: 'adatmegorzs',
  TOKEN_USAGE_DAILY_RETENTION_DAYS: 'adatmegorzs',
  TOKEN_USAGE_MONTHLY_RETENTION_DAYS: 'adatmegorzs',
}

function sectionOf(def) {
  return KEY_SECTION_OVERRIDE[def.key] ?? MODULE_TO_SECTION[def.module] ?? null
}

// Splits an oversized section into labelled subgroups. Rules run in order;
// a def matching a rule is consumed (removed from the pool) before the next
// rule runs, so later rules never re-claim an already-grouped key. Anything
// no rule claims still renders, in an unlabelled trailing group -- see the
// safety net in renderSectionGroups.
const SECTION_SUBGROUPS = {
  agensek: [
    { labelKey: 'settings.subgroup.agent_model', modules: ['agents'] },
    { labelKey: 'settings.subgroup.heartbeat', modules: ['heartbeat'] },
  ],
  kanban: [
    { labelKey: 'settings.subgroup.wip_limits', modules: ['kanban'], keyPrefix: 'KANBAN_WIP_', keyExcludes: '_COLOR' },
    { labelKey: 'settings.subgroup.wip_colors', modules: ['kanban'], keyPrefix: 'KANBAN_WIP_', keyContains: '_COLOR' },
    { labelKey: 'settings.subgroup.archive', modules: ['kanban'], keys: ['KANBAN_ARCHIVE_DONE_DAYS', 'KANBAN_ARCHIVED_MAX_ROWS'] },
    { labelKey: 'settings.subgroup.aging', modules: ['kanban'], keyPrefix: 'KANBAN_AGING_' },
    { labelKey: 'settings.subgroup.display', modules: ['kanban'], keys: ['KANBAN_SWIMLANE_DEFAULT_GROUP', 'KANBAN_SWIMLANE_SEPARATOR_COLOR', 'KANBAN_LABEL_COLORS'] },
    { labelKey: 'settings.subgroup.ideabox', modules: ['ideabox'] },
  ],
  'fleet-monitor': [
    { labelKey: 'settings.subgroup.bb_signals', modules: ['blackboard'], keyPrefix: 'BB_SIGNAL_' },
    { labelKey: 'settings.subgroup.bb_stale', modules: ['blackboard'], keyPrefix: 'BB_STALE_' },
  ],
  adatmegorzs: [
    { labelKey: 'settings.subgroup.audit_logs', modules: ['audit'] },
    { labelKey: 'settings.subgroup.token_usage', modules: ['system'], keys: ['TOKEN_USAGE_RETENTION_DAYS', 'TOKEN_USAGE_DAILY_RETENTION_DAYS', 'TOKEN_USAGE_MONTHLY_RETENTION_DAYS'] },
    { labelKey: 'settings.subgroup.otel', modules: ['observability'] },
    { labelKey: 'settings.subgroup.backups', modules: ['backup'] },
  ],
}

function defMatchesRule(def, rule) {
  if (rule.modules && !rule.modules.includes(def.module)) return false
  if (rule.keys && !rule.keys.includes(def.key)) return false
  if (rule.keyPrefix && !def.key.startsWith(rule.keyPrefix)) return false
  if (rule.keyContains && !def.key.includes(rule.keyContains)) return false
  if (rule.keyExcludes && def.key.includes(rule.keyExcludes)) return false
  return true
}

// Appends defs to panel as one or more `.settings-group` blocks. Sections
// with no SECTION_SUBGROUPS entry render as a single flat group, same as
// before #953.
function renderSectionGroups(panel, sectionId, defs, isAdmin) {
  const rules = SECTION_SUBGROUPS[sectionId]
  if (!rules) {
    const group = document.createElement('div')
    group.className = 'settings-group'
    for (const def of defs) group.appendChild(buildSettingRow(def, isAdmin))
    panel.appendChild(group)
    return
  }

  const remaining = [...defs]
  for (const rule of rules) {
    const matched = []
    for (let i = remaining.length - 1; i >= 0; i--) {
      if (defMatchesRule(remaining[i], rule)) { matched.unshift(remaining[i]); remaining.splice(i, 1) }
    }
    if (!matched.length) continue
    const group = document.createElement('div')
    group.className = 'settings-group'
    if (rule.labelKey) {
      const title = document.createElement('div')
      title.className = 'settings-group-title'
      title.textContent = t(rule.labelKey)
      group.appendChild(title)
    }
    for (const def of matched) group.appendChild(buildSettingRow(def, isAdmin))
    panel.appendChild(group)
  }

  if (remaining.length) {
    const group = document.createElement('div')
    group.className = 'settings-group'
    for (const def of remaining) group.appendChild(buildSettingRow(def, isAdmin))
    panel.appendChild(group)
  }
}

export async function loadSettings() {
  // Wire banner buttons once; refresh banner visibility on every settings open.
  wireAuthBanner()
  initAuthBanner()

  const gen = ++_loadGen

  const tabNav = document.getElementById('settingsTabNav')
  const tabPanels = document.getElementById('settingsTabPanels')
  if (!tabNav || !tabPanels) return

  // Park the auth card back outside the panels before wiping them: a previous
  // loadSettings run moved it INTO the Security panel, and clearing
  // tabPanels.innerHTML with the card still inside would destroy the node.
  const parkedAuthCard = document.getElementById('authCard')
  if (parkedAuthCard) {
    parkedAuthCard.hidden = true
    tabNav.parentElement.insertBefore(parkedAuthCard, tabNav)
  }

  tabNav.innerHTML = `<span style="color:var(--text-muted);font-size:13px;padding:12px 0;display:inline-block">${t('settings.loading')}</span>`
  tabPanels.innerHTML = ''
  settingsDirty.clear()
  updateSettingsSaveBar()

  renderAuthCard()

  try {
    const [res, authStatus] = await Promise.all([fetch('/api/settings'), fetchAuthStatus()])
    if (!res.ok) throw new Error('fetch failed')
    const { settings } = await res.json()
    // Same "global admin" convention as admin-b2b.js/tenant-selector.js/
    // workspace-docs.js: editing a secret:true row is gated to this, not just
    // role==='admin', to match how every other fleet-wide-only control in
    // this dashboard already decides visibility.
    const isAdmin = authStatus?.role === 'admin' && authStatus?.tenant_id === null

    // A newer loadSettings() call started while we were fetching: bail out to
    // avoid clobbering the DOM that the newer call is building.
    if (gen !== _loadGen) return

    const byModule = new Map()
    for (const s of settings) {
      if (!byModule.has(s.module)) byModule.set(s.module, [])
      byModule.get(s.module).push(s)
    }

    tabNav.innerHTML = ''
    tabPanels.innerHTML = ''

    if (byModule.size === 0) {
      tabPanels.innerHTML = `<p style="padding:24px;color:var(--text-muted);font-size:13px">${t('settings.empty')}</p>`
      // No tabs to host the Security panel: fall back to showing the auth card
      // in its static spot above the (empty) tab area.
      const orphanAuthCard = document.getElementById('authCard')
      if (orphanAuthCard) orphanAuthCard.hidden = false
      return
    }

    // Registry keys declared with module:'security' render inside the
    // Csatornák section (below the auth card) instead of getting their own
    // tab (#953: folded the former standalone Security tab into it).
    const securityDefs = byModule.get('security') ?? []
    byModule.delete('security')

    // module:'claude-plans' is just the CLAUDE_ROTATION_ENABLED toggle (PR2b)
    // -- it renders below the plan-list widget in the merged Budgetek &
    // csomagok tab, same pattern as securityDefs above.
    const claudePlansDefs = byModule.get('claude-plans') ?? []
    byModule.delete('claude-plans')

    // Fan every remaining registry key out into its section (SECTION_ORDER).
    // A module this table doesn't know about yet (MODULE_TO_SECTION miss)
    // falls back to its own standalone tab, keyed by the module name --
    // same as the pre-#953 per-module tab behaviour -- so a future registry
    // addition always renders instead of silently vanishing.
    const sectionDefs = new Map(SECTION_ORDER.map((id) => [id, []]))
    const extraSections = []
    for (const [mod, defs] of byModule) {
      for (const def of defs) {
        let sectionId = sectionOf(def)
        if (!sectionId) {
          sectionId = mod
          if (!sectionDefs.has(sectionId)) { sectionDefs.set(sectionId, []); extraSections.push(sectionId) }
        }
        sectionDefs.get(sectionId).push(def)
      }
    }

    const allModules = [...SECTION_ORDER, ...extraSections, 'autonomy', 'model-profiles', 'budgetek-csomagok', 'model-fallback']
    const savedTab = localStorage.getItem(SETTINGS_ACTIVE_TAB_KEY) || allModules[0]
    const activeTab = allModules.includes(savedTab) ? savedTab : allModules[0]

    // Build a tab button + panel per section (fixed 7, plus any fallback
    // per-module tab for an unmapped future module).
    for (const sectionId of [...SECTION_ORDER, ...extraSections]) {
      const defs = sectionDefs.get(sectionId) ?? []
      const btn = document.createElement('button')
      btn.className = 'tab-btn' + (sectionId === activeTab ? ' active' : '')
      btn.dataset.tab = sectionId
      btn.textContent = settingsModuleLabel(sectionId)
      btn.addEventListener('click', () => activateSettingsTab(sectionId))
      tabNav.appendChild(btn)

      const panel = document.createElement('div')
      panel.className = 'tab-panel'
      panel.id = `settings-panel-${sectionId}`
      panel.hidden = sectionId !== activeTab

      // Csatornák hosts the auth card -- browser login, password change,
      // device keys -- plus any module:'security' registry keys, at the top
      // of the panel, above the channels registry rows below.
      if (sectionId === 'csatornak') {
        const authCard = document.getElementById('authCard')
        if (authCard) {
          panel.appendChild(authCard)
          authCard.hidden = false
        }
        if (securityDefs.length) {
          const group = document.createElement('div')
          group.className = 'settings-group'
          for (const def of securityDefs) {
            group.appendChild(buildSettingRow(def, isAdmin))
          }
          panel.appendChild(group)
        }

        // Egress allowlist (migration 0056): the WebFetch egress-gate hook's
        // runtime domain/prefix list, previously hand-edited as
        // store/egress-allowlist.json. Add/delete are admin-only, in the UI
        // AND enforced server-side (a tenant-scoped non-admin write would
        // still expand what every tenant's WebFetch calls can reach, since
        // the hook enforces one fleet-wide union, not a per-tenant list).
        // Everyone with access to this tab can see the current (own-tenant)
        // list read-only.
        const egressTitle = document.createElement('div')
        egressTitle.className = 'settings-group-title'
        egressTitle.textContent = t('settings.egress.title')
        panel.appendChild(egressTitle)

        if (isAdmin) {
          const egressForm = document.createElement('div')
          egressForm.style.cssText = 'display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;align-items:center'
          egressForm.innerHTML = `
            <input id="egressAllowlistValueInput" type="text" placeholder="${escapeHtml(t('settings.egress.value_placeholder'))}" style="flex:1;min-width:220px">
            <select id="egressAllowlistTypeInput">
              <option value="domain">${escapeHtml(t('settings.egress.type.domain'))}</option>
              <option value="prefix">${escapeHtml(t('settings.egress.type.prefix'))}</option>
              <option value="quarantine_domain">${escapeHtml(t('settings.egress.type.quarantine_domain'))}</option>
            </select>
            <button class="btn" data-variant="primary" data-size="compact" id="egressAllowlistAddBtn">${escapeHtml(t('settings.egress.add_btn'))}</button>
          `
          panel.appendChild(egressForm)
        }

        const egressFilterWrap = document.createElement('div')
        egressFilterWrap.style.cssText = 'margin-bottom:8px'
        egressFilterWrap.innerHTML = `<input id="egressAllowlistFilterInput" type="text" placeholder="${escapeHtml(t('settings.egress.filter_placeholder'))}" style="width:100%;max-width:320px">`
        panel.appendChild(egressFilterWrap)

        const egressTableWrap = document.createElement('div')
        egressTableWrap.className = 'table-wrap'
        egressTableWrap.style.cssText = 'margin-bottom:28px;max-height:420px;overflow-y:auto'
        egressTableWrap.innerHTML = `
          <table class="table" data-size="compact">
            <thead><tr>
              <th>${t('settings.egress.col.value')}</th>
              <th>${t('settings.egress.col.type')}</th>
              <th>${t('settings.egress.col.tenant')}</th>
              <th>${t('settings.egress.col.added_by')}</th>
              ${isAdmin ? '<th></th>' : ''}
            </tr></thead>
            <tbody id="egressAllowlistTbody"></tbody>
          </table>`
        panel.appendChild(egressTableWrap)

        if (sectionId === activeTab) loadEgressAllowlistTable()
      }

      renderSectionGroups(panel, sectionId, defs, isAdmin)
      tabPanels.appendChild(panel)
    }

    // Autonomy tab
    {
      const mod = 'autonomy'
      const btn = document.createElement('button')
      btn.className = 'tab-btn' + (mod === activeTab ? ' active' : '')
      btn.dataset.tab = mod
      btn.textContent = settingsModuleLabel(mod)
      btn.addEventListener('click', () => activateSettingsTab(mod))
      tabNav.appendChild(btn)

      const panel = document.createElement('div')
      panel.className = 'tab-panel'
      panel.id = `settings-panel-${mod}`
      panel.hidden = mod !== activeTab

      const legend = document.createElement('div')
      legend.className = 'autonomy-legend'
      legend.innerHTML = `
        <div class="autonomy-legend-item"><span class="autonomy-level-dot" style="background:var(--text-muted)"></span><span><strong>1</strong> ${t('autonomy.level.1')}</span></div>
        <div class="autonomy-legend-item"><span class="autonomy-level-dot" style="background:var(--accent)"></span><span><strong>2</strong> ${t('autonomy.level.2')}</span></div>
        <div class="autonomy-legend-item"><span class="autonomy-level-dot" style="background:var(--success)"></span><span><strong>3</strong> ${t('autonomy.level.3')}</span></div>
      `
      panel.appendChild(legend)

      const grid = document.createElement('div')
      grid.className = 'autonomy-grid'
      grid.id = 'settingsAutonomyGrid'
      panel.appendChild(grid)

      const footer = document.createElement('p')
      footer.className = 'autonomy-footer'
      footer.id = 'settingsAutonomyUpdatedAt'
      panel.appendChild(footer)

      const refreshBtn = document.createElement('button')
      refreshBtn.className = 'btn'
      refreshBtn.dataset.variant = 'secondary'
      refreshBtn.dataset.size = 'compact'
      refreshBtn.textContent = t('common.btn.refresh')
      refreshBtn.addEventListener('click', () => renderAutonomyContent(grid, footer))
      panel.appendChild(refreshBtn)

      tabPanels.appendChild(panel)

      if (mod === activeTab) {
        renderAutonomyContent(grid, footer)
      }
    }

    // Model profiles tab (synthetic, like autonomy): edits the
    // model_profile_map DB table (deployment-local profile-id -> model-id
    // mapping the runner reads at agent-spawn time).
    {
      const mod = 'model-profiles'
      const btn = document.createElement('button')
      btn.className = 'tab-btn' + (mod === activeTab ? ' active' : '')
      btn.dataset.tab = mod
      btn.textContent = settingsModuleLabel(mod)
      btn.addEventListener('click', () => activateSettingsTab(mod))
      tabNav.appendChild(btn)

      const panel = document.createElement('div')
      panel.className = 'tab-panel'
      panel.id = `settings-panel-${mod}`
      panel.hidden = mod !== activeTab

      const grid = document.createElement('div')
      grid.className = 'settings-group'
      grid.id = 'settingsModelProfilesGrid'
      panel.appendChild(grid)

      const footer = document.createElement('p')
      footer.className = 'autonomy-footer'
      footer.id = 'settingsModelProfilesUpdatedAt'
      panel.appendChild(footer)

      const refreshBtn = document.createElement('button')
      refreshBtn.className = 'btn'
      refreshBtn.dataset.variant = 'secondary'
      refreshBtn.dataset.size = 'compact'
      refreshBtn.textContent = t('common.btn.refresh')
      refreshBtn.addEventListener('click', () => renderModelProfilesContent(grid, footer))
      panel.appendChild(refreshBtn)

      tabPanels.appendChild(panel)

      if (mod === activeTab) {
        renderModelProfilesContent(grid, footer)
      }
    }

    // Budgetek & csomagok tab (synthetic, like autonomy): #953 merges the
    // former standalone CostOps and Claude Plans tabs into one panel with two
    // labelled subsections, reusing their existing settings.module.* labels
    // as subsection headers. Same widgets, same DOM ids
    // (costopsBudgetsTbody / claudePlansBody) -- only their location moved.
    {
      const mod = 'budgetek-csomagok'
      const btn = document.createElement('button')
      btn.className = 'tab-btn' + (mod === activeTab ? ' active' : '')
      btn.dataset.tab = mod
      btn.textContent = settingsModuleLabel(mod)
      btn.addEventListener('click', () => activateSettingsTab(mod))
      tabNav.appendChild(btn)

      const panel = document.createElement('div')
      panel.className = 'tab-panel'
      panel.id = `settings-panel-${mod}`
      panel.hidden = mod !== activeTab

      // --- CostOps budgets subsection ---
      const costopsTitle = document.createElement('div')
      costopsTitle.className = 'settings-group-title'
      costopsTitle.textContent = t('settings.module.costops')
      panel.appendChild(costopsTitle)

      const toolbar = document.createElement('div')
      toolbar.style.cssText = 'margin-bottom:12px'
      const addBtn = document.createElement('button')
      addBtn.className = 'btn'
      addBtn.dataset.variant = 'primary'
      addBtn.dataset.size = 'compact'
      addBtn.textContent = t('settings.costops.add_btn')
      addBtn.addEventListener('click', () => openCostopsBudgetModal(null))
      toolbar.appendChild(addBtn)
      panel.appendChild(toolbar)

      const tableWrap = document.createElement('div')
      tableWrap.className = 'table-wrap'
      tableWrap.style.cssText = 'margin-bottom:28px'
      tableWrap.innerHTML = `
        <table class="table" data-size="compact">
          <thead><tr>
            <th>${t('settings.costops.col.name')}</th>
            <th>${t('settings.costops.col.scope')}</th>
            <th>${t('settings.costops.col.amount')}</th>
            <th>${t('settings.costops.col.status')}</th>
            <th></th>
          </tr></thead>
          <tbody id="costopsBudgetsTbody"></tbody>
        </table>`
      panel.appendChild(tableWrap)

      // --- Claude Plans subsection ---
      const plansTitle = document.createElement('div')
      plansTitle.className = 'settings-group-title'
      plansTitle.textContent = t('settings.module.claude-plans')
      panel.appendChild(plansTitle)

      const body = document.createElement('div')
      body.className = 'settings-group'
      body.id = 'claudePlansBody'
      panel.appendChild(body)

      if (claudePlansDefs.length) {
        const group = document.createElement('div')
        group.className = 'settings-group'
        for (const def of claudePlansDefs) {
          group.appendChild(buildSettingRow(def, isAdmin))
        }
        panel.appendChild(group)
      }

      tabPanels.appendChild(panel)

      if (mod === activeTab) {
        loadCostopsBudgetsTable()
        renderClaudePlansPanel(body)
      }
    }

    // Model-fallback-on-limit tab (#985 group 5/8, synthetic like autonomy/
    // budgetek-csomagok above): enable toggle + chain editor + revert-after
    // field over the model_fallback_* system_config rows, via
    // GET/PUT /api/model-fallback.
    {
      const mod = 'model-fallback'
      const btn = document.createElement('button')
      btn.className = 'tab-btn' + (mod === activeTab ? ' active' : '')
      btn.dataset.tab = mod
      btn.textContent = settingsModuleLabel(mod)
      btn.addEventListener('click', () => activateSettingsTab(mod))
      tabNav.appendChild(btn)

      const panel = document.createElement('div')
      panel.className = 'tab-panel'
      panel.id = `settings-panel-${mod}`
      panel.hidden = mod !== activeTab

      const body = document.createElement('div')
      body.id = 'modelFallbackBody'
      panel.appendChild(body)

      tabPanels.appendChild(panel)

      if (mod === activeTab) renderModelFallbackPanel(body)
    }
  } catch (err) {
    tabPanels.innerHTML = `<p style="padding:24px;color:var(--danger)">${t('settings.error')}</p>`
  }
}

function activateSettingsTab(mod) {
  document.querySelectorAll('#settingsTabNav .tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === mod)
  })
  document.querySelectorAll('#settingsTabPanels .tab-panel').forEach(panel => {
    panel.hidden = panel.id !== `settings-panel-${mod}`
  })
  localStorage.setItem(SETTINGS_ACTIVE_TAB_KEY, mod)

  if (mod === 'autonomy') {
    const grid = document.getElementById('settingsAutonomyGrid')
    const footer = document.getElementById('settingsAutonomyUpdatedAt')
    if (grid && !grid.innerHTML.trim()) renderAutonomyContent(grid, footer)
  }
  if (mod === 'model-profiles') {
    const grid = document.getElementById('settingsModelProfilesGrid')
    const footer = document.getElementById('settingsModelProfilesUpdatedAt')
    if (grid && !grid.innerHTML.trim()) renderModelProfilesContent(grid, footer)
  }
  if (mod === 'budgetek-csomagok') {
    loadCostopsBudgetsTable()
    const body = document.getElementById('claudePlansBody')
    if (body && !body.innerHTML.trim()) renderClaudePlansPanel(body)
  }
  if (mod === 'csatornak') {
    const tbody = document.getElementById('egressAllowlistTbody')
    if (tbody && !tbody.innerHTML.trim()) loadEgressAllowlistTable()
  }
  if (mod === 'model-fallback') {
    const body = document.getElementById('modelFallbackBody')
    if (body && !body.innerHTML.trim()) renderModelFallbackPanel(body)
  }
}

// Claude Plans tab (PR2b): plan-list + add-form widget over
// store/claude-plans.json, plus GET /api/claude-plans/state for the
// active-plan / last-known-usage badges. The "active" dot reflects the MAIN
// agent's entry in activePlanByAgent (PR2c, design decision #1: the state is
// per-agent, but this tab only shows the one that also drives the dashboard
// header). There is still no manual rotate button here: this tab lets the
// operator view and hand-edit the registry, the same way it already lets
// them for store/claude-plans.json by hand; actual rotation is triggered by
// the heartbeat script or POST /api/claude-plans/rotate directly.
async function renderClaudePlansPanel(body) {
  body.innerHTML = `
    <p style="color:var(--text-muted);font-size:13px;margin:0 0 16px">${t('settings.claude_plans.intro')}</p>
    <div id="claudePlansList"></div>
    <div class="claude-plans-add-form">
      <div class="form-row">
        <div class="form-group" style="flex:1">
          <label>${t('settings.claude_plans.form.id')}</label>
          <input id="cpFormId" placeholder="personal-2">
        </div>
        <div class="form-group" style="flex:1">
          <label>${t('settings.claude_plans.form.label')}</label>
          <input id="cpFormLabel" placeholder="Second Pro">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group" style="flex:2">
          <label>${t('settings.claude_plans.form.config_dir')}</label>
          <input id="cpFormConfigDir" placeholder="~/.claude-second">
        </div>
        <div class="form-group" style="flex:1">
          <label>${t('settings.claude_plans.form.type')}</label>
          <select id="cpFormType">
            <option value="personal">${t('settings.claude_plans.form.type_personal')}</option>
            <option value="team">${t('settings.claude_plans.form.type_team')}</option>
          </select>
        </div>
      </div>
      <label class="claude-plans-checkbox-row">
        <input type="checkbox" id="cpFormChannelsAllowed" checked>
        <span>${t('settings.claude_plans.form.channels_allowed')}</span>
      </label>
      <div id="cpFormError" class="settings-row-error" hidden></div>
      <button class="btn" data-variant="secondary" data-size="compact" id="cpFormAddBtn" style="margin-top:12px">${t('settings.claude_plans.form.add_btn')}</button>
    </div>
  `

  document.getElementById('cpFormAddBtn').addEventListener('click', () => addClaudePlan())
  for (const id of ['cpFormId', 'cpFormLabel', 'cpFormConfigDir']) {
    document.getElementById(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') addClaudePlan() })
  }

  await loadClaudePlansList()
}

async function addClaudePlan() {
  const errEl = document.getElementById('cpFormError')
  errEl.hidden = true
  const id = document.getElementById('cpFormId').value.trim()
  const label = document.getElementById('cpFormLabel').value.trim()
  const configDir = document.getElementById('cpFormConfigDir').value.trim()
  const planType = document.getElementById('cpFormType').value
  const channelsAllowed = document.getElementById('cpFormChannelsAllowed').checked

  if (!id || !label || !configDir) {
    errEl.textContent = t('settings.claude_plans.form.error_required')
    errEl.hidden = false
    return
  }

  try {
    const res = await fetch('/api/claude-plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, label, configDir, planType, channelsAllowed }),
    })
    const data = await res.json()
    if (!res.ok) {
      errEl.textContent = getErrorMessage(data, t('settings.claude_plans.form.error_generic'))
      errEl.hidden = false
      return
    }
    document.getElementById('cpFormId').value = ''
    document.getElementById('cpFormLabel').value = ''
    document.getElementById('cpFormConfigDir').value = ''
    document.getElementById('cpFormChannelsAllowed').checked = true
    await loadClaudePlansList()
  } catch {
    errEl.textContent = t('settings.claude_plans.form.error_generic')
    errEl.hidden = false
  }
}

async function deleteClaudePlan(id) {
  if (!confirm(t('settings.claude_plans.confirm_delete', { id }))) return
  await fetch(`/api/claude-plans/${encodeURIComponent(id)}`, { method: 'DELETE' })
  await loadClaudePlansList()
}

async function loadClaudePlansList() {
  const list = document.getElementById('claudePlansList')
  if (!list) return
  list.innerHTML = `<p style="color:var(--text-muted);font-size:13px">${t('common.loading')}</p>`
  try {
    const [plansRes, stateRes] = await Promise.all([
      fetch('/api/claude-plans'),
      fetch('/api/claude-plans/state'),
    ])
    const plans = plansRes.ok ? await plansRes.json() : []
    const state = stateRes.ok ? await stateRes.json() : { activePlanByAgent: {}, plans: {} }

    if (!plans.length) {
      list.innerHTML = `<p style="color:var(--text-muted);font-size:13px">${t('settings.claude_plans.empty')}</p>`
      return
    }

    list.innerHTML = ''
    for (const plan of plans) {
      const observed = state.plans?.[plan.id]
      const fiveHour = observed?.windows?.five_hour
      const isActive = state.activePlanByAgent?.[mainAgentId()] === plan.id

      const row = document.createElement('div')
      row.className = 'claude-plan-row'

      const main = document.createElement('div')
      main.style.flex = '1'
      const mainLine = document.createElement('div')
      mainLine.className = 'claude-plan-row-main'
      mainLine.innerHTML = `
        ${isActive ? `<span class="claude-plan-active-dot" title="${t('settings.claude_plans.active')}"></span>` : ''}
        <strong>${escapeHtml(plan.label)}</strong>
        <span class="claude-plan-badge">${plan.planType === 'team' ? t('settings.claude_plans.form.type_team') : t('settings.claude_plans.form.type_personal')}</span>
        ${!plan.channelsAllowed ? `<span class="claude-plan-badge claude-plan-badge-muted">${t('settings.claude_plans.no_channels')}</span>` : ''}
        ${fiveHour ? `<span class="claude-plan-badge">${t('settings.claude_plans.last_known', { pct: Math.round(fiveHour.usedPercent) })}</span>` : ''}
      `
      main.appendChild(mainLine)

      const meta = document.createElement('div')
      meta.className = 'claude-plan-row-meta'
      meta.textContent = `${plan.id} · ${plan.configDir}`
      main.appendChild(meta)

      row.appendChild(main)

      const delBtn = document.createElement('button')
      delBtn.className = 'claude-plan-delete'
      delBtn.title = t('common.btn.delete')
      delBtn.textContent = '×'
      delBtn.addEventListener('click', () => deleteClaudePlan(plan.id))
      row.appendChild(delBtn)

      list.appendChild(row)
    }
  } catch {
    list.innerHTML = `<p style="color:var(--danger);font-size:13px">${t('settings.error')}</p>`
  }
}

function buildSettingRow(def, isAdmin) {
  const row = document.createElement('div')
  row.className = 'settings-row'

  const info = document.createElement('div')
  info.className = 'settings-row-info'

  const title = document.createElement('div')
  title.className = 'settings-row-key'
  title.textContent = def.key
  if (def.secret) {
    const badge = document.createElement('span')
    badge.className = 'settings-secret-badge'
    badge.textContent = t('settings.secret_badge')
    title.appendChild(badge)
  }
  if (def.envOnly) {
    const badge = document.createElement('span')
    badge.className = 'settings-envonly-badge'
    badge.textContent = t('settings.envonly_badge')
    title.appendChild(badge)
  }
  // A read-only key never takes a saved value, so "restart required" would suggest a save does something: no badge there.
  if (rowFlags(def).restartBadge) {
    const badge = document.createElement('span')
    badge.className = 'settings-restart-badge'
    badge.textContent = t('settings.restart_badge')
    title.appendChild(badge)
  }
  info.appendChild(title)

  const desc = document.createElement('div')
  desc.className = 'settings-row-desc'
  // Never the raw key: with no translation the registry description (the code's own text) is shown.
  desc.textContent = settingDescText(def)
  info.appendChild(desc)

  // Env-only keys are read from the .env file: the API refuses them, so the field is shown but disabled.
  if (def.envOnly) {
    const envHint = document.createElement('div')
    envHint.className = 'settings-row-desc'
    // Only a key the registry marks requiresRestart waits for a restart; the others are re-read per call.
    envHint.textContent = t(def.requiresRestart ? 'settings.envonly_hint' : 'settings.envonly_hint_live')
    info.appendChild(envHint)
  }

  // A stored RBAC_MODE shadow that is not what the gate runs (an unlogged row, the env brake, a read
  // error): the row reports the live mode as its value and says why the stored one is not in force.
  if (def.reason) {
    const diverges = document.createElement('div')
    diverges.className = 'settings-row-error'
    diverges.textContent = t('settings.rbac_mode.diverges.' + def.reason, { stored: def.stored ?? '' })
    info.appendChild(diverges)
  }

  const meta = document.createElement('div')
  meta.className = 'settings-row-meta'
  const metaParts = []
  if (Array.isArray(def.valueSet) && def.valueSet.length) metaParts.push(t('settings.meta.values') + ': ' + def.valueSet.join(', '))
  if (def.type === 'int' && (def.min !== undefined || def.max !== undefined)) {
    metaParts.push(t('settings.meta.range') + ': ' + (def.min ?? '–') + '–' + (def.max ?? '–'))
  }
  if (def.type === 'color') metaParts.push(t('settings.meta.format') + ': #rrggbb')
  metaParts.push(t('settings.meta.default') + ': ' + def.default)
  meta.textContent = metaParts.join(' · ')
  info.appendChild(meta)

  row.appendChild(info)

  const editor = document.createElement('div')
  editor.className = 'settings-row-editor'

  const originalValue = String(def.value)
  let valueInput
  if (Array.isArray(def.valueSet) && def.valueSet.length) {
    valueInput = document.createElement('select')
    valueInput.className = 'input'
    // the value in force is shown even when it is off the list (see settings-enum-options.js)
    for (const opt of enumOptions(def.valueSet, originalValue)) {
      const o = document.createElement('option')
      o.value = opt
      o.textContent = opt
      valueInput.appendChild(o)
    }
    valueInput.value = originalValue
  } else if (def.type === 'boolean') {
    valueInput = document.createElement('input')
    valueInput.type = 'checkbox'
    valueInput.className = 'settings-toggle'
    valueInput.checked = String(def.value) === '1'
  } else if (def.type === 'color') {
    valueInput = document.createElement('input')
    valueInput.type = 'color'
    valueInput.className = 'settings-color-input'
    valueInput.value = def.value
  } else if (def.type === 'int') {
    valueInput = document.createElement('input')
    valueInput.type = 'number'
    valueInput.className = 'input'
    if (def.min !== undefined) valueInput.min = def.min
    if (def.max !== undefined) valueInput.max = def.max
    valueInput.value = def.value
  } else if (def.secret) {
    // Masked global secret (SETTINGS_REGISTRY secret:true, e.g. the main
    // agent's TELEGRAM_BOT_TOKEN/ALLOWED_CHAT_ID). The value from GET is
    // always the literal '***' mask -- editing it types a real new value;
    // leaving it untouched keeps the dirty-check no-op so it never re-posts
    // the mask. Admin-only, same "global admin" gate as the rest of this
    // dashboard (admin-b2b.js, tenant-selector.js, workspace-docs.js).
    valueInput = document.createElement('input')
    valueInput.type = 'password'
    valueInput.autocomplete = 'new-password'
    valueInput.className = 'input'
    valueInput.value = def.value
    valueInput.disabled = !isAdmin
    if (!isAdmin) valueInput.title = t('settings.secret_readonly_hint')
  } else {
    valueInput = document.createElement('input')
    valueInput.type = 'text'
    valueInput.className = 'input'
    valueInput.value = def.value
  }
  // Env-only: the value is not editable here, so it never becomes a dirty row.
  if (def.envOnly) valueInput.disabled = true
  valueInput.dataset.settingKey = def.key
  valueInput.dataset.settingType = def.type
  valueInput.dataset.originalValue = originalValue
  editor.appendChild(valueInput)

  const errorEl = document.createElement('div')
  errorEl.className = 'settings-row-error'
  editor.appendChild(errorEl)

  valueInput.addEventListener('input', () => markSettingDirty(def.key, valueInput, originalValue, def.type, errorEl))
  valueInput.addEventListener('change', () => markSettingDirty(def.key, valueInput, originalValue, def.type, errorEl))

  row.appendChild(editor)
  return row
}

async function saveAllSettings() {
  if (settingsDirty.size === 0) return
  // Switching the RBAC gate to shadow turns a protection off: never without an explicit confirmation.
  const rbacEntry = settingsDirty.get('RBAC_MODE')
  if (rbacEntry && settingInputValue(rbacEntry.input, rbacEntry.type) === 'shadow' && !confirm(t('settings.rbac_mode.confirm_loosen'))) return
  const btn = document.getElementById('settingsSaveAllBtn')
  if (btn) { btn.disabled = true; btn.textContent = t('settings.save_btn.saving') }

  const errors = []
  let needsRestart = false

  for (const [key, { input, type, errorEl }] of settingsDirty) {
    errorEl.textContent = ''
    const raw = type === 'int' ? Number(input.value) : settingInputValue(input, type)
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value: raw }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        errorEl.textContent = getErrorMessage(data, 'Hiba')
        errors.push(`${key}: ${getErrorMessage(data, 'hiba')}`)
      } else {
        input.dataset.originalValue = String(raw)
        if (data.requiresRestart) needsRestart = true
      }
    } catch {
      errorEl.textContent = 'Kapcsolati hiba'
      errors.push(`${key}: kapcsolati hiba`)
    }
  }

  // Remove successfully saved keys from dirty map
  for (const [key, { input, type }] of settingsDirty) {
    if (settingInputValue(input, type) === input.dataset.originalValue) settingsDirty.delete(key)
  }
  updateSettingsSaveBar()

  if (btn) { btn.disabled = false; btn.textContent = t('settings.btn.save') }
  if (errors.length) {
    showToast(t('settings.toast.partial_error'), 'error')
  } else {
    showToast(needsRestart ? t('settings.toast.saved_restart') : t('settings.toast.saved'))
  }
}

function resetAllSettings() {
  for (const [key, { input, originalValue }] of settingsDirty) {
    input.value = originalValue
    const errorEl = document.querySelector(`[data-setting-key="${key}"]`)?.closest('.settings-row')?.querySelector('.settings-row-error')
    if (errorEl) errorEl.textContent = ''
  }
  settingsDirty.clear()
  updateSettingsSaveBar()
}

document.getElementById('settingsSaveAllBtn')?.addEventListener('click', saveAllSettings)
document.getElementById('settingsResetBtn')?.addEventListener('click', resetAllSettings)

// ── CostOps budgets (Settings tab) ──────────────────────────────────────────

function openCostopsModal(id) {
  const m = document.getElementById(id)
  if (m) { m.hidden = false; m.classList.add('active') }
}
function closeCostopsModal(id) {
  const m = document.getElementById(id)
  if (m) { m.classList.remove('active'); m.hidden = true }
}
document.addEventListener('click', (e) => {
  const closeId = e.target.closest('[data-close="costopsBudgetModal"]')?.dataset.close
  if (closeId) closeCostopsModal(closeId)
})

let costopsEditingId = null

function updateCostopsScopeRefField() {
  const scope = document.getElementById('costopsBudgetScopeInput')?.value
  const group = document.getElementById('costopsBudgetScopeRefGroup')
  const label = document.getElementById('costopsBudgetScopeRefLabel')
  if (!group || !label) return
  if (scope === 'agent') {
    group.style.display = ''
    label.textContent = t('settings.costops.field.scope_ref.agent')
  } else if (scope === 'tenant') {
    group.style.display = ''
    label.textContent = t('settings.costops.field.scope_ref.tenant')
  } else {
    group.style.display = 'none'
  }
}
document.getElementById('costopsBudgetScopeInput')?.addEventListener('change', updateCostopsScopeRefField)

function openCostopsBudgetModal(budget) {
  costopsEditingId = budget ? budget.id : null
  document.getElementById('costopsBudgetModalTitle').textContent =
    budget ? t('settings.costops.modal.edit_title') : t('settings.costops.modal.add_title')
  const idInput = document.getElementById('costopsBudgetIdInput')
  idInput.value = budget ? budget.id : ''
  idInput.disabled = !!budget
  document.getElementById('costopsBudgetNameInput').value = budget?.name ?? ''
  document.getElementById('costopsBudgetScopeInput').value = budget?.scope ?? 'global'
  document.getElementById('costopsBudgetScopeRefInput').value = budget?.scope_ref ?? ''
  document.getElementById('costopsBudgetAmountInput').value = budget?.amount ?? ''
  document.getElementById('costopsBudgetWarningInput').value = budget?.warning_threshold ?? 0.8
  document.getElementById('costopsBudgetHardInput').value = budget?.hard_threshold ?? 1.0
  document.getElementById('costopsBudgetBlockOnHardInput').checked = !!budget?.block_on_hard
  updateCostopsScopeRefField()
  openCostopsModal('costopsBudgetModal')
}

async function saveCostopsBudget() {
  const id = document.getElementById('costopsBudgetIdInput').value.trim()
  const body = {
    name: document.getElementById('costopsBudgetNameInput').value.trim() || undefined,
    scope: document.getElementById('costopsBudgetScopeInput').value,
    scope_ref: document.getElementById('costopsBudgetScopeRefInput').value.trim() || undefined,
    amount: Number(document.getElementById('costopsBudgetAmountInput').value),
    warning_threshold: Number(document.getElementById('costopsBudgetWarningInput').value),
    hard_threshold: Number(document.getElementById('costopsBudgetHardInput').value),
    block_on_hard: document.getElementById('costopsBudgetBlockOnHardInput').checked,
  }
  const isEdit = !!costopsEditingId
  const url = isEdit ? `/api/costops/budgets/${encodeURIComponent(costopsEditingId)}` : '/api/costops/budgets'
  const method = isEdit ? 'PUT' : 'POST'
  if (!isEdit) body.id = id

  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await res.json()
    if (!res.ok) {
      showToast(data.hint || getErrorMessage(data) || t('settings.costops.toast.error'), 'error')
      return
    }
    closeCostopsModal('costopsBudgetModal')
    showToast(t('settings.costops.toast.saved'))
    loadCostopsBudgetsTable()
  } catch {
    showToast(t('settings.costops.toast.error'), 'error')
  }
}
document.getElementById('costopsBudgetSaveBtn')?.addEventListener('click', saveCostopsBudget)

async function deleteCostopsBudget(id) {
  if (!window.confirm(t('settings.costops.confirm_delete', { id }))) return
  try {
    const res = await fetch(`/api/costops/budgets/${encodeURIComponent(id)}`, { method: 'DELETE' })
    if (!res.ok) { showToast(t('settings.costops.toast.error'), 'error'); return }
    showToast(t('settings.costops.toast.deleted'))
    loadCostopsBudgetsTable()
  } catch {
    showToast(t('settings.costops.toast.error'), 'error')
  }
}

async function loadCostopsBudgetsTable() {
  const tbody = document.getElementById('costopsBudgetsTbody')
  if (!tbody) return
  tbody.innerHTML = `<tr><td colspan="5" style="color:var(--text-muted)">${t('settings.loading')}</td></tr>`
  let budgets = []
  try {
    const res = await fetch('/api/costops/budgets')
    if (!res.ok) {
      tbody.innerHTML = `<tr><td colspan="5" style="color:var(--danger)">${t('settings.costops.toast.error')}</td></tr>`
      return
    }
    budgets = (await res.json()).budgets || []
  } catch {
    tbody.innerHTML = `<tr><td colspan="5" style="color:var(--danger)">${t('settings.costops.toast.error')}</td></tr>`
    return
  }

  if (budgets.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" style="color:var(--text-muted)">${t('settings.costops.empty')}</td></tr>`
    return
  }

  tbody.innerHTML = budgets.map(b => `
    <tr data-budget-id="${escapeHtml(b.id)}">
      <td>${escapeHtml(b.name || b.id)}</td>
      <td>${escapeHtml(costopsBudgetScopeLabel(b))}</td>
      <td>${tuFormatCostopsAmount(b.spent)} / ${tuFormatCostopsAmount(b.amount)}</td>
      <td>${escapeHtml(b.level || 'ok')}${b.blocked ? ` · ${escapeHtml(t('tokenUsage.costops_blocked'))}` : ''}</td>
      <td style="text-align:right;white-space:nowrap">
        <button class="btn" data-variant="secondary" data-size="compact" data-action="edit">${escapeHtml(t('common.btn.edit'))}</button>
        <button class="btn" data-variant="danger" data-size="compact" data-action="delete">${escapeHtml(t('common.btn.delete'))}</button>
      </td>
    </tr>`).join('')

  tbody.querySelectorAll('tr[data-budget-id]').forEach(row => {
    const id = row.dataset.budgetId
    const budget = budgets.find(b => b.id === id)
    row.querySelector('[data-action="edit"]')?.addEventListener('click', () => openCostopsBudgetModal(budget))
    row.querySelector('[data-action="delete"]')?.addEventListener('click', () => deleteCostopsBudget(id))
  })
}

// Local formatter (settings.js doesn't import token-usage.js's tuFormatTokens)
function tuFormatCostopsAmount(n) {
  if (n == null || isNaN(n)) return '0'
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B'
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
  return String(n)
}

function costopsBudgetScopeLabel(budget) {
  if (budget.scope === 'agent') return t('tokenUsage.costops_scope_agent', { name: budget.scope_ref })
  if (budget.scope === 'tenant') return t('tokenUsage.costops_scope_tenant', { name: budget.scope_ref })
  return t('tokenUsage.costops_scope_global')
}

// === Model-fallback-on-limit (#985 group 5/8) ===============================
// GET/PUT /api/model-fallback over the model_fallback_* system_config rows.
// In-memory working copy of the chain array while editing; re-fetched fresh
// every time the panel is (re)rendered so a stale local edit never survives a
// tab switch.
async function renderModelFallbackPanel(bodyEl) {
  bodyEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">${t('settings.loading')}</p>`
  let cfg
  try {
    const res = await fetch('/api/model-fallback')
    if (!res.ok) throw new Error(String(res.status))
    cfg = await res.json()
  } catch {
    bodyEl.innerHTML = `<p style="color:var(--danger)">${t('settings.model_fallback.toast.error')}</p>`
    return
  }

  const chain = [...cfg.chain]
  // Snapshot of what was actually loaded, to diff the save payload against --
  // see the PUT handler below for why only genuinely CHANGED fields must be
  // sent (a fresh install's chain is a code-computed default, never an
  // explicit operator choice, until the operator actually edits it here).
  const loaded = { enabled: cfg.enabled, chain: [...cfg.chain], revertAfterMinutes: cfg.revertAfterMinutes }

  bodyEl.innerHTML = `
    <div class="settings-group-title">${t('settings.module.model-fallback')}</div>
    <p class="settings-row-desc" style="margin-bottom:16px">${t('settings.model_fallback.desc')}</p>
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-key">${t('settings.model_fallback.enabled_label')}</div>
        <div class="settings-row-desc">${t('settings.model_fallback.enabled_desc')}</div>
      </div>
      <div class="settings-row-editor">
        <input type="checkbox" id="modelFallbackEnabled" ${cfg.enabled ? 'checked' : ''} />
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-key">${t('settings.model_fallback.chain_label')}</div>
        <div class="settings-row-desc">${t('settings.model_fallback.chain_desc')}</div>
      </div>
    </div>
    <div id="modelFallbackChainList" style="margin:8px 0 16px"></div>
    <button class="btn" data-variant="secondary" data-size="compact" id="modelFallbackChainAddBtn">${t('settings.model_fallback.chain_add_btn')}</button>
    <div class="settings-row" style="margin-top:16px">
      <div class="settings-row-info">
        <div class="settings-row-key">${t('settings.model_fallback.revert_label')}</div>
        <div class="settings-row-desc">${t('settings.model_fallback.revert_desc')}</div>
      </div>
      <div class="settings-row-editor">
        <input type="number" class="input" id="modelFallbackRevertMinutes" min="1" value="${cfg.revertAfterMinutes}" style="width:100px" />
      </div>
    </div>
    <div style="margin-top:20px;display:flex;align-items:center;gap:12px">
      <button class="btn" data-variant="primary" id="modelFallbackSaveBtn">${t('common.btn.save')}</button>
      <span id="modelFallbackStatus" style="font-size:13px;color:var(--text-muted)"></span>
    </div>`

  function renderChainList() {
    const listEl = bodyEl.querySelector('#modelFallbackChainList')
    listEl.innerHTML = chain.map((model, i) => `
      <div class="settings-row" data-chain-idx="${i}">
        <div class="settings-row-editor" style="flex:1;gap:8px">
          <input type="text" class="input" data-role="model-input" value="${escapeHtml(model)}" style="flex:1" />
          <button class="btn" data-variant="secondary" data-size="compact" data-action="up" ${i === 0 ? 'disabled' : ''}>&uarr;</button>
          <button class="btn" data-variant="secondary" data-size="compact" data-action="down" ${i === chain.length - 1 ? 'disabled' : ''}>&darr;</button>
          <button class="btn" data-variant="danger" data-size="compact" data-action="remove" ${chain.length <= 2 ? 'disabled' : ''}>${t('common.btn.delete')}</button>
        </div>
      </div>`).join('')

    listEl.querySelectorAll('[data-chain-idx]').forEach((row) => {
      const i = Number(row.dataset.chainIdx)
      row.querySelector('[data-role="model-input"]').addEventListener('input', (e) => { chain[i] = e.target.value })
      row.querySelector('[data-action="up"]')?.addEventListener('click', () => {
        if (i === 0) return
        ;[chain[i - 1], chain[i]] = [chain[i], chain[i - 1]]
        renderChainList()
      })
      row.querySelector('[data-action="down"]')?.addEventListener('click', () => {
        if (i === chain.length - 1) return
        ;[chain[i + 1], chain[i]] = [chain[i], chain[i + 1]]
        renderChainList()
      })
      row.querySelector('[data-action="remove"]')?.addEventListener('click', () => {
        if (chain.length <= 2) return
        chain.splice(i, 1)
        renderChainList()
      })
    })
  }
  renderChainList()

  bodyEl.querySelector('#modelFallbackChainAddBtn').addEventListener('click', () => {
    chain.push('')
    renderChainList()
  })

  bodyEl.querySelector('#modelFallbackSaveBtn').addEventListener('click', async () => {
    const statusEl = bodyEl.querySelector('#modelFallbackStatus')
    const enabled = bodyEl.querySelector('#modelFallbackEnabled').checked
    const revertAfterMinutes = Number(bodyEl.querySelector('#modelFallbackRevertMinutes').value)
    const cleanedChain = chain.map((m) => m.trim()).filter((m) => m.length > 0)
    if (cleanedChain.length < 2) {
      showToast(t('settings.model_fallback.toast.chain_too_short'))
      return
    }
    // Only send fields that actually changed from what was loaded (mirrors
    // the server's own partial-write handling): a fresh install's chain is a
    // code-computed default until the operator explicitly edits it, and
    // sending it back unchanged would make the server persist it as if it
    // had been an explicit choice -- pinning today's default model forever,
    // even if the code-level default later changes for new installs.
    const dirty = {}
    if (enabled !== loaded.enabled) dirty.enabled = enabled
    if (JSON.stringify(cleanedChain) !== JSON.stringify(loaded.chain)) dirty.chain = cleanedChain
    if (revertAfterMinutes !== loaded.revertAfterMinutes) dirty.revertAfterMinutes = revertAfterMinutes

    if (Object.keys(dirty).length === 0) {
      showToast(t('settings.model_fallback.toast.no_changes'))
      return
    }

    statusEl.textContent = t('settings.model_fallback.saving')
    try {
      const res = await fetch('/api/model-fallback', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(dirty),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        statusEl.textContent = ''
        showToast(err.hint || t('settings.model_fallback.toast.error'))
        return
      }
      showToast(t('settings.model_fallback.toast.saved'))
      renderModelFallbackPanel(bodyEl)
    } catch {
      statusEl.textContent = ''
      showToast(t('settings.model_fallback.toast.error'))
    }
  })
}

// === Egress allowlist (Csatornák & Biztonság tab, migration 0056) ==========
let _egressAllowlistRows = []

async function loadEgressAllowlistTable() {
  const tbody = document.getElementById('egressAllowlistTbody')
  if (!tbody) return
  const colspan = document.getElementById('egressAllowlistAddBtn') ? 5 : 4
  tbody.innerHTML = `<tr><td colspan="${colspan}" style="color:var(--text-muted)">${t('settings.loading')}</td></tr>`
  try {
    const res = await fetch('/api/v1/egress-allowlist')
    if (!res.ok) {
      tbody.innerHTML = `<tr><td colspan="${colspan}" style="color:var(--danger)">${t('settings.egress.toast.error')}</td></tr>`
      return
    }
    _egressAllowlistRows = (await res.json()).rows || []
  } catch {
    tbody.innerHTML = `<tr><td colspan="${colspan}" style="color:var(--danger)">${t('settings.egress.toast.error')}</td></tr>`
    return
  }
  renderEgressAllowlistTable()
}

function renderEgressAllowlistTable() {
  const tbody = document.getElementById('egressAllowlistTbody')
  if (!tbody) return
  const isAdmin = !!document.getElementById('egressAllowlistAddBtn')
  const colspan = isAdmin ? 5 : 4
  const filter = (document.getElementById('egressAllowlistFilterInput')?.value || '').trim().toLowerCase()
  const rows = filter ? _egressAllowlistRows.filter(r => r.value.toLowerCase().includes(filter)) : _egressAllowlistRows

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="${colspan}" style="color:var(--text-muted)">${t('settings.egress.empty')}</td></tr>`
    return
  }

  tbody.innerHTML = rows.map(r => `
    <tr data-egress-id="${r.id}">
      <td>${escapeHtml(r.value)}</td>
      <td>${escapeHtml(r.type)}</td>
      <td>${escapeHtml(r.tenant_id)}</td>
      <td>${escapeHtml(r.added_by)}</td>
      ${isAdmin ? `<td style="text-align:right;white-space:nowrap"><button class="btn" data-variant="danger" data-size="compact" data-action="delete">${escapeHtml(t('common.btn.delete'))}</button></td>` : ''}
    </tr>`).join('')

  if (isAdmin) {
    tbody.querySelectorAll('tr[data-egress-id]').forEach(row => {
      row.querySelector('[data-action="delete"]')?.addEventListener('click', () => deleteEgressAllowlistEntry(row.dataset.egressId, row.querySelector('td').textContent))
    })
  }
}

async function addEgressAllowlistEntry() {
  const valueInput = document.getElementById('egressAllowlistValueInput')
  const typeInput = document.getElementById('egressAllowlistTypeInput')
  const value = valueInput?.value.trim()
  if (!value) return
  try {
    const res = await fetch('/api/v1/egress-allowlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value, type: typeInput?.value || 'domain' }),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      showToast(getErrorMessage(err) || t('settings.egress.toast.error'), 'error')
      return
    }
    valueInput.value = ''
    showToast(t('settings.egress.toast.added'))
    loadEgressAllowlistTable()
  } catch {
    showToast(t('settings.egress.toast.error'), 'error')
  }
}

async function deleteEgressAllowlistEntry(id, value) {
  if (!window.confirm(t('settings.egress.confirm_delete', { value }))) return
  try {
    const res = await fetch(`/api/v1/egress-allowlist/${encodeURIComponent(id)}`, { method: 'DELETE' })
    if (!res.ok) { showToast(t('settings.egress.toast.error'), 'error'); return }
    showToast(t('settings.egress.toast.deleted'))
    loadEgressAllowlistTable()
  } catch {
    showToast(t('settings.egress.toast.error'), 'error')
  }
}

document.addEventListener('click', (e) => {
  if (e.target?.id === 'egressAllowlistAddBtn') addEgressAllowlistEntry()
})
document.addEventListener('input', (e) => {
  if (e.target?.id === 'egressAllowlistFilterInput') renderEgressAllowlistTable()
})

