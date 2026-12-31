// Kanban view module (S-4, issue #3).
//
// Exports:
//   kanbanState                       -- live getter/setter object for cross-module state sharing
//   initKanban({ openModal, closeModal, wireColumn, wireCardTouch, loadIdeasPage })
//   loadKanban()                      -- fetch and render the board
//   startKanbanRefresh()              -- start 30s auto-refresh
//   stopKanbanRefresh()               -- stop auto-refresh
//   showBreakdownModal(subtasks, parentCard) -- shared with ideas page via openIdeaBreakdown
//
// Dependency injection (set once via initKanban before first user interaction):
//   openModal / closeModal   -- app.js modal helpers (module-scoped, not on window)
//   wireColumn               -- wireKanbanColumnDnD from app.js DnD block (extracted in S-5)
//   wireCardTouch            -- wireKanbanCardTouchDnD from app.js DnD block (extracted in S-5)
//   loadIdeasPage            -- app.js page loader, called by breakdown accept in idea mode

import { escapeHtml, mainAgentId } from './util.js'
import { liveAgentIdForAssignee, agentLiveState } from './kanban-agent-state.js'
import { t, getLang } from './i18n.js'
import { showToast } from './toast.js'
import { getErrorMessage } from './error-message.js'
import { progressFromInput, displayedProgress } from './kanban-progress.js'
import { initTenantSelector } from './tenant-selector.js'
import { can } from './rbac-client.js'
import { sumInProgressSeconds, formatActiveTime } from './kanban-active-time.js'
import { kanbanColumnCount, kanbanColumnGroups, kanbanBoardTotals } from './kanban-totals.js'
import { kanbanCardSorter, normalizeKanbanSort, isManualSort } from './kanban-sort.js'
import { isOngoingCard, isOngoingLabelName } from './kanban-ongoing.js'

// ── Injected dependencies ────────────────────────────────────────────────────
let _openModal = null, _closeModal = null, _wireColumn = null, _wireCardTouch = null, _loadIdeasPage = null

// Resolved once per loadKanban() (cheap -- rbac-client caches the underlying
// fetch); read by createCardEl (draggable) and showCardDetail (edit/archive/
// delete/comment buttons). Starts true so the very first synchronous render
// (before the first loadKanban() completes) does not need special-casing.
let _canWriteKanban = true

// ── Module state ─────────────────────────────────────────────────────────────
let _kanbanTenantGetter = null
let kanbanCards = []
let kanbanAssignees = []
let kanbanProjects = []
// Label registry (id/name/color), independent of which cards currently carry
// which labels -- card.labels (embedded by GET /api/kanban) holds that link.
let kanbanAllLabels = []
// Active label-filter ids -- the quick-filter chip row AND the per-card
// footer label pills both toggle this same set (two entry points, one
// filter dimension). OR-combined within itself (any active label matches),
// AND-combined with the existing project/assignee filters. Persisted in
// localStorage alongside the swimlane groupBy choice.
let kanbanLabelFilter = new Set()
let kanbanProjectFilter = ''
// Assignee filter for the kanban board. '' = show all. Set via the
// assignee dropdown / "Csak Gábor" toggle injected by setupAssigneeFilter().
// Matched case-insensitively against card.assignee so a casing mismatch
// (e.g. card "gorcsevivan" vs list "GorcsevIvan") still filters correctly.
let kanbanAssigneeFilter = ''
// Swimlane grouping: 'none' (flat board, default) | 'assignee' | 'priority'.
let kanbanGroupBy = 'none'
let kanbanGroupByInitialized = false
// Column order: 'manual' (the board's drag order) | 'number_asc' | 'number_desc'
// | 'created' | 'updated'. Anything but manual needs the whole board loaded
// (a partial page would sort only what happens to be on it) and turns card
// dragging off, because a hand-placed position means nothing in a sorted column.
let kanbanSort = 'manual'
// Which swimlane keys are collapsed; not persisted across reloads.
const kanbanCollapsedLanes = new Set()
// Set of status column keys that are hidden from the board view.
let kanbanHiddenColumns = new Set()

// ── Per-column "load more" (P1c) ─────────────────────────────────────────────
// Only active for the flat, unfiltered board: when no project/assignee/label
// filter and no swimlane grouping is engaged, loadKanban() fetches each
// status column's first KANBAN_COLUMN_LIMIT cards separately (instead of the
// whole board in one shot) and _kanbanPagedMode is true. The moment any
// filter or grouping gets turned on, loadKanban() falls back to fetching the
// complete unfiltered set in one request -- every filter/swimlane in this
// file operates client-side over kanbanCards, and they need the full set to
// be correct (a project filter must not miss a card just because it wasn't
// on the loaded page yet). _kanbanColumnPaging tracks, per status, how many
// cards have been loaded so far and the server-reported total.
const KANBAN_COLUMN_LIMIT = 20
let _kanbanPagedMode = false
const _kanbanColumnPaging = {}

const cardModalOverlay = document.getElementById('cardModalOverlay')
const cardDetailOverlay = document.getElementById('cardDetailOverlay')
const breakdownOverlay = document.getElementById('breakdownOverlay')
let breakdownCardId = null
let breakdownSubtasks = []
// Breakdown modal is shared between kanban-card breakdown and idea promote.
let breakdownMode = 'kanban' // 'kanban' | 'idea'
let breakdownIdeaId = null
const columns = document.querySelectorAll('.kanban-col-body')

// ── Live state export (getters/setters) ──────────────────────────────────────
// app.js (ideas page, Gantt IIFE) accesses live module state through this object.
// Using accessors keeps a single source of truth inside the module -- no desync.
export const kanbanState = {
  get cards() { return kanbanCards },
  set cards(v) { kanbanCards = v },
  get assignees() { return kanbanAssignees },
  set assignees(v) { kanbanAssignees = v },
  get allLabels() { return kanbanAllLabels },
  set allLabels(v) { kanbanAllLabels = v },
  get breakdownMode() { return breakdownMode },
  set breakdownMode(v) { breakdownMode = v },
  get breakdownIdeaId() { return breakdownIdeaId },
  set breakdownIdeaId(v) { breakdownIdeaId = v },
  get breakdownSubtasks() { return breakdownSubtasks },
  set breakdownSubtasks(v) { breakdownSubtasks = v },
}

// ── Dependency injection ──────────────────────────────────────────────────────
export function initKanban({ openModal, closeModal, wireColumn, wireCardTouch, loadIdeasPage } = {}) {
  _openModal = openModal
  _closeModal = closeModal
  _wireColumn = wireColumn
  _wireCardTouch = wireCardTouch
  _loadIdeasPage = loadIdeasPage
  // Wire the static flat-board columns. Swimlane columns are wired dynamically
  // in renderSwimlaneBoard as they are created (those elements don't exist yet).
  columns.forEach(col => _wireColumn?.(col))
  // Tenant selector for global admins (fire-and-forget; getter available before
  // first loadKanban() call because initKanban runs once before the page enters).
  initTenantSelector('kanbanTenantSelectorContainer', () => loadKanban())
    .then(getter => { _kanbanTenantGetter = getter })
}

// ── Utility ───────────────────────────────────────────────────────────────────

// === Kanban auto-refresh ===
let kanbanRefreshTimer = null

export function startKanbanRefresh() {
  if (kanbanRefreshTimer) clearInterval(kanbanRefreshTimer)
  kanbanRefreshTimer = setInterval(loadKanban, 30000)
}

export function stopKanbanRefresh() {
  if (kanbanRefreshTimer) {
    clearInterval(kanbanRefreshTimer)
    kanbanRefreshTimer = null
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopKanbanRefresh()
  } else if (!document.getElementById('kanbanPage').hidden) {
    loadKanban()
    startKanbanRefresh()
  }
})

// ============================================================
// === Kanban ===
// ============================================================


// Modal wiring
document.getElementById('cardModalClose').addEventListener('click', () => _closeModal?.(cardModalOverlay))
document.getElementById('cardDetailClose').addEventListener('click', () => _closeModal?.(cardDetailOverlay))
cardModalOverlay.addEventListener('click', (e) => { if (e.target === cardModalOverlay) _closeModal?.(cardModalOverlay) })
cardDetailOverlay.addEventListener('click', (e) => { if (e.target === cardDetailOverlay) _closeModal?.(cardDetailOverlay) })

// Add card buttons per column
document.querySelectorAll('.kanban-add-btn').forEach((btn) => {
  btn.addEventListener('click', () => openNewCardModal(btn.dataset.status))
})

export async function loadKanban() {
  try {
    _canWriteKanban = await can('kanban:write')
    document.querySelectorAll('.kanban-add-btn').forEach((btn) => { btn.hidden = !_canWriteKanban })
    const saveCardBtnEl = document.getElementById('saveCardBtn')
    if (saveCardBtnEl) saveCardBtnEl.disabled = !_canWriteKanban

    // Always refresh the marveen config so values changed on the Settings page
    // (e.g. WIP limits) show up on the board on the next Kanban open, without a
    // hard reload. The full /api/marveen payload includes kanbanAging, kanbanWip,
    // kanbanSwimlanes and kanbanLabels, so the labels (from the labels feature)
    // stay populated too. Also covers opening the Kanban page first, before the
    // Agents page populated window._marveen.
    try {
      const mr = await fetch('/api/marveen')
      if (mr.ok) window._marveen = { ...(window._marveen || {}), ...(await mr.json()) }
    } catch { /* ignore -- aging/WIP/swimlanes/labels just won't render until _marveen loads */ }
    if (!kanbanGroupByInitialized) {
      kanbanGroupByInitialized = true
      // A user's own past choice (saved to localStorage) wins over the
      // server-configured default, so switching the grouping sticks across
      // page reloads instead of resetting every time.
      const stored = localStorage.getItem('marveen.kanbanGroupBy')
      const defaultGroup = window._marveen?.kanbanSwimlanes?.defaultGroup
      const initialGroup = (stored === 'assignee' || stored === 'priority' || stored === 'none')
        ? stored
        : (defaultGroup === 'assignee' || defaultGroup === 'priority' ? defaultGroup : 'none')
      if (initialGroup !== 'none') {
        kanbanGroupBy = initialGroup
        const sel = document.getElementById('kanbanGroupBy')
        if (sel) sel.value = initialGroup
      }
      kanbanSort = normalizeKanbanSort(localStorage.getItem('marveen.kanbanSort'))
      const sortSel = document.getElementById('kanbanSort')
      if (sortSel) sortSel.value = kanbanSort
      // Active label-filter selection, restored the same way as the groupBy
      // choice -- a fresh page load should not lose the filters set up.
      try {
        const storedLabels = JSON.parse(localStorage.getItem('marveen.kanbanLabelFilter') || '[]')
        if (Array.isArray(storedLabels)) kanbanLabelFilter = new Set(storedLabels)
      } catch { /* ignore malformed storage */ }
      try {
        const storedHiddenCols = JSON.parse(localStorage.getItem('marveen.kanbanHiddenColumns') || '[]')
        if (Array.isArray(storedHiddenCols)) kanbanHiddenColumns = new Set(storedHiddenCols)
      } catch { /* ignore malformed storage */ }
    }
    const kanbanTenant = _kanbanTenantGetter?.()
    const [assigneesRes, projectsRes, labelsRes] = await Promise.all([
      fetch('/api/kanban/assignees'),
      fetch('/api/kanban-projects'),
      fetch('/api/kanban/labels'),
    ])
    kanbanAssignees = await assigneesRes.json()
    kanbanProjects = await projectsRes.json()
    kanbanAllLabels = await labelsRes.json()

    // Paged mode only applies to the flat, unfiltered board -- see the
    // _kanbanColumnPaging comment above for why filters/grouping force a
    // full fetch instead.
    // A sorted (non-manual) column and the ongoing band need the whole board
    // too: a card past the first page would sort wrongly, or be missing from
    // the band. The band only matters when the tenant has an ongoing label.
    const ongoingLabelExists = kanbanAllLabels.some((l) => isOngoingLabelName(l?.name))
    const filtersActive = kanbanGroupBy !== 'none' || !!kanbanProjectFilter || !!kanbanAssigneeFilter || kanbanLabelFilter.size > 0
      || !isManualSort(kanbanSort) || ongoingLabelExists
    if (filtersActive) {
      _kanbanPagedMode = false
      const kanbanUrl = kanbanTenant ? `/api/kanban?tenant=${encodeURIComponent(kanbanTenant)}` : '/api/kanban'
      const cardsRes = await fetch(kanbanUrl)
      kanbanCards = await cardsRes.json()
    } else {
      _kanbanPagedMode = true
      // The 30s auto-refresh calls loadKanban() again, which lands here every
      // time -- re-fetch each column at its CURRENT loaded size (not a hard
      // reset to KANBAN_COLUMN_LIMIT), so a column the user expanded via
      // "load more" stays expanded across refreshes instead of silently
      // collapsing back to 20 every 30 seconds.
      const pages = await Promise.all(KANBAN_STATUS_DEFS.map((def) => {
        const alreadyShown = _kanbanColumnPaging[def.status]?.offset ?? 0
        const pageLimit = Math.max(KANBAN_COLUMN_LIMIT, alreadyShown)
        return _fetchKanbanColumnPage(def.status, 0, kanbanTenant, pageLimit)
      }))
      kanbanCards = []
      for (const { status, items, total } of pages) {
        kanbanCards.push(...items)
        _kanbanColumnPaging[status] = { offset: items.length, total }
      }
    }
    populateProjectFilter()
    populateProjectSuggestions()
    setupAssigneeFilter()
    renderKanban()
    window._onKanbanRefresh?.()
  } catch (err) {
    console.error('Kanban betöltés hiba:', err)
  }
}

// Fetch one page of one status column. Shared by the initial paged load and
// by the per-column "load more" button.
async function _fetchKanbanColumnPage(status, offset, tenant, limit = KANBAN_COLUMN_LIMIT) {
  const params = new URLSearchParams()
  params.set('status', status)
  params.set('limit', String(limit))
  params.set('offset', String(offset))
  if (tenant) params.set('tenant', tenant)
  const res = await fetch(`/api/kanban?${params}`)
  const data = await res.json()
  return { status, items: data.items ?? [], total: data.total ?? 0 }
}

// A project/assignee/label filter or swimlane grouping just got toggled. In
// paged mode the currently loaded cards are only a partial set (per-column
// first pages), which would make the filter silently look emptier than it
// really is -- so switch to the full unfiltered fetch via loadKanban()
// instead of a client-side-only renderKanban(). Once already holding the
// full set (or turning a filter back off), a plain re-render is correct and
// avoids an unnecessary round trip.
function _kanbanFilterChanged() {
  if (_kanbanPagedMode) { loadKanban(); return }
  renderKanban()
}

async function _loadMoreKanbanColumn(status) {
  const paging = _kanbanColumnPaging[status]
  if (!paging) return
  const tenant = _kanbanTenantGetter?.()
  const { items, total } = await _fetchKanbanColumnPage(status, paging.offset, tenant)
  kanbanCards.push(...items)
  _kanbanColumnPaging[status] = { offset: paging.offset + items.length, total }
  // renderKanban() rebuilds the column's DOM from scratch (col.innerHTML='' +
  // createCardEl() per card), which re-wires drag-and-drop on every card --
  // old and newly-appended alike -- for free. No separate DnD-reinit step
  // needed; see createCardEl's own dragstart/dragover/drop listeners.
  renderKanban()
}

document.getElementById('kanbanGroupBy').addEventListener('change', (e) => {
  kanbanGroupBy = e.target.value
  localStorage.setItem('marveen.kanbanGroupBy', kanbanGroupBy)
  _kanbanFilterChanged()
})

document.getElementById('kanbanSort').addEventListener('change', (e) => {
  kanbanSort = normalizeKanbanSort(e.target.value)
  localStorage.setItem('marveen.kanbanSort', kanbanSort)
  _kanbanFilterChanged()
})

function populateProjectFilter() {
  const sel = document.getElementById('kanbanProjectFilter')
  const prev = sel.value
  sel.innerHTML = '<option value="">Mind</option>'
  for (const p of kanbanProjects) {
    const opt = document.createElement('option')
    opt.value = p
    opt.textContent = p
    if (p === prev) opt.selected = true
    sel.appendChild(opt)
  }
  if (prev && !kanbanProjects.includes(prev)) kanbanProjectFilter = ''
}

// The ongoing band above the board: one chip per ongoing card, in the chosen
// sort order. It is not a drop target and its cards keep their status; a click
// opens the card like any other. Hidden while empty.
function renderKanbanOngoingBand(cards) {
  const band = document.getElementById('kanbanOngoingBand')
  if (!band) return
  band.innerHTML = ''
  band.hidden = cards.length === 0
  if (cards.length === 0) return
  const title = document.createElement('span')
  title.className = 'kanban-ongoing-title'
  title.textContent = t('kanban.ongoing.title')
  band.appendChild(title)
  for (const card of [...cards].sort(kanbanCardSorter(kanbanSort))) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'kanban-ongoing-chip'
    chip.dataset.id = card.id
    chip.dataset.priority = card.priority
    chip.textContent = (card.seq != null ? `#${card.seq} ` : '') + card.title
    chip.title = card.title
    chip.addEventListener('click', () => showCardDetail(card))
    band.appendChild(chip)
  }
}

function renderKanbanColumnChips() {
  const container = document.getElementById('kanbanColumnChips')
  if (!container) return
  container.innerHTML = ''
  for (const def of KANBAN_STATUS_DEFS) {
    const hidden = kanbanHiddenColumns.has(def.status)
    const label = typeof def.title === 'function' ? def.title() : def.title
    const chip = document.createElement('span')
    chip.className = 'kanban-col-chip' + (hidden ? ' hidden' : '')
    chip.title = hidden ? t('kanban.filter.column_show') : t('kanban.filter.column_hide')
    chip.textContent = label
    chip.addEventListener('click', () => {
      if (kanbanHiddenColumns.has(def.status)) kanbanHiddenColumns.delete(def.status)
      else kanbanHiddenColumns.add(def.status)
      localStorage.setItem('marveen.kanbanHiddenColumns', JSON.stringify([...kanbanHiddenColumns]))
      renderKanban()
    })
    container.appendChild(chip)
  }
}

function populateProjectSuggestions() {
  const dl = document.getElementById('projectSuggestions')
  if (!dl) return
  dl.innerHTML = ''
  for (const p of kanbanProjects) {
    const opt = document.createElement('option')
    opt.value = p
    dl.appendChild(opt)
  }
}

document.getElementById('kanbanProjectFilter').addEventListener('change', (e) => {
  kanbanProjectFilter = e.target.value
  _kanbanFilterChanged()
})

// The kanban "owner" is the assignee whose type is 'owner' -- the person the
// board is primarily run for, on any deployment. Identified by type, never by
// a hard-coded display name, so the quick "show what's on me" view is generic.
// Returns null when no owner-type assignee exists (then the quick button is
// hidden and only the general per-assignee dropdown is shown).
function ownerAssigneeName() {
  const owner = kanbanAssignees.find((a) => a.type === 'owner')
  return owner ? owner.name : null
}

// Reflect the active state of the owner quick-toggle button (hidden when there
// is no owner-type assignee).
function syncOwnerFilterBtn() {
  const btn = document.getElementById('kanbanOwnerBtn')
  if (!btn) return
  const owner = ownerAssigneeName()
  if (!owner) { btn.style.display = 'none'; return }
  btn.style.display = ''
  const on = !!kanbanAssigneeFilter && kanbanAssigneeFilter.toLowerCase() === owner.toLowerCase()
  btn.style.background = on ? 'var(--accent)' : 'var(--bg)'
  btn.style.color = on ? '#081a2d' : 'var(--fg)'
  btn.setAttribute('aria-pressed', on ? 'true' : 'false')
}

// Inject the assignee filter (per-assignee dropdown + an owner "Rám vár" quick
// toggle) into the kanban toolbar. Built in JS rather than as static markup so
// the toolbar stays self-contained. Idempotent: the controls are created once;
// later calls only refresh the <option>s from the current assignee list.
function setupAssigneeFilter() {
  const projectSel = document.getElementById('kanbanProjectFilter')
  if (!projectSel) return
  const toolbar = projectSel.parentElement
  let sel = document.getElementById('kanbanAssigneeFilter')
  if (!sel) {
    const label = document.createElement('label')
    label.setAttribute('for', 'kanbanAssigneeFilter')
    label.textContent = t('kanban.filter.assignee_label')
    label.style.cssText = 'font-size:13px;color:var(--muted);white-space:nowrap;margin-left:8px;'

    sel = document.createElement('select')
    sel.id = 'kanbanAssigneeFilter'
    sel.style.cssText = 'font-size:13px;padding:4px 8px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--fg);min-width:140px;'
    sel.addEventListener('change', (e) => {
      kanbanAssigneeFilter = e.target.value
      syncOwnerFilterBtn()
      _kanbanFilterChanged()
    })

    const ownerBtn = document.createElement('button')
    ownerBtn.id = 'kanbanOwnerBtn'
    ownerBtn.type = 'button'
    ownerBtn.textContent = t('kanban.filter.owner_btn')
    ownerBtn.title = t('kanban.owner_filter')
    ownerBtn.style.cssText = 'font-size:13px;padding:4px 10px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--fg);cursor:pointer;'
    ownerBtn.addEventListener('click', () => {
      const owner = ownerAssigneeName()
      if (!owner) return
      const on = kanbanAssigneeFilter.toLowerCase() === owner.toLowerCase()
      kanbanAssigneeFilter = on ? '' : owner
      // Keep the dropdown in sync (only selectable if the owner is a known assignee).
      sel.value = kanbanAssignees.some((a) => a.name === kanbanAssigneeFilter) ? kanbanAssigneeFilter : ''
      syncOwnerFilterBtn()
      _kanbanFilterChanged()
    })

    toolbar.appendChild(label)
    toolbar.appendChild(sel)
    toolbar.appendChild(ownerBtn)
  }

  // (Re)populate options from the current assignee list, preserving selection.
  const prev = kanbanAssigneeFilter
  sel.innerHTML = '<option value="">Mind</option>'
  for (const a of kanbanAssignees) {
    const opt = document.createElement('option')
    opt.value = a.name
    // Show the persona displayName (id as fallback), matching #216; the
    // option value / filter key stays the agent id.
    opt.textContent = a.displayName || a.name
    if (a.name === prev) opt.selected = true
    sel.appendChild(opt)
  }
  // syncOwnerFilterBtn shows/hides the owner quick-button based on whether an
  // owner-type assignee exists in the freshly loaded list.
  syncOwnerFilterBtn()
}

// Project + assignee + label filters, independent of the priority quick-filter
// Project + assignee filters only -- the baseline the label quick-filter
// chip counts are computed against, independent of which labels are
// currently active, so a chip's count stays meaningful whether it's the one
// being toggled or not.
function kanbanCardMatchesBaseFilters(card) {
  if (kanbanProjectFilter && (card.project || '') !== kanbanProjectFilter) return false
  const assigneeFilter = kanbanAssigneeFilter.toLowerCase()
  if (assigneeFilter && String(card.assignee || '').trim().toLowerCase() !== assigneeFilter) return false
  return true
}

// The label-filter dimension itself: a card matches when no label filter is
// active, or when it carries at least one of the active labels (OR within
// the dimension).
function kanbanCardMatchesLabelFilter(card) {
  if (kanbanLabelFilter.size === 0) return true
  const cardLabelIds = (card.labels || []).map((l) => l.id)
  return cardLabelIds.some((id) => kanbanLabelFilter.has(id))
}

// Shared by both the header quick-filter chips and the per-card footer label
// pills -- one filter dimension, two entry points into the same toggle.
function toggleKanbanLabelFilter(labelId) {
  if (kanbanLabelFilter.has(labelId)) kanbanLabelFilter.delete(labelId)
  else kanbanLabelFilter.add(labelId)
  persistKanbanFilters()
  _kanbanFilterChanged()
}

function clearKanbanQuickFilters() {
  kanbanLabelFilter.clear()
  persistKanbanFilters()
  _kanbanFilterChanged()
}

function persistKanbanFilters() {
  localStorage.setItem('marveen.kanbanLabelFilter', JSON.stringify([...kanbanLabelFilter]))
}

// Quick-filter chip row: one chip per defined label (not per priority), tinted
// with that label's own colour. Clicking toggles the same kanbanLabelFilter
// set the footer pills use.
function renderKanbanQuickFilters() {
  const row = document.getElementById('kanbanQuickFilters')
  if (!row) return
  row.innerHTML = ''
  for (const label of kanbanAllLabels) {
    const count = kanbanCards.filter((c) =>
      kanbanCardMatchesBaseFilters(c) && (c.labels || []).some((l) => l.id === label.id)
    ).length
    const active = kanbanLabelFilter.has(label.id)
    // kanbanAllLabels is the global label list (not tenant-scoped); only show
    // chips for labels actually present on the currently loaded cards, so a
    // tenant switch narrows the row, not just the counts. An active filter
    // stays visible even at 0 so it can still be cleared.
    if (count === 0 && !active) continue
    const chip = document.createElement('span')
    chip.className = 'kanban-quick-filter-chip' + (active ? ' active' : '')
    chip.dataset.labelId = label.id
    chip.style.setProperty('--chip-color', label.color)
    chip.innerHTML = `#${escapeHtml(label.name)} <span class="kanban-quick-filter-count">${count}</span>${active ? '<span class="kanban-quick-filter-clear">&times;</span>' : ''}`
    chip.addEventListener('click', () => toggleKanbanLabelFilter(label.id))
    row.appendChild(chip)
  }
  if (kanbanLabelFilter.size > 0) {
    const clearAll = document.createElement('button')
    clearAll.className = 'kanban-quick-filter-clear-all'
    clearAll.textContent = t('kanban.filter.clear')
    clearAll.addEventListener('click', clearKanbanQuickFilters)
    row.appendChild(clearAll)
  }
}

function renderKanban() {
  const cardById = new Map(kanbanCards.map(c => [c.id, c]))

  renderKanbanColumnChips()
  renderKanbanQuickFilters()

  // Determine which top-level cards are visible under current filters.
  const visibleCardIds = new Set()
  for (const card of kanbanCards) {
    if (!kanbanCardMatchesBaseFilters(card)) continue
    if (!kanbanCardMatchesLabelFilter(card)) continue
    visibleCardIds.add(card.id)
  }

  // A card is "embedded" when it renders inside its ancestor root card on the
  // board (not as a standalone column card). Depth-1 cards are embedded when
  // their root parent is visible and shares the same column status.
  // Depth-2 cards are always embedded under their embedded depth-1 parent
  // (regardless of status match) so grandchildren never float as standalone
  // column cards.
  //
  // An ongoing card leaves its column for the band above the board, and it is
  // never embedded in a parent either. Its own subtasks are not embedded in it
  // (they would vanish with it): they stay ordinary cards in their columns.
  const ongoingIds = new Set()
  for (const card of kanbanCards) {
    if (visibleCardIds.has(card.id) && isOngoingCard(card)) ongoingIds.add(card.id)
  }
  const embeddedSubtaskIds = new Set()
  // Pass 1: depth-1 (direct subtasks)
  for (const card of kanbanCards) {
    if (!card.parent_id || ongoingIds.has(card.id)) continue
    const parent = cardById.get(card.parent_id)
    if (!parent || !visibleCardIds.has(parent.id) || ongoingIds.has(parent.id)) continue
    if (parent.status === card.status) embeddedSubtaskIds.add(card.id)
  }
  // Pass 2: depth-2 (grandchildren) -- always embedded under an embedded depth-1
  for (const card of kanbanCards) {
    if (!card.parent_id || ongoingIds.has(card.id)) continue
    if (embeddedSubtaskIds.has(card.parent_id)) embeddedSubtaskIds.add(card.id)
  }

  const grouped = kanbanColumnGroups(
    kanbanCards,
    { visible: visibleCardIds, embedded: embeddedSubtaskIds, ongoing: ongoingIds },
    ['planned', 'in_progress', 'waiting', 'testing', 'done'],
  )

  // Update counts (embedded subtasks don't count as separate cards). In paged
  // mode the cards the server still holds for a column count too, so a
  // 25-card column reads 25, not the 20 that happen to be loaded.
  const columnCounts = {}
  for (const [status, cards] of Object.entries(grouped)) {
    columnCounts[status] = kanbanColumnCount(cards.length, _kanbanColumnPaging[status], _kanbanPagedMode)
    const countEl = document.getElementById(WIP_COUNT_IDS[status])
    if (countEl) countEl.textContent = columnCounts[status]
  }
  renderKanbanBoardTotals(visibleCardIds.size)

  renderKanbanOngoingBand(kanbanCards.filter((c) => ongoingIds.has(c.id)))

  const flatBoard = document.getElementById('kanbanBoard')
  const swimlaneBoard = document.getElementById('kanbanSwimlaneBoard')

  if (kanbanGroupBy === 'none') {
    swimlaneBoard.hidden = true
    flatBoard.hidden = false
    for (const [status, cards] of Object.entries(grouped)) {
      const col = document.querySelector(`#kanbanBoard .kanban-col-body[data-status="${status}"]`)
      col.innerHTML = ''
      cards.sort(kanbanCardSorter(kanbanSort))

      for (const card of cards) {
        col.appendChild(createCardEl(card, buildEmbeddedSubtrees(card.id, embeddedSubtaskIds)))
      }

      // Per-column "load more" (P1c): only in paged mode, and only when the
      // server still has more cards for this status than are loaded.
      const paging = _kanbanColumnPaging[status]
      if (_kanbanPagedMode && paging && paging.offset < paging.total) {
        const loadMoreBtn = document.createElement('button')
        loadMoreBtn.type = 'button'
        loadMoreBtn.className = 'btn kanban-load-more-btn'
        loadMoreBtn.dataset.variant = 'secondary'
        loadMoreBtn.dataset.size = 'compact'
        loadMoreBtn.textContent = t('kanban.load_more', { n: paging.total - paging.offset })
        loadMoreBtn.addEventListener('click', () => _loadMoreKanbanColumn(status))
        col.appendChild(loadMoreBtn)
      }
    }
    // Hide/show flat-board columns based on visibility set
    const allColsHidden = KANBAN_STATUS_DEFS.every(d => kanbanHiddenColumns.has(d.status))
    for (const def of KANBAN_STATUS_DEFS) {
      const colEl = flatBoard.querySelector(`.kanban-col[data-status="${def.status}"]`)
      if (colEl) colEl.hidden = kanbanHiddenColumns.has(def.status)
    }
    // "All columns hidden" hint
    let allHiddenMsg = document.getElementById('kanbanAllHiddenMsg')
    if (allColsHidden) {
      if (!allHiddenMsg) {
        allHiddenMsg = document.createElement('p')
        allHiddenMsg.id = 'kanbanAllHiddenMsg'
        allHiddenMsg.style.cssText = 'color:var(--muted);font-size:13px;padding:24px 0;text-align:center;width:100%;'
        flatBoard.appendChild(allHiddenMsg)
      }
      allHiddenMsg.textContent = t('kanban.filter.all_cols_hidden')
    } else {
      allHiddenMsg?.remove()
    }
    // Badge: only count subtasks that are in a different column (not embedded here)
    updateSubtaskBadges(embeddedSubtaskIds)
    // WIP limit badges (count/limit + colour) on the flat board too -- previously
    // only the swimlane view updated these, so a configured limit never showed
    // on the default flat board.
    updateWipBadges(grouped, columnCounts)
  } else {
    flatBoard.hidden = true
    swimlaneBoard.hidden = false
    renderSwimlaneBoard(grouped, embeddedSubtaskIds, columnCounts)
  }
}

const KANBAN_STATUS_DEFS = [
  { status: 'planned', title: () => t('kanban.col.planned') },
  { status: 'in_progress', title: () => t('kanban.col.in_progress') },
  { status: 'waiting', title: () => t('kanban.col.waiting') },
  { status: 'testing', title: () => t('kanban.col.testing') },
  { status: 'done', title: () => t('kanban.col.done') },
]
// The phase of a card (S4b): one of these, or none. The labels come from the lang files; the server checks the same set.
const KANBAN_PHASE_KEYS = ['plan', 'dev', 'gates', 'ci', 'review', 'qa', 'merge', 'measure']
function kanbanPhaseKey(phase) { return KANBAN_PHASE_KEYS.includes(phase) ? phase : null }
function kanbanPhaseLabel(phase) { return t(`kanban.phase.${phase}`) }
const KANBAN_PRIORITY_LABELS = { urgent: () => t('kanban.priority.urgent'), high: () => t('kanban.priority.high'), normal: () => t('kanban.priority.normal'), low: () => t('kanban.priority.low') }
const KANBAN_PRIORITY_ORDER = ['urgent', 'high', 'normal', 'low']

// Which swimlane a card belongs to under the current grouping. Returns a
// stable string key: the matched assignee's canonical name, '__unassigned__'
// for cards with no/unmatched assignee, or the priority value.
function kanbanSwimlaneKeyFor(card) {
  if (kanbanGroupBy === 'priority') return card.priority || 'normal'
  const raw = card.assignee ? String(card.assignee).trim() : ''
  if (!raw) return '__unassigned__'
  const match = kanbanAssignees.find(a => a.name.toLowerCase() === raw.toLowerCase())
  return match ? match.name : raw
}

// Display metadata (label + avatar styling) for a swimlane key.
function kanbanSwimlaneMeta(key) {
  if (kanbanGroupBy === 'priority') {
    const _rawPL = KANBAN_PRIORITY_LABELS[key]; const label = _rawPL ? (typeof _rawPL === 'function' ? _rawPL() : _rawPL) : key
    return { label, avatarClass: `priority-${key}`, avatarChar: '' }
  }
  if (key === '__unassigned__') return { label: t('kanban.unassigned'), avatarClass: 'unknown', avatarChar: '?' }
  const match = kanbanAssignees.find(a => a.name === key)
  const label = match ? (match.displayName || match.name) : key
  return { label, avatarClass: match ? match.type : 'unknown', avatarChar: (label[0] || '?').toUpperCase() }
}

function renderSwimlaneBoard(grouped, embeddedSubtaskIds, columnCounts) {
  const board = document.getElementById('kanbanSwimlaneBoard')
  board.innerHTML = ''

  const presentKeys = new Set()
  for (const cards of Object.values(grouped)) {
    for (const c of cards) presentKeys.add(kanbanSwimlaneKeyFor(c))
  }

  const canonicalOrder = kanbanGroupBy === 'priority'
    ? KANBAN_PRIORITY_ORDER
    : [...kanbanAssignees.map(a => a.name), '__unassigned__']
  const orderedKeys = canonicalOrder.filter(k => presentKeys.has(k))
  const leftoverKeys = [...presentKeys].filter(k => !orderedKeys.includes(k)).sort((a, b) => a.localeCompare(b))
  const keys = [...orderedKeys, ...leftoverKeys]

  const separatorColor = window._marveen?.kanbanSwimlanes?.separatorColor

  for (const key of keys) {
    const meta = kanbanSwimlaneMeta(key)
    const collapsed = kanbanCollapsedLanes.has(key)

    const laneCardsByStatus = {}
    let totalCount = 0
    for (const def of KANBAN_STATUS_DEFS) {
      const cards = grouped[def.status].filter(c => kanbanSwimlaneKeyFor(c) === key)
      laneCardsByStatus[def.status] = cards
      if (!kanbanHiddenColumns.has(def.status)) totalCount += cards.length
    }

    const lane = document.createElement('div')
    lane.className = 'kanban-swimlane' + (collapsed ? ' collapsed' : '')
    lane.dataset.group = key
    if (separatorColor) lane.style.borderBottomColor = separatorColor

    const header = document.createElement('div')
    header.className = 'kanban-swimlane-header'
    header.innerHTML = `
      <span class="kanban-swimlane-avatar ${meta.avatarClass}">${escapeHtml(meta.avatarChar)}</span>
      <span class="kanban-swimlane-name">${escapeHtml(meta.label)}</span>
      <span class="kanban-swimlane-count">${totalCount}</span>
      <button class="kanban-swimlane-toggle" type="button" aria-expanded="${!collapsed}" title="${collapsed ? t('kanban.swimlane.expand') : t('kanban.swimlane.collapse')}">${collapsed ? '▶' : '▼'}</button>
    `
    header.querySelector('.kanban-swimlane-toggle').addEventListener('click', (e) => {
      e.stopPropagation()
      if (kanbanCollapsedLanes.has(key)) kanbanCollapsedLanes.delete(key)
      else kanbanCollapsedLanes.add(key)
      renderKanban()
    })
    lane.appendChild(header)

    const body = document.createElement('div')
    body.className = 'kanban-swimlane-body'
    for (const def of KANBAN_STATUS_DEFS) {
      if (kanbanHiddenColumns.has(def.status)) continue
      const col = document.createElement('div')
      col.className = 'kanban-swimlane-col'

      const colHeader = document.createElement('div')
      colHeader.className = 'kanban-swimlane-col-header'
      colHeader.textContent = typeof def.title === 'function' ? def.title() : def.title

      const colBody = document.createElement('div')
      colBody.className = 'kanban-col-body kanban-swimlane-col-body'
      colBody.dataset.status = def.status

      const cards = laneCardsByStatus[def.status].sort(kanbanCardSorter(kanbanSort))
      for (const card of cards) {
        colBody.appendChild(createCardEl(card, buildEmbeddedSubtrees(card.id, embeddedSubtaskIds)))
      }
      _wireColumn?.(colBody)

      col.appendChild(colHeader)
      col.appendChild(colBody)
      body.appendChild(col)
    }
    lane.appendChild(body)
    board.appendChild(lane)
  }

  updateSubtaskBadges(embeddedSubtaskIds)

  // WIP limit badges: update column-header count spans with "count/limit" when configured
  updateWipBadges(grouped, columnCounts)
}

// Map column status keys to their count-span IDs
const WIP_COUNT_IDS = {
  planned: 'countPlanned',
  in_progress: 'countInProgress',
  testing: 'countTesting',
  waiting: 'countWaiting',
  done: 'countDone',
}

// "{open} open / {all} on the board", plus "({n} shown)" while a filter
// narrows the board. The numbers come from kanban-totals.js.
function renderKanbanBoardTotals(visibleCount) {
  const el = document.getElementById('kanbanBoardTotals')
  if (!el) return
  const filtered = !!kanbanProjectFilter || !!kanbanAssigneeFilter || kanbanLabelFilter.size > 0
  const { open, all, shown } = kanbanBoardTotals({
    cards: kanbanCards, pagedMode: _kanbanPagedMode, paging: _kanbanColumnPaging, filtered, visibleCount,
  })
  let text = t('kanban.totals', { open, all })
  if (shown !== null) text += ' ' + t('kanban.totals_shown', { n: shown })
  el.textContent = text
}

function updateWipBadges(grouped, columnCounts) {
  const cfg = window._marveen?.kanbanWip
  for (const [status, cards] of Object.entries(grouped)) {
    const el = document.getElementById(WIP_COUNT_IDS[status])
    if (!el) continue
    const limit = cfg?.limits?.[status] || 0
    if (!limit) {
      // No limit configured: restore plain count and clear WIP styling
      el.textContent = columnCounts?.[status] ?? cards.length
      delete el.dataset.wip
      el.style.color = ''
      el.style.borderColor = ''
      continue
    }
    const count = columnCounts?.[status] ?? cards.length
    el.textContent = `${count}/${limit}`
    let state, color
    if (count > limit) {
      state = 'over'; color = cfg.overColor
    } else if (count === limit) {
      state = 'full'; color = cfg.fullColor
    } else if ((count / limit) * 100 >= cfg.warnPct) {
      state = 'warn'; color = cfg.warnColor
    } else {
      state = 'ok'; color = cfg.okColor
    }
    el.dataset.wip = state
    el.style.color = color
    el.style.borderColor = color
  }
}

function updateSubtaskBadges(embeddedSubtaskIds) {
  for (const el of document.querySelectorAll('.kanban-card[data-id]')) {
    const id = el.dataset.id
    const badge = el.querySelector('.kanban-subtask-badge')
    if (!badge) continue
    const nonEmbedded = kanbanCards.filter(c => c.parent_id === id && !embeddedSubtaskIds.has(c.id))
    if (nonEmbedded.length > 0) {
      badge.textContent = `${nonEmbedded.length} subtask`
      badge.style.display = ''
      badge.onclick = (e) => {
        e.stopPropagation()
        const card = kanbanCards.find(c => c.id === id)
        if (card) showCardDetail(card)
      }
    } else {
      badge.style.display = 'none'
    }
  }
}

// Returns the height of the subtree rooted at cardId using the in-memory
// kanbanCards list (0 = leaf, 1 = has children, 2 = has grandchildren).
// Used by the DnD depth guard to validate cross-parent drops.
function subtreeHeightLocal(cardId) {
  const children = kanbanCards.filter(c => c.parent_id === cardId)
  if (children.length === 0) return 0
  return 1 + Math.max(...children.map(c => subtreeHeightLocal(c.id)))
}

// Builds the nested embedded-subtree structure for a card's board rendering.
// Returns an array of { card, children } where `children` are the depth-2
// grandchildren (already filtered to embeddedSubtaskIds).
function buildEmbeddedSubtrees(parentId, embeddedSubtaskIds) {
  return kanbanCards
    .filter(c => c.parent_id === parentId && embeddedSubtaskIds.has(c.id))
    .sort((a, b) => a.sort_order - b.sort_order)
    .map(child => ({
      card: child,
      children: kanbanCards
        .filter(gc => gc.parent_id === child.id && embeddedSubtaskIds.has(gc.id))
        .sort((a, b) => a.sort_order - b.sort_order),
    }))
}

function createCardEl(card, embeddedTrees = []) {
  const el = document.createElement('div')
  el.className = 'kanban-card'
  el.dataset.id = card.id
  el.dataset.priority = card.priority
  el.draggable = _canWriteKanban && isManualSort(kanbanSort)

  // Assignee chip. Match the card's assignee against the known list
  // case-insensitively (a card stored as "gorcsevivan" must still match the
  // list entry "GorcsevIvan"). When the assignee is set but not in the list
  // at all, still render a fallback chip with the raw name + a neutral dot,
  // so a card never silently loses its assignee chip on a name mismatch.
  const rawAssignee = card.assignee ? String(card.assignee).trim() : ''
  const assignee = rawAssignee
    ? kanbanAssignees.find((a) => a.name.toLowerCase() === rawAssignee.toLowerCase())
    : null
  // Display the persona displayName (falling back to the id) per #216, while
  // keeping the robust match above and the raw-name fallback chip below.
  const assigneeLabel = assignee ? (assignee.displayName || assignee.name) : ''
  const assigneeHtml = assignee
    ? `<span class="kanban-card-assignee"><span class="assignee-dot ${assignee.type}">${escapeHtml(assigneeLabel[0])}</span>${escapeHtml(assigneeLabel)}</span>`
    : rawAssignee
      ? `<span class="kanban-card-assignee"><span class="assignee-dot unknown">${escapeHtml(rawAssignee[0])}</span>${escapeHtml(rawAssignee)}</span>`
      : ''

  let dueHtml = ''
  if (card.due_date) {
    const d = new Date(card.due_date * 1000)
    const now = new Date()
    const overdue = d < now && card.status !== 'done'
    const label = d.toLocaleDateString('hu-HU', { month: 'short', day: 'numeric' })
    dueHtml = `<span class="kanban-card-due ${overdue ? 'overdue' : ''}">${label}</span>`
  }

  const projectHtml = card.project
    ? `<span class="kanban-card-project">${escapeHtml(card.project)}</span>`
    : ''

  // Label footer pills: at most 3 shown + a "+N" overflow indicator. Each pill
  // (except the overflow one) toggles that label into the active label-filter
  // when clicked, mirroring the priority quick-filter chips above the board.
  let labelsHtml = ''
  if (Array.isArray(card.labels) && card.labels.length > 0) {
    const shown = card.labels.slice(0, 3)
    const overflow = card.labels.length - shown.length
    const pills = shown.map((l) =>
      `<span class="kanban-card-label-pill" data-label-id="${escapeHtml(l.id)}" style="--label-color:${escapeHtml(l.color)}" title="${t('kanban.label.filter_tooltip', { name: escapeHtml(l.name) })}">#${escapeHtml(l.name)}</span>`
    ).join('')
    const overflowHtml = overflow > 0
      ? `<span class="kanban-card-label-pill kanban-card-label-overflow" title="${t('kanban.label.overflow_tooltip', { n: overflow })}">+${overflow}</span>`
      : ''
    labelsHtml = `<div class="kanban-card-labels">${pills}${overflowHtml}</div>`
  }

  const seqHtml = card.seq != null
    ? `<span class="kanban-card-seq" style="font-family:monospace;font-size:11px;color:var(--muted);margin-right:5px">#${card.seq}</span>`
    : ''

  // Card aging: left stripe + top-right badge based on hours since last update.
  // Skipped for done cards. Config thresholds and colours come from window._marveen.kanbanAging.
  let agingBadgeHtml = ''
  const agingCfg = window._marveen?.kanbanAging
  if (agingCfg && card.updated_at && card.status !== 'done') {
    const hoursOld = (Date.now() / 1000 - card.updated_at) / 3600
    let agingLevel = null
    let agingColor = null
    if (hoursOld >= agingCfg.criticalH) {
      agingLevel = 'critical'; agingColor = agingCfg.criticalColor
    } else if (hoursOld >= agingCfg.cautionH) {
      agingLevel = 'caution'; agingColor = agingCfg.cautionColor
    } else if (hoursOld >= agingCfg.warnH) {
      agingLevel = 'warn'; agingColor = agingCfg.warnColor
    }
    if (agingLevel) {
      const days = Math.floor(hoursOld / 24)
      const ageLabel = days >= 1 ? `${days}d` : `${Math.floor(hoursOld)}h`
      const exact = new Date(card.updated_at * 1000).toLocaleString('hu-HU')
      agingBadgeHtml = `<span class="kanban-card-aging-badge kanban-card-aging-${agingLevel}" style="color:${agingColor}" title="${t('kanban.aging.tooltip', { exact })}">⏳ ${ageLabel}</span>`
      el.dataset.aging = agingLevel
      el.style.setProperty('--card-aging-color', agingColor)
    }
  }

  // Embedded subtasks: rendered as mini-cards below a divider. Depth-1
  // children are shown directly; depth-2 grandchildren are nested inside
  // their depth-1 parent with extra indentation and a collapse toggle.
  function assigneeChip(card) {
    const raw = card.assignee ? String(card.assignee).trim() : ''
    if (!raw) return ''
    const found = kanbanAssignees.find(a => a.name.toLowerCase() === raw.toLowerCase())
    const label = found ? (found.displayName || found.name) : raw
    return `<span class="kanban-embedded-assignee">${escapeHtml(label)}</span>`
  }
  let embeddedHtml = ''
  if (embeddedTrees.length > 0) {
    const items = embeddedTrees.map(({ card: c, children: grandchildren }) => {
      const cSeq = c.seq != null ? `<span class="kanban-embedded-seq">#${c.seq}</span> ` : ''
      const hasGc = grandchildren.length > 0
      const toggleHtml = hasGc
        ? `<button class="kanban-subtask-toggle" type="button" aria-expanded="true" title="Összecsuk/kinyit">▼</button>`
        : ''
      const gcHtml = hasGc
        ? `<div class="kanban-embedded-grandchildren">` +
          grandchildren.map(gc => {
            const gcSeq = gc.seq != null ? `<span class="kanban-embedded-seq">#${gc.seq}</span> ` : ''
            return `<div class="kanban-embedded-subtask kanban-depth-2" data-id="${escapeHtml(gc.id)}">${gcSeq}${escapeHtml(gc.title)}${assigneeChip(gc)}</div>`
          }).join('') +
          `</div>`
        : ''
      return `<div class="kanban-embedded-subtask" data-id="${escapeHtml(c.id)}">${cSeq}${escapeHtml(c.title)}${assigneeChip(c)}${toggleHtml}${gcHtml}</div>`
    }).join('')
    embeddedHtml = `<div class="kanban-embedded-subtasks">${items}</div>`
  }

  // The phase and the percent, shown only when they are stated (S4b).
  const phaseText = kanbanPhaseKey(card.phase) ? kanbanPhaseLabel(card.phase) : ''
  const shownPct = displayedProgress(card)
  const pctText = shownPct === null ? '' : `${shownPct}%`
  const phaseHtml = phaseText || pctText
    ? `<span class="kanban-card-phase">${escapeHtml([phaseText, pctText].filter(Boolean).join(' '))}</span>`
    : ''

  el.innerHTML = `
    ${projectHtml}
    <div class="kanban-card-title">${seqHtml}${escapeHtml(card.title)}</div>
    <div class="kanban-card-footer">${phaseHtml}${assigneeHtml}${dueHtml}</div>
    ${labelsHtml}
    <div class="kanban-card-actions">
      <button class="card-breakdown-btn" title="${t('kanban.btn.breakdown')}" aria-label="${t('kanban.btn.breakdown')}">⚡</button>
    </div>
    ${agingBadgeHtml}
    <div class="kanban-subtask-badge" style="display:none"></div>
    ${embeddedHtml}
  `

  // "AI szétbont" gomb – ne nyissa meg a detail modalt
  el.querySelector('.card-breakdown-btn').addEventListener('click', (e) => {
    e.stopPropagation()
    triggerBreakdown(card)
  })

  // Label pills -> toggle that label into the active filter (don't open detail)
  el.querySelectorAll('.kanban-card-label-pill[data-label-id]').forEach((pillEl) => {
    pillEl.addEventListener('click', (e) => {
      e.stopPropagation()
      toggleKanbanLabelFilter(pillEl.dataset.labelId)
    })
  })

  // Click on any embedded subtask (depth-1 or depth-2) -> open that card's detail.
  // stopPropagation prevents the parent card's click handler from also firing.
  el.querySelectorAll('.kanban-embedded-subtask').forEach(subEl => {
    subEl.addEventListener('click', (e) => {
      if (e.target.closest('.kanban-subtask-toggle')) return  // handled by toggle
      e.stopPropagation()
      const child = kanbanCards.find(c => c.id === subEl.dataset.id)
      if (child) showCardDetail(child)
    })
  })

  // Collapse/expand toggle for depth-1 items that have depth-2 grandchildren.
  el.querySelectorAll('.kanban-subtask-toggle').forEach(toggleBtn => {
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const subtaskEl = toggleBtn.closest('.kanban-embedded-subtask')
      const gcContainer = subtaskEl?.querySelector('.kanban-embedded-grandchildren')
      if (!gcContainer) return
      const expanding = gcContainer.hidden
      gcContainer.hidden = !expanding
      toggleBtn.textContent = expanding ? '▼' : '▶'
      toggleBtn.setAttribute('aria-expanded', expanding ? 'true' : 'false')
    })
  })

  // Cross-parent DnD: dropping a dragged card ON this card reparents it.
  // Depth guard: target.depth + 1 + subtreeHeight(dragged) must be <= 2.
  el.addEventListener('dragover', (e) => {
    const dragging = document.querySelector('.kanban-card.dragging')
    if (!dragging || dragging.dataset.id === card.id) return
    if (card.depth >= 2) return  // can't add children to depth-2
    const sh = subtreeHeightLocal(dragging.dataset.id)
    if (card.depth + 1 + sh > 2) {
      // Valid to intercept but can't reparent: show no-drop without letting column handle it
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'none'
      el.classList.add('drop-target-invalid')
      return
    }
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'link'
    el.classList.add('drop-target-parent')
  })

  el.addEventListener('dragleave', (e) => {
    if (!el.contains(e.relatedTarget)) {
      el.classList.remove('drop-target-parent', 'drop-target-invalid')
    }
  })

  el.addEventListener('drop', async (e) => {
    el.classList.remove('drop-target-parent', 'drop-target-invalid')
    const cardId = e.dataTransfer.getData('text/plain')
    if (!cardId || cardId === card.id) return
    if (card.depth >= 2) return
    const sh = subtreeHeightLocal(cardId)
    if (card.depth + 1 + sh > 2) return
    e.preventDefault()
    e.stopPropagation()
    try {
      const r = await fetch(`/api/kanban/${encodeURIComponent(cardId)}/parent`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent_id: card.id }),
      })
      if (!r.ok) { const err = await r.json().catch(() => ({})); showToast(getErrorMessage(err, t('kanban.toast.move_error'))); return }
      loadKanban()
    } catch {
      showToast(t('kanban.toast.move_error'))
    }
  })

  // Drag events
  el.addEventListener('dragstart', (e) => {
    el.classList.add('dragging')
    e.dataTransfer.setData('text/plain', card.id)
    e.dataTransfer.effectAllowed = 'move'
  })
  el.addEventListener('dragend', () => el.classList.remove('dragging'))

  // Touch equivalent of the above -- see wireKanbanCardTouchDnD. Wired before
  // the click listener so its capture-phase guard can swallow the tap that
  // ends a drag. Touch drag ignores el.draggable entirely (it's a manual
  // touchstart/move/end handler, not the HTML5 DnD API), so it needs its own
  // gate -- skip wiring it at all when the role cannot move cards.
  if (_canWriteKanban && isManualSort(kanbanSort)) _wireCardTouch?.(el, card)

  // Click -> detail
  el.addEventListener('click', () => showCardDetail(card))

  return el
}


// === New card modal ===
function openNewCardModal(status) {
  document.getElementById('cardModalTitle').textContent = t('kanban.modal.title_new')
  document.getElementById('cardTitle').value = ''
  document.getElementById('cardDesc').value = ''
  document.getElementById('cardPhase').value = ''
  document.getElementById('cardProgress').value = ''
  document.getElementById('cardPriority').value = 'normal'
  document.getElementById('cardProject').value = ''
  document.getElementById('cardDue').value = ''
  document.getElementById('cardEditId').value = ''
  document.getElementById('cardEditStatus').value = status || 'planned'
  populateAssigneeSelect('cardAssignee')
  populateProjectSuggestions()
  _openModal?.(cardModalOverlay)
  setTimeout(() => document.getElementById('cardTitle').focus(), 200)
}

function populateAssigneeSelect(selectId, selected) {
  const sel = document.getElementById(selectId)
  sel.innerHTML = '<option value="">-- Nincs --</option>'
  for (const a of kanbanAssignees) {
    const opt = document.createElement('option')
    opt.value = a.name
    opt.textContent = a.displayName || a.name
    if (selected && a.name === selected) opt.selected = true
    sel.appendChild(opt)
  }
}

// Save card (create or update)
document.getElementById('saveCardBtn').addEventListener('click', async () => {
  const title = document.getElementById('cardTitle').value.trim()
  if (!title) { document.getElementById('cardTitle').focus(); return }

  // half-typed percent (text that is not a number): stop here with the save error, nothing is sent or cleared
  const progress = progressFromInput(document.getElementById('cardProgress'))
  if (!progress.ok) { showToast(t('kanban.toast.save_error')); return }

  const data = {
    title,
    description: document.getElementById('cardDesc').value.trim() || null,
    assignee: document.getElementById('cardAssignee').value || null,
    priority: document.getElementById('cardPriority').value,
    project: document.getElementById('cardProject').value.trim() || null,
    due_date: document.getElementById('cardDue').value
      ? Math.floor(new Date(document.getElementById('cardDue').value).getTime() / 1000)
      : null,
    // An empty field is null (not stated). A value the server refuses (400) is shown as an error, not clamped here.
    phase: document.getElementById('cardPhase').value || null,
    progress: progress.value,
  }

  const editId = document.getElementById('cardEditId').value

  try {
    if (editId) {
      const res = await fetch(`/api/kanban/${encodeURIComponent(editId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
      // apiData carries the full response object for getErrorMessage(); do NOT use err.message
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw Object.assign(new Error('api call failed'), { apiData: e }) }
      showToast(t('kanban.toast.card_updated'))
    } else {
      data.status = document.getElementById('cardEditStatus').value
      const res = await fetch('/api/kanban', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
      // apiData carries the full response object for getErrorMessage(); do NOT use err.message
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw Object.assign(new Error('api call failed'), { apiData: e }) }
      showToast(t('kanban.toast.card_created'))
    }
    _closeModal?.(cardModalOverlay)
    loadKanban()
  } catch (err) {
    showToast(getErrorMessage(err.apiData, t('kanban.toast.save_error')))
  }
})

// === Tokens per card (in the detail modal) ===
// The assignee's token use while this card was in_progress. The number is an upper bound when the agent had
// other cards in_progress at the same time, and the text says so instead of splitting it.
function formatTokenCount(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M'
  if (n >= 1e3) return Math.round(n / 1e3) + 'k'
  return String(n)
}

async function renderCardTokensSection(card) {
  const box = document.getElementById('cardDetailTokens')
  const body = document.getElementById('cardDetailTokensBody')
  if (!box || !body) return
  box.hidden = true
  body.textContent = ''
  let data
  try {
    const r = await fetch(`/api/kanban/${encodeURIComponent(card.id)}/tokens`)
    if (!r.ok) return
    data = await r.json()
  } catch { return }
  if (!data || !data.agent || !Array.isArray(data.windows) || data.windows.length === 0) return
  const lines = []
  if (data.totalCalls === 0) {
    // A zero from a window the log no longer covers is not "no tokens used": say the data is gone instead.
    if (!data.dataExpired) lines.push(t('kanban.tokens.none'))
  } else {
    // Cache reads dominate the raw sum (96-98% on measured cards), so the headline names the three kinds
    // instead of one big number.
    lines.push(t('kanban.tokens.total', {
      output: formatTokenCount(data.outputTokens),
      fresh: formatTokenCount(data.freshInputTokens),
      cached: formatTokenCount(data.cacheReadTokens),
      calls: data.totalCalls,
    }))
    for (const m of data.perModel) {
      lines.push(`${m.model || '?'}: ${t('kanban.tokens.model_line', { output: formatTokenCount(m.outputTokens), calls: m.calls })}`)
    }
  }
  if (data.dataExpired) lines.push(t('kanban.tokens.expired', { days: data.retentionDays }))
  if (data.overlappingCards > 0) lines.push(t('kanban.tokens.overlap', { n: data.overlappingCards }))
  const lastTo = data.windows[data.windows.length - 1].to
  if (data.dataUntil && data.dataUntil < lastTo) {
    lines.push(t('kanban.tokens.data_until', { time: new Date(data.dataUntil * 1000).toLocaleString() }))
  }
  for (const line of lines) {
    const div = document.createElement('div')
    div.textContent = line
    body.appendChild(div)
  }
  box.title = t('kanban.tokens.tooltip', { agent: data.agent })
  box.hidden = false
}

// === Card labels (in the detail modal) ===
// Always re-fetches the card's own labels via the dedicated endpoint instead
// of trusting card.labels -- callers that pass a card object sourced from
// /api/kanban/:id/children (subtask list) don't have labels embedded, only
// the bulk board listing (/api/kanban) does.
async function renderCardLabelsSection(card) {
  const listEl = document.getElementById('cardLabelList')
  const addSelect = document.getElementById('cardLabelAdd')
  const newBtn = document.getElementById('cardLabelNewBtn')
  const newForm = document.getElementById('cardLabelNewForm')
  const newNameInput = document.getElementById('cardLabelNewName')
  const newColorsEl = document.getElementById('cardLabelNewColors')
  const newSaveBtn = document.getElementById('cardLabelNewSaveBtn')

  let attached = []
  try {
    attached = await (await fetch(`/api/kanban/${encodeURIComponent(card.id)}/labels`)).json()
  } catch { /* leave empty -- pill list just stays blank */ }

  listEl.innerHTML = ''
  for (const label of attached) {
    const pill = document.createElement('span')
    pill.className = 'label-pill'
    pill.style.setProperty('--label-color', label.color)
    pill.innerHTML = `#${escapeHtml(label.name)} <button class="label-pill-remove" title="${t('kanban.label.remove_btn')}" aria-label="${t('kanban.label.remove_btn')}">&times;</button>`
    pill.querySelector('.label-pill-remove').addEventListener('click', async () => {
      try {
        await fetch(`/api/kanban/${encodeURIComponent(card.id)}/labels/${encodeURIComponent(label.id)}`, { method: 'DELETE' })
        renderCardLabelsSection(card)
        loadKanban()
      } catch { showToast(t('kanban.toast.label_remove_error')) }
    })
    listEl.appendChild(pill)
  }

  const attachedIds = new Set(attached.map((l) => l.id))
  addSelect.innerHTML = `<option value="">-- ${t('kanban.label.add_placeholder')} --</option>`
  for (const label of kanbanAllLabels) {
    if (attachedIds.has(label.id)) continue
    const opt = document.createElement('option')
    opt.value = label.id
    opt.textContent = label.name
    addSelect.appendChild(opt)
  }
  addSelect.onchange = async () => {
    const labelId = addSelect.value
    if (!labelId) return
    try {
      await fetch(`/api/kanban/${encodeURIComponent(card.id)}/labels`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ labelId }),
      })
      renderCardLabelsSection(card)
      loadKanban()
    } catch { showToast(t('kanban.toast.label_add_error')) }
  }

  newForm.style.display = 'none'
  newBtn.onclick = () => {
    newForm.style.display = newForm.style.display === 'none' ? '' : 'none'
    newNameInput.value = ''
  }

  const palette = window._marveen?.kanbanLabels?.colors || ['#64748b']
  newColorsEl.innerHTML = ''
  let selectedColor = palette[0]
  palette.forEach((color, i) => {
    const sw = document.createElement('span')
    sw.className = 'label-color-swatch' + (i === 0 ? ' selected' : '')
    sw.style.background = color
    sw.addEventListener('click', () => {
      selectedColor = color
      newColorsEl.querySelectorAll('.label-color-swatch').forEach((s) => s.classList.remove('selected'))
      sw.classList.add('selected')
    })
    newColorsEl.appendChild(sw)
  })

  newSaveBtn.onclick = async () => {
    const name = newNameInput.value.trim()
    if (!name) { newNameInput.focus(); return }
    try {
      const r = await fetch('/api/kanban/labels', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, color: selectedColor }),
      })
      if (!r.ok) { showToast(t('kanban.toast.label_create_error')); return }
      const newLabel = await r.json()
      kanbanAllLabels.push(newLabel)
      await fetch(`/api/kanban/${encodeURIComponent(card.id)}/labels`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ labelId: newLabel.id }),
      })
      newForm.style.display = 'none'
      renderCardLabelsSection(card)
      loadKanban()
    } catch { showToast(t('kanban.toast.label_create_error')) }
  }
}

// === Card detail ===
// Fills the "Time in progress" meta item from the card's own status-change log.
// Fire-and-forget: the panel is usable while it loads, and a failed request just
// leaves the value at "not measured".
async function loadActiveTime(card) {
  const el = document.getElementById('metaActiveValue')
  if (!el) return
  let text = null
  try {
    const res = await fetch(`/api/kanban/${encodeURIComponent(card.id)}/events`)
    if (res.ok) {
      const events = await res.json()
      text = formatActiveTime(sumInProgressSeconds(events, Math.floor(Date.now() / 1000), card), t)
    }
  } catch { /* shown as not measured */ }
  // The panel may have been re-rendered for another card while the request was in flight.
  if (!el.isConnected) return
  el.textContent = text ?? t('kanban.active.none')
  el.title = text ? t('kanban.active.tooltip') : t('kanban.active.tooltip_none')
}

// === Live state of the assignee agent (in the detail modal) ===
// The pure part (which agent, which state) is in kanban-agent-state.js; this is the fetch and the DOM.
const AGENT_LIVE_POLL_MS = 5000
let agentLiveTimer = null

function stopAgentLivePoll() {
  if (agentLiveTimer) { clearInterval(agentLiveTimer); agentLiveTimer = null }
}

async function refreshAgentLiveState(agentId) {
  const item = document.getElementById('metaAgentStateItem')
  const val = document.getElementById('metaAgentStateValue')
  if (!item || !val) { stopAgentLivePoll(); return }
  // A hidden tab asks nobody: each request is a pass over the fleet's tmux sessions on the server. The next tick after
  // the tab is visible again refreshes (the modal keeps its last reading until then).
  if (document.hidden) return
  let state = null
  try {
    const res = await fetch('/api/agents/activity')
    if (res.ok) state = agentLiveState(await res.json(), agentId)
  } catch { /* shown as hidden: no reading is better than a wrong one */ }
  // The modal may have been re-rendered for another card, or closed, while the request was in flight.
  if (!val.isConnected) return
  if (state === null) { item.hidden = true; return }
  val.textContent = ''
  const dot = document.createElement('span')
  dot.className = `agent-live-dot agent-live-dot--${state}`
  val.appendChild(dot)
  val.appendChild(document.createTextNode(t(`kanban.agent_state.${state}`)))
  val.title = t('kanban.agent_state.tooltip')
  item.hidden = false
}

function startAgentLivePoll(agentId) {
  stopAgentLivePoll()
  refreshAgentLiveState(agentId)
  agentLiveTimer = setInterval(() => {
    // Stops by itself once the modal is closed or the element is gone.
    if (!cardDetailOverlay.classList.contains('active') || !document.getElementById('metaAgentStateValue')) { stopAgentLivePoll(); return }
    refreshAgentLiveState(agentId)
  }, AGENT_LIVE_POLL_MS)
}

export async function showCardDetail(card) {
  // Running number (#N) in the title bar, plus the stable hex id in the meta.
  const seqPrefix = card.seq != null ? `#${card.seq} ` : ''
  document.getElementById('cardDetailTitle').textContent = `${seqPrefix}${card.title}`

  // Case-insensitive match; fall back to the raw stored name so a casing
  // mismatch (or an unregistered assignee) shows the actual name, not "nincs".
  const rawDetailAssignee = card.assignee ? String(card.assignee).trim() : ''
  const assignee = rawDetailAssignee
    ? kanbanAssignees.find((a) => a.name.toLowerCase() === rawDetailAssignee.toLowerCase())
    : null
  const assigneeDisplay = assignee ? (assignee.displayName || assignee.name) : (rawDetailAssignee || '-- nincs --')
  const liveAgentId = liveAgentIdForAssignee(assignee, mainAgentId())
  const priorityLabels = { low: t('kanban.priority.low'), normal: t('kanban.priority.normal'), high: t('kanban.priority.high'), urgent: t('kanban.priority.urgent') }
  const statusLabels = { planned: t('kanban.status.planned'), in_progress: t('kanban.status.in_progress'), testing: t('kanban.status.testing'), waiting: t('kanban.status.waiting'), done: t('kanban.status.done') }

  const meta = document.getElementById('cardDetailMeta')
  const idLabel = (card.seq != null ? `#${card.seq} · ` : '') + card.id
  meta.innerHTML = `
    <div class="meta-item">
      <span class="meta-label">${t('kanban.meta.id')}</span>
      <span class="meta-value" style="font-family:monospace" title="${t('kanban.meta.id_tooltip')}">${escapeHtml(idLabel)}</span>
    </div>
    <div class="meta-item">
      <span class="meta-label">${t('kanban.meta.status')}</span>
      <span class="meta-value meta-value-editable" id="metaStatusValue" data-card-id="${card.id}" title="${t('kanban.meta.edit_tooltip')}">${statusLabels[card.status] || card.status}</span>
    </div>
    <div class="meta-item">
      <span class="meta-label">${t('kanban.meta.assignee')}</span>
      <span class="meta-value meta-value-editable" id="metaAssigneeValue" data-card-id="${card.id}" title="${t('kanban.meta.edit_tooltip')}">${escapeHtml(assigneeDisplay)}</span>
    </div>
    ${liveAgentId ? `
    <div class="meta-item" id="metaAgentStateItem" hidden>
      <span class="meta-label">${t('kanban.meta.agent_state')}</span>
      <span class="meta-value" id="metaAgentStateValue"></span>
    </div>
    ` : ''}
    <div class="meta-item">
      <span class="meta-label">${t('kanban.meta.priority')}</span>
      <span class="meta-value">${priorityLabels[card.priority]}</span>
    </div>
    <div class="meta-item">
      <span class="meta-label">${t('kanban.meta.phase')}</span>
      <span class="meta-value">${kanbanPhaseKey(card.phase) ? escapeHtml(kanbanPhaseLabel(card.phase)) : '-'}</span>
    </div>
    <div class="meta-item">
      <span class="meta-label">${t('kanban.meta.progress')}</span>
      <span class="meta-value">${displayedProgress(card) === null ? '-' : `${displayedProgress(card)}%`}</span>
    </div>
    <div class="meta-item">
      <span class="meta-label">${t('kanban.meta.project')}</span>
      <span class="meta-value">${card.project ? escapeHtml(card.project) : t('kanban.meta.none')}</span>
    </div>
    <div class="meta-item">
      <span class="meta-label">${t('kanban.meta.deadline')}</span>
      <span class="meta-value">${card.due_date ? new Date(card.due_date * 1000).toLocaleDateString(getLang() === 'en' ? 'en-US' : 'hu-HU') : t('kanban.meta.none')}</span>
    </div>
    <div class="meta-item">
      <span class="meta-label">${t('kanban.meta.active')}</span>
      <span class="meta-value" id="metaActiveValue">${t('kanban.active.loading')}</span>
    </div>
    ${card.status === 'waiting' && card.waiting_for ? `
    <div class="meta-item">
      <span class="meta-label">${t('kanban.meta.waiting_for')}</span>
      <span class="meta-value">${escapeHtml(card.waiting_for)}</span>
    </div>
    ` : ''}
  `
  loadActiveTime(card)
  if (liveAgentId) startAgentLivePoll(liveAgentId)
  else stopAgentLivePoll()

  // Inline edit for status on detail view. HTML5 drag & drop is the only way to
  // change a card's column, and it is dead on touch devices (no dragstart is
  // ever fired), so on a phone the board was effectively read-only. This is the
  // pointer-independent path: tap the card, pick the new status. Mirrors the
  // assignee editor below, but POSTs to /move rather than PUT -- /move is what
  // recomputes sort_order AND fires the in_progress agent dispatch, which a
  // plain PUT would silently skip.
  const statusValueEl = document.getElementById('metaStatusValue')
  statusValueEl.addEventListener('click', () => {
    if (statusValueEl.querySelector('select')) return
    const current = card.status
    const sel = document.createElement('select')
    sel.style.cssText = 'padding:2px 6px; border-radius:4px; border:1px solid var(--border); background:var(--bg-card); color:var(--text); font-size:inherit'
    for (const s of ['planned', 'in_progress', 'waiting', 'testing', 'done']) {
      const opt = document.createElement('option')
      opt.value = s
      opt.textContent = statusLabels[s] || s
      if (s === current) opt.selected = true
      sel.appendChild(opt)
    }
    statusValueEl.innerHTML = ''
    statusValueEl.appendChild(sel)
    sel.focus()
    const restore = (status) => { statusValueEl.textContent = statusLabels[status] || status }
    const save = async () => {
      const newVal = sel.value
      if (newVal === current) { restore(current); return }
      try {
        const r = await fetch(`/api/kanban/${encodeURIComponent(card.id)}/move`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: newVal, sort_order: 0 }),
        })
        if (!r.ok) throw new Error('move failed')
        card.status = newVal
        restore(newVal)
        showToast(t('kanban.toast.status_updated'))
        loadKanban && loadKanban()
      } catch {
        restore(current)
        showToast(t('kanban.toast.move_error'))
      }
    }
    sel.addEventListener('change', save)
    sel.addEventListener('blur', () => {
      if (statusValueEl.querySelector('select')) restore(card.status)
    })
  })

  // Inline edit for assignee on detail view
  const assigneeValueEl = document.getElementById('metaAssigneeValue')
  assigneeValueEl.addEventListener('click', () => {
    if (assigneeValueEl.querySelector('select')) return
    const current = card.assignee || ''
    const sel = document.createElement('select')
    sel.style.cssText = 'padding:2px 6px; border-radius:4px; border:1px solid var(--border); background:var(--bg-card); color:var(--text); font-size:inherit'
    sel.innerHTML = '<option value="">-- Nincs --</option>'
    for (const a of kanbanAssignees) {
      const opt = document.createElement('option')
      opt.value = a.name
      opt.textContent = a.displayName || a.name
      if (a.name === current) opt.selected = true
      sel.appendChild(opt)
    }
    assigneeValueEl.innerHTML = ''
    assigneeValueEl.appendChild(sel)
    sel.focus()
    const save = async () => {
      const newVal = sel.value || null
      if (newVal === current || (newVal === null && !current)) {
        assigneeValueEl.textContent = current ? current : '-- nincs --'
        return
      }
      try {
        const r = await fetch(`/api/kanban/${encodeURIComponent(card.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          // status: undefined drops the status from the body: the card is a snapshot, and a status change is a /move
          body: JSON.stringify({ ...card, status: undefined, assignee: newVal }),
        })
        if (!r.ok) throw new Error('PUT failed')
        card.assignee = newVal
        assigneeValueEl.textContent = newVal ? newVal : '-- nincs --'
        showToast(t('kanban.toast.assignee_updated'))
        loadKanban && loadKanban()
      } catch {
        assigneeValueEl.textContent = current ? current : '-- nincs --'
        showToast(t('kanban.toast.save_error'))
      }
    }
    sel.addEventListener('change', save)
    sel.addEventListener('blur', () => {
      if (assigneeValueEl.querySelector('select')) {
        assigneeValueEl.textContent = card.assignee ? card.assignee : '-- nincs --'
      }
    })
  })

  document.getElementById('cardDetailDesc').textContent = card.description || ''

  renderCardLabelsSection(card)
  renderCardTokensSection(card)

  // #115: Parent meta row — dropdown replaces the old read-only display; shown only when editable
  const parentMetaItem = document.getElementById('parentMetaItem')
  const parentSelect = document.getElementById('parentSelect')
  const canModifyParent = card.status === 'planned' || card.status === 'waiting'
  if (card.parent_id && canModifyParent) {
    // Build the parent-select dropdown: null option + all top-level non-done tasks
    parentSelect.innerHTML = `<option value="">${t('kanban.parent.empty')}</option>`
    const availableParents = kanbanCards.filter(c =>
      !c.parent_id && c.id !== card.id && !c.archived_at &&
      (c.status === 'planned' || c.status === 'in_progress' || c.status === 'testing' || c.status === 'waiting')
    )
    for (const p of availableParents) {
      const opt = document.createElement('option')
      opt.value = p.id
      const fullLabel = (p.seq != null ? `#${p.seq} ` : '') + p.title
      opt.title = fullLabel
      opt.textContent = fullLabel.length > 33 ? fullLabel.slice(0, 32) + '…' : fullLabel
      if (p.id === card.parent_id) opt.selected = true
      parentSelect.appendChild(opt)
    }
    parentSelect.onchange = async () => {
      const newParentId = parentSelect.value || null
      const label = newParentId ? t('kanban.toast.parent_updated') : t('kanban.toast.parent_unset')
      const r = await fetch(`/api/kanban/${encodeURIComponent(card.id)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        // status: undefined drops the status from the body: the card is a snapshot, and a status change is a /move
        body: JSON.stringify({ ...card, status: undefined, parent_id: newParentId }),
      })
      if (r.ok) { card.parent_id = newParentId; showToast(label); loadKanban(); showCardDetail(card) }
      else showToast(t('kanban.toast.save_error'))
    }
    parentMetaItem.style.display = ''
  } else {
    parentMetaItem.style.display = 'none'
  }

  // Load comments
  try {
    const res = await fetch(`/api/kanban/${encodeURIComponent(card.id)}/comments`)
    const comments = await res.json()
    const list = document.getElementById('commentsList')
    list.innerHTML = ''
    for (const c of comments) {
      const date = new Date(c.created_at * 1000).toLocaleString('hu-HU')
      const div = document.createElement('div')
      div.className = 'comment-item'
      div.innerHTML = `
        <div><span class="comment-author">${escapeHtml(c.author)}</span><span class="comment-date">${date}</span></div>
        <div class="comment-body">${escapeHtml(c.content)}</div>
      `
      list.appendChild(div)
    }
  } catch { /* ignore */ }

  // Author select for new comment. Default to the bot assignee resolved by
  // type (never a hard-coded display name -- BOT_NAME differs per deployment),
  // falling back to the first assignee. An old hard-coded name never matched
  // on installs that named their agent otherwise, so the select stayed on "-- Nincs --" and the
  // comment submit silently no-opped (addCommentBtn returns when !author).
  // (Resolution of the #254/#241 overlap: keep #241's type-resolved default
  // over #254's hard-coded "Gábor" -- same deployment-agnostic reasoning.)
  const defaultCommentAuthor =
    (kanbanAssignees.find((a) => a.type === 'owner') || kanbanAssignees[0] || {}).name || ''
  populateAssigneeSelect('commentAuthor', defaultCommentAuthor)

  // Add comment
  document.getElementById('addCommentBtn').onclick = async () => {
    const content = document.getElementById('commentContent').value.trim()
    const author = document.getElementById('commentAuthor').value
    if (!content) { document.getElementById('commentContent').focus(); return }
    if (!author) { showToast(t('kanban.toast.comment_no_author')); return }
    try {
      const res = await fetch(`/api/kanban/${encodeURIComponent(card.id)}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author, content }),
      })
      // Without this check an HTTP error (e.g. 400) still cleared the textarea
      // and "refreshed", so the comment looked sent but was never saved.
      if (!res.ok) {
        let msg = `HTTP ${res.status}`
        try { msg = (await res.json()).error || msg } catch {}
        showToast(t('kanban.toast.comment_failed', { msg }))
        return
      }
      document.getElementById('commentContent').value = ''
      showCardDetail(card) // refresh
    } catch {
      showToast(t('kanban.toast.comment_error'))
    }
  }

  // Edit button
  document.getElementById('cardEditBtn').onclick = () => {
    _closeModal?.(cardDetailOverlay)
    document.getElementById('cardModalTitle').textContent = t('kanban.modal.title_edit')
    document.getElementById('cardTitle').value = card.title
    document.getElementById('cardDesc').value = card.description || ''
    document.getElementById('cardPriority').value = card.priority
    document.getElementById('cardPhase').value = kanbanPhaseKey(card.phase) || ''
    document.getElementById('cardProgress').value = Number.isInteger(card.progress) ? String(card.progress) : ''
    document.getElementById('cardProject').value = card.project || ''
    document.getElementById('cardDue').value = card.due_date
      ? new Date(card.due_date * 1000).toISOString().split('T')[0]
      : ''
    document.getElementById('cardEditId').value = card.id
    document.getElementById('cardEditStatus').value = card.status
    populateAssigneeSelect('cardAssignee', card.assignee)
    populateProjectSuggestions()
    _openModal?.(cardModalOverlay)
  }

  // Archive
  document.getElementById('cardArchiveBtn').onclick = async () => {
    try {
      await fetch(`/api/kanban/${encodeURIComponent(card.id)}/archive`, { method: 'POST' })
      _closeModal?.(cardDetailOverlay)
      showToast(t('kanban.toast.card_archived'))
      loadKanban()
    } catch {
      showToast(t('kanban.toast.archive_error'))
    }
  }

  // Delete
  document.getElementById('cardDeleteBtn').onclick = async () => {
    if (!confirm(t('kanban.confirm.delete'))) return
    try {
      await fetch(`/api/kanban/${encodeURIComponent(card.id)}`, { method: 'DELETE' })
      _closeModal?.(cardDetailOverlay)
      showToast(t('kanban.toast.card_deleted'))
      loadKanban()
    } catch {
      showToast(t('common.error_delete'))
    }
  }

  // showCardDetail rebuilds every onclick above on each open, so gating here
  // (rather than once at render time) can never be undone by a later step in
  // this same function.
  for (const id of ['addCommentBtn', 'cardEditBtn', 'cardArchiveBtn', 'cardDeleteBtn']) {
    document.getElementById(id).disabled = !_canWriteKanban
  }

  // Load the full descendant tree (up to 3 levels) for the subtask section.
  // depth < 2: this card can have children; show the add-subtask form.
  const canAddSubtask = card.depth < 2
  try {
    const subtreeRes = await fetch(`/api/kanban/${encodeURIComponent(card.id)}/subtree`)
    const subtreeCards = await subtreeRes.json()
    // subtreeCards[0] is the root (card itself); the rest are descendants.
    const descendants = Array.isArray(subtreeCards) ? subtreeCards.slice(1) : []

    const section = document.getElementById('cardChildrenSection')
    const list = document.getElementById('cardChildrenList')
    const addSubtaskSection = document.getElementById('cardAddSubtaskSection')

    if (canAddSubtask && card.status !== 'done') {
      addSubtaskSection.style.display = ''
      const titleInput = document.getElementById('newSubtaskTitle')
      titleInput.value = ''
      document.getElementById('addSubtaskBtn').onclick = async () => {
        const title = titleInput.value.trim()
        if (!title) { titleInput.focus(); return }
        try {
          const r = await fetch('/api/kanban', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title, parent_id: card.id, status: card.status, priority: card.priority, project: card.project || null, assignee: null }),
          })
          if (!r.ok) {
            const err = await r.json().catch(() => ({}))
            showToast(getErrorMessage(err, t('kanban.toast.subtask_error')))
            return
          }
          showToast(t('kanban.toast.subtask_created'))
          loadKanban()
          showCardDetail(card)
        } catch { showToast(t('kanban.toast.subtask_error')) }
      }
    } else {
      addSubtaskSection.style.display = 'none'
    }

    if (descendants.length > 0 || canAddSubtask) {
      section.style.display = ''
      list.innerHTML = ''

      // Build parent->children map for tree rendering
      const childrenByParent = new Map()
      for (const d of descendants) {
        const pid = d.parent_id
        if (!childrenByParent.has(pid)) childrenByParent.set(pid, [])
        childrenByParent.get(pid).push(d)
      }

      const statusLabelsShort = {
        planned: t('kanban.status.planned'),
        in_progress: t('kanban.status.in_progress'),
        testing: t('kanban.status.testing'),
        waiting: t('kanban.status.waiting_short'),
        done: t('kanban.status.done'),
      }

      // Renders one card row and its children recursively (max 2 levels of nesting).
      function renderSubtaskRow(ch, indentLevel) {
        const canDeleteChild = card.status !== 'done'
        const indent = indentLevel * 18  // px per level
        const div = document.createElement('div')
        div.className = 'comment-item kanban-subtree-row'
        div.style.cssText = `cursor:pointer; display:flex; justify-content:space-between; align-items:flex-start; gap:8px; padding-left:${indent}px`

        const info = document.createElement('div')
        info.style.flex = '1'
        info.innerHTML = `<div><strong>${escapeHtml(ch.title)}</strong> <span style="color:var(--text-muted);font-size:0.85em">[${statusLabelsShort[ch.status] || ch.status}]</span></div>` +
          (ch.assignee || ch.description ? `<div style="font-size:0.85em;color:var(--text-muted)">${ch.assignee ? escapeHtml(ch.assignee) : ''}${ch.description ? ' — ' + escapeHtml(ch.description).slice(0, 60) : ''}</div>` : '')
        info.onclick = () => { _closeModal?.(cardDetailOverlay); showCardDetail(ch) }
        div.appendChild(info)

        if (canDeleteChild) {
          const delBtn = document.createElement('button')
          delBtn.className = 'btn'
          delBtn.dataset.variant = 'danger'
          delBtn.dataset.size = 'compact'
          delBtn.style.flexShrink = '0'
          delBtn.textContent = t('kanban.modal.delete_btn')
          delBtn.onclick = async (e) => {
            e.stopPropagation()
            if (!confirm(t('kanban.confirm.delete_subtask', { title: ch.title }))) return
            try {
              const r = await fetch(`/api/kanban/${encodeURIComponent(ch.id)}`, { method: 'DELETE' })
              if (!r.ok) { showToast(t('common.error_delete')); return }
              showToast(t('kanban.toast.subtask_deleted'))
              loadKanban()
              showCardDetail(card)
            } catch { showToast(t('common.error_delete')) }
          }
          div.appendChild(delBtn)
        }
        list.appendChild(div)

        // Recurse for grandchildren (depth-2 only; max depth is 2 so no further nesting)
        const grandchildren = childrenByParent.get(ch.id) || []
        for (const gc of grandchildren) renderSubtaskRow(gc, indentLevel + 1)
      }

      // Render direct children of the current card
      const directChildren = childrenByParent.get(card.id) || []
      for (const ch of directChildren) renderSubtaskRow(ch, 0)
    } else {
      section.style.display = 'none'
    }
  } catch {
    document.getElementById('cardChildrenSection').style.display = 'none'
    document.getElementById('cardAddSubtaskSection').style.display = 'none'
  }

  // Breakdown button
  document.getElementById('cardBreakdownBtn').onclick = async () => {
    const btn = document.getElementById('cardBreakdownBtn')
    btn.disabled = true
    btn.textContent = t('kanban.breakdown.generating')
    try {
      const res = await fetch(`/api/kanban/${encodeURIComponent(card.id)}/breakdown`, { method: 'POST' })
      const data = await res.json()
      if (!res.ok) { showToast(getErrorMessage(data, 'Hiba')); btn.disabled = false; btn.textContent = 'Breakdown'; return }
      breakdownMode = 'kanban'
      breakdownCardId = card.id
      breakdownSubtasks = data.subtasks
      showBreakdownModal(data.subtasks, card)
      const dodSec = document.getElementById('breakdownDoDSection')
      if (dodSec) dodSec.style.display = 'none'
    } catch (err) {
      showToast('Breakdown hiba')
    } finally {
      btn.disabled = false
      btn.textContent = 'Breakdown'
    }
  }

  _openModal?.(cardDetailOverlay)
}

async function triggerBreakdown(card) {
  const btn = document.querySelector(`.kanban-card[data-id="${card.id}"] .card-breakdown-btn`)
  if (btn) { btn.disabled = true; btn.textContent = '...' }
  try {
    const res = await fetch(`/api/kanban/${encodeURIComponent(card.id)}/breakdown`, { method: 'POST' })
    const data = await res.json()
    if (!res.ok) { showToast(getErrorMessage(data, 'Breakdown hiba')); return }
    breakdownMode = 'kanban'
    breakdownCardId = card.id
    breakdownSubtasks = data.subtasks
    showBreakdownModal(data.subtasks, card)
  } catch {
    showToast('Breakdown hiba')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '⚡' }
  }
}

export function showBreakdownModal(subtasks, parentCard) {
  document.getElementById('breakdownProvider').textContent = t('kanban.breakdown.parent_label', { title: escapeHtml(parentCard.title) })
  const list = document.getElementById('breakdownList')
  list.innerHTML = ''

  const priorityLabels = { low: t('kanban.priority.low'), normal: t('kanban.priority.normal'), high: t('kanban.priority.high'), urgent: t('kanban.priority.urgent') }
  const assigneeOptions = kanbanAssignees
    .map((a) => `<option value="${escapeHtml(a.name)}">${escapeHtml(a.displayName || a.name)}</option>`)
    .join('')

  subtasks.forEach((st, i) => {
    const div = document.createElement('div')
    div.className = 'comment-item breakdown-subtask-item'
    div.dataset.idx = i
    div.style.borderLeft = '3px solid var(--accent)'
    div.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px">
        <label style="font-size:0.8em; color:var(--text-muted); white-space:nowrap">${i + 1}.</label>
        <input type="text" class="breakdown-title-input" value="${escapeHtml(st.title)}"
          style="flex:1; padding:5px 8px; border-radius:6px; border:1px solid var(--border); background:var(--bg-card); color:var(--text); font-size:0.9em">
        <label style="font-size:0.8em; white-space:nowrap">
          <input type="checkbox" class="breakdown-check" data-idx="${i}" checked> Bele
        </label>
      </div>
      <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap">
        <select class="breakdown-assignee-select" style="padding:4px 8px; border-radius:6px; border:1px solid var(--border); background:var(--bg-card); color:var(--text); font-size:0.85em">
          <option value="">-- nincs --</option>
          ${assigneeOptions}
        </select>
        <span class="priority-badge priority-${st.priority}">${priorityLabels[st.priority] || st.priority}</span>
      </div>
    `
    // Set assignee select value after insert
    const sel = div.querySelector('.breakdown-assignee-select')
    if (st.assignee) sel.value = st.assignee
    list.appendChild(div)
  })
  _openModal?.(breakdownOverlay)
}

document.getElementById('breakdownAcceptBtn').addEventListener('click', async () => {
  const items = document.querySelectorAll('.breakdown-subtask-item')
  const accepted = []
  items.forEach((item) => {
    const idx = parseInt(item.dataset.idx, 10)
    const checked = item.querySelector('.breakdown-check')?.checked
    if (!checked) return
    const title = item.querySelector('.breakdown-title-input')?.value.trim() || breakdownSubtasks[idx]?.title
    const assignee = item.querySelector('.breakdown-assignee-select')?.value || breakdownSubtasks[idx]?.assignee
    const priority = breakdownSubtasks[idx]?.priority || 'normal'
    const description = breakdownSubtasks[idx]?.description || ''
    accepted.push({ title, assignee, priority, description })
  })
  if (accepted.length === 0) { showToast(t('kanban.breakdown.select_one')); return }
  try {
    if (breakdownMode === 'idea') {
      const successCriteria = document.getElementById('breakdownSuccessCriteria')?.value.trim() || undefined
      const res = await fetch(`/api/ideas/${encodeURIComponent(breakdownIdeaId)}/promote-breakdown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subtasks: accepted, success_criteria: successCriteria }),
      })
      const data = await res.json()
      if (!res.ok) { showToast(getErrorMessage(data, 'Hiba')); return }
      _closeModal?.(breakdownOverlay)
      showToast(t('kanban.breakdown.promoted', { count: data.child_count }))
      _loadIdeasPage?.()
      return
    }
    const res = await fetch(`/api/kanban/${encodeURIComponent(breakdownCardId)}/breakdown/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subtasks: accepted }),
    })
    const data = await res.json()
    if (!res.ok) { showToast(getErrorMessage(data, 'Hiba')); return }
    _closeModal?.(breakdownOverlay)
    _closeModal?.(cardDetailOverlay)
    showToast(t('kanban.breakdown.created_count', { count: data.created.length }))
    loadKanban()
  } catch {
    showToast(t('common.error_save'))
  }
})

document.getElementById('breakdownRejectBtn').addEventListener('click', () => {
  _closeModal?.(breakdownOverlay)
  showToast(t('kanban.toast.breakdown_rejected'))
})

document.getElementById('breakdownClose').addEventListener('click', () => _closeModal?.(breakdownOverlay))
