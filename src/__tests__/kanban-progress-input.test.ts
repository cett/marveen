// The card editor's percent field on save (PR 1027 F2): a half-typed value ("5e", "-") is bad input. The number input
// reads it as empty, so a plain value read would send null and clear the stored percent. The save must stop with the
// save error instead; a deliberately emptied field stays a clear (null), and 0 stays 0.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { progressFromInput, displayedProgress } from '../../web/modules/kanban-progress.js'

const ROOT = join(__dirname, '..', '..')
const KANBAN = readFileSync(join(ROOT, 'web/modules/kanban.js'), 'utf-8')

// a number input as the browser reports it: half-typed text gives value '' with validity.badInput true
const field = (value: string, badInput = false) => ({ value, validity: { badInput } })

describe('progressFromInput: the percent field on save', () => {
  it('half-typed text ("5e", "-") is refused: nothing may be sent', () => {
    expect(progressFromInput(field('', true))).toEqual({ ok: false })
  })

  it('an emptied field (not bad input) is a deliberate clear: null', () => {
    expect(progressFromInput(field(''))).toEqual({ ok: true, value: null })
  })

  it('a number is sent as a number, and 0 stays 0 (not null, not cleared)', () => {
    expect(progressFromInput(field('75'))).toEqual({ ok: true, value: 75 })
    expect(progressFromInput(field('0'))).toEqual({ ok: true, value: 0 })
  })

  it('a field without validity (older browsers) is read by its value', () => {
    expect(progressFromInput({ value: '40' })).toEqual({ ok: true, value: 40 })
  })
})

describe('kanban.js save: the guard runs before the request', () => {
  it('imports the helper and reads the field through it', () => {
    expect(KANBAN).toContain("import { progressFromInput, displayedProgress } from './kanban-progress.js'")
    expect(KANBAN).toContain("progressFromInput(document.getElementById('cardProgress'))")
  })

  it('a refused value shows the existing save error and returns before any fetch', () => {
    const guard = KANBAN.indexOf('if (!progress.ok)')
    expect(guard).toBeGreaterThan(-1)
    const block = KANBAN.slice(guard, guard + 160)
    expect(block).toContain("showToast(t('kanban.toast.save_error'))")
    expect(block).toMatch(/return \}/)
    // the guard sits before the body is built and before the first fetch of the save handler
    const handler = KANBAN.indexOf("document.getElementById('saveCardBtn').addEventListener('click'")
    const fetchAt = KANBAN.indexOf('fetch(`/api/kanban/${encodeURIComponent(editId)}`', handler)
    expect(guard).toBeGreaterThan(handler)
    expect(guard).toBeLessThan(fetchAt)
  })

  it('the body sends the value the guard returned, not a fresh read of the field', () => {
    expect(KANBAN).toContain('progress: progress.value,')
    expect(KANBAN).not.toMatch(/progress: document\.getElementById\('cardProgress'\)\.value/)
  })
})

describe('displayedProgress: the percent the board shows (PR 1027 F3)', () => {
  it('a done card with a stated percent shows 100%, whatever the stored value (0 included)', () => {
    expect(displayedProgress({ status: 'done', progress: 75 })).toBe(100)
    expect(displayedProgress({ status: 'done', progress: 0 })).toBe(100)
    expect(displayedProgress({ status: 'done', progress: 100 })).toBe(100)
  })

  it('a done card with no percent stated shows nothing', () => {
    expect(displayedProgress({ status: 'done', progress: null })).toBeNull()
    expect(displayedProgress({ status: 'done' })).toBeNull()
  })

  it('any other card shows its stated percent, and nothing when none is stated', () => {
    expect(displayedProgress({ status: 'in_progress', progress: 75 })).toBe(75)
    expect(displayedProgress({ status: 'testing', progress: 0 })).toBe(0)
    expect(displayedProgress({ status: 'planned', progress: null })).toBeNull()
  })

  it('does not change the stored value: the card object keeps its 75 on a done card', () => {
    const card = { status: 'done', progress: 75 }
    displayedProgress(card)
    expect(card.progress).toBe(75)
  })
})

describe('kanban.js shows the board rule, not the raw stored value', () => {
  it('the card footer and the detail view both go through displayedProgress', () => {
    expect(KANBAN).toContain('const shownPct = displayedProgress(card)')
    expect(KANBAN).toContain("${displayedProgress(card) === null ? '-' : `${displayedProgress(card)}%`}")
    expect(KANBAN).not.toContain('`${card.progress}%`')
  })

  it('the editor still fills the field from the stored value (not the displayed one)', () => {
    expect(KANBAN).toContain("document.getElementById('cardProgress').value = Number.isInteger(card.progress) ? String(card.progress) : ''")
  })
})
