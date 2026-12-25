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

// Characters a reader cannot see or that do not read as written: every control, format, private-use, surrogate and
// line/paragraph separator, every other space (Zs except the plain space), every Default_Ignorable_Code_Point (fillers,
// combining grapheme joiner, variation selectors, tags, bidi and zero-width marks), and the Braille blank. Tab and
// newline are the only controls that stay. The property set, not a fixed list, is what keeps a new code point covered.
const HIDDEN_ONE = /(?![\t\n\u0020])[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\u2800]/u

/** The text with every hidden character replaced by a visible [U+XXXX] mark, so the reviewer reads what is there. */
export function visibleText(text) {
  return String(text).replace(new RegExp(HIDDEN_ONE.source, 'gu'), (c) =>
    `[U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`)
}

/** True when the text holds at least one hidden character (the page shows a warning then). */
export function hasHiddenChars(text) {
  return HIDDEN_ONE.test(String(text))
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
export function reviewChanges({ before, after, files, liveFiles, currentDescription, proposedDescription }) {
  const textChanged = before !== after
  const fc = compareFiles(liveFiles, files)
  const fileCount = fc.added.length + fc.modified.length + fc.removed.length
  // the same rule as the server: a proposal with a description (even an empty one) changes the live one when it differs
  const descriptionChanged = proposedDescription != null && proposedDescription !== currentDescription
  return {
    textChanged,
    fileCount,
    descriptionChanged,
    files: fc,
    noDiff: !textChanged && fileCount === 0 && !descriptionChanged,
  }
}

/**
 * The companion files of a proposal against the live ones, by path: added (proposed, not live), modified (both, other
 * bytes or mode), removed (live, the proposal leaves it out: the activation deletes it), unchanged. Added and modified
 * carry the proposed entry, removed the live one.
 */
export function compareFiles(liveFiles, proposedFiles) {
  const live = new Map((liveFiles || []).map((f) => [f.rel_path, f]))
  const proposed = new Map((proposedFiles || []).map((f) => [f.rel_path, f]))
  const added = []
  const modified = []
  const unchanged = []
  const removed = []
  for (const [path, p] of proposed) {
    const l = live.get(path)
    if (!l) added.push(p)
    else if (l.content_base64 !== p.content_base64 || Number(l.mode) !== Number(p.mode)) modified.push(p)
    else unchanged.push(p)
  }
  for (const [path, l] of live) if (!proposed.has(path)) removed.push(l)
  return { added, modified, unchanged, removed }
}
