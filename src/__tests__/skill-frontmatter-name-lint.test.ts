// frontmatterNameTerminator (src/web/skill-frontmatter-name.ts): the write-time lint of the frontmatter `name:` line.
//
// "A frontmatter name contains a line terminator" means, exactly:
//   (a) the raw text of a `name:` line (up to the next \n, one CR before that \n allowed: a CRLF file is normal) holds a CR, U+2028
//       or U+2029, or
//   (b) a `name:` line starts right after a terminator that is not \n.
// Every name line of the block is checked. Other keys, the body and a text without a frontmatter block are not looked at.
//
// Each cell has a red a removed rule would give (a mutant that drops one of the three characters, the CRLF allowance, the line-start
// rule or the every-line loop turns the matching cell red). Neutral fixtures only.
import { describe, it, expect } from 'vitest'
import { frontmatterNameTerminator, frontmatterName } from '../web/skill-frontmatter-name.js'

const CASES: Array<[string, string, string]> = [
  ['CR', '\r', 'CR'],
  ['U+2028', '\u2028', 'U+2028'],
  ['U+2029', '\u2029', 'U+2029'],
]

describe('(a) a terminator inside the name line is refused, one character at a time', () => {
  it.each(CASES)('%s in the middle of the value', (_n, ch, label) => {
    expect(frontmatterNameTerminator(`---\nname: a${ch}b\n---\nbody`)).toBe(label)
  })
  it.each(CASES)('%s at the end of the value, before the line break (only CR of a CRLF is allowed, a lone one is not at U+2028/9)', (_n, ch, label) => {
    const text = `---\nname: a${ch}\n---\nbody`
    // a CR right before \n is the CR of a CRLF line end: that one passes, the two others do not
    expect(frontmatterNameTerminator(text)).toBe(ch === '\r' ? null : label)
  })
  it.each(CASES)('%s as the whole value', (_n, ch, label) => {
    expect(frontmatterNameTerminator(`---\nname:${ch}\n---\n`)).toBe(ch === '\r' ? null : label)
  })
  it('two CRs in a row at the end: the first is not the CR of a CRLF', () => {
    expect(frontmatterNameTerminator('---\nname: a\r\r\n---\n')).toBe('CR')
  })
  it.each(CASES)('%s on the last line of the block (no \\n after it but the closing fence)', (_n, ch, label) => {
    expect(frontmatterNameTerminator(`---\ndescription: d\nname: a${ch}b\n---\n`)).toBe(label)
  })
})

describe('(b) a name line that starts after a terminator that is not \\n is refused', () => {
  it.each(CASES)('description: x%sname: y (%s)', (_n, ch, label) => {
    expect(frontmatterNameTerminator(`---\ndescription: x${ch}name: y\n---\n`)).toBe(label)
    // and the reader this gate is built on does see a name there: that is the divergence the lint closes
    expect(frontmatterName(`---\ndescription: x${ch}name: y\n---\n`)).toBe('y')
  })
  it('a name line right after a lone CR at the start of the block', () => {
    expect(frontmatterNameTerminator('---\n\rname: y\n---\n')).toBe('CR')
  })
})

describe('what passes', () => {
  it('a plain name', () => { expect(frontmatterNameTerminator('---\nname: skill-a\n---\nbody')).toBeNull() })
  it('a CRLF file (the CR of every line end is allowed)', () => {
    expect(frontmatterNameTerminator('---\r\nname: skill-a\r\ndescription: d\r\n---\r\nbody\r\n')).toBeNull()
    expect(frontmatterName('---\r\nname: skill-a\r\n---\r\n')).toBe('skill-a')
  })
  it('a text with no frontmatter block, and the empty text', () => {
    expect(frontmatterNameTerminator('')).toBeNull()
    expect(frontmatterNameTerminator('name: a\rb')).toBeNull()
    expect(frontmatterNameTerminator('---\nname: a\rb\n')).toBeNull() // no closing fence: not a block
  })
  it.each(CASES)('a %s in another key, in the body, or in a quoted description is not looked at', (_n, ch) => {
    expect(frontmatterNameTerminator(`---\nname: skill-a\ndescription: x${ch}y\n---\nbody${ch}more`)).toBeNull()
  })
  it('a name key that is not at column 0 is not a name line', () => {
    expect(frontmatterNameTerminator('---\n  name: a\rb\n---\n')).toBeNull()
  })
  it('a terminator after the closing fence is not in the block', () => {
    expect(frontmatterNameTerminator('---\nname: a\n---\nname: b\rc')).toBeNull()
  })
})

describe('every name line is checked, not only the one frontmatterName would return', () => {
  it('a clean first name line and a bad second one', () => {
    expect(frontmatterName('---\nname: good\nname: bad\u2028x\n---\n')).toBe('good')
    expect(frontmatterNameTerminator('---\nname: good\nname: bad\u2028x\n---\n')).toBe('U+2028')
  })
  it('a bad first name line and a clean second one', () => {
    expect(frontmatterNameTerminator('---\nname: ba\u2029d\nname: good\n---\n')).toBe('U+2029')
  })
})

describe('linear time', () => {
  it('a block of 100 000 name lines and a long run of CRLF finish in milliseconds', () => {
    const many = `---\n${'name: a\r\n'.repeat(100_000)}---\n`
    const t0 = performance.now()
    expect(frontmatterNameTerminator(many)).toBeNull()
    expect(performance.now() - t0).toBeLessThan(500)
    const longLine = `---\nname: ${'a'.repeat(200_000)}\n---\n`
    const t1 = performance.now()
    expect(frontmatterNameTerminator(longLine)).toBeNull()
    expect(performance.now() - t1).toBeLessThan(250)
  })
})
