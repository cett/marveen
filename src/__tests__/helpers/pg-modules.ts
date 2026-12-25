// The partition of the `useTestDb` test files for the PostgreSQL module run (`npm run test:pg-modules`).
//
// Every test file that imports helpers/with-test-db is in exactly ONE list: `PORTED` (PostgreSQL only: it runs in PG mode,
// MARVEEN_TEST_DB=pg, in the PG module run, and the default suite leaves it out) or `EXCLUDED` with a reason code.
// A new useTestDb file in neither list is a red test (pg-modules-partition.test.ts), so the PG run cannot lose a file
// without anybody deciding it, and the number of EXCLUDED files may only go down (EXCLUDED_BASELINE, lowered by hand in
// the commit that ports a module).
//
// Reason codes:
//   fts               needs FTS5 (MATCH, the *_fts tables): Phase 3
//   vec               needs sqlite-vec / vec0: Phase 3
//   p2-4-concurrency  the test is about SQLite's one-connection concurrency semantics: replaced in P2-4
//   boot-twin         the boot chain (synchronous, 14 twins): P2-5
//   sqlite-only       the files whose subject is the SQLite side of the facade or of the test harness itself
//                     (db-facade-backend, with-test-db): they stay SQLite by design
//   sync-cache        the synchronous in-memory cache and its loader (db-config-cache, db-model-profile-map-cache):
//                     they move with the async cache load, not with a module
//   (the codes of the first run are assigned from the file text and the failure classes, not file by file: a
//   wave that takes a module revisits its files)
//   raw-db            the test or the module under test still reads the raw SQLite handle or a synchronous cache
//   unported-sql      SQL that has no common text for both dialects yet (a module still to be ported)
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

export type ExcludeReason = 'fts' | 'vec' | 'p2-4-concurrency' | 'boot-twin' | 'sqlite-only' | 'sync-cache' | 'raw-db' | 'unported-sql'

/** Test files (relative to the repository root, `/` separators) that also run in PG mode. */
export const PORTED: readonly string[] = [
  'src/__tests__/skill-sync-route.test.ts',
  'src/__tests__/skills-sql-isolation.test.ts',
  'src/__tests__/skills-ui-from-db.test.ts',
  'src/__tests__/skill-revoke.test.ts',
  'src/__tests__/skill-status-lists.test.ts',
  'src/__tests__/skill-sync-fleet-token.test.ts',
  'src/__tests__/skill-revision-state-staleness.test.ts',
  'src/__tests__/skill-revisions-routes.test.ts',
  'src/__tests__/skill-revisions-writers.test.ts',
  'src/__tests__/schedules-adopt-tick.test.ts',
  'src/__tests__/schedules-author-route.test.ts',
  'src/__tests__/schedules-rbac-route-guards.test.ts',
  'src/__tests__/schedules-rereview-route.test.ts',
  'src/__tests__/schedules-tenant-create.test.ts',
  'src/__tests__/skill-dropped-file-quarantine.test.ts',
  'src/__tests__/skill-field-types.test.ts',
  'src/__tests__/skill-import-quarantine.test.ts',
  'src/__tests__/skill-privilege-gate.test.ts',
  'src/__tests__/skill-revision-decide.test.ts',
  'src/__tests__/session-only-user-routes.test.ts',
  'src/__tests__/rbac-mode-settings-route.test.ts',
  'src/__tests__/rbac-put-mapping.test.ts',
  'src/__tests__/rbac-shadow-log.test.ts',
  'src/__tests__/telemetry-tenant.test.ts',
  'src/__tests__/tenant-delete-cleanup.test.ts',
  'src/__tests__/tenant-listing-pagination.test.ts',
  'src/__tests__/tenant-main-agent.test.ts',
  'src/__tests__/heartbeat-summary-roles.test.ts',
  'src/__tests__/heartbeat-summary-tenant.test.ts',
  'src/__tests__/homoglyph-gate.test.ts',
  'src/__tests__/hook-audit-route.test.ts',
  'src/__tests__/rbac-crosstenant.test.ts',
  'src/__tests__/rbac-mode.test.ts',
  'src/__tests__/rbac-mode-failing-sinks.test.ts',
  'src/__tests__/approval-consume.test.ts',
  'src/__tests__/approval-human-boundary-pins.test.ts',
  'src/__tests__/approval-owner-notice.test.ts',
  'src/__tests__/approval-send-mode.test.ts',
  'src/__tests__/approval-timeout.test.ts',
  'src/__tests__/approvals-agent-bound-admin-own-id.test.ts',
  'src/__tests__/approvals-consume-routes.test.ts',
  'src/__tests__/approvals-decide-scope-route.test.ts',
  'src/__tests__/approvals-email-send.test.ts',
  'src/__tests__/approvals-journal-faults.test.ts',
  'src/__tests__/approvals-main-agent-self-approval.test.ts',
  'src/__tests__/approvals-notify.test.ts',
  'src/__tests__/approvals-schema-0080.test.ts',
  'src/__tests__/approvals-timeout-route.test.ts',
  'src/__tests__/approvals-write-admin-only.test.ts',
  'src/__tests__/background-task-tx-tenant.test.ts',
  'src/__tests__/daily-log-routes.test.ts',
  'src/__tests__/db-tenant-agent-availability.test.ts',
  'src/__tests__/db-tenant-channel-bindings.test.ts',
  'src/__tests__/egress-allowlist-routes.test.ts',
  'src/__tests__/vault-tenant-routes.test.ts',
  'src/__tests__/vault-ssh-routes.test.ts',
  'src/__tests__/approvals-list-window.test.ts',
  'src/__tests__/heartbeat-hot-memories-tenant.test.ts',
  'src/__tests__/kanban-id-routes-tenant.test.ts',
  'src/__tests__/schedules-tenant-put-guard.test.ts',
  'src/__tests__/db-context-route.test.ts',
  'src/__tests__/db-cost-budgets-month.test.ts',
  'src/__tests__/db-dashboard-user-delete-case.test.ts',
  'src/__tests__/db-login-gateway.test.ts',
  'src/__tests__/db-like-case-vault.test.ts',
  'src/__tests__/db-like-case-sessions.test.ts',
  'src/__tests__/db-like-case-agents.test.ts',
  'src/__tests__/db-like-case-import.test.ts',
  'src/__tests__/db-like-case-workspace.test.ts',
  'src/__tests__/db-like-case-search.test.ts',
  'src/__tests__/db-token-usage-prune-local-day.test.ts',
  'src/__tests__/hook-audit-body-trace.test.ts',
  'src/__tests__/schedules-author-db.test.ts',
  'src/__tests__/agent-state-route.test.ts',
  'src/__tests__/auth-path-failure-modes.test.ts',
  'src/__tests__/egress-allowlist-quarantine-seed-supplement.test.ts',
  'src/__tests__/import-crawler-blank-source.test.ts',
  'src/__tests__/import-db-helpers.test.ts',
  'src/__tests__/import-strip-markup-entities.test.ts',
  'src/__tests__/refuse-write.test.ts',
  'src/__tests__/fleet-import-rows-handle.test.ts',
  'src/__tests__/fleet-import-body-handle.test.ts',
  'src/__tests__/fleet-import-apply-both-engines.test.ts',
  'src/__tests__/kanban-seq.test.ts',
  'src/__tests__/otel-span-upsert-export-mark.test.ts',
  'src/__tests__/tool-calls-insertion-order.test.ts',
  'src/__tests__/token-usage-sums.test.ts',
  'src/__tests__/token-shadow-totals.test.ts',
  'src/__tests__/task-run-history-tokens.test.ts',
  'src/__tests__/heartbeat-db-readers.test.ts',
  'src/__tests__/api-tokens-tx-handle.test.ts',
  'src/__tests__/db-config-cache.test.ts',
  'src/__tests__/db-model-profile-map-cache.test.ts',
  'src/__tests__/db-context.test.ts',
  'src/__tests__/db-read-then-write-transactions.test.ts',
  'src/__tests__/retention-sweep-tx-handle.test.ts',
  'src/__tests__/prune-token-usage-tx-handle.test.ts',
  'src/__tests__/approval-human-only.test.ts',
  'src/__tests__/otel-logs-trace.test.ts',
  'src/__tests__/kanban-correlate-usage.test.ts',
  'src/__tests__/like-escape-remaining-searches.test.ts',
  'src/__tests__/audit-retention-prune-journals.test.ts',
  'src/__tests__/db-overview.test.ts',
  'src/__tests__/import-crawler-run-due.test.ts',
  'src/__tests__/import-crawler-tenant.test.ts',
  'src/__tests__/import-crawler-tenant-block.test.ts',
  'src/__tests__/daily-digest-tenant.test.ts',
  'src/__tests__/kanban-tx-handle-audit.test.ts',
  'src/__tests__/memories-content-not-blank.test.ts',
  'src/__tests__/tenant-gate-status-route.test.ts',
  'src/__tests__/db-device-keys.test.ts',
  'src/__tests__/observability-model-tool-stats.test.ts',
  'src/__tests__/audit-log-trace-filter.test.ts',
  'src/__tests__/interleave-helper.test.ts',
  'src/__tests__/dashboard-user-last-admin-lock.test.ts',
  'src/__tests__/dashboard-user-first-admin.test.ts',
  'src/__tests__/sessions-async-facade.test.ts',
  'src/__tests__/skill-revision-seq-lock.test.ts',
  'src/__tests__/skill-decide-lock.test.ts',
  'src/__tests__/misc-bgtask-atomic-lock.test.ts',
  'src/__tests__/approval-create-once-lock.test.ts',
  'src/__tests__/approval-claim-replay.test.ts',
  'src/__tests__/channel-drift-lock.test.ts',
  'src/__tests__/skill-usage-dedup-lock.test.ts',
  'src/__tests__/approval-replay-scope.test.ts',
  'src/__tests__/approval-consume-race.test.ts',
  'src/__tests__/api-token-rotate-race.test.ts',
  'src/__tests__/vault-ssh-delete-race.test.ts',
  'src/__tests__/api-token-replace-race.test.ts',
  'src/__tests__/approval-request-count-scope.test.ts',
  'src/__tests__/agents-w36-concurrency.test.ts',
  'src/__tests__/tenant-bindings-facade.test.ts',
  'src/__tests__/kanban-audit-after-commit.test.ts',
  'src/__tests__/import-crawler-overlap.test.ts',
  'src/__tests__/misc-concurrency.test.ts',
  'src/__tests__/audit-async-writers.test.ts',
  'src/__tests__/audit-retention-prune.test.ts',
  'src/__tests__/approval-vault-concurrency.test.ts',
  'src/__tests__/approval-vault-statements.test.ts',
  'src/__tests__/auth-session-lane.test.ts',
  'src/__tests__/db-api-tokens-rotate.test.ts',
  'src/__tests__/telemetry-facade-overlap.test.ts',
  'src/__tests__/vault-facade-overlap.test.ts',
  'src/__tests__/db-agent-state-facade.test.ts',
  'src/__tests__/memory-fts.test.ts',
  'src/__tests__/artifacts-fts.test.ts',
  'src/__tests__/workspace-docs-fts-pg.test.ts',
  'src/__tests__/tx-locks.test.ts',
  'src/__tests__/fts-rank-normalization.test.ts',
  'src/__tests__/workspace-artifact-phrase-w2.test.ts',
  'src/__tests__/workspace-artifact-phrase-w2c.test.ts',
  'src/__tests__/workspace-owner-check.test.ts',
  'src/__tests__/db-import-transactions.test.ts',
  'src/__tests__/import-tx-handle.test.ts',
  'src/__tests__/like-escape-memory-searches.test.ts',
  'src/__tests__/tenant-scoped-db.test.ts',
  'src/__tests__/vector-recency-boost.test.ts',
  'src/__tests__/vector-memory-reads.test.ts',
  'src/__tests__/db-cost-budgets-file-import.test.ts',
  'src/__tests__/db-claude-plans-seed.test.ts',
  'src/__tests__/token-bootstrap.test.ts',
  'src/__tests__/audit-trace-columns.test.ts',
  'src/__tests__/api-token-enroll-race.test.ts',
  'src/__tests__/db-cost-budgets-fractional-amount.test.ts',
  'src/__tests__/kanban-title-lookup-tenant.test.ts',
  'src/__tests__/kanban-create-sort-tenant.test.ts',
  'src/__tests__/channel-coordinator-ingest.test.ts',
  'src/__tests__/team-tenant-view-data.test.ts',
  'src/__tests__/channel-coordinator-sender-gate.test.ts',
  'src/__tests__/channel-coordinator-gate-alert.test.ts',
  'src/__tests__/channel-coordinator-nul-and-drop.test.ts',
  'src/__tests__/hooks-tenant-route.test.ts',
  'src/__tests__/hooks-tenant-context-bootstrap.test.ts',
  'src/__tests__/hooks-watchdog-facts-route.test.ts',
  'src/__tests__/hooks-gate-audit-route.test.ts',
  // the real Python hooks against the real routes (PostgreSQL mode is their only data path); expectations pinned, not read back
  'src/__tests__/hooks-gate-audit-python-real-route.test.ts',
  'src/__tests__/hooks-tenant-python-real-route.test.ts',
  'src/__tests__/skill-content-ceiling.test.ts',
  'src/__tests__/schedule-skill-usage.test.ts',
  'src/__tests__/skill-home.test.ts',
  'src/__tests__/admin-global-only.test.ts',
  'src/__tests__/fleet-live-route.test.ts',
  'src/__tests__/fleet-live-sources.test.ts',
  'src/__tests__/blackboard-tenant.test.ts',
  'src/__tests__/approvals.test.ts',
  'src/__tests__/db-skill-revisions.test.ts',
  'src/__tests__/tenant-scope.test.ts',
  'src/__tests__/token-lifecycle.test.ts',
  'src/__tests__/messages-close-cas.test.ts',
  'src/__tests__/memories-enforce-scope.test.ts',
  'src/__tests__/memories-docs-agent-filter.test.ts',
  'src/__tests__/db-vault-secret-acl.test.ts',
  'src/__tests__/vault-delete-tenant-bindings.test.ts',
  'src/__tests__/vault-ssh-keys-routes.test.ts',
  'src/__tests__/db-vault-bindings.test.ts',
  'src/__tests__/memories-get-agent-id-alias.test.ts',
  'src/__tests__/agent-settings-rbac.test.ts',
  'src/__tests__/channel-coordinator-handoff-tenant.test.ts',
  'src/__tests__/conversation-ledger-route.test.ts',
  'src/__tests__/workspace-docs-content-search.test.ts',
  'src/__tests__/agent-tokens-issue.test.ts',
  'src/__tests__/agent-tokens-rotate-shared.test.ts',
  'src/__tests__/fleet-agent-tokens.test.ts',
  'src/__tests__/fleet-import-autonomy-gate.test.ts',
  'src/__tests__/fleet-transfer-vault-refs.test.ts',
  'src/__tests__/fleet-transfer-vault-ssh.test.ts',
  'src/__tests__/agent-tokens-check.test.ts',
  'src/__tests__/conversation-ledger-tenant.test.ts',
  'src/__tests__/vector-memory-facade.test.ts',
  'src/__tests__/messages-declared-from.test.ts',
  'src/__tests__/messages-from-token-bound.test.ts',
  'src/__tests__/messages-reserved-marker.test.ts',
  'src/__tests__/server-markers.test.ts',
  'src/__tests__/federation-delegation-feedback.test.ts',
  'src/__tests__/federation-disable-failure.test.ts',
  'src/__tests__/federation-peer-mutations-concurrent.test.ts',
  'src/__tests__/federation-inbox.test.ts',
  'src/__tests__/federation-lifecycle.test.ts',
  'src/__tests__/sender-routing-drain-inbox.test.ts',
  'src/__tests__/sender-routing-refusal-notice.test.ts',
  'src/__tests__/sender-routing-self-message.test.ts',
  'src/__tests__/sender-routing-tenant-trust.test.ts',
  'src/__tests__/sender-routing-wire-in.test.ts',
  'src/__tests__/sender-route-audit-route.test.ts',
  'src/__tests__/kanban-archived-projects-tenant.test.ts',
  'src/__tests__/kanban-authz-await.test.ts',
  'src/__tests__/kanban-parent-tenant.test.ts',
  'src/__tests__/federation-config.test.ts',
  'src/__tests__/kanban-assignee-tenant.test.ts',
  'src/__tests__/auth-gate.test.ts',
  'src/__tests__/auth-routes.test.ts',
  'src/__tests__/auth-sessions.test.ts',
  'src/__tests__/auth-recovery.test.ts',
  'src/__tests__/auth-device-keys.test.ts',
  'src/__tests__/auth-status-human-only-flag.test.ts',
  'src/__tests__/token-blank-tenant.test.ts',
  'src/__tests__/browser-enroll-route.test.ts',
  'src/__tests__/token-identity-gate-http.test.ts',
  'src/__tests__/tenantless-user-rule.test.ts',
  'src/__tests__/bridge-enroll.test.ts',
  'src/__tests__/token-identity-enforce.test.ts',
  'src/__tests__/settings-route-db-only-write.test.ts',
  'src/__tests__/token-shadow-caller-config.test.ts',
  'src/__tests__/token-shadow-refused.test.ts',
  'src/__tests__/token-shadow-wiring.test.ts',
  'src/__tests__/user-create-duplicate-race.test.ts',
  'src/__tests__/token-shadow.test.ts',
]

/** Test files (same form) that do not, each with the reason. */
export const EXCLUDED: Readonly<Record<string, ExcludeReason>> = {
  'src/__tests__/db-facade-backend.test.ts': 'sqlite-only',
  'src/__tests__/with-test-db.test.ts': 'sqlite-only',
}

/** The number of EXCLUDED files the partition test accepts. It only goes down. */
export const EXCLUDED_BASELINE = 2

/** A file uses useTestDb when it imports the helper AND calls useTestDb( (a file that only imports resetDbTestState or testDbMode does not). */
const IMPORT = /from\s+['"][^'"]*helpers\/with-test-db(\.js)?['"]/
const CALL = /\buseTestDb\s*\(/
const MARKER = { test: (src: string): boolean => IMPORT.test(src) && CALL.test(src) }

function walk(dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue
      walk(p, out)
    } else if (e.name.endsWith('.test.ts') && !e.name.endsWith('.pg.test.ts')) {
      out.push(p)
    }
  }
}

/** Every `*.test.ts` under src/ that imports the with-test-db helper (a mention in a comment does not count), sorted. */
export function listUseTestDbFiles(root: string): string[] {
  const all: string[] = []
  walk(path.join(root, 'src'), all)
  return all
    .filter((f) => MARKER.test(readFileSync(f, 'utf-8')))
    .map((f) => path.relative(root, f).split(path.sep).join('/'))
    .sort()
}
