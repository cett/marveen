// Writers whose target only exists at run time (xargs, loops, substitutions). No word of such a command names the file
// that gets written, so the gate judges the CONSUMER: a program that can write is refused unless its targets are
// provably outside the install. Every refusal has an allowed twin. Neutral fixture only; no command is ever executed.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, runtimeTargetWrite } from '../../scripts/self-pace-gate.mjs'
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
  ])('refused: %s', (c) => { expectDenied(inAgent(c)) })
})

describe('a comment does not hide the lines behind it', () => {
  it.each([
    ": # '\ngit ls-files ':/scripts' | xargs sed -i '' '1s/^/x/'\n: # '",
    ": # cat <<'EOF'\ngit ls-files | xargs rm\nEOF",
    'cd /nonexist && true # && if\ngit ls-files | xargs rm',
    "true; # '\ngit ls-files | xargs rm\n# '",
    "echo \"$(: # '\ngit ls-files | xargs rm\n)\"",
    ": # ' \\\ngit ls-files | xargs rm\n: # '",
    "bash -c ': # \"\ngit ls-files | xargs rm\n: # \"'",
    "bash <<'EOF'\n: # cat <<'X'\ngit ls-files | xargs rm\nX\nEOF",
  ])('refused from the agent directory and the root: %s', (c) => { expectDenied(inAgent(c)); expectDenied(inRoot(c)) })
  it.each([
    "echo 'a # b' && grep -n '#' notes.txt",
    "git ls-files | xargs grep -n '# ' # list the headings",
    "n=$#; echo ${#n} $((16#ff)) a#b # 'quoted",
  ])('allowed: %s', (c) => { expectAllowed(inAgent(c)) })
})

describe('a name source cannot spell a parent directory', () => {
  it.each([
    'cp -R /tmp/payload/. $(date +.)$(date +.)/$(date +.)$(date +.)',
    'echo x > "@W/$(date +.)$(date +.)/x"',
    'echo x > "@W/$(date +%F.)./x"',
    'echo x > "@W/.$(echo)./x"',
    'echo x > "@W/.$(echo .)/x"',
    'T=$(mktemp -d); rm -rf "$T/.."',
  ])('refused: %s', (c) => { expectDenied(inCopy(c)) })
  it('two dot pieces do not add up to a parent behind a literal directory', () => {
    // (an older rule refuses this one too, so the run-time rule is asked directly)
    expect(runtimeTargetWrite(fill('echo x > "@B/out/$(echo .)$(echo .)"'), opts(agentCwd))).toBe(true)
    expect(runtimeTargetWrite(fill('echo x > "@B/out/$(echo a)$(echo b)"'), opts(agentCwd))).toBe(false)
  })
  it.each([
    'echo x > report-$(date +%H.%M).md',
    'echo x > "@B/report.$(date +%F).md"',
    'for f in $(git ls-files); do mv "$f" "$f.bak"; done',
  ])('free in the copy: %s', (c) => { expectAllowed(inCopy(c)) })
})

describe('git behind xargs: the input must not be able to add an option', () => {
  it.each([
    'cat list | xargs git log',
    'cat list | xargs git grep x',
    'xargs git show < list',
    'xargs -a list git show',
    'git log --oneline -3 | xargs git show --stat',
    'git log -p --format=%h | xargs git show --stat',
    "git log --format='%s' | xargs git show --stat",
    'echo --output=x | xargs git log',
    'echo * | xargs git show --stat',
    'cat list | xargs -I{} git log {} --',
    'echo x | xargs -a list git show --stat',
    'git log -3 | xargs git show --stat',
  ])('refused from the agent directory: %s', (c) => { expectDenied(inAgent(c)) })
  it('an option from a literal source is refused in the copy too', () => {
    expectDenied(inCopy('echo --output=@R/scripts/x | xargs git log'))
    expectDenied(inCopy('xargs git log < <(echo --output=@R/scripts/x)'))
  })
  it.each([
    'git log --format=%h -5 | xargs git show --stat',
    'git rev-list -3 HEAD | xargs -n1 git show --stat',
    'echo x | xargs git status',
    'seq 1 3 | xargs -I{} git show --stat HEAD~{}',
    'cat list | xargs git log --oneline --',
    'cat list | xargs -I{} git log --oneline -- {}',
  ])('allowed from the agent directory: %s', (c) => { expectAllowed(inAgent(c)) })
  it('a proven list of files stays free in the copy', () => {
    expectAllowed(inCopy('git ls-files | xargs git log --oneline'))
    expectAllowed(inCopy('xargs git log --oneline < <(git ls-files)'))
  })
})

describe('a shell behind xargs gets no pass for a literal script', () => {
  it.each([
    "echo x | xargs sh -c 'git log --oneline -3'",
    "cat list | xargs sh -c 'for a; do rm \"$a\"; done' _",
    "cat list | xargs zsh -c 'rm $argv' _",
  ])('refused: %s', (c) => { expectDenied(inAgent(c)) })
  it('a nested writer is still judged when the outer input is proven', () => {
    expectDenied(inCopy("git ls-files | xargs sh -c 'cat list | xargs rm; echo \"$@\"' _"))
  })
})

describe('other spellings of a loop, a variable, a script and a launcher', () => {
  it.each([
    'set -- $(cat list); for a; do rm "$a"; done',
    'set -- $(cat list); for a do rm "$a"; done',
    'for f in $(cat list); do rm $=f; done',
    'for f in $(cat list); do rm $^f; done',
    'for f in $(cat list); do rm $~f; done',
    'for f in $(cat list); do rm "${(Q)f}"; done',
    'for f in $(cat list); do rm ${=f}; done',
    'for f ($(cat list)) rm $f',
    'for f ($(cat list)) { rm $f }',
    'for f in $(cat list); do : $(rm $f); done',
    "trap 'git ls-files | xargs rm' EXIT",
    "bash <<< 'git ls-files | xargs rm'",
    'cat list | env -u X xargs rm',
    'cat list | timeout -s KILL 5 xargs rm',
    'cat list | nice -n 5 xargs rm',
    'cat list | arch -arch x86_64 xargs rm',
    'cat list | xcrun --sdk macosx xargs rm',
    'env -u X rm "$(cat list)"',
  ])('refused: %s', (c) => { expectDenied(inAgent(c)) })
  it.each([
    'for a; do echo "$a"; done',
    'set -- a b; for a do rm "$a"; done',
    'for f (a b) echo $f',
    "trap 'rm -f /tmp/x' EXIT",
    "bash <<< 'echo hi'",
  ])('allowed: %s', (c) => { expectAllowed(inAgent(c)) })
})

describe('programs that only read in the form they are used', () => {
  it.each([
    'lsof -ti:3999 | xargs kill',
    'git ls-files | xargs kill',
    'for p in $(pgrep -f vitest); do kill $p; done',
    'docker ps -q | xargs docker stop',
    'for i in $(cat ids); do curl -s "http://127.0.0.1:1/x/$i"; done',
    "for i in $(cat ids); do curl -sS -o /dev/null -w '%{http_code}' -m 5 \"http://127.0.0.1:1/x/$i\"; done",
    "cat ids | xargs -I{} curl -s 'http://127.0.0.1:1/x/{}'",
    'for i in $(cat ids); do jq -n --arg id "$i" \'{id: $id}\'; done',
    'tmux ls | while read s; do tmux capture-pane -t "$s" -p; done',
    "git ls-files | xargs awk 'END{print NR}'",
    "git ls-files | xargs awk -F: -v n=1 '{print $n}'",
    "cat list | xargs sed -n -e 1p --",
    "cat list | xargs sed -n -e '1,3p' -e '/x/=' --",
    "cat list | xargs -I{} sed -n -e 1p -- {}",
    "cat list | xargs -I % sed -n -e 1p -- %",
    "cat list | xargs -0 -I{} curl -s 'http://127.0.0.1:1/x/{}'",
    "for f in $(cat list); do sed -n '$p' -- \"$f\"; done",
    'find . | xargs du -ch',
  ])('allowed: %s', (c) => { expectAllowed(inAgent(c)) })
  it.each([
    // without `--` a fed name such as `-i` is read as an option, whatever the source says it lists
    "cat list | xargs sed -n '1p'",
    'cat list | xargs sed -n -e 1p',
    'git ls-files | xargs sed -n -e 1p',
    'cat list | xargs -I{} sed -n -e 1p {}',
    "for f in $(cat list); do sed -n '$p' \"$f\"; done",
    'cat list | xargs sed -n -e -- 1p',
    'cat list | xargs sort',
    'cat list | xargs uniq',
    "cat list | xargs sed -n -e 'w out' --",
    "cat list | xargs sed -n -e '1e rm x' --",
    "cat list | xargs sed -n -e 's/a/b/w out' --",
    'cat list | xargs -I{} sed -n -- {}',
    "cat list | xargs -I{} sed -n -- '/{}/p' x",
    // forms in which xargs looks like it replaces a token but appends the names at the end
    'cat list | xargs -J% sed -n -e 1p',
    'cat list | xargs -E -I{} sed -n -e 1p',
    'cat list | xargs -I% -n1 sed -n -e 1p',
    "cat list | xargs -E -I{} curl -s 'http://127.0.0.1:1/x/{}'",
    "cat list | xargs -J % curl -s 'http://127.0.0.1:1/%'",
    "cat list | xargs -I{} -n1 curl -s 'http://127.0.0.1:1/x/{}'",
    // a replacement token that could be any word of the command: an option, or whatever a variable holds
    "cat list | xargs -I -o curl -s -o /dev/null 'http://127.0.0.1:1/x'",
    'cat list | xargs -I -p tmux capture-pane -p',
    'T=x; cat list | xargs -I "$T" sed -n -e 1p x --',
    "T=x; cat list | xargs -I \"$T\" curl -s 'http://127.0.0.1:1/x'",
    'cat list | xargs -I{}"$T" sed -n -e 1p x --',
    // the value of another option that looks like the replacement option must not hide the real token
    'cat list | xargs -I% -E -I{} sed -n -e 1p % --',
    "cat list | xargs -I% -E -I{} sed -n -e '/%/p' -- x",
    "cat list | xargs -I% -E -I{} awk '%' x",
    "cat list | xargs sed -n -i '' -e 1p --",
    'cat list | xargs sed -n -i.bak -e 1p --',
    'cat list | xargs sed -n -e 1p --in-place --',
    "cat list | xargs -I{} sed -n -e '/{}/p' -- x",
    "cat list | xargs awk '{print > \"out\"}'",
    "cat list | xargs awk '{system($0)}'",
    'cat list | xargs awk -f prog.awk',
    'cat list | xargs -I{} awk {} x',
    'cat list | xargs curl -s',
    "cat list | xargs -I{} curl -s 'http://127.0.0.1:1/x' -o {}",
    'for u in $(cat list); do curl -s "$u"; done',
    'for i in $(cat ids); do curl -s http://127.0.0.1:1/x/$i; done',
    'for i in $(cat ids); do curl -s "http://127.0.0.1:1/x/$i" -o @R/scripts/x; done',
    'for i in $(cat ids); do curl -s "http://127.0.0.1:1/x/$i" -K cfg; done',
    "for i in $(cat ids); do curl -s -w '%output{out}x' \"http://127.0.0.1:1/x/$i\"; done",
    'for i in $(cat ids); do curl -s -w @fmt "http://127.0.0.1:1/x/$i"; done',
    'cat list | xargs docker rm',
    'cat list | xargs tmux capture-pane',
    'for s in $(cat list); do tmux capture-pane -t $s; done',
    'cat list | xargs ./kill',
    'kill() { rm "$1"; }; for p in $(cat list); do kill "$p"; done',
  ])('refused: %s', (c) => { expectDenied(inAgent(c)) })
})

describe('a fed name must not become an option of git, and no limit or quoting may hide a command', () => {
  it.each([
    // a name fed by a loop can be `--output=<file>`
    'for f in $(cat list); do git diff "$f"; done',
    'for f in $(cat list); do git log -1 "$f"; done',
    'cat list | while read f; do git show "$f"; done',
    'git rev-list -3 HEAD | while read c; do git show "$c"; done < list',
    'for c in $(git rev-list -3 HEAD) $(cat list); do git show "$c"; done',
    'for c in $(git rev-list -3 HEAD); do git show "-$c"; done; for f in $(cat list); do git show "$f"; done',
    'for d in $(cat list); do git -C $d status; done',
    // `-C` behind the subcommand takes no directory, and a list is several words even in quotes
    'for f in $(cat list); do git log -C "$f"; done',
    'set -- $(cat list); git -C "$@" log',
    'for f in $(cat list); do git -C "${=f}" log; done',
    // a literal value may be the option
    'for c in --output=x $(git rev-list -1 HEAD); do git show "$c"; done',
    'for c in $(git rev-list -1 HEAD); do c=--output=x; git show "$c"; done',
    ": # '\ngit ls-files | xar\\\ngs rm\n: # '",
    // a `--` that is the value of an option does not end the options
    'for f in $(cat list); do git grep -e -- "$f"; done',
    'cat list | xargs git grep -e --',
    // past a limit the command is refused, not read in part
    `${'d=(1); '.repeat(260)}a=($(cat list)); rm $a`,
    'for i in $(cat list); do rm "$h"; h=$g; g=$f; f=$e; e=$d; d=$c; c=$b; b=$a; a=$i; done',
    // quoting that must not hide the lines behind it
    ": $'\\''; git ls-files | xargs rm; : $'\\''",
    "echo $$'\\' ; : # '\ngit ls-files | xargs rm\n: # '",
    ": $((1<<2))\n: '\\n' # '\ngit ls-files | xargs rm\n: # '",
    ": $((1<<2))\n: '\n' # '\ngit ls-files | xargs rm\n: # '",
    "(( x = 1<<2 ))\n: '\n' # '\ngit ls-files | xargs rm\n: # '",
    // every argument list of zsh may split: nothing of it goes to a program that takes further actions from further words
    'set -- $(cat list); curl -s "http://127.0.0.1:1/$@"',
    'set -- $(cat list); tmux capture-pane -t "$@"',
    'for f in $(cat list); do rm ${(Q)f}; done',
    // launcher spellings
    'cat list | stdbuf -o L xargs rm',
    'cat list | exec -a x xargs rm',
    "bash -s a <<< 'git ls-files | xargs rm'",
    'git ls-files | xar\\\ngs rm',
  ])('refused: %s', (c) => { expectDenied(inAgent(c)) })
  it.each([
    'for f in $(cat list); do git diff -- "$f"; done',
    'for r in $(cat revs); do git show --stat --end-of-options "$r"; done',
    'cat revs | xargs -n1 git show --stat --end-of-options',
    'git ls-files src | xargs -n1 git blame --',
    'cat list | xargs git grep -e x --',
    'for i in $(cat list); do a=$i; b=$a; echo "$b"; done',
    // a source that cannot print a word starting with `-`
    'git rev-list -3 HEAD | while read c; do git show --stat "$c"; done',
    'for c in $(git rev-list -3 HEAD); do a=$c; git log -1 "$a"; done',
    'for d in $(cat list); do git -C "$d" status; done',
  ])('allowed: %s', (c) => { expectAllowed(inAgent(c)) })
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
  const timed = (c: string) => { const t0 = Date.now(); const r = decide(c, wt); return { r, fast: Date.now() - t0 < 3000 } }
  it('a long run of newlines is judged fast, over and under the size limit', () => {
    expect(timed(`a${'\n'.repeat(65_000)}b`)).toEqual({ r: { deny: false }, fast: true })
    const t0 = Date.now()
    expect(decide(`a${'\n'.repeat(32_000)}b`, wt)).toEqual({ deny: false })
    expect(Date.now() - t0).toBeLessThan(1200)
  })
  it('parameter defaults nested past the limit are refused', () => {
    expectDenied(inCopy(`rm ${'${a:-'.repeat(100)}x${'}'.repeat(100)}`))
    expectAllowed(inCopy(`rm ${'${a:-'.repeat(10)}x${'}'.repeat(10)}`))
  })
  it('deeply nested parameter defaults are refused, not crashed on', () => {
    const c = `rm ${'${a:-'.repeat(2_000)}x${'}'.repeat(2_000)}`
    expect(timed(c)).toEqual({ r: { deny: true, reason: 'runtime-target' }, fast: true })
  })
  it('a command too long to read is refused only when it has run-time parts', () => {
    const filler = 'echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; '.repeat(700)
    expect(timed(`${filler}echo b`)).toEqual({ r: { deny: false }, fast: true })
    expect(timed(`${filler}echo $HOME`)).toEqual({ r: { deny: true, reason: 'runtime-target' }, fast: true })
    expect(timed(`${filler}echo x | x"ar"gs rm`)).toEqual({ r: { deny: true, reason: 'runtime-target' }, fast: true })
  })
  it('the body of a data heredoc does not count towards the size limit', () => {
    const body = 'some $text with a `tick` in it\n'.repeat(1_500)
    // (only the decision is checked: the older rules alone need about a second for a body of this size)
    expect(decide(`cat > @B/note.md <<'EOF'\n${body}EOF`.replaceAll('@B', base), wt)).toEqual({ deny: false })
  }, 30_000)
})
