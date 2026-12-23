import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { isSendInvocation } from '../../scripts/email-send-gate.mjs'

// A `${ ... }` word is a frame of its own in the substitution reader (scripts/shell-subst.mjs): it ends at its
// closing brace, so a `)` in it does not close the `$( )` body around it, and a substitution in a quote run of a
// double-quoted word still runs. The send classifier reads the bodies, so these shapes must classify as the shell runs them.

const X = 'sendmail probe@example.invalid'

const RUNS: Array<[string, string]> = [
  ['default word with a paren', `echo "$(echo \${x:-)}; ${X} )"`],
  ['alternative word with a paren', `echo "$(echo \${x:+)}; ${X} )"`],
  ['pattern word with a paren', `echo "$(echo \${x/)/y}; ${X} )"`],
  ['nested word with a paren', `echo "$(echo \${x:-\${y:-)}}; ${X} )"`],
  ['double-quoted paren in the word', `echo "$(echo \${x:-")"}; ${X} )"`],
  ['double-quoted paren in a word in a double quote', `echo "$(echo "\${x:-")"}"; ${X} )"`],
  ['single-quoted paren in the word', `echo "$(echo \${x:-')'}; ${X} )"`],
  ['quote run holds a brace', `echo "$(echo \${x:-'}'}; ${X} )"`],
  ['unquoted body', `echo $(echo \${x:-)}; ${X} )`],
  ['assignment', `V="$(echo \${x:-)}; ${X} )"; echo $V`],
  ['heredoc body', `cat <<EOF\n$(echo \${x:-)}; ${X} )\nEOF\n`],
  ['substitution in a quote run of a double-quoted word', `echo "\${x:-'$(${X})'}"`],
  ['substitution in an ANSI-C run of a double-quoted word', `echo "\${x:-$'$(${X})'}"`],
  ['pid then a plain quote in a word', `echo \${x:-$$'\\'$(${X})'x'}`],
]

const TEXT: Array<[string, string]> = [
  ['default word, nothing sent', 'echo "${x:-mail}"'],
  ['recipient default in a text', 'echo "to: ${TO:-nobody@example.invalid}"'],
  ['paren word, harmless body', 'echo "$(echo ${x:-)})"'],
  ['paren word, then the command word in single quotes', `echo "$(echo \${x:-)})"; echo '${X}'`],
  ['single-quote run in command text is text', `echo \${x:-'$(${X})'}`],
  ['a backslash keeps a dollar in a quote run from running', `echo "\${x:-'\\$(${X})'}"`],
  ['grep for the word', 'grep -c sendmail /etc/aliases'],
  ['mail word as an argument', 'ls ${MAILDIR:-/var/mail}'],
]

describe('send classifier: ${ } words', () => {
  for (const [name, cmd] of RUNS) {
    it(`sends: ${name}`, () => {
      expect(isSendInvocation(cmd)).toBe(true)
    })
  }
  for (const [name, cmd] of TEXT) {
    it(`does not send: ${name}`, () => {
      expect(isSendInvocation(cmd)).toBe(false)
    })
  }
})
