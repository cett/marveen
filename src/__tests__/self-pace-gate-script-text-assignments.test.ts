// A line of a script text such as `n += open(file, "w")` or `items[0] = open(...)` is not a shell assignment in front of a command:
// the call on its right side is judged. `NAME+=v` and `NAME[i]=v` are skipped as an assignment only directly before a git word.
// Neutral fixture only: a tmp install with made-up paths. The commands are judged as strings, nothing runs.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
const touch = (p: string, body = '// x\n') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body) }

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'script-assign-'))
  root = join(base, 'fixture-root')
  for (const rel of ['scripts/self-pace-gate.mjs', 'scripts/hooks/x.py']) touch(join(root, rel))
  touch(join(root, 'store', 'egress-allowlist.json'), '{"domains":[]}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const opts = () => ({ scriptsDir: join(root, 'scripts'), storeDir: join(root, 'store'), allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd: root })
const denied = (command: string) => Boolean(gateDecision('Bash', { command }, opts()).deny)

describe('a call on the right side of an assignment in a script text is judged', () => {
  const calls = [
    ['quoted call', (p: string) => `open("${p}","w")`],
    ['call with a write', (p: string) => `open('${p}','w').write('x')`],
  ] as const
  const cells = ['python3 -', 'python3', 'node -'].flatMap((run) =>
    ['n+=', 'items[0]=', 'd["a"]=', 'items[0]+='].flatMap((left) => calls.map(([name, call]) => [run, left, name, call] as const)))
  it.each(cells)('refused: %s, %s %s', (run, left, _name, call) => {
    expect(denied(`${run} <<'EOF'\n${left}${call(join(root, 'scripts/hooks/x.py'))}\nEOF`)).toBe(true)
  })
  it('refused: a git word behind the call does not make it an assignment', () => {
    const p = join(root, 'scripts/hooks/x.py')
    expect(denied(`python3 - <<'EOF'\nn+=open("${p}","w") if git else 0\nEOF`)).toBe(true)
    expect(denied(`python3 - <<'EOF'\nn+=open("${p}","w") git\nEOF`)).toBe(true)
  })
  it.each(['git log', 'git show', 'git status', 'git diff', 'git grep x'])('refused: a line that starts like an assignment before a git read, with a write behind it: %s', (read) => {
    const p = join(root, 'scripts/hooks/x.py')
    expect(denied(`ruby - <<'EOF'\nn+= ${read} or File.write("${p}","x")\nEOF`)).toBe(true)
    expect(denied(`ruby - <<'EOF'\nn[0]= ${read} or File.write("${p}","x")\nEOF`)).toBe(true)
  })
})

describe('an ordinary script text and an assignment before git', () => {
  it.each([
    `python3 - <<'EOF'\nrows=[]\nrows+=[1]\nd={}\nd["a"]=2\nprint(rows,d)\nEOF`,
    `python3 - <<'EOF'\ns=""\ns+="a line of text"\nn=0\nn+=len(s)\nprint(s)\nEOF`,
  ])('allowed: %s', (c) => {
    expect(denied(c)).toBe(false)
  })
  it.each(['FOO+=1 git checkout x', 'FOO[0]=1 git checkout x', 'A+=1 B+=2 git reset --hard'])('refused in the install: %s', (c) => {
    expect(denied(c)).toBe(true)
  })
})
