"""Location of the install's store directory, as the parent of the (legacy) database file path.

NO hook opens the database file any more: PostgreSQL through the dashboard route is the only data path. What the hooks
still need is the STORE DIRECTORY (the gate-audit spool, the ledger drain markers and the dashboard-api token fallback
live next to where the file was), and this module is the one place that knows it: db_path() returns the
legacy file path inside <install>/store, and callers take os.path.dirname() of it. Do not open the returned path. ledger_lib
re-exports db_path(). Pure stdlib.
"""
import os


def db_path():
    # Hooks live in <install>/scripts/hooks/; the database is <install>/store/.
    # Resolve from THIS file's location so it is correct regardless of the
    # session's cwd. Test override: LEDGER_DB_PATH.
    override = os.environ.get("LEDGER_DB_PATH")
    if override:
        return override
    here = os.path.dirname(os.path.abspath(__file__))
    install = os.path.dirname(os.path.dirname(here))
    return os.path.join(install, "store", "claudeclaw.db")
