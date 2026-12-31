import { join, isAbsolute } from 'node:path'
import { checkTaskMcpRequirements } from './schedule-mcp-precheck.js'
import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { atomicWriteFileSync } from './atomic-write.js'
import { logger } from '../logger.js'
import {
  PROJECT_ROOT,
  MAIN_AGENT_ID,
  APP_TZ_INVALID,
  TELEGRAM_BOT_TOKEN,
  ALLOWED_CHAT_ID,
} from '../config.js'
import {
  appendTaskRun,
  pruneTaskRuns,
  listPendingTaskRetries,
  deletePendingTaskRetry,
  updatePendingTaskRetry,
  insertPendingTaskRetryIfNew,
  queueParkedClearedRetry,
  markPendingTaskRetryAlert,
  markScheduledTaskKanbanWaiting,
  upsertBlackboard,
  findActiveKanbanCardByTitle,
  findBlackboardRowByAgent,
  createAgentMessage,
  writeAgentAuditLog,
  updateScheduleLastRun,
  clearScheduleLastRunIfMatches,
  getSystemConfig,
  setSystemConfig,
  listChannelBindings,
  listAdoptedChats,
} from '../db.js'
import { toPendingRetryView, type PendingRetryView } from '../pending-retries.js'
import {
  SCHEDULED_INFLIGHT_KEY,
  inflightKey,
  parseStoredInflight,
  persistInflightCleanup,
  persistInflightFlags,
  persistInflightRemove,
  persistInflightUpsert,
} from './schedule-inflight-store.js'
import { sanitizeAgentName } from './sanitize.js'
import {
  SCHEDULED_TASK_PREAMBLE,
  wrapScheduledTask,
  wrapScheduledTaskByReference,
} from '../prompt-safety.js'
import { writeScheduledRunSnapshot } from './scheduled-run-snapshot.js'
import { cronPrevOccurrence, effectiveCronTz } from './cron.js'
import {
  listScheduledTasks,
  SCHEDULED_TASKS_DIR,
  SCHEDULED_TASK_INLINE_MAX_CHARS,
  SCHEDULED_TASK_BODY_WARN_CHARS,
  MAX_SCHEDULED_TASK_PROMPT_LEN,
  isTaskLive,
  syncTaskConfigEnabledFromDb,
  listDbRunnableTaskNames,
  type ScheduledTask,
} from './scheduled-tasks-io.js'
import { createSkipTracker } from './schedule-skip-ledger.js'
import { createPairOrphanChecker } from './schedule-tenant.js'
import { authorGateMode, createAuthorChecker, type AuthorBlock } from './schedule-author.js'
import { sendTelegramMessage } from './telegram.js'
import { listAgentNames, readAgentRemoteHost, agentDir, readAgentClaudeConfigDir } from './agent-config.js'
import { readTranscriptMtimeFromProjectDir } from './active-model.js'
import { channelStateDir } from '../channel-provider.js'
import { CHANNEL_PROVIDER, hasAdoption } from './channel-credentials.js'
import {
  agentSessionName,
  isAgentRunning,
  isSessionReadyForPrompt,
  sendPromptToSession,
  startAgentProcess,
  sessionExistsOnHost,
  capturePane,
  sendEnterToSession,
  clearStaleParkedInput,
} from './agent-process.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { runCommandTask } from './command-task.js'
import { decideQuotaAction, type QuotaWorkClass } from '../quota-gate.js'
import { readQuotaSnapshot } from '../quota-snapshot.js'
import { paneShowsContextSaturation, detectsFirstRunGate, detectPaneState, liveInputBoxText, paneBoxScrolled, type PaneState } from '../pane-state.js'
import { recordDelivery } from './delivery-intent.js'
import { withSessionSendLock } from './session-send-lock.js'
import { withBlackboardLock } from './blackboard-lock.js'
import { wasPromptRefused } from './send-result.js'
import { recordScheduledSkillUse } from './schedule-skill-usage.js'

import { systemJob, runAsItemTenant } from '../db/background-jobs.js'
import { runAs } from '../db/context.js'
import { isTenantSuspended } from '../db/tenant-suspension.js'
import { isClearedPrompt, isTypedFragment, isTypedTail, isUnprovenTail, setParkedClearedHandler } from './parked-cleared.js'
import { baseRetryReason, isParkedClearedReason } from '../retry-reason.js'
// How many bare-Enter attempts the post-send resubmit tries before escalating
// to a clear + re-inject, and the hard cap after which it gives up.
const RESUBMIT_BARE_ENTER_ATTEMPTS = 2
const RESUBMIT_MAX_ATTEMPTS = 6
const RESUBMIT_LANE_BUSY_MAX_SKIPS = 20
// A busy or unreadable pane gives no verdict: a swallowed Enter only shows once the running turn ends. The
// chain looks again on its own budget (30 x 10s = 5 minutes), which does not use up the Enter attempts.
const RESUBMIT_PANE_WAIT_MS = 10_000
const RESUBMIT_PANE_MAX_WAITS = 30

// --- Post-fire timeout watchdog ---
// After a task/heartbeat injection, we track the target session to detect the
// case where the agent got stuck processing the injected prompt. This closes
// the gap in the pending_task_retries path: that path only fires when a NEW
// task tries to inject into a busy session; if no new task arrives, a stuck
// agent can sit undetected indefinitely.
//
// The design is a fire-and-monitor pattern rather than Promise.race: tmux
// injection is fire-and-forget (no callback when the agent finishes), so we
// poll the pane state on every scheduler tick instead.
//
// Grace period: the agent takes a few seconds to pick up the injected prompt.
// We skip checking until TASK_FIRE_GRACE_MS have elapsed to avoid a false
// clear before the agent even starts.
//
// Timeout: if the session is STILL busy TASK_FIRE_TIMEOUT_MS after injection,
// we send a one-shot Telegram alert. 'busy' is the specific signal -- 'unknown'
// and 'error' are handled by the context-guard / stuck-tool-call-watcher so we
// leave them alone here.
//
// Idle clear: if the pane returns to idle at any point, the task completed (or
// the session was restarted) and the entry is cleared.
//
// Maximum tracking age: entries that age past TASK_FIRE_MAX_TRACK_MS are
// evicted regardless, so a permanently stuck agent does not accumulate entries.
export const TASK_FIRE_GRACE_MS = 30_000
export const TASK_FIRE_TIMEOUT_MS = 300_000
const TASK_FIRE_MAX_TRACK_MS = 6 * 60 * 60_000

export interface TaskInflightEntry {
  taskName: string
  agentName: string
  session: string
  host: string | null
  injectedAt: number
  alerted: boolean
  // Evidence that the injected prompt was actually PICKED UP -- the pane was
  // observed 'busy' at some sweep, or the target session's transcript advanced
  // after injectedAt. Set by the sweep, never at injection time: a session that
  // swallows the keystrokes without starting a turn produces neither signal.
  // Without this the watchdog cannot tell "went busy, then finished" from
  // "never started at all", and treats both as success (see decideTaskTimeout).
  sawTurn: boolean
  // Where the target agent's transcripts live, captured at injection time so a
  // config edit mid-flight cannot move the evidence. Reused as the arguments to
  // readTranscriptMtimeFromProjectDir on every sweep.
  workingDir: string
  configDir: string | undefined
  // Per-task stuck threshold, resolved at injection time from the task config
  // (see resolveStuckTimeoutMs). Captured on the entry rather than looked up
  // during the sweep so an edit to the schedule mid-run cannot move the
  // goalposts under an already-running injection.
  timeoutMs: number
  // Snapshot of the blackboard row written at injection time (status=active).
  // The done write at task completion checks the current row against this
  // snapshot before writing: if the agent modified the row in the meantime
  // (e.g. switched to blocked, changed the summary), the runner leaves it alone.
  blackboardSnapshot: { status: string; summary: string; task_ref: string | null } | undefined
  // Set (in memory only, never persisted) on an entry read back from the durable mirror after a restart. Such an
  // entry cannot prove that its injection was ever delivered, so the 'lost' decision does NOT re-queue it (that
  // could run the task a second time); see the lost branch of the sweep.
  restored?: boolean
  // The tenant of the task at injection time (`task.tenantId ?? 'default'`), in memory only like `restored`: the watchdog's
  // 'lost' branch writes the run-log row and clears the last-run stamp of THIS task in a block of this tenant, and the
  // timeout alert moves the kanban card of THIS tenant. Not persisted: a restored entry never reaches the 'lost' branch,
  // and the timeout alert moves no card for it (it cannot name the tenant whose card to move; see sendTaskTimeoutAlert).
  tenantId?: string
  // In memory only (never persisted): what was typed and its task marker, so a prompt that is later cleared out of the
  // input box unsent can be traced back to this run (requeueClearedScheduledPrompt).
  typedPrompt?: string
  promptMarker?: string
  // In memory only: the order the runner typed into panes (set by trackInflight). `injectedAt` cannot tell, two tasks
  // of one tick share it.
  seq?: number
  // In memory only: set when this injection re-delivers a run whose prompt had been cleared unsent. The time of the
  // FIRST fire: the age limit counts from there however often the prompt is parked again.
  parkedSince?: number
}

// How late a run whose prompt was cleared unsent may still start. Later than this it is recorded lost instead: a one-off
// or daily task must not fire hours after its time.
export const PARKED_RETRY_MAX_AGE_MS = 60 * 60_000

// How long a fired task may stay busy before the watchdog calls it stuck.
// TASK_FIRE_TIMEOUT_MS is the right default for the common case -- a
// short-cadence heartbeat still running after 5 minutes is a real signal --
// but it is wrong for a task whose whole job is to think for a while. The
// nightly analysis run tripped it at 02:12 on 2026-07-30 while working
// normally and finished fine six minutes later: a false "possible hang" alert
// on a task doing exactly what it was written to do. Per-task override:
//
//   stuckAfterMinutes unset / malformed -> TASK_FIRE_TIMEOUT_MS
//   positive                            -> that many minutes
//
// Clamped at both ends. Below one minute the alert would fire inside the
// normal startup noise; above TASK_FIRE_MAX_TRACK_MS the entry is evicted
// before the threshold could ever be reached, so a larger value would silently
// mean "never alert" -- exactly the kind of quiet disable this codebase keeps
// getting bitten by. An operator who truly wants no alert should say so in a
// way that is visible, not by writing a big number.
export function resolveStuckTimeoutMs(
  task: Pick<ScheduledTask, 'stuckAfterMinutes'>,
  defaultMs: number = TASK_FIRE_TIMEOUT_MS,
  maxMs: number = TASK_FIRE_MAX_TRACK_MS,
): number {
  const configured = task.stuckAfterMinutes
  if (typeof configured !== 'number' || !Number.isFinite(configured) || configured <= 0) return defaultMs
  return Math.min(Math.max(configured * 60_000, 60_000), maxMs)
}

// Active task/heartbeat injections keyed by `${taskName}@${agentName}`.
const taskInflightMap = new Map<string, TaskInflightEntry>()

// Register an injection in the watchdog: memory first (primary), then the durable mirror so a dashboard restart does
// not lose the entry (best effort, never throws). An existing entry on the same key is replaced, in both.
export async function trackInflight(entry: TaskInflightEntry): Promise<void> {
  entry.seq = ++injectionSeq
  lastSeqByPane.set(paneKey(entry.session, entry.host), entry.seq)
  taskInflightMap.set(inflightKey(entry.taskName, entry.agentName), entry)
  await persistInflightUpsert(entry)
}
let injectionSeq = 0
// The last number typed into each pane. Kept apart from the map: a newer entry that has left the map (finished, lost,
// re-queued) must not make an older one the newest again.
const lastSeqByPane = new Map<string, number>()
const paneKey = (session: string, host: string | null): string => JSON.stringify([session, host])

// True when the runner has typed nothing into this pane since `seq`. Only then may a bare END of a prompt be taken for
// this run's: every by-reference task closes with the same words, so an older run would claim a newer one's parked box.
function isNewestInjection(session: string, host: string | null, seq: number): boolean {
  return (lastSeqByPane.get(paneKey(session, host)) ?? 0) <= seq
}

// How many tracked runs of this pane were typed with a prompt that ends in the box text.
function countTailOwners(session: string, host: string | null, boxText: string): number {
  let owners = 0
  for (const e of taskInflightMap.values()) {
    if (e.session === session && e.host === host && e.typedPrompt !== undefined && isTypedTail(boxText, e.typedPrompt)) owners++
  }
  return owners
}

// Why a bare end of a prompt in the box proves nothing about a run: the box is not scrolled, so its head has LEFT the box
// and may have been submitted ('tail-only'), or several tracked runs end like this ('shared-tail'). Null otherwise.
function unprovenParkedTail(pane: string | null, entry: TaskInflightEntry): 'tail-only' | 'shared-tail' | null {
  if (!pane || detectPaneState(pane) === 'busy') return null
  const box = liveInputBoxText(pane)
  const { typedPrompt, promptMarker } = entry
  if (box == null || typedPrompt === undefined || promptMarker === undefined) return null
  if (!paneBoxScrolled(pane)) return isUnprovenTail(box, typedPrompt, promptMarker) ? 'tail-only' : null
  return isTypedTail(box, typedPrompt) && countTailOwners(entry.session, entry.host, box) > 1 ? 'shared-tail' : null
}

type UnprovenReason = 'tail-only' | 'shared-tail' | 'scrolled-giveup' | 'cleared-tail'

// Only an end of the prompt is left and nothing proves that the run did not start: no Enter, no retry (a task must never
// run twice). Recorded lost with an alert (log and audit row, like expireParkedRetry). The last-run stamp stays, so the
// cron path does not serve the occurrence again either.
async function dropUnprovenRun(entry: TaskInflightEntry, reason: UnprovenReason): Promise<void> {
  const key = inflightKey(entry.taskName, entry.agentName)
  // A newer injection of the task, or nothing, holds the key: there is no tracked run of this entry left to judge.
  if (taskInflightMap.get(key) !== entry) return
  taskInflightMap.delete(key)
  logger.warn(
    { task: entry.taskName, agent: entry.agentName, session: entry.session, reason },
    'lost-run alert: only the end of a scheduled prompt is left in the input box -- recording as lost, not running it again',
  )
  const tenantId = entry.tenantId ?? DEFAULT_TASK_TENANT
  await inTaskTenant(tenantId, () => appendTaskRun(entry.taskName, entry.agentName, 'lost', tenantId))
  await persistInflightRemove(key)
  try {
    await writeAgentAuditLog({ agent_id: 'scheduler', entity: 'schedule', action: 'parked_prompt_unproven',
      entity_id: entry.taskName, detail: { task: entry.taskName, agent: entry.agentName, reason } })
  } catch { /* audit failure must not block the caller */ }
}

export type TaskTimeoutDecision = 'clear' | 'alert' | 'hold' | 'lost'

// Pure: decide what the watchdog should do for a single in-flight entry this
// tick. Exported so it can be unit-tested without tmux I/O.
//
// clear -- remove the entry (task ran, or entry too stale)
// alert -- send a one-shot Telegram alert (session busy past timeout threshold)
// lost  -- the injection never started a turn: re-deliver instead of counting
//          it as done (see below)
// hold  -- no action this tick
//
// THE 'lost' CASE (2026-08-23 incident). This function used to return 'clear'
// for ANY idle pane, on the reasoning "idle = the task completed". That is only
// true if the pane was ever NOT idle. A Claude Code session wedged at 100%
// context accepts the injected keystrokes and never starts a turn, so its pane
// reads idle before the injection, during it, and forever after -- the footer
// carries the normal idle chrome and the readiness probe upstream sees nothing
// wrong. Two heartbeats (memoria-heartbeat 12:00, webinar4me-inbox-check 13:00)
// were injected into exactly that state, recorded 'fired', stamped lastRun, and
// were cleared by this watchdog on the very next sweep as "completed". They
// never ran, nothing retried them, and no alert was raised: a silent loss with
// a success record on top of it.
//
// So idle only clears when there is positive evidence a turn happened
// (entry.sawTurn). Idle with no such evidence, once the grace window has
// passed, is a lost delivery. The grace window matters: it is what keeps a
// fast task that finishes between two sweeps from being misread as lost --
// its transcript will have advanced, which is what sawTurn records.
//
// Rationale for non-busy states returning 'hold' instead of 'clear':
//   - null (capture failed): no signal, conservative.
//   - 'unknown': session may be restarting -- other watchdogs handle it.
//   - 'error': thinking-block API error, channel-monitor owns that alert path.
//   - 'typing': post-send resubmit loop is already active.
// Clearing on these states would drop the entry before the 300s timeout can
// fire, producing false-negative coverage for genuinely stuck tasks.
export function decideTaskTimeout(
  entry: Pick<TaskInflightEntry, 'injectedAt' | 'alerted' | 'sawTurn'>,
  paneState: PaneState | null,
  now: number,
  opts: { graceMs: number; timeoutMs: number; maxTrackMs: number },
): TaskTimeoutDecision {
  const elapsed = now - entry.injectedAt
  if (elapsed >= opts.maxTrackMs) return 'clear'
  if (paneState === 'idle') {
    if (entry.sawTurn) return 'clear'
    // Idle, and nothing ever showed the prompt being picked up. Inside the
    // grace window that is just the normal pre-turn lag, so hold; past it the
    // delivery is gone.
    if (elapsed < opts.graceMs) return 'hold'
    return 'lost'
  }
  if (entry.alerted) return 'hold'
  if (elapsed < opts.graceMs) return 'hold'
  if (paneState === 'busy' && elapsed >= opts.timeoutMs) return 'alert'
  return 'hold'
}

// Agents with a scheduled injection still being tracked whose active row the
// runner wrote itself. The blackboard stale sweeper leaves these rows alone: the
// work is legitimately running (a task longer than the tier threshold used to be
// marked stale while it ran), and a task that really hangs is caught by the
// task-timeout alert instead. Computed from the live map, so there is no second
// registry to keep in step with the three places an entry is dropped.
export function getInflightScheduleAgents(): Set<string> {
  return agentsWithRunnerRow(taskInflightMap.values())
}

// Pure core of the above, exported for tests. An entry without a snapshot never
// wrote a row (the upsert failed), so it has nothing to protect.
export function agentsWithRunnerRow(entries: Iterable<TaskInflightEntry>): Set<string> {
  const agents = new Set<string>()
  for (const entry of entries) {
    if (entry.blackboardSnapshot) agents.add(entry.agentName)
  }
  return agents
}

// Write status=done to the blackboard when the watchdog clears a task entry,
// but only if the agent has not modified the row since the runner wrote active.
// A row the sweeper turned `stale` in the meantime still counts as unchanged:
// the sweeper only touches `status`, so a stale row whose summary and task_ref
// are still the runner's own is the sweeper's doing, not the agent's. Without
// this a task that outlived its tier threshold could never end as done.
// Exported so the done-write path (including task_ref passthrough) can be tested
// in isolation against a mocked db layer.
export async function applyBlackboardDone(entry: TaskInflightEntry): Promise<void> {
  if (!entry.sawTurn || !entry.blackboardSnapshot) return
  await writeBlackboardIfUnchanged(entry.agentName, entry.blackboardSnapshot, { status: 'done', summary: entry.taskName })
}

// Compare-and-write of the runner's own blackboard row: `next` is written only if the row still reads exactly what
// the runner wrote (`snap`). Under the agent's blackboard lock: a post the agent makes between the read and this
// write (through the route, which takes the same lock) is never overwritten. Shared by the done write above and the
// release of a row whose prompt was refused (attemptFireTask).
async function writeBlackboardIfUnchanged(
  agentName: string,
  snap: { status: string; summary: string; task_ref: string | null },
  next: { status: 'done' | 'blocked'; summary: string },
): Promise<void> {
  await withBlackboardLock(agentName, async () => {
    const cur = await findBlackboardRowByAgent(agentName)
    const unchanged = cur !== undefined &&
      (cur.status === snap.status || (snap.status === 'active' && cur.status === 'stale')) &&
      cur.summary === snap.summary &&
      (cur.task_ref ?? null) === snap.task_ref
    if (unchanged) {
      await upsertBlackboard(agentName, { status: next.status, summary: next.summary, task_ref: snap.task_ref })
    }
  })
}

export type ResubmitAction = 'none' | 'enter' | 'reinject' | 'giveup'

// True when a capture cannot say whether our prompt is parked: it failed, a turn is running, or the screen is
// not one with an input box (a dialog in the middle of a turn). Only asked when the prompt was not seen stuck.
function paneGivesNoVerdict(pane: string | null): boolean {
  if (!pane || !pane.trim()) return true
  const state = detectPaneState(pane)
  return state === 'busy' || state === 'unknown'
}

// Decide what the post-send resubmit loop should do on a given attempt. Pure
// so the escalation ladder is unit-tested without tmux I/O.
//
// A scheduled prompt's closing Enter is occasionally swallowed by the Claude
// TUI in raw mode, leaving the prompt parked in the input box. A parked box
// reads 'typing' (not idle), so isSessionReadyForPrompt() stays false and
// EVERY subsequent scheduled task is deferred -- the session pins itself busy
// for hours on a single stranded prompt (observed 2026-07-01: 3223 deferrals
// and 0/96 heartbeats fired in 24h, while the b7bda8f region-scope fix only
// covered the spinner/busy path, not this typing/parked-input path). Bare
// Enter alone loses to a persistently swallowed Enter, so after
// RESUBMIT_BARE_ENTER_ATTEMPTS Enters we escalate to a real clear + re-inject
// SCHEDDUP1: is OUR scheduled prompt actually parked in the input box? The
// previous inline check (`/❯\s+\S/.test(pane) && pane.includes(marker)`) was
// busy-blind and matched the marker ANYWHERE in the pane -- so a session that
// had already submitted the prompt and was ACTIVELY WORKING on it (marker
// visible in the transcript echo, anything on the input line) was judged
// stuck, and the recovery ladder pressed keystrokes into a working session.
// Two narrowings:
//   1. BUSY EXCLUSION: a busy pane is never stuck -- the prompt is running.
//   2. MARKER IN THE INPUT REGION ONLY: the marker must sit at/after the LAST
//      prompt box (❯), i.e. be the parked text itself -- a marker in the
//      scrollback above is the running/finished case.
// With the typed prompt at hand, two shapes the marker search cannot see are covered, both only for text that is
// verbatim ours:
//   - the box wraps a long prompt and splits the marker across rows;
//   - the box is SCROLLED (start out of view). The marker proves nothing there (a human draft may quote it), so only a
//     long literal END of the typed prompt counts.
export function isScheduledPromptStuck(pane: string | null, marker: string, typedPrompt?: string): boolean {
  if (!pane || !pane.trim()) return false
  if (detectPaneState(pane) === 'busy') return false
  const box = liveInputBoxText(pane)
  if (paneBoxScrolled(pane)) return box != null && typedPrompt != null && isTypedTail(box, typedPrompt)
  if (box != null && typedPrompt != null && isTypedFragment(box, typedPrompt, marker)) return true
  const idx = pane.lastIndexOf('❯')
  if (idx < 0) return false
  const inputRegion = pane.slice(idx)
  return /❯\s+\S/.test(inputRegion) && inputRegion.includes(marker)
}

// of the prompt. Re-injecting is safe here: the scheduled prompt is locally
// authored (SKILL.md / bearer-gated editor), not the ghost-suggestion text
// that gates the MAIN plain-text re-inject path in stuck-input-watcher.
export function decideScheduledResubmitAction(
  attempt: number,
  stuck: boolean,
): ResubmitAction {
  if (!stuck) return 'none'
  if (attempt >= RESUBMIT_MAX_ATTEMPTS) return 'giveup'
  return attempt < RESUBMIT_BARE_ENTER_ATTEMPTS ? 'enter' : 'reinject'
}

// SCHEDPARK814: how long a retry row must have been waiting before the
// stale-parked-input janitor is allowed to touch the target session.
//
// The post-send ladder above (decideScheduledResubmitAction) only covers the
// seconds right after OUR injection, and only when the marker is parked in the
// input region. It is blind to the other way a session pins itself busy: a
// FRAGMENT of an earlier prompt left in the box after that turn was interrupted
// (observed 2026-08-14 on a two-hourly mailbox heartbeat: 277 consecutive
// 'busy' retries over 69 minutes, cleared by hand with C-c/C-u and delivered on
// the next tick). No marker in the input region, no in-flight entry, so nothing
// in the runner ever looked. The message-router already runs exactly this janitor
// on its own queue (JANITOR_PARKED_MIN_AGE_MS, 45s); the schedule queue gets
// the same treatment on a longer fuse, because a deferred heartbeat is less
// urgent than a stranded message and an ordinary long turn must never be
// mistaken for a wedge.
//
// The safety lives in clearStaleParkedInput itself: it acts only on the idle
// 'typing' state, only when the dim-stripped text is unchanged across a settle,
// never on the main agent's box, and at most once per cooldown window per
// session. This threshold only decides WHEN the runner is allowed to ask.
export const SCHEDULE_JANITOR_PARKED_MIN_AGE_MS = 120_000
// --- Schedule Runner ---
// Checks every minute if any scheduled task is due and injects the prompt
// into the agent's tmux session.
//
// Tasks that matched their cron but found the target session busy are
// persisted in the `pending_task_retries` DB table and retried on every
// subsequent 60s tick until the session frees up or the operator cancels
// them from the UI. The previous design kept them in an in-memory Map
// and abandoned them after an hour -- which silently dropped business-
// critical schedules. The new policy never abandons; once the age
// crosses ALERT_THRESHOLD_MS the alerting layer stamps alert_sent_at and
// logs the occurrence once (dashboard-only, no Telegram alert). See
// sendPendingRetryAlert below.

// When a task fires we record its time so the catch-up window (30 min on the
// first tick after a restart) does not re-run it. Migration 0057 (#985 group
// 2/8) moved this from an in-memory Map + store/schedule-last-run.json to the
// schedules.last_run_at DB column -- see recordScheduleLastRun() and
// task.lastRunAt below. The DB survives restarts on its own, so there is no
// separate load/persist pair to call at startup any more.

// Dedup for the not-live skip audit log: the fire-loop scans every enabled
// task once per tick (60s), so a draft/disabled task would otherwise write an
// agent_audit_log row on every tick -- 1440/day per task. In-memory only
// (cleared on restart), so at most one row per task per scheduler lifetime,
// not per calendar day. Same shape as shouldSendSizeGuardNotice above:
// exported as a pure claim-check so the dedup itself is unit-testable
// without driving the whole (unexported) tick loop.
export function shouldAlertNotLive(seen: Set<string>, taskName: string): boolean {
  if (seen.has(taskName)) return false
  seen.add(taskName)
  return true
}
const notLiveAlerted = new Set<string>()

// Tasks whose (tenant, agent) pair no longer holds and that already raised their one
// notification. A task leaves the set when its pair is valid again, so a later
// breakage notifies again.
const tenantMismatchAlerted = new Set<string>()

export function shouldAlertTenantMismatch(seen: Set<string>, current: ReadonlySet<string>, taskName: string): boolean {
  for (const name of [...seen]) if (!current.has(name)) seen.delete(name)
  if (!current.has(taskName) || seen.has(taskName)) return false
  seen.add(taskName)
  return true
}

async function sendTenantMismatchAlert(task: ScheduledTask): Promise<void> {
  const tenant = task.tenantId ?? 'default'
  const agent = task.agent || MAIN_AGENT_ID
  logger.error(
    { task: task.name, tenant, agent },
    'schedule-runner: the (tenant, agent) pair of this task no longer holds -- not running it, occurrences are recorded as skipped_tenant_mismatch',
  )
  try {
    await writeAgentAuditLog({ agent_id: 'scheduler', entity: 'schedule', action: 'skip_tenant_mismatch',
      entity_id: task.name, detail: { tenant, agent } })
  } catch { /* audit failure must not block the tick */ }
  if (!TELEGRAM_BOT_TOKEN || !ALLOWED_CHAT_ID) return
  const text = `\u26a0\ufe0f \u00dctemez\u0151: a(z) ${task.name} feladat nem fut, mert a(z) ${agent} \u00e1gens m\u00e1r nem szolg\u00e1lja ki a(z) ${tenant} tenantot (kikapcsolt \u00e1gens vagy tenant). Az esed\u00e9kess\u00e9gek skipped_tenant_mismatch sork\u00e9nt a task_runs-ban vannak; \u00e1ll\u00edtsd vissza az \u00e1gens enged\u00e9lyez\u00e9s\u00e9t, vagy tedd \u00e1t a feladatot m\u00e1sik tenantba.`
  sendTelegramMessage(TELEGRAM_BOT_TOKEN, ALLOWED_CHAT_ID, text)
    .catch(err => logger.warn({ err }, 'schedule-runner: tenant-mismatch alert send failed'))
}

// Tasks whose author no longer passes the check (schedule-author.ts) and that already raised their one
// notification; pruned every tick to the tasks still blocked, so a later break notifies again.
const authorBlockedAlerted = new Set<string>()
// Shadow mode: a task is noted once per process (a restart notes it again, which is one extra audit row).
const authorShadowNoted = new Set<string>()

async function sendAuthorBlockedAlert(task: ScheduledTask, verdict: AuthorBlock): Promise<void> {
  const author = task.authorLabel ?? 'unknown'
  logger.error(
    { task: task.name, author, verdict },
    'schedule-runner: the author of this task is no longer allowed to write schedules or cannot be checked -- not running it, occurrences are recorded as skipped_author_*',
  )
  try {
    await writeAgentAuditLog({ agent_id: 'scheduler', entity: 'schedule', action: verdict === 'unverifiable' ? 'skip_author_unverifiable' : 'skip_author_inactive',
      entity_id: task.name, detail: { author_label: author, verdict } })
  } catch { /* audit failure must not block the tick */ }
  if (!TELEGRAM_BOT_TOKEN || !ALLOWED_CHAT_ID) return
  const why = verdict === 'unverifiable'
    ? 'a szerz\u0151je nem ellen\u0151rizhet\u0151 (az adatb\u00e1zis-keres\u00e9s hib\u00e1zott), ez\u00e9rt a feladat biztons\u00e1gb\u00f3l nem fut'
    : 'a szerz\u0151je (' + author + ') m\u00e1r nem jogosult \u00fctemez\u00e9st \u00edrni (t\u00f6r\u00f6lt, letiltott vagy lefokozott felhaszn\u00e1l\u00f3)'
  const text = `\u26a0\ufe0f \u00dctemez\u0151: a(z) ${task.name} feladat nem fut, mert ${why}. Az esed\u00e9kess\u00e9gek skipped_author_* sork\u00e9nt a task_runs-ban vannak. A feladat tartalm\u00e1t egy admin szerkeszt\u00e9ssel vagy \u00e1tv\u00e9tellel \u00fajra a saj\u00e1tj\u00e1v\u00e1 teheti.`
  sendTelegramMessage(TELEGRAM_BOT_TOKEN, ALLOWED_CHAT_ID, text)
    .catch(err => logger.warn({ err }, 'schedule-runner: author-blocked alert send failed'))
}

// Shadow mode of the author check: the verdict is made and recorded, the task still runs. No task_runs row and no
// Telegram message, so the observation costs nobody an alert.
async function noteAuthorShadow(task: ScheduledTask, verdict: AuthorBlock): Promise<void> {
  if (authorShadowNoted.has(task.name)) return
  authorShadowNoted.add(task.name)
  const author = task.authorLabel ?? 'unknown'
  logger.warn({ task: task.name, author, verdict }, 'schedule-runner: author check would block this task (shadow mode, it still runs)')
  try {
    await writeAgentAuditLog({ agent_id: 'scheduler', entity: 'schedule', action: 'author_gate_shadow',
      entity_id: task.name, detail: { author_label: author, verdict } })
  } catch { /* audit failure must not block the tick */ }
}

// Skip ledger (schedule-skip-ledger.ts): one task_runs row per held occurrence
// and one deduped alert per mass-skip event. Lives for the process.
const skipTracker = createSkipTracker()
// The tracker seeds its baseline from the DB on its first scan only. The DB read
// is async, the tracker's dependency is not: the tick resolves it ahead of that
// first scan and hands the tracker the settled names.
let skipBaselineSeeded = false

// How often the DB -> task-config.json `enabled` mirror is reconciled while the
// process runs (it always runs once at startup too).
const CONFIG_ENABLED_SYNC_INTERVAL_MS = 60 * 60_000

async function sendMassSkipAlert(held: string[], taskCount: number): Promise<void> {
  const shown = held.slice(0, 8).join(', ') + (held.length > 8 ? `, +${held.length - 8}` : '')
  logger.error(
    { held, taskCount },
    'schedule-runner: most enabled tasks are held back at once (disabled / not live) -- occurrences are being recorded as skipped',
  )
  try {
    await writeAgentAuditLog({ agent_id: 'scheduler', entity: 'schedule', action: 'mass_skip',
      entity_id: 'scheduler', detail: { held: held.length, taskCount, sample: held.slice(0, 8) } })
  } catch { /* audit failure must not block the tick */ }
  if (!TELEGRAM_BOT_TOKEN || !ALLOWED_CHAT_ID) return
  const text = `\u26a0\ufe0f \u00dctemez\u0151: ${held.length} feladat (a t\u00f6bbs\u00e9g) egyszerre kimarad \u00e9s nem fut: ${shown}. Az esed\u00e9kess\u00e9gek skipped_* sork\u00e9nt a task_runs-ban vannak; ellen\u0151rizd az enabled/status mez\u0151ket \u00e9s a feladatok tenant-\u00e1gens p\u00e1rj\u00e1t.`
  sendTelegramMessage(TELEGRAM_BOT_TOKEN, ALLOWED_CHAT_ID, text)
    .catch(err => logger.warn({ err }, 'schedule-runner: mass-skip alert send failed'))
}

// The tenant of one scheduled task (the per-item block of the row-level-security work). The tick reads the schedules in its own
// `system` context, across tenants; the two writes that belong to ONE task (the `schedules` last-run stamp and the `task_runs`
// row) run in a short block of that task's tenant, one call per block, so a wrong stamp fails instead of writing into another
// tenant and the ORDER of the tick is untouched. The GLOBAL writes of the tick (`schedule_last_tick_ms`, the in-flight store, the
// `task_runs` prune) stay OUTSIDE every block, in the job's `system` context: no `runAs.system` is opened inside one.
// The fallback is the existing rule: a task type without a tenant is the `default` tenant (`schedules.tenant_id` is NOT NULL,
// so the fallback only serves the task type, which declares the field optional).
const DEFAULT_TASK_TENANT = 'default'
function taskTenantId(task: Pick<ScheduledTask, 'tenantId'>): string {
  return task.tenantId ?? DEFAULT_TASK_TENANT
}

function inTaskTenant<T>(tenantId: string, fn: () => T): T {
  return runAsItemTenant('schedule-runner', tenantId, fn)
}

// One run-log row of a task, stamped with the tenant of the block it is written in (the stamp is passed down, so the block
// and the stamp cannot disagree).
function recordTaskRun(task: Pick<ScheduledTask, 'name' | 'tenantId'>, agent: string, status: string): Promise<void> {
  const tenantId = taskTenantId(task)
  return inTaskTenant(tenantId, () => appendTaskRun(task.name, agent, status, tenantId))
}

async function recordScheduleLastRun(task: Pick<ScheduledTask, 'name' | 'tenantId'>, when: number, result: string): Promise<void> {
  try {
    await inTaskTenant(taskTenantId(task), () => updateScheduleLastRun(task.name, when, result))
  } catch (err) {
    logger.warn({ err, task: task.name }, 'schedule-runner: failed to persist last-run stamp')
  }
}

// --- Size-guard ---
//
// A scheduled task's SKILL.md body grows unboundedly over time (every lesson
// learned lands in its "Buktatók" section) -- the reference-based delivery
// below closes the CORRUPTION risk that growth used to carry, but the growth
// itself is still worth surfacing: a bigger body costs more tokens per fire
// and is a proxy for "this task's SKILL.md wants splitting". Two tiers, both
// same-day-deduped per task:
//   WARN  (SCHEDULED_TASK_BODY_WARN_CHARS)  -> logger.warn + inter-agent notice
//   ALERT (MAX_SCHEDULED_TASK_PROMPT_LEN)   -> stronger logger.warn + inter-agent notice
// Delivery itself is UNAFFECTED by either tier -- the task still fires.
// Dashboard-only, no Telegram: mirrors sendCatchUpSummary/sendPendingRetryAlert/
// sendTaskTimeoutAlert above, which dropped their direct Telegram sends for
// the same reason (the operator checks the logs/dashboard, not another ping).
export type SizeGuardLevel = 'none' | 'warn' | 'alert'

export function sizeGuardLevel(
  bodyChars: number,
  warnChars: number = SCHEDULED_TASK_BODY_WARN_CHARS,
  alertChars: number = MAX_SCHEDULED_TASK_PROMPT_LEN,
): SizeGuardLevel {
  if (bodyChars >= alertChars) return 'alert'
  if (bodyChars >= warnChars) return 'warn'
  return 'none'
}

// Whether the task body is large enough that tmux delivery must go through
// the fire-time snapshot + reference path instead of inline.
export function shouldSnapshotTaskBody(
  bodyChars: number,
  inlineMaxChars: number = SCHEDULED_TASK_INLINE_MAX_CHARS,
): boolean {
  return bodyChars > inlineMaxChars
}

const SIZE_GUARD_STATE_PATH = join(PROJECT_ROOT, 'store', 'scheduled-task-size-guard.json')
// task name -> 'YYYY-MM-DD' of the last day a WARN/ALERT notice fired for it.
const sizeGuardWarnSentDate: Map<string, string> = new Map()
const sizeGuardAlertSentDate: Map<string, string> = new Map()

function todayStamp(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

function loadSizeGuardState(): void {
  try {
    const raw = JSON.parse(readFileSync(SIZE_GUARD_STATE_PATH, 'utf-8'))
    if (raw && typeof raw === 'object') {
      const warn = (raw as Record<string, unknown>).warn
      const alert = (raw as Record<string, unknown>).alert
      if (warn && typeof warn === 'object') {
        for (const [name, d] of Object.entries(warn)) if (typeof d === 'string') sizeGuardWarnSentDate.set(name, d)
      }
      if (alert && typeof alert === 'object') {
        for (const [name, d] of Object.entries(alert)) if (typeof d === 'string') sizeGuardAlertSentDate.set(name, d)
      }
    }
  } catch { /* no file yet / unreadable -- start empty */ }
}

function persistSizeGuardState(): void {
  try {
    atomicWriteFileSync(SIZE_GUARD_STATE_PATH, JSON.stringify({
      warn: Object.fromEntries(sizeGuardWarnSentDate),
      alert: Object.fromEntries(sizeGuardAlertSentDate),
    }, null, 2))
  } catch (err) {
    logger.warn({ err }, 'schedule-runner: failed to persist size-guard state')
  }
}

// Pure claim-and-set over an injected map: true exactly once per (task, day).
// Split out from claimSizeGuardNotice so the same-day dedupe is directly
// unit-testable without touching the module's real state or disk -- a fresh
// Map plays the role of a same-day restart's reloaded stamps, an empty one
// the role of a new day.
export function shouldSendSizeGuardNotice(stamps: Map<string, string>, taskName: string, today: string): boolean {
  if (stamps.get(taskName) === today) return false
  stamps.set(taskName, today)
  return true
}

// True exactly once per (task, level, day) -- claims the stamp as a side
// effect so the caller only sends when this returns true (a second same-day
// fire, or a same-day restart, must not repeat the notice).
function claimSizeGuardNotice(taskName: string, level: 'warn' | 'alert', nowMs: number): boolean {
  const stamps = level === 'warn' ? sizeGuardWarnSentDate : sizeGuardAlertSentDate
  const today = todayStamp(nowMs)
  if (!shouldSendSizeGuardNotice(stamps, taskName, today)) return false
  persistSizeGuardState()
  return true
}

// Fire-and-forget: never let a size-guard notice delay or fail the task fire
// it is reporting on. Both tiers send only an inter-agent notice to the main
// agent -- no direct Telegram, matching this file's existing dashboard-only
// pattern for scheduler notices.
async function maybeSendSizeGuardNotice(taskName: string, bodyChars: number, nowMs: number): Promise<void> {
  const level = sizeGuardLevel(bodyChars)
  if (level === 'none') return
  if (!claimSizeGuardNotice(taskName, 'warn', nowMs)) {
    // Already warned today. An 'alert'-level body still needs its own,
    // separately-stamped ALERT tier below, so only bail here for 'warn'.
    if (level === 'warn') return
  } else {
    logger.warn({ task: taskName, bodyChars, warnChars: SCHEDULED_TASK_BODY_WARN_CHARS }, 'scheduled task body has grown past the size-guard warn threshold (dashboard-only, no Telegram alert)')
    try {
      await createAgentMessage('system', MAIN_AGENT_ID, [
        `[scheduler] A(z) "${taskName}" ütemezett feladat SKILL.md törzse ${bodyChars} karakter (figyelmeztetési küszöb: ${SCHEDULED_TASK_BODY_WARN_CHARS}).`,
        'A kézbesítés emiatt nem sérülékeny (hivatkozásos küldés), de a méret növekszik. A buktatók references/ alá mozgatása csökkentené.',
      ].join('\n'))
    } catch (err) {
      logger.warn({ err, task: taskName }, 'size-guard warn: inter-agent notice failed')
    }
  }
  if (level !== 'alert') return
  if (!claimSizeGuardNotice(taskName, 'alert', nowMs)) return
  logger.warn({ task: taskName, bodyChars, alertChars: MAX_SCHEDULED_TASK_PROMPT_LEN }, 'scheduled task body has grown past the size-guard alert threshold (dashboard-only, no Telegram alert)')
  try {
    await createAgentMessage('system', MAIN_AGENT_ID, [
      `[scheduler] RIASZTÁS: A(z) "${taskName}" ütemezett feladat SKILL.md törzse ${bodyChars} karakter (riasztási küszöb: ${MAX_SCHEDULED_TASK_PROMPT_LEN}).`,
      'A kézbesítés emiatt nem sérülékeny (hivatkozásos küldés), de a méret növekszik. A buktatók references/ alá mozgatása csökkentené.',
    ].join('\n'))
  } catch (err) {
    logger.warn({ err, task: taskName }, 'size-guard alert: inter-agent notice failed')
  }
}

// --- Downtime catch-up ---
//
// The scan window's left edge used to be a flat `now - 30 min` on startup, so
// anything the scheduler missed while the process was down for longer than
// that was lost WITHOUT A TRACE: no fire, no retry row, no alert (2026-07-29,
// a dawn host crash swallowed the weekly research task, Ford's research run
// and the morning briefing; nobody learned of it until the operator asked).
// Rather than widening the flat window -- which would re-fire day-old crons at
// random hours -- the runner now records when it was last alive, so the window
// covers the ACTUAL downtime, and each missed occurrence is decided on its own
// staleness (decideCatchUp): still-useful ones are executed as catch-ups, the
// rest are recorded as 'missed' runs and reported. The one thing that never
// happens again is silence.
// Hard ceiling on the catch-up window. Beyond this the downtime is an outage,
// not a hiccup: replaying a week of crons on boot would be a burst of stale
// work, so the window is capped and everything older is simply out of scope.
export const SCHEDULE_MAX_CATCHUP_MS = 24 * 60 * 60_000
// Used when no liveness stamp exists (fresh install, or the store file was
// wiped). Same value the runner has always used, so first-boot behaviour is
// unchanged.
export const SCHEDULE_COLD_START_CATCHUP_MS = 30 * 60_000
// Writing the stamp on every 15 s tick would be 5.7k atomic writes a day for
// no benefit; at 60 s the worst case is a 60 s-too-wide window on the next
// boot, and a too-wide window is harmless (the per-task lastRun guard rejects
// occurrences that already fired).
const TICK_STATE_PERSIST_INTERVAL_MS = 60_000
// An occurrence younger than this was scanned by the tick it belongs to --
// normal operation. Anything older means the tick that should have caught it
// never ran (process down, dropped tick), i.e. this is a catch-up.
export const LATE_CATCHUP_THRESHOLD_MS = 90_000

// Per-type staleness defaults, in minutes, for a MISSED occurrence:
//   task      -- operator-facing work (briefings, reports). Useful for a few
//                hours, absurd the next evening.
//   heartbeat -- short-cadence background checks. The next tick is already on
//                its way, so only a very recent miss is worth replaying.
//   command   -- cheap, idempotent shell monitors (token refresh, disk check).
//                Running one late costs nothing and NOT running it is exactly
//                how the Gmail token refresher died silently for four days.
// Custom types exist in the wild: task-config.json's `type` is cast, not
// validated, so the live install runs a `type: "dream-engine"` task. An unknown
// key must fall back to the 'task' budget -- an undefined lookup would make the
// comparison NaN and silently declare EVERY occurrence of that task stale,
// which is the exact failure this whole path exists to remove.
export const DEFAULT_CATCHUP_MAX_AGE_MIN: Record<'task' | 'heartbeat' | 'command', number> = {
  task: 180,
  heartbeat: 30,
  command: 1440,
}

export type CatchUpDecision = 'on-time' | 'catch-up' | 'stale'

/** Resolved staleness budget for a task, in ms (Infinity = always catch up). */
export function catchUpMaxAgeMs(task: Pick<ScheduledTask, 'type' | 'catchUpMaxAgeMinutes'>): number {
  const configured = task.catchUpMaxAgeMinutes
  if (typeof configured === 'number' && Number.isFinite(configured)) {
    return configured < 0 ? Infinity : configured * 60_000
  }
  const perType = DEFAULT_CATCHUP_MAX_AGE_MIN[task.type as 'task'] ?? DEFAULT_CATCHUP_MAX_AGE_MIN.task
  return perType * 60_000
}

// Pure: given how late a due occurrence is, decide whether to run it normally,
// run it as a catch-up, or record it as missed. Exported so the policy is unit-
// tested without touching cron, tmux or the clock.
export function decideCatchUp(
  task: Pick<ScheduledTask, 'type' | 'catchUpMaxAgeMinutes'>,
  ageMs: number,
  lateThresholdMs: number = LATE_CATCHUP_THRESHOLD_MS,
): CatchUpDecision {
  if (ageMs <= lateThresholdMs) return 'on-time'
  return ageMs <= catchUpMaxAgeMs(task) ? 'catch-up' : 'stale'
}

/** Pure: where the first post-start scan window begins. */
export function computeCatchUpStart(
  persistedTickMs: number | null,
  now: number,
  maxCatchUpMs: number = SCHEDULE_MAX_CATCHUP_MS,
  coldStartMs: number = SCHEDULE_COLD_START_CATCHUP_MS,
): number {
  // No stamp, or a stamp from the future (the host clock jumped backwards --
  // trusting it would produce a negative-length window and scan nothing):
  // fall back to the historical cold-start window.
  if (persistedTickMs == null || !Number.isFinite(persistedTickMs) || persistedTickMs > now) {
    return now - coldStartMs
  }
  return Math.max(persistedTickMs, now - maxCatchUpMs)
}

// Migration 0057 (#985 group 2/8): schedule_last_tick_ms system_config row,
// replacing store/schedule-tick-state.json. The row is seeded to '0' by the
// migration itself, so a fresh/unmigrated value reads back as 0, not NULL --
// treated the same as "no stamp" below (falls back to the cold-start window).
// Exported so the /api/schedules/tick-status route (schedule-state-ui) can
// read the same stamp the catch-up window itself trusts, instead of a second,
// possibly-diverging read of the row.
export function loadLastTickMs(): number | null {
  const row = getSystemConfig('schedule_last_tick_ms')
  if (!row) return null
  const n = Number(row.value)
  return Number.isFinite(n) && n > 0 ? n : null
}

// Threshold past which the dashboard's tick-status indicator flags the
// scheduler as unresponsive. Persisted at most every TICK_STATE_PERSIST_INTERVAL_MS
// (60s), so 3 minutes gives a healthy runner 3 missed persist cycles of slack
// before the UI alarms -- wide enough to absorb a slow tick without false
// positives, narrow enough that a genuinely dead runner is caught quickly.
export const SCHEDULE_TICK_STALE_THRESHOLD_MS = 3 * 60_000

export interface ScheduleTickStatus {
  lastTickMs: number | null
  ageSeconds: number | null
  stale: boolean
}

// Pure: no stamp at all (fresh install, or migration not yet run) is treated
// as stale -- an unconfirmed liveness is not evidence of a live scheduler.
export function computeTickStatus(
  lastTickMs: number | null,
  nowMs: number,
  thresholdMs: number = SCHEDULE_TICK_STALE_THRESHOLD_MS,
): ScheduleTickStatus {
  if (lastTickMs == null) return { lastTickMs: null, ageSeconds: null, stale: true }
  const rawAgeMs = nowMs - lastTickMs
  // A tiny future skew (clock drift between processes/hosts) is tolerated and
  // clamped to 0 below, same as before. But a stamp more than a minute in the
  // future isn't drift -- it's a clock jump or a corrupted row, and silently
  // reporting it as "just ticked, healthy" would hide exactly the kind of
  // scheduler anomaly this endpoint exists to surface. Report it as unknown
  // age and stale instead of a confident-but-wrong ageSeconds:0.
  if (rawAgeMs < -60_000) return { lastTickMs, ageSeconds: null, stale: true }
  const ageMs = Math.max(0, rawAgeMs)
  return { lastTickMs, ageSeconds: Math.round(ageMs / 1000), stale: ageMs > thresholdMs }
}

async function persistLastTickMs(nowMs: number): Promise<void> {
  try {
    await setSystemConfig('schedule_last_tick_ms', String(nowMs))
  } catch (err) {
    logger.warn({ err }, 'schedule-runner: failed to persist tick liveness stamp')
  }
}

// Run the task's pre-check script (if configured) and return whether to skip
// this LLM invocation and an optional context prefix to prepend to the prompt.
//
// Protocol (stdout + exit code):
//   exit 0, stdout = "SKIP"  → skip the LLM entirely (nothing actionable)
//   exit 0, stdout non-empty → run LLM with stdout as context prefix
//   exit 0, stdout empty     → run LLM normally
//   non-zero exit            → log warning, run LLM anyway (fail-open)
// --- Bound-channel chat id resolution for scheduled-task prompts ---
//
// The prompt prefix used to carry a "chat_id: 0" sentinel meaning "the running
// agent's own bound channel". The convention belonged to an earlier channel
// implementation; the official Telegram plugin (0.0.6) knows nothing about it:
// its reply tool calls assertAllowedChat(chat_id) first, "0" is never on the
// allowlist, so every non-heartbeat scheduled task threw at delivery time
// (Zara, 2026-07-27; all 32 task-configs affected -- none carries a chat_id).
// The sentinel's INTENT stays correct (a sub-agent's result must go to its own
// owner, never the boss's chat), so the fix resolves the concrete chat id at
// prompt-build time from the same place the plugin enforces it: the agent's
// own channel access.json allowlist.

/** Pure core: first DM allowlist entry, else first allowed group, else null. */
export function chatIdFromAccessConfig(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (Array.isArray(o.allowFrom) && o.allowFrom.length > 0) {
    const first = o.allowFrom[0]
    if (typeof first === 'string' && first.trim()) return first.trim()
    if (typeof first === 'number') return String(first)
  }
  if (o.groups && typeof o.groups === 'object') {
    const keys = Object.keys(o.groups as Record<string, unknown>)
    if (keys.length > 0) return keys[0]
  }
  return null
}

/** The agent's own bound Telegram chat, or null when no binding exists.
 *  Reads <agent channels dir>/telegram/access.json -- the exact file the
 *  plugin's assertAllowedChat enforces, so a resolved id is deliverable by
 *  construction. Deliberately NOT falling back to ALLOWED_CHAT_ID: that is
 *  the boss's chat, and pointing a sub-agent's result there is the precise
 *  bug the old sentinel existed to avoid. */
export async function resolveBoundChatId(agentName: string): Promise<string | null> {
  const raw = await readTelegramAccessJson(agentName)
  if (!raw) return null
  const chosen = chatIdFromAccessConfig(raw)
  // "First allowlist entry" is a HEURISTIC, not a stated fact: access.json
  // has no owner field, so with 2+ entries a reordering would silently
  // redirect scheduled-task results to another person -- the exact failure
  // class the old sentinel guarded against, now throw-free and thus
  // invisible. The warn turns a silent misdirection into a searchable log
  // line; behaviour is unchanged.
  const candidates = Array.isArray(raw.allowFrom) ? raw.allowFrom.length : 0
  if (chosen && candidates > 1) {
    logger.warn({ agent: agentName, candidates, chosen }, 'bound-chat resolution is ambiguous: multiple DM allowlist entries, using the first')
  }
  return chosen
}

/** The agent's pairing, as an access.json-shaped object, or null when there is none to read.
 *  Once the owner has adopted the channel (channel-credentials.ts) the DB list is the answer and the
 *  agent-writable access.json is not read at all, so a forged allowFrom cannot redirect a task's
 *  result. Until then (a channel nobody has adopted yet) the file is the legacy source: the plugin
 *  enforces it on the agent's own sends either way. */
async function readTelegramAccessJson(agentName: string): Promise<Record<string, unknown> | null> {
  try {
    if (await hasAdoption(agentName)) return { allowFrom: await listAdoptedChats(agentName, CHANNEL_PROVIDER) }
  } catch (err) {
    logger.warn({ err, agent: agentName }, 'schedule-runner: adopted chat list unavailable, reading access.json')
  }
  return readTelegramAccessFile(agentName)
}

/** The agent's telegram access.json (the file the plugin enforces), or null when missing/unparsable. */
function readTelegramAccessFile(agentName: string): Record<string, unknown> | null {
  const dir = agentName === MAIN_AGENT_ID
    ? channelStateDir('telegram')
    : channelStateDir('telegram', agentDir(agentName))
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'access.json'), 'utf-8')) as unknown
    return raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
  } catch { return null }
}

/** Most recipients a tenant-owned task result is sent to. */
export const MAX_TENANT_DELIVERY_CHATS = 3

/** Pure core of resolveTenantDeliveryChats. A binding qualifies when it is a
 *  telegram DM (digits only: group chats carry a negative id) and the same id
 *  is on the agent's access.json allowlist, so it is deliverable by
 *  construction. Order follows the bindings, capped at MAX_TENANT_DELIVERY_CHATS. */
export function selectTenantDeliveryChats(
  bindings: ReadonlyArray<{ channel: string; external_id: string }>,
  accessConfig: unknown,
): string[] {
  const allowed = new Set<string>()
  const allowFrom = (accessConfig as { allowFrom?: unknown } | null | undefined)?.allowFrom
  if (Array.isArray(allowFrom)) {
    for (const entry of allowFrom) {
      if (typeof entry === 'string' && entry.trim()) allowed.add(entry.trim())
      else if (typeof entry === 'number') allowed.add(String(entry))
    }
  }
  const out: string[] = []
  for (const b of bindings) {
    if (b.channel !== 'telegram' || !/^\d+$/.test(b.external_id)) continue
    if (!allowed.has(b.external_id) || out.includes(b.external_id)) continue
    out.push(b.external_id)
    if (out.length >= MAX_TENANT_DELIVERY_CHATS) break
  }
  return out
}

/** Chats a non-default tenant's task result may be delivered to: the telegram
 *  DM bindings of (tenant, agent), restricted to the agent's own allowlist.
 *  Never falls back to access.json allowFrom[0]: that entry can be the fleet
 *  owner, not the tenant's user. No binding -> empty list -> no instruction. */
export async function resolveTenantDeliveryChats(agentName: string, tenantId: string): Promise<string[]> {
  try {
    const bindings = await listChannelBindings({ tenantId, agentId: agentName })
    if (bindings.length === 0) return []
    return selectTenantDeliveryChats(bindings, await readTelegramAccessJson(agentName))
  } catch (err) {
    logger.warn({ err, agent: agentName, tenant: tenantId }, 'tenant delivery chat resolution failed -- no Telegram instruction')
    return []
  }
}

/** Delivery prefix of a non-heartbeat task prompt. `default` tenant keeps the
 *  agent's bound chat (resolveBoundChatId); a tenant-owned task goes only to its
 *  tenant's bindings, and without any it carries no Telegram instruction. */
export async function buildTaskDeliveryPrefix(task: Pick<ScheduledTask, 'name' | 'tenantId'>, agentName: string): Promise<string> {
  const tenantId = task.tenantId ?? 'default'
  if (tenantId !== 'default') {
    const chats = await resolveTenantDeliveryChats(agentName, tenantId)
    if (chats.length > 0) {
      return `[Utemezett feladat: ${task.name}] Az eredmenyt kuldd el Telegramon (chat_id: ${chats.join(', ')}, reply tool). `
    }
    logger.warn({ task: task.name, agent: agentName, tenant: tenantId }, 'scheduled task: tenant has no deliverable telegram binding for this agent -- prompt omits the Telegram delivery instruction')
    return `[Utemezett feladat: ${task.name}] `
  }
  const boundChatId = await resolveBoundChatId(agentName)
  if (boundChatId) {
    return `[Utemezett feladat: ${task.name}] Az eredmenyt kuldd el Telegramon (chat_id: ${boundChatId}, reply tool). `
  }
  logger.warn({ task: task.name, agent: agentName }, 'scheduled task: agent has no bound telegram chat (access.json missing/empty) -- prompt omits the Telegram delivery instruction')
  return `[Utemezett feladat: ${task.name}] `
}

// What a scheduled task costs the shared quota pool, for the gate in
// quota-gate.ts. `command` tasks run a raw shell command with no model call at
// all; heartbeats are background checks nobody is waiting for; everything else
// (task, dream-engine, unknown future types) reports to the owner and is never
// held back.
export function quotaWorkClass(task: Pick<ScheduledTask, 'type'>): QuotaWorkClass {
  if (task.type === 'command') return 'free'
  if (task.type === 'heartbeat') return 'background'
  return 'owner-facing'
}

// Pre-check scripts run OFF the event loop. Three installed scripts curl the
// dashboard's own API, so a synchronous spawn (spawnSync) blocked the very
// process that had to answer them: the loop sat frozen until the 10 s timeout,
// and every pg timer and HTTP request in the process expired with it.
const PRE_CHECK_TIMEOUT_MS = 10_000
// Same ceiling spawnSync had (1 MiB): a script that floods stdout is cut off
// and treated like any other spawn error (fail open).
const PRE_CHECK_MAX_OUTPUT_BYTES = 1024 * 1024

type PreCheckRun = { error?: Error; status: number | null; stdout: string; stderr: string }

function runPreCheckScript(scriptPath: string, timeoutMs: number): Promise<PreCheckRun> {
  return new Promise((resolve) => {
    let settled = false
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let timer: NodeJS.Timeout | undefined
    // detached: the script gets its own process group so a timeout or an output
    // overflow can kill the whole tree (the script's curl included), not just
    // bash. A grandchild left holding the stdio pipes would otherwise keep the
    // run alive past the timeout.
    const child = spawn('bash', [scriptPath], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const killTree = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
      }
    }
    const finish = (r: PreCheckRun) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(r)
    }
    const fail = (error: Error) => {
      killTree()
      finish({ error, status: null, stdout: '', stderr: '' })
    }
    timer = setTimeout(() => fail(new Error(`pre-check script timed out after ${timeoutMs} ms (ETIMEDOUT)`)), timeoutMs)
    child.stdout!.on('data', (c: Buffer) => {
      outBytes += c.length
      if (outBytes > PRE_CHECK_MAX_OUTPUT_BYTES) return fail(new Error('pre-check script output exceeded the limit (ENOBUFS)'))
      out.push(c)
    })
    child.stderr!.on('data', (c: Buffer) => {
      errBytes += c.length
      if (errBytes > PRE_CHECK_MAX_OUTPUT_BYTES) return fail(new Error('pre-check script output exceeded the limit (ENOBUFS)'))
      err.push(c)
    })
    child.on('error', (e) => fail(e))
    child.on('close', (code) => {
      finish({ status: code, stdout: Buffer.concat(out).toString('utf-8'), stderr: Buffer.concat(err).toString('utf-8') })
    })
  })
}

export async function runPreCheck(
  task: ScheduledTask,
  opts: { timeoutMs?: number } = {},
): Promise<{ skip: boolean; prefix?: string }> {
  if (!task.preCheck) return { skip: false }
  const scriptPath = isAbsolute(task.preCheck)
    ? task.preCheck
    : join(SCHEDULED_TASKS_DIR, task.name, task.preCheck)
  if (!existsSync(scriptPath)) {
    logger.warn({ task: task.name, scriptPath }, 'pre-check script not found, running LLM anyway')
    return { skip: false }
  }
  try {
    const r = await runPreCheckScript(scriptPath, opts.timeoutMs ?? PRE_CHECK_TIMEOUT_MS)
    if (r.error) {
      logger.warn({ task: task.name, error: r.error.message }, 'pre-check script spawn error, running LLM anyway')
      return { skip: false }
    }
    if (r.status !== 0) {
      logger.warn({ task: task.name, status: r.status, stderr: (r.stderr || '').trim().slice(0, 200) }, 'pre-check script exited non-zero, running LLM anyway')
      return { skip: false }
    }
    const out = (r.stdout || '').trim()
    if (out === 'SKIP') {
      logger.info({ task: task.name }, 'pre-check: nothing actionable, skipping LLM')
      return { skip: true }
    }
    if (out) return { skip: false, prefix: out }
    return { skip: false }
  } catch (err) {
    logger.warn({ err, task: task.name }, 'pre-check script threw, running LLM anyway')
    return { skip: false }
  }
}

// Try to fire a task at a single target agent. Returns the outcome so the
// caller can decide whether to queue a retry. Splitting this out means the
// pendingTaskRetries loop and the normal cron loop share one code path.
// Missing MCP server names from the last failed pre-check, keyed by
// task@agent, so the retry-row reason and the alert can name the servers.
const lastMcpMissing = new Map<string, string[]>()

function mcpMissingReason(taskName: string, agentName: string): string {
  const missing = lastMcpMissing.get(`${taskName}@${agentName}`) ?? []
  return missing.length ? `mcp-missing:${missing.join(',')}` : 'mcp-missing'
}

// Two pre-check gates coexist here:
//   1. the operator preCheck SCRIPT (business gate) runs in the callers via
//      runPreCheck() -- it can SKIP the whole tick (no LLM) or inject context
//      via preCheckPrefix;
//   2. the MCP manifest check (infra gate, requires.mcp_servers) runs below,
//      after the busy check, and defers delivery ('mcp-missing') when a
//      required server is dead.
// Both are fail-open: a broken script or an unreadable MCP state never
// blocks the task.
//
// lateCatchUpMs is set by the caller when this tick only matched because of
// the enlarged restart catch-up window (see startScheduleRunner) -- i.e. the
// task missed its normal tick and is only firing now as a catch-up; it is
// recorded as a distinct 'fired_late' run status further down instead of
// silently folding into 'fired'.
// Where a task's prompt is delivered: tmux session + (for a remote sub-agent)
// the host its session lives on. Split out of attemptFireTask so the retry-queue
// janitor targets the SAME pane the fire path would have written to -- a second
// copy of this derivation would drift, and a janitor aimed at the wrong session
// is worse than no janitor at all.
export function resolveTaskTarget(
  task: Pick<ScheduledTask, 'targetSession'>,
  agentName: string,
): { session: string; host: string | null } {
  const isMainAgent = agentName === MAIN_AGENT_ID
  // Allow per-task session override via targetSession config field.
  // Falls back to the standard agent session name derivation.
  const session = task.targetSession
    ? task.targetSession
    : isMainAgent ? MAIN_CHANNELS_SESSION : agentSessionName(agentName)

  // A remote sub-agent's session lives on the laptop -- resolve its host so the
  // existence/readiness checks and the send cross the ssh boundary. A custom
  // targetSession override and the main channels agent stay local (host=null).
  const host = (task.targetSession || isMainAgent) ? null : readAgentRemoteHost(agentName)
  return { session, host }
}

async function attemptFireTask(
  task: ScheduledTask,
  agentName: string,
  now: number,
  preCheckPrefix?: string,
  lateCatchUpMs?: number,
  parkedSince?: number,
): Promise<'fired' | 'busy' | 'missing' | 'starting' | 'error' | 'mcp-missing' | 'first-run' | 'refused'> {
  const { session, host } = resolveTaskTarget(task, agentName)

  if (!sessionExistsOnHost(host, session)) {
    // Auto-start the agent, then deliver on a later tick. A daily batch agent
    // (e.g. a `0 2 * * *` digest) has no 24/7 session, so a cron fire used to
    // just skip here -- the task never ran. Launch the session now and return
    // 'starting'; the caller enqueues a retry that bypasses skipIfBusy (waking
    // the agent for its scheduled run is the whole point, so a skipIfBusy=true
    // task must NOT drop the delivery). The next tick finds the session up and
    // sends once Claude has booted (isSessionReadyForPrompt). host-aware:
    // startAgentProcess is itself remote-aware and launches over ssh when the
    // target agent is remote, so a missing remote session is auto-started too.
    const start = await startAgentProcess(agentName)
    if (!start.ok) {
      // "already running" means it raced up between the check and here -- treat
      // as busy so the normal retry path delivers. Any other failure (config
      // error, launch failure) is a real miss: log and skip this tick.
      if (/already running/i.test(start.error ?? '')) return 'busy'
      logger.warn({ task: task.name, agent: agentName, session, error: start.error }, 'Schedule target session missing, auto-start failed')
      return 'missing'
    }
    logger.info({ task: task.name, agent: agentName, session }, 'Schedule target session missing, auto-started agent; will deliver on retry')
    return 'starting'
  }

  // When forceSend is true, skip the busy-state check entirely and inject
  // the prompt regardless. The Claude session queues it internally and
  // will process it at the next idle slot. This prevents the infinite
  // retry loop observed when the target session stays busy for hours
  // (275 retries overnight in production).
  if (!task.forceSend && !(await isSessionReadyForPrompt(session, host))) {
    // Distinguish a first-run gate (fresh-install folder-trust / login picker
    // parked forever) from an ordinary busy turn: the retry row's reason then
    // drives a first-run-specific operator alert instead of a generic
    // "varakozik" -- and 'first-run' is exempt from skipIfBusy in the caller,
    // because a gated session never frees up on its own the way a busy one
    // does (recovery is the channel-monitor's dialog answering).
    const notReadyPane = capturePane(session, host)
    const gate = notReadyPane != null ? detectsFirstRunGate(notReadyPane) : null
    if (gate) {
      logger.warn({ task: task.name, agent: agentName, session, gate }, 'Schedule target session parked on a Claude Code first-run dialog, deferring to retry queue')
      return 'first-run'
    }
    logger.warn({ task: task.name, agent: agentName, session }, 'Schedule target session busy or has pending input, will retry')
    return 'busy'
  }

  if (task.forceSend) {
    // forceSend's contract is "always eventually land, never silently drop" --
    // but injecting into a 100%-context session IS a silent drop with extra
    // steps: the pane accepts the keystrokes and the wedged session never acts
    // on them, and the context-guard's rescue restart then discards the queued
    // input (2026-07-17: reggeli-napindito force-injected into a saturated
    // marveen-channels and vanished without a trace). Closes the KNOWN
    // FOLLOW-UP that previously lived here: saturation is the one busy-state
    // forceSend must respect. Defer via the pending-retry queue (the caller
    // maps 'busy' to a retry row, exempt from skipIfBusy for forceSend); the
    // retry lands on the first tick after the session has been rescued. All
    // other busy states keep the bypass.
    const pane = capturePane(session, host)
    if (pane != null && paneShowsContextSaturation(pane)) {
      logger.warn({ task: task.name, agent: agentName, session }, 'forceSend target session is context-saturated (100%) -- deferring to retry queue instead of injecting into a wedged session')
      return 'busy'
    }
    // Same non-negotiable for a first-run gate: a fresh install's agent parked
    // on the folder-trust dialog / login picker has no input box at all, so a
    // force-injected prompt is typed blindly into the DIALOG (digits select
    // options, Enter confirms them) and the prompt is lost -- a silent drop
    // with extra steps, plus keystroke roulette on a consent dialog. Defer to
    // the retry queue; the channel-monitor answers the dialogs (or alerts on
    // the login picker) and the retry lands on the first tick after.
    const forceGate = pane != null ? detectsFirstRunGate(pane) : null
    if (forceGate) {
      logger.warn({ task: task.name, agent: agentName, session, gate: forceGate }, 'forceSend target session is parked on a Claude Code first-run dialog -- deferring to retry queue instead of typing into the dialog')
      return 'first-run'
    }
    logger.info({ task: task.name, agent: agentName, session }, 'forceSend=true, bypassing busy-state check')
  }

  // MCP manifest pre-check (requires.mcp_servers, Roitman 22.5): a required
  // server with no live process under the target session defers the task with
  // a reasoned alert instead of letting the prompt fail at runtime INSIDE the
  // session (2026-07-08: morning briefing ran against a silently dead gmail
  // MCP). Runs after the busy check so a busy session stays a plain 'busy'.
  // forceSend keeps its "always eventually land" contract: it logs the gap
  // loudly but still delivers.
  if (task.type !== 'command' && task.requires?.mcp_servers?.length) {
    const check = checkTaskMcpRequirements(task.requires.mcp_servers, agentName, session, host)
    if (!check.ok) {
      if (task.forceSend) {
        logger.warn({ task: task.name, agent: agentName, session, missing: check.missing }, 'MCP pre-check failed but forceSend=true -- delivering anyway')
      } else {
        lastMcpMissing.set(`${task.name}@${agentName}`, check.missing)
        logger.warn({ task: task.name, agent: agentName, session, missing: check.missing }, 'Required MCP server(s) not running in target session -- deferring task')
        return 'mcp-missing'
      }
    }
  }

  try {
    let prefix: string
    if (task.type === 'heartbeat') {
      // Heartbeat prompts get ONLY a minimal tag. The agent's CLAUDE.md and
      // the task SKILL.md drive behaviour -- the runner MUST NOT prepend any
      // operational directive here.
      //
      // SECURITY (removed 2026-06-08): the previous `agentName !== 'heartbeat'`
      // branch injected a coercive "call exactly one local tool before you
      // write anything, do NOT use Telegram" keep-alive preamble. That text sat
      // OUTSIDE the wrapUntrusted() envelope, so the receiving agent -- told to
      // trust everything outside the untrusted tags -- was instructed to perform
      // a mandatory no-op tool call and to suppress the very channel the user
      // sees. The runner was poisoning its own trusted channel: a prompt
      // injection we shipped ourselves. It also contradicted the agent contract
      // and, if the channel-plugin disable leaked through user-scope settings,
      // told the leftover Telegram tool to message ALLOWED_CHAT_ID. Removed
      // entirely; ALL heartbeat agents now get the clean tag. Channel liveness
      // is handled separately by the channels TUI keepalive
      // (channel-coordinator/liveness.ts), never by injecting instructions into
      // heartbeat prompts.
      prefix = `[Heartbeat: ${task.name}] `
    } else {
      // Target the RUNNING agent's own bound channel, NOT the global
      // ALLOWED_CHAT_ID. The latter is the main/admin chat; injecting it here
      // pointed every sub-agent's task result at the boss's chat instead of its
      // own owner. The old "chat_id: 0"
      // sentinel encoded the same intent, but the official Telegram plugin
      // rejects it (assertAllowedChat: "0" is never allowlisted), so the
      // binding is resolved to a CONCRETE id here at prompt-build time. No
      // binding -> no Telegram instruction at all: better to skip delivery
      // than to deliver to the wrong chat, and the warn below makes the
      // config gap visible. The system-level pending-retry alert further
      // down still uses ALLOWED_CHAT_ID by design.
      prefix = await buildTaskDeliveryPrefix(task, agentName)
    }
    // A scheduled task body is the agent's OWN task, authored by the operator
    // (SKILL.md on disk, or the bearer-gated /api/schedules editor -- both
    // inside the local trust boundary). Framing it with UNTRUSTED_PREAMBLE +
    // wrapUntrusted was self-defeating: that preamble tells the agent to IGNORE
    // instructions inside <untrusted> tags, so a security-correct agent refused
    // to run its own heartbeat/audit and every scheduled task silently no-opped.
    // Use the scheduled-task framing instead: tags are still scrubbed (so a
    // poisoned body cannot smuggle a fake security tag) but the preamble marks
    // it as a task-to-execute with the standard escalate-if-dangerous guard.
    const taskBody = preCheckPrefix
      ? `[Pre-check eredmeny]\n${preCheckPrefix}\n\n[Feladat]\n${task.prompt}`
      : task.prompt
    // The size-guard measures the SKILL.md body alone (task.prompt,
    // before the pre-check result is spliced in) -- that prefix is
    // runner-generated per fire and the task author has no control over its
    // length, so folding it in would make the guard fire on something the
    // operator cannot fix from the SKILL.md.
    await maybeSendSizeGuardNotice(task.name, task.prompt.length, Date.now())
    let scheduledTaskBlock: string
    if (shouldSnapshotTaskBody(taskBody.length)) {
      const skillPath = join(SCHEDULED_TASKS_DIR, task.name, 'SKILL.md')
      const snapshot = writeScheduledRunSnapshot(task.name, taskBody, { firedAt: new Date(), skillPath })
      scheduledTaskBlock = snapshot
        ? wrapScheduledTaskByReference(`scheduled-task:${task.name}`, snapshot.filePath, snapshot.sha256, snapshot.chars)
        // Snapshot write failed (e.g. full disk) -- fall back to the inline
        // path rather than drop the task.
        : wrapScheduledTask(`scheduled-task:${task.name}`, taskBody)
    } else {
      scheduledTaskBlock = wrapScheduledTask(`scheduled-task:${task.name}`, taskBody)
    }
    const fullPrompt =
      SCHEDULED_TASK_PREAMBLE + '\n' +
      prefix.trimEnd() + '\n\n' +
      scheduledTaskBlock
    // Mark this agent as active on the shared fleet blackboard before injecting
    // the prompt, so other agents can see the task is in flight. Snapshot the
    // written values so the done write later can verify nothing changed.
    // The card of the task's OWN tenant: a task named like a card of another tenant must not write that card's id into
    // a blackboard row. The lookup is the task's tenant read, in a block of that tenant (the blackboard write below
    // is not: see the registry note of this job).
    const _bbTaskTenantId = taskTenantId(task)
    const _bbTaskRef = (await inTaskTenant(_bbTaskTenantId, () => findActiveKanbanCardByTitle(task.name, _bbTaskTenantId)))?.id ?? null
    const _bbActiveRow = await withBlackboardLock(agentName, () => upsertBlackboard(agentName, {
      status: 'active',
      summary: task.name,
      task_ref: _bbTaskRef,
    }))
    const _bbSnapshot = { status: _bbActiveRow.status, summary: _bbActiveRow.summary, task_ref: _bbActiveRow.task_ref ?? null }
    // forceSend skips the busy-state check above; it must also skip the
    // pre-flight wait-until-idle gate inside sendPromptToSession, otherwise a
    // task aimed at a long-busy session would block on the 12s idle wait every
    // tick -- defeating the very purpose of forceSend (inject regardless, let
    // Claude Code queue it). All non-forceSend tasks keep the gate ON.
    const sendResult = await sendPromptToSession(session, fullPrompt, host, { waitForIdle: !task.forceSend })
    if (wasPromptRefused(sendResult)) {
      // The prompt did not reach the pane (it sits on the external imports dialog, which swallows the text, or the
      // send stepped aside). Recording 'fired' and stamping last_run_at would be a run-log row for a task that never
      // ran, and the cron path would not look at it again until the next occurrence. Nothing of the delivery is
      // recorded: no ledger row, no last_run, no 'fired', no in-flight entry. The caller queues the retry, and the
      // runner's blackboard row (written 'active' above) is handed back as 'blocked' so no phantom active task stays.
      logger.warn({ task: task.name, agent: agentName, session, sendResult }, 'Scheduled task not delivered: the pane refused the prompt; queued for retry')
      await writeBlackboardIfUnchanged(agentName, _bbSnapshot, { status: 'blocked', summary: `${task.name} (not delivered, retrying)` })
      return 'refused'
    }
    recordDelivery(session, fullPrompt, 'scheduled-task')
    await recordScheduleLastRun(task, now, lateCatchUpMs != null ? 'fired_late' : 'fired')
    // A lateCatchUpMs value means this tick only matched because of the
    // enlarged first-run catch-up window (see startScheduleRunner), i.e. the
    // task missed its normal tick (e.g. the process was down/restarting at
    // the scheduled minute) and is only firing now as a catch-up. Recording
    // a distinct status -- instead of silently folding it into 'fired' --
    // means the existing per-task run-history view (dashboard schedule
    // history) surfaces exactly which tasks were missed and had to be
    // caught up, without any new alert/polling path that could race other
    // running tasks. Read-only w.r.t. everything else in this function.
    if (lateCatchUpMs != null) {
      await recordTaskRun(task, agentName, 'fired_late')
      logger.warn(
        { task: task.name, agent: agentName, session, lateCatchUpMinutes: Math.round(lateCatchUpMs / 60000) },
        'Scheduled task fired via restart catch-up window -- missed its normal tick',
      )
    } else {
      await recordTaskRun(task, agentName, 'fired')
    }
    logger.info({ task: task.name, agent: agentName, session }, 'Scheduled task fired')
    const usageTenantId = taskTenantId(task)
    await inTaskTenant(usageTenantId, () => recordScheduledSkillUse(task.name, agentName, usageTenantId))

    // Register the injection in the post-fire timeout watchdog. The watchdog
    // polls the target pane on each tick and alerts if the session stays busy
    // past TASK_FIRE_TIMEOUT_MS. A new injection on the same key replaces the
    // previous entry (task re-fired before the prior one completed -- e.g. a
    // manual "run now" overlapping a cron tick; track the latest injection
    // because the agent is processing that one).
    const marker = task.type === 'heartbeat'
      ? `[Heartbeat: ${task.name}]`
      : `[Utemezett feladat: ${task.name}]`
    const inflightEntry: TaskInflightEntry = {
      typedPrompt: fullPrompt,
      promptMarker: marker,
      parkedSince,
      taskName: task.name,
      agentName,
      session,
      host,
      injectedAt: now,
      alerted: false,
      sawTurn: false,
      workingDir: agentName === MAIN_AGENT_ID ? PROJECT_ROOT : agentDir(agentName),
      configDir: agentName === MAIN_AGENT_ID ? undefined : (readAgentClaudeConfigDir(agentName) ?? undefined),
      timeoutMs: resolveStuckTimeoutMs(task),
      blackboardSnapshot: _bbSnapshot,
      tenantId: taskTenantId(task),
    }
    await trackInflight(inflightEntry)

    // For the give-up exits of the chain below: the retry row of a re-delivered cleared run gets its mark and its
    // first-fire time back (the row the exit has just inserted carries neither).
    const keepParkedMark = async (): Promise<void> => {
      if (parkedSince !== undefined) await queueParkedClearedRetry(task.name, agentName, parkedSince)
    }

    // Post-send verify: if the agent started a new turn during our chunk
    // stream, the Enter from sendPromptToSession might have landed while
    // the agent was thinking and Claude Code parked the bytes on the input
    // line. We want the prompt to run, not disappear -- so if the pane
    // still shows our marker below ❯ after a short wait, re-send Enter so
    // the submit sticks. We retry a couple of times before giving up.
    const resubmit = async (attempt: number, laneBusySkips = 0, paneWaits = 0): Promise<void> => {
      try {
        // TASKTAIL805: the whole probe+act step is one recover-mode critical
        // section on the pane's send lane. The resubmit timer escapes the
        // scheduler's own serialization (it is a detached setTimeout), so
        // without the lock it raced any delivery typing into the same pane:
        // its Enter could submit a half-typed foreign message, and its
        // clear+re-type could cut the head off an in-flight chunk stream while
        // the writer kept typing the tail (head lost, tail kept, re-type
        // duplicating the span -- the truncation+duplication observed twice).
        // The MEASUREMENT must be atomic with the action too: a pane sampled
        // outside the lock can change before the keystroke lands.
        const res = await withSessionSendLock(session, host, 'recover', async (): Promise<'done' | 'continue' | 'wait'> => {
          // Host-aware so a remote agent's post-send stuck-check + recovery
          // Enter hit the laptop session, not a (nonexistent) local one.
          const pane = capturePane(session, host)
          const own = isNewestInjection(session, host, inflightEntry.seq ?? 0) ? fullPrompt : undefined
          const unproven = own !== undefined ? unprovenParkedTail(pane, inflightEntry) : null
          if (unproven) {
            await dropUnprovenRun(inflightEntry, unproven)
            return 'done'
          }
          const stuck = isScheduledPromptStuck(pane, marker, own)
          const action = decideScheduledResubmitAction(attempt, stuck)
          if (action === 'none') return paneGivesNoVerdict(pane) ? 'wait' : 'done'
          if (action === 'giveup') {
            // A scrolled box gets no retry: whoever finds it can still send it by hand, and a queued retry would then
            // run the task a second time.
            if (pane != null && paneBoxScrolled(pane)) {
              await dropUnprovenRun(inflightEntry, 'scrolled-giveup')
              return 'done'
            }
            logger.warn({ task: task.name, session }, 'Scheduled prompt still stuck after Enter + re-inject retries -- giving up')
            // The prompt is parked (never submitted), yet attemptFireTask
            // already recorded the task 'fired' + stamped last_run_at
            // BEFORE this detached resubmit chain ran -- do NOT move that
            // write, it guards the CRON path against a double-fire while the
            // first injection is still resubmitting. Compensate instead: a
            // pending retry re-fires the task once the session frees
            // (isSessionReadyForPrompt gates it, so it never re-injects on
            // top of the still-parked prompt), and the age-threshold alert
            // names a long-stuck one. Without this a swallowed-Enter giveup
            // is a run-log row that says 'fired' for a task that never ran.
            await insertPendingTaskRetryIfNew(task.name, agentName, now, 'giveup')
            await keepParkedMark()
            return 'done'
          }
          if (action === 'reinject') {
            // The Enter is being swallowed persistently. Clear the parked prompt
            // and re-type it. clearStaleParkedInput verifies the box is empty
            // before returning true; if it can't clear (box changed under us, or
            // its cooldown fired), fall back to one more bare Enter. waitForIdle
            // is off because the box is 'typing', not idle -- the pre-flight gate
            // would otherwise burn its whole budget and time out every attempt.
            // lockMode 'held': we are already inside this pane's lane; taking
            // the lock again would deadlock the promise-chain mutex.
            if (await clearStaleParkedInput(session, host, { callerRetypes: true })) {
              await sendPromptToSession(session, fullPrompt, host, { waitForIdle: false })
              logger.info({ task: task.name, session, attempt }, 'Scheduled prompt re-injected after swallowed Enter')
            } else {
              sendEnterToSession(session, host)
            }
          } else {
            sendEnterToSession(session, host)
          }
          return 'continue'
        })
        if (!res.ran) {
          // Fail-closed skip: a delivery holds this pane's lane right now, so
          // both the stuck-measurement and any keystroke would hit someone
          // else's in-flight message. Re-try the SAME attempt once the lane
          // frees up; bounded so a wedged holder cannot chain timers forever.
          if (laneBusySkips >= RESUBMIT_LANE_BUSY_MAX_SKIPS) {
            logger.warn({ task: task.name, session, attempt }, 'Post-send resubmit gave up: pane send lane stayed busy past the skip budget')
            // Exiting here means NO measurement was ever taken: the prompt may
            // be parked and this chain will never look again. Same shape as
            // the 'giveup' action above, so it gets the same compensation --
            // otherwise the skip budget is a second silent-lost-task exit.
            await insertPendingTaskRetryIfNew(task.name, agentName, now, 'lane-busy')
            await keepParkedMark()
            return
          }
          logger.info({ task: task.name, session, attempt, laneBusySkips }, 'Post-send resubmit skipped: a delivery is in flight into this pane (fail-closed)')
          setTimeout(() => { void resubmit(attempt, laneBusySkips + 1, paneWaits) }, 3000)
          return
        }
        // 'done' only returns from the lock closure, so the chain has to end
        // here: without this every fired task keeps polling its pane every 3s
        // until restart, and a given-up one keeps re-queueing its retry.
        if (res.value === 'done') return
        if (res.value === 'wait') {
          // Out of budget: no re-queue. The prompt may well be the turn that is still running, and a retry
          // would run the task twice.
          if (paneWaits >= RESUBMIT_PANE_MAX_WAITS) {
            logger.info({ task: task.name, session, attempt }, 'Post-send resubmit stopped: the pane gave no verdict within the wait budget')
            return
          }
          setTimeout(() => { void resubmit(attempt, 0, paneWaits + 1) }, RESUBMIT_PANE_WAIT_MS)
          return
        }
        setTimeout(() => { void resubmit(attempt + 1, 0, paneWaits) }, 3000)
      } catch (err) {
        logger.warn({ err, task: task.name }, 'Post-send resubmit failed')
      }
    }
    setTimeout(() => { void resubmit(0) }, 2000)
    return 'fired'
  } catch (err) {
    logger.warn({ err, task: task.name }, 'Failed to fire scheduled task')
    await recordTaskRun(task, agentName, 'error')
    return 'error'
  }
}

// Injection priority within one tick: when several tasks are due in the same
// scan window, the order of attemptFireTask calls decides who gets the target
// session first -- and an injection takes seconds to a minute (readiness
// double-sample, waitForIdle gate, chunked typing, post-send verify), so the
// first task can push every later one well past its scheduled minute.
// listScheduledTasks() returns directory (alphabetical) order, which let a
// routine 30-min heartbeat outrank the operator-facing morning briefing every
// day (2026-07-20: alkuszoktatas-feedback-figyelo injected first at 07:30 and
// reggeli-napindito starved behind it). Rank: forceSend tasks (operator-marked
// must-deliver) first, plain tasks next, heartbeats (short-cadence, typically
// skipIfBusy) last. The sort is stable, so name order is kept within a rank.
export function taskInjectionRank(t: Pick<ScheduledTask, 'forceSend' | 'type'>): number {
  if (t.forceSend) return 0
  return t.type === 'heartbeat' ? 2 : 1
}

// Manual "Run now": fire a scheduled task immediately, bypassing the cron
// match + lastRun catch-up + skipIfBusy guards (the operator explicitly asked
// for it). Reuses attemptFireTask, so a stopped agent is auto-started and the
// prompt is queued for delivery exactly like a real cron fire. Returns a
// per-target summary string for the API/UI.
export async function runScheduledTaskNow(
  taskName: string,
  opts: { allowDisabled?: boolean; allowNotLive?: boolean } = {},
): Promise<{ ok: boolean; result?: string; error?: string; hint?: string }> {
  const task = (await listScheduledTasks()).find(t => t.name === taskName)
  if (!task) return { ok: false, error: 'not_found', hint: 'Schedule not found' }
  // allowDisabled: for on-demand-only tasks that are intentionally kept
  // enabled:false so the cron never fires them, but a guarded endpoint can
  // still trigger them (e.g. the post-rollback diagnosis, PR-D).
  if (!task.enabled && !opts.allowDisabled) return { ok: false, error: 'disabled', hint: 'Schedule is disabled' }
  // Review-gate: the route-level guard in
  // schedules.ts is the primary enforcement point for the API and already
  // decided whether this specific caller (human admin previewing a draft,
  // vs. anyone else) may bypass it -- allowNotLive carries that decision
  // through. This is the fail-closed backstop for any other caller.
  if (!isTaskLive(task) && !opts.allowNotLive) return { ok: false, error: 'not_live', hint: 'Schedule is not live -- an admin must activate it first' }

  // A disabled tenant runs nothing, command tasks and drafts included.
  if (await isTenantSuspended(taskTenantId(task))) return { ok: false, error: 'tenant_disabled', hint: 'The tenant of this schedule is disabled' }

  // Author check: a live task whose author is no longer allowed to write schedules, or cannot be looked up, does not
  // run on demand either, a human admin included (the way out is to take the task over). A draft previewed by a
  // human admin (allowNotLive) is not live and is not checked, as before. Command tasks are checked like the rest.
  if (task.enabled && isTaskLive(task)) {
    const verdict = await createAuthorChecker()(task)
    if (verdict !== 'ok') {
      if (authorGateMode() === 'enforce') {
        return {
          ok: false,
          error: verdict === 'unverifiable' ? 'author_unverifiable' : 'author_inactive',
          hint: verdict === 'unverifiable'
            ? 'The author of this schedule cannot be verified right now -- it does not run until the check works again'
            : 'The author of this schedule is no longer allowed to write schedules -- an admin has to take it over',
        }
      }
      await noteAuthorShadow(task, verdict)
    }
  }

  const now = Date.now()

  // type='command' tasks never go through an agent session: the cron loop runs
  // the shell command directly (runCommandTask). A manual run must do the same;
  // sending it down the session path below would type the (stale) prompt into
  // the target agent's pane, or park a pending retry when that pane is busy.
  if (task.type === 'command') {
    void runCommandTask(task, now)
    await recordScheduleLastRun(task, now, 'command')
    return { ok: true, result: 'command: started (outcome in store/command-task-health.json)' }
  }

  const targets = task.agent === 'all'
    ? [MAIN_AGENT_ID, ...listAgentNames().filter(a => isAgentRunning(a))]
    : [task.agent || MAIN_AGENT_ID]

  const summary: string[] = []
  for (const agentName of targets) {
    const result = await attemptFireTask(task, agentName, now)
    // A manual run ALWAYS wants delivery: an auto-started ('starting') or a
    // busy session both get a queued retry that lands once the session is
    // ready. We deliberately do NOT consult skipIfBusy here -- that flag trims
    // redundant cron ticks, but an explicit run-now must not be dropped.
    if (result === 'starting' || result === 'busy' || result === 'mcp-missing' || result === 'first-run' || result === 'refused') {
      const reason = result === 'mcp-missing' ? mcpMissingReason(task.name, agentName) : result
      await insertPendingTaskRetryIfNew(task.name, agentName, now, reason)
    }
    summary.push(`${agentName}: ${result}`)
  }
  return { ok: true, result: summary.join(', ') }
}

// One line about what the scheduler missed while it was down: which tasks it
// caught up, and which were too stale to be worth running. Logged once per
// tick that produced any such entry -- in normal operation that is never.
// Deliberately log-only, NOT a Telegram alert: the user does not want to be
// pinged about downtime/catch-up housekeeping. Same policy now covers the
// pending-retry and task-timeout alerts below (see sendPendingRetryAlert /
// sendTaskTimeoutAlert) -- only the task's own result notifications keep
// going through Telegram as before.
// The per-occurrence 'missed'/caught-up history is already recorded via
// appendTaskRun before this is called -- this is purely a human-readable
// summary line for the log/dashboard, not the source of truth.
function sendCatchUpSummary(
  caughtUp: Array<{ task: string; ageMs: number }>,
  stale: Array<{ task: string; ageMs: number }>,
  gapMs: number,
): void {
  const mins = (ms: number) => `${Math.round(ms / 60000)} perc`
  logger.info(
    {
      gapMinutes: Math.round(gapMs / 60000),
      caughtUp: caughtUp.map(e => ({ task: e.task, ageMinutes: Math.round(e.ageMs / 60000) })),
      stale: stale.map(e => ({ task: e.task, ageMinutes: Math.round(e.ageMs / 60000) })),
    },
    `catch-up summary: ${mins(gapMs)} gap, ${caughtUp.length} caught up, ${stale.length} stale (dashboard-only, no Telegram alert)`,
  )
}

// Dashboard-only, same policy as sendCatchUpSummary above: the user does not
// want to be pinged over Telegram about a scheduler-internal retry loop, only
// about things that need their attention. The stamp/claim and reason
// classification stay exactly as before; only the delivery channel changed.
async function sendPendingRetryAlert(view: PendingRetryView, nowMs: number): Promise<void> {
  // Stamp first. If another tick raced us, markPendingTaskRetryAlert
  // returns false (the WHERE alert_sent_at IS NULL guards it) and we
  // skip the log entirely -- one line per stuck occurrence, not one per tick.
  const claimed = await markPendingTaskRetryAlert(view.taskName, view.agentName, nowMs)
  if (!claimed) return

  const ageMinutes = Math.floor(view.ageMs / 60000)
  // A retry stuck on a dead required MCP names the server(s): the operator's
  // fix is restarting an MCP, not freeing up a busy session.
  const lastReason = baseRetryReason(view.lastReason)
  const mcpMissing = lastReason?.startsWith('mcp-missing')
    ? lastReason.slice('mcp-missing:'.length) || 'ismeretlen'
    : null
  // A first-run-gated session (fresh install: mappa-trust dialog / belépés-
  // választó) needs the operator to know the ACTUAL blocker: the fix is a
  // one-time login/consent on the agent session, not waiting for a busy
  // session to free up.
  const firstRunStuck = lastReason === 'first-run'
  const reason = mcpMissing ? `mcp-missing:${mcpMissing}` : firstRunStuck ? 'first-run' : 'pending-retry'
  logger.info(
    { task: view.taskName, agent: view.agentName, ageMinutes, reason },
    `pending-retry alert: "${view.taskName}" (${view.agentName}) ${ageMinutes} perce varakozik, ok: ${reason} (dashboard-only, no Telegram alert)`,
  )
}

// One-shot dashboard log when a fired task/heartbeat has been continuously
// busy past TASK_FIRE_TIMEOUT_MS. Dashboard-only, same policy as
// sendPendingRetryAlert/sendCatchUpSummary above.
async function sendTaskTimeoutAlert(entry: TaskInflightEntry, elapsedMs: number): Promise<void> {
  const ageMinutes = Math.floor(elapsedMs / 60000)
  // If there is an active kanban card OF THE TASK'S TENANT whose title matches the task name, move it
  // to 'waiting' so the board reflects the stuck state. No-op when no matching
  // card exists (the task was never on the board, or has already been archived).
  // An entry read back after a restart carries no tenant (it is not persisted): naming one for it would be a guess, and
  // the guess (the default tenant) could move a card of that tenant with the same title for a task of another tenant. So
  // such an entry moves no card, and the alert below goes out as for any other.
  const entryTenantId = entry.tenantId
  if (!entryTenantId) {
    logger.info({ task: entry.taskName, agent: entry.agentName }, 'task-timeout: no kanban card moved, the in-flight entry carries no tenant (restored after a restart)')
  } else {
    const movedCardId = await inTaskTenant(entryTenantId, () => markScheduledTaskKanbanWaiting(entry.taskName, entryTenantId))
    if (movedCardId) {
      logger.info({ task: entry.taskName, agent: entry.agentName, cardId: movedCardId }, 'task-timeout: matching kanban card moved to waiting')
    }
  }

  // Naming the threshold turns "possible hang" into something the operator can
  // judge: a long-running analysis task that legitimately needs more time is
  // then one config line away, instead of a recurring 3am mystery.
  const thresholdMinutes = Math.round(entry.timeoutMs / 60000)
  logger.info(
    { task: entry.taskName, agent: entry.agentName, ageMinutes, thresholdMinutes },
    `task-timeout alert: "${entry.taskName}" (${entry.agentName}) ${ageMinutes} perce fut, kuszob ${thresholdMinutes} perc (dashboard-only, no Telegram alert)`,
  )
}

// A clearing path removed parked text from a box and verified it empty (see parked-cleared.ts). If that text was the
// prompt of a tracked injection, the run never happened: queue it again, record it lost and take back the last-run
// stamp (only if no newer run has stamped since). Returns how many injections were re-queued.
export async function requeueClearedScheduledPrompt(session: string, host: string | null, clearedText: string): Promise<number> {
  let requeued = 0
  // An entry restored after a restart has no typed text: we cannot tell what was in the box, nothing is re-queued for it.
  const tracked = [...taskInflightMap].filter(([, e]) => e.session === session && e.host === host &&
    e.typedPrompt !== undefined && e.promptMarker !== undefined)
  // Only what proves the run never started: the whole prompt, or a part of it that names the task.
  const targets = tracked.filter(([, e]) => isClearedPrompt(clearedText, e.typedPrompt!, e.promptMarker!))
  if (targets.length === 0) {
    // A bare end (the by-reference tasks all close with the same words): the newest run it fits is recorded lost.
    const newest = tracked.filter(([, e]) => isTypedTail(clearedText, e.typedPrompt!))
      .sort(([, a], [, b]) => (b.seq ?? 0) - (a.seq ?? 0))[0]
    if (newest) await dropUnprovenRun(newest[1], 'cleared-tail')
  }
  for (const [key, entry] of targets) {
    // Claim first: the watchdog sweep must not judge this entry while the writes below are in flight.
    taskInflightMap.delete(key)
    try {
      await queueParkedClearedRetry(entry.taskName, entry.agentName, entry.parkedSince ?? entry.injectedAt)
    } catch (err) {
      taskInflightMap.set(key, entry)
      throw err
    }
    logger.warn(
      { task: entry.taskName, agent: entry.agentName, session },
      'Scheduled prompt cleared out of the input box unsent -- recording as lost and re-queueing',
    )
    const tenantId = entry.tenantId ?? DEFAULT_TASK_TENANT
    await inTaskTenant(tenantId, () => appendTaskRun(entry.taskName, entry.agentName, 'lost', tenantId))
    await inTaskTenant(tenantId, () => clearScheduleLastRunIfMatches(entry.taskName, entry.injectedAt))
    await persistInflightRemove(key)
    requeued++
  }
  return requeued
}
setParkedClearedHandler((session, host, clearedText) =>
  runAs.system('schedule-runner', () => requeueClearedScheduledPrompt(session, host, clearedText)))

// A cleared run that waited past its limit is given up: recorded lost, with a dashboard alert (log and audit row, no
// Telegram: the same channel as the other scheduler alerts).
async function expireParkedRetry(task: ScheduledTask, agentName: string, ageMs: number): Promise<void> {
  if (!await deletePendingTaskRetry(task.name, agentName)) return
  await recordTaskRun(task, agentName, 'lost')
  const ageMinutes = Math.floor(ageMs / 60_000)
  logger.warn(
    { task: task.name, agent: agentName, ageMinutes },
    'lost-run alert: the run was cleared unsent and could not be re-delivered within its age limit, not running it late',
  )
  try {
    await writeAgentAuditLog({ agent_id: 'scheduler', entity: 'schedule', action: 'parked_retry_expired',
      entity_id: task.name, detail: { task: task.name, agent: agentName, ageMinutes } })
  } catch { /* audit failure must not block the tick */ }
}

// Post-fire timeout watchdog sweep, one pass. Exported so the decisions (clear / alert / lost, and the restored
// variant of lost) can be tested against the real map without driving the whole tick.
export async function sweepInflightTasks(now: number): Promise<void> {
  // Post-fire timeout watchdog sweep: check every tracked in-flight injection
  // to see if the target session is still busy. If so past TASK_FIRE_TIMEOUT_MS,
  // send a one-shot alert. Clear entries when the session goes idle (task done)
  // or the maximum tracking age is reached.
  for (const [key, entry] of taskInflightMap) {
    const pane = capturePane(entry.session, entry.host)
    const state = pane != null ? detectPaneState(pane) : null
    // Record evidence that the injection actually started a turn. 'busy' is
    // the direct observation; the transcript mtime covers the task that ran
    // and finished entirely between two sweeps, which no pane sample would
    // ever catch. Deliberately NOT set on 'typing': that state means our
    // prompt is parked UNSENT in the input box, which the resubmit loop owns
    // -- counting it as a turn would re-open the silent-loss hole from the
    // other side.
    // The flags are mirrored to the durable copy when they change on an entry that stays tracked.
    let flagsChanged = false
    if (!entry.sawTurn) {
      if (state === 'busy') {
        entry.sawTurn = true
        flagsChanged = true
      } else {
        const mtime = readTranscriptMtimeFromProjectDir(entry.workingDir, entry.configDir)
        if (mtime != null && mtime > entry.injectedAt) {
          entry.sawTurn = true
          flagsChanged = true
        }
      }
    }
    const decision = decideTaskTimeout(entry, state, now, {
      graceMs: TASK_FIRE_GRACE_MS,
      timeoutMs: entry.timeoutMs,
      maxTrackMs: TASK_FIRE_MAX_TRACK_MS,
    })
    if (decision === 'clear') {
      await applyBlackboardDone(entry)
      taskInflightMap.delete(key)
      await persistInflightRemove(key)
    } else if (decision === 'alert') {
      await sendTaskTimeoutAlert(entry, now - entry.injectedAt)
      entry.alerted = true
      flagsChanged = true
    } else if (decision === 'lost' && entry.restored) {
      // An entry read back after a restart: its injection may have been delivered and finished while the
      // dashboard was down, and the transcript evidence above did not show it. Re-queueing it here could run a
      // task twice (an email sender, a report), which is worse than reporting the uncertainty. So: no 'lost'
      // run record, no lastRun reset, no retry row. Drop the entry and leave an audit trail.
      logger.warn(
        { task: entry.taskName, agent: entry.agentName, elapsedMs: now - entry.injectedAt },
        'Restored scheduled injection has no evidence of a turn -- cleared without re-queueing (outcome unverified)',
      )
      try {
        await writeAgentAuditLog({
          agent_id: 'scheduler',
          entity: 'schedule',
          action: 'inflight_restored_unverified',
          entity_id: entry.taskName,
          detail: { task: entry.taskName, agent: entry.agentName, injectedAt: entry.injectedAt },
        })
      } catch { /* audit failure must not block the tick */ }
      taskInflightMap.delete(key)
      await persistInflightRemove(key)
    } else if (decision === 'lost') {
      // The prompt was typed into a session that never acted on it. Undo the
      // success bookkeeping: overwrite the run record and drop the lastRun
      // stamp so the occurrence is no longer considered served, then queue
      // the redelivery. The retry queue is the right owner from here -- it
      // already refuses to inject into a session that is not ready and keeps
      // the row (with its aged-retry alert) until the session is rescued.
      logger.warn(
        { task: entry.taskName, agent: entry.agentName, session: entry.session, elapsedMs: now - entry.injectedAt },
        'Scheduled injection never started a turn (session accepted the keystrokes but stayed idle) -- recording as lost and re-queueing',
      )
      // Both writes belong to the one task of the entry: the tenant it was fired under rides on the entry (a restored entry
      // never gets here, the branch above drops it). Two short blocks, the retry insert and the in-flight store stay outside.
      const lostTenantId = entry.tenantId ?? DEFAULT_TASK_TENANT
      await inTaskTenant(lostTenantId, () => appendTaskRun(entry.taskName, entry.agentName, 'lost', lostTenantId))
      await inTaskTenant(lostTenantId, () => clearScheduleLastRunIfMatches(entry.taskName, entry.injectedAt))
      await insertPendingTaskRetryIfNew(entry.taskName, entry.agentName, now, 'lost-injection')
      // A re-delivered cleared run that is lost again keeps its mark and its first-fire time.
      if (entry.parkedSince !== undefined) await queueParkedClearedRetry(entry.taskName, entry.agentName, entry.parkedSince)
      taskInflightMap.delete(key)
      await persistInflightRemove(key)
    }
    // 'hold' and 'alert' keep the entry tracked: mirror a flag change (at most two writes per task).
    if (flagsChanged && (decision === 'hold' || decision === 'alert')) {
      await persistInflightFlags(key, { alerted: entry.alerted, sawTurn: entry.sawTurn })
    }
  }
}

// Tick interval for the schedule runner. 15 s gives 4x faster inter-agent
// message delivery and scheduled-task triggering; each tick is a cheap
// SELECT so the load is negligible.
export const SCHEDULE_TICK_MS = 15_000

// Read the durable in-flight mirror back into the map, once, at runner start and BEFORE the first tick (the system
// config cache is loaded by initDatabase(), which runs before startWebServer starts the runner). Every entry is
// validated against what the runner would derive today (see schedule-inflight-store.ts); a value that does not fit
// is dropped with a warning, never thrown. Restored entries carry `restored: true` so the sweep never re-queues one
// as 'lost' (that could run the task twice). Returns the number of entries restored.
export function restoreInflightFromStore(now: number = Date.now()): number {
  let raw: string | undefined
  try {
    raw = getSystemConfig(SCHEDULED_INFLIGHT_KEY)?.value
  } catch (err) {
    logger.warn({ err }, 'schedule-runner: could not read the persisted in-flight entries')
    return 0
  }
  if (raw === undefined) return 0
  const known = new Set<string>([MAIN_AGENT_ID, ...listAgentNames()])
  const result = parseStoredInflight(raw, {
    now,
    maxTrackMs: TASK_FIRE_MAX_TRACK_MS,
    isKnownAgent: (name) => (name === MAIN_AGENT_ID || sanitizeAgentName(name) === name) && known.has(name),
    sessionFor: (name) => resolveTaskTarget({ targetSession: undefined }, name).session,
    hostFor: (name) => resolveTaskTarget({ targetSession: undefined }, name).host,
  })
  if (result.corrupt) logger.warn('schedule-runner: persisted in-flight value is not a JSON object -- discarded')
  for (const d of result.dropped) {
    logger.warn({ key: d.key, reason: d.reason }, 'schedule-runner: persisted in-flight entry dropped (does not validate)')
  }
  let restored = 0
  for (const [key, e] of result.entries) {
    if (taskInflightMap.has(key)) continue
    taskInflightMap.set(key, {
      ...e,
      // Re-derived, never stored: a config edit between the restart and now is honoured.
      workingDir: e.agentName === MAIN_AGENT_ID ? PROJECT_ROOT : agentDir(e.agentName),
      configDir: e.agentName === MAIN_AGENT_ID ? undefined : (readAgentClaudeConfigDir(e.agentName) ?? undefined),
      restored: true,
    })
    restored++
  }
  if (restored > 0) logger.info({ restored }, 'schedule-runner: resumed tracking of in-flight scheduled injections after restart')
  // Rewrite / delete the stored value when it carried something invalid (fire and forget: it never throws).
  // The restore runs at the start of the runner, outside any context; the write must be allowed under row-level security.
  void runAs.system('schedule-runner', () => persistInflightCleanup(result))
  return restored
}

// Read-only view of the tracked entries (tests and diagnostics); mutating the copies changes nothing.
export function listInflightEntries(): TaskInflightEntry[] {
  return [...taskInflightMap.values()].map((e) => ({ ...e }))
}

export function startScheduleRunner(): NodeJS.Timeout {
  // Resume tracking of injections that were in flight when the previous process stopped. Before the first tick.
  restoreInflightFromStore()

  // Last-run times now live in schedules.last_run_at (migration 0057) and are
  // loaded per-task as part of the normal listScheduledTasks() DB read below,
  // so there is nothing to reload here any more.
  // Reload the size-guard's per-task-per-day notice stamps so a
  // same-day restart does not repeat a WARN/ALERT already sent.
  loadSizeGuardState()

  // Surface the effective cron timezone at startup. A silent UTC fallback (no
  // SCHEDULER_TZ/TZ in the env) shifts every fixed-time cron off its intended
  // minute so daily tasks never fire while interval tasks still do -- a partial
  // outage that is otherwise invisible until someone notices the missing
  // briefing (2026-07-13..15). Logging the source turns it into a grep-able
  // signal; the warn fires only on the actively-dangerous UTC-by-default case.
  const { tz: cronTz, source: cronTzSource } = effectiveCronTz()
  logger.info({ cronTz, cronTzSource }, 'schedule-runner: cron timezone in effect')
  if (cronTzSource === 'system-default' && cronTz === 'UTC') {
    logger.warn(
      { cronTz },
      'schedule-runner: cron timezone fell back to UTC (no SCHEDULER_TZ/TZ set) -- ' +
        'fixed-time crons like "30 7 * * *" match at UTC wall-clock, not the operator zone, ' +
        'so daily tasks may silently never fire while interval tasks still do. Set SCHEDULER_TZ or TZ.',
    )
  }
  // A configured-but-unparseable zone is the failure mode BELOW the one above:
  // cron-parser throws on every expression, the throw is caught as "not due",
  // and the outage is total and silent rather than partial. config.ts already
  // dropped back to the process zone so the scheduler keeps running -- say so
  // loudly, with the rejected value, because nothing else in the system will.
  if (APP_TZ_INVALID) {
    logger.warn(
      { rejectedTz: APP_TZ_INVALID, cronTz },
      'schedule-runner: SCHEDULER_TZ is not a usable timezone (the value is in rejectedTz) -- ' +
        'ignored, scheduling on the zone in cronTz instead. Fix the value (e.g. "Europe/Budapest") ' +
        'and restart, or every fixed-time cron runs on the wrong wall clock.',
    )
  }

  // Start of the window the next tick will scan. Seeded from the liveness stamp
  // the previous run left behind, so the first tick after a (re)start scans the
  // ACTUAL downtime instead of a flat 30 min (capped, see computeCatchUpStart);
  // thereafter each tick advances it to its own `now`, so the scan windows are
  // contiguous and non-overlapping -- see cronDueBetween.
  const persistedTickMs = loadLastTickMs()
  let lastCheckMs = computeCatchUpStart(persistedTickMs, Date.now())
  const startupGapMs = Date.now() - lastCheckMs
  if (persistedTickMs != null && startupGapMs > SCHEDULE_COLD_START_CATCHUP_MS) {
    logger.warn(
      { downtimeMinutes: Math.round(startupGapMs / 60000), cappedAtHours: SCHEDULE_MAX_CATCHUP_MS / 3_600_000 },
      'schedule-runner: scheduler was down longer than a tick -- scanning the downtime window for missed occurrences',
    )
  }
  // The window the FIRST tick scans, so that tick can report its catch-ups as
  // downtime recovery. Zeroed after the first tick; later gaps (a dropped tick)
  // are reported against the tick interval instead.
  let pendingStartupGapMs = persistedTickMs != null ? startupGapMs : 0
  let lastPersistedTickMs = 0
  let lastPrunedRunsMs = 0
  let lastConfigSyncMs = 0

  let tickRunning = false
  async function runCheck() {
    // Re-entrancy guard: runCheck is now async (it awaits the tmux-driving
    // sends), and setInterval fires on a fixed cadence regardless of whether the
    // previous invocation has resolved. Without this guard two ticks could
    // overlap and double-fire a task (or double-advance lastCheckMs). Skip a
    // tick that lands while the prior one is still in flight; the next tick's
    // scan window is contiguous so nothing is missed.
    if (tickRunning) {
      logger.debug('schedule-runner: previous tick still running, skipping this tick')
      return
    }
    tickRunning = true
    try {
    const tasks = await listScheduledTasks()
    const now = Date.now()
    // The author check: one checker (one lookup per author) and one mode read per tick, shared by the retry
    // loop and the fire loop below.
    const authorCheck = createAuthorChecker()
    const authorMode = authorGateMode()
    // Scan the real interval elapsed since the previous tick (30 min on the
    // first tick), not a fixed 60s window -- a late/dropped tick must not let a
    // sparse daily cron's single occurrence slip through a gap unscanned (#621).
    const fromMs = lastCheckMs
    // Catch-up bookkeeping for this tick's one-line report (see below). Empty
    // on every normal tick, so the operator only ever hears about real gaps.
    const caughtUpThisTick: Array<{ task: string; ageMs: number }> = []
    const staleThisTick: Array<{ task: string; ageMs: number }> = []

    // Watchdog pass over the tracked in-flight injections (see sweepInflightTasks).
    await sweepInflightTasks(now)

    // Retry tasks that were busy-skipped on earlier ticks (persisted in
    // pending_task_retries so they survive dashboard restart). Each occurrence
    // is scanned by exactly one tick's (fromMs, now] window, so once the noon
    // occurrence's window has passed a busy-at-noon task would never run that
    // day without this queue. We NEVER abandon -- the operator can cancel from
    // the UI if a retry has become obsolete.
    const pendingRows = await listPendingTaskRetries()
    const pendingKeys = new Set<string>()
    for (const row of pendingRows) {
      // Locate the task definition. If it was deleted meanwhile, drop the
      // retry silently -- nothing to fire.
      const taskDef = tasks.find(t => t.name === row.task_name)
      if (!taskDef) {
        await deletePendingTaskRetry(row.task_name, row.agent_name)
        continue
      }
      // Honor the operator's disable action: if the task was toggled off
      // while the retry sat in the queue, drop the retry so a long-stuck
      // task doesn't surprise-fire the moment the session frees up.
      if (!taskDef.enabled || !isTaskLive(taskDef)) {
        try {
          await writeAgentAuditLog({ agent_id: 'scheduler', entity: 'schedule', action: 'skip_not_live',
            entity_id: row.task_name, detail: { reason: 'retry_dropped', cause: !taskDef.enabled ? 'disabled' : 'not_live' } })
        } catch { /* audit failure must not block the tick */ }
        await deletePendingTaskRetry(row.task_name, row.agent_name)
        continue
      }
      // A retry queued before its tenant was disabled is dropped, whatever the task type.
      if (await isTenantSuspended(taskTenantId(taskDef))) {
        try {
          await writeAgentAuditLog({ agent_id: 'scheduler', entity: 'schedule', action: 'skip_tenant_mismatch',
            entity_id: row.task_name, detail: { reason: 'retry_dropped', cause: 'tenant_disabled' } })
        } catch { /* audit failure must not block the tick */ }
        await deletePendingTaskRetry(row.task_name, row.agent_name)
        continue
      }
      // A retry of a task whose author has since been blocked is dropped too (it would otherwise inject the
      // moment the session frees up): the way back is the author check passing and the next occurrence.
      const retryAuthor = await authorCheck(taskDef)
      if (retryAuthor !== 'ok') {
        if (authorMode === 'enforce') {
          try {
            await writeAgentAuditLog({ agent_id: 'scheduler', entity: 'schedule', action: 'skip_not_live',
              entity_id: row.task_name, detail: { reason: 'retry_dropped', cause: retryAuthor === 'unverifiable' ? 'author_unverifiable' : 'author_inactive' } })
          } catch { /* audit failure must not block the tick */ }
          await deletePendingTaskRetry(row.task_name, row.agent_name)
          continue
        }
        await noteAuthorShadow(taskDef, retryAuthor)
      }

      // A run whose prompt was cleared unsent has an upper age limit (see PARKED_RETRY_MAX_AGE_MS). Checked before
      // the key is registered, so an occurrence that is due in this very tick still fires from the cron loop.
      if (isParkedClearedReason(row.last_reason) && now - row.first_attempt > PARKED_RETRY_MAX_AGE_MS) {
        await expireParkedRetry(taskDef, row.agent_name, now - row.first_attempt)
        continue
      }

      // Register the key only once we know the retry is live, so the cron
      // loop below doesn't treat a dead row as a reason to skip.
      const key = `${row.task_name}@${row.agent_name}`
      pendingKeys.add(key)

      // Re-run pre-check on retry: state may have changed since the task
      // was first scheduled (e.g. kanban cards already processed).
      const retryPc = await runPreCheck(taskDef)
      if (retryPc.skip) {
        await deletePendingTaskRetry(row.task_name, row.agent_name)
        await recordTaskRun(taskDef, row.agent_name, 'skipped')
        continue
      }

      const view = toPendingRetryView(row, now)
      const parkedSince = isParkedClearedReason(row.last_reason) ? row.first_attempt : undefined
      const result = await attemptFireTask(taskDef, row.agent_name, now, retryPc.prefix, undefined, parkedSince)
      if (result === 'fired') {
        await deletePendingTaskRetry(row.task_name, row.agent_name)
        continue
      }
      // 'missing' used to DELETE the retry row here -- a silent abandonment
      // that contradicts the never-abandon policy above. The one real-world
      // window where it bites: the target session vanishes during a main-agent
      // restart, auto-start fails once, and a queued daily task (e.g. a
      // morning briefing, 2026-07-13) is dropped with only a debug log. Keep
      // the row instead; the alertDue path below surfaces a long-stuck one to
      // the operator, and the run-log records the state.
      if (result === 'missing' && baseRetryReason(row.last_reason) !== 'missing') {
        // Log the TRANSITION into missing only (a stuck-missing task would
        // otherwise write a row per 60s tick); the pending row itself keeps
        // the live state.
        await recordTaskRun(taskDef, row.agent_name, 'missing-retrying')
      }
      // Still busy or errored: refresh the retry row and alert ONCE if
      // the age crossed the threshold. `updatePendingTaskRetry` returns
      // false when the row has been cancelled between load and now --
      // in that case, do not re-insert (the operator's cancel wins) and
      // do not alert.
      const reason = result === 'mcp-missing' ? mcpMissingReason(row.task_name, row.agent_name) : result
      const stillPresent = await updatePendingTaskRetry(row.task_name, row.agent_name, now, reason)
      if (stillPresent && view.alertDue) await sendPendingRetryAlert(view, now)

      // SCHEDPARK814 stale-parked-input janitor. A 'busy' verdict that keeps
      // repeating past the threshold is the one case worth a second look: the
      // pane may not be working at all, just holding an unsubmitted line that
      // pins isSessionReadyForPrompt false forever (see the constant's note).
      // Only 'busy' qualifies -- 'starting', 'missing', 'first-run' and
      // 'mcp-missing' each have their own owner, and none of them is fixed by
      // emptying the input box. clearStaleParkedInput does the identifying and
      // refuses anything that is genuinely mid-turn; if it clears, the next
      // tick's retry delivers on its own.
      if (stillPresent && result === 'busy' && view.ageMs > SCHEDULE_JANITOR_PARKED_MIN_AGE_MS) {
        const { session, host } = resolveTaskTarget(taskDef, row.agent_name)
        if (await clearStaleParkedInput(session, host)) {
          logger.warn(
            { task: row.task_name, agent: row.agent_name, session, waitingMs: view.ageMs, attempts: row.attempt_count },
            'schedule-runner: cleared stale parked input on a long-deferred retry target; delivery resumes next tick',
          )
        }
      }
    }

    // Fire in injection-priority order, not directory order: with several
    // tasks due in one window, each injection delays the next by seconds to a
    // minute, so forceSend/task entries must reach the session before the
    // routine heartbeats (see taskInjectionRank). listScheduledTasks() builds
    // a fresh array every tick, so the in-place sort leaks nowhere.
    tasks.sort((a, b) => taskInjectionRank(a) - taskInjectionRank(b))

    // A runnable task whose (tenant, agent) pair no longer holds is not fired: the
    // tenant-context hook would bind nothing for it and the agent would run it with
    // the tenant's skills locked out, unseen. A command task runs no agent, so the
    // pair means nothing to it; a disabled tenant holds it all the same.
    const pairOrphan = createPairOrphanChecker()
    const suspendedTenants = new Map<string, boolean>()
    // (decided in a loop: a filter callback cannot be async, a Promise is truthy and would mark every task)
    const tenantMismatch = new Set<string>()
    for (const t of tasks) {
      if (!t.enabled || !isTaskLive(t)) continue
      const tenant = taskTenantId(t)
      let suspended = suspendedTenants.get(tenant)
      if (suspended === undefined) suspendedTenants.set(tenant, suspended = await isTenantSuspended(tenant))
      if (suspended || (t.type !== 'command' && await pairOrphan(t.tenantId, t.agent))) tenantMismatch.add(t.name)
    }

    // The author verdict of every enabled, live task (any type, command included): the tasks the author check blocks
    // in enforce mode. In shadow mode the verdict is only noted and the map stays empty, so nothing is held.
    const authorBlocked = new Map<string, AuthorBlock>()
    for (const t of tasks) {
      if (!t.enabled || !isTaskLive(t)) continue
      const verdict = await authorCheck(t)
      if (verdict === 'ok') continue
      if (authorMode === 'enforce') authorBlocked.set(t.name, verdict)
      else await noteAuthorShadow(t, verdict)
    }
    // a task that passes again is forgotten, so its next break notifies again
    for (const name of [...authorBlockedAlerted]) if (!authorBlocked.has(name)) authorBlockedAlerted.delete(name)

    // Skip ledger: a due occurrence of a task that is held back (not live, or
    // part of a mass disable) leaves a task_runs row instead of vanishing with
    // the tick window, and a mass skip alerts once. Must never break the tick.
    try {
      let dbRunnable: string[] = []
      if (!skipBaselineSeeded) {
        skipBaselineSeeded = true
        // a failed read leaves the tracker without a baseline, as the sync version did
        try { dbRunnable = await listDbRunnableTaskNames() }
        catch (err) { logger.warn({ err }, 'schedule-runner: skip ledger baseline read failed (no baseline)') }
      }
      const skipScan = skipTracker.scan(tasks, fromMs, now, {
        cronPrevOccurrence: (schedule, from, to) => cronPrevOccurrence(schedule, from, to),
        targets: t => t.agent === 'all'
          ? [MAIN_AGENT_ID, ...listAgentNames().filter(a => isAgentRunning(a))]
          : [t.agent || MAIN_AGENT_ID],
        // the ledger dependency is synchronous: the write runs behind the scan and its failure is only logged
        appendTaskRun: (name, agent, status, task) => {
          recordTaskRun(task, agent, status).catch((err: unknown) => logger.warn({ err, name }, 'schedule-runner: skip ledger row not written'))
        },
        dbRunnable: () => dbRunnable,
        tenantMismatch: t => tenantMismatch.has(t.name),
        authorBlocked: t => authorBlocked.get(t.name) ?? null,
      })
      if (skipScan.alert) await sendMassSkipAlert(skipScan.massHeld, tasks.length)
    } catch (err) {
      logger.warn({ err }, 'schedule-runner: skip ledger failed (tick continues)')
    }

    // task-config.json is a mirror of the DB row, never the other way round: pull
    // a drifted `enabled` back to the DB value (startup, then hourly).
    if (now - lastConfigSyncMs >= CONFIG_ENABLED_SYNC_INTERVAL_MS) {
      lastConfigSyncMs = now
      try {
        const fixed = await syncTaskConfigEnabledFromDb()
        if (fixed.length) logger.warn({ fixed }, 'schedule-runner: task-config.json enabled had drifted from the DB -- rewritten from the DB')
      } catch (err) {
        logger.warn({ err }, 'schedule-runner: task-config enabled sync failed')
      }
    }

    // One read per tick, shared by every task the loop considers: the whole
    // fleet draws on ONE subscription quota pool, so the gate below asks the
    // same snapshot about all of them.
    const quotaSnapshot = readQuotaSnapshot()

    for (const task of tasks) {
      if (!task.enabled || !isTaskLive(task)) {
        if (shouldAlertNotLive(notLiveAlerted, task.name)) {
          try {
            await writeAgentAuditLog({ agent_id: 'scheduler', entity: 'schedule', action: 'skip_not_live',
              entity_id: task.name, detail: { reason: !task.enabled ? 'disabled' : 'not_live' } })
          } catch { /* audit failure must not block the tick */ }
        }
        continue
      }
      if (tenantMismatch.has(task.name)) {
        // The ledger above already recorded the due occurrence; tell the operator once.
        if (shouldAlertTenantMismatch(tenantMismatchAlerted, tenantMismatch, task.name)) await sendTenantMismatchAlert(task)
        continue
      }
      const authorVerdict = authorBlocked.get(task.name)
      if (authorVerdict) {
        // Same as above: the ledger recorded the occurrence, the operator hears once. lastRunAt is not stamped, so
        // the task is neither treated as run nor replayed later: the next occurrence after the author is fine runs.
        if (!authorBlockedAlerted.has(task.name)) {
          authorBlockedAlerted.add(task.name)
          await sendAuthorBlockedAlert(task, authorVerdict)
        }
        continue
      }
      const occurrenceMs = cronPrevOccurrence(task.schedule, fromMs, now)
      if (occurrenceMs == null) continue

      // Prevent double-firing across a restart: skip if the task already ran at
      // or after the start of this scan window (its occurrence is already
      // recorded, so re-scanning the catch-up window must not fire it again).
      const lastRun = task.lastRunAt || 0
      if (lastRun >= fromMs) continue

      // How late is this occurrence, and is it still worth running? An
      // occurrence the owning tick never scanned (process down, dropped tick)
      // is executed as a catch-up while it is still useful, and recorded as
      // 'missed' + reported once it is not -- the previous code fired anything
      // inside the flat window regardless of age and dropped everything older
      // without a word. Age is measured from the tick's own `now`, captured
      // before any injection, so a slow tick cannot inflate it.
      const ageMs = now - occurrenceMs
      const decision = decideCatchUp(task, ageMs)
      if (decision === 'stale') {
        logger.warn(
          { task: task.name, ageMinutes: Math.round(ageMs / 60000), maxAgeMinutes: catchUpMaxAgeMs(task) / 60000 },
          'Scheduled occurrence missed while the scheduler was down and is too stale to catch up -- recording as missed',
        )
        staleThisTick.push({ task: task.name, ageMs })
        const missedTargets = task.agent === 'all'
          ? [MAIN_AGENT_ID, ...listAgentNames().filter(a => isAgentRunning(a))]
          : [task.agent || MAIN_AGENT_ID]
        for (const agentName of missedTargets) await recordTaskRun(task, agentName, 'missed')
        continue
      }
      const lateCatchUpMs = decision === 'catch-up' ? ageMs : undefined
      if (lateCatchUpMs != null) caughtUpThisTick.push({ task: task.name, ageMs })

      // type='command' tasks run a raw shell command directly -- no LLM, no
      // tmux, no target agent. They self-manage failure streaks + Telegram
      // alerts. Record the run time like a fired task so the catch-up window
      // does not double-run them on a dashboard restart.
      if (task.type === 'command') {
        void runCommandTask(task, now)
        await recordScheduleLastRun(task, now, 'command')
        continue
      }

      let targetAgents: string[]

      if (task.agent === 'all') {
        // Broadcast to all running agents + main
        const running = listAgentNames().filter(a => isAgentRunning(a))
        targetAgents = [MAIN_AGENT_ID, ...running]
      } else {
        targetAgents = [task.agent || MAIN_AGENT_ID]
      }

      // Quota gate. Every heartbeat across the fleet spends from the same
      // subscription pool as the owner's own turns, so a routine background
      // check must not burn the tail of a window minutes before real work
      // needs it. Only background work is ever held back, and only on fresh
      // authoritative evidence -- an unknown quota state runs (quota-gate.ts).
      // A held-back occurrence is recorded like a pre-check skip: the tick is
      // marked as run so the catch-up window does not fire it later, and the
      // next scheduled occurrence is evaluated on its own merits.
      const quota = decideQuotaAction({
        snapshot: quotaSnapshot,
        nowMs: now,
        workClass: quotaWorkClass(task),
      })
      if (quota.action === 'defer') {
        logger.info(
          { task: task.name, reason: quota.reason, pressure: quota.pressure },
          'Quota gate: holding back a background task until the window recovers',
        )
        await recordScheduleLastRun(task, now, 'skipped_quota')
        for (const agentName of targetAgents) await recordTaskRun(task, agentName, 'skipped')
        continue
      }

      // Run pre-check once per task (not per agent) since it queries shared
      // state (DB, filesystem) that does not vary by target agent.
      const cronPc = await runPreCheck(task)
      if (cronPc.skip) {
        await recordScheduleLastRun(task, now, 'skipped_precheck')
        for (const agentName of targetAgents) {
          await recordTaskRun(task, agentName, 'skipped')
        }
        continue
      }

      for (const agentName of targetAgents) {
        const key = `${task.name}@${agentName}`
        // If already queued for retry from an earlier tick, leave it to
        // the retry handler -- don't re-queue or double-fire.
        if (pendingKeys.has(key)) continue
        const result = await attemptFireTask(task, agentName, now, cronPc.prefix, lateCatchUpMs)
        if (result === 'starting') {
          // Agent was auto-started this tick. ALWAYS enqueue the retry that
          // delivers the prompt once the session is ready -- skipIfBusy must
          // NOT drop it (that flag is for genuinely-busy short-cadence tasks;
          // here we deliberately woke the agent for its scheduled run). The
          // pending-retry loop then sends as soon as Claude has booted.
          await insertPendingTaskRetryIfNew(task.name, agentName, now, 'starting')
        } else if (result === 'busy') {
          // A forceSend task only ever reports 'busy' from the context-
          // saturation deferral inside attemptFireTask -- every other busy
          // state is bypassed. Dropping that on skipIfBusy would turn the
          // deferral into a silent loss, so forceSend is exempt from the
          // skip and always queues the retry.
          if (task.skipIfBusy && !task.forceSend) {
            // Opt-in skip for short-cadence tasks (e.g. 30-min heartbeats):
            // a single missed tick is harmless because the next one is
            // already on the way, and queueing them produces spurious
            // "60 perce varakozik" Telegram alerts whenever the operator
            // is having an active conversation in the channels session.
            // Daily/weekly schedules keep skipIfBusy=false so the queue
            // + alert path catches a long-running busy state.
            logger.info({ task: task.name, agent: agentName }, 'Schedule busy, skipIfBusy=true: dropping tick silently')
            await recordTaskRun(task, agentName, 'skipped')
            continue
          }
          // First encounter -- insert a new pending row. If somehow a
          // row already exists (race with a just-cancelled retry), do
          // nothing so the cancel wins the tiebreak.
          await insertPendingTaskRetryIfNew(task.name, agentName, now, 'busy')
        } else if (result === 'mcp-missing') {
          // Deliberately NOT honoring skipIfBusy here: dropping a tick because
          // a required MCP is dead would be exactly the silent starvation this
          // pre-check exists to eliminate. The retry row keeps the task alive
          // until the server returns, and the alert names the dead server.
          await insertPendingTaskRetryIfNew(task.name, agentName, now, mcpMissingReason(task.name, agentName))
        } else if (result === 'refused') {
          // Exempt from skipIfBusy like 'first-run': the pane refused the text (external imports dialog), it does
          // not free up by itself between ticks, so dropping the tick would be a silent loss. The retry row keeps
          // the task alive and the aged alert names the state.
          await insertPendingTaskRetryIfNew(task.name, agentName, now, 'refused')
        } else if (result === 'first-run') {
          // Also exempt from skipIfBusy: a session parked on a first-run
          // dialog (fresh install) never frees up between ticks the way a
          // busy one does, so dropping ticks would starve the task with no
          // trace. The retry row keeps it alive and the aged alert names the
          // actual blocker instead of a generic "busy".
          await insertPendingTaskRetryIfNew(task.name, agentName, now, 'first-run')
        }
      }
    }

    // Tell the operator, in one line, what the gap cost. Only fires when this
    // tick actually caught something up or declared something too stale, which
    // in steady state is never.
    if (caughtUpThisTick.length || staleThisTick.length) {
      sendCatchUpSummary(caughtUpThisTick, staleThisTick, pendingStartupGapMs || (now - fromMs))
    }
    pendingStartupGapMs = 0

    // Advance the scan window so the next tick starts exactly where this one
    // ended. Unconditional (even on busy-skip/error, which the pending-retry
    // queue owns) so the windows stay contiguous and no occurrence is scanned
    // twice or skipped.
    lastCheckMs = now
    // Liveness stamp for the NEXT process start's catch-up window. Written
    // after the scan so a crash mid-tick leaves the older (wider) stamp behind
    // and the occurrences of the crashed tick get re-scanned rather than lost.
    if (now - lastPersistedTickMs >= TICK_STATE_PERSIST_INTERVAL_MS) {
      await persistLastTickMs(now)
      lastPersistedTickMs = now
    }
    // TTL prune of the run log: a global delete across tenants, so it runs here in the job's own `system` context (never
    // inside a task's tenant block), once per interval under the same guard as the liveness stamp.
    if (now - lastPrunedRunsMs >= TICK_STATE_PERSIST_INTERVAL_MS) {
      lastPrunedRunsMs = now
      try {
        await pruneTaskRuns(now)
      } catch (err) {
        logger.warn({ err }, 'schedule-runner: task_runs TTL prune failed')
      }
    }
    } finally {
      tickRunning = false
    }
  }

  // Run immediately on start (catches missed tasks)
  const tick = systemJob('schedule-runner', () => { void runCheck() })
  setTimeout(tick, 5000)
  return setInterval(tick, SCHEDULE_TICK_MS)
}
