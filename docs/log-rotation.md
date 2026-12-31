# Log rotation

The dashboard and PostgreSQL logs grow without a limit. `scripts/log-rotate.ts` caps them: a log of 50 MB or more
is compressed into an archive next to it, the archive is read back and compared, and the log is emptied in place
(copytruncate). No restart and no `sudo`: the writers hold the files open in append mode and go on writing.

## What is covered

| log | written by |
|---|---|
| `~/Library/Logs/com.<agent-id>.dashboard.{out,err}.log` | launchd units that log there |
| `<install>/store/dashboard.log`, `<install>/store/dashboard.error.log` | the units and start scripts of the installers |
| `<install>/logs/dashboard.log` | `scripts/watchdog.sh` |
| `{/opt/homebrew,/usr/local}/var/log/postgresql@*.log` | Homebrew PostgreSQL |

A file that does not exist is skipped. Logs that go to journald, or to `/var/log` owned by another user, are the
business of the system's own rotation.

## Schedule

The `log-rotate` command task runs hourly (`23 * * * *`). A run that fails sends one Telegram alert through the
command-task health check, with the file name and an error code; log content is never part of the message.

A new install gets the schedule from `seed-scheduled-tasks/log-rotate/`. **An existing install does not**: the seed
files are read into the database only while it holds no schedule at all. Create it once, on the dashboard (signed in)
or with `POST /api/schedules`:

```json
{
  "name": "log-rotate",
  "type": "command",
  "schedule": "23 * * * *",
  "description": "Log rotation (scripts/log-rotate.ts)",
  "command": "'<install>/node_modules/.bin/tsx' '<install>/scripts/log-rotate.ts' --agent-id <agent-id>",
  "timeoutMs": 300000,
  "failThreshold": 1
}
```

A schedule created with an agent token is a draft: it runs only after a signed-in admin activates it.
`scripts/seed-coverage-check.py` reports the seed as long as no such schedule exists.

## Running it by hand

```bash
# one file, any size limit
node_modules/.bin/tsx scripts/log-rotate.ts --file /path/to/some.log --max-bytes 1000000
# every log of this install: this rotates the live logs
node_modules/.bin/tsx scripts/log-rotate.ts --agent-id <agent-id>
```

Options: `--max-bytes <n>` (default 52428800), `--keep <n>` (default 5). Exit code 0: every target is fine;
1: at least one failed (the others were still handled); 2: bad command line.

## Archives

`<log>.<YYYYMMDD-HHMMSS>.gz` (UTC), mode 0600; the log itself is set to 0600 at its first rotation. The newest 5 are
kept, and only names of this form are ever removed. Read one with `gunzip -c <archive> | less`.

## Limits

- **Lines can be lost.** What a writer appends between the last size check and the truncation (microseconds) is in
  neither file. This is inherent to copytruncate.
- A log that keeps growing while it is being archived (20 attempts to catch up) is left as it is and the run fails.
- A runaway log can push all 5 archives out within hours.
- A writer that does not append (a `>` redirect) keeps its offset and leaves a sparse file. Use `>>`.

## When a run fails

| code | meaning |
|---|---|
| `locked` | another run holds `<log>.rotate-lock` |
| `lock-unreadable`, `lock-break-pending` | the lock or `<log>.rotate-lock.break` was left in a state no run will touch: check that no rotation is running, then delete it |
| `low-space` | free space is under a quarter of the log |
| `never-settled` | the log grew during every attempt |
| `verify-failed` | the archive did not read back as written |
| `shrunk`, `replaced` | someone else emptied or moved the file meanwhile; the archive was kept |
| `not-a-regular-file` | the target is a symlink or a directory |

A failed run does not change the log, and leaves no archive behind (except `shrunk` and `replaced`).
