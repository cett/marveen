#!/usr/bin/env bash
# PostgreSQL restore point for backup.sh: marveen-<stamp>.dump plus marveen-<stamp>.dump.sha256 in the backup directory.
#
# Sourced by backup.sh; it does nothing when run directly. The same checks as the nightly dump and pre-modify-backup.sh
# --pg-dump, and the same failure rule: the dump is written under a hidden temporary name, verified with pg_restore -l,
# and renamed into place last. The sidecar takes its final name before the dump does, so a marveen-<stamp>.dump never
# exists without its sidecar. The sidecar is named <dump>.sha256, the name scripts/pg-restore-drill.sh expects.
# A failure removes only what this call created; a dump of the same stamp is never touched.
#
# Passfile: ${PG_DRILL_BACKUP_PASSFILE:-~/.pgpass-marveen-backup}, mode 0600. It is checked, never read or printed, and
# never put in an argument. The serving URL and any password variable are unset before any client tool runs.
#
# Result: returns 0 on success (PG_DUMP_FILE, PG_DUMP_HASH, PG_DUMP_SIZE set); returns 1 with PG_DUMP_REASON set.

PG_DUMP_REASON=""
PG_DUMP_FILE=""
PG_DUMP_HASH=""
PG_DUMP_SIZE=""
PG_PLACED_DUMP=0
PG_PLACED_SIDE=0

pg_restore_point_die() {
  PG_DUMP_REASON="$1"
  rm -f "$2/.marveen-$3.dump.partial" "$2/.marveen-$3.dump.sha256.partial" "$2/.pg-dump-$3.err"
  [ "$PG_PLACED_SIDE" -eq 1 ] && rm -f "$2/marveen-$3.dump.sha256"
  [ "$PG_PLACED_DUMP" -eq 1 ] && rm -f "$2/marveen-$3.dump"
  PG_PLACED_SIDE=0
  PG_PLACED_DUMP=0
  return 1
}

pg_restore_point_find_bin() {  # the drill's lookup: BIN_DIR first, then PATH
  local bin_dir="${PG_DRILL_BIN_DIR-/opt/homebrew/opt/postgresql@16/bin}"
  if [ -n "$bin_dir" ] && [ -x "$bin_dir/$1" ]; then echo "$bin_dir/$1"; return 0; fi
  command -v "$1" 2>/dev/null
}

# pg_restore_point_write <backup-dir> <stamp>
pg_restore_point_write() {
  local dest="$1" stamp="$2"
  local host="${PG_DRILL_HOST:-127.0.0.1}" port="${PG_DRILL_PORT:-5432}" db="${PG_DRILL_DB:-marveen}"
  local role="${PG_DRILL_BACKUP_ROLE:-marveen_backup}"
  local passfile="${PG_DRILL_BACKUP_PASSFILE:-${HOME}/.pgpass-marveen-backup}"
  local limit="${PG_DUMP_TIMEOUT_SECS:-900}"
  local name="marveen-${stamp}.dump" side="marveen-${stamp}.dump.sha256"
  local dump="$dest/$name" err="$dest/.pg-dump-${stamp}.err"
  local part="$dest/.marveen-${stamp}.dump.partial" side_tmp="$dest/.marveen-${stamp}.dump.sha256.partial"
  unset MARVEEN_PG_URL MARVEEN_PG_MIGRATE_URL PGPASSWORD
  # A run killed without its shell cleanup (SIGKILL, a timeout of its caller) leaves its hidden partial files behind, and
  # nothing else removes them. At the start of a run, remove those of this script's own names that are older than a day.
  # Anything fresh, and any file with another name, is left alone (a live run is always fresh).
  local left base
  for left in "$dest"/.marveen-*.dump.partial "$dest"/.marveen-*.dump.sha256.partial "$dest"/.pg-dump-*.err; do
    [[ -f "${left}" ]] || continue
    base="${left##*/}"
    if [[ "${base}" =~ ^\.marveen-[0-9]{8}-[0-9]{6}\.dump(\.sha256)?\.partial$ || "${base}" =~ ^\.pg-dump-[0-9]{8}-[0-9]{6}\.err$ ]] \
      && [[ -n "$(find "${left}" -mmin +1440 -print 2>/dev/null)" ]]; then
      rm -f "${left}"
    fi
  done
  local mode psql pgd pgr server_num server_major client_major restore_major rc

  PG_DUMP_FILE="$dump"
  # A dump of this stamp already exists (two runs in the same second): refuse, and leave it alone.
  if [ -e "$dump" ] || [ -e "$dest/$side" ]; then
    PG_DUMP_REASON="a dump with stamp $stamp already exists"
    return 1
  fi
  [ -f "$passfile" ] || { pg_restore_point_die "no backup passfile at $passfile" "$dest" "$stamp"; return 1; }
  mode="$(stat -c '%a' "$passfile" 2>/dev/null || stat -f '%Lp' "$passfile" 2>/dev/null || true)"
  [ "$mode" = "600" ] || { pg_restore_point_die "the backup passfile $passfile is not mode 0600" "$dest" "$stamp"; return 1; }

  psql="$(pg_restore_point_find_bin psql || true)"
  pgd="$(pg_restore_point_find_bin pg_dump || true)"
  pgr="$(pg_restore_point_find_bin pg_restore || true)"
  [ -n "$psql" ] && [ -n "$pgd" ] && [ -n "$pgr" ] \
    || { pg_restore_point_die "psql, pg_dump or pg_restore not found (PG_DRILL_BIN_DIR)" "$dest" "$stamp"; return 1; }

  # The client and the server must be the same major.
  server_num="$(PGPASSFILE="$passfile" PGCONNECT_TIMEOUT=10 "$psql" -X -w -q -A -t -h "$host" -p "$port" -U "$role" -d "$db" \
    -c 'SHOW server_version_num' 2>/dev/null | tr -d '[:space:]')"
  client_major="$("$pgd" --version 2>/dev/null | sed -n 's/^pg_dump (PostgreSQL) \([0-9][0-9]*\).*/\1/p' | head -1)"
  restore_major="$("$pgr" --version 2>/dev/null | sed -n 's/^pg_restore (PostgreSQL) \([0-9][0-9]*\).*/\1/p' | head -1)"
  [[ "$server_num" =~ ^[0-9]{5,6}$ && "$client_major" =~ ^[0-9]+$ && "$restore_major" =~ ^[0-9]+$ ]] \
    || { pg_restore_point_die "cannot read the server version as role $role (or the client versions)" "$dest" "$stamp"; return 1; }
  server_major=$((server_num / 10000))
  [ "$client_major" -eq "$server_major" ] && [ "$restore_major" -eq "$server_major" ] \
    || { pg_restore_point_die "the client is PostgreSQL $client_major (pg_restore $restore_major), not the server's major ($server_major)" "$dest" "$stamp"; return 1; }

  PGPASSFILE="$passfile" PGCONNECT_TIMEOUT=10 portable_timeout "$limit" "$pgd" -Fc -w -h "$host" -p "$port" -U "$role" -d "$db" \
    -f "$part" 2>"$err"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    case "$rc" in
      124|142) pg_restore_point_die "pg_dump was stopped by the time limit of ${limit} s (status $rc)" "$dest" "$stamp" ;;
      *)       pg_restore_point_die "pg_dump exited with status $rc (the role needs BYPASSRLS and SELECT, see the provisioning doc)" "$dest" "$stamp" ;;
    esac
    return 1
  fi
  [ -s "$part" ] || { pg_restore_point_die "pg_dump wrote no file" "$dest" "$stamp"; return 1; }
  "$pgr" -l "$part" > /dev/null 2>"$err" || { pg_restore_point_die "pg_restore cannot list the dump" "$dest" "$stamp"; return 1; }
  chmod 600 "$part" || { pg_restore_point_die "cannot set the mode of the dump" "$dest" "$stamp"; return 1; }
  PG_DUMP_HASH="$(portable_sha256 "$part")" || { pg_restore_point_die "cannot hash the dump" "$dest" "$stamp"; return 1; }
  printf '%s  %s\n' "$PG_DUMP_HASH" "$name" > "$side_tmp" || { pg_restore_point_die "cannot write the sidecar" "$dest" "$stamp"; return 1; }
  mv -f "$side_tmp" "$dest/$side" || { pg_restore_point_die "cannot place the sidecar" "$dest" "$stamp"; return 1; }
  PG_PLACED_SIDE=1
  mv -f "$part" "$dump" || { pg_restore_point_die "cannot place the dump" "$dest" "$stamp"; return 1; }
  PG_PLACED_DUMP=1
  PG_PLACED_SIDE=0
  PG_PLACED_DUMP=0
  PG_DUMP_SIZE="$(du -sh "$dump" 2>/dev/null | cut -f1)"
  rm -f "$err"
  return 0
}
