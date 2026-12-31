// Budget-plafon riasztás -- scheduled check entry point.
//
// Loads the local costops config, evaluates every budget against the current
// month's token spend, and notifies the configured channel once per cooldown
// window when a budget is at warning/hard level. Cooldown state lives in a
// gitignored runtime file (store/), not the DB, to match the design's "rare
// write, easy to debug by hand" choice.
//
// Delivery: the cooldown is set only when the channel confirms the message
// (deliverToChannel returns true). A message that did not arrive (no channel
// config, or every send failed) sets no cooldown, so the next run tries again,
// and the budget id is reported back as undelivered.
//
// NOTE on block_on_hard: a 'hard' level with budget.block_on_hard === true is
// surfaced as BudgetStatus.blocked and called out in the notification text,
// but no enforcement action is taken here. What "blocking" concretely means
// (pause which scheduled tasks, for which scope, reversible how) is an open
// design question, tracked separately from this change.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { logger } from '../logger.js'
import { deliverToChannel } from '../notify.js'
import { loadCostopsConfig } from './config.js'
import { evaluateBudgets, type BudgetStatus } from './budget-alert.js'

const STATE_PATH = join(STORE_DIR, 'budget-alert-state.json')

const COOLDOWN_MS: Record<'warning' | 'hard', number> = {
  warning: 24 * 60 * 60 * 1000,
  hard: 6 * 60 * 60 * 1000,
}

interface CooldownEntry {
  warn_last_sent: number | null
  hard_last_sent: number | null
}

type CooldownState = Record<string, CooldownEntry>

export interface BudgetCheckResult {
  statuses: BudgetStatus[]
  /** Budget ids whose alert was due this run and did not reach the channel: no cooldown was set for them. */
  undelivered: string[]
}

function loadState(): CooldownState {
  if (!existsSync(STATE_PATH)) return {}
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf-8')) as CooldownState
  } catch (err) {
    logger.warn({ err }, 'budget-alert-state.json is not valid JSON, resetting')
    return {}
  }
}

function saveState(state: CooldownState): void {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf-8')
}

function formatMessage(status: BudgetStatus): string {
  const name = status.budget.name ?? status.budget.id
  const pct = Math.round(status.ratio * 100)
  const spentFmt = status.spent.toLocaleString('hu-HU')
  const amountFmt = status.budget.amount.toLocaleString('hu-HU')
  if (status.level === 'hard') {
    const blockedNote = status.blocked
      ? '\nblock_on_hard aktív -- de a tényleges blokkolási akció még nincs implementálva (nyitott design-kérdés).'
      : ''
    return `🚨 Havi tokenkeret elérve: "${name}" ${pct}%-on van (${spentFmt} / ${amountFmt} token).\nA folyó havi tokenfogyasztás meghaladta a beállított limitet.${blockedNote}`
  }
  return `⚠️ Havi tokenkeret riasztás: "${name}" elérte a ${pct}%-ot (${spentFmt} / ${amountFmt} token a folyó hónapban).`
}

/**
 * Run one budget-alert check: evaluate all budgets, deliver the alert for any at warning/hard level whose cooldown has
 * elapsed, and set the cooldown only for the alerts the channel confirmed. Resolves to the statuses it evaluated (empty when
 * no budget is configured) and the ids whose alert did not arrive.
 */
export async function runBudgetAlertCheck(nowMs: number = Date.now()): Promise<BudgetCheckResult> {
  const { config } = await loadCostopsConfig()
  if (config.budgets.length === 0) return { statuses: [], undelivered: [] }

  const statuses = await evaluateBudgets(config, nowMs)
  const state = loadState()
  const undelivered: string[] = []

  for (const status of statuses) {
    if (status.level === 'ok') continue
    const entry = state[status.budget.id] ?? { warn_last_sent: null, hard_last_sent: null }
    const lastSentField = status.level === 'hard' ? 'hard_last_sent' : 'warn_last_sent'
    const lastSent = entry[lastSentField]
    const cooldownElapsed = lastSent === null || nowMs - lastSent >= COOLDOWN_MS[status.level]
    if (!cooldownElapsed) continue

    const delivered = await deliverToChannel(formatMessage(status))
    if (!delivered) {
      undelivered.push(status.budget.id)
      continue
    }
    entry[lastSentField] = nowMs
    state[status.budget.id] = entry
    // saved now, not after the loop: a throw later in the run (a formatting or channel failure) must not take the cooldown of
    // a budget that was already delivered with it, or the next run would send that alert a second time
    saveState(state)
  }

  return { statuses, undelivered }
}
