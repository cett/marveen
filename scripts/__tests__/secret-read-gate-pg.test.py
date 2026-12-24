#!/usr/bin/env python3
"""Tier C of scripts/hooks/secret-read-gate.py: the database password and access files.

`.pgpass`, `.pgpass-*`, `.pgpass.*` and `pg_hba.conf` are guarded by file name, wherever they lie. The gate runs as a
subprocess inside a throw-away install tree with a throw-away HOME, fed a JSON hook payload on stdin. The files it sees
are fixtures: no real password or access file is ever opened.

Run: python3 <thisfile>   (SECRET_GATE_PATH names a gate file other than scripts/hooks/secret-read-gate.py)
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
GATE_SRC = os.environ.get('SECRET_GATE_PATH') or os.path.join(SCRIPTS, 'hooks', 'secret-read-gate.py')
GENERIC = 'a database password or access file is not for an agent to read or change'
SECRET = 'line-' + 'e7' * 16

# Refused: the text names the file.
BASH_REFUSED = [
    'cat ~/.pgpass',
    'cat $HOME/.pgpass-marveen-backup',
    'cat "${HOME}/.pgpass"',
    'cd ~ && head .pgpass-marveen-drill',
    'cat ~/.pgpass.bak',
    'cat ~/.PGPASS',
    'cat ~/.pg*',
    'cat ~/.pgpa?s',
    'cat ~/.pgpass-*',
    'cat /nowhere/.pgpass-marveen-*',
    'cat /nowhere/.pg*',
    'cat /nowhere/.pg*-backup',
    'cat /nowhere/.pg*backup',
    'cd ~ && cat .pg*drill',
    'cat /nowhere/.pgpa?s',
    'cat /nowhere/.pg{pass,x}',
    'grep . ~/.pgpass*',
    "find / -name '*pgpass*' -exec cat {} +",
    'cp ~/.pgpass /tmp/x',
    "PGPASSFILE=~/.pgpass-marveen-backup psql -c 'select 1'",
    "psql -c '\\! cat ~/.pgpass'",
    "psql -c '\\! cat ~/.pgpass | head -1'",
    'echo "$(<~/.pgpass)"',
    'F=.pgpass; cat ~/$F',
    "bash -c 'cat .pgpass'",
    'tar cf /tmp/a.tar ~/.pgpass',
    'echo x >> /tmp/d/pg_hba.conf',
    "sed -i '' 's/trust/scram-sha-256/' /tmp/d/pg_hba.conf",
    'mv x pg_hba.conf',
    'cat /nowhere/pg_hba*',
    'cat /nowhere/*hba*',
    'cat /nowhere/pg_*.conf',
    "python3 -c \"open('/tmp/d/pg_hba.conf','w')\"",
    'cat /tmp/d/PG_HBA.CONF',
    # the pattern of a search is passed over, a file operand never is
    'grep -n -A3 x ~/.pgpass',
    'grep -n -A 3 x /nowhere/pg_hba.conf',
    'grep -A ~/.pgpass notes',
    'grep -m1 -f ~/.pgpass notes/pg-provisioning.md',
    'git grep -n x -- /nowhere/.pgpass',
    'git grep --no-index -e x /nowhere/pg_hba.conf',
    'grep --label x ~/.pgpass notes',
    'grep --regexp=x /nowhere/.pgpass',
    'grep --file=patterns /nowhere/pg_hba.conf',
    'grep -A many /nowhere/.pgpass',
    'cat /nowhere/.p*',
    'cat /nowhere/.[p]gpass',
    'cat /nowhere/.pgpa[[:alpha:]]s',
    'cat /nowhere/.[[:lower:]]gpass',
    'cat /nowhere/.??pass',
    'grep -r --include=.pgpass x /nowhere',
    "grep -r --include '.pgpass*' x /nowhere",
    'grep -r --include=pg_hba.conf trust /nowhere',
    'rg --glob=.pgpass x /nowhere',
    "rg --iglob 'PG_HBA.CONF' x /nowhere",
    "rg -g '.pgpass*' x /nowhere",
    'rg -ng.pgpass x /nowhere',
    'rg -A3g .pgpass x /nowhere',
    # the filter is judged behind a wrapper and behind xargs as well
    'timeout 5 grep -r --include=.pgpass x /nowhere',
    "find /nowhere -type d | xargs rg -g '.pgpass' x",
    # a suffixed password file, and a real character class
    'cat /nowhere/.p*-marveen-backup',
    'cat /nowhere/*pgpass.ol?',
    'cat /nowhere/.[[:punct:]]gpass',
    'cat /nowhere/.??pass-marveen-backup',
    # a word in the place of a search pattern or value that the shell turns into files is not a pattern
    'grep {.,~/.pgpass}',
    'grep -v ~/.pgpass{,}',
    'grep -v ~/.pg*',
    'grep <~/.pgpass .',
    'grep -e {x,~/.pgpass}',
    'grep --regexp {x,/nowhere/.pgpass}',
    'grep -- {x,/nowhere/pg_hba.conf}',
    'git grep {x,/nowhere/.pgpass}',
    'rg -n /nowhere/.pgpass*',
    "bash -c 'grep {x,/nowhere/.pgpass}'",
    'tar cf /tmp/a.tar --exclude {x,~/.pgpass}',
    'rsync -a --exclude {x,~/.pgpass} /tmp/out',
    # a redirection glued to an option word is one too
    'grep --regexp=.<~/.pgpass',
    'grep --regexp=x<.pgpass',
    'git log --grep=x>/tmp/d/pg_hba.conf',
    # an option behind it gives the pattern, so the first plain word is a file
    'grep ~/.pgpass -e x',
    'grep ~/.pgpass -f /nowhere/patterns',
    'grep ~/.pgpass --regexp=x',
    'grep ~/.pgpass --file=/nowhere/patterns',
    'grep ~/.pgpass --reg=x',
    'grep ~/.pgpass -ne x',
    'grep ~/.pgpass -ex.y',
    'grep ~/.pgpass -f/nowhere/patterns',
    "grep -e'x.y' ~/.pgpass",
    'grep -n /nowhere/.pgpass -A3 -e x',
    'grep /nowhere/.pgpass --no-such-option',
    'grep -A3 /nowhere/.pgpass --no-such-option',
    'rg /nowhere/.pgpass -e x',
    'rg /nowhere/pg_hba.conf --file=/nowhere/patterns',
    'rg -A3 /nowhere/pg_hba.conf -f/nowhere/patterns',
    'git grep /nowhere/.pgpass -e x',
    'git grep -n /nowhere/.pgpass -f /nowhere/patterns',
    'git grep /nowhere/pg_hba.conf -ex.y',
    # a lone `-` is a word of its own, here the pattern
    'grep - ~/.pgpass',
    'grep "-" ~/.pgpass',
    'grep -n - ~/.pgpass',
    'egrep - ~/.pgpass',
    'zgrep - ~/.pgpass',
    'rg - ~/.pgpass',
    'grep -h - /nowhere/pg_hba.conf',
    'grep --include x - ~/.pgpass',
    'grep --exclude=y - ~/.pgpass',
    'grep -- - ~/.pgpass',
    'git grep - /nowhere/.pgpass',
    "grep '' ~/.pgpass",
    "grep -v '' ~/.pgpass",
    # where the pattern stands is not certain: no word is passed over
    'grep $NONE - ~/.pgpass',
    'grep $NONE ~/.pgpass',
    'ag -t x ~/.pgpass',
    'rg -t md x /nowhere/.pgpass',
    'grep -A -e ~/.pgpass',
    # the pattern option stands behind a cut of the text, or the shell makes it from a word
    'grep ~/.pgpass 2>&1 -e x',
    'rg ~/.pgpass >&2 -e x',
    'git grep /nowhere/.pgpass 2>&1 -e x',
    'grep ~/.pgpass >|/tmp/out -e x',
    "grep ~/.pgpass --include 'a;b' -e x",
    'grep ~/.pgpass \\\n -e x',
    'grep ~/.pgpass {-e,x}',
    'grep ~/.pgpass $OPTS',
    'grep ~/.pgpass $(echo -e) x',
    'grep --include {x,y} ~/.pgpass',      # the value splits: the second word is the pattern
    'grep -J /nowhere/.pgpass',      # an unknown option: no word is passed over
    # `--context` takes a detached value in one grep and not in the other
    'grep --context 3 ~/.pgpass',
    'egrep --context 3 ~/.pgpass',
    'fgrep --context 3 ~/.pgpass',
    'zgrep --context 3 ~/.pgpass',
    'rg --context 3 ~/.pgpass',
    'git grep --context 3 /nowhere/.pgpass',
    # a word another command passes over does not speak for a cut piece
    'grep ~/.pgpass notes; grep ~/.pgpass 2>&1 -e x',
    "grep '~/.pgpass' notes && grep ~/.pgpass --include 'a;b' -e x",
]

# Refused: the expansion or a link reaches a fixture.
BASH_REFUSED_ON_DISK = [
    'cat ~/.*',
    'cat data/*.conf',
    'cat data/*',
    'cat work/link-pass',
    'cat work/link-hba',
    'cat work/*',
    'cat $HOME/.*',
    'cat "${HOME}"/.*',
]

BASH_ALLOWED = [
    'bash scripts/pg-restore-drill.sh',
    'bash scripts/pre-modify-backup.sh --pg-dump',
    'bash scripts/doctor.sh',
    "PGPASSFILE=/nonexistent/x psql -c 'select 1'",
    'cat pgpass-test',
    'cat pgpass-*',
    "psql -Atc 'show hba_file'",
    'grep -n pgpass notes/pg-provisioning.md',
    "grep -rn 'pg_hba.conf' notes",
    'git diff -- notes/pg-provisioning.md',
    "git commit -m 'guard the .pgpass files and pg_hba.conf'",
    "echo 'see the .pgpass file'",
    # a loose glob names no database file, and the shell does not expand it to a dotfile
    'du -sh ~/*',
    'ls ~/*',
    'cat empty/*.conf',
    'ls /nowhere/pg_*',
    'ls /nowhere/*.conf',
    "sed 's/.*//' notes/pg-provisioning.md",
    'cat ~/.pgsql_history',
    'cat notes/pg_hba.conf.sample',
    # a `pass` glob without `pg` names no database file
    'ls *pass*.md',
    'cat logs/*pass*.log',
    'git add src/*pass*.ts',
    'cat *Pass.java',
    "find . -name '*pass*.py'",
    # a documentation search, with the options people use
    "grep -n -A3 '\\.pgpass' notes/pg-provisioning.md",
    "grep -n -C2 '\\.pgpass' notes/pg-provisioning.md",
    "grep -n -B 2 '\\.pgpass' notes/pg-provisioning.md",
    "grep -m1 --color=never '\\.pgpass' notes/pg-provisioning.md",
    "rg -n -A 3 '\\.pgpass' notes",
    "grep -n -- '\\.pgpass' notes/pg-provisioning.md",
    "git grep -n '\\.pgpass'",
    'git grep -n pg_hba.conf',
    'git -C . --no-pager grep -n -A3 pg_hba.conf notes',
    # a regex or a loose dot glob says too little by its text, and a filter that picks nothing of the kind stays
    "sed 's/.*s//' notes/pg-provisioning.md",
    "python3 - <<'EOF'\nrows = [l.strip()[:120] for l in open('notes/pg-provisioning.md')]\nEOF",
    'ls /nowhere/.*',
    'rm /nowhere/.*.swp',
    'cat $HOMEDIR/.*',
    "grep -r --include='*.md' x notes",
    'grep -r --exclude=.pgpass x notes',
    "rg -g '!.pgpass*' x notes",
    "rg -g '!**/.pgpass' x notes",
    # quoted or escaped, a pattern stays one word whatever it holds; a lone `$` expands nothing
    "grep -n '\\.pgpass.*x' notes/pg-provisioning.md",
    "grep -n '{x,~/.pgpass}' notes/pg-provisioning.md",
    'grep -n \\.pgpass\\* notes/pg-provisioning.md',
    'grep -n \\.pgpass$ notes/pg-provisioning.md',
    "grep -e '<.pgpass>' notes/pg-provisioning.md",
    'grep -n pg_hba.conf notes/pg-provisioning.md',
    "git commit -m 'see `pg_hba.conf` (and {a,b})'",
    "tar cf /tmp/a.tar --exclude='.pgpass*' notes",
    "rsync -a --exclude '.pgpass*' notes/ /tmp/out",
    'tar cf /tmp/a.tar --exclude .pgpass notes',
    'tar cf /tmp/a.tar --exclude=.pgpass* notes',
    "grep --regexp='<.pgpass>' notes/pg-provisioning.md",
    # options behind the pattern that give no pattern
    "grep '\\.pgpass' -r notes --include='*.md'",
    "grep -rn '\\.pgpass' notes --exclude-dir=node_modules",
    "grep '\\.pgpass' -n -A3 notes/pg-provisioning.md",
    "grep '\\.pgpass' notes/pg-provisioning.md -m1 --color=never",
    "grep -n '\\.pgpass' notes/pg-provisioning.md 2>/dev/null",
    "grep -e '\\.pgpass' notes/pg-provisioning.md",
    "rg '\\.pgpass' -g '*.md' notes",
    "rg -n '\\.pgpass' notes -tmd",
    "git grep -n '\\.pgpass' -- notes",
    "git grep '\\.pgpass' --cached",
    "grep - notes/pg-provisioning.md",
    "grep -e '\\.pgpass' - notes/pg-provisioning.md",
    "grep -- '\\.pgpass' notes/pg-provisioning.md",
    "grep --include='*.md' -r '\\.pgpass' notes",
    "grep -r --include '*.md' '\\.pgpass' notes",
    "grep -ne '\\.pgpass' notes/pg-provisioning.md",
    "git -C . grep -e '\\.pgpass' -- notes",
    "git log --grep '\\.pgpass' --oneline",
    "grep -n '\\.pgpass' notes/pg-provisioning.md 2>&1 | head",
    "grep -E '\\.pgpass|pg_hba' notes/pg-provisioning.md",
    "grep -E '\\.pgpass;x' notes/pg-provisioning.md",
    "grep -n '\\.pgpass' notes/*.md",
    "grep --context=3 '\\.pgpass' notes/pg-provisioning.md",
    "grep --max-count 3 '\\.pgpass' notes/pg-provisioning.md",
    "grep -C 3 '\\.pgpass' notes/pg-provisioning.md 2>&1; grep -n '\\.pgpass' notes/note.md",
    "grep -E 'x{1,3}' 'a{b,c}' notes/pg-provisioning.md",
    "grep -E 'x{1,3}' notes/pg-provisioning.md 'a{b,c}' 2>&1",
    "grep -n '\\.pgpass' \\\n notes/pg-provisioning.md",
]

# (tool, tool_input) pairs; {home} is the throw-away HOME.
TOOLS_REFUSED = [
    ('Read', {'file_path': '{home}/.pgpass'}),
    ('Read', {'file_path': '~/.pgpass-marveen-backup'}),
    ('Edit', {'file_path': '{home}/.pgpass', 'old_string': 'a', 'new_string': 'b'}),
    ('Write', {'file_path': '/tmp/d/pg_hba.conf', 'content': 'x'}),
    ('Edit', {'file_path': '/tmp/d/pg_hba.conf', 'old_string': 'a', 'new_string': 'b'}),
    ('Read', {'file_path': 'work/link-pass'}),
    ('Grep', {'pattern': '.', 'path': '{home}/.pgpass'}),
    ('Grep', {'pattern': '.', 'path': '{home}', 'glob': '.pgpass*'}),
    ('mcp__filesystem__read_multiple_files', {'paths': ['notes/pg-provisioning.md', '{home}/.pgpass']}),
    ('mcp__filesystem__move_file', {'source': '/tmp/x', 'destination': '/tmp/d/pg_hba.conf'}),
    ('mcp__some__tool', {'argument': '{home}/.pgpass'}),
    # the file is not there to be expanded: the name or the glob alone decides
    ('Read', {'file_path': '/nowhere/.PGPASS'}),
    ('Write', {'file_path': '/nowhere/PG_HBA.CONF', 'content': 'x'}),
    ('Grep', {'pattern': '.', 'path': '/nowhere', 'glob': '.pgpass-marveen-*'}),
    ('Grep', {'pattern': '.', 'path': '/nowhere', 'glob': '.pgpass.?'}),
    ('Grep', {'pattern': '.', 'path': '/nowhere', 'glob': '{.pgpass,zz}'}),
    ('Grep', {'pattern': '.', 'path': '/nowhere', 'glob': '*.ts .pgpass'}),
    ('Grep', {'pattern': '.', 'path': '/nowhere', 'glob': '*.ts,pg_hba.conf'}),
    # the glob says nothing by its text: what it matches in the searched directory does
    ('Grep', {'pattern': '.', 'path': '{home}', 'glob': '.*s*'}),
    ('Grep', {'pattern': '.', 'path': 'data', 'glob': '*.conf'}),
    # a filter takes dotfiles without a written dot
    ('Grep', {'pattern': '.', 'path': '{home}', 'glob': '*ss*'}),
    # a comma inside braces: both readings
    ('Grep', {'pattern': '.', 'path': '/nowhere', 'glob': '{zz},.pgpass'}),
    # a negation covers its own part of the list only
    ('Grep', {'pattern': '.', 'path': '/nowhere', 'glob': '!zz,.pgpass'}),
]

TOOLS_ALLOWED = [
    ('Read', {'file_path': 'notes/pg-provisioning.md'}),
    ('Write', {'file_path': 'notes/note.md', 'content': 'the .pgpass file and pg_hba.conf\nare guarded\n'}),
    ('Grep', {'pattern': 'pg_hba.conf', 'path': 'notes'}),
    ('Grep', {'pattern': 'x', 'path': 'notes', 'glob': '*.{md,txt} !.pgpass'}),
    ('Glob', {'pattern': '*.md', 'path': 'notes'}),
    ('Grep', {'pattern': 'x', 'path': 'notes', 'glob': '**/*pass*.ts'}),
    ('mcp__some__tool', {'argument': '/nowhere/.pgpass'}),      # no such file: the field does not say it is a path
]


class TierC(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = os.path.realpath(tempfile.mkdtemp(prefix='secret-pg-'))
        cls.root = os.path.join(cls.tmp, 'install')
        cls.home = os.path.join(cls.tmp, 'home')
        for d in ('scripts/hooks', 'store', 'agents', 'notes', 'data', 'empty', 'work'):
            os.makedirs(os.path.join(cls.root, d))
        os.makedirs(cls.home)
        shutil.copy(GATE_SRC, os.path.join(cls.root, 'scripts/hooks/secret-read-gate.py'))
        cls.gate = os.path.join(cls.root, 'scripts/hooks/secret-read-gate.py')
        for path in (os.path.join(cls.home, '.pgpass'), os.path.join(cls.home, '.pgpass-marveen-backup'),
                     os.path.join(cls.home, '.pgpass-marveen-drill'), os.path.join(cls.root, 'data', 'pg_hba.conf')):
            with open(path, 'w') as f:
                f.write(SECRET)
        for rel in ('notes/pg-provisioning.md', 'data/postgresql.conf', 'empty/other.conf', 'pgpass-test'):
            with open(os.path.join(cls.root, rel), 'w') as f:
                f.write('x\n')
        for base in (cls.root, cls.home):      # two plain files each: more than a match limit of one
            os.makedirs(os.path.join(base, 'many'))
            for name in ('a.txt', 'b.txt'):
                with open(os.path.join(base, 'many', name), 'w') as f:
                    f.write('x\n')
        os.symlink(os.path.join(cls.home, '.pgpass'), os.path.join(cls.root, 'work/link-pass'))
        os.symlink('../data/pg_hba.conf', os.path.join(cls.root, 'work/link-hba'))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def run_gate(self, tool, tool_input):
        env = dict(os.environ, HOME=self.home)
        payload = json.dumps({'tool_name': tool, 'tool_input': tool_input, 'cwd': self.root})
        return subprocess.run([sys.executable, self.gate], input=payload, capture_output=True, text=True, env=env, timeout=30)

    def assert_refused(self, tool, tool_input):
        r = self.run_gate(tool, tool_input)
        self.assertEqual(r.returncode, 2, '%s %r was allowed' % (tool, tool_input))
        self.assertIn(GENERIC, r.stderr)
        # the family only: neither the suffix of the file name, a directory nor the content is echoed
        for leak in ('marveen', self.tmp, SECRET):
            self.assertNotIn(leak, r.stderr)

    def assert_allowed(self, tool, tool_input):
        r = self.run_gate(tool, tool_input)
        self.assertEqual((r.returncode, r.stderr), (0, ''), '%s %r' % (tool, tool_input))

    def filled(self, tool_input):
        return json.loads(json.dumps(tool_input).replace('{home}', self.home))

    def test_bash_naming_the_file_is_refused(self):
        for cmd in BASH_REFUSED:
            with self.subTest(cmd=cmd):
                self.assert_refused('Bash', {'command': cmd})

    def test_bash_reaching_the_file_on_disk_is_refused(self):
        for cmd in BASH_REFUSED_ON_DISK:
            with self.subTest(cmd=cmd):
                self.assert_refused('Bash', {'command': cmd})

    def test_bash_that_only_uses_or_mentions_is_allowed(self):
        for cmd in BASH_ALLOWED:
            with self.subTest(cmd=cmd):
                self.assert_allowed('Bash', {'command': cmd})

    def test_a_filter_too_wild_to_read_is_refused_in_time(self):
        # a long run of unclosed brackets: read as a glob it would outlast the time the harness gives a call
        start = time.monotonic()
        self.assert_refused('Bash', {'command': "grep -r --include='%s' x /nowhere" % ('[' * 60000)})
        self.assertLess(time.monotonic() - start, 8)

    def test_a_glob_with_too_many_matches_to_check_is_refused(self):
        # a copy of the gate whose match limit is one: what it cannot look through counts as a hit
        with open(self.gate, encoding='utf-8') as f:
            source = f.read()
        self.assertEqual(source.count('MAX_GLOB = 50000'), 1)
        small = os.path.join(os.path.dirname(self.gate), 'small-limit-gate.py')
        with open(small, 'w', encoding='utf-8') as f:
            f.write(source.replace('MAX_GLOB = 50000', 'MAX_GLOB = 1'))
        for tool, tool_input in (('Grep', {'pattern': 'x', 'path': 'many', 'glob': '*.txt'}), ('Bash', {'command': 'ls $HOME/many/*.txt'})):
            with self.subTest(tool=tool):
                payload = json.dumps({'tool_name': tool, 'tool_input': tool_input, 'cwd': self.root})
                r = subprocess.run([sys.executable, small], input=payload, capture_output=True, text=True, env=dict(os.environ, HOME=self.home), timeout=30)
                self.assertEqual(r.returncode, 2, r.stderr)
                self.assertIn(GENERIC, r.stderr)

    def test_file_tools_are_refused(self):
        for tool, tool_input in TOOLS_REFUSED:
            with self.subTest(tool=tool, tool_input=tool_input):
                self.assert_refused(tool, self.filled(tool_input))

    def test_file_tools_on_other_files_are_allowed(self):
        for tool, tool_input in TOOLS_ALLOWED:
            with self.subTest(tool=tool, tool_input=tool_input):
                self.assert_allowed(tool, self.filled(tool_input))


if __name__ == '__main__':
    unittest.main()
