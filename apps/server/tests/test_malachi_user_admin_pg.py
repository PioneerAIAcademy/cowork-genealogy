"""``make beta-delete-user`` and ``make beta-block-user`` (malachi's ``user_admin.py``) on a real
Postgres, run as the role the malachi stack runs it as: ``dml_role.py``'s DML-only role.

Two users each get a FamilySearch token, a connector token and an authorization code. One is
deleted. The check walks ``information_schema`` for every column named ``user_id`` or
``owner_id`` rather than a list of tables, so a table a later migration adds fails here instead
of quietly keeping a deleted user's data.

Without ``PROTO_TEST_PG_DSN`` the module skips, except under ``CI``, where it fails.
"""

from __future__ import annotations

import hashlib
import re
import sys
import time
import uuid
from typing import Any

import httpx
import psycopg
import pytest
from psycopg import sql as pgsql
from psycopg.conninfo import make_conninfo

from tests._proto_pg import PROTO, database, sql

MALACHI = PROTO / "malachi"
sys.path.insert(0, str(PROTO))
sys.path.insert(0, str(MALACHI))

import dml_role  # noqa: E402
import user_admin  # noqa: E402
from web import auth  # noqa: E402
from web.app import PgStore, create_app  # noqa: E402

DOOR_SOURCE = PROTO.parents[2] / "packages/engine/mcp-server/src/store/pg-connector.ts"
ID_COLUMNS = ("user_id", "owner_id")
AUTH_ENV = ("PUBLIC_URL", "FS_TOKEN_ENC_KEY", "FAMILYSEARCH_WEB_ENABLED", "FAMILYSEARCH_CONFIG",
            "GENEALOGY_MAX_USERS", "FS_REDIRECT_URI", "GENEALOGY_SIGNIN_CALLS_PER_MINUTE", "OAUTH_ISSUER")


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    for name in AUTH_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("SESSION_SECRET", "user-admin-test-secret-" + "s" * 16)
    monkeypatch.setenv("DEV_LOGIN", "true")


@pytest.fixture(scope="module")
def pg_dsn():
    with database(prefix="malachi_ua_") as dsn:
        yield dsn


@pytest.fixture(scope="module")
def role_dsn(pg_dsn):
    password = "user-admin-test-" + uuid.uuid4().hex
    with psycopg.connect(pg_dsn) as conn:
        dml_role.apply(conn, password)
    try:
        yield make_conninfo(pg_dsn, user=dml_role.ROLE, password=password)
    finally:
        with psycopg.connect(pg_dsn, autocommit=True) as conn:
            conn.execute(f"DROP OWNED BY {dml_role.ROLE}")
            conn.execute(f"DROP ROLE {dml_role.ROLE}")


def seed_user(dsn: str) -> dict[str, Any]:
    """One user with every kind of row the delete must reach."""
    uid = "usr_" + uuid.uuid4().hex[:12]
    email = f"{uid}@example.test"
    sql(dsn, "INSERT INTO users (id, email) VALUES (%s, %s)", (uid, email))
    token = "conn-" + uuid.uuid4().hex
    token_sha = hashlib.sha256(token.encode()).hexdigest()
    sql(dsn, "INSERT INTO familysearch_tokens (user_id, access_token_enc, expires_at, granted_at) "
             "VALUES (%s, 'enc', now() + interval '1 hour', now())", (uid,))
    sql(dsn, "INSERT INTO connector_tokens (token_sha256, user_id, client_id, scopes, expires_at) "
             "VALUES (%s, %s, 'c', ARRAY['mcp'], now() + interval '1 hour')", (token_sha, uid))
    sql(dsn, "INSERT INTO authorization_codes (code_sha256, user_id, client_id, redirect_uri, "
             "redirect_uri_provided_explicitly, code_challenge, scopes, expires_at) "
             "VALUES (%s, %s, 'c', 'https://example.test/cb', true, 'ch', ARRAY['mcp'], now() + interval '5 minutes')",
        (uuid.uuid4().hex, uid))
    return {"uid": uid, "email": email, "token_sha": token_sha}


def holding(dsn: str, uid: str) -> dict[str, int]:
    """Rows holding ``uid`` in any ID_COLUMNS column of any table, plus ``users.id``, by
    ``table.column``. Found by walking the schema, not by a list."""
    columns = sql(dsn, "SELECT table_name, column_name FROM information_schema.columns "
                       "WHERE table_schema = 'public' AND column_name = ANY(%s) ORDER BY 1, 2", (list(ID_COLUMNS),))
    assert len(columns) >= 3, columns  # the walk reaches the schema at all
    found: dict[str, int] = {}
    for table, column in [*columns, ("users", "id")]:
        statement = pgsql.SQL("SELECT count(*) FROM {} WHERE {} = %s").format(
            pgsql.Identifier(table), pgsql.Identifier(column))
        count = sql(dsn, statement, (uid,))[0][0]
        if count:
            found[f"{table}.{column}"] = count
    return found


def code_of(user: dict[str, Any]) -> str:
    return auth.deletion_code(user["uid"])


def test_delete_leaves_no_row_of_the_user_and_all_of_the_other(pg_dsn, role_dsn, capsys):
    gone, kept = seed_user(pg_dsn), seed_user(pg_dsn)
    kept_rows = holding(pg_dsn, kept["uid"])
    assert holding(pg_dsn, gone["uid"]) == {
        "authorization_codes.user_id": 1, "connector_tokens.user_id": 1, "familysearch_tokens.user_id": 1,
        "users.id": 1,
    }

    status = user_admin.run_delete(role_dsn, gone["uid"], f"  {code_of(gone).upper()}\n", confirm=True)

    assert status == 0, capsys.readouterr().err
    assert holding(pg_dsn, gone["uid"]) == {}
    assert holding(pg_dsn, kept["uid"]) == kept_rows
    out = capsys.readouterr().out
    assert "Backups taken before now" in out and "new, empty account" in out and code_of(gone) not in out


def test_the_walk_finds_a_table_the_delete_does_not_know(pg_dsn, role_dsn):
    """A later migration's table holding a user id fails the delete's check: the walk is not a list."""
    user = seed_user(pg_dsn)
    sql(pg_dsn, "CREATE TABLE IF NOT EXISTS later_table (user_id text)")
    try:
        sql(pg_dsn, "INSERT INTO later_table (user_id) VALUES (%s)", (user["uid"],))
        assert user_admin.run_delete(role_dsn, user["uid"], code_of(user), confirm=True) == 0
        assert holding(pg_dsn, user["uid"]) == {"later_table.user_id": 1}
    finally:
        sql(pg_dsn, "DROP TABLE later_table")


def snapshot(dsn: str, user: dict[str, Any]) -> tuple:
    blocked = sql(dsn, "SELECT blocked_at, sessions_revoked_at FROM users WHERE id = %s", (user["uid"],))
    return holding(dsn, user["uid"]), blocked


@pytest.mark.parametrize("confirm", [True, False])
def test_a_wrong_code_changes_nothing_and_never_prints_a_code(pg_dsn, role_dsn, capsys, confirm):
    user, other = seed_user(pg_dsn), seed_user(pg_dsn)
    before = snapshot(pg_dsn, user)
    wrong = code_of(other)
    assert user_admin.run_delete(role_dsn, user["uid"], wrong, confirm=confirm) == 1
    assert snapshot(pg_dsn, user) == before
    assert before[1] == [(None, None)]
    printed = capsys.readouterr()
    assert "not the deletion code" in printed.err
    assert wrong not in printed.out + printed.err and code_of(user) not in printed.out + printed.err


def test_without_confirm_it_reports_and_deletes_nothing(pg_dsn, role_dsn, capsys):
    user = seed_user(pg_dsn)
    before = snapshot(pg_dsn, user)
    assert user_admin.run_delete(role_dsn, user["uid"], code_of(user), confirm=False) == 0
    assert snapshot(pg_dsn, user) == before
    out = capsys.readouterr().out
    assert f"account {user['uid']} ({user['email']})" in out
    assert "familysearch_tokens=1" in out and "connector_tokens=1" in out and "authorization_codes=1" in out
    assert "Nothing was deleted" in out and code_of(user) not in out


def test_an_unknown_account_is_refused(pg_dsn, role_dsn, capsys):
    ghost = "usr_" + uuid.uuid4().hex[:12]
    assert user_admin.run_delete(role_dsn, ghost, auth.deletion_code(ghost), confirm=True) == 1
    assert user_admin.run_block(role_dsn, ghost) == 1
    assert capsys.readouterr().err.count(f"no user {ghost}") == 2


def door_row(dsn: str, token_sha: str) -> list[tuple]:
    """``lookupConnectorToken``'s query, read from the engine's source so it cannot drift: the
    function returns null for no row and for a row whose ``blocked_at`` is set."""
    source = DOOR_SOURCE.read_text(encoding="utf-8")
    query = re.search(r"const CONNECTOR_DOOR_SQL = `([^`]*)`", source).group(1).replace("$1", "%s")
    assert "blocked_at" in query and "if (row.blocked_at !== null) return null;" in source
    return sql(dsn, query, (token_sha,))


async def get_account(cookie: str, dsn: str) -> httpx.Response:
    application = create_app(PgStore(dsn))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://t",
                                 cookies={auth.COOKIE_NAME: cookie}) as client:
        return await client.get("/api/account")


async def test_block_refuses_the_cookie_and_the_connector_token(pg_dsn, role_dsn, capsys):
    user = seed_user(pg_dsn)
    signed_in = auth.session_cookie_value(user["uid"], iat=time.time() - 5)
    assert (await get_account(signed_in, role_dsn)).status_code == 200
    door = door_row(pg_dsn, user["token_sha"])
    assert len(door) == 1 and door[0][1] is None

    assert user_admin.run_block(role_dsn, user["uid"]) == 0

    revoked = await get_account(signed_in, role_dsn)
    assert revoked.status_code == 401 and revoked.json() == {"detail": "Session revoked"}
    later = await get_account(auth.session_cookie_value(user["uid"], iat=time.time() + 60), role_dsn)
    assert later.status_code == 403 and later.json() == {"detail": "Account blocked"}, later.text
    door = door_row(pg_dsn, user["token_sha"])
    assert len(door) == 1 and door[0][1] is not None, "the connector door would admit the token"
    assert f"blocked {user['uid']}" in capsys.readouterr().out
