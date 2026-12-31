// User guide chapter list for the help viewer, and how the help index groups it.
// Pure data and functions with no DOM dependency, so the grouping is unit-testable
// (see src/__tests__/help-chapter-groups.test.ts).

// Slugs mirror the actual docs/user-guide filenames
// (hu/en trees, path-traversal-allowlisted server-side by DOC_PATH_PATTERN
// in src/web/routes/docs.ts). Titles are separate i18n keys (help.chapter.*)
// rather than reusing the sidebar's nav.* labels, since two user-guide
// chapters (knowledge/09, connections/16) each cover several distinct nav
// pages and have no single matching nav label.
export const USER_GUIDE_CHAPTERS = [
  { key: 'introduction', hu: '00-bevezeto', en: '00-introduction' },
  { key: 'overview', hu: '01-attekintes', en: '01-overview' },
  { key: 'kanban', hu: '02-kanban', en: '02-kanban' },
  { key: 'approvals', hu: '03-jovahagyasok', en: '03-approvals' },
  { key: 'agents', hu: '04-agensek', en: '04-agents' },
  { key: 'messages', hu: '05-uzenetek', en: '05-messages' },
  { key: 'tasks', hu: '06-feladatok', en: '06-tasks' },
  { key: 'memories', hu: '07-memoria', en: '07-memories' },
  { key: 'skills', hu: '08-keszsegek', en: '08-skills' },
  { key: 'knowledge', hu: '09-tudastar', en: '09-knowledge' },
  { key: 'statistics', hu: '10-statisztikak', en: '10-statistics' },
  { key: 'settings', hu: '11-beallitasok', en: '11-settings' },
  { key: 'vault', hu: '12-vault', en: '12-vault' },
  { key: 'audit', hu: '13-audit', en: '13-audit' },
  { key: 'backups', hu: '14-adatmentes', en: '14-backups' },
  { key: 'users', hu: '15-felhasznalok', en: '15-users' },
  { key: 'connections', hu: '16-kapcsolatok', en: '16-connections' },
  { key: 'updates', hu: '17-frissitesek', en: '17-updates' },
  { key: 'profile', hu: '18-profil', en: '18-profile' },
  // Chapters 19-26 (installation and operations) continue the same numbering.
  { key: 'prerequisites', hu: '19-elofeltetelek', en: '19-prerequisites' },
  { key: 'installation', hu: '20-telepites', en: '20-installation' },
  { key: 'configuration', hu: '21-konfiguracio', en: '21-configuration' },
  { key: 'operations', hu: '22-uzemeltetes', en: '22-operations' },
  { key: 'architecture', hu: '23-architektura', en: '23-architecture' },
  { key: 'channels', hu: '24-csatornak', en: '24-channels' },
  { key: 'mcp', hu: '25-mcp', en: '25-mcp' },
  { key: 'fleet', hu: '26-fleet', en: '26-fleet' },
]

// The first chapter number of the technical group (installation and operations).
// Chapters below it are the user-facing group. The boundary is the chapter number
// in the slug, not a count of entries, so inserting a chapter cannot move it.
export const TECHNICAL_CHAPTER_FROM = 19

// The number at the start of a chapter slug ("18-profil" -> 18), or NaN.
export function chapterNumber(chapter) {
  const m = /^(\d{2})-/.exec(chapter?.en ?? '')
  return m ? Number(m[1]) : NaN
}

// Splits the chapters into the user-facing and the technical group, keeping order.
export function splitChapterGroups(chapters) {
  return {
    userFacing: chapters.filter(c => chapterNumber(c) < TECHNICAL_CHAPTER_FROM),
    technical: chapters.filter(c => chapterNumber(c) >= TECHNICAL_CHAPTER_FROM),
  }
}
