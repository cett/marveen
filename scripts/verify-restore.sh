#!/usr/bin/env bash
# verify-restore.sh -- verify a Marveen backup archive before restoring.
#
# Usage: scripts/verify-restore.sh <archive.tar.gz>
#
# Checks performed:
#   1. Archive file exists and is readable.
#   2. SHA-256 checksum matches the .sha256 sidecar (if present).
#   3. gzip stream is not corrupt (gzip -t).
#   4. tar listing succeeds (no broken entries).
#   5. MANIFEST.txt is present and says the database is left out (the data lives in PostgreSQL; its restore
#      point is the PostgreSQL dump, proven by scripts/pg-restore-drill.sh, not by this script).
#      Also: the vault master key must NOT be inside the archive (it lives in a
#      separate <archive>.vault-key file); a vault.json without that sidecar next
#      to the archive is reported as a warning (the operator may have moved it).
#   6. No agent/operator token file may be inside the archive (FAIL). The output ends with the token steps to
#      run after a restore.
#
# The database is never opened here. An archive from an older build that holds a SQLite database is checked for
# everything else and ends NOT VERIFIED (exit 3): this build cannot check that database, so it does not call the
# archive healthy. Verify such an archive with the last-sqlite-build tag.
#
# Exit codes: 0 = all checks passed, 1 = one or more checks failed, 3 = the other checks passed but the archive
# holds a SQLite database that was not checked.

set -euo pipefail

ARCHIVE=""
for arg in "$@"; do
  case "${arg}" in
    -*) ARCHIVE=""; break ;;
    *) ARCHIVE="${arg}" ;;
  esac
done
if [[ -z "${ARCHIVE}" ]]; then
  echo "Usage: $0 <archive.tar.gz>" >&2
  exit 1
fi

if [[ ! -f "${ARCHIVE}" ]]; then
  echo "verify-restore: ERROR -- file not found: ${ARCHIVE}" >&2
  exit 1
fi

ARCHIVE="$(cd "$(dirname "${ARCHIVE}")" && pwd)/$(basename "${ARCHIVE}")"

FAIL=0

check_pass() { echo "  [OK] $1"; }
check_fail() { echo "  [FAIL] $1" >&2; FAIL=$((FAIL+1)); }

echo "verify-restore: checking ${ARCHIVE}"
echo ""

# 1. Checksum
SIDECAR="${ARCHIVE%.tar.gz}.sha256"
if [[ -f "${SIDECAR}" ]]; then
  echo "[1] Checksum verification..."
  if command -v sha256sum >/dev/null 2>&1; then
    if (cd "$(dirname "${ARCHIVE}")" && sha256sum -c "$(basename "${SIDECAR}")" >/dev/null 2>&1); then
      check_pass "sha256 matches sidecar"
    else
      check_fail "sha256 MISMATCH -- archive may be corrupt or tampered"
    fi
  elif command -v shasum >/dev/null 2>&1; then
    if (cd "$(dirname "${ARCHIVE}")" && shasum -a 256 -c "$(basename "${SIDECAR}")" >/dev/null 2>&1); then
      check_pass "sha256 matches sidecar"
    else
      check_fail "sha256 MISMATCH -- archive may be corrupt or tampered"
    fi
  else
    echo "  [SKIP] sha256sum/shasum not found -- skipping checksum check"
  fi
else
  echo "  [SKIP] No .sha256 sidecar found (older backup) -- skipping checksum"
fi

# 2. gzip integrity
echo "[2] gzip stream integrity..."
if gzip -t "${ARCHIVE}" 2>/dev/null; then
  check_pass "gzip stream OK"
else
  check_fail "gzip stream corrupt"
fi

# 3. tar listing
echo "[3] tar listing..."
if tar -tzf "${ARCHIVE}" >/dev/null 2>&1; then
  check_pass "tar listing OK"
else
  check_fail "tar listing failed"
fi

# One listing for steps 4 and 4b. Match with here-strings, NOT `printf | grep -q`:
# grep -q exits on the first hit, the writer gets SIGPIPE, and under pipefail the
# pipeline reads as "no match" once the listing outgrows the pipe buffer (~64 KB).
ARCHIVE_LISTING="$(tar -tzf "${ARCHIVE}" 2>/dev/null || true)"
# backup.sh says in MANIFEST.txt that the database is not in the archive. An archive without that line is one of two
# things: an older build's archive with a SQLite database in it (not checked, exit 3), or an incomplete one (FAIL).
MANIFEST_TEXT="$(tar -xzOf "${ARCHIVE}" MANIFEST.txt 2>/dev/null || true)"
PG_ARCHIVE=0
if grep -qxF "database: not included (PostgreSQL install)" <<<"${MANIFEST_TEXT}"; then
  PG_ARCHIVE=1
fi
SQLITE_ARCHIVE=0
if [[ ${PG_ARCHIVE} -eq 0 ]] && grep -qxF "repo/store/claudeclaw.db" <<<"${ARCHIVE_LISTING}"; then
  SQLITE_ARCHIVE=1
fi

# 4. Sentinel files
echo "[4] Required files present..."
if grep -qF "MANIFEST.txt" <<<"${ARCHIVE_LISTING}"; then
  check_pass "MANIFEST.txt present"
else
  check_fail "MANIFEST.txt MISSING"
fi
if [[ ${PG_ARCHIVE} -eq 1 ]]; then
  echo "  [SKIP] database not in this archive (PostgreSQL install)"
elif [[ ${SQLITE_ARCHIVE} -eq 1 ]]; then
  echo "  [SKIP] this archive holds a SQLite database from an older build: it is NOT checked"
else
  check_fail "no database in the archive, and MANIFEST.txt does not say it is left out"
fi

# 4b. Vault key separation
echo "[4b] Vault key separation..."
if grep -qE '(^|/)\.vault-key(\.migrated)?$' <<<"${ARCHIVE_LISTING}"; then
  check_fail "vault master key found INSIDE the archive (must be a separate file)"
else
  check_pass "no vault master key inside the archive"
fi
if grep -qF "repo/store/vault.json" <<<"${ARCHIVE_LISTING}"; then
  KEY_SIDECAR="${ARCHIVE%.tar.gz}.vault-key"
  if [[ -f "${KEY_SIDECAR}" ]]; then
    check_pass "vault key sidecar present ($(basename "${KEY_SIDECAR}"))"
  else
    echo "  [WARN] vault.json is archived but $(basename "${KEY_SIDECAR}") is not next to it -- keep the key file safe elsewhere, the vault cannot be decrypted without it"
  fi
fi

# 4c. Token files stay out of the archive. The per-agent, operator and shared dashboard token files are
# re-issued after a restore (npm run agent-tokens); one inside the archive means the backup scope changed
# (a shared token in a backup would bring a rotated-away token back to life on restore).
echo "[4c] Token files outside the archive..."
if grep -qE '(^|/)\.(agent|operator|dashboard)-token$' <<<"${ARCHIVE_LISTING}"; then
  check_fail "an agent, operator or shared dashboard token file is INSIDE the archive (the backup scope changed; they are re-issued, never archived)"
else
  check_pass "no agent, operator or shared dashboard token file inside the archive"
fi

# --- Summary ---
echo ""
if [[ ${FAIL} -gt 0 ]]; then
  echo "verify-restore: ${FAIL} CHECK(S) FAILED -- do NOT restore without investigation" >&2
  EXIT_CODE=1
elif [[ ${SQLITE_ARCHIVE} -eq 1 ]]; then
  echo "verify-restore: NOT VERIFIED -- this archive holds a SQLite database, which this build does not check. Verify it with the last-sqlite-build tag." >&2
  EXIT_CODE=3
else
  echo "verify-restore: ALL CHECKS PASSED -- archive appears healthy"
  EXIT_CODE=0
fi
echo ""
echo "After the restore, BEFORE the dashboard and the agents start (the token files are not in the archive):"
echo "  1. npm run agent-tokens -- issue"
echo "  2. npm run agent-tokens -- issue-operator"
echo "  3. npm run agent-tokens -- rotate-shared   (the shared token file is not in the archive either; this mints a new one"
echo "     and revokes the restored row, so an old shared token cannot come back to life; works with the dashboard stopped)"
echo "  4. npm run agent-tokens -- check   (and scripts/doctor.sh)"
# Last thing on screen: "ALL CHECKS PASSED" above says nothing about the data.
if [[ ${PG_ARCHIVE} -eq 1 ]]; then
  echo ""
  echo "verify-restore: NOTE -- this archive has no database (PostgreSQL install): the database was NOT checked or compared. A passing result only means the files are intact; the data restore point is the PostgreSQL dump." >&2
fi

exit ${EXIT_CODE}
