// The card editor's percent field on save (PR 1027 F2): a half-typed value ("5e", "-") is bad input. The number input
// reads it as empty, so a plain value read would send null and clear the stored percent. The save must stop with the
// save error instead; a deliberately emptied field stays a clear (null), and 0 stays 0.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { progressFromInput } from '../../web/modules/kanban-progress.js'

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
    expect(KANBAN).toContain("import { progressFromInput } from './kanban-progress.js'")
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
