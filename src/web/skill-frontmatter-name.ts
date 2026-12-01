// The `name:` of a skill's frontmatter, read in LINEAR time.
//
// This is the ONE reader of the name (the hook used to carry a Python copy of it; the route now answers `names`, the copy is gone).
// It used to be two regular expressions:
//   /^---\s*\n([\s\S]*?)\n---/   then   /^name:\s*(.+?)\s*$/m
// The second one is quadratic: `(.+?)\s*$` is a lazy run followed by a whitespace run, and on a line `name: x` + N spaces + `y` every
// step of the lazy run re-scans the rest of the spaces (40 000 spaces cost 3.4 s on the dashboard's event loop). A skill's content has
// no size ceiling and a tenant user writes it, so the read must not depend on the shape of the text.
//
// The result is EXACTLY what the pair gave (src/__tests__/skill-frontmatter-name.test.ts runs both on generated inputs): the first
// `name:` line whose value can be read, the value being the rest of the line without its trailing whitespace, then trimmed and
// stripped of surrounding quotes. A value that is only whitespace reads as '' (the caller drops it).
//
//   - line terminators are the ones a JavaScript `.` and `$` (with the m flag) know: \n, \r, U+2028 and U+2029
//   - after `name:` ONE whitespace run is skipped (it may cross lines, as `\s*` did), then the value is the rest of that line
//   - no value at all (only whitespace to the end of the block): a whitespace character that is not a terminator reads as the value
//     '' (that is how `.+?` could still match one), otherwise the next `name:` line is tried
const FRONTMATTER_RX = /^---\s*\n([\s\S]*?)\n---/
const NAME_LINE = /^name:/gm
const TERMINATOR = /[\n\r\u2028\u2029]/
const WS = /\s/

export function frontmatterName(content: string | null): string | null {
  const m = FRONTMATTER_RX.exec(content ?? '')
  if (!m) return null
  const block = m[1]!
  NAME_LINE.lastIndex = 0
  for (let hit = NAME_LINE.exec(block); hit !== null; hit = NAME_LINE.exec(block)) {
    const from = hit.index + 5
    let k = from
    while (k < block.length && WS.test(block[k]!)) k++
    if (k < block.length) {
      let e = k
      while (e < block.length && !TERMINATOR.test(block[e]!)) e++
      return block.slice(k, e).trim().replace(/^["']+|["']+$/g, '')
    }
    // only whitespace to the end: a non-terminator character in it is the one `.+?` could take
    for (let i = k - 1; i >= from; i--) if (!TERMINATOR.test(block[i]!)) return ''
  }
  return null
}

/**
 * FRONTMATTER_RX tries the whitespace run after the opening fence LONGEST first, so the block it prefers starts after the LAST line
 * break of that run (`---\n\n---` reads as an opener, then a block that runs to a later fence, when the text has one). A match in
 * a cut head that started the block at an EARLIER line break means the preferred alternative found no closing fence inside the
 * head: the full text may close it past the cut, and then the full read answers differently.
 */
function usesLastLineBreakOfOpener(text: string, m: RegExpExecArray): boolean {
  const run = /^---(\s*)/.exec(text)![1]!
  const lastBreak = 3 + run.lastIndexOf('\n')
  const blockStart = m[0].length - '\n---'.length - m[1]!.length
  return blockStart === lastBreak + 1
}

/**
 * The frontmatter name of a skill from the HEAD of its content (the first N characters) and a loader for the full content.
 * The answer is EXACTLY frontmatterName(full content), and the loader runs only when the head cannot decide:
 *
 *   - not truncated: the head IS the content
 *   - a frontmatter block (`---`, a line end, ..., a line end, `---`) found inside the head that starts after the last line break of
 *     the opener's whitespace run (the alternative the regex prefers): the first closing fence of the full text is that same fence
 *     (an earlier one would be inside the head too, and a fence that straddles the cut starts later than one that lies inside
 *     it), and the whitespace run cannot reach the cut, because the closing fence has to follow it
 *   - no block in the head, and the head cannot be the start of `---`: no opener anywhere (the opener is anchored to the start)
 *   - otherwise (the head opens a frontmatter whose end the cut may hide, including a cut inside the closing fence): read it in full
 */
export async function frontmatterNameOfHead(head: string | null, truncated: boolean, readFull: () => Promise<string | null>): Promise<string | null> {
  if (!truncated) return frontmatterName(head)
  const text = head ?? ''
  const m = FRONTMATTER_RX.exec(text)
  if (m && usesLastLineBreakOfOpener(text, m)) return frontmatterName(text)
  // (a head shorter than the fence, such as '--', may still be the start of one; the real head is thousands of characters long)
  if (!text.startsWith('---') && !'---'.startsWith(text)) return null
  return frontmatterName(await readFull())
}
