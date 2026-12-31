# Sourced by the backup tests. The dump step runs on every PostgreSQL install (a store/.pg-installed marker, or the
# configuration); on a machine without PostgreSQL it fails and the run exits 4. The tests that are not about the dump use
# these stubs instead: psql, pg_dump and pg_restore that answer as a 16.x server and write a placeholder dump, plus a
# 0600 passfile in the test HOME. No database is involved.
#
#   install_pg_stubs <repo-dir> <home-dir>
#   then run the script with PG_DRILL_BIN_DIR=<repo-dir>/pgbin and HOME=<home-dir>
install_pg_stubs() {
  local r="$1" h="$2" t
  mkdir -p "$r/pgbin" "$h"
  cat > "$r/pgbin/pgstub" <<'PGSTUB'
#!/bin/bash
case "$(basename "$0")" in
  psql) if [[ "$*" == *--version* ]]; then echo "psql (PostgreSQL) 16.0"; else echo 160000; fi ;;
  pg_dump)
    if [[ "$*" == *--version* ]]; then echo "pg_dump (PostgreSQL) 16.0"; exit 0; fi
    out=""; while [[ $# -gt 0 ]]; do [[ "$1" == -f ]] && out="$2"; shift; done
    printf 'PGDMP-stub\n' > "$out" ;;
  pg_restore) if [[ "$*" == *--version* ]]; then echo "pg_restore (PostgreSQL) 16.0"; fi; exit 0 ;;
esac
PGSTUB
  chmod 755 "$r/pgbin/pgstub"
  for t in psql pg_dump pg_restore; do ln -sf pgstub "$r/pgbin/$t"; done
  printf '*:*:*:*:stub\n' > "$h/.pgpass-marveen-backup"; chmod 600 "$h/.pgpass-marveen-backup"
}
