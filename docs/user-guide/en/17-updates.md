# 17 - Updates

The Updates view covers system version tracking and the changelog.

---

## Version status

On page load, the system checks the relationship between the installed version and the latest available release.

- **Up to date** -- no update available.
- **Update available** -- the number and identifier of available new versions is shown. The **Install update** button applies the update.
- **Error** -- if the version check fails (e.g. no network), the error message and current version are shown.

---

## Changelog -- version grouping

Available changes are displayed grouped by version. Each version group contains a human-language summary and an expandable detail list of individual commit messages.

Unreleased commits (no version tag yet) appear under an "Upcoming" heading.

---

## Branch drift warning

If the installed system is not on the `main` branch, a warning banner appears at the top of the page. The banner suggests a command to return to the main branch:

```bash
git checkout main && bash update.sh
```

The banner can be dismissed; the dismissal is stored in the browser per branch. The branch status on the Updates page is always visible regardless of banner dismissal.

---

## Claude Code update

Below the version status, a **Claude Code** card shows how the `claude` binary itself is kept up to date. It is separate from the system update above. The card is visible to admins only.

- **Installed / latest published** -- the version running on this machine and the newest one published.
- **Last check** -- when the weekly update task last ran and how it ended: updated, already current, held back (pinned) or failed.
- **Warnings** (the card gets an amber edge):
  - the last update run failed (nothing was restarted, and the task alerts on Telegram after the first failure);
  - the last check is more than 10 days old, so the weekly task is not running -- check the Tasks page. If the task has not run even once since it was set up, the warning appears only when the setup is itself more than 10 days old; before the first run the card just says that the task has not run yet and when it is due;
  - a newer version is published than the installed one;
  - **restart pending** -- sessions that started before the update still run the old build;
  - sessions that could not be restarted automatically (restart them by hand).

How it works: the built-in auto-update is off in every session. Each launch site sets `DISABLE_AUTOUPDATER=1`, and so does the tmux global environment. Without that, sessions started in the same second would all run the updater against the one shared install (npm-global installs failed with `ENOTEMPTY` on the package-directory rename), and the binary would change under a running session at a moment nobody chose.

The `claude-update` schedule is seeded once per install and runs on Monday at 06:00 in the server's time zone (the node process runs in Europe/Budapest). It runs `scripts/claude-update.sh`, which takes a lock, compares the installed version with the latest published one, updates once (`claude update` for a native install, a single `npm install -g` for an npm-global install), checks that the binary still runs, and records the result in `store/claude-update.json`.

After a real version change the dashboard restarts the running sessions that predate the update: only idle ones, one at a time, at least 45 seconds apart, with the main agent last. Sub-agents resume their conversation with `--continue`; the main agent comes back with a fresh one (its memory persists). Remote agents run their own install and are neither updated nor restarted by this.

To update right away, open the **Tasks** page and run `claude-update` now. To hold a version or switch the automatic restart off, see the [operations guide](22-operations.md#claude-code-updates).

---

## Related sections

- [18 - Profile](18-profile.md) -- password reset, break-glass, security:reset
- [13 - Audit Log](13-audit.md) -- system event tracking
