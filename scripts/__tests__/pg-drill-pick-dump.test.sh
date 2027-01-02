#!/usr/bin/env bash
# Cells for the newest-dump choice of the restore drill: scripts/pg-drill-pick-dump.sh on its own, and the drill's
# use of it (the no-dump check runs before any database work, so these need no PostgreSQL server).
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PICK="${HERE}/../pg-drill-pick-dump.sh"
DRILL="${HERE}/../pg-restore-drill.sh"
PASS=0
FAILS=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAILS=$((FAILS + 1)); echo "  FAIL: $1 -- $2"; }

ROOT="$(mktemp -d)"
cleanup() { python3 -c 'import shutil, sys; shutil.rmtree(sys.argv[1], ignore_errors=True)' "${ROOT}"; }
trap cleanup EXIT

OLD_DIR="${ROOT}/nightly"
NEW_DIR="${ROOT}/backups"
EMPTY_DIR="${ROOT}/empty"
mkdir -p "${OLD_DIR}" "${NEW_DIR}" "${EMPTY_DIR}" "${ROOT}/home"

OLD="${OLD_DIR}/fleet-20260101-000000.dump"
NEW="${NEW_DIR}/fleet-20260102-000000.dump"
printf 'old\n' > "${OLD}"; touch -t 202601010000 "${OLD}"
printf 'new\n' > "${NEW}"; touch -t 202601020000 "${NEW}"

echo "pg-drill-pick-dump: newest dump choice"

got="$(bash "${PICK}" "${OLD_DIR}" "${EMPTY_DIR}")"
[[ "${got}" == "${OLD}" ]] && pass "only the nightly directory holds a dump: it is picked" \
  || fail "only old place" "got '${got}'"

got="$(bash "${PICK}" "${EMPTY_DIR}" "${NEW_DIR}")"
[[ "${got}" == "${NEW}" ]] && pass "only the backups directory holds a dump: it is picked" \
  || fail "only new place" "got '${got}'"

got="$(bash "${PICK}" "${OLD_DIR}" "${NEW_DIR}")"
[[ "${got}" == "${NEW}" ]] && pass "both hold a dump, the backups one is newer: it is picked" \
  || fail "both, new is newer" "got '${got}'"

touch -t 202612310000 "${OLD}"
got="$(bash "${PICK}" "${OLD_DIR}" "${NEW_DIR}")"
[[ "${got}" == "${OLD}" ]] && pass "both hold a dump, the nightly one is newer: it is picked" \
  || fail "both, old is newer" "got '${got}'"

got="$(bash "${PICK}" "${EMPTY_DIR}" "${ROOT}/missing")"
[[ -z "${got}" ]] && pass "neither directory holds a dump: nothing is printed" \
  || fail "neither" "got '${got}'"

# Files that only look like dumps are not candidates.
printf 'x\n' > "${OLD_DIR}/fleet-20260103-000000.dump.bak"
printf 'x\n' > "${OLD_DIR}/claudeclaw-20260103-000000.dump"
mkdir "${OLD_DIR}/fleet-20260104-000000.dump"
got="$(bash "${PICK}" "${OLD_DIR}")"
[[ "${got}" == "${OLD}" ]] && pass "look-alike names and a directory of the dump name are not picked" \
  || fail "look-alikes" "got '${got}'"

# A hand-placed file with a date-like name is not a dump of a run: alone it is not picked, and beside a strict dump it loses.
MANUAL_DIR="${ROOT}/manual"
mkdir -p "${MANUAL_DIR}"
printf 'hand\n' > "${MANUAL_DIR}/fleet-20200101-000000-manual.dump"
got="$(bash "${PICK}" "${MANUAL_DIR}")"
[[ -z "${got}" ]] && pass "a hand-placed dump with a date-like name alone is not picked" \
  || fail "date-like manual name" "got '${got}'"
printf 'run\n' > "${MANUAL_DIR}/fleet-20200101-000001.dump"
touch -t 202601030000 "${MANUAL_DIR}/fleet-20200101-000001.dump"
got="$(bash "${PICK}" "${MANUAL_DIR}")"
[[ "${got}" == "${MANUAL_DIR}/fleet-20200101-000001.dump" ]] && pass "beside a strict dump, the hand-placed name is ignored even when newer" \
  || fail "manual beside strict" "got '${got}'"

bash "${PICK}" > /dev/null 2>&1
[[ $? -eq 2 ]] && pass "called without a directory: usage error, exit 2" \
  || fail "no directory" "exit was $?"

echo "pg-restore-drill: the choice reaches the drill"

# Override set: only the nightly directory counts, so a dump in the backups directory must not be picked.
out="$(env -i PATH="${PATH}" HOME="${ROOT}/home" PG_DRILL_DUMP_DIR="${EMPTY_DIR}" PG_DRILL_BACKUP_DIR="${NEW_DIR}" \
  bash "${DRILL}" 2>&1)"
if grep -q "no dump fleet-<date>-<time>.dump in ${EMPTY_DIR}\$" <<<"${out}" && ! grep -q "$(basename "${NEW}")" <<<"${out}"; then
  pass "override: only the override directory is searched, the backups dump is not picked"
else
  fail "override" "${out}"
fi

# No override, nightly directory empty: the drill takes the backups dump and gets past the no-dump check.
out="$(env -i PATH="${PATH}" HOME="${ROOT}/home" PG_DRILL_BACKUP_DIR="${NEW_DIR}" bash "${DRILL}" 2>&1)"
if ! grep -q "no dump fleet" <<<"${out}"; then
  pass "no override: the backups directory is searched and its dump is found"
else
  fail "backups dir searched" "${out}"
fi

# A folder with an OLD-prefix dump, a NEWER one than the fleet dump: the picker reads the fleet- name only, so the fleet dump wins.
MIXED_DIR="${ROOT}/mixed"
mkdir -p "${MIXED_DIR}"
printf 'fleet\n' > "${MIXED_DIR}/fleet-20260102-000000.dump"
printf 'old\n' > "${MIXED_DIR}/marveen-20991231-235959.dump"
got="$(bash "${PICK}" "${MIXED_DIR}")"
if [[ "${got}" == "${MIXED_DIR}/fleet-20260102-000000.dump" ]]; then
  pass "mixed folder: the fleet- dump is picked, the newer old-prefix dump is not"
else
  fail "mixed folder picks the fleet dump" "${MIXED_DIR}/fleet-20260102-000000.dump" "${got}"
fi

# An old-prefix dump alone: nothing is picked (the drill then fails with the message that names it, see the drill test).
OLDONLY_DIR="${ROOT}/oldonly"
mkdir -p "${OLDONLY_DIR}"
printf 'old\n' > "${OLDONLY_DIR}/marveen-20260101-000000.dump"
got="$(bash "${PICK}" "${OLDONLY_DIR}")"
if [[ -z "${got}" ]]; then
  pass "old-prefix dump alone: nothing is picked"
else
  fail "old-prefix dump alone picks nothing" "empty" "${got}"
fi

echo "pg-drill-pick-dump: ${PASS} passed, ${FAILS} failed"
[[ ${FAILS} -eq 0 ]]
