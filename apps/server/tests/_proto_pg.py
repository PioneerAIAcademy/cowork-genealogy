"""What the real-Postgres suites (the ``*_pg.py`` modules) share.

Each test or module gets a database of its own, created from ``PROTO_TEST_PG_DSN`` and
dropped ``WITH (FORCE)`` at teardown, with the schema applied the way every deploy applies
it -- through ``migrate.migrate``. Without the DSN a suite skips, except under ``CI``,
where it fails, so a job cannot pass by skipping. ``make proto-grants-test`` runs the
suites against the compose Postgres.
"""

from __future__ import annotations

import contextlib
import os
import secrets
import sys
import uuid
from collections.abc import Iterator
from pathlib import Path

import psycopg
import pytest
from psycopg import sql as pgsql
from psycopg.conninfo import make_conninfo

from proto import migrate

PROTO = Path(__file__).resolve().parents[1] / "proto"

BASE_DSN = os.environ.get("PROTO_TEST_PG_DSN", "")


def require_base_dsn() -> str:
    if not BASE_DSN:
        if os.environ.get("CI"):
            pytest.fail("CI is set but PROTO_TEST_PG_DSN is not: the real-Postgres tests must run, not skip")
        pytest.skip("PROTO_TEST_PG_DSN unset; `make proto-grants-test` runs these against the compose Postgres")
    return BASE_DSN


@contextlib.contextmanager
def database(apply: bool = True, *, prefix: str = "pg_") -> Iterator[str]:
    """A scratch database's DSN; with ``apply``, migrated to this build's files."""
    base = require_base_dsn()
    name = prefix + uuid.uuid4().hex[:12]
    with psycopg.connect(base, autocommit=True) as admin:
        admin.execute(f'CREATE DATABASE "{name}"')
    dsn = make_conninfo(base, dbname=name)
    try:
        if apply:
            migrate.migrate(dsn)
        yield dsn
    finally:
        with psycopg.connect(base, autocommit=True) as admin:
            admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')


def sql(dsn: str, statement: str, params: tuple = ()) -> list[tuple]:
    with psycopg.connect(dsn, autocommit=True) as conn:
        cur = conn.execute(statement, params)
        return cur.fetchall() if cur.description else []


class AsyncPausingConn:
    """A proxy over the web tier's AsyncConnection that awaits ``pause`` once, just before
    the first statement containing ``marker`` -- so a test can hold one tier inside a
    transaction while another runs into it."""

    def __init__(self, conn, marker: str, pause) -> None:
        self._conn, self._marker, self._pause = conn, marker, pause

    async def __aenter__(self):
        await self._conn.__aenter__()
        return self

    async def __aexit__(self, *exc):
        return await self._conn.__aexit__(*exc)

    async def execute(self, statement, params=None):
        if self._pause is not None and self._marker in statement:
            pause, self._pause = self._pause, None
            await pause()
        return await self._conn.execute(statement, params)

    def __getattr__(self, name):
        return getattr(self._conn, name)


@contextlib.contextmanager
def dml_role(dsn: str) -> Iterator[tuple[str, str]]:
    """A LOGIN role holding only what the services need -- DML on every table the web tier
    queries -- and nothing on the ledger beyond PUBLIC's SELECT. ``(role, dsn)``. Roles are
    cluster-wide, so teardown drops it."""
    if str(PROTO) not in sys.path:
        sys.path.insert(0, str(PROTO))
    from web import app

    role = "u9_dml_" + uuid.uuid4().hex[:10]
    password = secrets.token_hex(16)
    tables = sorted(app.WEB_TABLES)
    with psycopg.connect(dsn, autocommit=True) as owner:
        # Never ON ALL TABLES: that would cover the ledger too.
        owner.execute(pgsql.SQL("CREATE ROLE {} LOGIN PASSWORD {}").format(
            pgsql.Identifier(role), pgsql.Literal(password)))
        try:
            for table in tables:
                owner.execute(pgsql.SQL("GRANT SELECT, INSERT, UPDATE, DELETE ON {} TO {}").format(
                    pgsql.Identifier(table), pgsql.Identifier(role)))
            yield role, make_conninfo(dsn, user=role, password=password)
        finally:
            owner.execute(pgsql.SQL("DROP OWNED BY {}").format(pgsql.Identifier(role)))
            owner.execute(pgsql.SQL("DROP ROLE {}").format(pgsql.Identifier(role)))
