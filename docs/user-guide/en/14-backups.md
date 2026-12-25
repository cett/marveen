# 14 - Backups

The Backups view manages the file backups of the install (secrets, vault, skills, scheduled tasks, agent files). From here you can trigger manual backups, verify backup integrity, and delete old files.

The database is PostgreSQL and is **not included** in these archives: back it up separately with `pg_dump` (see `docs/pg-provisioning.md`).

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

---

## Checksum verification

The **Verify** button checks the integrity of a backup file: the system recalculates the SHA-256 hash and compares it with the stored value. The result appears in a panel at the bottom of the page. If no checksum was recorded (older backups), the cell shows a dash.

---

## Scheduled nightly backup

A backup can run automatically every night as a command task (see [06 - Tasks](06-tasks.md)). Such a task runs `scripts/backup.sh` from the install directory directly, with no AI agent involved, so the backup does not depend on a model or an agent session being available. A typical setup:

- schedule: `0 3 * * *` (every night at 03:00, server time zone)
- type: `command`, with the command `bash <install directory>/scripts/backup.sh`
- `timeoutMs`: enough for the size of the files (for example 120000)
- `failThreshold`: `1`, so a failed backup raises a Telegram alert on the very first failure instead of the second; a later successful run sends a "recovered" message

The result of each run is recorded in `store/command-task-health.json`. A fresh install does not ship with this task; create it as described in the Tasks chapter. The backups it produces appear in the list above like manual ones.

---

## Retention setting

The **Retention** dropdown sets how many backups are kept automatically. Older backups beyond this count are removed on the next backup run. Save the setting with the **Save** button.

---

## Deleting a backup

Clicking **Delete** shows a confirmation dialog. Deleted files cannot be recovered.

---

## Related sections

- [06 - Tasks](06-tasks.md) -- command tasks and scheduling
- [11 - Settings](11-settings.md) -- backup retention setting
- [13 - Audit Log](13-audit.md) -- system event tracking
