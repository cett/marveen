# Changelog

All notable changes to this project are documented in this file.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), SemVer.

API changes are labelled **[API]** so they can be found at a glance.
Generate/update [Unreleased]: `npm run changelog`
Extract a version for release: `npm run release-notes -- <version>`

## [Unreleased]

<!-- changelog-auto-sha: cd00e7d54aadf38020b01709e16f6102bb1d0451 -->

### The changelog starts here

Earlier entries are in the git history of this file.

### Running API deprecations

- **[API]** The legacy alias `/api/<resource>` is deprecated; use `/api/v1/<resource>`. Sunset: 2026-12-31. Responses carry the RFC 8594 `Deprecation` and `Sunset` headers. The alias is still served (see `docs/api-deprecation-policy.md`).
- **[API]** On `GET /api/v1/memories` the `agent_id` query parameter is deprecated; use `agent`.
