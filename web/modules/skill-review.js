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

// Characters a reader cannot see but the text carries: C0/C1 controls (tab and newline excepted), a bare CR, soft hyphen,
// Arabic letter mark, zero-width and bidi controls, word joiner and the isolates, BOM, variation selectors, language tags.
const HIDDEN_RE_SOURCE = '[\\u0000-\\u0008\\u000B\\u000C\\r\\u000E-\\u001F\\u007F-\\u009F\\u00AD\\u061C\\u180E\\u200B-\\u200F' +
  '\\u2028\\u2029\\u202A-\\u202E\\u2060-\\u206F\\uFE00-\\uFE0F\\uFEFF\\u{E0000}-\\u{E007F}\\u{E0100}-\\u{E01EF}]'

/** The text with every hidden character replaced by a visible [U+XXXX] mark, so the reviewer reads what is there. */
export function visibleText(text) {
  return String(text).replace(new RegExp(HIDDEN_RE_SOURCE, 'gu'), (c) =>
    `[U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`)
}

/** True when the text holds at least one hidden character (the page shows a warning then). */
export function hasHiddenChars(text) {
  return new RegExp(HIDDEN_RE_SOURCE, 'u').test(String(text))
}

/**
 * What one proposed companion file is, for the page: its text when it is UTF-8 text, else its size only. The bytes come
 * from the detail route (content_base64). `mode` is the file mode, shown in octal.
 */
export function describeProposedFile(file) {
  const bytes = typeof Buffer !== 'undefined'
    ? Buffer.from(file.content_base64 || '', 'base64')
    : Uint8Array.from(atob(file.content_base64 || ''), (c) => c.charCodeAt(0))
  let text = null
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    text = null
  }
  return {
    path: file.rel_path,
    mode: Number(file.mode).toString(8),
    size: bytes.length,
    text,
  }
}

/** The description a SKILL.md frontmatter names, or '' (the same one-line rule the server uses). */
export function frontmatterDescriptionOf(text) {
  const fm = String(text || '').match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---/)
  if (!fm) return ''
  const line = fm[1].match(/^description:[ \t]*(.+)$/im)
  if (!line) return ''
  const val = line[1].trim()
  const quoted = val.match(/^(["'])(.*)\1$/)
  return quoted ? quoted[2] : val
}

/**
 * What a proposal changes, for the page header and the empty-diff message: the text, the companion files and the
 * description. A proposal that changes no text but writes files or a description is NOT "no difference".
 */
export function reviewChanges({ before, after, files, currentDescription, proposedDescription }) {
  const textChanged = before !== after
  const fileCount = (files || []).length
  const descriptionChanged = proposedDescription != null && proposedDescription !== '' && proposedDescription !== currentDescription
  return {
    textChanged,
    fileCount,
    descriptionChanged,
    noDiff: !textChanged && fileCount === 0 && !descriptionChanged,
  }
}
