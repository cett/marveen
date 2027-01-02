# 14 - Backups

The Backups view manages the file backups of the install (secrets, vault, skills, scheduled tasks, agent files). From here you can trigger manual backups, verify backup integrity, and delete old files.

The database is PostgreSQL and is **not included** in these archives. On a PostgreSQL install, `backup.sh` also writes a database dump beside each archive (see [22 - Operations](22-operations.md#backup-and-restore-on-a-postgresql-install)); the provisioning notes are in `docs/pg-provisioning.md`.

---

## The backup list

When the page loads, the backup table is displayed. Each row shows:

- **Filename** -- the backup file name (with timestamp)
- **Size** -- file size (B / KB / MB)
- **Time** -- local time the backup was created
- **Checksum** -- SHA-256 hash (if recorded); the first 12 characters are shown; hover for the full value

Summary statistics at the top of the page show the total count and the time of the last backup.

---

## Running a manual backup

The **Run backup** button triggers an immediate backup. The list refreshes automatically after about 3 seconds.

From the command line, run the same script from the install directory:

```bash
bash scripts/backup.sh
```

The archive is written to `backups/` as `fleet-archive-YYYYMMDD-HHMMSS.tar.gz`, with a SHA-256 sidecar file (`.sha256`). When a vault exists, its master key is written beside it as `fleet-archive-YYYYMMDD-HHMMSS.vault-key` (mode 0600). Archives made by an older build are named `claudeclaw-YYYYMMDD-HHMMSS.tar.gz`; they are listed, verified, counted against the retention count and pruned together with the new ones. Store that file somewhere other than the archive: see [Vault master key](22-operations.md#vault-master-key).

---

## Checksum verification

The **Verify** button checks the integrity of a backup file: the system recalculates the SHA-256 hash and compares it with the stored value. The result appears in a panel at the bottom of the page. If no checksum was recorded (older backups), the cell shows a dash.

---

## Scheduled nightly backup

A backup can run automatically every night as a command task (see [06 - Tasks](06-tasks.md)). Such a task runs `scripts/backup.sh` from the install directory directly, with no AI agent involved, so the backup does not depend on a model or an agent session being available. A typical setup:

- schedule: `0 3 * * *` (every night at 03:00, server time zone)
- type: `command`, with the command `bash <install directory>/scripts/backup.sh`
- `timeoutMs`: `1200000` (20 minutes) in the seeded task. On a PostgreSQL install the database dump runs within this limit (see [22 - Operations](22-operations.md#backup-and-restore-on-a-postgresql-install)). A task created earlier may still have the old 120000 limit until it is updated
- `failThreshold`: `1`, so a failed backup raises a Telegram alert on the very first failure instead of the second; a later successful run sends a "recovered" message

The installer seeds this task as `nightly-backup` with the values above, so a fresh install has it. If it is missing, create it as described in the Tasks chapter. The result of each run is recorded in `store/command-task-health.json`. The backups it produces appear in the list above like manual ones.

---

## Retention setting

The **Retention** dropdown sets how many backups are kept automatically: 10, 30, 60 or 180 (default 30). Save the setting with the **Save** button. The next backup run applies it, without a restart.

Each run keeps that many of the newest archives and removes the older ones, together with their `.sha256` sidecars (and, on a PostgreSQL install, the older dumps). If there is no earlier count yet, or the new count is lower than the last one applied, the first run that would delete anything deletes nothing: the main agent gets a notice, and the same count prunes on a run at least 6 hours later.

From the command line, `BACKUP_KEEP` sets the count for one run: `BACKUP_KEEP=14 bash scripts/backup.sh`. The script takes the count from its own shell environment first, then from the saved setting, then from `.env`, then 30. A value in the environment that is not a positive whole number of at most 9 digits stops the run before anything is written (exit code 2). A bad saved or `.env` value prunes nothing.

---

## Deleting a backup

Clicking **Delete** shows a confirmation dialog. Deleted files cannot be recovered.

---

## Related sections

- [06 - Tasks](06-tasks.md) -- command tasks and scheduling
- [11 - Settings](11-settings.md) -- backup retention setting
- [13 - Audit Log](13-audit.md) -- system event tracking
- [22 - Operations](22-operations.md#backup-and-restore) -- restore steps, API tokens and skill files after a restore
