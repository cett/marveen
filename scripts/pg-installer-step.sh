#!/usr/bin/env bash
# pg-installer-step: the PostgreSQL step of install-macos.sh and install-linux.sh (sourced). This build runs on PostgreSQL
# only, so an install without a reachable, provisioned database stops here, before the first start, instead of installing a
# service that would refuse to boot.
#
#   pg_installer_collect <install-dir>   gets the serving URL and the owner URL (environment, an earlier .env, or a hidden
#                                        prompt), validates the shape, probes the connection (scripts/pg-probe.mjs). Returns 0
#                                        = ready, non-zero = stop the install; the state is resumable: run the installer again.
#   pg_installer_write_env <install-dir> appends both URLs to <install-dir>/.env at mode 0600 (call AFTER the installer wrote
#                                        the rest of the .env).
#
# What it does not do: install PostgreSQL or pgvector (OS-specific, docs/local-pgvector.md) or create the roles and the
# database (docs/pg-provisioning.md). When the probe says the database is not ready it prints those steps and stops.
#
# Secrets: a URL is typed with `read -s` (no echo), lives in two shell variables, is handed to the probe through the
# environment of that one child process, and is written with printf (a builtin, so no process argument). It is never put on a
# command line, never echoed, and never printed in a message; the probe prints a code, not the driver's text.
# Bash 3.2 compatible (macOS).

_PG_STEP_URL=""
_PG_STEP_OWNER_URL=""
_PGS_SCHEMA=""

_pgs_t() { # _pgs_t <hu> <en>
  if [ "${MARVEEN_LANG:-hu}" = "en" ]; then printf '%s' "$2"; else printf '%s' "$1"; fi
}

# The last non-blank value of KEY in a .env file, trimmed, one pair of outer quotes removed (the app's reader does the same).
_pgs_env_value() { # _pgs_env_value <file> <key>
  local file="$1" key="$2" line value found=""
  [ -r "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in "$key="*) ;; *) continue ;; esac
    value="${line#*=}"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    case "$value" in
      \"*\") value="${value#\"}"; value="${value%\"}" ;;
      \'*\') value="${value#\'}"; value="${value%\'}" ;;
    esac
    [ -n "$value" ] && found="$value"
  done < "$file"
  printf '%s' "$found"
}

# Prints the provisioning steps for a database that is reachable but not ready, or not there yet.
_pgs_print_provisioning() { # _pgs_print_provisioning <install-dir> <missing-or-empty>
  echo ""
  echo "  $(_pgs_t 'A PostgreSQL meg nincs kesz ehhez a telepiteshez.' 'PostgreSQL is not ready for this install yet.')"
  if [ -n "${2:-}" ]; then
    echo "  $(_pgs_t 'Hianyzo bovitmeny(ek): ' 'Missing extension(s): ')$2"
  fi
  echo "  $(_pgs_t 'Lepesek (szerepkorok, adatbazis, bovitmenyek): ' 'Steps (roles, database, extensions): ')$1/docs/pg-provisioning.md"
  echo "  $(_pgs_t 'A pgvector buildje: ' 'Building pgvector: ')$1/docs/local-pgvector.md"
  echo "  $(_pgs_t 'Ezutan futtasd ujra ezt a telepitot: onnan folytatja.' 'Then run this installer again: it resumes from here.')"
}

# probe <label> <url>: prints nothing on success; on failure prints one line and returns non-zero. Sets _PGS_PROBE_RC.
_pgs_probe() { # _pgs_probe <install-dir> <url>
  local dir="$1" out rc
  out="$(MARVEEN_PROBE_URL="$2" node "$dir/scripts/pg-probe.mjs" MARVEEN_PROBE_URL 2>/dev/null)"
  rc=$?
  _PGS_PROBE_RC=$rc
  _PGS_PROBE_OUT="$out"
  return $rc
}

# One URL: take it from the environment or an earlier .env, else prompt (hidden), then probe. Up to 3 tries when typed.
# _pgs_get_one <install-dir> <label-hu> <label-en> <env-name> <required:1|0> <resultvar>
_pgs_get_one() {
  local dir="$1" lhu="$2" len="$3" name="$4" required="$5" result="$6"
  local value="" typed=0 tries=0 env_value

  # 1. the environment, 2. an earlier .env (the installer is restartable: a rerun must not ask again)
  eval "env_value=\${$name:-}"
  env_value="$(printf '%s' "$env_value" | tr -d '[:space:]')"
  if [ -n "$env_value" ]; then value="$env_value"; else value="$(_pgs_env_value "$dir/.env" "$name")"; fi

  while :; do
    if [ -z "$value" ]; then
      # required: 1 = must be given, 2 = asked, Enter skips (the owner URL), 0 = never asked
      if [ "$required" = "0" ] || { [ "$required" = "2" ] && [ ! -t 0 ]; }; then eval "$result=''"; return 0; fi
      if [ ! -t 0 ]; then
        echo "  $(_pgs_t 'HIBA: nincs ' 'ERROR: no ')${name}$(_pgs_t ' es a telepito nem interaktiv. Add meg kornyezeti valtozoban vagy a .env-ben, aztan futtasd ujra.' ' and the installer is not interactive. Set it in the environment or in the .env, then run again.')"
        return 1
      fi
      printf '  %s' "$(_pgs_t "$lhu" "$len")" >&2
      IFS= read -r -s value
      echo "" >&2
      value="$(printf '%s' "$value" | tr -d '[:space:]')"
      typed=1
      if [ -z "$value" ]; then
        if [ "$required" = "2" ]; then eval "$result=''"; return 0; fi
        tries=$((tries + 1)); [ "$tries" -ge 3 ] && break
        continue
      fi
    fi

    if _pgs_probe "$dir" "$value"; then
      eval "$result=\$value"
      # "OK schema" | "OK no-schema": has the database been migrated yet (read by pg_installer_collect for the serving URL)
      _PGS_SCHEMA="${_PGS_PROBE_OUT#OK }"
      return 0
    fi
    case "$_PGS_PROBE_RC" in
      2)  echo "  $(_pgs_t 'HIBA: ez nem postgres:// vagy postgresql:// URL hosttal es adatbazisnevvel (' 'ERROR: not a postgres:// or postgresql:// URL with a host and a database name (')${name}): ${_PGS_PROBE_OUT#BAD_URL }" ;;
      10) echo "  $(_pgs_t 'HIBA: a PostgreSQL nem elerheto (' 'ERROR: PostgreSQL is not reachable (')${name}): ${_PGS_PROBE_OUT#UNREACHABLE }" ;;
      11) _pgs_print_provisioning "$dir" "${_PGS_PROBE_OUT#NOT_READY }"; return 1 ;;
      *)  echo "  $(_pgs_t 'HIBA: a PostgreSQL-proba nem futott le (kell a node es az npm install). ' 'ERROR: the PostgreSQL probe did not run (it needs node and npm install). ')(${name})" ;;
    esac
    # a value that came from the environment or the .env is not retyped: fix the source and run again
    if [ "$typed" = "0" ]; then
      _pgs_print_provisioning "$dir" ""
      return 1
    fi
    value=""
    tries=$((tries + 1))
    [ "$tries" -ge 3 ] && break
  done
  echo "  $(_pgs_t 'A telepites itt megall. Futtasd ujra, amikor a PostgreSQL elerheto.' 'The install stops here. Run it again when PostgreSQL is reachable.')"
  _pgs_print_provisioning "$dir" ""
  return 1
}

# A URL carries a password and lives in shell variables inside both steps, so a traced installer (bash -x, DEBUG=1) would
# print it: xtrace is off while a step runs, then restored as it was. The status is the step's own. This file can be
# sourced on its own, so it does not use the helpers of install-lang.sh. Both callers test the status (`if !`, `||`).
_pgs_untraced() {
  local traced=0 rc=0
  case $- in *x*) traced=1; set +x ;; esac
  "$@" && rc=0 || rc=$?
  if [ "$traced" = 1 ]; then set -x; fi
  return $rc
}

pg_installer_collect() { _pgs_untraced _pgs_collect "$@"; }
pg_installer_write_env() { _pgs_untraced _pgs_write_env "$@"; }

_pgs_collect() {
  local dir="${1:?install dir}"
  echo ""
  echo "  $(_pgs_t 'PostgreSQL (kotelezo): ez a verzio csak PostgreSQL-lel fut.' 'PostgreSQL (required): this build runs on PostgreSQL only.')"
  _PG_STEP_URL=""
  _PG_STEP_OWNER_URL=""
  _PGS_SCHEMA=""
  _pgs_get_one "$dir" \
    'Kiszolgalo URL (MARVEEN_PG_URL, a bevitel rejtett): ' \
    'Serving URL (MARVEEN_PG_URL, input hidden): ' \
    MARVEEN_PG_URL 1 _PG_STEP_URL || return 1
  # The serving role never changes the schema. A database that has none yet (nothing migrated) can only be started with the
  # owner URL: without it the first boot has no schema to check and refuses, over and over. So the owner URL is REQUIRED then,
  # and optional (Enter skips) only when the schema exists.
  local schema_state="$_PGS_SCHEMA" owner_mode=2
  if [ "$schema_state" != "schema" ]; then
    owner_mode=1
    echo "  $(_pgs_t 'Az adatbazisban meg nincs sema: a tulajdonos URL kotelezo (az elso inditas azzal migral).' 'The database has no schema yet: the owner URL is required (the first start migrates with it).')"
  fi
  _pgs_get_one "$dir" \
    'Tulajdonos URL az elso migraciohoz (MARVEEN_PG_MIGRATE_URL, rejtett bevitel, Enter = kihagy, ha a sema mar kesz): ' \
    'Owner URL for the first migration run (MARVEEN_PG_MIGRATE_URL, input hidden, Enter skips if the schema exists): ' \
    MARVEEN_PG_MIGRATE_URL "$owner_mode" _PG_STEP_OWNER_URL || return 1
  echo "  $(_pgs_t 'PostgreSQL elerheto es kesz.' 'PostgreSQL is reachable and ready.')"
  return 0
}

# Appends the two keys to the .env the installer just wrote. The file is created at 0600 if absent and forced to 0600 after.
_pgs_write_env() {
  local dir="${1:?install dir}" env_file tmp grep_rc=0
  env_file="$dir/.env"
  [ -n "$_PG_STEP_URL" ] || { echo "  $(_pgs_t 'HIBA: nincs mentheto PostgreSQL URL.' 'ERROR: no PostgreSQL URL to save.')"; return 1; }
  # The whole new .env is built in a temp file and only then moved over the old one: a failure leaves the old .env as it was.
  # The temp file is created at 0600 (umask), so no 644 window.
  tmp="$env_file.pgstep.$$"
  (umask 077 && : > "$tmp") || { echo "  $(_pgs_t 'HIBA: a .env ideiglenes fajlja nem keszult el, nem irtam at.' 'ERROR: could not create the temp file for the .env; the .env is untouched.')"; return 1; }
  # keep every line except an earlier assignment of either key (a rerun does not stack duplicates). grep exit 0 = lines kept,
  # 1 = none kept (both fine); 2 or more = a read or write error: the .env is NOT replaced.
  if [ -f "$env_file" ]; then
    grep -v -E '^[[:space:]]*MARVEEN_PG_(MIGRATE_)?URL[[:space:]]*=' "$env_file" >> "$tmp" || grep_rc=$?
    if [ "$grep_rc" -gt 1 ]; then
      rm -f "$tmp"
      echo "  $(_pgs_t 'HIBA: a .env olvasasa nem sikerult, nem irtam at.' 'ERROR: reading the .env failed; the .env is untouched.')"
      return 1
    fi
  fi
  printf 'MARVEEN_PG_URL=%s\n' "$_PG_STEP_URL" >> "$tmp" || { rm -f "$tmp"; return 1; }
  if [ -n "$_PG_STEP_OWNER_URL" ]; then
    printf 'MARVEEN_PG_MIGRATE_URL=%s\n' "$_PG_STEP_OWNER_URL" >> "$tmp" || { rm -f "$tmp"; return 1; }
  fi
  chmod 600 "$tmp" && mv "$tmp" "$env_file" || { rm -f "$tmp"; return 1; }
  echo "  $(_pgs_t 'PostgreSQL URL-ek mentve a .env-be (chmod 600).' 'PostgreSQL URLs saved to the .env (chmod 600).')"
  if [ -n "$_PG_STEP_OWNER_URL" ]; then
    echo "  $(_pgs_t 'Az elso sikeres indulas utan vedd ki a MARVEEN_PG_MIGRATE_URL sort a .env-bol (docs/pg-provisioning.md).' 'After the first successful start, remove the MARVEEN_PG_MIGRATE_URL line from the .env (docs/pg-provisioning.md).')"
  fi
  return 0
}
