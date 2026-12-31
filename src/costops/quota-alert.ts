// Weekly Claude quota alert: the subscription's 7-day window, as the statusLine last saw it, told to the owner once at 80%
// and once at 100% per window. No HTTP call and no token: it reads the files the dashboard reads.
//
// Which login counts. When the main agent's login directory is known (MAIN_AGENT_CONFIG_DIR, else the plan the rotation
// has it on), that login's own snapshot counts (plan-usage-source.ts). Otherwise the fleet-wide file behind
// GET /api/v1/overview (quota.sevenDay) does: whichever session rendered last wrote it.
//
// No alert on data that cannot be trusted: no reading, older than QUOTA_MAX_AGE_SEC, a window whose reset has passed, or
// one without a reset time (the window could not be told from the next one). A per-login record from the future is refused
// too; the fleet-wide file follows the dashboard's reader, which reads such a record as fresh.
//
// Sent means confirmed: a threshold is recorded only after deliverToChannel() answered true.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PROJECT_ROOT, STORE_DIR } from '../config.js'
import { logger } from '../logger.js'
import { deliverToChannel } from '../notify.js'
import { resolveMainAgentConfigDir, resolveMainAgentRotatedConfigDir } from '../web/agent-process-config.js'
import { atomicWriteFileSync } from '../web/atomic-write.js'
import { readClaudePlans, type ClaudePlan } from '../web/claude-plans.js'
import { canonicalConfigDir } from '../web/plan-config-hash.js'
import { readPlanSnapshot } from '../web/plan-usage-source.js'
import { DEFAULT_MAX_AGE_SEC, readQuotaSnapshot } from '../web/quota.js'

/** The name this alert goes by among the undelivered alerts of a run. */
export const QUOTA_ALERT_ID = 'claude-weekly-quota'

const WARN_PERCENT = 80
const FULL_PERCENT = 100
/** Two reset times this close are the same window. */
const SAME_WINDOW_SEC = 3600
/** A record written further in the future than this is not believed (the classifier's skew allowance). */
const FUTURE_SKEW_SEC = 300

const STATE_PATH = join(STORE_DIR, 'quota-alert-state.json')

export type QuotaSkipReason = 'no-reading' | 'stale' | 'expired' | 'no-reset-time' | 'from-the-future'

export type QuotaAlertResult =
  | { outcome: 'skipped'; reason: QuotaSkipReason }
  | { outcome: 'not-due'; percent: number }
  | { outcome: 'sent' | 'undelivered'; percent: number; threshold: 80 | 100 }

type Reading = { ok: true; usedPercent: number; resetsAt: number } | { ok: false; reason: QuotaSkipReason }

interface Login {
  /** Keys the sent marks: the plan id, else the login directory, else the fleet-wide file. */
  key: string
  /** The "which subscription" line of the message, null when only one subscription exists. */
  line: string | null
  /** The main agent's login directory, null when it is not known. */
  configDir: string | null
}

interface SentWindow {
  key: string
  resetsAt: number
  warnSentAt?: number
  fullSentAt?: number
}

function planOf(configDir: string, plans: ClaudePlan[]): ClaudePlan | undefined {
  const wanted = canonicalConfigDir(configDir, homedir())
  if (wanted === null) return undefined
  return plans.find((p) => canonicalConfigDir(p.configDir, homedir()) === wanted)
}

function activeLogin(): Login {
  const plans = readClaudePlans()
  const configDir = resolveMainAgentConfigDir() ?? resolveMainAgentRotatedConfigDir()
  const plan = configDir === null ? undefined : planOf(configDir, plans)
  return {
    key: plan?.id ?? configDir ?? 'fleet',
    line: plans.length < 2 ? null : `Előfizetés: ${plan?.label ?? 'nem azonosítható'}`,
    configDir,
  }
}

function judge(usedPercent: number, resetsAt: number | null, ageSec: number, maxAgeSec: number, nowSec: number): Reading {
  if (!Number.isFinite(usedPercent)) return { ok: false, reason: 'no-reading' }
  if (ageSec < -FUTURE_SKEW_SEC) return { ok: false, reason: 'from-the-future' }
  if (ageSec > maxAgeSec) return { ok: false, reason: 'stale' }
  if (resetsAt === null) return { ok: false, reason: 'no-reset-time' }
  if (resetsAt <= nowSec) return { ok: false, reason: 'expired' }
  return { ok: true, usedPercent, resetsAt }
}

function readSevenDay(configDir: string | null, nowSec: number): Reading {
  const maxAgeSec = Number(process.env['QUOTA_MAX_AGE_SEC']) || DEFAULT_MAX_AGE_SEC
  if (configDir !== null) {
    // a known login without a record of its own is silence, not a reason to read another login's numbers
    const read = readPlanSnapshot({ configDir }, nowSec)
    if (read.snapshot.kind !== 'snapshot') return { ok: false, reason: 'no-reading' }
    const window = read.snapshot.windows['seven_day']
    if (!window) return { ok: false, reason: 'no-reading' }
    return judge(window.usedPercent, window.resetsAt, read.snapshot.ageSec, maxAgeSec, nowSec)
  }
  // the same path the overview route reads
  const fleet = readQuotaSnapshot(join(PROJECT_ROOT, 'store', '.claude-rate-limits.json'), nowSec, maxAgeSec)
  if (fleet.status === 'missing' || !fleet.sevenDay) return { ok: false, reason: 'no-reading' }
  return judge(fleet.sevenDay.usedPercentage, fleet.sevenDay.resetsAt, fleet.ageSec ?? 0, maxAgeSec, nowSec)
}

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function loadWindows(): SentWindow[] {
  if (!existsSync(STATE_PATH)) return []
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, 'utf-8')) as { windows?: unknown }
    if (!Array.isArray(raw.windows)) throw new Error('no windows list')
    return raw.windows.filter(
      (w: Partial<SentWindow> | null): w is SentWindow => !!w && typeof w.key === 'string' && isNumber(w.resetsAt),
    )
  } catch (err) {
    logger.warn({ err }, 'quota-alert-state.json is not readable, starting empty')
    return []
  }
}

function formatMessage(threshold: 80 | 100, percent: number, resetsAt: number, subscription: string | null): string {
  const when = new Date(resetsAt * 1000).toLocaleString('hu-HU', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
  const head = threshold === FULL_PERCENT
    ? `🚨 Heti Claude-keret elfogyott (100%). Visszaállás: ${when}.`
    // floor, so 99.9 never reads as the 100 that has not happened yet
    : `⚠️ Heti Claude-keret: ${Math.floor(percent)}% elhasználva. Visszaállás: ${when}.`
  return subscription === null ? head : `${head}\n${subscription}`
}

/** One check of the weekly window: sends the alert that is due, if any. A failing channel call or state write throws. */
export async function runQuotaAlertCheck(nowMs: number = Date.now()): Promise<QuotaAlertResult> {
  const nowSec = Math.floor(nowMs / 1000)
  const login = activeLogin()
  const reading = readSevenDay(login.configDir, nowSec)
  if (!reading.ok) return { outcome: 'skipped', reason: reading.reason }
  const percent = reading.usedPercent
  if (percent < WARN_PERCENT) return { outcome: 'not-due', percent }

  // windows that have ended are dropped here; several logins keep their own entry side by side
  const windows = loadWindows().filter((w) => w.resetsAt > nowSec - SAME_WINDOW_SEC)
  const same = windows.find((w) => w.key === login.key && Math.abs(w.resetsAt - reading.resetsAt) <= SAME_WINDOW_SEC)
  const threshold = percent >= FULL_PERCENT ? FULL_PERCENT : WARN_PERCENT
  const alreadySent = threshold === FULL_PERCENT ? same?.fullSentAt : same?.warnSentAt
  if (alreadySent !== undefined) return { outcome: 'not-due', percent }

  if (!(await deliverToChannel(formatMessage(threshold, percent, reading.resetsAt, login.line)))) {
    return { outcome: 'undelivered', percent, threshold }
  }

  const entry: SentWindow = same ?? { key: login.key, resetsAt: reading.resetsAt }
  if (!same) windows.push(entry)
  // the 100 alert says more than the 80 one: after it the 80 one is not owed any more
  entry.warnSentAt ??= nowMs
  if (threshold === FULL_PERCENT) entry.fullSentAt = nowMs
  atomicWriteFileSync(STATE_PATH, JSON.stringify({ windows }, null, 2) + '\n')
  return { outcome: 'sent', percent, threshold }
}
