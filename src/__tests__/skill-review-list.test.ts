// The approval list of pending skill revisions on the Skills page: the pure helpers (line diff, error keys) are called
// directly; the page wiring, the language keys and the changelog line are string contracts.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  lineDiff, skillReviewErrorKey, SKILL_REVIEW_DIFF_CELLS, SKILL_REVIEW_RELOAD_STATUSES,
  visibleText, hasHiddenChars, describeProposedFile, reviewChanges, frontmatterDescriptionOf, compareFiles,
} from '../../web/modules/skill-review.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf-8')
const SKILLS = read('web/modules/skills.js')
const HTML = read('web/index.html')
const HU = read('web/lang/hu.js')
const EN = read('web/lang/en.js')
const CHANGELOG = read('CHANGELOG.md')

// the review code: from the section marker to the end of the page wiring block (the controls below it are older code)
const REVIEW_SECTION = SKILLS.slice(
  SKILLS.indexOf('// -- Pending skill revisions'),
  SKILLS.indexOf('// Wire search, filter, and export controls'),
)

describe('lineDiff', () => {
  it('marks nothing when the texts are equal', () => {
    expect(lineDiff('a\nb', 'a\nb')!.every((l) => l.type === 'same')).toBe(true)
  })

  it('marks one changed line as a deletion and an addition', () => {
    expect(lineDiff('a\nold\nc', 'a\nnew\nc')).toEqual([
      { type: 'same', text: 'a' },
      { type: 'del', text: 'old' },
      { type: 'add', text: 'new' },
      { type: 'same', text: 'c' },
    ])
  })

  it('keeps added lines at the end and removed lines at the start', () => {
    const out = lineDiff('x', 'x\ny')
    expect(out).toEqual([{ type: 'same', text: 'x' }, { type: 'add', text: 'y' }])
    expect(lineDiff('x\ny', 'x')).toEqual([{ type: 'same', text: 'x' }, { type: 'del', text: 'y' }])
  })

  it('treats an empty current text (a new skill) as all additions', () => {
    expect(lineDiff('', 'one\ntwo')!.map((l) => l.type)).toEqual(['del', 'add', 'add'])
    expect(lineDiff('', 'one\ntwo')!.filter((l) => l.type === 'add').map((l) => l.text)).toEqual(['one', 'two'])
  })

  it('returns null past the cell limit, so the page shows both texts whole', () => {
    const big = Array.from({ length: 1100 }, (_, i) => `line ${i}`).join('\n')
    expect(1100 * 1100).toBeGreaterThan(SKILL_REVIEW_DIFF_CELLS)
    expect(lineDiff(big, big + '\nextra')).toBeNull()
  })

  it('treats the text as data: a script tag is one plain line', () => {
    // the diff keeps the markup as text: it is one line, not parsed, and the page shows it with textContent
    expect(lineDiff('x', '<img src=x onerror=alert(1)>')).toEqual([
      { type: 'del', text: 'x' },
      { type: 'add', text: '<img src=x onerror=alert(1)>' },
    ])
  })
})

describe('skillReviewErrorKey: the message follows the status and the reason, not the server hint', () => {
  it('403 without the self-approval hint is the admin-session message', () => {
    expect(skillReviewErrorKey(403, { error: 'forbidden', hint: 'Admin dashboard session only' })).toBe('skills.review.err.forbidden')
  })

  it('403 with the self-approval hint is the own-change message', () => {
    expect(skillReviewErrorKey(403, { error: 'forbidden', hint: 'Cannot activate a revision you submitted yourself; a different admin must decide it' }))
      .toBe('skills.review.err.self')
  })

  it('404 is the not-found message', () => {
    expect(skillReviewErrorKey(404, { error: 'not_found' })).toBe('skills.review.err.not_found')
  })

  it('409 names the reason: already decided, skill changed, stale proposal, else a generic conflict', () => {
    expect(skillReviewErrorKey(409, { error: 'status_conflict', reason: 'not_pending' })).toBe('skills.review.err.not_pending')
    expect(skillReviewErrorKey(409, { error: 'status_conflict', reason: 'skill_not_decidable' })).toBe('skills.review.err.skill_not_decidable')
    expect(skillReviewErrorKey(409, { error: 'status_conflict', reason: 'stale_proposal' })).toBe('skills.review.err.stale')
    expect(skillReviewErrorKey(409, { error: 'conflict' })).toBe('skills.review.err.conflict')
  })

  it('500 with the on-disk hint says the change is live but the copy failed', () => {
    expect(skillReviewErrorKey(500, { error: 'internal_error', hint: 'Activated, but the on-disk copy could not be written' }))
      .toBe('skills.review.err.write_error')
  })

  it('any other 500 is the generic internal message, and a network failure (status 0) has its own', () => {
    expect(skillReviewErrorKey(500, { error: 'internal_error', hint: 'The proposal\'s stored text no longer match' })).toBe('skills.review.err.internal')
    expect(skillReviewErrorKey(0, {})).toBe('skills.review.err.network')
    expect(skillReviewErrorKey(400, { error: 'invalid_value' })).toBe('skills.review.err.invalid')
  })

  it('404 and 409 reload the list; 403, 400, 500 keep the modal open', () => {
    expect(SKILL_REVIEW_RELOAD_STATUSES).toEqual([404, 409])
  })
})

describe('the review wiring on the Skills page', () => {
  it('the page has the panel and the modal with their controls', () => {
    for (const id of ['skillsReviewPanel', 'skillsReviewList', 'skillsReviewCount', 'skillsReviewError',
      'skillReviewOverlay', 'skillReviewDiff', 'skillReviewReason', 'skillReviewApproveBtn', 'skillReviewRejectBtn', 'skillReviewCancelBtn']) {
      expect(HTML).toContain(`id="${id}"`)
    }
  })

  it('the list is loaded with the page and only for an admin', () => {
    expect(SKILLS).toMatch(/loadPendingSkillRevisions\(\)\s*\n\}/)
    expect(REVIEW_SECTION).toMatch(/panel\.hidden = !_skillsIsAdmin/)
    expect(REVIEW_SECTION).toContain("skillReviewFetch('/api/skills/sql/revisions/pending')")
  })

  it('the decision posts to the decide route with activate or reject, and the reason only with a reject', () => {
    expect(REVIEW_SECTION).toContain('/api/skills/sql/revisions/${encodeURIComponent(id)}/decide')
    expect(REVIEW_SECTION).toMatch(/decision === 'reject' && reason/)
  })

  it('a double click cannot send a second decision: the busy flag and the disabled buttons', () => {
    expect(REVIEW_SECTION).toMatch(/if \(_reviewBusy \|\| !_reviewCurrentId\) return/)
    expect(REVIEW_SECTION).toMatch(/_setSkillReviewButtons\(false\)/)
  })

  it('a success reloads the list and the skill grid', () => {
    expect(REVIEW_SECTION).toMatch(/showToast\(t\(decision === 'activate'/)
    expect(REVIEW_SECTION).toMatch(/await loadPendingSkillRevisions\(\)\s*\n\s*loadGlobalSkills\(\)/)
  })

  it('the skill text is shown as text, never as HTML', () => {
    expect(REVIEW_SECTION).not.toMatch(/innerHTML/)
    expect(REVIEW_SECTION).not.toMatch(/insertAdjacentHTML/)
    expect(REVIEW_SECTION).toMatch(/pre\.textContent = visibleText\(text\)/)
    expect(REVIEW_SECTION).toMatch(/div\.textContent = /)
  })
})

describe('the language keys of the review list exist in both languages', () => {
  const keysIn = (src: string) => [...new Set([...src.matchAll(/['"](skills\.review\.[a-z_.]+)['"]/g)].map((m) => m[1]))]
  // the keys the page uses: the module's error keys, the script's own t() keys, and the static labels of the HTML
  const used = [...new Set([...keysIn(REVIEW_SECTION), ...keysIn(read('web/modules/skill-review.js')), ...keysIn(HTML)])]

  it('the page uses a known set of review keys', () => {
    expect(used.length).toBeGreaterThanOrEqual(25)
  })

  for (const key of used) {
    it(`${key} is in hu and en`, () => {
      expect(HU).toContain(`'${key}'`)
      expect(EN).toContain(`'${key}'`)
    })
  }
})

describe('hidden characters are shown, not hidden (Trojan Source)', () => {
  it('a right-to-left override and a zero-width space become visible marks', () => {
    expect(visibleText('a\u202Eb')).toBe('a[U+202E]b')
    expect(visibleText('x\u200By')).toBe('x[U+200B]y')
  })

  it('tab and newline stay as they are; a bare carriage return is marked', () => {
    expect(visibleText('a\tb\nc')).toBe('a\tb\nc')
    expect(visibleText('a\rb')).toBe('a[U+000D]b')
  })

  it('a tag character and a variation selector are marked too', () => {
    expect(visibleText('a\u{E0041}b')).toBe('a[U+E0041]b')
    expect(visibleText('a\uFE0Fb')).toBe('a[U+FE0F]b')
  })

  it('plain text passes unchanged, and hasHiddenChars tells them apart', () => {
    expect(visibleText('plain text, ékezet')).toBe('plain text, ékezet')
    expect(hasHiddenChars('plain text')).toBe(false)
    expect(hasHiddenChars('a\u202Eb')).toBe(true)
  })
})

describe('a proposed companion file is shown as text or as its size', () => {
  it('UTF-8 text is decoded, the mode is octal', () => {
    const b64 = Buffer.from('echo hi\n').toString('base64')
    expect(describeProposedFile({ rel_path: 'run.sh', mode: 0o755, content_base64: b64 })).toEqual({
      path: 'run.sh', mode: '755', size: 8, text: 'echo hi\n',
    })
  })

  it('a binary file has no text, only its size', () => {
    const b64 = Buffer.from([0xff, 0xfe, 0x00, 0x81]).toString('base64')
    const d = describeProposedFile({ rel_path: 'x.bin', mode: 0o644, content_base64: b64 })
    expect(d.text).toBeNull()
    expect(d.size).toBe(4)
  })
})

describe('reviewChanges: a proposal is never "no difference" while it writes files or a description', () => {
  it('equal text, no files, same description: no difference', () => {
    const c = reviewChanges({ before: 'a', after: 'a', files: [], currentDescription: 'd', proposedDescription: 'd' })
    expect(c.noDiff).toBe(true)
  })

  it('a script-only proposal (text unchanged, one file) is NOT no difference', () => {
    const c = reviewChanges({ before: 'a', after: 'a', files: [{ rel_path: 'run.sh' }], currentDescription: 'd', proposedDescription: 'd' })
    expect(c.textChanged).toBe(false)
    expect(c.fileCount).toBe(1)
    expect(c.noDiff).toBe(false)
  })

  it('a changed description with equal text is NOT no difference', () => {
    const c = reviewChanges({ before: 'a', after: 'a', files: [], currentDescription: 'old', proposedDescription: 'new' })
    expect(c.descriptionChanged).toBe(true)
    expect(c.noDiff).toBe(false)
  })

  it('an empty proposed description IS a change when the live one differs (the server rule)', () => {
    expect(reviewChanges({ before: 'a', after: 'a', files: [], currentDescription: 'old', proposedDescription: '' }).noDiff).toBe(false)
  })

  it('a live file the proposal leaves out is a removal, never no difference', () => {
    const live = [{ rel_path: 'run.sh', mode: 0o755, content_base64: 'ZWNobyBoaQo=' }]
    const c = reviewChanges({ before: 'a', after: 'a', files: [], liveFiles: live, currentDescription: 'd', proposedDescription: 'd' })
    expect(c.files.removed.map((f) => f.rel_path)).toEqual(['run.sh'])
    expect(c.fileCount).toBe(1)
    expect(c.noDiff).toBe(false)
  })
})

describe('compareFiles: added, modified, removed, unchanged, by path', () => {
  const live = [
    { rel_path: 'keep.md', mode: 0o644, content_base64: 'YQ==' },
    { rel_path: 'change.md', mode: 0o644, content_base64: 'YQ==' },
    { rel_path: 'gone.sh', mode: 0o755, content_base64: 'Yg==' },
  ]
  const proposed = [
    { rel_path: 'keep.md', mode: 0o644, content_base64: 'YQ==' },
    { rel_path: 'change.md', mode: 0o644, content_base64: 'Yw==' },
    { rel_path: 'new.sh', mode: 0o755, content_base64: 'ZA==' },
  ]

  it('sorts every path into one group', () => {
    const c = compareFiles(live, proposed)
    expect(c.unchanged.map((f) => f.rel_path)).toEqual(['keep.md'])
    expect(c.modified.map((f) => f.rel_path)).toEqual(['change.md'])
    expect(c.added.map((f) => f.rel_path)).toEqual(['new.sh'])
    expect(c.removed.map((f) => f.rel_path)).toEqual(['gone.sh'])
  })

  it('a mode change alone is a modification', () => {
    const c = compareFiles([{ rel_path: 'x', mode: 0o644, content_base64: 'YQ==' }], [{ rel_path: 'x', mode: 0o755, content_base64: 'YQ==' }])
    expect(c.modified.map((f) => f.rel_path)).toEqual(['x'])
  })
})

describe('hidden characters the first list missed are shown too', () => {
  it('fillers, the combining grapheme joiner, the Braille blank and the other spaces are marked', () => {
    for (const cp of ['\u3164', '\uFFA0', '\u115F', '\u034F', '\u2800', '\u00A0', '\u2028']) {
      expect(hasHiddenChars(`a${cp}b`), cp).toBe(true)
      expect(visibleText(`a${cp}b`)).toMatch(/^a\[U\+[0-9A-F]{4}\]b$/)
    }
  })

  it('an ordinary Hungarian text with accents is not marked', () => {
    expect(hasHiddenChars('Árvíztűrő tükörfúrógép, ÁÉÍÓÖŐÚÜŰ')).toBe(false)
  })
})

describe('frontmatterDescriptionOf reads the one-line description of a SKILL.md', () => {
  it('reads the description, quoted or not; empty without a frontmatter', () => {
    expect(frontmatterDescriptionOf('---\nname: a\ndescription: Does a thing\n---\n# a')).toBe('Does a thing')
    expect(frontmatterDescriptionOf('---\ndescription: "quoted"\n---\n')).toBe('quoted')
    expect(frontmatterDescriptionOf('# no frontmatter')).toBe('')
  })
})

describe('the review wiring uses the change summary and the warning', () => {
  it('the diff goes through reviewChanges, the files block and the hidden-character warning', () => {
    expect(REVIEW_SECTION).toMatch(/reviewChanges\(info\)/)
    expect(REVIEW_SECTION).toMatch(/_reviewFilesBlock\(changes\.files\)/)
    expect(REVIEW_SECTION).toMatch(/skills\.review\.hidden_chars/)
    expect(REVIEW_SECTION).toMatch(/visibleText\(l\.text\)/)
  })

  it('the detail is passed with the proposed files and description', () => {
    expect(REVIEW_SECTION).toMatch(/files: revision\.files \|\| \[\]/)
    expect(REVIEW_SECTION).toMatch(/proposedDescription: revision\.proposed_description/)
  })
})

describe('changelog', () => {
  it('has the approval list line under Unreleased', () => {
    expect(CHANGELOG).toContain('### Skills page: approval list for pending changes')
  })
})
