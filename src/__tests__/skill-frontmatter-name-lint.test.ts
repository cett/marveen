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
import { frontmatterBlock, frontmatterNameTerminator, frontmatterName } from '../web/skill-frontmatter-name.js'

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

// The reader skips ONE whitespace run after `name:` and that run may cross line breaks, so the value can sit on the next line, or two
// lines down. The region the lint looks at runs from `name:` to the line feed that ends the line holding the first value character.
describe('a value on a continuation line is looked at', () => {
  const U2028 = String.fromCharCode(0x2028)
  const U2029 = String.fromCharCode(0x2029)
  const CHARS2: Array<[string, string]> = [['CR', '\r'], ['U+2028', U2028], ['U+2029', U2029]]

  it.each(CHARS2)('%s inside a value on the next line', (label, ch) => {
    expect(frontmatterNameTerminator(`---\nname:\n  a${ch}b\n---\nbody`)).toBe(label)
  })
  it.each(CHARS2)('%s inside a value two lines down', (label, ch) => {
    expect(frontmatterNameTerminator(`---\nname:\n\n  a${ch}b\n---\nbody`)).toBe(label)
  })
  it.each(CHARS2)('%s in the whitespace run before a next-line value', (label, ch) => {
    expect(frontmatterNameTerminator(`---\nname:${ch}\n  a\n---\nbody`)).toBe(label === 'CR' ? null : label) // a CR right before the LF is a CRLF
    expect(frontmatterNameTerminator(`---\nname:  ${ch}  \n  a\n---\nbody`)).toBe(label) // not before an LF: bare
  })
  it('a bare CR inside the run, between two spaces', () => {
    expect(frontmatterNameTerminator('---\nname: \r a\n---\n')).toBe('CR')
  })
  it('a CRLF value on the next line is accepted (the CR is right before an LF)', () => {
    expect(frontmatterNameTerminator('---\r\nname:\r\n  demo\r\n---\r\nbody')).toBeNull()
    expect(frontmatterName('---\r\nname:\r\n  demo\r\n---\r\nbody')).toBe('demo')
    expect(frontmatterNameTerminator('---\nname:\r\n\r\n  demo\r\n---\n')).toBeNull()
  })
  it('a terminator on the line AFTER the value is not part of the name', () => {
    expect(frontmatterNameTerminator(`---\nname:\n  demo\ndescription: x${U2028}y\n---\n`)).toBeNull()
  })
  it('a terminator after the value on its own line is part of the name line (the region ends at the LF that ends that line)', () => {
    expect(frontmatterNameTerminator(`---\nname:\n  demo${U2029}\n---\n`)).toBe('U+2029')
  })
})

// The oracle property (a second reader, written independently of the lint): a reader that ends lines ONLY at LF and starts name lines
// ONLY after an LF, with the same block finder and the same whitespace-run rule. When the lint accepts a text, the JavaScript reader
// and the oracle must read the SAME name (null and empty are the same: the caller drops both). It is the regression guard for the
// whole class: a list of shapes cannot be, an accepted divergence found by the generator is.
describe('the oracle property: an accepted text is read the same by a reader that knows only LF', () => {
  function oracleName(text: string): string | null {
    const found = frontmatterBlock(text)
    if (!found) return null
    const block = found.block
    const lineStart = /(?:^|\n)name:/g
    for (let hit = lineStart.exec(block); hit !== null; hit = lineStart.exec(block)) {
      const from = hit.index + hit[0].length
      let k = from
      while (k < block.length && /\s/.test(block[k]!)) k++
      if (k < block.length) {
        let e = k
        while (e < block.length && block[e] !== '\n') e++
        return block.slice(k, e).trim().replace(/^["']+|["']+$/g, '')
      }
      for (let i = k - 1; i >= from; i--) if (block[i] !== '\n') return ''
    }
    return null
  }
  const same = (a: string | null, b: string | null): boolean => (a ?? '') === (b ?? '')

  it('the oracle itself agrees with the reader on plain LF and CRLF skills (it is not vacuous)', () => {
    for (const t of ['---\nname: demo\n---\nb', '---\nname:\n  demo\n---\nb', '---\r\nname: demo\r\n---\r\nb', '---\nname: "demo"\n---\nb']) {
      expect(oracleName(t), t).toBe(frontmatterName(t))
    }
  })

  it('the oracle does see the divergence the lint exists for (so a vacuous property is not green by accident)', () => {
    const t = `---\nname:\n  a${String.fromCharCode(0x2028)}b\n---\n`
    expect(same(oracleName(t), frontmatterName(t))).toBe(false)
    expect(frontmatterNameTerminator(t)).toBe('U+2028')
  })

  it('150 000 generated texts: no accepted text is read differently', () => {
    const TOKENS = ['name:', 'name:', 'name: ', ' ', ' ', '  ', '\t', '\n', '\n', '\r', '\r\n', '\r\n', String.fromCharCode(0x2028), String.fromCharCode(0x2029), '"', "'", 'a', 'b', 'x', '---', '\n---', 'description:']
    let seed = 0x7f4a7c15
    const next = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n }
    let accepted = 0
    for (let i = 0; i < 150_000; i++) {
      let s = ['---\n', '---\r\n', '---  \n', '---\n\n'][next(4)]!
      const n = next(14)
      for (let j = 0; j < n; j++) s += TOKENS[next(TOKENS.length)]
      s += ['\n---\ntail', '\r\n---\r\ntail', '\n---', ''][next(4)]
      if (frontmatterNameTerminator(s) !== null) continue
      accepted++
      if (!same(frontmatterName(s), oracleName(s))) throw new Error(`accepted but read differently: ${JSON.stringify(s)}: reader ${JSON.stringify(frontmatterName(s))}, LF-only reader ${JSON.stringify(oracleName(s))}`)
    }
    expect(accepted).toBeGreaterThan(5000) // the property was exercised, not skipped
  })
})
