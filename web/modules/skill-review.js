// Pure helpers of the skill revision approval list (no DOM, so the tests can call them directly).

// The line diff is a plain LCS over the lines. Past this many cells the two texts are shown whole, one under the other.
export const SKILL_REVIEW_DIFF_CELLS = 1000000

/** Line diff of two texts: {type: 'same' | 'del' | 'add', text}[], or null when the texts are too large to compare line by line. */
export function lineDiff(before, after) {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length * b.length > SKILL_REVIEW_DIFF_CELLS) return null
  const n = a.length
  const m = b.length
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const out = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: 'same', text: a[i] }); i++; j++ }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) { out.push({ type: 'del', text: a[i] }); i++ }
    else { out.push({ type: 'add', text: b[j] }); j++ }
  }
  while (i < n) { out.push({ type: 'del', text: a[i] }); i++ }
  while (j < m) { out.push({ type: 'add', text: b[j] }); j++ }
  return out
}

/**
 * The message key of a failed call to the review routes. The server's hint is English and meant for developers, so the
 * page picks its own text by status and reason. Status 0 is a network failure (fetch threw).
 */
export function skillReviewErrorKey(status, body) {
  const reason = body && body.reason
  const hint = (body && body.hint) || ''
  if (status === 0) return 'skills.review.err.network'
  if (status === 400) return 'skills.review.err.invalid'
  if (status === 403) return /submitted yourself/i.test(hint) ? 'skills.review.err.self' : 'skills.review.err.forbidden'
  if (status === 404) return 'skills.review.err.not_found'
  if (status === 409) {
    if (reason === 'not_pending') return 'skills.review.err.not_pending'
    if (reason === 'skill_not_decidable') return 'skills.review.err.skill_not_decidable'
    if (reason === 'stale_proposal') return 'skills.review.err.stale'
    return 'skills.review.err.conflict'
  }
  // the activation went through, only the copy on disk failed (decide route, 500 with this hint)
  if (status === 500 && /on-disk/i.test(hint)) return 'skills.review.err.write_error'
  return 'skills.review.err.internal'
}

/** After these statuses the open list is stale: the page reloads it and shows the message. */
export const SKILL_REVIEW_RELOAD_STATUSES = [404, 409]
