# Changelog

All notable changes to this project are documented in this file.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), SemVer.

API changes are labelled **[API]** so they can be found at a glance.
Generate/update [Unreleased]: `npm run changelog`
Extract a version for release: `npm run release-notes -- <version>`

## [Unreleased]

<!-- changelog-auto-sha: 599467eb6847b0ed33b4e27dc58b2a514efe1575 -->

### The changelog starts here

Earlier entries are in the git history of this file.

### Running API deprecations

- **[API]** The legacy alias `/api/<resource>` is deprecated; use `/api/v1/<resource>`. Sunset: 2026-12-31. Responses carry the RFC 8594 `Deprecation` and `Sunset` headers. The alias is still served (see `docs/api-deprecation-policy.md`).
- **[API]** On `GET /api/v1/memories` the `agent_id` query parameter is deprecated; use `agent`.
- **[API]** On `POST /api/v1/memories` the `tier` body field is deprecated; use `category`.

### The application takes its visible name from `product.json`

`product.json` at the repository root now holds the display name and the repository URL; the values are unchanged. The dashboard title, the iOS title, the top bar, the sidebar name and letter mark, the manifest and the language strings follow it, and `BRAND_NAME` and `BOT_NAME` in the environment still go before it. An empty `BRAND_NAME=` or `BOT_NAME=` line now counts as unset instead of blanking the name. Server messages that do not need the name no longer carry it.

- **[API]** The suggested download file names are now `fleet-agent-<name>.tar.gz` (one agent) and `fleet-export.tar.gz` (the fleet). Bundles exported earlier import as before: the file name plays no part in the import.
- **[API]** The OpenAPI title is `Fleet Dashboard API`. No path, schema or token name changes.

### Every PostgreSQL backup includes the database dump

On a PostgreSQL install `backup.sh` writes `marveen-<stamp>.dump` with `marveen-<stamp>.dump.sha256` beside the archive, in the same run and under the same retention count. A failed dump keeps the archive, exits 4 with `NO DATABASE DUMP` and a remedy line, and prunes nothing. The restore drill takes the newer of the nightly dumps and the backup directory's dumps. The `nightly-backup` limit is raised to 20 minutes; an existing install must update its schedule (`PUT /api/schedules/nightly-backup`, `timeout_ms` 1200000). The dashboard backup list shows the dump beside each archive, and deleting an archive there deletes its dump and sidecar too.
