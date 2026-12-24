// Pure helpers kept for the tests. The native heartbeat scheduler that used to live here is gone: it was never started
// (the heartbeat work runs in the heartbeat sub-agent, see web/heartbeat-agent-scaffold.ts). No product code consumes
// these exports; they stay until the parked removal of the test-only helpers.
import { OWNER_NAME } from './config.js'
import { judgeDbSize } from './heartbeat-db-threshold.js'
import { wrapUntrusted } from './prompt-safety.js'

interface SystemInfo {
  dbSizeMB: number
  dbWarning: boolean
  /** The warning threshold the dbWarning was judged against (MB). Absent in old fixtures: the SQLite threshold. */
  warnMB?: number
}

export { HEARTBEAT_DB_WARN_MB_SQLITE, HEARTBEAT_DB_WARN_MB_PG } from './heartbeat-db-threshold.js'

/** The size (bytes) judged against the threshold of the backend. Pure, exported for tests. */
export function systemInfoFromSize(backend: 'sqlite' | 'pg', sizeBytes: number): SystemInfo {
  const j = judgeDbSize(backend, sizeBytes)
  return { dbSizeMB: j.sizeMB, dbWarning: j.dbWarning, warnMB: j.warnMB }
}

/** Label a card for the heartbeat prompt: `[ID] title`, title truncated.
 * HBNAME1: the prompt used to carry bare titles, and because our titles
 * routinely REFERENCE other cards by name, the summarizing model picked an
 * id-looking token out of the wrong title ("urgent: 2 (INSTWIZ1, ...)" while
 * the actual urgent card was 8290FF71). The bracketed id is the one
 * authoritative handle; the truncation keeps cross-references out of view. */
export function formatHeartbeatCardLabel(card: { id: string; title: string }): string {
  const max = 80
  const title = card.title.length > max ? card.title.slice(0, max) + '...' : card.title
  return `[${card.id}] ${title}`
}

// MAINBOXPARK816: pure formatter, exported for tests. The parked preview is
// wrapped as untrusted (it is whatever text sits in the box). Empty string when
// there is nothing to report, so the prompt stays byte-identical in the normal
// case.
export function formatMainParkedSection(
  state: { preview: string; fails: number; approxMinutes: number } | null,
): string {
  if (!state) return ''
  return (
    `## ⚠️ FO-AGENS INPUT-BOX PARKOLT (~${state.approxMinutes} perce)\n` +
    `A fo agens input-mezojeben parkolt sor all, a csatorna emiatt nem dolgoz fel bejovo uzenetet. ` +
    `A boxhoz NEM szabad nyulni (guard vedi); a te dolgod: jelezd EXPLICIT a gazda fele az osszefoglalod ELEJEN, ` +
    `es ha ${OWNER_NAME} mar kapott kulon riasztast (owner-fok), eleg roviden megerositeni. ` +
    `Parkolt sor eleje (untrusted adat): ${wrapUntrusted('main-parked-input', state.preview)}\n\n`
  )
}
