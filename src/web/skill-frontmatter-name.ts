// The `name:` of a skill's frontmatter, read in LINEAR time.
//
// This is the ONE reader of the name (the hook used to carry a Python copy of it; the route now answers `names`, the copy is gone).
// It used to be two regular expressions (the first one is now frontmatterBlock, also linear):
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
const NAME_LINE = /^name:/gm
const TERMINATOR = /[\n\r\u2028\u2029]/
const WS = /\s/

/**
 * The frontmatter block of a skill, in LINEAR time: exactly the group 1 of the regular expression /^---\s*\n([\s\S]*?)\n---/ that this
 * replaces (src/__tests__/skill-frontmatter-name.test.ts runs both on generated texts), or null when that expression does not match.
 *
 * Why not the expression: `\s*` takes the whole whitespace run after the opening fence and then gives it back one line break at a
 * time, and for each of them the lazy block scans on to the end of the text looking for `\n---`. `---` + N line breaks and no closing
 * fence therefore costs O(N^2): 64 s at 256 KiB, on the dashboard's event loop, for text a tenant user writes.
 *
 * The derivation (the expression tries the whitespace run LONGEST first, so the block it prefers starts after the LAST line break
 * of the run):
 *   - the opener is `---` at index 0, then a whitespace run [3, runEnd) (`\s` of JavaScript); `last` is the last `\n` in that run,
 *     no `\n` in it means no match
 *   - preferred: the block starts at last + 1 and ends at the first `\n---` from there (usedLastBreak: true)
 *   - none found: the only other closing fence a backtracked run can reach is the line break `last` itself, when it is the final
 *     character of the run and `---` follows the run; the block is then what lies between the previous line break and `last`,
 *     which is whitespace only (usedLastBreak: false); with no earlier line break there is no match
 */
export function frontmatterBlock(text: string): { block: string; usedLastBreak: boolean } | null {
  if (!text.startsWith('---')) return null
  let runEnd = 3
  while (runEnd < text.length && WS.test(text[runEnd]!)) runEnd++
  const last = text.lastIndexOf('\n', runEnd - 1)
  if (last < 3) return null
  const close = text.indexOf('\n---', last + 1)
  if (close !== -1) return { block: text.slice(last + 1, close), usedLastBreak: true }
  if (last === runEnd - 1 && text.startsWith('---', runEnd)) {
    const prev = last > 3 ? text.lastIndexOf('\n', last - 1) : -1
    if (prev >= 3) return { block: text.slice(prev + 1, last), usedLastBreak: false }
  }
  return null
}

const NON_LF_TERMINATOR = /[\r\u2028\u2029]/

function terminatorLabel(ch: string): string {
  return ch === '\r' ? 'CR' : ch === '\u2028' ? 'U+2028' : 'U+2029'
}

/**
 * Write-time lint: does a `name:` line of the frontmatter carry a line terminator other than `\n` (and the CR of a CRLF)?
 * Returns the label of the first such character (`CR`, `U+2028`, `U+2029`), or null.
 *
 * Why: this reader (and the tenant-skill gate built on it) ends a line at \n, \r, U+2028 and U+2029, as a JavaScript `.` and `$` do,
 * while another reader of the same text (a YAML loader, Python's splitlines, the skill loader of Claude Code) may end it only at
 * \n, or at a different set. A name the gate reads as `a` can then be `a\rb` somewhere else, and a line `description: x\rname: y`
 * is a name line to this reader and a description to the other. "A frontmatter name contains one" means, exactly, either:
 *   - the region of a `name:` line holds a CR that is not right before a `\n`, a U+2028 or a U+2029, or
 *   - a `name:` line starts right after a terminator that is not `\n` (this reader sees a line start where `\n` readers see none).
 * The REGION of a `name:` line runs from `name:` to the `\n` that ends the line holding the first non-whitespace character after
 * it (or to the end of the block): the reader skips one whitespace run after `name:` and that run may cross line breaks, so a value
 * on the next line, or two lines down, is part of the name, and is looked at. A CR is fine only right before a `\n` (a CRLF file,
 * the CRLF of a next-line value included).
 * EVERY `name:` line of the block is checked, not only the one frontmatterName would return. Other keys and the body are not
 * looked at: only the name decides what the gate compares. A text with no frontmatter block has no name line.
 */
export function frontmatterNameTerminator(content: string): string | null {
  const found = frontmatterBlock(content)
  if (!found) return null
  const block = found.block
  const lines = /^name:/gm
  for (let hit = lines.exec(block); hit !== null; hit = lines.exec(block)) {
    if (hit.index > 0 && block[hit.index - 1] !== '\n') return terminatorLabel(block[hit.index - 1]!)
    // the region: `name:`, the whitespace run (it may cross line breaks), and the rest of the line that holds the first value character
    let k = hit.index + 5
    while (k < block.length && WS.test(block[k]!)) k++
    const nl = block.indexOf('\n', k)
    const region = block.slice(hit.index, nl === -1 ? block.length : nl)
    for (let i = 0; i < region.length; i++) {
      const c = region[i]!
      if (c === '\r') {
        // fine right before a line feed, and as the last character of the region (the line feed that ends it is not in it)
        if (i !== region.length - 1 && region[i + 1] !== '\n') return terminatorLabel(c)
      } else if (NON_LF_TERMINATOR.test(c)) return terminatorLabel(c)
    }
  }
  return null
}

export function frontmatterName(content: string | null): string | null {
  const found = frontmatterBlock(content ?? '')
  if (!found) return null
  const block = found.block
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
  const found = frontmatterBlock(text)
  if (found?.usedLastBreak) return frontmatterName(text)
  // (a head shorter than the fence, such as '--', may still be the start of one; the real head is thousands of characters long)
  if (!text.startsWith('---') && !'---'.startsWith(text)) return null
  return frontmatterName(await readFull())
}
