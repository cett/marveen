// The Kanban label palette is read per call from the settings layer (system_config > .env > registry default), so a saved
// value applies without a restart. Neutral fixtures only (colours and a list of two).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getEffectiveSettingValue = vi.fn()
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (key: string) => getEffectiveSettingValue(key) }))

let mod: typeof import('../kanban-label-colors.js')

beforeEach(async () => {
  getEffectiveSettingValue.mockReset()
  vi.resetModules()
  mod = await import('../kanban-label-colors.js')
})

describe('getKanbanLabelColors', () => {
  it('reads the key from the settings layer on every call, so a changed value applies at the next call', () => {
    getEffectiveSettingValue.mockReturnValueOnce('#111111,#222222')
    expect(mod.getKanbanLabelColors()).toEqual(['#111111', '#222222'])
    getEffectiveSettingValue.mockReturnValueOnce('#333333')
    expect(mod.getKanbanLabelColors()).toEqual(['#333333'])
    expect(getEffectiveSettingValue).toHaveBeenCalledWith('KANBAN_LABEL_COLORS')
    expect(getEffectiveSettingValue).toHaveBeenCalledTimes(2)
  })

  it('trims the items and drops the empty ones', () => {
    getEffectiveSettingValue.mockReturnValueOnce(' #aaaaaa , ,#bbbbbb,, ')
    expect(mod.getKanbanLabelColors()).toEqual(['#aaaaaa', '#bbbbbb'])
  })

  it('an empty or blank value gives the one neutral fallback colour, never an empty palette', () => {
    getEffectiveSettingValue.mockReturnValueOnce('')
    expect(mod.getKanbanLabelColors()).toEqual([mod.FALLBACK_LABEL_COLOR])
    getEffectiveSettingValue.mockReturnValueOnce(' , ')
    expect(mod.getKanbanLabelColors()).toEqual([mod.FALLBACK_LABEL_COLOR])
  })

  it('a missing value (the reader answers nothing) gives the fallback too', () => {
    getEffectiveSettingValue.mockReturnValueOnce(undefined)
    expect(mod.getKanbanLabelColors()).toEqual([mod.FALLBACK_LABEL_COLOR])
  })
})

describe('parseLabelColors', () => {
  it('splits the text the same way the palette always did', () => {
    expect(mod.parseLabelColors('#3b82f6,#0ea5e9')).toEqual(['#3b82f6', '#0ea5e9'])
  })
})
