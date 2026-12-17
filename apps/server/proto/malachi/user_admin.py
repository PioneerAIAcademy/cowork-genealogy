"""Block or delete one beta user: `make beta-block-user` and `make beta-delete-user`.

Run inside the web image (``malachi.sh block-user`` / ``delete-user`` bind this file). It stays
out of ``web/`` so it does not ship in the web bundle.

    python user_admin.py block --account usr_0123
    python user_admin.py delete --account usr_0123 [--confirm]

``delete`` reads the account's deletion code on stdin, never argv, and prints it nowhere. A
wrong code exits 1 having touched nothing. Without ``--confirm`` it prints what it would delete
and deletes nothing. With it, it deletes the users row, which cascades ``CASCADED_TABLES``.
"""

from __future__ import annotations

import argparse
import hmac
import os
import sys

import psycopg

from web import auth

USER_SQL = "SELECT id, email FROM users WHERE id = %s"
BLOCK_SQL = (
    "UPDATE users SET blocked_at = COALESCE(blocked_at, now()), sessions_revoked_at = now() WHERE id = %s"
)
USER_DELETE_SQL = "DELETE FROM users WHERE id = %s"
# Deleting the users row cascades these (sql/008_auth_owner.sql, sql/017_connector_auth.sql).
CASCADED_TABLES = ("familysearch_tokens", "connector_tokens", "authorization_codes")


def code_matches(account: str, submitted: str) -> bool:
    """Whether ``submitted`` is ``account``'s deletion code. Bytes, so a non-ASCII paste is a
    mismatch rather than compare_digest's TypeError."""
    expected = auth.deletion_code(account).encode()
    return hmac.compare_digest(expected, submitted.strip().lower().encode("utf-8"))


def find_user(conn: psycopg.Connection, account: str) -> tuple[str, str] | None:
    row = conn.execute(USER_SQL, (account,)).fetchone()
    return (row[0], row[1]) if row else None


def row_counts(conn: psycopg.Connection, account: str) -> dict[str, int]:
    """The rows a delete removes, by table."""
    counts = {
        table: conn.execute(f"SELECT count(*) FROM {table} WHERE user_id = %s",  # noqa: S608
                            (account,)).fetchone()[0]
        for table in CASCADED_TABLES
    }
    counts["users"] = 1
    return counts


def _counts_line(counts: dict[str, int]) -> str:
    return " ".join(f"{name}={n}" for name, n in counts.items())


def run_block(dsn: str, account: str) -> int:
    with psycopg.connect(dsn, autocommit=True) as conn:
        user = find_user(conn, account)
        if user is None:
            print(f"no user {account}", file=sys.stderr)
            return 1
        conn.execute(BLOCK_SQL, (account,))
    print(f"blocked {account} ({user[1]}): their cookie and their connector token are refused from the next "
          "request")
    return 0


def run_delete(dsn: str, account: str, submitted: str, *, confirm: bool) -> int:
    if not code_matches(account, submitted):
        print(f"that is not the deletion code of {account}: nothing changed", file=sys.stderr)
        return 1
    with psycopg.connect(dsn, autocommit=True) as conn:
        user = find_user(conn, account)
        if user is None:
            print(f"no user {account}", file=sys.stderr)
            return 1
        counts = row_counts(conn, account)
        if not confirm:
            print(f"account {account} ({user[1]})")
            print(f"rows: {_counts_line(counts)}")
            print("Nothing was deleted. Run it again with CONFIRM=yes to delete all of this.")
            return 0
        conn.execute(USER_DELETE_SQL, (account,))
    print(f"deleted {account} ({user[1]})")
    print(f"rows: {_counts_line(counts)}")
    print("Backups taken before now still hold this user's data, until they are pruned.")
    print(f"Connecting from Claude again as {user[1]} would create a new, empty account.")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    block_cmd = commands.add_parser("block")
    block_cmd.add_argument("--account", required=True)
    delete_cmd = commands.add_parser("delete")
    delete_cmd.add_argument("--account", required=True)
    delete_cmd.add_argument("--confirm", action="store_true")
    args = parser.parse_args(argv)
    account = args.account.strip()
    if not account:
        print("--account is blank", file=sys.stderr)
        return 2
    dsn = os.environ["PG_DSN"]
    if args.command == "block":
        return run_block(dsn, account)
    return run_delete(dsn, account, sys.stdin.read(), confirm=args.confirm)


if __name__ == "__main__":
    sys.exit(main())
