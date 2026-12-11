// frontmatterName (src/web/skill-frontmatter-name.ts): the linear read of a skill's `name:` must give EXACTLY what the two regular
// expressions it replaced gave, and must not depend on the shape of the text.
//
//   - DIFFERENTIAL: the legacy pair below is the reference; both run on fixed edge cases and on 30 000 generated texts built from the
//     tokens that matter (name:, quotes, spaces, every line terminator, ---). Any difference fails with the text.
//   - TIME: the shape that cost 3.4 s (a `name:` line, a long whitespace run, then a character) and its relatives finish in
//     milliseconds. Mutant: put the legacy pair back as the implementation and the TIME cells go red (seconds, past the limit).
//   - SHARED FIXTURE: fixtures/skill-frontmatter-names.json (content, expected name) is the ONE list of expected answers. This file is
//     the only place that pins the reader; the Python hook tests (scripts/__tests__/tenant_route_stub.py) take their skill names from
//     the same file, so the stub of the route and the reader cannot drift apart. (The hook itself no longer reads a name: since the
//     route answers `names`, the Python copy of the reader was deleted.)
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { frontmatterBlock, frontmatterName, frontmatterNameOfHead } from '../web/skill-frontmatter-name.js'
import { generatedTexts } from './helpers/skill-text-generator.js'

interface NameCase { label: string; content: string; name: string | null }
const SHARED: NameCase[] = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/skill-frontmatter-names.json', import.meta.url)), 'utf8')) as NameCase[]

describe('frontmatterName: the shared fixture (content, expected name)', () => {
  it('the fixture is not empty and its labels are unique (the Python stub finds a case by label)', () => {
    expect(SHARED.length).toBeGreaterThan(10)
    expect(new Set(SHARED.map((c) => c.label)).size).toBe(SHARED.length)
  })
  it.each(SHARED.map((c) => [c.label, c] as [string, NameCase]))('%s', (_label, c) => {
    expect(frontmatterName(c.content)).toBe(c.name)
  })
  it('the head read answers the same on every case of the fixture, at every cut', async () => {
    for (const c of SHARED) {
      for (let k = 0; k <= c.content.length; k++) {
        const got = await frontmatterNameOfHead(c.content.slice(0, k), k < c.content.length, () => Promise.resolve(c.content))
        expect(got, `${c.label} cut at ${k}`).toBe(c.name)
      }
    }
  })
})

// the reference: what hooks-tenant.ts did before
const LEGACY_FRONTMATTER = /^---\s*\n([\s\S]*?)\n---/
function legacy(content: string | null): string | null {
  const m = LEGACY_FRONTMATTER.exec(content ?? '')
  if (!m) return null
  const nm = /^name:\s*(.+?)\s*$/m.exec(m[1]!)
  return nm ? nm[1]!.trim().replace(/^["']+|["']+$/g, '') : null
}

const fm = (...lines: string[]): string => `---\n${lines.join('\n')}\n---\nbody`

describe('frontmatterName: the same answers as the regular expressions it replaced', () => {
  const FIXED: Array<[string, string | null]> = [
    ['a plain name', fm('name: demo')],
    ['a quoted name', fm('name: "demo"')],
    ['single quotes', fm("name: 'demo'")],
    ['unbalanced quote', fm('name: "demo')],
    ['trailing spaces', fm('name: demo   ')],
    ['tabs', fm('name:\tdemo\t')],
    ['no space after the colon', fm('name:demo')],
    ['other keys around it', fm('description: x', 'name: demo', 'tools: y')],
    ['name after a description', fm('description: name: nope', 'name: yes')],
    ['an indented name is not a name line', fm('  name: demo')],
    ['the value on the next line', '---\nname:\n  demo\n---\n'],
    ['the value two lines down', '---\nname:\n\n  demo\n---\n'],
    ['an empty name, then a later one', fm('name:', 'name: second')],
    ['only whitespace after the colon', fm('name:   ')],
    ['only line breaks after the colon', '---\nname:\n---\n'],
    ['whitespace then the end of the block', '---\nname:  \n\n---\n'],
    ['a CR in the value', '---\nname: a\rb\n---\n'],
    ['U+2028 in the value', '---\nname: a\u2028b\n---\n'],
    ['U+2029 in the value', '---\nname: a\u2029b\n---\n'],
    ['CRLF line ends', '---\r\nname: demo\r\n---\r\n'],
    ['no closing fence', '---\nname: demo\n'],
    ['no opening fence', 'name: demo\n---\n'],
    ['leading blank line', '\n---\nname: demo\n---\n'],
    ['spaces after the opening fence', '---   \nname: demo\n---\n'],
    ['empty content', ''],
    ['two name lines', fm('name: one', 'name: two')],
    ['a name line that is only quotes', fm('name: ""')],
    ['non-breaking space', fm('name:\u00a0demo\u00a0')],
  ]
  it.each(FIXED)('%s', (_name, text) => {
    expect(frontmatterName(text)).toBe(legacy(text))
  })

  it('null content', () => {
    expect(frontmatterName(null)).toBe(legacy(null))
  })

  it('30 000 generated texts give the same answer', () => {
    for (const s of generatedTexts(30000)) {
      const got = frontmatterName(s)
      const want = legacy(s)
      if (got !== want) throw new Error(`differs on ${JSON.stringify(s)}: got ${JSON.stringify(got)}, the legacy pair gave ${JSON.stringify(want)}`)
    }
  })
})

// frontmatterBlock: the linear replacement of LEGACY_FRONTMATTER. Block, and whether the preferred (last line break) alternative won,
// must equal what the expression gave, on every short text over the tokens that matter and on random longer ones.
describe('frontmatterBlock: the same block as the legacy expression', () => {
  // the reference for `usedLastBreak`: the block of the match starts right after the last line break of the opener's whitespace run
  function legacyBlock(text: string): { block: string; usedLastBreak: boolean } | null {
    const m = LEGACY_FRONTMATTER.exec(text)
    if (!m) return null
    const run = /^---(\s*)/.exec(text)![1]!
    const blockStart = m[0].length - '\n---'.length - m[1]!.length
    return { block: m[1]!, usedLastBreak: blockStart === 3 + run.lastIndexOf('\n') + 1 }
  }
  const same = (text: string): void => {
    const got = frontmatterBlock(text)
    const want = legacyBlock(text)
    if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`differs on ${JSON.stringify(text)}: got ${JSON.stringify(got)}, the legacy expression gave ${JSON.stringify(want)}`)
  }

  it.each([
    ['the plain case', '---\nname: a\n---\nbody'],
    ['a blank line after the opener, the closing fence found after the last break', '---\n\nname: a\n---\n'],
    ['the run ends in a line break and the fence follows it: the block is the earlier break to the last one', '---\n\n---\nname: a'],
    ['a run of one line break and a fence right after it: no earlier break, no match', '---\n---\n'],
    ['a long run of line breaks and no closing fence', `---${'\n'.repeat(50)}x`],
    ['a long run of line breaks and a closing fence only after text', `---${'\n'.repeat(50)}x\n---`],
    ['no line break in the run', '---   name\n---'],
    ['CRLF opener', '---\r\n\r\nname: a\r\n---\r\n'],
    ['not an opener', ' ---\nname: a\n---'],
    ['empty', ''],
  ])('%s', (_n, text) => { same(text) })

  it('every text of up to 8 characters after the fence over `-`, line break, space and `x` (87 381 texts)', () => {
    const ALPHABET = ['-', '\n', ' ', 'x']
    const build = (prefix: string, left: number): void => {
      same(prefix)
      if (left === 0) return
      for (const c of ALPHABET) build(prefix + c, left - 1)
    }
    build('---', 8)
  })

  it('300 000 random texts of up to 30 characters over `-`, line break, space, tab, CR, `x`, `n`', () => {
    const ALPHABET = ['-', '\n', ' ', '\t', '\r', 'x', 'n']
    let seed = 0x1b873593
    const next = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n }
    for (let i = 0; i < 300_000; i++) {
      let s = '---'
      const len = next(31)
      for (let j = 0; j < len; j++) s += ALPHABET[next(ALPHABET.length)]
      same(s)
    }
  })
})

// frontmatterNameOfHead: the bounded read the skill gate uses. The answer must equal the full read at EVERY cut position.
describe('frontmatterNameOfHead: the head read answers exactly what the full read answers', () => {
  const cuts = (text: string): Array<[number, boolean]> => Array.from({ length: text.length + 1 }, (_v, k) => [k, k < text.length] as [number, boolean])

  it('every cut position of 4 000 generated texts, and the loader is asked only when the head may start a frontmatter it cannot decide', async () => {
    let loads = 0
    for (const text of generatedTexts(4000)) {
      const want = frontmatterName(text)
      for (const [k, truncated] of cuts(text)) {
        const head = text.slice(0, k)
        let asked = 0
        const got = await frontmatterNameOfHead(head, truncated, () => { asked++; return Promise.resolve(text) })
        if (got !== want) throw new Error(`cut ${k} of ${JSON.stringify(text)}: got ${JSON.stringify(got)}, the full read gave ${JSON.stringify(want)}`)
        if (asked > 0) {
          loads++
          // the fallback is allowed only for a truncated head that can be the start of a frontmatter
          expect(truncated && (head.startsWith('---') || '---'.startsWith(head))).toBe(true)
        }
      }
    }
    expect(loads).toBeGreaterThan(0)
  })

  const LONG = `---\ndescription: ${'d'.repeat(300)}\nname: far-name\n---\nbody`
  it.each([
    ['a name found only past the cut (the long frontmatter)', LONG, LONG.indexOf('name: far')],
    ['a cut right after the newline of the closing fence', `---\nname: a\n${'x'.repeat(20)}\n---\nrest`, `---\nname: a\n${'x'.repeat(20)}\n`.length],
    ['a cut after the first dash of the closing fence', `---\nname: a\n${'x'.repeat(20)}\n---\nrest`, `---\nname: a\n${'x'.repeat(20)}\n-`.length],
    ['a cut after the second dash of the closing fence', `---\nname: a\n${'x'.repeat(20)}\n---\nrest`, `---\nname: a\n${'x'.repeat(20)}\n--`.length],
    ['a cut inside the opening fence', '---\nname: a\n---\nrest', 2],
    ['a cut in the whitespace run after the opening fence', `---${' '.repeat(40)}\nname: a\n---\nrest`, 20],
  ] as Array<[string, string, number]>)('%s', async (_n, text, k) => {
    const got = await frontmatterNameOfHead(text.slice(0, k), true, () => Promise.resolve(text))
    expect(got).toBe(frontmatterName(text))
  })

  // A head cut in a run of blank lines after the opener can show a block that is only whitespace (the closing fence found is the
  // text that follows the run, the real first line of the frontmatter): that match did NOT start right after the last line break,
  // so it decides nothing, and the full content is read. Taking such a match as the answer lost the name (a gate miss).
  it.each([
    ['the head ends right at a fence after a blank line', '---\n\n---\nname: far\n---\nbody', '---\n\n---'.length, 'far'],
    ['the real size: one fence, about 8 000 blank lines, a fence and the name, cut at 8192', `---\n${'\n'.repeat(8185)}---\nname: x\n---\nbody`, 8192, 'x'], // the 8192 head ends exactly after the second fence
  ] as Array<[string, string, number, string]>)('a whitespace-only block in a truncated head falls back to the full read: %s', async (_n, text, k, name) => {
    expect(frontmatterName(text)).toBe(name) // the premise: the full text has the name
    const head = text.slice(0, k)
    expect(frontmatterBlock(head)?.usedLastBreak).toBe(false) // and the head shows a block that did not start after the last line break
    expect(frontmatterName(head)).toBeNull() // so the head alone would lose the name
    let asked = 0
    const got = await frontmatterNameOfHead(head, true, () => { asked++; return Promise.resolve(text) })
    expect(got).toBe(name)
    expect(asked).toBe(1)
  })

  it('a head with no frontmatter never loads the full content, and a closed frontmatter in the head does not either', async () => {
    const never = (): Promise<string | null> => Promise.reject(new Error('the full content must not be read'))
    expect(await frontmatterNameOfHead(`${'plain body '.repeat(50)}`, true, never)).toBeNull()
    expect(await frontmatterNameOfHead(`---\nname: a\n---\n${'x'.repeat(100)}`, true, never)).toBe('a')
    expect(await frontmatterNameOfHead('', false, never)).toBeNull()
    expect(await frontmatterNameOfHead(null, false, never)).toBeNull()
  })

  it('a truncated head that opens a frontmatter without a close reads the full content (no fail-open)', async () => {
    let asked = 0
    const full = `---\n${'k: v\n'.repeat(100)}name: late\n---\nbody`
    const got = await frontmatterNameOfHead(full.slice(0, 120), true, () => { asked++; return Promise.resolve(full) })
    expect(got).toBe('late')
    expect(asked).toBe(1)
  })
})

describe('frontmatterName: linear time, whatever the shape of the text', () => {
  const N = 200_000
  const sp = ' '.repeat(N)
  const SHAPES: Array<[string, string]> = [
    ['a name, a long whitespace run, then a character (the 3.4 s shape)', `---\nname: x${sp}y\n---\n`],
    ['the same with tabs', `---\nname: x${'\t'.repeat(N)}y\n---\n`],
    ['a long whitespace run before the value', `---\nname:${sp}x\n---\n`],
    ['only whitespace after the colon', `---\nname:${sp}\n---\n`],
    ['whitespace runs on many lines', `---\n${(`name: a${' '.repeat(50)}b\n`).repeat(4000)}---\n`],
    ['many name lines that have no value', `---\n${'name:\n'.repeat(N / 6)}---\n`],
    ['a long whitespace run after the opening fence', `---${sp}x\n---\n`],
    ['no closing fence, long block', `---\nname: a${sp}`],
    ['a very long value', `---\nname: ${'a'.repeat(N)}\n---\n`],
    ['whitespace runs of non-breaking spaces', `---\nname: x${'\u00a0'.repeat(N)}y\n---\n`],
  ]
  it.each(SHAPES)('%s', (_n, text) => {
    const t0 = performance.now()
    frontmatterName(text)
    expect(performance.now() - t0).toBeLessThan(250)
  })

  // the shape of the OPENER: the fence, then a run of line breaks (the legacy expression gave the run back one break at a time and
  // rescanned the rest of the text for each: 41 ms at 8 192, 64 s at 262 144, the skill ceiling)
  const BREAKS = 262_144
  const OPENER_SHAPES: Array<[string, string]> = [
    ['a fence and 262 144 line breaks, no closing fence', `---${'\n'.repeat(BREAKS)}`],
    ['the same with a character after the run', `---${'\n'.repeat(BREAKS)}x`],
    ['the same with a closing fence at the end', `---${'\n'.repeat(BREAKS)}x\n---`],
    ['the same with CRLF', `---${'\r\n'.repeat(BREAKS / 2)}x`],
    ['a run that ends in a fence', `---${'\n'.repeat(BREAKS)}---`],
  ]
  it.each(OPENER_SHAPES)('frontmatterBlock and frontmatterName: %s', (_n, text) => {
    const t0 = performance.now()
    frontmatterBlock(text)
    frontmatterName(text)
    // the legacy expression needs 64 s here (3.6 s at a quarter of the size); the limit is loose on purpose, a loaded CI machine
    // takes 3x the quiet time of the linear read (about 0.1 s)
    expect(performance.now() - t0).toBeLessThan(2000)
  })
  it('the head read of such a skill (a truncated head with no closing fence, then the full read) is linear too', async () => {
    const text = `---${'\n'.repeat(BREAKS)}x`
    const t0 = performance.now()
    const got = await frontmatterNameOfHead(text.slice(0, 8192), true, () => Promise.resolve(text))
    expect(got).toBeNull()
    expect(performance.now() - t0).toBeLessThan(2000)
  })
})
