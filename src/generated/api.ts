// AUTO-GENERATED -- do not edit manually
// Source: docs/openapi.yaml (1.0.0)
// Generator: scripts/generate-sdk.mjs
// Run `npm run generate:sdk` to regenerate after spec changes.

// -------------------------------------------------------------------------
// Component schemas
// -------------------------------------------------------------------------

export interface DashboardUserPublic {
  id?: number;
  username?: string;
  role?: string;
  tenant_id?: string;
  /** Optional contact email. Null if not set. */
  email?: string;
  /** Optional display name shown in the profile view. Null if not set. */
  display_name?: string;
  created_at?: number;
  disabled?: boolean;
}

export interface UserProfile {
  username?: string;
  display_name?: string;
  email?: string;
  role?: 'admin' | 'agent' | 'read_only' | 'viewer';
  tenant_id?: string;
  tenant_display_name?: string;
  session_count?: number;
}

export interface VaultSecretAcl {
  /** Who may receive the secret. Empty = open (any target). Each entry is `agent:<id>` or one of `scope:project`, `scope:user`, `scope:external`.
 */
  allow: string[];
}

export interface UserProfilePatch {
  username?: string;
  display_name?: string;
  email?: string;
  role?: string;
  tenant_id?: string;
}

/** A scheduled task. Every task belongs to a tenant. */
export interface Schedule {
  name?: string;
  description?: string;
  prompt?: string;
  /** Cron expression */
  schedule?: string;
  agent?: string;
  enabled?: boolean;
  type?: 'task' | 'heartbeat' | 'command';
  status?: 'draft' | 'pending_review' | 'live';
  /** The tenant the task belongs to (`default` unless another was assigned). */
  tenantId?: string;
  command?: string;
  timeoutMs?: number;
  failThreshold?: number;
  skipIfBusy?: boolean;
  forceSend?: boolean;
  targetSession?: string;
  createdAt?: number;
  /** Fingerprint of the fields an approval covers (prompt, command, type, schedule, agent, target session, timeout, fail threshold, busy flags). Send it back as `expected_hash` when activating or adopting. */
  contentHash?: string;
  /** The verdict the run-time author check gives the task today, whatever `SCHEDULE_AUTHOR_GATE` is set to. `none`: no user-bound author (a seed, a token, an agent), nothing is checked. `ok`: the author may still write schedules. `inactive`: the author is gone, disabled, without `schedules:write`, or an agent of another tenant. `unverifiable`: the lookup failed just now. Given to every caller. */
  authorState?: 'none' | 'ok' | 'inactive' | 'unverifiable';
  /** Dashboard user id of the author. Admin callers only. */
  authorUserId?: number;
  /** Readable name of the author (user name, `token:<name>`). Admin callers only. */
  authorLabel?: string;
  /** Who activated the task last. Admin callers only. */
  activatedBy?: string;
  /** When the task was activated last, seconds since the epoch. Given to every caller. */
  activatedAt?: number;
}

export interface TenantStarterPackResult {
  ok?: boolean;
  tenant_id?: string;
  agent?: string;
  state?: 'created' | 'ok' | 'retargeted' | 'needs_agent';
  /** Why no agent could be chosen (state `needs_agent`). */
  reason?: string;
  created?: string[];
  skipped?: ({
    name?: string;
    reason?: 'exists' | 'name_conflict';
  })[];
  retargeted?: {
    name?: string;
    from?: string;
    to?: string;
  }[];
}

export interface TenantStarterPackState {
  tenant_id?: string;
  name?: string;
  exists?: boolean;
  state?: 'absent' | 'ok' | 'retarget_pending' | 'needs_agent';
  task?: {
    agent?: string;
    status?: string;
    enabled?: boolean;
  };
  resolution?: {
    agent?: string;
    reason?: 'explicit' | 'main_agent' | 'single_enabled' | 'tenant_unavailable' | 'not_serving' | 'shared' | 'ambiguous';
  };
}

export interface Error {
  /** Machine-readable snake_case error token. Canonical values are listed in the enum; additional domain-specific tokens may appear in future API versions. */
  error: 'not_found' | 'required' | 'invalid_value' | 'forbidden' | 'unauthorized' | 'conflict' | 'limit_exceeded' | 'internal_error' | 'parse_error' | 'not_supported' | 'timeout' | 'disabled' | 'not_live' | 'author_inactive' | 'author_unverifiable' | 'tenant_disabled' | 'managed_settings_missing' | 'upstream_error' | 'sender_not_in_allowlist' | 'federation_disabled' | 'tenant_required' | 'unknown_query_parameter' | 'stale_revision' | 'status_conflict' | 'agent_not_allowed' | 'vault_key_unavailable';
  /** Optional human-readable debugging note. Present when the server has extra context that helps the caller fix the request (e.g. which parameter name the filter expects, or why a value was rejected). Clients must not rely on its exact text; treat it as informational. */
  hint?: string;
  /** Name of the request field that caused the validation failure. Present on 4xx validation errors when the problem can be attributed to a single input field. */
  field?: string;
}

export interface OkResponse {
  ok: boolean;
}

export interface KanbanClaimResponse {
  ok: boolean;
  id: string;
  /** The claimant, now the card's assignee */
  assignee: string;
}

export interface ChannelBinding {
  agent_id: string;
  channel: string;
  external_id: string;
  tenant_id: string;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export interface Memory {
  id: number;
  /** Owning agent id, or "import" for imported shadow rows */
  agent_id: string;
  content: string;
  category: 'hot' | 'warm' | 'cold' | 'shared';
  keywords?: string | null;
  /** Unix timestamp (seconds) */
  created_at: number;
  /** Unix timestamp (seconds) */
  accessed_at: number;
  /** Unix timestamp (seconds) */
  updated_at?: number;
  /** Only included when agent filter active. True when the memory was updated after the agent's last read.
 */
  is_stale?: boolean;
  /** Human-readable created_at (localised) */
  created_label?: string;
  /** Human-readable accessed_at (localised) */
  accessed_label?: string;
}

export interface WorkspaceDocSearchResult {
  id: string;
  title: string;
  agent_id: string;
  tenant_id: string;
  type: 'plan' | 'brief' | 'report' | 'notes';
  task_ref?: string | null;
  doc_key?: string | null;
  /** Unix timestamp (seconds) */
  created_at: number;
  /** Unix timestamp (seconds) */
  updated_at: number;
  /** FTS5 match-highlighted excerpt of the column that matched best (the title for a title-only hit), matches wrapped in `[...]`. Null when that column is empty.
 */
  snippet: string;
}

export interface MemoryLink {
  src_id: number;
  dst_id: number;
  weight: number;
  created_at?: number;
}

export interface AgentMessage {
  id: number;
  from_agent: string;
  to_agent: string;
  content: string;
  status: 'pending' | 'delivered' | 'done' | 'failed';
  result?: string | null;
  origin_note?: string | null;
  created_at: number;
  delivered_at?: number | null;
  completed_at?: number | null;
  trace_id?: string | null;
  span_id?: string | null;
  /** Set when status="failed" resulted from an explicit executor refusal (PUT status="refused"), not a delivery/execution error. */
  refused_reason?: string | null;
  /** Unix timestamp (seconds) of the first time the router found the target session absent for this row, while it was still pending. Not a status change. */
  no_session_at?: number | null;
  /** Free-form JSON text a delegator can attach (typically alongside assign=true) to carry config/context the recipient needs to pick the task up. No fixed schema enforced yet. Missing on an assign=true message only logs a server-side warning, never blocks. */
  envelope?: string | null;
}

export interface KanbanCard {
  /** 8-character hex id */
  id: string;
  /** Human-facing sequential number */
  seq?: number;
  title: string;
  description?: string | null;
  status: 'planned' | 'in_progress' | 'waiting' | 'done';
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  assignee?: string | null;
  parent_id?: string | null;
  project?: string | null;
  created_at?: number;
  updated_at?: number;
  dispatched_at?: number | null;
  /** Where the work of the card stands. null = not stated (the default, and every card before the column existed). */
  phase?: 'plan' | 'dev' | 'gates' | 'ci' | 'review' | 'qa' | 'merge' | 'measure' | null;
  /** Whole-number percent of the card's work, 0..100. null = not stated. Anything else is refused, never rounded. */
  progress?: number | null;
  /** Who/why a status="waiting" card stalled getting here, when known. Mirrors the blackboard's blocked_by. */
  blocked_by?: string | null;
  blocked_reason?: string | null;
  /** Free-text description of what the card is currently waiting on (e.g. "PR review"). Only meaningful while status="waiting". */
  waiting_for?: string | null;
  /** Who closed out a waiting card (moved it off "waiting"), for audit. Not cleared automatically. */
  resolved_by?: string | null;
}

export interface KanbanComment {
  id: number;
  card_id: string;
  author: string;
  content: string;
  created_at: number;
}

export interface Approval {
  /** UUID */
  id: string;
  agent_id: string;
  category: string;
  action_description: string;
  /** Optional JSON payload for the action */
  action_payload?: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'timeout';
  /** The authenticated resolver; `human:session:<user>` when a human-only request was decided by a dashboard session. */
  resolved_by?: string | null;
  /** How the decision arrived. Null while pending and for rows decided before this field existed. */
  resolved_via?: 'dashboard_session' | 'bearer' | 'null' | null;
  /** 1 when the category was human-only at the time of the request (a snapshot). Such a request is decided only by a global admin dashboard session when `APPROVAL_HUMAN_ONLY_ENFORCE=1`. */
  human_only?: number;
  /** The sha256 (64 lowercase hex) of the exact action the request covers. Null when none was given. */
  content_hash?: string | null;
  /** When the approval was used up (unix seconds), null while unused. A hash-bound approval is used up at most once. */
  consumed_at?: number | null;
  /** The agent whose token used the approval up. */
  consumed_by?: string | null;
  /** The caller's own label for the use (for example the id of the send); the same label repeated by the same agent shortly after is a retry, not a second use. */
  consumed_ref?: string | null;
  /** When the official sender sealed the use (unix seconds), second phase of using an approval up (see `POST /approvals/claim`, `mode` `send`). Null while the approval is unused or only reserved by the send gate. */
  used_at?: number | null;
  /** The sender's own label of that seal; the same label repeated by the same agent shortly after is a retry. */
  used_ref?: string | null;
  timeout_at?: number | null;
  created_at: number;
  resolved_at?: number | null;
}

export interface ApprovalList {
  items: Approval[];
  /** The number of requests that match the filters, over all pages. */
  total: number;
  offset: number;
  limit: number;
  /** The number of requests per status (`pending`, `approved`, `rejected`, `timeout`). Empty for a fleet agent token, which gets no fleet-wide aggregates. */
  counts: Record<string, number>;
  /** The request that has waited longest for a decision, null when none is pending (always null for a fleet agent token). */
  oldest_pending: Approval | null;
  /** The length of the use window in seconds (`APPROVAL_CONSUME_WINDOW_S`, default 1800, 60 to 86400), counted from the decision. An approved request that is still unused after this long can no longer be used up; the dashboard marks it as lapsed. */
  window_s: number;
}

export interface ApprovalUsed {
  ok: boolean;
  /** True when this call repeated an earlier use by the same agent with the same `ref` (a retry of a lost answer); nothing was used up a second time. */
  replayed: boolean;
  /** Only with `mode` `send`. True when the sender took over the send gate's reservation, false when it reserved and sealed in one step (no gate in front). */
  adopted?: boolean;
  /** The length of the use window in seconds (`APPROVAL_CONSUME_WINDOW_S`, default 1800, 60 to 86400), counted from the decision. */
  window_s: number;
  approval: Approval;
  /** HMAC-SHA256, lowercase hex, of the text `v1|content_hash|category|agent_id|ref|consumed_at` built from the `approval` row (`ref` is its `consumed_ref`, empty when there is none; `consumed_at` is the integer seconds). The key is the 32 random bytes held as 64 hex characters in `store/.claim-signing-key`, which the server creates (mode 0600) and no route returns. The send gate and the official sender recompute it and refuse an answer without a matching `sig`, so a listener that only mirrors the request cannot pass for the dashboard. A replay of the same use carries the same `sig`. With `mode` `send` the text is `v2|content_hash|category|agent_id|used_ref|consumed_at|used_at` instead (`used_ref` is the sender's own `ref`, `used_at` the integer seconds of the seal): a gate's `v1` answer is not valid where the sender expects `v2`, nor the other way round.
 */
  sig: string;
}

/** A `409` answer to using an approval up. The row is described by its state only, never by its content. */
export interface ApprovalRefusal {
  error: 'conflict';
  /** Why nothing was used up. `already_consumed`, `not_approved`, `hash_mismatch`, `expired` (decided longer ago than `window_s`),
`not_human_decided` (approved, but not by a person in a dashboard session where the category or the row is human-only, or `email_send`)
apply to both calls. `wrong_category` is a claim answer only (a claim by hash is for `email_send`; any other category is used up by id). The claim call adds `pending` (a request for this hash is still open), `rejected` and `none` (no request ever existed for this hash),
and, with `mode` `send` only, `already_used` (the approval was reserved and the use already sealed by a sender run; the gate keeps seeing `already_consumed`).
 */
  reason: 'already_consumed' | 'already_used' | 'not_approved' | 'hash_mismatch' | 'expired' | 'not_human_decided' | 'wrong_category' | 'pending' | 'rejected' | 'none';
  window_s: number;
  /** With `reason` `pending` (claim only): the open request, so the caller does not open a second one. */
  approval_id?: string;
  /** The state of the approval the answer is about. Absent when there is none (`none`, and `wrong_category` on a claim). */
  approval?: {
    id?: string;
    status?: 'pending' | 'approved' | 'rejected' | 'timeout';
    consumed_at?: number | null;
    consumed_by?: string | null;
    consumed_ref?: string | null;
  };
}

export interface ApprovalForbidden {
  error: 'forbidden';
  /** `agent_identity_required`: the token names no agent (the shared token, a session, a device). `agent_mismatch`: the approval was requested by another agent. */
  reason: 'agent_identity_required' | 'agent_mismatch';
  hint?: string;
}

export interface ApprovalEvent {
  id: number;
  approval_id: string;
  tenant_id: string;
  /** What happened, for example `consumed`, `consume_refused`, `bearer_denied`, `owner_unreached`, `created_deduplicated` or `notify_suppressed`. */
  event: string;
  reason?: string | null;
  actor?: string | null;
  ref?: string | null;
  created_at: number;
}

export interface BlackboardRow {
  /** 8-character hex id */
  id: string;
  agent_id: string;
  /** Kanban card id (optional reference) */
  task_ref?: string | null;
  status: 'active' | 'done' | 'blocked' | 'stale' | 'assigned';
  summary: string;
  updated_at: number;
  /** Tenant this row is scoped to, derived from the agent's tenant_agent_availability assignment. "default" for fleet agents with no tenant assignment, "_multi_" for agents shared across 2+ tenants (visible to admin only). */
  tenant_id: string;
  /** Who/why this row is stuck. Only ever non-null while status="blocked" -- cleared automatically the moment status moves away from "blocked". */
  blocked_by?: string | null;
  blocked_reason?: string | null;
}

export type BlackboardRowWithSignal = BlackboardRow & {
  /** Stale-signal computed at query time (no data is modified).
"a" = agent sent a message recently but blackboard row was not updated (forgot to update).
"b" = active row unchanged for longer than the configured threshold (completion signal may be lost).
"ab" = both signals apply.
null = no signal.
 */
  signal?: 'a' | 'b' | 'ab' | 'null' | null;
}

export interface BlackboardHistoryRow {
  /** Auto-increment primary key */
  id: number;
  agent_id: string;
  /** Kanban card id at the time of the write */
  task_ref?: string | null;
  status: 'active' | 'done' | 'blocked' | 'stale' | 'assigned';
  summary: string;
  /** Unix timestamp of when this transition was recorded */
  created_at: number;
  /** Tenant this row is scoped to (see BlackboardRow.tenant_id). */
  tenant_id: string;
  /** Snapshot of the live row's blocked_by at the time this transition was recorded. */
  blocked_by?: string | null;
  blocked_reason?: string | null;
  /** Set only on the transition entry that actually resolved a blocked row (blocked -> non-blocked); null on every other entry. */
  resolved_by?: string | null;
}

export interface SkillUsageSummaryRow {
  skill_name: string;
  /** Unix timestamp of most recent use */
  last_used_at: number;
  total_count: number;
  count_30d: number;
  count_90d: number;
}

export interface DailyLog {
  agent_id?: string;
  date?: string;
  entries?: {
    content?: string;
    created_at?: number;
  }[];
}

export interface Tenant {
  /** Tenant identifier — 3-63 chars, `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$` */
  id: string;
  display_name: string;
  /** Unix timestamp (seconds) */
  created_at: number;
  /** Unix timestamp when disabled; null when active */
  disabled_at: number;
}

export interface PartnerSender {
  /** Sanitized sender identifier — `[a-zA-Z0-9_-]`, 1-63 chars */
  sender_id: string;
  tenant_id: string;
  display_name: string;
  /** Username of the admin who created this record */
  created_by: string;
  /** Unix timestamp (seconds) */
  created_at: number;
  /** Unix timestamp when soft-deleted; null when active */
  disabled_at: number;
}

/** One entry of the write trail of a skill. Hashes only; the text and the file bytes are never returned. */
export interface SkillRevision {
  /** Number of the revision within the skill, from 1, without gaps. */
  seq: number;
  action: 'baseline' | 'create' | 'modify' | 'seed' | 'delete' | 'file_put' | 'file_delete' | 'file_seed' | 'revoke';
  /** SHA-256 (hex) of the stored SKILL.md text after this revision. */
  content_sha256?: string;
  /** SHA-256 of the SKILL.md text in the revision before this one; null for the first. */
  prev_sha256?: string;
  /** SHA-256 of the sorted (path, mode, content hash) list of the companion files; null when the skill has none. */
  files_sha256?: string;
  /** True when a companion file lives under scripts/ or is executable. */
  has_scripts: boolean;
  /** operator: the write was made with the operator's own named admin token. Rows written before it existed keep their kind. */
  author_kind: 'human' | 'agent' | 'import' | 'system' | 'operator';
  author_id?: string;
  source_ref?: string;
  reason?: string;
  created_at: number;
}

export interface WorkspaceDoc {
  id: string;
  agent_id: string;
  tenant_id: string;
  doc_key?: string;
  title: string;
  content?: string;
  content_type: 'text' | 'code' | 'binary';
  type: 'plan' | 'brief' | 'report' | 'notes';
  task_ref?: string;
  size_bytes: number;
  last_accessed_at?: number;
  created_at: number;
  updated_at: number;
  /** Base64-encoded binary content (binary docs only, GET /:id response) */
  content_blob_b64?: string;
}

export interface SaveWorkspaceDocInput {
  agent_id: string;
  /** If provided, upserts on (agent_id, doc_key) */
  doc_key?: string;
  title: string;
  content?: string;
  content_type: 'text' | 'code' | 'binary';
  type: 'plan' | 'brief' | 'report' | 'notes';
  task_ref?: string;
  /** Required for binary content_type; base64-encoded blob */
  content_blob_b64?: string;
}

// -------------------------------------------------------------------------
// Utility types
// -------------------------------------------------------------------------

/** Generic paginated response wrapper (not yet used by the spec but available for consumers) */
export type PaginatedResponse<T> = { items: T[]; total: number; cursor?: string }

// -------------------------------------------------------------------------
// Per-operation request / response aliases
// -------------------------------------------------------------------------

export type ListMemoriesResponse = Memory[] | {
  memories: Memory[];
  workspace_docs: WorkspaceDocSearchResult[];
} | {
  memories: Memory[];
  /** Total matching rows, unbounded by limit */
  total: number;
  offset: number;
  limit: number;
}

export type ListStaleMemoriesResponse = Memory[]

export type ListMemoryLinksResponse = MemoryLink[]

export type RecordMemoryReadEventRequest = {
  agent_id: string;
  memory_id: number;
  context?: 'heartbeat' | 'search' | 'direct';
} | {
  reads: ({
    agent_id: string;
    memory_id: number;
    context?: 'heartbeat' | 'search' | 'direct';
  })[];
}
export type RecordMemoryReadEventResponse = OkResponse

export type ResortMemoriesResponse = OkResponse & Record<string, unknown>

export type MaintainMemoryLinksResponse = OkResponse & {
  reembedded?: number;
  linksCreated?: number;
  /** Memories whose links could not be written (their links are rolled back); the run went on without them, see the dashboard log. A few failures still answer 200. */
  linksFailed?: number;
  /** Memories the run tried to link, the denominator of linksFailed. */
  memoriesAttempted?: number;
  linksPruned?: number;
  orphans?: number;
}

export type GetMemoryResponse = Memory

export type UpdateMemoryResponse = OkResponse

export type DeleteMemoryResponse = OkResponse

export type GetMemoryVersionsResponse = Record<string, unknown>[]

export type GetMemoryDetailResponse = Memory & {
  read_count?: number;
  neighbors?: Record<string, unknown>[];
  tier_history?: Record<string, unknown>[];
  import_meta?: Record<string, unknown> | null;
}

export type ListMessagesResponse = AgentMessage[]

export type SendMessageResponse = AgentMessage

export type ListMessageThreadsResponse = Record<string, unknown>[]

export type GetMessageBacklogResponse = Record<string, unknown>[]

export type UpdateMessageStatusResponse = OkResponse

export type ListKanbanCardsResponse = KanbanCard[]

export type CreateKanbanCardResponse = KanbanCard

export type GetKanbanCardResponse = KanbanCard

export type UpdateKanbanCardResponse = OkResponse

export type DeleteKanbanCardResponse = OkResponse

export type ClaimKanbanCardResponse = KanbanClaimResponse

export type MoveKanbanCardResponse = OkResponse

export type ListKanbanCardCommentsResponse = KanbanComment[]

export type AddKanbanCardCommentResponse = KanbanComment

export type ListKanbanLabelsResponse = Record<string, unknown>[]

export type ListKanbanProjectsResponse = Record<string, unknown>[]

export type ListKanbanAssigneesResponse = string[]

export type ListArchivedKanbanCardsResponse = KanbanCard[]

export type ListApprovalsResponse = ApprovalList

export type CreateApprovalResponse = Approval & {
  deduplicated: boolean;
}

export type GetApprovalResponse = Approval

export type ResolveApprovalResponse = Approval

export type ClaimApprovalResponse = ApprovalUsed

export type ConsumeApprovalResponse = ApprovalUsed

export type ListBlackboardResponse = BlackboardRowWithSignal[]

export type ListBlackboardHistoryResponse = BlackboardHistoryRow[]

export type GetDailyLogResponse = DailyLog

export type AppendDailyLogResponse = OkResponse

export type ListDailyLogDatesResponse = string[]

export type ListSkillUsageResponse = {
  id?: number;
  agent_id?: string;
  skill_name?: string;
  trigger_type?: 'tool_call' | 'skill_read';
  session_id?: string | null;
  created_at?: number;
  /** Usage path that produced the row. Rows written before the column existed are reported with the value derived from trigger_type (tool_call -> skill_tool, skill_read -> read_tool). schedule is written by the schedule runner when a delivered task has the name of a skill of the agent; POST does not accept it. */
  source?: 'skill_tool' | 'read_tool' | 'bash_read' | 'bash_script' | 'api_read' | 'slash' | 'schedule';
}[]

export type RecordSkillUsageResponse = OkResponse

export type GetSkillUsageSummaryResponse = SkillUsageSummaryRow[]

export type GetSkillUsageStatsResponse = Record<string, unknown>[]

export type ListGlobalSkillsResponse = {
  name?: string;
  label?: string;
  description?: string;
  keywords?: string[];
  mtime?: number;
}[]

export type ListLocalSkillsResponse = Record<string, unknown>[]

export type ListAgentsResponse = {
  id?: string;
  display_name?: string;
  model?: string;
  running?: boolean;
  /** The launch's own channel rule (a token of the agent's provider, or the legacy Telegram token). Presence only, never the token value. */
  hasChannel?: boolean;
}[]

export type ListAgentActivityResponse = {
  name: string;
  isMain: boolean;
  /** The tmux session exists (true for a `dead` session too). */
  running: boolean;
  state: 'stopped' | 'dead' | 'working' | 'idle' | 'unknown' | 'error' | 'unreachable';
  /** The permission mode the agent is sitting in, as read from the pane; null when not running. */
  mode: string;
  /** The last few non-empty output lines of the pane. */
  tail: string[];
}[]

export type UpdateAgentConfigResponse = OkResponse

export type DeleteAgentResponse = OkResponse

export type ListSchedulesResponse = Schedule[]

export type ListPendingSchedulesResponse = Record<string, unknown>[]

export type ListScheduledAgentsResponse = {
  /** Agent id, the value a schedule's `agent` takes */
  name: string;
  /** Display name */
  label: string;
  /** Avatar URL */
  avatar: string;
}[]

export type ListScheduleRunsResponse = {
  /** Run time, milliseconds since the epoch */
  ts?: number;
  /** Outcome of the run, for example `fired`, `error` or `skipped`. A due occurrence the scheduler held back is recorded instead of run: `skipped_not_live` (a draft, or a task held for a new review), `skipped_disabled` (switched off in a mass event) and `skipped_tenant_mismatch` (the task's tenant and agent no longer fit together: the agent was switched off for the tenant, the tenant was disabled, or the agent is gone), `skipped_author_inactive` (the user who last wrote the task may no longer write schedules) and `skipped_author_unverifiable` (the author could not be checked at that moment, so the task did not run). */
  status?: string;
  /** Estimated token use of the run, null when it cannot be estimated */
  tokens_est?: number;
}[]

export type ListIdeasResponse = Record<string, unknown>[]

export type ListIdeaCategoriesResponse = string[]

export type SaveWorkspaceDocRequest = SaveWorkspaceDocInput
export type SaveWorkspaceDocResponse = WorkspaceDoc

export type GetWorkspaceDocResponse = WorkspaceDoc

export type PatchWorkspaceDocResponse = WorkspaceDoc

export type ListArtifactsResponse = Record<string, unknown>[]

export type ListTokenUsageResponse = Record<string, unknown>[]

export type RecordTokenUsageResponse = OkResponse

export type GetTokenUsageSummaryResponse = Record<string, unknown>[]

export type GetTokenUsageTimelineResponse = Record<string, unknown>[]

export type GetTokenUsageModelDistResponse = Record<string, unknown>[]

export type GetTokenUsageToolStatsResponse = Record<string, unknown>[]

export type ListConnectorsResponse = Record<string, unknown>[]

export type RefreshConnectorsResponse = OkResponse

export type ListExternalPathsResponse = string[]

export type AddExternalPathResponse = OkResponse

export type RemoveExternalPathResponse = OkResponse

export type ListGithubReposResponse = Record<string, unknown>[]

export type ListRecallDatesResponse = string[]

export type UpdateAutonomyLevelResponse = OkResponse

export type UpdateModelProfileMapEntryResponse = OkResponse

export type CreateTenantResponse = Tenant

export type UpdateTenantResponse = Tenant

export type GetTenantStarterPackResponse = TenantStarterPackState

export type CreateTenantStarterPackResponse = TenantStarterPackResult

export type CreateUserResponse = DashboardUserPublic

export type UpdateUserResponse = DashboardUserPublic

export type CreatePartnerSenderResponse = PartnerSender

export type DisablePartnerSenderResponse = OkResponse

export type SetChannelBindingResponse = ChannelBinding

export type DeleteChannelBindingResponse = OkResponse

export type ListBackgroundTasksResponse = Record<string, unknown>[]

export type ListToolLogResponse = Record<string, unknown>[]

export type GetMeResponse = UserProfile

export type PatchMeResponse = UserProfilePatch

export type GetVaultSecretAclResponse = VaultSecretAcl

export type PutVaultSecretAclRequest = VaultSecretAcl
export type PutVaultSecretAclResponse = VaultSecretAcl
