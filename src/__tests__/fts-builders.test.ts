// The tokenizer of the free-form search queries (db/fts.ts) and the tsquery text built from it. The tokenizer is the
// guard of the tsquery: only letters and digits may reach it. The golden value was captured from the code before the
// builders moved into db/fts.ts (develop 8f9a03802). Pure text functions, no database.
// The source pin at the end is weak (a text scan, named as such).
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { ftsPgTsQuery, ftsTokens } from '../db/fts.js'

const INPUTS = [
  '', ' ', 'hello', 'Hello World', 'rank-check', 'serper.dev', 'a_b', 'http://x.hu/p?q=1', 'jo@ex.com',
  'AND OR NOT', 'NEAR(a b)', '"quoted phrase"', '*', 'a\\b', "it's", 'ö ő ü ű', 'tier_1 100%',
  'a'.repeat(70), 'word '.repeat(25), 'w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12 w13 w14 w15 w16 w17 w18 w19 w20 w21 w22',
]

// JSON.stringify of the space-joined tokens over INPUTS.
const GOLDEN = '["","","hello","hello world","rank check","serper dev","a b","http x hu p q 1","jo ex com","and or not","near a b","quoted phrase","","a b","it s","ö ő ü ű","tier 1 100","aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","word word word word word word word word word word word word word word word word word word word word","w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12 w13 w14 w15 w16 w17 w18 w19 w20"]'

describe('ftsTokens', () => {
  it('gives the same tokens for every input (20 inputs: empty, punctuation, operators, quotes, 64+ chars, 20+ tokens)', () => {
    expect(INPUTS.length).toBe(20)
    expect(JSON.stringify(INPUTS.map((q) => ftsTokens(q).join(' ')))).toBe(GOLDEN)
  })

  it('returns no token for empty, blank or punctuation-only input', () => {
    expect(ftsTokens('')).toEqual([])
    expect(ftsTokens('   ')).toEqual([])
    expect(ftsTokens('!!!***???')).toEqual([])
  })

  it('keeps no operator or quote character, so none can enter the tsquery', () => {
    expect(ftsTokens('"foo" (bar) baz qux:zap')).toEqual(['foo', 'bar', 'baz', 'qux', 'zap'])
    expect(ftsTokens("a & b | !c <-> d:* 'e' f\\g")).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'])
  })

  it('caps at 20 tokens', () => {
    const many = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ')
    expect(ftsTokens(many)).toHaveLength(20)
  })

  it('truncates individual tokens longer than 64 chars', () => {
    expect(ftsTokens('a'.repeat(200))).toEqual(['a'.repeat(64)])
  })

  it('preserves unicode letters and digits', () => {
    expect(ftsTokens('Árvíztűrő 42')).toEqual(['árvíztűrő', '42'])
  })
})

describe('ftsPgTsQuery', () => {
  it('prefix-matches every token and ANDs them', () => {
    expect(ftsPgTsQuery(['hello', 'world'])).toBe('hello:* & world:*')
  })

  it('restricts the match to the given weight', () => {
    expect(ftsPgTsQuery(['hello', 'world'], 'A')).toBe('hello:A* & world:A*')
  })

  it('is null when there is no token', () => {
    expect(ftsPgTsQuery([])).toBeNull()
    expect(ftsPgTsQuery(ftsTokens('!!!'), 'A')).toBeNull()
  })
})

describe('no FTS5 text in the db modules (weak source pin, named as such)', () => {
  it('no db module spells an FTS5 MATCH clause', () => {
    const dir = path.resolve(__dirname, '..', 'db')
    const offenders: string[] = []
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.ts')) continue
      const code = readFileSync(path.join(dir, f), 'utf8')
        .split('\n')
        .filter((l) => !l.trimStart().startsWith('//'))
        .join('\n')
      if (/\bMATCH\s+[?@:]/i.test(code)) offenders.push(f)
    }
    expect(offenders).toEqual([])
  })
})
