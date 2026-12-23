import { escapeHtml } from './util.js'
import { t } from './i18n.js'


// ============================================================
// === Status ===
// ============================================================

// Statuspage component status -> short label for non-operational states.
const STATUS_COMPONENT_LABELS = {
  operational: () => t('status.comp.operational'),
  degraded_performance: () => t('status.comp.degraded'),
  partial_outage: () => t('status.comp.partial_outage'),
  major_outage: () => t('status.comp.major_outage'),
  under_maintenance: () => t('status.comp.maintenance'),
}

// loadStatus() can be triggered more than once in quick succession at boot
// (the overview page's enter handler firing multiple times before the first
// fetch resolves) -- without a guard, each concurrent call independently
// clears and re-appends the grid, so overlapping completions produced
// duplicate service tiles. Share a single in-flight request instead.
let inFlightStatusLoad = null

export function loadStatus() {
  if (inFlightStatusLoad) return inFlightStatusLoad
  inFlightStatusLoad = loadStatusOnce().finally(() => { inFlightStatusLoad = null })
  return inFlightStatusLoad
}

async function loadStatusOnce() {
  const overallEl = document.getElementById('statusOverall')
  const gridEl = document.getElementById('statusServiceGrid')

  overallEl.className = 'status-overall unknown'
  overallEl.textContent = t('status.loading')
  gridEl.innerHTML = ''

  try {
    const res = await fetch('/api/status')
    const data = await res.json()

    // Overall status
    const overallLabels = {
      operational: () => t('status.overall.operational'),
      degraded: () => t('status.overall.degraded'),
      unknown: () => t('status.overall.unknown'),
    }
    // A refused or failed request also answers with JSON ({ error }), and a body
    // without a known state would leave the status line empty: both are failures.
    if (!res.ok || !Object.hasOwn(overallLabels, data.overall)) throw new Error('no status in the answer')
    overallEl.className = `status-overall ${data.overall}`
    overallEl.textContent = overallLabels[data.overall]()

    // Services grid: real per-service status from the Statuspage components API
    // (data.components). If the components feed is unavailable we say so
    // honestly instead of rendering a fake all-green grid.
    const components = Array.isArray(data.components) ? data.components : []
    if (components.length === 0) {
      gridEl.innerHTML = `<div class="status-service-empty" style="color:var(--text-muted);font-size:13px">${t('status.no_components')}</div>`
    } else {
      for (const c of components) {
        const ok = c.status === 'operational'
        const div = document.createElement('div')
        div.className = 'status-service'
        div.innerHTML = `
          <div class="status-service-dot ${ok ? 'operational' : 'degraded'}"></div>
          <span class="status-service-name">${escapeHtml(c.name)}</span>
          ${ok ? '' : `<span class="status-service-state" style="margin-left:auto;font-size:11px;color:var(--text-muted)">${escapeHtml((typeof STATUS_COMPONENT_LABELS[c.status] === 'function' ? STATUS_COMPONENT_LABELS[c.status]() : STATUS_COMPONENT_LABELS[c.status]) || c.status)}</span>`}
        `
        gridEl.appendChild(div)
      }
    }
  } catch {
    overallEl.className = 'status-overall unknown'
    overallEl.textContent = 'Nem sikerult betolteni a statuszt'
  }
}

// ============================================================
export function initStatus() {
  document.getElementById('refreshStatusBtn')?.addEventListener('click', loadStatus)
}
