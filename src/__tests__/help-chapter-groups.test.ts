// Help index grouping: chapters 00-18 are the user-facing group, 19-26 (installation and
// operations) the technical group, in both languages. The boundary comes from the chapter
// number, so a count-based split (slice(0, 18)) would put 18-profil in the wrong group.
import { describe, it, expect } from 'vitest'
import {
  USER_GUIDE_CHAPTERS,
  TECHNICAL_CHAPTER_FROM,
  chapterNumber,
  splitChapterGroups,
} from '../../web/modules/help-chapters.js'

const { userFacing, technical } = splitChapterGroups(USER_GUIDE_CHAPTERS)

describe('help index groups', () => {
  it('the technical group starts at chapter 19', () => {
    expect(TECHNICAL_CHAPTER_FROM).toBe(19)
  })

  it.each(['hu', 'en'] as const)('%s: 00 to 18 are the user-facing group, 18-profile included', (lang) => {
    const slugs = userFacing.map((c) => c[lang])
    expect(slugs).toHaveLength(19)
    expect(slugs[0]).toMatch(/^00-/)
    expect(slugs[slugs.length - 1]).toMatch(/^18-/)
  })

  it.each(['hu', 'en'] as const)('%s: 19 to 26 are the technical group', (lang) => {
    const slugs = technical.map((c) => c[lang])
    expect(slugs).toHaveLength(8)
    expect(slugs[0]).toMatch(/^19-/)
    expect(slugs[slugs.length - 1]).toMatch(/^26-/)
  })

  it('every chapter lands in exactly one group, with a chapter number', () => {
    expect(userFacing.length + technical.length).toBe(USER_GUIDE_CHAPTERS.length)
    for (const c of USER_GUIDE_CHAPTERS) {
      expect(Number.isNaN(chapterNumber(c))).toBe(false)
    }
  })

  it('the hu and en slugs of a chapter carry the same number', () => {
    for (const c of USER_GUIDE_CHAPTERS) {
      expect(chapterNumber({ en: c.hu })).toBe(chapterNumber(c))
    }
  })
})
