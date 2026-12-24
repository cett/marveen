// Writers whose target only exists at run time (xargs, loops, substitutions). No word of such a command names the file
// that gets written, so the gate judges the CONSUMER: a program that can write is refused unless its targets are
// provably outside the install. Every refusal has an allowed twin. Neutral fixture only; no command is ever executed.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string // the install
let agentCwd: string // a sub-agent's own directory, under the install
let wt: string // a copy outside the install
const touch = (p: string, body = '// x\n') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body) }

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'runtime-targets-'))
  root = join(base, 'fixture-root')
  wt = join(base, 'worktrees', 'feat')
  agentCwd = join(root, 'agents', 'agent-a')
  for (const r of [root, wt]) for (const rel of ['scripts/self-pace-gate.mjs', 'scripts/hooks/egress-gate.mjs', 'scripts/agent-api.sh', 'src/web/hook-registration-guard.ts']) touch(join(r, rel))
  mkdirSync(agentCwd, { recursive: true })
  mkdirSync(join(wt, 'sub'), { recursive: true })
  touch(join(root, 'store', 'egress-allowlist.json'), '{"domains":[]}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const opts = (cwd: string) => ({ scriptsDir: join(root, 'scripts'), storeDir: join(root, 'store'), allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd })
const decide = (command: string, cwd: string) => gateDecision('Bash', { command }, opts(cwd))
// @R = the install, @W = the copy, @B = the directory above both
const fill = (c: string) => c.replaceAll('@R', root).replaceAll('@W', wt).replaceAll('@B', base)
const inAgent = (c: string) => ({ c, r: decide(fill(c), agentCwd) })
const inRoot = (c: string) => ({ c, r: decide(fill(c), root) })
const inCopy = (c: string) => ({ c, r: decide(fill(c), wt) })
const expectDenied = (v: { c: string; r: unknown }) => expect(v).toEqual({ c: v.c, r: { deny: true, reason: 'runtime-target' } })
const expectAllowed = (v: { c: string; r: unknown }) => expect(v).toEqual({ c: v.c, r: { deny: false } })

// one statement each, with a source the gate can prove when it runs outside the install
const PROVABLE = [
  "git ls-files '*.mjs' | xargs -n1 node --check",
  'git ls-files \'*.py\' | xargs python3 -m py_compile',
  'git diff --name-only origin/develop | xargs npx eslint',
  'git diff --name-only origin/develop | xargs npx vitest run',
  "git ls-files -z '*.sh' | xargs -0 shellcheck",
  "grep -rl x src | xargs sed -i '' 's/a/b/'",
  "git ls-files | xargs sed -i '' 's/a/b/'",
  "git grep -l x | xargs perl -pi -e 's/a/b/'",
  'git diff --name-only | xargs tee',
  'git ls-files | grep -v test | head -n 20 | sort -u | uniq | xargs rm',
  'git ls-files | tail -5 | xargs -r -n 1 -P4 chmod +x',
  "find . -type f -name '*.ts' -print0 | xargs -0 sed -i '' 's/a/b/'",
  "ls src | xargs -I{} touch src/{}",
  'echo a b | xargs rm',
  "printf '%s\\n' a b | xargs rm",
  "git ls-files | xargs -I{} sh -c 'sed -i \"\" s/a/b/ \"{}\"'",
  "git ls-files | xargs sh -c 'sed -i \"\" s/a/b/ \"$@\"' _",
  "git ls-files | timeout 5 xargs -n1 sed -i '' s/a/b/",
  "git ls-files | xargs env sed -i '' s/a/b/",
  "git ls-files | xargs --max-args=1 rm",
  'for f in $(git ls-files \'*.sh\'); do bash -n "$f"; done',
  "for f in $(git ls-files); do sed -i '' s/a/b/ \"$f\"; done",
  "for f in $(find web -name '*.ts'); do g=\"$f\"; sed -i '' s/a/b/ \"$g\"; done",
  "git ls-files | while read -r f; do sed -i '' s/a/b/ \"$f\"; done",
  "git ls-files | while IFS= read -r f; do mv \"$f\" \"$f.bak\"; done",
  "while read -r f; do rm \"$f\"; done < <(git ls-files)",
  "sed -i '' s/a/b/ $(git ls-files)",
  'rm $(git diff --name-only)',
  'echo x > "$(git rev-parse --show-toplevel)/out.txt"',
  "xargs sed -i '' s/a/b/ < <(git ls-files)",
]

describe('a run-time target in the install is refused; the same one statement behind `cd <copy> &&` is free', () => {
  it.each(PROVABLE)('refused in the agent directory: %s', (c) => { expectDenied(inAgent(c)) })
  it.each(PROVABLE)('refused in the install root: %s', (c) => { expectDenied(inRoot(c)) })
  it.each(PROVABLE)('free in the copy: %s', (c) => { expectAllowed(inCopy(c)) })
  it.each(PROVABLE)('free behind a leading cd from the agent directory: %s', (c) => { expectAllowed(inAgent(`cd @W && ${c}`)) })
  it('a leading cd into the install is refused from the copy', () => {
    expectDenied(inCopy("cd @R && git ls-files | xargs sed -i '' s/a/b/"))
    expectDenied(inCopy('cd @R/web && for f in $(ls); do rm "$f"; done'))
  })
})

describe('the leading cd only counts when nothing can run without it', () => {
  it.each([
    'cd @W; git ls-files | xargs rm',
    'cd @W || true && git ls-files | xargs rm',
    'cd @W && true; git ls-files | xargs rm',
    'cd @W && true\ngit ls-files | xargs rm',
    'cd @W && true || git ls-files | xargs rm',
    'cd @W && sleep 1 & git ls-files | xargs rm',
    '(cd @W) && git ls-files | xargs rm',
    'cd @W && git ls-files | xargs rm && cd @R && git ls-files | xargs rm',
    'cd "$(cat where)" && git ls-files | xargs rm',
    'cd $UNSET && git ls-files | xargs rm',
    'CDPATH=/x && cd @W && git ls-files | xargs rm',
    'pushd @W && popd && git ls-files | xargs rm',
    'cd @W && for f in $(git ls-files); do true; done; sed -i "" s/a/b/ $(git ls-files)',
  ])('refused from the agent directory: %s', (c) => { expectDenied(inAgent(c)) })
  it.each([
    'cd @W && git ls-files | xargs rm && echo done',
    'cd @W && git status | head && git ls-files | xargs rm',
    'cd @W && for f in $(git ls-files); do node --check "$f"; rm "$f.tmp"; done',
    'cd @W && if true; then git ls-files | xargs rm; fi',
    'cd @W && while read -r f; do rm "$f"; done < <(git ls-files)',
  ])('free: %s', (c) => { expectAllowed(inAgent(c)) })
})

describe('CDPATH sends a relative cd elsewhere', () => {
  it('refused in the copy with CDPATH, free without it', () => {
    expectDenied(inCopy('export CDPATH=/x && cd sub && git ls-files | xargs rm'))
    expectAllowed(inCopy('cd sub && git ls-files | xargs rm'))
  })
})

describe('what is not proof, even in the copy', () => {
  it.each([
    // the source
    "cat list | xargs sed -i '' s/a/b/",
    "xargs sed -i '' s/a/b/ < list",
    'git ls-files | xargs -a list rm',
    'git ls-files | xargs --arg-file=list rm',
    'git ls-files | xargs rm < list',
    'xargs rm',
    'git log --format=%H | xargs rm',
    'curl -s http://127.0.0.1:1/x | xargs rm',
    '(git ls-files; cat list) | xargs rm',
    'git ls-files || xargs rm',
    // the operands of the source
    'find @R -name x | xargs rm',
    'find ../.. -name x | xargs rm',
    'find -L . | xargs rm',
    "find . -printf '%p' | xargs rm",
    'find . -exec echo {} \\; | xargs rm',
    'ls @R/web | xargs rm',
    'ls @B | xargs rm',
    'ls ../../* | xargs rm',
    'ls -l | xargs rm',
    'echo @R/scripts/x | xargs rm',
    'echo "a @R/scripts/x" | xargs rm',
    "echo 'a\\x2f' | xargs rm",
    'git ls-files | parallel rm',
    'echo "$(cat list)" | xargs rm',
    "printf '%s/x\\n' a | xargs rm",
    'git -C @R ls-files | xargs rm',
    "git ls-files --format='x' | xargs rm",
    'git ls-files :/ | xargs rm',
    'git diff | xargs rm',
    'git grep x | xargs rm',
    'git -c core.quotePath=false ls-files | xargs rm',
    'GIT_DIR=x git ls-files | xargs rm',
    'export GIT_WORK_TREE=x && git ls-files | xargs rm',
    'grep -r x . | xargs rm',
    'grep -rlo x . | xargs rm',
    './find . | xargs rm',
    'git ls-files 2>&1 | xargs rm',
    // the stages between
    'git ls-files | sed s/a/b/ | xargs rm',
    "git ls-files | awk '{print}' | xargs rm",
    'git ls-files | grep -o x | xargs rm',
    'git ls-files | grep x list | xargs rm',
    'git ls-files | grep -r x | xargs rm',
    'git ls-files | grep x < list | xargs rm',
    'git ls-files | head list | xargs rm',
    'git ls-files | head -c 9 | xargs rm',
    'git ls-files | sort -o out | xargs rm',
    'git ls-files | sort list | xargs rm',
    'git ls-files | uniq list | xargs rm',
    'git ls-files | tee out | xargs rm',
    // a lister that may mean something else
    'find() { cat list; }; find . | xargs rm',
    'alias find=cat && find . | xargs rm',
    'PATH=x:$PATH && git ls-files | xargs rm',
    // a proven source does not vouch for the text around it
    'git ls-files | xargs -I{} cp {} @R/{}',
    'git ls-files | xargs -I{} tee @R/{}',
    'git ls-files | xargs -I% touch ../../fixture-root/%',
    'git ls-files | xargs cp -t @R',
    'git ls-files | xargs -I{} mv {} @R',
    'for f in $(git ls-files); do cp "$f" "@R/$f"; done',
    'for f in $(git ls-files); do cp "$f" @R/; done',
    'for f in $(git ls-files); do rm "../../fixture-root/$f"; done',
    'D=@R/web; for f in $(git ls-files); do rm "$D/$f"; done',
    'for f in $(git ls-files); do echo x > "@R/$f"; done',
    'cp $(git ls-files) @R/web/',
    // other ways a list arrives
    'for f in $(cat list); do rm "$f"; done',
    'files=$(cat list); for f in $files; do rm "$f"; done',
    'while read -r a b; do cp "$a" "$b"; done < list',
    'git ls-files | while read -r f; do rm "$f"; done < list',
    'exec < list; while read -r f; do rm "$f"; done',
    'read -r f <<< "$(cat list)"; rm "$f"',
    'files=($(cat list)); rm "${files[@]}"',
    'mapfile -t files < list; rm "${files[@]}"',
    'set -- $(cat list); rm "$@"',
    'printf -v f %s "$(cat list)"; rm "$f"',
  ])('refused: %s', (c) => { expectDenied(inCopy(c)) })
})

describe('the other shapes of a run-time target in the install', () => {
  it.each([
    'rm $(cat list)',
    'echo x > "$(cat list)"',
    'echo x | tee -a "$(cat list)"',
    'F=$(cat list); sed -i "" s/a/b/ "$F"',
    'export F=$(cat list) && rm "$F"',
    'F=$(cat list); G="$F"; rm "$G"',
    'mv "$(cat list)" /tmp/x',
    'cp /tmp/x "$(cat list)"',
    'cp -t "$(cat list)" /tmp/x',
    'dd if=/dev/zero of="$(cat list)"',
    'curl -s http://127.0.0.1:1/x -o "$(cat list)"',
    'sort x -o "$(cat list)"',
    'timeout 5 rm "$(cat list)"',
    'nice -n 5 rm "$(cat list)"',
    'rm "${X:-$(cat list)}"',
    'rm `cat list`',
    'for f in $(ls); do cd "$f" && sed -i "" s/a/b/ x; done',
    'cd "$(cat where)" && rm x',
    "bash -c 'git ls-files | xargs rm'",
    "eval 'git ls-files | xargs rm'",
    "echo 'git ls-files | xargs rm' | sh",
    'x=$(git ls-files | xargs rm)',
    'echo "$(git ls-files | xargs rm)"',
    "bash <<'EOF'\ngit ls-files | xargs rm\nEOF",
    "cat <<'EOF' | sh\ngit ls-files | xargs rm\nEOF",
    'git ls-files | xargs sh -c \'rm "$0"\'',
    "git ls-files | xargs -I{} sh -c 'rm {}'",
    'git ls-files | while read -r f; do bash tool.sh "$f"; done',
    'git ls-files | while read -r f; do X="$f" node fix.mjs; done',
    'git ls-files | xargs kill',
  ])('refused: %s', (c) => { expectDenied(inAgent(c)) })
})

describe('ordinary work in the install stays free', () => {
  it.each([
    'git ls-files | xargs grep -n x',
    'git ls-files | xargs wc -l',
    'git ls-files | xargs cat',
    'git ls-files | xargs ls -l',
    'git ls-files | xargs',
    'cat list | xargs -n1 basename',
    "git log --format=%h -5 | xargs git show --stat",
    'echo x | xargs git status',
    "echo x | xargs sh -c 'git log --oneline -3'",
    'for f in a.mjs b.mjs; do node --check "$f"; done',
    'for f in $(git ls-files); do echo "$f"; done',
    'for f in $(git ls-files); do wc -l "$f"; grep -c x "$f"; done',
    'for c in $(git log --format=%h -3); do git show --stat "$c"; done',
    'for i in $(seq 1 3); do sleep 1; echo "$i"; done',
    'git ls-files | while read -r f; do [ -f "$f" ] && echo "$f"; done',
    'for f in $(cat list); do echo "$f" >> seen.txt; done',
    'git commit -m "$(cat <<\'EOF\'\nfix: git ls-files | xargs sed -i x, rm $(cat list)\nEOF\n)"',
    "cat > @B/note.md <<'EOF'\ngit ls-files | xargs rm\nfor f in $(cat list); do rm \"$f\"; done\nEOF",
    "git commit -q -F - <<'EOF'\ngit ls-files | xargs rm\nEOF",
    "grep -n 'xargs rm' notes.txt",
    "git log --grep='| xargs sed -i'",
    'echo \'$(cat list) | xargs rm\'',
    'echo "$(date)"',
    'T=$(mktemp -d); cp notes.txt "$T"/; rm -rf "$T"',
    'T=$(mktemp); echo x > "$T"; rm "$T"',
    'echo x > "report-$(date +%F).md"',
    'echo x > report-$(date +%Y%m%d_%H%M%S).md',
    'echo x > "@B/log-$(date +%F).txt"',
    'x=$(cat f); echo "$x" > out.txt',
    'test "$(git rev-parse HEAD)" = "$(git rev-parse origin/develop)"',
    'sed -i "" "s/v1/$(cat VERSION)/" notes.txt',
    'node x.mjs "$(cat arg)"',
    'git commit -m "$(cat msg)"',
    'mkdir -p "$(dirname out/x)"',
    'cp "$(cat list)" @B/copy',
    'echo $((1 + 2)) > n.txt',
    'echo x > "@W/log-$(echo b).txt"',
    'rm "$TMPDIR/x"',
  ])('allowed: %s', (c) => { expectAllowed(inAgent(c)) })
})

describe('bounds', () => {
  it('a long chain of nested shells is refused, not followed', () => {
    let c = 'git ls-files | xargs rm'
    for (let i = 0; i < 6; i++) c = `echo "$(${c})"`
    expectDenied(inCopy(c))
  })
  it('many loops and substitutions are judged fast', () => {
    const many = Array.from({ length: 300 }, (_, i) => `for f${i} in $(ls); do rm "$f${i}"; done`).join('; ')
    const t0 = Date.now()
    expectDenied(inAgent(many))
    decide(many, wt)
    expect(Date.now() - t0).toBeLessThan(4000)
  })
})
