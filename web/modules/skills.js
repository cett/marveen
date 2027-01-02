import { escapeHtml, mainAgentId } from './util.js'
import { showToast } from './toast.js'
import { t } from './i18n.js'
import { agentApiName } from './agents.js'
import { getErrorMessage } from './error-message.js'
import { renderMarkdown } from './docs-research.js'
import { can } from './rbac-client.js'
import { mergeSkills, skillFlags, scanFailures, usageKey } from './skills-merge.js'
import { lineDiff, skillReviewErrorKey, SKILL_REVIEW_RELOAD_STATUSES, visibleText, hasHiddenChars, describeProposedFile, reviewChanges, frontmatterDescriptionOf } from './skill-review.js'


let _openModal = null, _closeModal = null
export function initSkills({ openModal, closeModal } = {}) {
  _openModal = openModal; _closeModal = closeModal
}

function trashIcon() {
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>'
}

// === Skills ===
export async function loadSkills(agentName) {
  const listEl = document.getElementById('skillList')
  const emptyEl = document.getElementById('skillEmpty')
  listEl.innerHTML = ''

  try {
    const res = await fetch(`/api/agents/${encodeURIComponent(agentName)}/skills`)
    if (!res.ok) throw new Error()
    const skills = await res.json()

    emptyEl.hidden = skills.length > 0
    document.getElementById('agentDetailSkillCount').textContent = skills.length

    for (const skill of skills) {
      const item = document.createElement('div')
      item.className = 'skill-item'
      // Inherited global skills (~/.claude/skills) are shared across every
      // agent, so they get a badge and no per-agent delete button -- only the
      // agent's own local skills are deletable from this view.
      const isGlobal = skill.source === 'global'
      const badge = isGlobal
        ? `<span class="skill-item-badge" title="${t('skills.badge.global')}">${t('skills.badge.global')}</span>`
        : ''
      const deletable = skill.deletable !== false
      item.innerHTML = `
        <div class="skill-item-info">
          <div class="skill-item-name">${escapeHtml(skill.name)}${badge}</div>
          ${skill.description ? `<div class="skill-item-desc">${escapeHtml(skill.description)}</div>` : ''}
        </div>
        <div class="skill-item-actions">
          ${deletable ? `<button class="btn" data-variant="icon" data-danger="" title="${t('skills.btn.delete')}">${trashIcon()}</button>` : ''}
        </div>
      `
      const delBtn = item.querySelector('[data-variant="icon"][data-danger]')
      if (delBtn) {
        delBtn.addEventListener('click', async () => {
          if (!confirm(t('skills.confirm.delete', { name: skill.name }))) return
          try {
            await fetch(`/api/agents/${encodeURIComponent(agentName)}/skills/${encodeURIComponent(skill.name)}`, { method: 'DELETE' })
            showToast(t('skills.toast.deleted'))
            loadSkills(agentName)
          } catch {
            showToast(t('common.error_delete'))
          }
        })
      }
      listEl.appendChild(item)
    }
  } catch {
    emptyEl.hidden = false
    document.getElementById('agentDetailSkillCount').textContent = '0'
  }
}

// Add skill button
document.getElementById('addSkillBtn').addEventListener('click', () => {
  skillModalScope = null  // per-agent flow keyed off currentAgent
  document.getElementById('skillName').value = ''
  document.getElementById('skillDescription').value = ''
  skillFile = null
  document.getElementById('skillFileName').textContent = ''
  // Reset to create tab
  document.querySelectorAll('.skill-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.skillTab === 'create'))
  document.getElementById('skillTabCreate').hidden = false
  document.getElementById('skillTabImport').hidden = true
  _openModal?.(skillModalOverlay)
  setTimeout(() => document.getElementById('skillName').focus(), 200)
})

// Skill modal tab switching
document.querySelectorAll('.skill-tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.skill-tab-btn').forEach(b => b.classList.toggle('active', b === btn))
    document.getElementById('skillTabCreate').hidden = btn.dataset.skillTab !== 'create'
    document.getElementById('skillTabImport').hidden = btn.dataset.skillTab !== 'import'
  })
})

// File upload area
const skillFileArea = document.getElementById('skillFileArea')
const skillFileInput = document.getElementById('skillFileInput')
let skillFile = null

skillFileArea.addEventListener('click', () => skillFileInput.click())
skillFileArea.addEventListener('dragover', (e) => { e.preventDefault(); skillFileArea.style.borderColor = 'var(--accent)' })
skillFileArea.addEventListener('dragleave', () => { skillFileArea.style.borderColor = '' })
skillFileArea.addEventListener('drop', (e) => {
  e.preventDefault()
  skillFileArea.style.borderColor = ''
  const file = e.dataTransfer.files[0]
  if (file) { skillFile = file; document.getElementById('skillFileName').textContent = file.name }
})
skillFileInput.addEventListener('change', () => {
  const file = skillFileInput.files[0]
  if (file) { skillFile = file; document.getElementById('skillFileName').textContent = file.name }
})

// Create skill
document.getElementById('saveSkillBtn').addEventListener('click', async () => {
  const isGlobal = skillModalScope === 'global'
  if (!isGlobal && !currentAgent) return
  const name = document.getElementById('skillName').value.trim()
  if (!name) { document.getElementById('skillName').focus(); return }

  const btn = document.getElementById('saveSkillBtn')
  btn.disabled = true
  btn.querySelector('.btn-text').hidden = true
  btn.querySelector('.btn-loading').hidden = false

  try {
    const url = isGlobal
      ? '/api/skills'
      : `/api/agents/${encodeURIComponent(agentApiName())}/skills`
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        description: document.getElementById('skillDescription').value.trim(),
      }),
    })
    if (!res.ok) {
      const err = await res.json()
      // apiData carries the full response object for getErrorMessage(); do NOT use err.message
      throw Object.assign(new Error('api call failed'), { apiData: err })
    }
    _closeModal?.(skillModalOverlay)
    showToast(t('skills.toast.added'))
    if (isGlobal) {
      loadGlobalSkills()
    } else {
      loadSkills(agentApiName())
    }
  } catch (err) {
    showToast(getErrorMessage(err.apiData, 'Hiba'))
  } finally {
    btn.disabled = false
    btn.querySelector('.btn-text').hidden = false
    btn.querySelector('.btn-loading').hidden = true
  }
})

// Import skill
document.getElementById('importSkillBtn').addEventListener('click', async () => {
  const isGlobal = skillModalScope === 'global'
  if (!skillFile) { showToast(t('skills.toast.select_file')); return }
  if (!isGlobal && !currentAgent) { showToast(t('skills.toast.select_file')); return }

  const btn = document.getElementById('importSkillBtn')
  btn.disabled = true
  btn.querySelector('.btn-text').hidden = true
  btn.querySelector('.btn-loading').hidden = false

  try {
    const formData = new FormData()
    formData.append('file', skillFile)
    const url = isGlobal
      ? '/api/skills/import'
      : `/api/agents/${encodeURIComponent(agentApiName())}/skills/import`
    const res = await fetch(url, {
      method: 'POST',
      body: formData,
    })
    if (!res.ok) {
      const err = await res.json()
      // apiData carries the full response object for getErrorMessage(); do NOT use err.message
      throw Object.assign(new Error('api call failed'), { apiData: err })
    }
    const result = await res.json()
    _closeModal?.(skillModalOverlay)
    const importedList = Array.isArray(result.imported) ? result.imported : []
    // 202 = recorded for review, NOT a usable skill yet: say so instead of "imported".
    showToast(t(res.status === 202 || result.status === 'pending_review' ? 'skills.toast.imported_pending' : 'skills.toast.imported', { list: importedList.join(', ') }))
    skillFile = null
    document.getElementById('skillFileName').textContent = ''
    if (isGlobal) {
      loadGlobalSkills()
    } else {
      loadSkills(agentApiName())
    }
  } catch (err) {
    showToast(getErrorMessage(err.apiData, 'Import hiba'))
  } finally {
    btn.disabled = false
    btn.querySelector('.btn-text').hidden = false
    btn.querySelector('.btn-loading').hidden = true
  }
})



// ============================================================
// === Skills Page ===
// ============================================================

const skillsGrid = document.getElementById('skillsGrid')
const skillsStats = document.getElementById('skillsStats')
const skillsEmpty = document.getElementById('skillsEmpty')
const skillDetailOverlay = document.getElementById('skillDetailOverlay')

let globalSkills = []
let localAgentSkills = []
let skillUsageMap = {}
let skillsActiveFilter = 'all'
let skillsActiveSort = 'name'
let skillsSearchQuery = ''
let skillsActiveCategory = 'all'

function deriveSkillCategory(name) {
  // Use the first dash-separated segment as the category group.
  // "fleet-dashboard-api" -> "fleet", "morning-chain" -> "morning",
  // "handoff" -> "handoff"
  const seg = name.split(':').pop() || name  // strip plugin prefix
  return seg.split('-')[0] || seg
}

function formatMtime(ms) {
  if (!ms) return ''
  const d = new Date(ms)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

document.getElementById('skillDetailClose').addEventListener('click', () => _closeModal?.(skillDetailOverlay))
skillDetailOverlay.addEventListener('click', (e) => { if (e.target === skillDetailOverlay) _closeModal?.(skillDetailOverlay) })

// Scope for the next skill create/import action. 'global' means the
// Skills page opened the modal (write to ~/.claude/skills/); any other
// value (or null) falls back to the legacy per-agent flow keyed off
// `currentAgent`. Reset on modal close so a subsequent per-agent open
// cannot inherit the global scope.
let skillModalScope = null
export function clearSkillModalScope() { skillModalScope = null }

// Wire the Skills-page "Új skill" button to reuse the same skillModalOverlay
// the per-agent Skill list uses. The save/import handlers branch on
// skillModalScope so we don't have to duplicate the modal markup.
const skillsPageNewBtn = document.getElementById('skillsPageNewBtn')
if (skillsPageNewBtn) {
  skillsPageNewBtn.addEventListener('click', () => {
    skillModalScope = 'global'
    document.getElementById('skillName').value = ''
    document.getElementById('skillDescription').value = ''
    skillFile = null
    document.getElementById('skillFileName').textContent = ''
    document.querySelectorAll('.skill-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.skillTab === 'create'))
    document.getElementById('skillTabCreate').hidden = false
    document.getElementById('skillTabImport').hidden = true
    _openModal?.(skillModalOverlay)
    setTimeout(() => document.getElementById('skillName').focus(), 200)
  })
}

function buildUsageTags(usage) {
  const parts = []
  if (usage.count_30d > 0)
    parts.push(`<span class="skill-usage-tag" title="${escapeHtml(t('skills.usage.30d'))}">${usage.count_30d}x (30d)</span>`)
  if (usage.count_90d > 0 && usage.count_90d !== usage.count_30d)
    parts.push(`<span class="skill-usage-tag skill-usage-tag--dim" title="${escapeHtml(t('skills.usage.90d'))}">${usage.count_90d}x (90d)</span>`)
  if (usage.last_used_at)
    parts.push(`<span class="skill-usage-last" title="${escapeHtml(t('skills.usage.last'))}">${escapeHtml(formatMtime(usage.last_used_at * 1000))}</span>`)
  return parts.join('')
}

// user skills first, then plugin; by label inside each (the order the file scan gave)
function _skillOrder(a, b) {
  if (a.source !== b.source) return a.source === 'user' ? -1 : b.source === 'user' ? 1 : 0
  return (a.label || a.name).localeCompare(b.label || b.name)
}

// the usage summary row of one merged entry (keyed by the folder name the usage hook records, see usageKey), or null
function _usageOf(entry) {
  const key = usageKey(entry)
  return key ? skillUsageMap[key] || null : null
}

// a row that belongs to a tenant, not to the fleet (the admin sees every tenant's rows, so each one carries its tenant)
function _isTenantSkill(entry) {
  return entry.origin === 'sql' && !!entry.tenantId && entry.tenantId !== 'fleet'
}

function _renderScanWarning(failures) {
  const el = document.getElementById('skillsScanWarning')
  if (!el) return
  el.hidden = failures.length === 0
  el.textContent = failures.length
    ? t('skills.scan_failed', { status: failures.map((f) => `${f.path} ${f.status}`).join(', ') })
    : ''
}

export async function loadGlobalSkills() {
  _renderScanWarning([])
  skillsGrid.innerHTML = `<div class="connector-loading"><span class="spinner"></span> ${t('skills.loading')}</div>`
  skillsStats.innerHTML = ''
  try {
    // The list of record is the database (GET /api/skills/sql, scoped by the server to what the caller may see). The file scans
    // are machine-wide: only an admin calls them, and only for what the database does not hold (plugin skills, files that have
    // no row yet). A skill whose file is gone stays on the screen, with a badge.
    const isAdmin = await can('admin:all')
    _skillsIsAdmin = isAdmin
    const [sqlRes, globalRes, localRes, usageSummaryRes] = await Promise.all([
      fetch('/api/skills/sql'),
      isAdmin ? fetch('/api/skills') : Promise.resolve(null),
      isAdmin ? fetch('/api/skills/local') : Promise.resolve(null),
      fetch('/api/skill-usage/summary'),
    ])
    if (!sqlRes.ok) throw new Error('GET /api/skills/sql failed: ' + sqlRes.status)
    const sqlRows = (await sqlRes.json()).skills || []
    const userScan = globalRes && globalRes.ok ? await globalRes.json() : []
    const localScan = localRes && localRes.ok ? await localRes.json() : []
    // an admin scan that did not answer is told, not swallowed: plugin skills and files without a row are missing from the list
    const failures = scanFailures({ globalRes, localRes })
    _renderScanWarning(failures)
    if (failures.length) showToast(t('skills.scan_failed.toast'))
    const merged = mergeSkills({ sqlRows, userScan, localScan })
    globalSkills = merged.filter((s) => s.source !== 'agent').sort(_skillOrder)
    localAgentSkills = merged.filter((s) => s.source === 'agent').sort(_skillOrder)
    const usageRows = usageSummaryRes.ok ? await usageSummaryRes.json() : []
    skillUsageMap = Object.fromEntries(usageRows.map(r => [r.skill_name, r]))
    renderGlobalSkills()
  } catch (err) {
    console.error('Skills betoltes hiba:', err)
    skillsGrid.innerHTML = `<div class="connector-loading">${t('skills.error')}</div>`
  }
  loadPendingSkillRevisions()
}

// -- Pending skill revisions: the approval list. Admin dashboard session only; the server refuses everyone else.
// A skill's text is data: every line goes into the page with textContent, never as HTML.

let _reviewRevisions = []
let _reviewCurrentId = null
let _reviewBusy = false
// The open proposal has moved past the live skill (the list's `stale` flag): it can only be rejected, never activated.
let _reviewCurrentStale = false
// The message of a decision whose activation wrote the database but not the disk copy. The pending-list reload that
// follows must not wipe it (loadGlobalSkills reloads the list without waiting for it). The next decision clears it.
let _reviewNotice = ''

async function skillReviewFetch(url, init) {
  let res
  try {
    res = await fetch(url, init)
  } catch {
    return { ok: false, status: 0, body: {} }
  }
  const body = await res.json().catch(() => ({}))
  return { ok: res.ok, status: res.status, body }
}

function _setReviewError(el, text) {
  el.textContent = text || ''
  el.hidden = !text
}

function _setSkillReviewButtons(enabled) {
  document.getElementById('skillReviewApproveBtn').disabled = !enabled || _reviewCurrentStale
  document.getElementById('skillReviewRejectBtn').disabled = !enabled
}

function formatReviewTime(epochSec) {
  if (!epochSec) return '-'
  return new Date(epochSec * 1000).toLocaleString(undefined, { timeZone: 'Europe/Budapest' })
}

function _reviewMetaItem(label, value) {
  const span = document.createElement('span')
  span.className = 'skill-review-meta-item'
  span.textContent = `${label}: ${value}`
  return span
}

function _reviewBadge(text) {
  const span = document.createElement('span')
  span.className = 'skill-review-badge'
  span.textContent = text
  return span
}

// Literal keys only: the language check reads the key names out of the source.
const SKILL_STALE_REASON_KEYS = {
  state_moved: 'skills.review.stale_reason.state_moved',
  skill_not_live: 'skills.review.stale_reason.skill_not_live',
  text_moved: 'skills.review.stale_reason.text_moved',
}

function _reviewStaleBadge(rev) {
  return _reviewBadge(`${t('skills.review.stale')}: ${t(SKILL_STALE_REASON_KEYS[rev.stale_reason] || 'skills.review.stale')}`)
}

function buildSkillReviewRow(rev) {
  const row = document.createElement('div')
  row.className = 'skills-review-row'
  const info = document.createElement('div')
  info.className = 'skills-review-info'
  const name = document.createElement('strong')
  name.textContent = rev.skill_id
  info.append(
    name,
    _reviewMetaItem(t('skills.review.col.submitted_by'), rev.submitted_by || '-'),
    _reviewMetaItem(t('skills.review.col.created_at'), formatReviewTime(rev.created_at)),
  )
  if (rev.action === 'create') info.append(_reviewBadge(t('skills.review.new_skill')))
  if (rev.touches_privilege) info.append(_reviewBadge(t('skills.review.privilege')))
  if (rev.has_scripts) info.append(_reviewBadge(t('skills.review.scripts')))
  if (rev.stale) info.append(_reviewStaleBadge(rev))
  const openBtn = document.createElement('button')
  openBtn.className = 'btn'
  openBtn.dataset.variant = 'secondary'
  openBtn.dataset.size = 'compact'
  openBtn.textContent = t('skills.review.open')
  openBtn.addEventListener('click', () => openSkillReview(rev))
  row.append(info, openBtn)
  return row
}

export async function loadPendingSkillRevisions() {
  const panel = document.getElementById('skillsReviewPanel')
  if (!panel) return
  panel.hidden = !_skillsIsAdmin
  if (!_skillsIsAdmin) return
  const listEl = document.getElementById('skillsReviewList')
  const countEl = document.getElementById('skillsReviewCount')
  const errEl = document.getElementById('skillsReviewError')
  const r = await skillReviewFetch('/api/skills/sql/revisions/pending')
  if (!r.ok) {
    _reviewRevisions = []
    listEl.replaceChildren()
    countEl.textContent = ''
    _setReviewError(errEl, t(skillReviewErrorKey(r.status, r.body)))
    return
  }
  _setReviewError(errEl, _reviewNotice)
  _reviewRevisions = r.body.revisions || []
  countEl.textContent = t('skills.review.count', { n: _reviewRevisions.length })
  if (_reviewRevisions.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'skills-review-empty'
    empty.textContent = t('skills.review.empty')
    listEl.replaceChildren(empty)
  } else {
    listEl.replaceChildren(..._reviewRevisions.map(buildSkillReviewRow))
  }
}

function renderSkillReviewMeta(rev) {
  const meta = document.getElementById('skillReviewMeta')
  meta.replaceChildren(
    _reviewMetaItem(t('skills.review.col.skill'), rev.skill_id),
    _reviewMetaItem(t('skills.review.col.submitted_by'), rev.submitted_by || '-'),
    _reviewMetaItem(t('skills.review.col.created_at'), formatReviewTime(rev.created_at)),
  )
  if (rev.action === 'create') meta.append(_reviewBadge(t('skills.review.new_skill')))
  if (rev.touches_privilege) meta.append(_reviewBadge(t('skills.review.privilege')))
  if (rev.has_scripts) meta.append(_reviewBadge(t('skills.review.scripts')))
  if (rev.stale) meta.append(_reviewStaleBadge(rev))
}

function _reviewTextBlock(label, text) {
  const wrap = document.createElement('div')
  const heading = document.createElement('h3')
  heading.textContent = label
  const pre = document.createElement('pre')
  pre.className = 'skill-review-text'
  pre.textContent = visibleText(text)
  wrap.append(heading, pre)
  return wrap
}

// fc: compareFiles() of the proposal against the live files. Each group carries its own label; a removed file shows
// the live text, so the reviewer reads what the activation deletes.
function _reviewFilesBlock(fc) {
  const wrap = document.createElement('div')
  const heading = document.createElement('h3')
  heading.textContent = t('skills.review.files', { added: fc.added.length, modified: fc.modified.length, removed: fc.removed.length })
  wrap.append(heading)
  const entries = [
    ...fc.added.map((file) => ({ file, status: 'skills.review.file_added' })),
    ...fc.modified.map((file) => ({ file, status: 'skills.review.file_modified' })),
    ...fc.removed.map((file) => ({ file, status: 'skills.review.file_removed' })),
  ]
  for (const { file, status } of entries) {
    const d = describeProposedFile(file)
    const row = document.createElement('div')
    row.className = `skill-review-file skill-review-file--${status.split('.').pop()}`
    const head = document.createElement('div')
    head.className = 'skill-review-file-head'
    head.textContent = `${t(status)}: ${visibleText(d.path)} (${t('skills.review.file_mode')} ${d.mode}, ${d.size} B)`
    row.append(head)
    if (d.text === null) {
      const note = document.createElement('p')
      note.textContent = t('skills.review.file_binary')
      row.append(note)
    } else {
      const pre = document.createElement('pre')
      pre.className = 'skill-review-text'
      pre.textContent = visibleText(d.text)
      row.append(pre)
    }
    wrap.append(row)
  }
  return wrap
}

// info: {before, after, files, currentDescription, proposedDescription}. Everything the activation changes is shown:
// the text, the companion files and the description. "No difference" only when none of the three changes.
function renderSkillDiff(container, info) {
  container.replaceChildren()
  const changes = reviewChanges(info)
  const hidden = hasHiddenChars(info.before) || hasHiddenChars(info.after)
    || info.files.some((f) => hasHiddenChars(f.rel_path) || (f.content_base64 && hasHiddenChars(describeProposedFile(f).text || '')))
  if (hidden) {
    const warn = document.createElement('div')
    warn.className = 'skill-review-warning'
    warn.setAttribute('role', 'alert')
    warn.textContent = t('skills.review.hidden_chars')
    container.append(warn)
  }
  if (changes.descriptionChanged) {
    const desc = document.createElement('div')
    desc.className = 'skill-review-desc'
    desc.textContent = `${t('skills.review.desc_current')}: ${visibleText(info.currentDescription)}`
    const proposed = document.createElement('div')
    proposed.textContent = `${t('skills.review.desc_proposed')}: ${visibleText(info.proposedDescription)}`
    container.append(desc, proposed)
  }
  if (changes.textChanged) {
    const lines = lineDiff(info.before, info.after)
    if (lines === null) {
      container.append(_reviewTextBlock(t('skills.review.current'), info.before), _reviewTextBlock(t('skills.review.proposed'), info.after))
    } else {
      const block = document.createElement('div')
      block.className = 'skill-review-lines'
      for (const l of lines) {
        const div = document.createElement('div')
        div.className = `skill-review-line skill-review-line--${l.type}`
        div.textContent = (l.type === 'add' ? '+ ' : l.type === 'del' ? '- ' : '  ') + visibleText(l.text)
        block.append(div)
      }
      container.append(block)
    }
  }
  if (changes.fileCount > 0) container.append(_reviewFilesBlock(changes.files))
  if (changes.noDiff) {
    const p = document.createElement('p')
    p.textContent = t('skills.review.no_diff')
    container.append(p)
  }
}

// The review modal scrolls as a whole (.modal, not .modal-body). Without this, a long diff that was scrolled to its end on
// the previous review opens scrolled down, and the decision buttons and the warning above them are out of sight.
function resetSkillReviewScroll() {
  const modal = document.querySelector('#skillReviewOverlay .modal')
  if (modal) modal.scrollTop = 0
}

async function openSkillReview(rev) {
  if (_reviewBusy) return
  _reviewCurrentId = rev.id
  const overlay = document.getElementById('skillReviewOverlay')
  const errEl = document.getElementById('skillReviewError')
  const diffEl = document.getElementById('skillReviewDiff')
  _setReviewError(errEl, '')
  document.getElementById('skillReviewReason').value = ''
  _reviewCurrentStale = rev.stale === true
  renderSkillReviewMeta(rev)
  diffEl.textContent = t('skills.review.loading')
  _setSkillReviewButtons(false)
  _openModal?.(overlay)
  resetSkillReviewScroll()  // a hidden element ignores scrollTop, so this runs once the modal is shown
  const r = await skillReviewFetch(`/api/skills/sql/revisions/${encodeURIComponent(rev.id)}`)
  if (_reviewCurrentId !== rev.id) return  // closed or switched while loading
  if (!r.ok) {
    diffEl.replaceChildren()
    _setReviewError(errEl, t(skillReviewErrorKey(r.status, r.body)))
    resetSkillReviewScroll()
    return
  }
  const revision = r.body.revision || {}
  const before = r.body.current_content || ''
  renderSkillDiff(diffEl, {
    before,
    after: revision.content || '',
    files: revision.files || [],
    liveFiles: r.body.current_files || [],
    // the live description column against the effective proposed one: the server derives it from the proposed SKILL.md when
    // the proposal carries none (proposed_description null), so the page does the same
    currentDescription: r.body.current_description ?? '',
    proposedDescription: revision.proposed_description ?? frontmatterDescriptionOf(revision.content || ''),
  })
  _setSkillReviewButtons(true)
  resetSkillReviewScroll()  // the loaded diff is taller than the loading text: the top, with the buttons, stays in view
}

function closeSkillReview() {
  _closeModal?.(document.getElementById('skillReviewOverlay'))
  _reviewCurrentId = null
  _reviewCurrentStale = false
}

async function decideSkillReview(decision) {
  if (_reviewBusy || !_reviewCurrentId) return
  _reviewBusy = true
  _setSkillReviewButtons(false)
  const id = _reviewCurrentId
  const errEl = document.getElementById('skillReviewError')
  const panelErrEl = document.getElementById('skillsReviewError')
  _setReviewError(errEl, '')
  _reviewNotice = ''
  const reason = document.getElementById('skillReviewReason').value.trim()
  const payload = decision === 'reject' && reason ? { decision, reason } : { decision }
  const r = await skillReviewFetch(`/api/skills/sql/revisions/${encodeURIComponent(id)}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  _reviewBusy = false
  if (r.ok) {
    closeSkillReview()
    showToast(t(decision === 'activate' ? 'skills.review.done_approved' : 'skills.review.done_rejected'))
    await loadPendingSkillRevisions()
    loadGlobalSkills()
    return
  }
  const key = skillReviewErrorKey(r.status, r.body)
  if (key === 'skills.review.err.write_error') {
    // activated: the list and the skill are stale, the message says what is left to check
    _reviewNotice = t(key)
    closeSkillReview()
    await loadPendingSkillRevisions()
    _setReviewError(panelErrEl, t(key))
    loadGlobalSkills()
    return
  }
  if (SKILL_REVIEW_RELOAD_STATUSES.includes(r.status)) {
    closeSkillReview()
    await loadPendingSkillRevisions()
    _setReviewError(panelErrEl, t(key))
    return
  }
  // 403, 400, 500 and a network failure: the modal stays open with the message, so the decision can be made again
  _setReviewError(errEl, t(key))
  _setSkillReviewButtons(true)
}

;(() => {
  const overlay = document.getElementById('skillReviewOverlay')
  if (!overlay) return
  document.getElementById('skillReviewClose').addEventListener('click', closeSkillReview)
  document.getElementById('skillReviewCancelBtn').addEventListener('click', closeSkillReview)
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeSkillReview() })
  document.getElementById('skillReviewApproveBtn').addEventListener('click', () => decideSkillReview('activate'))
  document.getElementById('skillReviewRejectBtn').addEventListener('click', () => decideSkillReview('reject'))
})()

// Wire search, filter, and export controls once DOM is ready
;(() => {
  const searchEl = document.getElementById('skillsSearch')
  if (searchEl) {
    searchEl.addEventListener('input', () => {
      skillsSearchQuery = searchEl.value.toLowerCase().trim()
      renderSkillsSidebar()
      renderGlobalSkillsGrid()
    })
  }

  const filterBtns = document.getElementById('skillsFilterBtns')
  if (filterBtns) {
    filterBtns.addEventListener('click', (e) => {
      const btn = e.target.closest('.skills-filter-btn')
      if (!btn) return
      filterBtns.querySelectorAll('.skills-filter-btn').forEach(b => b.classList.remove('active'))
      btn.classList.add('active')
      skillsActiveFilter = btn.dataset.filter || 'all'
      skillsActiveCategory = 'all'
      renderSkillsSidebar()
      renderGlobalSkillsGrid()
    })
  }

  const exportBtn = document.getElementById('skillsExportBtn')
  if (exportBtn) {
    exportBtn.addEventListener('click', () => {
      const a = document.createElement('a')
      a.href = '/api/skills/export'
      a.download = 'skills-export.zip'
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
    })
  }

  const sortSelect = document.getElementById('skillsSortSelect')
  if (sortSelect) {
    sortSelect.addEventListener('change', () => {
      skillsActiveSort = sortSelect.value
      renderGlobalSkillsGrid()
    })
  }
})()

function getSkillIcon(name) {
  if (name.includes('factory') || name.includes('creator')) return '\u{1F3ED}'
  if (name.includes('blog') || name.includes('post')) return '\u{1F4DD}'
  if (name.includes('image') || name.includes('thumbnail') || name.includes('fal')) return '\u{1F3A8}'
  if (name.includes('frontend') || name.includes('design')) return '\u{1F58C}\uFE0F'
  if (name.includes('youtube') || name.includes('video') || name.includes('seo')) return '\u{1F3AC}'
  if (name.includes('docx') || name.includes('doc')) return '\u{1F4C4}'
  if (name.includes('skool')) return '\u{1F393}'
  if (name.includes('skill')) return '\u{1F9E9}'
  return '\u2699\uFE0F'
}

function renderSkillsSidebar() {
  const sidebar = document.getElementById('skillsCategorySidebar')
  if (!sidebar) return

  // For the 'agent' filter, category counts come from localAgentSkills so the
  // sidebar stays populated. All other filters draw from globalSkills as before.
  const sourceFiltered = skillsActiveFilter === 'agent'
    ? localAgentSkills
    : skillsActiveFilter === 'all'
      ? globalSkills
      : globalSkills.filter(s => s.source === skillsActiveFilter)

  const catCounts = new Map()
  for (const s of sourceFiltered) {
    const cat = deriveSkillCategory(s.name)
    catCounts.set(cat, (catCounts.get(cat) || 0) + 1)
  }

  const cats = [...catCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))

  sidebar.innerHTML = `
    <div class="skills-cat-title">${t('skills.category.title')}</div>
    <button class="skills-cat-btn${skillsActiveCategory === 'all' ? ' active' : ''}" data-cat="all">
      ${t('skills.filter.all')} <span class="skills-cat-count">${sourceFiltered.length}</span>
    </button>
    ${cats.map(([cat, count]) => `
      <button class="skills-cat-btn${skillsActiveCategory === cat ? ' active' : ''}" data-cat="${escapeHtml(cat)}">
        ${escapeHtml(cat)} <span class="skills-cat-count">${count}</span>
      </button>
    `).join('')}
  `

  sidebar.addEventListener('click', (e) => {
    const btn = e.target.closest('.skills-cat-btn')
    if (!btn) return
    skillsActiveCategory = btn.dataset.cat || 'all'
    renderSkillsSidebar()
    renderGlobalSkillsGrid()
  })
}

function renderGlobalSkills() {
  const userCount = globalSkills.filter(s => s.source === 'user').length
  const pluginCount = globalSkills.filter(s => s.source === 'plugin').length

  skillsStats.innerHTML = `
    <div class="stat-card"><div class="stat-value">${globalSkills.length}</div><div class="stat-label">${t('skills.stat.total')}</div></div>
    <div class="stat-card"><div class="stat-value" style="color:var(--info)">${userCount}</div><div class="stat-label">${t('skills.stat.user')}</div></div>
    ${pluginCount ? `<div class="stat-card"><div class="stat-value" style="color:var(--accent)">${pluginCount}</div><div class="stat-label">${t('skills.stat.plugin')}</div></div>` : ''}
    ${localAgentSkills.length ? `<div class="stat-card"><div class="stat-value" style="color:var(--warning)">${localAgentSkills.length}</div><div class="stat-label">${t('skills.stat.agent_local')}</div></div>` : ''}
  `

  skillsActiveCategory = 'all'
  renderSkillsSidebar()
  renderGlobalSkillsGrid()
}

function renderGlobalSkillsGrid() {
  skillsGrid.innerHTML = ''

  const isAgentFilter = skillsActiveFilter === 'agent'

  // When 'agent' filter is active, show only local agent skills; otherwise show global/plugin.
  const filteredGlobal = isAgentFilter ? [] : globalSkills.filter(s => {
    if (skillsActiveFilter !== 'all' && s.source !== skillsActiveFilter) return false
    if (skillsActiveCategory !== 'all' && deriveSkillCategory(s.name) !== skillsActiveCategory) return false
    if (!skillsSearchQuery) return true
    const haystack = [s.name, s.label, s.description, ...(s.keywords || [])].join(' ').toLowerCase()
    return haystack.includes(skillsSearchQuery)
  })

  // Local agent skills: always merged in for 'all' or filtered to 'agent'.
  const filteredLocal = (skillsActiveFilter === 'all' || isAgentFilter) ? localAgentSkills.filter(s => {
    if (skillsActiveCategory !== 'all' && deriveSkillCategory(s.name) !== skillsActiveCategory) return false
    if (!skillsSearchQuery) return true
    const haystack = [s.name, s.label, s.description, s.agentId, ...(s.keywords || [])].join(' ').toLowerCase()
    return haystack.includes(skillsSearchQuery)
  }) : []

  const allFiltered = [...filteredGlobal, ...filteredLocal]

  if (skillsActiveSort === 'lru') {
    allFiltered.sort((a, b) => {
      const ta = _usageOf(a)?.last_used_at || 0
      const tb = _usageOf(b)?.last_used_at || 0
      return tb - ta
    })
  } else if (skillsActiveSort === 'usage') {
    allFiltered.sort((a, b) => {
      const ca = _usageOf(a)?.count_30d || 0
      const cb = _usageOf(b)?.count_30d || 0
      return cb - ca
    })
  }

  if (allFiltered.length === 0) {
    skillsEmpty.hidden = false
    return
  }
  skillsEmpty.hidden = true

  const sourceLabels = { user: 'user', plugin: 'plugin', agent: t('skills.filter.agent') }

  const renderCard = (skill, isLocal) => {
    const card = document.createElement('div')
    card.className = isLocal ? 'skills-card skills-card--local' : 'skills-card'
    const icon = getSkillIcon(skill.name)
    const sourceBadge = isLocal
      ? `<span class="connector-source-badge skills-tag--agent">${escapeHtml(skill.agentId)}</span>`
      : (skill.source ? `<span class="connector-source-badge">${escapeHtml(sourceLabels[skill.source] || skill.source)}</span>` : '')

    const hasDesc = !!skill.description
    const healthClass = hasDesc ? 'skill-health-ok' : 'skill-health-warn'
    const healthTitle = hasDesc ? t('skills.health.ok') : t('skills.health.nodesc')

    const kws = (skill.keywords || []).slice(0, 3)
    const kwTags = kws.map(k => `<span class="skill-keyword-tag">${escapeHtml(k)}</span>`).join('')

    const agents = skill.agents || []
    const agentBadges = agents.length > 0
      ? `<span class="skills-agent-badge skill-agent-count" title="${escapeHtml(agents.join(', '))}">&#x1F916; ${agents.length} ${t('skills.agents.count')}</span>`
      : ''

    const mtimeStr = skill.mtime ? formatMtime(skill.mtime) : ''
    const usage = _usageOf(skill)
    const usageTags = usage ? buildUsageTags(usage) : ''

    const displayName = skill.label || skill.name
    const flags = skillFlags(skill)
    const stateBadge = flags.badge
      ? `<span class="connector-source-badge skills-badge--${flags.badge}" title="${escapeHtml(t('skills.badge.' + flags.badge + '.title'))}">${escapeHtml(t('skills.badge.' + flags.badge))}</span>`
      : ''
    const tenantBadge = _isTenantSkill(skill)
      ? `<span class="connector-source-badge skills-badge--tenant" title="${escapeHtml(t('skills.badge.tenant.title'))}">${escapeHtml(t('skills.badge.tenant', { id: skill.tenantId }))}</span>`
      : ''
    card.innerHTML = `
      <div class="skills-card-header">
        <div class="skills-card-icon">${icon}</div>
        <div class="skills-card-info">
          <div class="skills-card-name">
            ${escapeHtml(displayName)} ${sourceBadge} ${tenantBadge} ${stateBadge}
            <span class="skill-health-dot ${healthClass}" title="${escapeHtml(healthTitle)}"></span>
          </div>
          <div class="skills-card-desc">${escapeHtml(skill.description || t('skills.no_description'))}</div>
        </div>
      </div>
      ${(kwTags || agentBadges || mtimeStr || usageTags) ? `
      <div class="skills-card-footer">
        ${kwTags}
        ${agentBadges}
        ${usageTags}
        ${mtimeStr ? `<span class="skill-card-mtime" title="${t('skills.mtime.title')}">${escapeHtml(mtimeStr)}</span>` : ''}
      </div>` : ''}
    `
    card.addEventListener('click', () => openSkillDetail(skill))
    skillsGrid.appendChild(card)
  }

  if (skillsActiveSort !== 'name') {
    for (const skill of allFiltered) renderCard(skill, !!skill.agentId)
  } else {
    for (const skill of filteredGlobal) renderCard(skill, false)
    for (const skill of filteredLocal) renderCard(skill, true)
  }
}

let _skillDetailCurrentName = null
let _skillDetailCurrentAgentId = null
let _skillDetailIsPlugin = false
// the row id when the open skill is a database row (edit and delete go to /api/skills/sql/:id), else null (file or plugin)
let _skillDetailSqlId = null
let _skillDetailTenantId = null
let _skillsIsAdmin = false

function _skillDetailExitEdit() {
  const editor = document.getElementById('skillDetailEditor')
  const contentEl = document.getElementById('skillDetailContent')
  const editActions = document.getElementById('skillDetailEditActions')
  const editBtn = document.getElementById('skillDetailEditBtn')
  editor.hidden = true
  contentEl.hidden = false
  editActions.hidden = true
  editBtn.disabled = false
}

// `entry` is one merged skill (web/modules/skills-merge.js): a database row, a file without a row, or a plugin skill.
async function openSkillDetail(entry) {
  const skillName = entry.name
  const displayLabel = entry.label
  const agentId = entry.agentId || null
  const flags = skillFlags(entry)
  _skillDetailCurrentName = skillName
  _skillDetailCurrentAgentId = agentId
  _skillDetailSqlId = entry.origin === 'sql' ? entry.sqlId : null
  _skillDetailTenantId = _isTenantSkill(entry) ? entry.tenantId : null
  _skillDetailExitEdit()

  document.getElementById('skillDetailTitle').textContent = displayLabel || skillName

  const editBtn = document.getElementById('skillDetailEditBtn')
  if (editBtn) {
    editBtn.hidden = !flags.canEdit
    editBtn.disabled = false
  }
  const deleteBtn = document.getElementById('skillDetailDeleteBtn')
  if (deleteBtn) deleteBtn.hidden = !(flags.canDelete && _skillsIsAdmin)

  try {
    // A database row is read from the row (its content is the truth, whether or not a file exists); a file without a row and a
    // plugin skill are read from their folder, as before.
    const detailUrl = _skillDetailSqlId
      ? `/api/skills/sql/${encodeURIComponent(_skillDetailSqlId)}`
      : agentId
        ? `/api/skills/${encodeURIComponent(skillName)}?agent=${encodeURIComponent(agentId)}`
        : `/api/skills/${encodeURIComponent(skillName)}`
    const res = await fetch(detailUrl)
    if (!res.ok) throw new Error('Failed to fetch skill detail')
    const detail = await res.json()
    if (_skillDetailSqlId) {
      detail.source = 'sql'
      detail.keywords = entry.keywords
      detail.agents = entry.agents
      detail.mtime = detail.updated_at ? detail.updated_at * 1000 : entry.mtime
    }
    _skillDetailIsPlugin = entry.origin === 'plugin' || detail.source === 'plugin'

    // Description
    const descEl = document.getElementById('skillDetailDesc')
    descEl.textContent = detail.description || t('skills.no_description')

    // Meta: source + mtime
    const metaEl = document.getElementById('skillDetailMeta')
    if (metaEl) {
      const sourceLabel = detail.source === 'plugin'
        ? `plugin${detail.pluginPackage ? ' (' + escapeHtml(detail.pluginPackage) + ')' : ''}`
        : detail.source === 'sql'
        ? t('skills.source.sql')
        : detail.source === 'user'
        ? t('skills.source.user')
        : t('skills.source.unknown')
      const mtimeStr = detail.mtime ? formatMtime(detail.mtime) : ''
      const usage = _usageOf(entry)
      const usageHtml = usage ? `
        <div class="skill-detail-usage">
          <span>${usage.total_count}x ${t('skills.usage.total')}</span>
          <span>${usage.count_30d}x (30d)</span>
          <span>${usage.count_90d}x (90d)</span>
          ${usage.last_used_at ? `<span>${escapeHtml(t('skills.usage.last'))}: ${escapeHtml(formatMtime(usage.last_used_at * 1000))}</span>` : ''}
        </div>` : ''
      metaEl.innerHTML = `
        <div class="skill-detail-source">${t('skills.detail.source_label')} <strong>${sourceLabel}</strong>${mtimeStr ? ` &middot; <span title="${escapeHtml(t('skills.mtime.title'))}">${escapeHtml(mtimeStr)}</span>` : ''}</div>
        <div class="skill-detail-note">${t('skills.detail.auto_available')}</div>
        ${_skillDetailTenantId ? `<div class="skill-detail-note skills-badge--tenant">${escapeHtml(t('skills.detail.tenant', { id: _skillDetailTenantId }))}</div>` : ''}
        ${flags.badge ? `<div class="skill-detail-note skills-badge--${flags.badge}">${escapeHtml(t('skills.badge.' + flags.badge + '.title'))}</div>` : ''}
        ${usageHtml}
      `
    }

    // Keywords
    const kwEl = document.getElementById('skillDetailKeywords')
    if (kwEl) {
      const kws = detail.keywords || []
      if (kws.length > 0) {
        kwEl.hidden = false
        kwEl.innerHTML = `<span class="skill-kw-label">${t('skills.keywords.label')}</span> ` +
          kws.map(k => `<span class="skill-keyword-tag">${escapeHtml(k)}</span>`).join(' ')
      } else {
        kwEl.hidden = true
      }
    }

    // Agent coverage
    const agentsEl = document.getElementById('skillDetailAgentsCoverage')
    if (agentsEl) {
      const agents = detail.agents || []
      if (agents.length > 0) {
        agentsEl.hidden = false
        agentsEl.innerHTML = `<span class="skill-kw-label">${t('skills.agents.label')}</span> ` +
          agents.map(a => `<span class="skills-agent-badge">${escapeHtml(a)}</span>`).join(' ')
      } else {
        agentsEl.hidden = true
      }
    }

    // Health indicator
    const healthEl = document.getElementById('skillDetailHealth')
    if (healthEl) {
      const hasDesc = !!detail.description
      const hasContent = !!detail.content
      if (hasDesc && hasContent) {
        healthEl.className = 'skill-health-label skill-health-ok'
        healthEl.textContent = t('skills.health.ok')
      } else if (hasContent) {
        healthEl.className = 'skill-health-label skill-health-warn'
        healthEl.textContent = t('skills.health.nodesc')
      } else {
        healthEl.className = 'skill-health-label skill-health-err'
        healthEl.textContent = t('skills.health.empty')
      }
    }

    // Content: render as markdown
    const contentEl = document.getElementById('skillDetailContent')
    const rawContent = detail.content || t('skills.content_not_found')
    contentEl.innerHTML = renderMarkdown(rawContent)

    // Prefill editor
    const editor = document.getElementById('skillDetailEditor')
    if (editor) editor.value = rawContent

  } catch (err) {
    console.error('Skill detail hiba:', err)
    document.getElementById('skillDetailDesc').textContent = t('connectors.error_list')
    document.getElementById('skillDetailContent').innerHTML = ''
    const metaEl = document.getElementById('skillDetailMeta')
    if (metaEl) metaEl.innerHTML = ''
    if (editBtn) editBtn.hidden = true
  }

  _openModal?.(skillDetailOverlay)
}

// Inline edit wiring
;(() => {
  const editBtn = document.getElementById('skillDetailEditBtn')
  const saveBtn = document.getElementById('skillDetailSaveBtn')
  const cancelBtn = document.getElementById('skillDetailCancelEditBtn')
  const editor = document.getElementById('skillDetailEditor')
  const contentEl = document.getElementById('skillDetailContent')
  const editActions = document.getElementById('skillDetailEditActions')

  if (editBtn) {
    editBtn.addEventListener('click', () => {
      if (_skillDetailIsPlugin) return
      contentEl.hidden = true
      editor.hidden = false
      editActions.hidden = false
      editBtn.disabled = true
      editor.focus()
    })
  }

  if (cancelBtn) {
    cancelBtn.addEventListener('click', _skillDetailExitEdit)
  }

  // Delete: a database row only (DELETE /api/skills/sql/:id removes the row, its files and, when it is there, the generated
  // SKILL.md). A file without a row is never deleted from here: that would touch the file only.
  const deleteBtn = document.getElementById('skillDetailDeleteBtn')
  if (deleteBtn) {
    deleteBtn.addEventListener('click', async () => {
      if (!_skillDetailSqlId) return
      const confirmText = _skillDetailTenantId
        ? t('skills.confirm.delete_tenant', { name: _skillDetailCurrentName, id: _skillDetailTenantId })
        : t('skills.confirm.delete', { name: _skillDetailCurrentName })
      if (!confirm(confirmText)) return
      deleteBtn.disabled = true
      try {
        const res = await fetch(`/api/skills/sql/${encodeURIComponent(_skillDetailSqlId)}`, { method: 'DELETE' })
        if (!res.ok) throw new Error('DELETE failed: ' + res.status)
        showToast(t('skills.toast.deleted'))
        _closeModal?.(skillDetailOverlay)
        loadGlobalSkills()
      } catch (err) {
        console.error('Skill torles hiba:', err)
        showToast(t('common.error_delete'))
      } finally {
        deleteBtn.disabled = false
      }
    })
  }

  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      if (!_skillDetailCurrentName || _skillDetailIsPlugin) return
      const newContent = editor.value
      saveBtn.disabled = true
      try {
        const putUrl = _skillDetailSqlId
          ? `/api/skills/sql/${encodeURIComponent(_skillDetailSqlId)}`
          : _skillDetailCurrentAgentId
            ? `/api/skills/${encodeURIComponent(_skillDetailCurrentName)}?agent=${encodeURIComponent(_skillDetailCurrentAgentId)}`
            : `/api/skills/${encodeURIComponent(_skillDetailCurrentName)}`
        const res = await fetch(putUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: newContent }),
        })
        if (!res.ok) throw new Error('PUT failed: ' + res.status)
        const result = await res.json().catch(() => null)
        const pending = res.status === 202 || result?.status === 'pending_review'
        // Pending: the edit is queued for review, the live skill (and so the rendered content) is unchanged.
        if (!pending) contentEl.innerHTML = renderMarkdown(newContent)
        _skillDetailExitEdit()
        showToast(t(pending ? 'skills.toast.saved_pending' : 'skills.toast.saved'))
        // Refresh list to pick up new description/keywords
        loadGlobalSkills()
      } catch (err) {
        console.error('Skill mentés hiba:', err)
        showToast(t('skills.toast.save_error'))
      } finally {
        saveBtn.disabled = false
      }
    })
  }
})()

