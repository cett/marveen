// A small deterministic generator of skill-like texts (no dependency, the same texts on every run), built from the tokens that
// matter to the frontmatter reader: `name:`, quotes, spaces, every line terminator, the fences. Shared by the differential cells of
// src/__tests__/skill-frontmatter-name.test.ts and the skill-gate route cells.
export function* generatedTexts(count: number): Generator<string> {
  let seed = 0x2545f491
  const next = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n }
  const TOKENS = ['name:', 'name:', 'name: ', ' ', ' ', '  ', '\t', '\n', '\n', '\r', '\r\n', ' ', ' ', ' ', '"', "'", 'a', 'b', 'demo', '---', '\n---', 'description:', 'x y', ':']
  for (let i = 0; i < count; i++) {
    let s = next(4) === 0 ? '' : '---\n'
    const n = next(14)
    for (let j = 0; j < n; j++) s += TOKENS[next(TOKENS.length)]
    if (next(3) !== 0) s += '\n---\ntail'
    yield s
  }
}
