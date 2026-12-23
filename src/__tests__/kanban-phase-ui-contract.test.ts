// Static contract of the card editor's phase and percent (S4b): the two inputs exist, every phase the script offers has a
// label in both languages, the save body sends the two fields, and an empty percent is sent as null (not stated), not 0.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf-8')
const HTML = read('web/index.html')
const KANBAN = read('web/modules/kanban.js')
const HU = read('web/lang/hu.js')
const EN = read('web/lang/en.js')

const PHASES = ['plan', 'dev', 'gates', 'ci', 'review', 'qa', 'merge', 'measure']

describe('the card editor: phase and percent', () => {
  it('has the two inputs, and the phase select offers every phase of the set plus "not set"', () => {
    expect(HTML).toMatch(/<select id="cardPhase">/)
    expect(HTML).toMatch(/<input type="number" id="cardProgress" min="0" max="100" step="1"/)
    for (const p of PHASES) expect(HTML, p).toContain(`<option value="${p}" data-i18n="kanban.phase.${p}">`)
    expect(HTML).toContain('<option value="" data-i18n="kanban.phase.none">')
  })

  it('the script uses the same set of phases as the server', () => {
    expect(KANBAN).toContain(`const KANBAN_PHASE_KEYS = [${PHASES.map((p) => `'${p}'`).join(', ')}]`)
  })

  it('every phase and the labels of the editor exist in both languages', () => {
    const keys = [...PHASES.map((p) => `kanban.phase.${p}`), 'kanban.phase.none', 'kanban.field.phase', 'kanban.field.progress', 'kanban.meta.phase', 'kanban.meta.progress']
    for (const key of keys) {
      expect(HU, `hu: ${key}`).toContain(`'${key}'`)
      expect(EN, `en: ${key}`).toContain(`'${key}'`)
    }
  })

  it('the save body sends both fields, and an empty percent is null, never 0', () => {
    expect(KANBAN).toContain("phase: document.getElementById('cardPhase').value || null")
    // the empty-is-null rule lives in progressFromInput (kanban-progress-input.test.ts); the body sends its value
    expect(KANBAN).toContain('progress: progress.value,')
  })

  it('editing fills both inputs from the card, and a new card starts with both empty', () => {
    expect(KANBAN).toContain("document.getElementById('cardPhase').value = kanbanPhaseKey(card.phase) || ''")
    expect(KANBAN).toContain("document.getElementById('cardProgress').value = Number.isInteger(card.progress) ? String(card.progress) : ''")
    expect(KANBAN).toContain("document.getElementById('cardPhase').value = ''\n  document.getElementById('cardProgress').value = ''")
  })

  it('no em dash in the new text', () => {
    const em = String.fromCharCode(0x2014)
    const block = HTML.slice(HTML.indexOf('for="cardPhase"'), HTML.indexOf('id="cardProgress"') + 100)
    expect(block.includes(em)).toBe(false)
    expect(KANBAN.split('\n').filter((l) => l.includes('phase') || l.includes('Phase')).some((l) => l.includes(em))).toBe(false)
  })
})
