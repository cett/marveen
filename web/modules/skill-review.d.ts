// Declarations for web/modules/skill-review.js (the page is plain JS; the tests type-check against these).

export interface LineDiffEntry {
  type: 'same' | 'del' | 'add'
  text: string
}

export declare const SKILL_REVIEW_DIFF_CELLS: number
export declare const SKILL_REVIEW_RELOAD_STATUSES: number[]

export declare function lineDiff(before: string, after: string): LineDiffEntry[] | null
export declare function skillReviewErrorKey(status: number, body: unknown): string
export declare function visibleText(text: string): string
export declare function hasHiddenChars(text: string): boolean

export interface ProposedFileInput {
  rel_path: string
  mode?: number
  content_base64?: string
}

export interface DescribedFile {
  path: string
  mode: string
  size: number
  text: string | null
}

export declare function describeProposedFile(file: ProposedFileInput): DescribedFile
export declare function frontmatterDescriptionOf(text: string): string

export interface FileEntry {
  rel_path: string
  mode?: number
  content_base64?: string
}

export interface FileComparison {
  added: FileEntry[]
  modified: FileEntry[]
  unchanged: FileEntry[]
  removed: FileEntry[]
}

export declare function compareFiles(liveFiles: FileEntry[] | null | undefined, proposedFiles: FileEntry[] | null | undefined): FileComparison

export interface ReviewChangesInput {
  before: string
  after: string
  files: FileEntry[]
  liveFiles?: FileEntry[]
  currentDescription: string
  proposedDescription: string | null
}

export interface ReviewChanges {
  textChanged: boolean
  fileCount: number
  descriptionChanged: boolean
  files: FileComparison
  noDiff: boolean
}

export declare function reviewChanges(input: ReviewChangesInput): ReviewChanges
