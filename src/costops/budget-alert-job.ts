// The budget check as one process run (scripts/budget-alert-check.ts): boots the database this process runs on, evaluates the
// budgets inside the named system job `budget-alert-check`, logs one line that says what it saw, and ends the pool. The same
// run checks the weekly Claude quota (quota-alert.ts), which needs no database and does not depend on the budgets.
//
//   PostgreSQL  MARVEEN_PG_URL set: bootPgBackend({ migrateUrl: '' }), the way the channel coordinator boots
//               (channel-coordinator/boot.ts). The serving pool on the application role; no migrate URL, so no DDL from this
//               process and the owner credential is never read here.
//
// The trap this file closes: evaluateBudgets is fail-open. Without the system context, row-level security shows zero
// budgets and zero token rows, so an unwrapped run exits 0, prints nothing, and every budget reads 0%. The info line below
// (the budgets seen, the level and the rounded ratio of each) is what tells "ran and saw N budgets" apart from "ran blind".
// It carries no amounts and no spend figures.
//
// A failure propagates to the caller, which exits non-zero with the error on stderr. The pool is ended on success and on
// failure alike. An alert that did not reach the channel is a failed run too (exit 1): the next run retries it, and the
// budget-plafon-monitor agent (a heartbeat task) reads the non-zero exit and reports it.
import { logger } from '../logger.js'
import { assertPgOnlyCliEntry, resolvePgUrl } from '../db/pg/url.js'
import { bootPgBackend, closePgBackend } from '../db/pg-boot.js'

import { systemJob } from '../db/background-jobs.js'
import { runBudgetAlertCheck } from './budget-alert-runner.js'
import type { BudgetStatus } from './budget-alert.js'
import { QUOTA_ALERT_ID, runQuotaAlertCheck, type QuotaAlertResult } from './quota-alert.js'

export interface BudgetAlertJobResult {
  backend: 'pg'
  statuses: BudgetStatus[]
  /** Budget ids (and QUOTA_ALERT_ID) whose due alert did not reach the channel this run. */
  undelivered: string[]
}

/** One evaluation+notify pass on the database of this process. `nowMs` is the clock of the evaluation (tests pass a fixed one). */
export async function runBudgetAlertJob(nowMs: number = Date.now()): Promise<BudgetAlertJobResult> {
  try {
    if (resolvePgUrl() === undefined) {
      assertPgOnlyCliEntry('budget-alert-job')
      throw new Error('budget-alert-job: no PostgreSQL database is configured (MARVEEN_PG_URL)')
    }
    // The boot is attempted first (the settings that name the active subscription come from the database), but the weekly
    // quota check reads files only, so it runs even when the boot failed; the settings then come from .env.
    let bootFailure: { err: unknown } | undefined
    try {
      // migrateUrl '' = none, whatever the environment says (see channel-coordinator/boot.ts)
      await bootPgBackend({ migrateUrl: '' })
    } catch (err) {
      bootFailure = { err }
    }
    const quota = await checkQuota(nowMs)
    if (bootFailure) throw bootFailure.err

    const { statuses, undelivered } = await systemJob('budget-alert-check', () => runBudgetAlertCheck(nowMs))()
    logger.info(
      {
        backend: 'pg',
        budgets: statuses.length,
        undelivered: undelivered.length,
        results: statuses.map((s) => ({ id: s.budget.id, level: s.level, ratio: Math.round(s.ratio * 100) / 100 })),
      },
      'budget-alert-check: evaluated',
    )
    // a failed quota check did not stop the budgets; it still fails the run
    if (quota.failure) throw quota.failure.err
    const quotaUndelivered = quota.result?.outcome === 'undelivered' ? [QUOTA_ALERT_ID] : []
    return { backend: 'pg', statuses, undelivered: [...undelivered, ...quotaUndelivered] }
  } finally {
    await closePgBackend()
  }
}

/** The weekly quota check with its own error branch: its failure is logged and handed back, never thrown here. */
async function checkQuota(nowMs: number): Promise<{ result?: QuotaAlertResult; failure?: { err: unknown } }> {
  try {
    const result = await runQuotaAlertCheck(nowMs)
    logger.info({ ...result }, 'budget-alert-check: weekly quota')
    return { result }
  } catch (err) {
    logger.error({ err }, 'budget-alert-check: the weekly quota check failed')
    return { failure: { err } }
  }
}

/**
 * The whole run of the script: one pass, the failure logged, and the exit code (0 ok, 1 failed or an alert not delivered).
 * Never throws: a failed run is a 1 with the error on stderr, so the scheduler sees it.
 */
export async function runBudgetAlertCli(nowMs: number = Date.now()): Promise<0 | 1> {
  try {
    const result = await runBudgetAlertJob(nowMs)
    if (result.undelivered.length > 0) {
      process.stderr.write(
        `budget-alert-check: ${result.undelivered.length} alert(s) not delivered, the next run retries: ${result.undelivered.join(', ')}\n`,
      )
      return 1
    }
    return 0
  } catch (err) {
    logger.error({ err }, 'budget-alert-check failed')
    return 1
  }
}
