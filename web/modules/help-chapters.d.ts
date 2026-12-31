export interface HelpChapter {
  key: string
  hu: string
  en: string
}

export declare const USER_GUIDE_CHAPTERS: HelpChapter[]
export declare const TECHNICAL_CHAPTER_FROM: number

export declare function chapterNumber(chapter: { en?: string } | null | undefined): number

export interface ChapterGroups {
  userFacing: HelpChapter[]
  technical: HelpChapter[]
}

export declare function splitChapterGroups(chapters: HelpChapter[]): ChapterGroups
