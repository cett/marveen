# Gate-file watcher

An optional watcher that tells the operator when a gate file, a hook registration, an env key in a
settings file, a shell rc file or a runner binary changes. It reports; it never blocks, and it never
sends file content.

Source: `scripts/gate-watcher/gatewatch.py` (stdlib only, Python 3.9 compatible).
Installed copy: `/Library/Application Support/Marveen/gatewatch/gatewatch.py`, run by a LaunchDaemon
every 30 seconds.

## What is watched

- Repo, in full (content, ctime and inode): the gate scripts under `scripts/`, the `scripts/hooks/`
  and `scripts/lib/` trees, `src/security/secret-gate.ts`, `src/web/hook-registration-guard.ts`,
  `src/web/atomic-write.ts`, `scripts/shell-subst.mjs`, `store/egress-vendor-hosts.json`,
  `store/outgoing-copy-gate-rules.json`.
- Hash only, never content: `store/.claim-signing-key`. Only its sha256 is stored. Its content is
  never stored, diffed or shown.
- Build output, content only: `dist/` copies of the gate modules (the build rewrites them).
- Settings files, only the keys `hooks`, `disableAllHooks` and `env`. Env values are never stored,
  only their hashes.
- Home: the same settings keys in `~/.claude/settings*.json`, and `~/.zshenv`, `~/.zprofile`,
  `~/.zshrc`, `~/.profile`, `~/.bash_profile` in full.
- Runners (`node`, `python3`, `claude`): metadata only. They appear in the daily message, never as an
  immediate alert, because `claude` updates itself.

A symlink anywhere on a watched path, an unreadable file, a FIFO or other non-regular file, invalid
JSON, a file over 2 MiB, or more than 500 files is reported as a deviation.

## Messages

- A change is reported once per state. The same state repeats every 6 hours until it is approved.
- Two messages are at least 5 minutes apart. A change that arrives inside that gap goes out with the
  next message.
- The alert lists at most 20 lines as `path: kind` and then `+N`. Kinds: `megváltozott`, `új`,
  `eltűnt`, `érintve` (content the same, ctime or inode changed), `symlink`, `nem olvasható`,
  `nem sima fájl`, `hibás JSON`, `túl nagy`, `túl sok fájl`.
- Once a day, after 08:00 local time: `él, N fájl egyezik, M eltér`, with runner changes if any.
- A send that fails is logged and retried on the next run.

## Install (once, by the operator)

Get the expected SHA256 from the `build-checks` job summary of the `develop` merge commit in
GitHub Actions ("Gate watcher hash" step). Do not copy it from an agent message.

Create a bot with BotFather and send `/start` to it first. Then, in a terminal (not in tmux):

```
/usr/bin/sudo -k /bin/sh -c 'set -e; d=$(/usr/bin/mktemp -d /var/root/gatewatch.XXXXXX); /bin/cp "$1" "$d/gatewatch.py"; echo "$2  $d/gatewatch.py" | /usr/bin/shasum -a 256 -c -; /usr/bin/python3 -I "$d/gatewatch.py" install --repo "$3"; /bin/rm -rf "$d"' sh <REPO>/scripts/gate-watcher/gatewatch.py <SHA256> <REPO>
```

The installer asks for the bot token (hidden input) and the chat id, sends a test message, asks for
confirmation, takes the first baseline through `approve`, and only then loads the LaunchDaemon.

The installer refuses if a parent directory is not root-owned or is group- or world-writable.

## Approve (after an intended gate change, a deploy, or the first install)

```
/usr/bin/sudo -k /usr/bin/python3 -I "/Library/Application Support/Marveen/gatewatch/gatewatch.py" approve
```

`approve` refuses outside a terminal and inside tmux. It shows every deviation and warnings (a hook
command that points outside the watched set, a `dist/` file that changed without its `src/` file).
Terminal output is escaped, so control characters cannot hide lines. Type `igen` to approve. The
snapshot taken at that moment becomes the baseline. A file rewritten after the snapshot is reported
by the next check.

`show` reads the root-only baseline, so it needs sudo. Without it the command reports that the
configuration is missing. To see what was approved for one file:

```
/usr/bin/sudo -k /usr/bin/python3 -I "/Library/Application Support/Marveen/gatewatch/gatewatch.py" show scripts/hooks/<name>.py
```

## Status and uninstall

```
/usr/bin/python3 -I "/Library/Application Support/Marveen/gatewatch/gatewatch.py" status
```

`status` exits 1 when the status file is missing, the last run is more than 5 minutes old, or sending
has failed for more than 30 minutes. It needs no root.

Uninstall (root, interactive, `igen` to confirm):

```
/usr/bin/sudo -k /usr/bin/python3 -I "/Library/Application Support/Marveen/gatewatch/gatewatch.py" uninstall
```

## Acceptance on the machine

- Change a gate file or add a hook registration: a message arrives within a minute.
- Approve, then nothing more arrives until the next change.
- Turn the network off, change a file, turn it on: the message arrives once the network is back.
- An agent running `launchctl bootout` or reading `secret.json` fails.

## What it does not cover

- It only reports, with a delay of about 30 seconds. It cannot stop a gate bypass.
- A poisoned `__pycache__` or `node_modules`, a runner swapped between two daily messages, or a second
  `CLAUDE_CONFIG_DIR` are not seen.
- An agent with accessibility (GUI) control can type into a terminal. The `sudo -k` password prompt is
  the boundary there.
- The source in the repo can be edited by an agent. That is why the installer checks the SHA256 from
  CI, not from the working tree.
