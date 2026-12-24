// The options of an enumerated setting (web/modules/settings-enum-options.js), used by the Settings choice and the Backups page.
// A value in force that is off the list (a .env BACKUP_KEEP of 7 against the choice 10/30/60/180) must stay visible: the
// select used to fall back to its first option, so the page showed 10 while 7 was in force.
import { describe, it, expect } from 'vitest'
// @ts-expect-error a browser ES module without type declarations
import { enumOptions } from '../../web/modules/settings-enum-options.js'

const KEEP = ['10', '30', '60', '180']

describe('enumOptions', () => {
  it('a value on the list gives the list unchanged', () => {
    expect(enumOptions(KEEP, '30')).toEqual(KEEP)
  })

  it('a value off the list is added and kept in numeric order (7 shows as 7, not as the first option 10)', () => {
    expect(enumOptions(KEEP, '7')).toEqual(['7', '10', '30', '60', '180'])
  })

  it('a value off the list between two choices is placed between them', () => {
    expect(enumOptions(KEEP, '45')).toEqual(['10', '30', '45', '60', '180'])
  })

  it('an empty value is not an option', () => {
    expect(enumOptions(KEEP, '')).toEqual(KEEP)
  })

  it('a non-numeric list gets the value appended, in its own order', () => {
    expect(enumOptions(['on', 'off'], 'auto')).toEqual(['on', 'off', 'auto'])
  })

  it('does not change the list it was given', () => {
    const list = ['10', '30']
    enumOptions(list, '7')
    expect(list).toEqual(['10', '30'])
  })
})
