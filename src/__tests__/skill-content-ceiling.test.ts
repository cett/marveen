// The write-time ceiling of SKILL.md (skills.content): MAX_SKILL_CONTENT_BYTES, enforced by assertSkillContentAcceptable (the ceiling and the frontmatter name lint) at EVERY
// db-layer writer of the column. A write that carries content over the ceiling is refused with SkillContentTooLargeError BEFORE any row,
// trail row or pending revision exists; the central handler of the web server answers it 413 limit_exceeded.
//
// What these cells pin (each has a red a removed guard would give):
//   - the boundary in BYTES (UTF-8): exactly the ceiling passes, one byte more is refused, for 1-, 2-, 3- and 4-byte characters
//   - every writer refuses: create (live and gated), the file write-back, the file-backed insert, update, quarantine, seed, activation
//   - a refusal writes nothing: no skill row, no revision, no pending proposal, the old text stays
//   - a row that is over the ceiling already stays readable and deletable, a write that does not carry content passes, a write that
//     shrinks it into the ceiling passes, and a write that keeps it over (even a smaller one) is refused
//   - a source scan: a function that writes skills.content without calling the assert is a red test (a new writer cannot forget it)
// Privacy: neutral fixtures only (skill-a, fleet, user-a, admin-a).
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import {
  MAX_SKILL_CONTENT_BYTES, SkillContentTooLargeError, SkillFrontmatterNameError, assertSkillContentWithinCeiling,
} from '../skill-files.js'
import {
  createSkill, deleteSkill, getSkill, insertFleetSkillFromFile, quarantineSkillImport, seedSkillIfAbsent, setSkillContent, updateSkill,
} from '../db/tasks.js'
import { decideSkillRevision, submitPendingRevision } from '../db/skill-revisions.js'
import { answerSkillContentRefused } from '../web/skill-content-response.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

const ACTOR = { kind: 'human', id: 'user-a' } as const
const DECIDER = { kind: 'human', id: 'admin-a' } as const
const C = MAX_SKILL_CONTENT_BYTES
const atCeiling = 'x'.repeat(C)
const overCeiling = 'x'.repeat(C + 1)
const GATED_FRONTMATTER = '---\nname: skill-a\nallowed-tools: Bash\n---\n' // a frontmatter privilege block: the gated create/write path
const gatedOver = GATED_FRONTMATTER + 'x'.repeat(C)

const skillCount = async (): Promise<number> => (await dbx.get<{ n: number | string }>('SELECT COUNT(*) AS n FROM skills'))!.n as number
const revisionCount = async (): Promise<number> => Number((await dbx.get<{ n: number | string }>('SELECT COUNT(*) AS n FROM skill_revisions'))!.n)
const contentOf = async (id: string): Promise<string | undefined> => (await dbx.get<{ content: string }>('SELECT content FROM skills WHERE id = ?', id))?.content

async function insertRaw(id: string, content: string, status = 'live'): Promise<void> {
  await dbx.run(
    "INSERT INTO skills (id, name, description, content, tenant_id, is_global, created_by, created_at, updated_at, status) VALUES (?, ?, '', ?, 'fleet', 0, NULL, 1, 1, ?)",
    id, id, content, status,
  )
}

describe('assertSkillContentWithinCeiling: the boundary is in UTF-8 bytes', () => {
  it('exactly the ceiling passes, one byte more is refused, and the error names both numbers', () => {
    expect(() => assertSkillContentWithinCeiling(atCeiling)).not.toThrow()
    let caught: unknown
    try { assertSkillContentWithinCeiling(overCeiling) } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(SkillContentTooLargeError)
    expect((caught as SkillContentTooLargeError).bytes).toBe(C + 1)
    expect((caught as SkillContentTooLargeError).limit).toBe(C)
  })

  it.each([
    ['2-byte characters', 'é', 2],
    ['3-byte characters', '€', 3],
    ['4-byte characters (a surrogate pair each)', '😀', 4],
  ] as Array<[string, string, number]>)('%s: counted in bytes, not in characters', (_n, ch, width) => {
    const fits = ch.repeat(Math.floor(C / width))
    expect(Buffer.byteLength(fits, 'utf8')).toBeLessThanOrEqual(C)
    expect(() => assertSkillContentWithinCeiling(fits)).not.toThrow()
    // fewer characters than the ceiling in UTF-16 units, but more bytes: the cheap exit must not let it through
    const over = ch.repeat(Math.floor(C / width) + 1)
    expect(Buffer.byteLength(over, 'utf8')).toBeGreaterThan(C)
    expect(() => assertSkillContentWithinCeiling(over)).toThrow(SkillContentTooLargeError)
  })

  it('an empty text and a normal skill pass', () => {
    expect(() => assertSkillContentWithinCeiling('')).not.toThrow()
    expect(() => assertSkillContentWithinCeiling('---\nname: skill-a\n---\nbody')).not.toThrow()
  })
})

describe('every writer of skills.content refuses a text over the ceiling and writes nothing', () => {
  it('createSkill (live path)', async () => {
    await expect(createSkill({ id: 'skill-a', name: 'skill-a', content: overCeiling, tenant_id: 'fleet' }, ACTOR)).rejects.toBeInstanceOf(SkillContentTooLargeError)
    expect(await skillCount()).toBe(0)
    expect(await revisionCount()).toBe(0)
  })

  it('createSkill (gated path: it would have queued a pending revision)', async () => {
    await expect(createSkill({ id: 'skill-a', name: 'skill-a', content: gatedOver + 'x', tenant_id: 'fleet' }, ACTOR, {}, { gatePrivilege: true })).rejects.toBeInstanceOf(SkillContentTooLargeError)
    expect(await skillCount()).toBe(0)
    expect(await revisionCount()).toBe(0)
  })

  it('createSkill accepts a text exactly at the ceiling', async () => {
    const r = await createSkill({ id: 'skill-a', name: 'skill-a', content: atCeiling, tenant_id: 'fleet' }, ACTOR)
    expect(r.outcome).toBe('created')
    expect(Buffer.byteLength((await contentOf('skill-a'))!, 'utf8')).toBe(C)
  })

  it('setSkillContent (the write-back of an edited SKILL.md)', async () => {
    await insertRaw('skill-a', 'old text')
    await expect(setSkillContent('skill-a', overCeiling, 2, ACTOR)).rejects.toBeInstanceOf(SkillContentTooLargeError)
    expect(await contentOf('skill-a')).toBe('old text')
    expect(await revisionCount()).toBe(0)
  })

  it('insertFleetSkillFromFile (a SKILL.md with no row yet)', async () => {
    await expect(insertFleetSkillFromFile('global/skill-a', 'skill-a', overCeiling, true, 2, ACTOR)).rejects.toBeInstanceOf(SkillContentTooLargeError)
    expect(await skillCount()).toBe(0)
  })

  it('updateSkill with content', async () => {
    await insertRaw('skill-a', 'old text')
    await expect(updateSkill('skill-a', { content: overCeiling }, ACTOR)).rejects.toBeInstanceOf(SkillContentTooLargeError)
    expect(await contentOf('skill-a')).toBe('old text')
    expect(await revisionCount()).toBe(0)
  })

  it('quarantineSkillImport (an imported skill)', async () => {
    await expect(quarantineSkillImport({ id: 'skill-a', name: 'skill-a', description: '', content: overCeiling, tenant_id: 'fleet', is_global: false, files: [] }, ACTOR)).rejects.toBeInstanceOf(SkillContentTooLargeError)
    expect(await skillCount()).toBe(0)
    expect(await revisionCount()).toBe(0)
  })

  it('seedSkillIfAbsent', async () => {
    await expect(seedSkillIfAbsent({ id: 'global/skill-a', name: 'skill-a', description: '', content: overCeiling, tenant_id: 'fleet', is_global: true }, ACTOR)).rejects.toBeInstanceOf(SkillContentTooLargeError)
    expect(await skillCount()).toBe(0)
  })

  it('the activation of a pending proposal that is over the ceiling (queued before the ceiling existed) is refused and rolled back', async () => {
    await insertRaw('skill-a', 'live text')
    // the proposal is queued below the writers (as an old one would be): the activation is the last writer of the column
    const { revision } = await dbx.tx((tx) => submitPendingRevision(tx, {
      skill: { id: 'skill-a', tenant_id: 'fleet' }, action: 'modify', content: overCeiling, files: [], actor: ACTOR, touchesPrivilege: false,
    }))
    await expect(decideSkillRevision(revision.id, 'activate', DECIDER)).rejects.toBeInstanceOf(SkillContentTooLargeError)
    expect(await contentOf('skill-a')).toBe('live text')
    const still = await dbx.get<{ status: string }>('SELECT status FROM skill_revisions WHERE id = ?', revision.id)
    expect(still?.status).toBe('pending')
  })
})

// The second rule of the same choke point (assertSkillContentAcceptable): a `name:` line of the frontmatter with a CR, U+2028 or
// U+2029 in it is refused at every writer, before any row, trail row or revision exists. (The rule itself, character by
// character, is pinned in skill-frontmatter-name-lint.test.ts; here: that every writer applies it, and that nothing is written.)
describe('a frontmatter name with a line terminator is refused at every writer', () => {
  const CHARS: Array<[string, string]> = [['CR', '\r'], ['U+2028', String.fromCharCode(0x2028)], ['U+2029', String.fromCharCode(0x2029)]]
  const badFor = (ch: string): string => `---\nname: skill${ch}a\n---\nbody`
  const GOOD = '---\nname: skill-a\n---\nbody'

  it.each(CHARS)('createSkill refuses %s and writes nothing (the gated path too)', async (_n, ch) => {
    await expect(createSkill({ id: 'skill-a', name: 'skill-a', content: badFor(ch), tenant_id: 'fleet' }, ACTOR)).rejects.toBeInstanceOf(SkillFrontmatterNameError)
    await expect(createSkill({ id: 'skill-a', name: 'skill-a', content: badFor(ch) + '\nallowed-tools: Bash', tenant_id: 'fleet' }, ACTOR, {}, { gatePrivilege: true })).rejects.toBeInstanceOf(SkillFrontmatterNameError)
    expect(await skillCount()).toBe(0)
    expect(await revisionCount()).toBe(0)
  })

  it('every other writer refuses it too, and leaves the old text and the revisions as they were', async () => {
    const bad = badFor(String.fromCharCode(0x2028))
    await insertRaw('skill-a', 'old text')
    await expect(setSkillContent('skill-a', bad, 2, ACTOR)).rejects.toBeInstanceOf(SkillFrontmatterNameError)
    await expect(updateSkill('skill-a', { content: bad }, ACTOR)).rejects.toBeInstanceOf(SkillFrontmatterNameError)
    await expect(insertFleetSkillFromFile('global/skill-b', 'skill-b', bad, true, 2, ACTOR)).rejects.toBeInstanceOf(SkillFrontmatterNameError)
    await expect(quarantineSkillImport({ id: 'skill-c', name: 'skill-c', description: '', content: bad, tenant_id: 'fleet', is_global: false, files: [] }, ACTOR)).rejects.toBeInstanceOf(SkillFrontmatterNameError)
    await expect(seedSkillIfAbsent({ id: 'global/skill-d', name: 'skill-d', description: '', content: bad, tenant_id: 'fleet', is_global: true }, ACTOR)).rejects.toBeInstanceOf(SkillFrontmatterNameError)
    expect(await contentOf('skill-a')).toBe('old text')
    expect(await skillCount()).toBe(1)
    expect(await revisionCount()).toBe(0)
  })

  it('the activation of a pending proposal with such a name (queued below the writers) is refused and rolled back', async () => {
    await insertRaw('skill-a', 'live text')
    const { revision } = await dbx.tx((tx) => submitPendingRevision(tx, {
      skill: { id: 'skill-a', tenant_id: 'fleet' }, action: 'modify', content: badFor('\r'), files: [], actor: ACTOR, touchesPrivilege: false,
    }))
    await expect(decideSkillRevision(revision.id, 'activate', DECIDER)).rejects.toBeInstanceOf(SkillFrontmatterNameError)
    expect(await contentOf('skill-a')).toBe('live text')
    expect((await dbx.get<{ status: string }>('SELECT status FROM skill_revisions WHERE id = ?', revision.id))?.status).toBe('pending')
  })

  it('a clean name and a CRLF file are still written (the lint does not move the boundary)', async () => {
    expect((await createSkill({ id: 'skill-a', name: 'skill-a', content: GOOD, tenant_id: 'fleet' }, ACTOR)).outcome).toBe('created')
    const crlf = '---\r\nname: skill-b\r\n---\r\nbody\r\n'
    expect((await createSkill({ id: 'skill-b', name: 'skill-b', content: crlf, tenant_id: 'fleet' }, ACTOR)).outcome).toBe('created')
    expect(await contentOf('skill-b')).toBe(crlf)
  })

  it('a row that has such a name already stays readable and deletable, a write that carries no content passes, and the same text is refused again', async () => {
    const bad = badFor('\r')
    await insertRaw('skill-a', bad)
    expect((await getSkill('skill-a'))?.content).toBe(bad)
    expect((await updateSkill('skill-a', { description: 'd' }, ACTOR)).outcome).toBe('updated')
    await expect(updateSkill('skill-a', { content: bad }, ACTOR)).rejects.toBeInstanceOf(SkillFrontmatterNameError)
    expect(await deleteSkill('skill-a', ACTOR)).toBe(true)
  })

  it('when both rules are broken the ceiling answers first (one error, a stable order)', async () => {
    const both = badFor('\r') + 'x'.repeat(C)
    await expect(createSkill({ id: 'skill-a', name: 'skill-a', content: both, tenant_id: 'fleet' }, ACTOR)).rejects.toBeInstanceOf(SkillContentTooLargeError)
  })
})

describe('a row that is over the ceiling already', () => {
  it('stays readable and deletable', async () => {
    await insertRaw('skill-a', overCeiling)
    expect((await getSkill('skill-a'))?.content.length).toBe(C + 1)
    expect(await deleteSkill('skill-a', ACTOR)).toBe(true)
    expect(await getSkill('skill-a')).toBeUndefined()
  })

  it('a write that carries no content (a rename, a description) passes', async () => {
    await insertRaw('skill-a', overCeiling)
    const r = await updateSkill('skill-a', { name: 'skill-b', description: 'd' }, ACTOR)
    expect(r.outcome).toBe('updated')
    expect((await contentOf('skill-a'))!.length).toBe(C + 1)
  })

  it('a write that shrinks it into the ceiling passes', async () => {
    await insertRaw('skill-a', overCeiling)
    const r = await updateSkill('skill-a', { content: 'short text' }, ACTOR)
    expect(r.outcome).toBe('updated')
    expect(await contentOf('skill-a')).toBe('short text')
  })

  it('a write that keeps it over is refused, even when it is smaller than the old text', async () => {
    await insertRaw('skill-a', 'x'.repeat(C + 1000))
    await expect(updateSkill('skill-a', { content: overCeiling }, ACTOR)).rejects.toBeInstanceOf(SkillContentTooLargeError)
    await expect(setSkillContent('skill-a', overCeiling, 2, ACTOR)).rejects.toBeInstanceOf(SkillContentTooLargeError)
    expect((await contentOf('skill-a'))!.length).toBe(C + 1000)
  })
})

describe('the web answer', () => {
  function fakeRes() {
    const out = { status: 0, body: null as unknown }
    const res = new EventEmitter() as unknown as import('node:http').ServerResponse
    Object.assign(res, {
      writeHead(s: number) { out.status = s },
      setHeader() { /* no-op */ },
      end(b?: string) { if (b) out.body = JSON.parse(b) },
    })
    return { res, out }
  }

  it('answers 413 limit_exceeded with the limit, and leaves any other error alone', () => {
    const a = fakeRes()
    expect(answerSkillContentRefused(new SkillContentTooLargeError(C + 5), a.res)).toBe(true)
    expect(a.out.status).toBe(413)
    expect(a.out.body).toMatchObject({ error: 'limit_exceeded', field: 'content' })
    expect(JSON.stringify(a.out.body)).toContain(String(C))
    const b = fakeRes()
    expect(answerSkillContentRefused(new Error('other'), b.res)).toBe(false)
    expect(b.out.status).toBe(0)
  })

  it('answers 400 invalid_value for a frontmatter name with a line terminator, the character named in the hint', () => {
    const a = fakeRes()
    expect(answerSkillContentRefused(new SkillFrontmatterNameError('U+2029'), a.res)).toBe(true)
    expect(a.out.status).toBe(400)
    expect(a.out.body).toMatchObject({ error: 'invalid_value', field: 'content' })
    expect(JSON.stringify(a.out.body)).toContain('U+2029')
  })

  it('the catch of the request handler calls it before the generic 500', () => {
    const src = readFileSync(fileURLToPath(new URL('../web.ts', import.meta.url)), 'utf8')
    const m = /if \(answerSkillContentRefused\(err, res\)\) return[\s\S]{0,600}logger\.error\(\{ err \}, 'Web szerver hiba'\)[\s\S]{0,80}internal_error/.exec(src)
    expect(m, 'handleRequest must answer a SkillContentTooLargeError before the generic 500').not.toBeNull()
  })
})

// Whitespace-tolerant: a statement split over lines or spaced differently is still a writer (a `\s+` between every word).
const WRITES = /INSERT\s+INTO\s+skills\s*\(|UPDATE\s+skills\s+SET\s+(?:content|\$\{sets)/

describe('no writer of skills.content can forget the ceiling', () => {
  it.each([
    ['one space', 'INSERT INTO skills (id)'],
    ['no space before the column list', 'INSERT INTO skills(id)'],
    ['a line break between the words', 'INSERT\n  INTO skills\n  (id)'],
    ['an UPDATE with content', 'UPDATE skills SET content = ?'],
    ['an UPDATE split over lines', 'UPDATE skills\n   SET\n   content = ?'],
    ['an UPDATE with a dynamic set list', 'UPDATE skills SET ${sets}'],
  ])('the source scan recognises a writer: %s', (_n, sql) => { expect(WRITES.test(sql)).toBe(true) })
  it.each([
    ['a SELECT', 'SELECT content FROM skills'],
    ['an UPDATE of another column', 'UPDATE skills SET status = ?'],
    ['another table', 'INSERT INTO skill_files (id)'],
  ])('and does not flag a statement that does not write the text: %s', (_n, sql) => { expect(WRITES.test(sql)).toBe(false) })

  function sources(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (name === '__tests__' || name === 'migrations-pg' || name === 'generated') continue
      if (statSync(p).isDirectory()) out.push(...sources(p))
      else if (name.endsWith('.ts')) out.push(p)
    }
    return out
  }

  it('every function with an INSERT INTO skills or an UPDATE skills ... content calls assertSkillContentAcceptable', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const offenders: string[] = []
    let writers = 0
    for (const file of sources(root)) {
      const text = readFileSync(file, 'utf8')
      if (!WRITES.test(text)) continue
      // a function chunk runs from one top-level `function` line to the next
      const chunks = text.split(/\n(?=(?:export )?(?:async )?function )/)
      for (const chunk of chunks) {
        if (!WRITES.test(chunk)) continue
        writers++
        if (!chunk.includes('assertSkillContentAcceptable(')) offenders.push(`${file.slice(root.length)}: ${/(?:function )(\w+)/.exec(chunk)?.[1] ?? '(unnamed)'}`)
      }
    }
    // the seven writers of the db layer: createSkill, setSkillContent, insertFleetSkillFromFile, updateSkill, quarantineSkillImport,
    // seedSkillIfAbsent, and the activation in skill-revisions.ts
    expect(writers).toBeGreaterThanOrEqual(7)
    expect(offenders).toEqual([])
  })
})
