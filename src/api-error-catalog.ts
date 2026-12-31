// Canonical error token registry. All routes MUST use these values in the
// `error` field. The openapi.yaml enum is generated from this file via
// `npm run generate:error-schema`.
export const ERROR_TOKENS = [
  'not_found',
  'required',
  'invalid_value',
  'forbidden',
  'unauthorized',
  'conflict',
  'limit_exceeded',
  'internal_error',
  'parse_error',
  'not_supported',
  'timeout',
  'disabled',
  'not_live',
  'author_inactive', // not not_live: the task is live, but the user who last wrote it may no longer write schedules (an admin takes it over)
  'author_unverifiable', // as author_inactive, but the author could not be looked up right now (retry later)
  'tenant_disabled', // not disabled: the schedule itself is on, the tenant that owns it is suspended (enable the tenant)
  'managed_settings_missing',
  'upstream_error',
  // Domain tokens (canonicalized; a distinct token is justified):
  'sender_not_in_allowlist', // not forbidden: actionable differently -- add to allowlist vs acquire permission
  'federation_disabled',     // not not_supported: actionable differently -- admin enable vs API version change
  'tenant_required', // a schedule create could not tell which tenant owns the task (send tenant_id or X-Agent-Id)
  'unknown_query_parameter', // not invalid_value: parameter NAME unknown (remove/rename), vs VALUE wrong (fix value)
  'stale_revision', // not conflict: the schedule exists and is fine, but changed after the caller loaded it (reload and review again)
  'status_conflict', // not conflict: the entity exists but its status is not what the caller expected (re-read it, do not retry blindly); carries current_status
  'agent_not_allowed', // not forbidden: the caller may bind secrets, but this secret's grantee list does not name the target agent or scope (add the grantee to the list, or pick another target)
  'vault_key_unavailable', // not internal_error: the vault master key is missing, unreadable or does not open the vault -- an operator restores the key (see the server log), a plain retry does not help
] as const

export type ErrorToken = typeof ERROR_TOKENS[number]

export const VALID_TOKENS = new Set<string>(ERROR_TOKENS)

// Allowed (status, token) pairings. A token NOT listed for a given status is
// a violation. Statuses not listed here are unconstrained (pass-through).
export const ALLOWED_STATUS_TOKENS: Record<number, ReadonlyArray<ErrorToken>> = {
  400: [
    'required', 'invalid_value', 'parse_error', 'not_supported',
    'not_found', 'unknown_query_parameter', 'federation_disabled', 'tenant_required',
    // size-limit violation (body too large, quota exceeded, etc.); rate-limit stays at 429
    'limit_exceeded',
  ],
  401: ['unauthorized'],
  403: ['forbidden', 'sender_not_in_allowlist', 'agent_not_allowed'],
  404: ['not_found'],
  // disabled = operation-state conflict (entity exists but is in disabled state);
  // not_live = review-gate conflict (entity exists but is draft/pending_review,
  // distinct from disabled -- the fix is activation by an admin, not re-enabling);
  // managed_settings_missing = precondition unmet (entity exists, external config missing);
  // author_inactive / author_unverifiable = run-time author check refused a manual run (the task is live and fine,
  // its author is not / cannot be verified);
  // stale_revision = optimistic-lock miss on an activation (content changed since it was loaded);
  // status_conflict = compare-and-set miss on a status (a message that is already closed, a kanban
  // card that is no longer in the status the caller expected);
  // tenant_disabled = a manual run of a schedule whose tenant is suspended;
  // all of these are state conflicts, not malformed requests.
  409: ['conflict', 'disabled', 'not_live', 'author_inactive', 'author_unverifiable', 'tenant_disabled', 'stale_revision', 'status_conflict', 'managed_settings_missing'],
  429: ['limit_exceeded'],
  500: ['internal_error'],
  502: ['upstream_error'],
  408: ['timeout'],
  // 503 is a transient state; internal cause is valid (e.g. role resolution failure).
  // vault_key_unavailable = the vault cannot be opened until an operator restores the master key.
  503: ['timeout', 'upstream_error', 'internal_error', 'vault_key_unavailable'],
}

// Returns null if valid, or a violation string if not.
export function checkErrorResponse(
  token: string,
  status: number,
): string | null {
  if (!VALID_TOKENS.has(token)) {
    return `unknown error token: '${token}'`
  }
  const allowed = ALLOWED_STATUS_TOKENS[status]
  if (allowed && !allowed.includes(token as ErrorToken)) {
    return `token '${token}' is not allowed with HTTP ${status} ` +
           `(allowed: ${allowed.join(', ')})`
  }
  return null
}
