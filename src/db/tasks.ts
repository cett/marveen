// Split from the former monolithic src/db.ts (see db/index.ts for the
// re-export surface and boot orchestration).

import { AgentMessage } from './agents.js'
import { db } from './connection.js'
import { D2_JOBS, runAs } from './context.js'
import { skipOnPg } from './sqlite-only-guard.js'
import { dbx, type Dbx, type SqlOps, type Tx } from './facade.js'
import { likePrefix } from './like.js'
import { ensureSkillBaseline, lockSkillForRevision, writeSkillRevision, submitPendingRevision, type ProposedFile, type SkillActor, type SkillRevisionRow, type SkillWriteMeta } from './skill-revisions.js'
import { resolveWriteTenant } from './write-tenant.js'
import { countScheduleRun } from '../otel-signals.js'
import { stripGeneratedHeader } from '../skill-header.js'
import { assertSkillContentAcceptable, sanitizeSkillFileMode } from '../skill-files.js'
import { skillTouchesPrivilege, type SkillFileFacts } from '../skill-privilege.js'

export interface ScheduledTask {
  id: string
  chat_id: string
  prompt: string
  schedule: string
  next_run: number
  last_run: number | null
  last_result: string | null
  status: 'active' | 'paused'
  created_at: number
}

export async function createTask(
  id: string,
  chatId: string,
  prompt: string,
  schedule: string,
  nextRun: number
): Promise<void> {
  await dbx.run('INSERT INTO scheduled_tasks (id, chat_id, prompt, schedule, next_run, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, chatId, prompt, schedule, nextRun, Math.floor(Date.now() / 1000))
}

export async function getDueTasks(): Promise<ScheduledTask[]> {
  const now = Math.floor(Date.now() / 1000)
  return dbx.all<ScheduledTask>("SELECT * FROM scheduled_tasks WHERE status = 'active' AND next_run <= ?", now)
}

export async function updateTaskAfterRun(id: string, nextRun: number, result: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  await dbx.run('UPDATE scheduled_tasks SET last_run = ?, next_run = ?, last_result = ? WHERE id = ?', now, nextRun, result, id)
}

export async function listTasks(): Promise<ScheduledTask[]> {
  return dbx.all<ScheduledTask>('SELECT * FROM scheduled_tasks ORDER BY created_at DESC')
}

export async function deleteTask(id: string): Promise<boolean> {
  return (await dbx.run('DELETE FROM scheduled_tasks WHERE id = ?', id)).changes > 0
}

export async function pauseTask(id: string): Promise<boolean> {
  return (
    (await dbx.run("UPDATE scheduled_tasks SET status = 'paused' WHERE id = ?", id)).changes > 0
  )
}

export async function resumeTask(id: string): Promise<boolean> {
  return (
    (await dbx.run("UPDATE scheduled_tasks SET status = 'active' WHERE id = ?", id)).changes > 0
  )
}

export async function getTask(id: string): Promise<ScheduledTask | undefined> {
  return dbx.get<| ScheduledTask>('SELECT * FROM scheduled_tasks WHERE id = ?', id)
}

export async function updateTask(id: string, prompt: string, schedule: string, nextRun: number): Promise<boolean> {
  return (await dbx.run('UPDATE scheduled_tasks SET prompt = ?, schedule = ?, next_run = ? WHERE id = ?', prompt, schedule, nextRun, id)).changes > 0
}

export interface TaskRunEntry { name: string; agent: string; ts: number; status: string }

export interface TaskRunHistoryEntry { ts: number; status: string; tokens_est: number | null }

const TASK_RUN_TTL_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Appends one run-log row. INSERT only: the table's TTL prune is a cross-tenant delete and lives in `pruneTaskRuns`.
 *
 * `blockTenantId` is the tenant of the caller's per-item block (the schedule runner runs this inside
 * `runAsItemTenant`). When given, it IS the stamp and the schedule row is not read: under row-level security a stamp that
 * differs from the block's tenant fails with 42501, so the stamp and the block can never disagree. Without it (the
 * command-task runner, an ad-hoc caller) a scheduled run belongs to the tenant of its schedule; a name with no schedule row
 * (an ad-hoc or legacy task) falls back to the tenant the agent is working for.
 */
export async function appendTaskRun(name: string, agent: string, status = 'fired', blockTenantId?: string): Promise<void> {
  const now = Date.now()
  let tenantId: string | null
  if (blockTenantId !== undefined) {
    tenantId = blockTenantId
  } else {
    const schedule = await dbx.get<{ tenant_id: string | null }>('SELECT tenant_id FROM schedules WHERE id = ?', name)
    tenantId = schedule?.tenant_id ?? await resolveWriteTenant(agent)
  }
  await dbx.run('INSERT INTO task_runs (name, agent, ts, status, tenant_id) VALUES (?, ?, ?, ?, ?)', name, agent, now, status, tenantId)
  countScheduleRun(name, status)
}

/**
 * TTL prune of the run log (30 days): a GLOBAL delete across every tenant, so it belongs in the job's own `system` context,
 * never inside a tenant block (there it would only reach that tenant's rows and a tenant that stopped running would never
 * be pruned). The schedule runner calls it once per interval from the tick. Returns the number of rows removed.
 */
export async function pruneTaskRuns(now: number = Date.now()): Promise<number> {
  return (await dbx.run('DELETE FROM task_runs WHERE ts < ?', now - TASK_RUN_TTL_MS)).changes
}

export async function listTaskRunHistory(name: string, limit: number): Promise<TaskRunHistoryEntry[]> {
  const rows = await dbx.all(
    'SELECT ts, status, agent FROM task_runs WHERE name = ? ORDER BY ts DESC LIMIT ?',
    name, limit,
  ) as { ts: number; status: string; agent: string }[]

  // Rows are DESC (newest first). For each run, approximate token usage as
  // the sum for that agent in the window [ts, next_newer_ts) capped at 1 hour.
  // token_usage.timestamp is in seconds; task_runs.ts is in ms -- divide by 1000
  return Promise.all(rows.map(async (row, i) => {
    const newerTs = i > 0 ? rows[i - 1].ts : undefined
    const windowEnd = newerTs !== undefined ? Math.min(row.ts + 3600000, newerTs) : row.ts + 3600000
    const tokenRow = await dbx.get(
      `SELECT COALESCE(CAST(SUM(input_tokens + output_tokens + cache_read_tokens) AS BIGINT), 0) as total
       FROM token_usage WHERE agent = ? AND timestamp >= ? AND timestamp < ?`,
      row.agent, Math.floor(row.ts / 1000), Math.floor(windowEnd / 1000),
    ) as { total: number }
    return { ts: row.ts, status: row.status, tokens_est: tokenRow.total > 0 ? tokenRow.total : null }
  }))
}

// tenantId, when provided, narrows the count to runs of schedules that belong to that
// tenant (schedules.tenant_id, matched by task name). The run's agent says nothing about
// the tenant: a shared agent serves several. A run whose schedule has since been deleted
// belongs to no tenant, so it only shows in the unfiltered, fleet-wide count.
export async function countTaskRunsBetween(fromTs: number, toTs?: number, tenantId?: string): Promise<number> {
  const conditions = ['ts >= ?']
  const params: (number | string)[] = [fromTs]
  if (toTs !== undefined) { conditions.push('ts < ?'); params.push(toTs) }
  if (tenantId !== undefined) {
    conditions.push('name IN (SELECT id FROM schedules WHERE tenant_id = ?)')
    params.push(tenantId)
  }
  const row = (await dbx.get(`SELECT COUNT(*) as c FROM task_runs WHERE ${conditions.join(' AND ')}`, ...params)) as { c: number }
  return row.c
}

/**
 * Runs per status since `sinceMs` (epoch MILLISECONDS, like task_runs.ts), for the heartbeat summary's `counts.task_runs_1h`.
 * Scope: no tenant filter in the SQL. The rows are the ones the caller's context may see: every tenant on SQLite, and on
 * PostgreSQL the rows row-level security allows (task_runs is class B, so the heartbeat's own tenant only). The endpoint
 * serves it to privileged callers only.
 * A status with no runs in the window is absent from the object, so the caller reads "absent" as "none", never as a value.
 */
export async function countTaskRunsSince(sinceMs: number): Promise<Record<string, number>> {
  const rows = await dbx.all<{ status: string; n: number | string }>(
    'SELECT status, COUNT(*) AS n FROM task_runs WHERE ts > ? GROUP BY status',
    sinceMs,
  )
  const byStatus: Record<string, number> = {}
  for (const r of rows) byStatus[r.status] = Number(r.n)
  return byStatus
}

// The task_runs statuses the dead-letter view lists: a scheduled occurrence that did not run to a normal start.
// 'fired' / 'fired_late' (it ran) are deliberately absent. 'giveup' and 'lane-busy' never write a task_runs row (they
// only queue a pending_task_retries row), so they reach the view through the pending half, not through here.
export const DEAD_LETTER_RUN_STATUSES = [
  'missed', 'lost', 'error', 'skipped', 'skipped_not_live', 'skipped_disabled', 'skipped_tenant_mismatch',
  'skipped_author_inactive', 'skipped_author_unverifiable',
] as const

export interface DeadLetterRunRow { name: string; agent: string; ts: number; status: string }

// Newest first, at most `limit` rows. tenantId narrows to runs of schedules of that tenant (matched by task name,
// like countTaskRunsBetween: a shared agent serves several tenants, so the agent says nothing); a run whose schedule
// was deleted belongs to no tenant and only shows in the unfiltered (tenantId null) fleet view.
export async function listDeadLetterTaskRuns(fromTs: number, tenantId: string | null, limit: number): Promise<DeadLetterRunRow[]> {
  const placeholders = DEAD_LETTER_RUN_STATUSES.map(() => '?').join(', ')
  const params: (string | number)[] = [fromTs, ...DEAD_LETTER_RUN_STATUSES]
  let tenantClause = ''
  if (tenantId !== null) {
    tenantClause = ' AND name IN (SELECT id FROM schedules WHERE tenant_id = ?)'
    params.push(tenantId)
  }
  params.push(limit)
  return dbx.all<DeadLetterRunRow>(
    `SELECT name, agent, ts, status FROM task_runs WHERE ts >= ? AND status IN (${placeholders})${tenantClause} ORDER BY ts DESC LIMIT ?`,
    ...params,
  )
}

export async function getAgentMessage(id: number): Promise<AgentMessage | undefined> {
  return dbx.get<AgentMessage>('SELECT * FROM agent_messages WHERE id = ?', id)
}

export async function getActiveScheduledTaskCount(): Promise<{ count: number; nextRun: number | null }> {
  const row = (await dbx.get("SELECT COUNT(*) as count, MIN(next_run) as next_run FROM scheduled_tasks WHERE status = 'active'")) as { count: number; next_run: number | null }
  return { count: row.count, nextRun: row.next_run }
}

export interface PendingTaskRetryRow {
  id: number
  task_name: string
  agent_name: string
  first_attempt: number
  last_attempt: number
  attempt_count: number
  last_reason: string | null
  alert_sent_at: number | null
}

/**
 * Insert a busy-skipped scheduled task into the retry queue if and only if
 * no row exists for the (task_name, agent_name) pair. Returns true on
 * insert, false if a row already existed. Used for the first "busy" hit
 * from the cron loop.
 */
export async function insertPendingTaskRetryIfNew(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): Promise<boolean> {
  // pending_task_retries is a D2 table (privileged only). A run-now by a tenant user reaches this insert in its own tenant
  // context, so the INSERT, and only the insert, runs as the named system job. Whether the caller may run this schedule is
  // decided by the route BEFORE it gets here (ownership check in routes/schedules.ts); this function trusts its arguments.
  return runAs.system(D2_JOBS.insertPendingTaskRetry, async () => (await dbx.run(`
    INSERT INTO pending_task_retries
      (task_name, agent_name, first_attempt, last_attempt, attempt_count, last_reason)
    VALUES (?, ?, ?, ?, 1, ?)
    ON CONFLICT DO NOTHING
  `, taskName, agentName, now, now, reason)).changes > 0)
}

/**
 * Update an existing retry row's last_attempt / attempt_count / last_reason.
 * Returns true if a row was updated, false if none existed (e.g. the
 * operator cancelled the row between a tick loading it and this call).
 * Used from the retry loop so a cancelled row isn't silently re-created.
 */
export async function updatePendingTaskRetry(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): Promise<boolean> {
  return (await dbx.run(`
    UPDATE pending_task_retries
       SET last_attempt = ?,
           attempt_count = attempt_count + 1,
           last_reason = ?
     WHERE task_name = ? AND agent_name = ?
  `, now, reason, taskName, agentName)).changes > 0
}

/** Back-compat shim used by tests written against the original upsert
 * semantics. Internal code should use the explicit insert-if-new /
 * update-if-exists pair above. */
export async function upsertPendingTaskRetry(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): Promise<void> {
  if (!await updatePendingTaskRetry(taskName, agentName, now, reason)) {
    await insertPendingTaskRetryIfNew(taskName, agentName, now, reason)
  }
}

/** Clear the alert timestamp so the next tick is free to re-alert. Used
 * when a Telegram send failed after we stamped the row optimistically. */
export async function clearPendingTaskRetryAlert(taskName: string, agentName: string): Promise<boolean> {
  return (await dbx.run('UPDATE pending_task_retries SET alert_sent_at = NULL WHERE task_name = ? AND agent_name = ?', taskName, agentName)).changes > 0
}

export async function listPendingTaskRetries(): Promise<PendingTaskRetryRow[]> {
  return dbx.all<PendingTaskRetryRow>('SELECT * FROM pending_task_retries ORDER BY first_attempt ASC')
}

/**
 * The retry rows of ONE tenant: a row belongs to the tenant of its schedule. The tenant is the scope the route decided (the
 * caller's own tenant, or the admin's `?tenant=` filter); the join to `schedules` filters on it in SQL, so the system context
 * the table needs (D2) never shows a row of another tenant. A row whose schedule is gone matches no tenant. The unscoped
 * listPendingTaskRetries above is for a system or an admin caller only (the schedule runner tick, an admin without a filter).
 * `s.tenant_id = ?` needs no NULL-as-default rule: the column is NOT NULL (migration 0066 backfilled the old NULLs), so the
 * old route filter that read a stored NULL as the default tenant is equivalent.
 */
export async function listPendingTaskRetriesForTenant(tenantId: string): Promise<PendingTaskRetryRow[]> {
  return runAs.system(D2_JOBS.listPendingTaskRetriesForTenant, () => dbx.all<PendingTaskRetryRow>(`
    SELECT p.* FROM pending_task_retries p
      JOIN schedules s ON s.id = p.task_name
     WHERE s.tenant_id = ?
     ORDER BY p.first_attempt ASC
  `, tenantId))
}

/**
 * Cancels one retry row by id, only when its schedule belongs to `tenantId` (id AND tenant in the SQL). False when there is no
 * such row, or the row is another tenant's, or its schedule is gone: the route answers all three the same way (404). The
 * unscoped deletePendingTaskRetryById is for an admin caller only.
 */
export async function deletePendingTaskRetryByIdForTenant(id: number, tenantId: string): Promise<boolean> {
  return runAs.system(D2_JOBS.deletePendingTaskRetryForTenant, async () => (await dbx.run(`
    DELETE FROM pending_task_retries
     WHERE id = ? AND task_name IN (SELECT id FROM schedules WHERE tenant_id = ?)
  `, id, tenantId)).changes > 0)
}

export async function getPendingTaskRetry(taskName: string, agentName: string): Promise<PendingTaskRetryRow | undefined> {
  return dbx.get<PendingTaskRetryRow>('SELECT * FROM pending_task_retries WHERE task_name = ? AND agent_name = ?', taskName, agentName)
}

export async function deletePendingTaskRetry(taskName: string, agentName: string): Promise<boolean> {
  return (await dbx.run('DELETE FROM pending_task_retries WHERE task_name = ? AND agent_name = ?', taskName, agentName)).changes > 0
}

export async function deletePendingTaskRetryById(id: number): Promise<boolean> {
  return (await dbx.run('DELETE FROM pending_task_retries WHERE id = ?', id)).changes > 0
}

export async function markPendingTaskRetryAlert(taskName: string, agentName: string, ts: number): Promise<boolean> {
  return (await dbx.run('UPDATE pending_task_retries SET alert_sent_at = ? WHERE task_name = ? AND agent_name = ? AND alert_sent_at IS NULL', ts, taskName, agentName)).changes > 0
}

export interface ScheduleRow {
  id: string
  prompt: string
  description: string
  schedule: string
  agent: string
  type: 'task' | 'heartbeat' | 'command'
  enabled: number
  tenant_id: string
  skip_if_busy: number
  force_send: number
  target_session: string | null
  command: string | null
  timeout_ms: number | null
  fail_threshold: number | null
  pre_check: string | null
  catch_up_max_age_minutes: number | null
  stuck_after_minutes: number | null
  requires: string | null   // JSON blob
  status: 'draft' | 'pending_review' | 'live'
  last_run_at: number | null      // migration 0057
  last_run_result: string | null  // migration 0057
  // Migration 0096. NULL in all four = no user-bound author (a seed, a token, an agent, a row from before the migration).
  author_user_id: number | null   // dashboard_users.id of the user who last wrote the content
  author_label: string | null     // '<username>', 'token:<name>', 'claimed:<agent>'
  activated_by: string | null     // the human admin who activated the task
  activated_at: number | null     // epoch seconds
  created_at: number
  updated_at: number
}

export async function countSchedules(): Promise<number> {
  const row = (await dbx.get('SELECT COUNT(*) as n FROM schedules')) as { n: number }
  return row.n
}

/** Schedules of one tenant, or every schedule when no tenant is given (an unfiltered admin view, the runner). */
export async function listSchedulesFromDb(opts: { tenantId?: string | null } = {}): Promise<ScheduleRow[]> {
  if (opts.tenantId !== undefined && opts.tenantId !== null) {
    // Only this tenant's tasks (tenant_id is NOT NULL since migration 0076).
    return dbx.all<ScheduleRow>('SELECT * FROM schedules WHERE tenant_id = ? ORDER BY created_at DESC', opts.tenantId)
  }
  return dbx.all<ScheduleRow>('SELECT * FROM schedules ORDER BY created_at DESC')
}

export async function getScheduleFromDb(id: string): Promise<ScheduleRow | undefined> {
  return dbx.get<ScheduleRow>('SELECT * FROM schedules WHERE id = ?', id)
}

export interface UpsertScheduleOpts {
  prompt: string
  description: string
  schedule: string
  agent: string
  type: 'task' | 'heartbeat' | 'command'
  enabled: boolean
  tenant_id: string | null
  skip_if_busy: boolean
  force_send: boolean
  target_session?: string | null
  command?: string | null
  timeout_ms?: number | null
  fail_threshold?: number | null
  pre_check?: string | null
  catch_up_max_age_minutes?: number | null
  stuck_after_minutes?: number | null
  requires?: string | null
  status?: 'draft' | 'pending_review' | 'live'
  created_at?: number
  // Who wrote the content / who activated it. Left out = the stored value is kept (a new row gets NULL), so a
  // caller that only mirrors a file or flips a flag can never blank the author. null inside the object is a
  // deliberate 'no user-bound author'. activation: null clears the activator (a task moved to another tenant has
  // to be activated again), an object records one.
  author?: { userId: number | null; label: string | null }
  activation?: { by: string; at: number } | null
}

export async function upsertSchedule(id: string, opts: UpsertScheduleOpts): Promise<ScheduleRow> {
  const now = Math.floor(Date.now() / 1000)
  await dbx.run(`
    INSERT INTO schedules (
      id, prompt, description, schedule, agent, type, enabled, tenant_id,
      skip_if_busy, force_send, target_session, command, timeout_ms, fail_threshold,
      pre_check, catch_up_max_age_minutes, stuck_after_minutes, requires, status,
      created_at, updated_at, author_user_id, author_label, activated_by, activated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(id) DO UPDATE SET
      prompt                   = excluded.prompt,
      description              = excluded.description,
      schedule                 = excluded.schedule,
      agent                    = excluded.agent,
      type                     = excluded.type,
      enabled                  = excluded.enabled,
      tenant_id                = excluded.tenant_id,
      skip_if_busy             = excluded.skip_if_busy,
      force_send               = excluded.force_send,
      target_session           = excluded.target_session,
      command                  = excluded.command,
      timeout_ms               = excluded.timeout_ms,
      fail_threshold           = excluded.fail_threshold,
      pre_check                = excluded.pre_check,
      catch_up_max_age_minutes = excluded.catch_up_max_age_minutes,
      stuck_after_minutes      = excluded.stuck_after_minutes,
      requires                 = excluded.requires,
      status                   = excluded.status,
      updated_at               = excluded.updated_at,
      author_user_id           = CASE WHEN ? = 1 THEN excluded.author_user_id ELSE schedules.author_user_id END,
      author_label             = CASE WHEN ? = 1 THEN excluded.author_label   ELSE schedules.author_label   END,
      activated_by             = CASE WHEN ? = 1 THEN excluded.activated_by   ELSE schedules.activated_by   END,
      activated_at             = CASE WHEN ? = 1 THEN excluded.activated_at   ELSE schedules.activated_at   END
  `, id, opts.prompt, opts.description, opts.schedule, opts.agent,
    opts.type, opts.enabled ? 1 : 0, opts.tenant_id ?? 'default',
    opts.skip_if_busy ? 1 : 0, opts.force_send ? 1 : 0,
    opts.target_session ?? null, opts.command ?? null,
    opts.timeout_ms ?? null, opts.fail_threshold ?? null,
    opts.pre_check ?? null, opts.catch_up_max_age_minutes ?? null,
    opts.stuck_after_minutes ?? null, opts.requires ?? null, opts.status ?? 'live',
    opts.created_at ?? now, now,
    opts.author?.userId ?? null, opts.author?.label ?? null, opts.activation?.by ?? null, opts.activation?.at ?? null,
    opts.author ? 1 : 0, opts.author ? 1 : 0, opts.activation !== undefined ? 1 : 0, opts.activation !== undefined ? 1 : 0,
  )
  return (await dbx.get('SELECT * FROM schedules WHERE id = ?', id)) as ScheduleRow
}

const PATCH_SCHEDULE_ALLOWED_COLS = new Set([
  'prompt', 'description', 'schedule', 'agent', 'type', 'enabled', 'tenant_id',
  'skip_if_busy', 'force_send', 'target_session', 'command', 'timeout_ms',
  'fail_threshold', 'pre_check', 'catch_up_max_age_minutes', 'stuck_after_minutes', 'requires',
  'status',
])

// Move a schedule from draft/pending_review to live. The only mutation the
// human-admin-only PUT /api/schedules/:name/activate route performs --
// separate from patchSchedule so the activation path can never accidentally
// touch any other column. `by` (the human admin) and `at` (epoch seconds, default now) are recorded in the same
// statement; the author is never touched here. Without `by` the activation is recorded as before: status only.
export async function activateSchedule(id: string, by?: string, at?: number): Promise<ScheduleRow | null> {
  const now = Math.floor(Date.now() / 1000)
  // The statement's own match count says whether the row exists: a separate existence read could be overtaken by
  // a delete, and the row read back afterwards would be undefined. A second activation of a live row only moves updated_at.
  const result = by === undefined
    ? await dbx.run("UPDATE schedules SET status = 'live', updated_at = ? WHERE id = ?", now, id)
    : await dbx.run("UPDATE schedules SET status = 'live', activated_by = ?, activated_at = ?, updated_at = ? WHERE id = ?", by, at ?? now, now, id)
  if (result.changes === 0) return null
  return (await dbx.get<ScheduleRow>('SELECT * FROM schedules WHERE id = ?', id)) ?? null
}

export async function patchSchedule(id: string, patch: Partial<Omit<UpsertScheduleOpts, 'created_at'>>): Promise<ScheduleRow | null> {
  const now = Math.floor(Date.now() / 1000)
  const sets: string[] = ['updated_at = ?']
  const vals: unknown[] = [now]
  const boolCols = new Set(['enabled', 'skip_if_busy', 'force_send'])
  for (const [k, v] of Object.entries(patch)) {
    const col = k.replace(/([A-Z])/g, '_$1').toLowerCase()
    if (!PATCH_SCHEDULE_ALLOWED_COLS.has(col)) continue
    sets.push(`${col} = ?`)
    vals.push(boolCols.has(col) && typeof v === 'boolean' ? (v ? 1 : 0) : (v ?? null))
  }
  vals.push(id)
  // Only the patched columns are written, so two patches of different columns both survive; the match count
  // says whether the row exists (no separate read for a delete to slip behind).
  const result = await dbx.run(`UPDATE schedules SET ${sets.join(', ')} WHERE id = ?`, ...vals)
  if (result.changes === 0) return null
  return (await dbx.get<ScheduleRow>('SELECT * FROM schedules WHERE id = ?', id)) ?? null
}

export async function deleteSchedule(id: string): Promise<boolean> {
  return (await dbx.run('DELETE FROM schedules WHERE id = ?', id)).changes > 0
}

export async function setScheduleEnabled(id: string, enabled: boolean): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000)
  return (await dbx.run('UPDATE schedules SET enabled = ?, updated_at = ? WHERE id = ?', enabled ? 1 : 0, now, id)).changes > 0
}

// Migration 0057: replaces the schedule-runner's in-memory scheduleLastRun
// Map + store/schedule-last-run.json persistence. Deliberately does NOT
// touch updated_at (that column tracks operator edits to the schedule's own
// config, not runner-driven fire bookkeeping). A no-op (changes === 0) is
// expected and harmless when the runner fires a schedule id that has since
// been deleted from the table -- same as the old file-backed map, which
// happily kept stamps for ids with no corresponding schedule.
export async function updateScheduleLastRun(id: string, lastRunAt: number, result: string | null = null): Promise<boolean> {
  return (await dbx.run('UPDATE schedules SET last_run_at = ?, last_run_result = ? WHERE id = ?', lastRunAt, result, id)).changes > 0
}

// Conditional clear used by the 'lost injection' rollback path: only clears
// if last_run_at still equals the stamp this caller itself wrote (nothing
// newer has fired in the meantime). Atomic in SQL, replacing the old
// Map.get-then-delete + file-persist pair.
export async function clearScheduleLastRunIfMatches(id: string, expectedLastRunAt: number): Promise<boolean> {
  return (await dbx.run('UPDATE schedules SET last_run_at = NULL, last_run_result = NULL WHERE id = ? AND last_run_at = ?', id, expectedLastRunAt)).changes > 0
}

// One-time import of store/schedule-last-run.json into the last_run_at
// column this migration added, mirroring migrateConfigOverridesToSystemConfig()'s
// shape (called from db/index.ts's initDatabase(), same every-boot-but-
// effectively-once semantics). Only ever writes a schedule's last_run_at
// when it is still NULL, so an operator action or a later runner tick that
// already set it is never clobbered by a stale JSON value re-imported after
// a restart. Entries for a schedule id no longer present in the table are
// silently skipped (the UPDATE simply matches zero rows) rather than
// resurrected as new schedule rows -- inventing prompt/schedule/agent values
// for a soft-deleted schedule would pollute the live admin UI with rows that
// have no other content.
// @boot-sync-twin
export function migrateScheduleLastRunFromFile(entries: Record<string, unknown>): number {
  if (skipOnPg('migrateScheduleLastRunFromFile')) return 0
  let migrated = 0
  const stmt = db.prepare('UPDATE schedules SET last_run_at = ? WHERE id = ? AND last_run_at IS NULL')
  for (const [id, ts] of Object.entries(entries)) {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) continue
    if (stmt.run(ts, id).changes > 0) migrated++
  }
  return migrated
}

// INSERT OR IGNORE: seed a schedule from file only if it does not already exist
// in the DB. Safe to run on every boot -- never overwrites hand-edited rows.
const SCHEDULE_TYPES = ['task', 'heartbeat', 'command']

export async function seedScheduleIfAbsent(id: string, opts: UpsertScheduleOpts): Promise<boolean> {
  // The options come from task files on disk. A row the table would reject
  // (NOT NULL schedule/agent, CHECK on type) is skipped like an existing one;
  // ON CONFLICT DO NOTHING only absorbs key conflicts, not constraint errors.
  if (opts.schedule == null || opts.agent == null || !SCHEDULE_TYPES.includes(opts.type)) return false
  const now = opts.created_at ?? Math.floor(Date.now() / 1000)
  const result = await dbx.run(`
    INSERT INTO schedules (
      id, prompt, description, schedule, agent, type, enabled, tenant_id,
      skip_if_busy, force_send, target_session, command, timeout_ms, fail_threshold,
      pre_check, catch_up_max_age_minutes, stuck_after_minutes, requires, status,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `, id, opts.prompt, opts.description, opts.schedule, opts.agent,
    opts.type, opts.enabled ? 1 : 0, opts.tenant_id ?? 'default',
    opts.skip_if_busy ? 1 : 0, opts.force_send ? 1 : 0,
    opts.target_session ?? null, opts.command ?? null,
    opts.timeout_ms ?? null, opts.fail_threshold ?? null,
    opts.pre_check ?? null, opts.catch_up_max_age_minutes ?? null,
    opts.stuck_after_minutes ?? null, opts.requires ?? null, opts.status ?? 'live',
    now, now,
  )
  return result.changes > 0  // true = newly inserted, false = already existed (skipped)
}


/**
 * Lifecycle state of a skill (migration 0093). Only 'live' skills reach the agents. 'pending_review' and 'expired'
 * belong to the quarantine path of a later step and nothing sets them yet; 'disabled' is what a revoke leaves.
 */
export type SkillStatus = 'live' | 'pending_review' | 'disabled' | 'expired'

export interface SkillRow {
  id: string
  name: string
  description: string
  content: string
  tenant_id: string
  is_global: number
  created_by: string | null
  created_at: number
  updated_at: number
  status: SkillStatus
}

export interface CreateSkillOpts {
  id: string
  name: string
  description?: string
  content: string
  tenant_id: string
  is_global?: boolean
  created_by?: string | null
}

// Every skill writer below takes the actor (who is writing) as a required parameter and records the write in
// skill_revisions inside the same transaction as the write: the two commit or roll back together (see
// db/skill-revisions.ts). A caller that forgets to say who writes does not compile.

export type CreateSkillResult =
  | { outcome: 'pending'; revision: SkillRevisionRow }
  | { outcome: 'created'; skill: SkillRow }

/**
 * `guard.gatePrivilege`: a brand-new skill is the introduction point for a privilege (a frontmatter allowed-tools/
 * tools/hooks block, or a runnable companion file, see skill-privilege.ts) just as much as an edit of an existing
 * one -- there is no "before" to compare against, so skillTouchesPrivilege is called with a null before, which
 * counts every such capability grant in the new text as touching privilege (a bare `description`, which every real
 * skill has, does not count on its own with a null before -- see skill-privilege.ts). A gated create writes the row
 * as 'pending_review' (unreachable by an agent, the list or the generator, same as an import quarantined by
 * quarantineSkillImport) with a pending revision instead of a live row and a 'create' trail entry.
 */
export async function createSkill(opts: CreateSkillOpts, actor: SkillActor, meta: SkillWriteMeta = {}, guard: SkillWriteGuard = {}): Promise<CreateSkillResult> {
  opts = { ...opts, content: stripGeneratedHeader(opts.content) }
  assertSkillContentAcceptable(opts.content)
  const now = Math.floor(Date.now() / 1000)
  return dbx.tx(async (tx) => {
    if (guard.gatePrivilege && skillTouchesPrivilege(null, { content: opts.content, files: [] }).touches) {
      await tx.run(`
        INSERT INTO skills (id, name, description, content, tenant_id, is_global, created_by, created_at, updated_at, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review')
      `, opts.id, opts.name, opts.description ?? '', opts.content, opts.tenant_id, opts.is_global ? 1 : 0, opts.created_by ?? null, now, now)
      const { revision } = await submitPendingRevision(tx, {
        skill: { id: opts.id, tenant_id: opts.tenant_id }, action: 'create', content: opts.content, files: [],
        actor, touchesPrivilege: true, description: opts.description, ...meta,
      })
      return { outcome: 'pending', revision }
    }
    await tx.run(`
      INSERT INTO skills (id, name, description, content, tenant_id, is_global, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, opts.id, opts.name, opts.description ?? '', opts.content,
      opts.tenant_id, opts.is_global ? 1 : 0, opts.created_by ?? null, now, now,
    )
    const row = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', opts.id) as SkillRow
    await writeSkillRevision(tx, { skill: row, action: 'create', actor, ...meta })
    return { outcome: 'created', skill: row }
  })
}

export async function getSkill(id: string): Promise<SkillRow | undefined> {
  return dbx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', id)
}

/** True when the agent has an enabled availability row for one of the tenants (skill-sync's qualification check). */
export async function agentHasEnabledAvailability(agentId: string, tenantIds: readonly string[]): Promise<boolean> {
  if (tenantIds.length === 0) return false
  const placeholders = tenantIds.map(() => '?').join(',')
  return await dbx.get(`SELECT 1 FROM tenant_agent_availability WHERE agent_id = ? AND enabled = 1 AND tenant_id IN (${placeholders})`, agentId, ...tenantIds) !== undefined
}

/** Write-back of an edited SKILL.md: sets the content of an existing skill row (the caller strips the generated header). */
export type SetSkillContentResult =
  | { outcome: 'pending'; revision: SkillRevisionRow }
  | { outcome: 'not_found' }
  | { outcome: 'updated' }

export async function setSkillContent(
  skillId: string, content: string, now: number, actor: SkillActor, meta: SkillWriteMeta = {}, guard: SkillWriteGuard = {},
): Promise<SetSkillContentResult> {
  assertSkillContentAcceptable(content)
  return dbx.tx(async (tx) => {
    // The privilege decision below is made on `before`: the row lock comes FIRST, so a concurrent writer of the same skill
    // has committed (PostgreSQL: one connection per transaction, READ COMMITTED) before the row is read, and the gate does
    // not judge a change against a state that is about to be replaced. SQLite: the transaction lock already does this.
    await lockSkillForRevision(tx, skillId)
    const before = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', skillId)
    if (!before) return { outcome: 'not_found' }
    await ensureSkillBaseline(tx, skillId)
    if (guard.gatePrivilege) {
      const files = await tx.all<SkillFileFacts>('SELECT rel_path, mode, content FROM skill_files WHERE skill_id = ?', skillId)
      if (skillTouchesPrivilege({ content: before.content, files }, { content, files }).touches) {
        const { revision } = await submitPendingRevision(tx, {
          skill: { id: before.id, tenant_id: before.tenant_id }, action: 'modify', content,
          files: files.map((f): ProposedFile => ({ rel_path: f.rel_path, mode: f.mode, content: f.content })),
          actor, touchesPrivilege: true, ...meta,
        })
        return { outcome: 'pending', revision }
      }
    }
    const changes = (await tx.run('UPDATE skills SET content = ?, updated_at = ? WHERE id = ?', content, now, skillId)).changes
    if (changes === 0) return { outcome: 'not_found' }
    const row = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', skillId) as SkillRow
    await writeSkillRevision(tx, { skill: row, action: 'modify', actor, ...meta })
    return { outcome: 'updated' }
  })
}

export type InsertFleetSkillFromFileResult =
  | { outcome: 'pending'; revision: SkillRevisionRow }
  | { outcome: 'created' }

/** Write-back of a SKILL.md that has no row yet: creates it as a fleet skill (global/... ids are global). */
export async function insertFleetSkillFromFile(
  skillId: string, name: string, content: string, isGlobal: boolean, now: number, actor: SkillActor, meta: SkillWriteMeta = {}, guard: SkillWriteGuard = {},
  // the owner of the new row: 'fleet', or the home tenant of the agent in the id (src/db/skill-home.ts, the caller resolves it)
  tenantId = 'fleet',
): Promise<InsertFleetSkillFromFileResult> {
  assertSkillContentAcceptable(content)
  return dbx.tx(async (tx) => {
    if (guard.gatePrivilege && skillTouchesPrivilege(null, { content, files: [] }).touches) {
      await tx.run(`
        INSERT INTO skills (id, name, description, content, tenant_id, is_global, created_by, created_at, updated_at, status)
        VALUES (?, ?, '', ?, ?, ?, NULL, ?, ?, 'pending_review')
      `, skillId, name, content, tenantId, isGlobal ? 1 : 0, now, now)
      const { revision } = await submitPendingRevision(tx, {
        skill: { id: skillId, tenant_id: tenantId }, action: 'create', content, files: [], actor, touchesPrivilege: true, ...meta,
      })
      return { outcome: 'pending', revision }
    }
    await tx.run(`
      INSERT INTO skills (id, name, description, content, tenant_id, is_global, created_by, created_at, updated_at)
      VALUES (?, ?, '', ?, ?, ?, NULL, ?, ?)
    `, skillId, name, content, tenantId, isGlobal ? 1 : 0, now, now)
    const row = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', skillId) as SkillRow
    await writeSkillRevision(tx, { skill: row, action: 'create', actor, ...meta })
    return { outcome: 'created' }
  })
}

/**
 * `requireLive` is the compare-and-set a caller who is not an admin passes: the write happens only while the row is
 * `live`, decided inside the same transaction as the write (a route's earlier read can be stale by the time the write
 * runs, e.g. a revoke that committed in between). A refused write changes nothing, not even a baseline row, and
 * answers undefined (update) or false (delete), the same as an id that is not there.
 */
export interface SkillWriteGuard {
  requireLive?: boolean
  /**
   * When true, a patch that touches privilege (skillTouchesPrivilege: a new/changed runnable file, or a change to a
   * frontmatter privilege block -- allowed-tools, tools, hooks, description) is queued as a pending revision instead
   * of written to the live row. Off by default: an internal writer that mirrors already-approved content (skill-sync,
   * the seed refresh, the global-to-agent assign copy) passes no guard and keeps writing straight through.
   */
  gatePrivilege?: boolean
}

export type UpdateSkillResult =
  | { outcome: 'not_found' }
  /**
   * The patch combines an identity field (name/is_global) with a privilege-gated change: a pending revision carries
   * only content and files, so the two cannot be queued as one proposal. Send them as two separate requests.
   */
  | { outcome: 'rejected_combo' }
  | { outcome: 'pending'; revision: SkillRevisionRow }
  | { outcome: 'updated'; skill: SkillRow }

export async function updateSkill(
  id: string, patch: { name?: string; description?: string; content?: string; is_global?: boolean }, actor: SkillActor, meta: SkillWriteMeta = {},
  guard: SkillWriteGuard = {},
): Promise<UpdateSkillResult> {
  const now = Math.floor(Date.now() / 1000)
  const sets: string[] = ['updated_at = ?']
  const vals: unknown[] = [now]
  // A patch without content is not a write of the content (a rename, a description): only the text it carries is held to the ceiling.
  if (patch.content !== undefined) assertSkillContentAcceptable(stripGeneratedHeader(patch.content))
  if (patch.name !== undefined)        { sets.push('name = ?');        vals.push(patch.name) }
  if (patch.description !== undefined) { sets.push('description = ?'); vals.push(patch.description) }
  if (patch.content !== undefined)     { sets.push('content = ?');     vals.push(stripGeneratedHeader(patch.content)) }
  if (patch.is_global !== undefined)   { sets.push('is_global = ?');   vals.push(patch.is_global ? 1 : 0) }
  vals.push(id)
  return dbx.tx(async (tx) => {
    // The row lock comes FIRST: the status and privilege decisions below are made on `before`, so a concurrent writer of
    // the same skill has to have committed before the row is read (PostgreSQL: one connection per transaction, READ
    // COMMITTED). SQLite: the transaction lock already does this, the statement is empty there.
    await lockSkillForRevision(tx, id)
    // Decided first: a refused write must not leave a baseline row behind either.
    const before = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', id)
    if (!before || (guard.requireLive && before.status !== 'live')) return { outcome: 'not_found' }
    await ensureSkillBaseline(tx, id)

    if (guard.gatePrivilege) {
      const files = await tx.all<SkillFileFacts>('SELECT rel_path, mode, content FROM skill_files WHERE skill_id = ?', id)
      const afterContent = patch.content !== undefined ? stripGeneratedHeader(patch.content) : before.content
      const verdict = skillTouchesPrivilege({ content: before.content, files }, { content: afterContent, files })
      // The description COLUMN can be set apart from the text (the SQL-backed API allows a one-field patch): an explicit
      // change of it is a privilege change on its own (description is a privilege key, see skill-privilege.ts), whether
      // or not it also matches what the new content's own frontmatter would have carried.
      const descriptionChanged = patch.description !== undefined && patch.description !== before.description
      if (verdict.touches || descriptionChanged) {
        if (patch.name !== undefined || patch.is_global !== undefined) return { outcome: 'rejected_combo' }
        const { revision } = await submitPendingRevision(tx, {
          skill: { id: before.id, tenant_id: before.tenant_id },
          action: 'modify',
          content: afterContent,
          files: files.map((f): ProposedFile => ({ rel_path: f.rel_path, mode: f.mode, content: f.content })),
          actor,
          touchesPrivilege: true,
          description: patch.description,
          ...meta,
        })
        return { outcome: 'pending', revision }
      }
    }

    // The status condition is in the write itself as well, so it holds on a database that does not serialize the transaction.
    const changes = (await tx.run(`UPDATE skills SET ${sets.join(', ')} WHERE id = ?${guard.requireLive ? " AND status = 'live'" : ''}`, ...vals)).changes
    if (changes === 0) return { outcome: 'not_found' }
    const row = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', id) as SkillRow
    // A patch that leaves the text and the companion files as they were (a rename, a description) writes no row, with
    // one exception: the is_global flag decides who receives the skill, so a real flip is recorded even when the
    // hashes did not move (forced), with the direction in the reason. Setting it to the value it already has is not a flip.
    const flipped = patch.is_global !== undefined && before.is_global !== row.is_global
    const flipReason = flipped ? `is_global:${before.is_global}->${row.is_global}` : null
    await writeSkillRevision(tx, {
      skill: row, action: 'modify', actor, ...meta,
      reason: flipReason && meta.reason ? `${meta.reason}; ${flipReason}` : (flipReason ?? meta.reason),
      force: flipped,
    })
    return { outcome: 'updated', skill: row }
  })
}

/** The longest reason a revoke carries in the trail (the route refuses a longer one; the cascade copies are cut to it). */
export const MAX_REVOKE_REASON_CHARS = 1000

export type RevokeSkillResult =
  /** `cascaded`: the ids of the agent-local copies of a global skill that were revoked with it (empty for any other skill). */
  | { outcome: 'revoked'; skill: SkillRow; cascaded: string[] }
  | { outcome: 'not_found' }
  /**
   * The skill exists but is not live (already disabled, or waiting for a review): its status is unchanged and no revoke
   * row is written, and nothing cascades. (A skill that predates the trail still gets its baseline row, the transaction commits.)
   */
  | { outcome: 'not_live'; status: SkillStatus }

/** The reason of a cascaded revoke: `cascade from global/<name>: <reason>`, cut to the limit (never in the middle of a surrogate pair). */
export function cascadeRevokeReason(globalId: string, reason: string): string {
  let out = `cascade from ${globalId}: ${reason}`
  if (out.length > MAX_REVOKE_REASON_CHARS) {
    out = out.slice(0, MAX_REVOKE_REASON_CHARS)
    const last = out.charCodeAt(out.length - 1)
    if (last >= 0xD800 && last <= 0xDBFF) out = out.slice(0, -1)
  }
  return out
}

/**
 * The live agent-local copies of a global skill: ids of the exact shape `agent/<agent>/<name>` (three segments, the
 * name equal to the global's, the agent segment not empty), of ANY tenant (a copy belongs to the home tenant of its
 * agent), status 'live'. The match is made in code on
 * the split id, not with LIKE, so a name with `%` or `_` in it matches itself only and `a_b` never reaches `aXb`.
 * (The SQL only narrows to the agent-local prefix with a plain comparison.) Null when the id is not `global/<name>`.
 */
async function liveAgentCopiesOf(tx: SqlOps, globalId: string): Promise<string[] | null> {
  const globalParts = globalId.split('/')
  if (globalParts.length !== 2 || globalParts[0] !== 'global' || globalParts[1] === '') return null
  const name = globalParts[1]
  const candidates = await tx.all<{ id: string }>(
    "SELECT id FROM skills WHERE status = 'live' AND substr(id, 1, 6) = 'agent/' ORDER BY id")
  return candidates.map(r => r.id).filter(id => {
    const parts = id.split('/')
    return parts.length === 3 && parts[0] === 'agent' && parts[1] !== '' && parts[2] === name
  })
}

/**
 * Revokes a live skill: live -> disabled, with the 'revoke' row in the trail, in ONE transaction. The status change is a
 * compare-and-set (`AND status = 'live'`): of two revokes racing on the same skill exactly one changes the row and writes
 * the trail row, the other finds nothing to change and reports the status it found. Only the status changes: the text,
 * the companion files and the earlier trail stay as they are (this is not a rollback). The caller regenerates the files
 * afterwards. Bringing a disabled skill back is not here on purpose.
 *
 * A revoke of `global/<name>` cascades to the live `agent/<agent>/<name>` rows (the copies the assign route makes, and
 * any agent-local skill written by hand under the same name): each gets its own compare-and-set and its own 'revoke'
 * row, same actor, the reason `cascade from global/<name>: <reason>` (cut to the limit). A copy that is not live is left
 * alone. The global and every copy go in the same transaction, all or nothing: if one write fails nothing changes. The
 * cascade never runs upward (revoking an agent-local skill leaves the global one), and a tenant skill has none.
 * Every copy gets its baseline before the global one does.
 */
export async function revokeSkill(id: string, actor: SkillActor, reason: string): Promise<RevokeSkillResult> {
  const now = Math.floor(Date.now() / 1000)
  return dbx.tx(async (tx) => {
    // Only a live global skill cascades: decided (and the copies' baselines written) before the global one is touched.
    const before = await tx.get<{ status: SkillStatus }>('SELECT status FROM skills WHERE id = ?', id)
    const copyIds = before?.status === 'live' ? (await liveAgentCopiesOf(tx, id)) ?? [] : []
    for (const copyId of copyIds) await ensureSkillBaseline(tx, copyId)
    // A skill that predates the trail gets its baseline first, so the state it had when it was revoked is on record.
    await ensureSkillBaseline(tx, id)
    const changed = (await tx.run("UPDATE skills SET status = 'disabled', updated_at = ? WHERE id = ? AND status = 'live'", now, id)).changes
    const row = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', id)
    if (!row) return { outcome: 'not_found' as const }
    if (changed === 0) return { outcome: 'not_live' as const, status: row.status }
    await writeSkillRevision(tx, { skill: row, action: 'revoke', actor, reason })

    const cascaded: string[] = []
    const copyReason = cascadeRevokeReason(id, reason)
    for (const copyId of copyIds) {
      const copyChanged = (await tx.run("UPDATE skills SET status = 'disabled', updated_at = ? WHERE id = ? AND status = 'live'", now, copyId)).changes
      if (copyChanged === 0) continue
      const copyRow = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', copyId) as SkillRow
      await writeSkillRevision(tx, { skill: copyRow, action: 'revoke', actor, reason: copyReason })
      cascaded.push(copyId)
    }
    return { outcome: 'revoked' as const, skill: row, cascaded }
  })
}

export interface QuarantinedSkillInput {
  id: string
  name: string
  description: string
  content: string
  tenant_id: string
  is_global: boolean
  /** The complete companion file set of the archive. */
  files: readonly ProposedFile[]
}

export type QuarantineSkillResult =
  | { outcome: 'quarantined'; revision: SkillRevisionRow }
  | { outcome: 'exists' }

/**
 * An imported skill that has no row yet: the row is created as 'pending_review' (it reaches no agent, no list, no
 * generated file: only a live skill does) and the text and companion files are recorded as a pending revision, in one
 * transaction. The skill_files table is NOT written: the proposed files live on the revision until a decision. An
 * existing skill is left alone ('exists'), as seedSkillIfAbsent leaves it.
 */
export async function quarantineSkillImport(opts: QuarantinedSkillInput, actor: SkillActor, meta: SkillWriteMeta = {}): Promise<QuarantineSkillResult> {
  const content = stripGeneratedHeader(opts.content)
  assertSkillContentAcceptable(content)
  const now = Math.floor(Date.now() / 1000)
  return dbx.tx(async (tx) => {
    const result = await tx.run(`
      INSERT INTO skills (id, name, description, content, tenant_id, is_global, created_by, created_at, updated_at, status)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 'pending_review')
      ON CONFLICT DO NOTHING
    `, opts.id, opts.name, opts.description, content, opts.tenant_id, opts.is_global ? 1 : 0, now, now)
    if (result.changes === 0) return { outcome: 'exists' as const }
    const { revision } = await submitPendingRevision(tx, {
      skill: { id: opts.id, tenant_id: opts.tenant_id }, action: 'create', content, files: opts.files, actor, touchesPrivilege: true, ...meta,
    })
    return { outcome: 'quarantined' as const, revision }
  })
}

/** Thrown inside the delete transaction when the live condition did not hold at the write: rolls everything back. */
class SkillNotLiveAtWrite extends Error {}

export async function deleteSkill(id: string, actor: SkillActor, meta: SkillWriteMeta = {}, guard: SkillWriteGuard = {}): Promise<boolean> {
  try {
    return await dbx.tx(async (tx) => {
      // `guard.requireLive`: see SkillWriteGuard. Decided first, so a refused delete leaves no baseline row either.
      if (guard.requireLive && !(await tx.get<{ one: number }>("SELECT 1 AS one FROM skills WHERE id = ? AND status = 'live'", id))) return false
      // The delete row keeps the last text and the file-set hash, so it is written while both still exist.
      await ensureSkillBaseline(tx, id)
      const skill = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', id)
      if (skill) await writeSkillRevision(tx, { skill, action: 'delete', actor, ...meta })
      await tx.run('DELETE FROM skill_files WHERE skill_id = ?', id)
      const changes = (await tx.run(`DELETE FROM skills WHERE id = ?${guard.requireLive ? " AND status = 'live'" : ''}`, id)).changes
      // The status condition is in the write too: if it did not hold here, the throw undoes the revision row and the file delete.
      if (guard.requireLive && changes === 0) throw new SkillNotLiveAtWrite()
      return changes > 0
    })
  } catch (err) {
    if (err instanceof SkillNotLiveAtWrite) return false
    throw err
  }
}

/** Thrown inside the global delete when a write that must have hit rows hit none or a different number: rolls everything back. */
export class SkillDeleteWroteNothing extends Error {}

/**
 * Deletes ONE GLOBAL skill (is_global = 1) in the named system context `D2_JOBS.deleteGlobalSkill`. Only a privileged context may
 * write or delete a global row, and the revision row of a global skill is refused to every tenant context (migration 0009), so
 * a caller that runs in a tenant context (the main-agent bearer: role admin, tenant default) cannot use `deleteSkill`: its
 * revision INSERT is refused (42501) and its DELETEs silently hit 0 rows.
 *
 * The DECISION is not made here. The route decided who may delete (a global admin, a `global/<x>` id) and read the row; this
 * function only lifts the context for that one transaction, and it takes the tenant the row had for the route (`expected`) and
 * filters on it and on is_global in SQL, so a row that changed between the route's read and here (another tenant, no longer
 * global, gone) is `false`, never a delete. One transaction, the row locked FIRST; the revision row (carrying the SKILL's tenant,
 * not the caller's) and the deletes are atomic. A DELETE that hits no row, or fewer files than were there, is an error that
 * rolls everything back, never a quiet 200 over a row that is still there.
 */
export async function deleteGlobalSkill(id: string, actor: SkillActor, expected: { tenant_id: string }, meta: SkillWriteMeta = {}): Promise<boolean> {
  return runAs.system(D2_JOBS.deleteGlobalSkill, () => dbx.tx(async (tx) => {
    // The lock comes first (PostgreSQL: FOR UPDATE; SQLite: the transaction lock already does this), so the checks below are made on the committed row.
    await lockSkillForRevision(tx, id)
    const skill = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ? AND is_global = 1 AND tenant_id = ?', id, expected.tenant_id)
    if (!skill) return false
    // The delete row keeps the last text and the file-set hash, so it is written while both still exist.
    await ensureSkillBaseline(tx, id)
    await writeSkillRevision(tx, { skill, action: 'delete', actor, ...meta })
    const fileCount = (await tx.all('SELECT rel_path FROM skill_files WHERE skill_id = ?', id)).length
    const filesDeleted = (await tx.run('DELETE FROM skill_files WHERE skill_id = ?', id)).changes
    if (filesDeleted !== fileCount) throw new SkillDeleteWroteNothing(`skill_files: ${filesDeleted} of ${fileCount} rows deleted`)
    const changes = (await tx.run('DELETE FROM skills WHERE id = ? AND is_global = 1 AND tenant_id = ?', id, expected.tenant_id)).changes
    if (changes !== 1) throw new SkillDeleteWroteNothing(`skills: ${changes} rows deleted, expected 1`)
    return true
  }))
}

// --- skill companion files (migration 0063, rules in src/skill-files.ts) ---

export interface SkillFileRow {
  skill_id: string
  rel_path: string
  content: Buffer
  mode: number
  created_at: number
  updated_at: number
}

export async function listSkillFiles(skillId: string): Promise<SkillFileRow[]> {
  return dbx.all<SkillFileRow>('SELECT * FROM skill_files WHERE skill_id = ? ORDER BY rel_path', skillId)
}

export async function getSkillFile(skillId: string, relPath: string): Promise<SkillFileRow | undefined> {
  return dbx.get<SkillFileRow>('SELECT * FROM skill_files WHERE skill_id = ? AND rel_path = ?', skillId, relPath)
}

export type PutSkillFileResult =
  | { outcome: 'pending'; revision: SkillRevisionRow }
  | { outcome: 'written'; file: SkillFileRow }

/**
 * Upsert one companion file. The caller has normalized rel_path and checked the size.
 *
 * `guard.gatePrivilege`: when the new file is new or different AND runnable (under scripts/, or an execute bit) --
 * the one way a companion file can touch what the skill may DO (skillTouchesPrivilege) -- it is queued as a pending
 * revision of the whole skill (the live SKILL.md text unchanged, the complete proposed file set including this one)
 * instead of written to skill_files. A non-runnable file (references/*, a plain doc) is never gated.
 */
export async function putSkillFile(
  skillId: string, relPath: string, content: Buffer, mode: number | undefined, actor: SkillActor, meta: SkillWriteMeta = {},
  guard: SkillWriteGuard = {},
): Promise<PutSkillFileResult> {
  const now = Math.floor(Date.now() / 1000)
  const sanitizedMode = sanitizeSkillFileMode(mode)
  return dbx.tx(async (tx) => {
    // The row lock comes FIRST: the privilege decision below compares the new file with the files and the SKILL.md it reads,
    // so a concurrent writer of the same skill has to have committed before they are read (PostgreSQL: one connection per
    // transaction, READ COMMITTED). SQLite: the transaction lock already does this, the statement is empty there.
    await lockSkillForRevision(tx, skillId)
    await ensureSkillBaseline(tx, skillId)
    const skill = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', skillId)

    if (guard.gatePrivilege && skill) {
      const before = await tx.all<SkillFileFacts>('SELECT rel_path, mode, content FROM skill_files WHERE skill_id = ?', skillId)
      const after = [...before.filter((f) => f.rel_path !== relPath), { rel_path: relPath, mode: sanitizedMode, content }]
      const verdict = skillTouchesPrivilege({ content: skill.content, files: before }, { content: skill.content, files: after })
      if (verdict.touches) {
        const { revision } = await submitPendingRevision(tx, {
          skill: { id: skill.id, tenant_id: skill.tenant_id },
          action: 'modify',
          content: skill.content,
          files: after.map((f): ProposedFile => ({ rel_path: f.rel_path, mode: f.mode, content: f.content })),
          actor,
          touchesPrivilege: true,
          ...meta,
        })
        return { outcome: 'pending', revision }
      }
    }

    await tx.run(`
      INSERT INTO skill_files (skill_id, rel_path, content, mode, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(skill_id, rel_path) DO UPDATE SET content = excluded.content, mode = excluded.mode, updated_at = excluded.updated_at
    `, skillId, relPath, content, sanitizedMode, now, now)
    if (skill) await writeSkillRevision(tx, { skill, action: 'file_put', actor, ...meta })
    const file = await tx.get<SkillFileRow>('SELECT * FROM skill_files WHERE skill_id = ? AND rel_path = ?', skillId, relPath) as SkillFileRow
    return { outcome: 'written', file }
  })
}

/** Insert only when the (skill, path) pair is absent: never overwrites the DB. Returns true when inserted. */
export async function seedSkillFileIfAbsent(
  skillId: string, relPath: string, content: Buffer, mode: number | undefined, actor: SkillActor, meta: SkillWriteMeta = {},
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000)
  return dbx.tx(async (tx) => {
    await ensureSkillBaseline(tx, skillId)
    const inserted = (await tx.run(`
      INSERT INTO skill_files (skill_id, rel_path, content, mode, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `, skillId, relPath, content, sanitizeSkillFileMode(mode), now, now)).changes > 0
    if (inserted) {
      const skill = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', skillId)
      if (skill) await writeSkillRevision(tx, { skill, action: 'file_seed', actor, ...meta })
    }
    return inserted
  })
}

export async function deleteSkillFile(skillId: string, relPath: string, actor: SkillActor, meta: SkillWriteMeta = {}): Promise<boolean> {
  return dbx.tx(async (tx) => {
    await ensureSkillBaseline(tx, skillId)
    const deleted = (await tx.run('DELETE FROM skill_files WHERE skill_id = ? AND rel_path = ?', skillId, relPath)).changes > 0
    if (deleted) {
      const skill = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', skillId)
      if (skill) await writeSkillRevision(tx, { skill, action: 'file_delete', actor, ...meta })
    }
    return deleted
  })
}

export async function countSkillFiles(skillId: string): Promise<number> {
  return ((await dbx.get('SELECT COUNT(*) AS n FROM skill_files WHERE skill_id = ?', skillId)) as { n: number }).n
}

/**
 * List skills visible to a caller:
 * - own skills (tenant_id = callerTenantId)
 * - skills explicitly granted via skill_tenant_access
 *
 * Fleet skills (tenant_id = 'fleet') are NOT included unless explicitly
 * granted. Pass callerTenantId = 'fleet' (admin) to see fleet skills.
 */
export async function listSkillsForTenant(callerTenantId: string): Promise<SkillRow[]> {
  // Only live skills: this is the list a tenant caller or an agent sees. The admin list is listAllSkills().
  return dbx.all<SkillRow>(`
    SELECT s.* FROM skills s
    WHERE s.tenant_id = ? AND s.status = 'live'
    UNION
    SELECT s.* FROM skills s
    JOIN skill_tenant_access sta ON sta.skill_id = s.id
    WHERE sta.tenant_id = ? AND s.status = 'live'
    ORDER BY name
  `, callerTenantId, callerTenantId)
}

/**
 * Admin: list all skills regardless of tenant AND of status (a disabled skill is listed, with its status). What reaches
 * an agent, an export or a generated file must come from listLiveSkills() instead.
 */
export async function listAllSkills(): Promise<SkillRow[]> {
  return dbx.all<SkillRow>('SELECT * FROM skills ORDER BY tenant_id, name')
}

/** Every live skill regardless of tenant: the list the generated files, the agent-facing lists and the export are built from. */
export async function listLiveSkills(): Promise<SkillRow[]> {
  return dbx.all<SkillRow>("SELECT * FROM skills WHERE status = 'live' ORDER BY tenant_id, name")
}

export interface SkillTenantAccessRow {
  skill_id: string
  tenant_id: string
  granted_by: string | null
  granted_at: number
}

export async function grantSkillAccess(skillId: string, tenantId: string, grantedBy?: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  await dbx.run(`
    INSERT INTO skill_tenant_access (skill_id, tenant_id, granted_by, granted_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(skill_id, tenant_id) DO NOTHING
  `, skillId, tenantId, grantedBy ?? null, now)
}

export async function revokeSkillAccess(skillId: string, tenantId: string): Promise<boolean> {
  return (await dbx.run('DELETE FROM skill_tenant_access WHERE skill_id = ? AND tenant_id = ?', skillId, tenantId)).changes > 0
}

export async function listSkillAccess(skillId: string): Promise<SkillTenantAccessRow[]> {
  return dbx.all<SkillTenantAccessRow>('SELECT * FROM skill_tenant_access WHERE skill_id = ?', skillId)
}

/** The ids of the skills explicitly granted to a tenant: one read for a whole list, instead of one per row. */
export async function listSkillIdsGrantedTo(tenantId: string): Promise<Set<string>> {
  const rows = await dbx.all<{ skill_id: string }>('SELECT skill_id FROM skill_tenant_access WHERE tenant_id = ?', tenantId)
  return new Set(rows.map((r) => r.skill_id))
}

// ON CONFLICT DO NOTHING: materialize a file-based skill only if no row with this id
// exists yet. Safe to run repeatedly -- never overwrites hand-edited DB rows.
export async function seedSkillIfAbsent(opts: {
  id: string
  name: string
  description: string
  content: string
  tenant_id: string
  is_global: boolean
  created_at?: number
}, actor: SkillActor, meta: SkillWriteMeta = {}, ops: Dbx | Tx = dbx): Promise<boolean> {
  // File-derived input: a row the table would reject (NOT NULL name/content/tenant_id)
  // is skipped, since ON CONFLICT DO NOTHING only absorbs key conflicts.
  if (opts.name == null || opts.content == null || opts.tenant_id == null) return false
  assertSkillContentAcceptable(stripGeneratedHeader(opts.content))
  const now = opts.created_at ?? Math.floor(Date.now() / 1000)
  // `ops`: the handle of a transaction the caller holds (the fleet import body; then a savepoint of it), else dbx.
  return ops.tx(async (tx) => {
    const result = await tx.run(`
      INSERT INTO skills (id, name, description, content, tenant_id, is_global, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
      ON CONFLICT DO NOTHING
    `, opts.id, opts.name, opts.description, stripGeneratedHeader(opts.content), opts.tenant_id, opts.is_global ? 1 : 0, now, now)
    // Only a row that was really inserted is a change; an existing skill is left alone and writes no trail.
    if (result.changes === 0) return false
    const row = await tx.get<SkillRow>('SELECT * FROM skills WHERE id = ?', opts.id) as SkillRow
    await writeSkillRevision(tx, { skill: row, action: 'seed', actor, ...meta })
    return true
  })
}

export async function countSkills(): Promise<number> {
  return ((await dbx.get('SELECT COUNT(*) AS n FROM skills')) as { n: number }).n
}

/** Live skills owned locally by one agent (id prefix 'agent/<agentId>/', per materialize-skills.ts's ID scheme). */
export async function listAgentOwnedSkills(agentId: string): Promise<SkillRow[]> {
  return dbx.all<SkillRow>(`
    SELECT * FROM skills WHERE id LIKE ? ESCAPE '\\' AND status = 'live' ORDER BY name
  `, likePrefix(`agent/${agentId}/`))
}

/** Global fleet skills (~/.claude/skills), inherited by every agent. */
export async function listGlobalFleetSkills(): Promise<SkillRow[]> {
  return dbx.all<SkillRow>(`
    SELECT * FROM skills WHERE is_global = 1 AND tenant_id = 'fleet' AND status = 'live' ORDER BY name
  `)
}
