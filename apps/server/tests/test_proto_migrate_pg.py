"""U9: the migrations runner against REAL Postgres (apps/server/proto/migrate.py; PLAN.md section 3).

The runner's guarantees are Postgres's to keep -- an advisory lock that serialises
runners, ``SET LOCAL`` that ends with the transaction, DDL that queues behind live
readers -- so no fake proves them. Each test gets a database of its own from
``_proto_pg.database`` (created from ``PROTO_TEST_PG_DSN``, dropped ``WITH (FORCE)``);
a wait is seen in ``pg_stat_activity`` / ``pg_locks``, never inferred from a sleep. The
service half drives the real web lifespan (``PgStore.verify_schema``): the tier reads the
ledger and never runs DDL.

Without the DSN the module skips -- except under ``CI``, where it fails.
``make proto-grants-test`` runs it against the compose Postgres.
"""

from __future__ import annotations

import asyncio
import contextlib
import shutil
import sys
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import psycopg
import pytest

from proto import migrate
from tests._proto_pg import PROTO, database, dml_role, require_base_dsn, sql

sys.path.insert(0, str(PROTO))

from tests.test_proto_web import AUTH_ENV  # noqa: E402
from web import app  # noqa: E402
from web.app import PgStore, ReadyCheckError, create_app  # noqa: E402

FILES = migrate.load()
NAMES = [m.name for m in FILES]
#: DERIVED, not hardcoded: this is the LAST file on disk, and a branch that adds a
#: migration has moved it three times (008, 010, 012) before CI said so -- these `_pg`
#: tests are skipped locally without Postgres, so a stale literal here passes every
#: local run and only CI ever notices.
#: From the DIRECTORY, not from NAMES: deriving it from the loader would make
#: `NAMES[-1] == LATEST` vacuous. This way the assertion still cross-checks the loader
#: against what is actually shipped.
LATEST = sorted(q.name for q in migrate.SQL_DIR.glob("*.sql"))[-1]
# Synthetic files numbered past LATEST, so they stay newer than every shipped one.
NEXT = f"{int(LATEST[:3]) + 1:03d}"
AFTER = f"{int(LATEST[:3]) + 2:03d}"
RACE_SQLSTATES = {"23505", "42P07", "42710", "XX000"}
#: The file that drops the earlier beta's tables, columns and function.
DROP_FILE = "021_drop_earlier_beta.sql"
BEFORE_DROP = NAMES[:NAMES.index(DROP_FILE)]
EARLIER_BETA_TABLES = ("tool_calls", "session_activity", "session_seq", "session_events", "turns", "session_entries",
                       "sessions", "staging", "blobs", "documents", "projects", "allowed_emails")


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    require_base_dsn()
    for name in (*AUTH_ENV, "MIGRATE_PG_DSN"):
        monkeypatch.delenv(name, raising=False)


def raw_apply(dsn: str, names: list[str]) -> None:
    """What every pre-U9 start did: run the files, record nothing."""
    by_name = {m.name: m for m in FILES}
    with psycopg.connect(dsn, autocommit=True) as conn:
        for name in names:
            conn.execute(by_name[name].text)


def ledger(dsn: str) -> dict[str, str]:
    return dict(sql(dsn, "SELECT name, sha256 FROM schema_migrations"))


def ledger_rows(dsn: str) -> list[tuple]:
    return sql(dsn, "SELECT name, sha256, applied_at FROM schema_migrations ORDER BY name")


def columns(dsn: str, table: str) -> set[str]:
    return {r[0] for r in sql(dsn, "SELECT column_name FROM information_schema.columns WHERE table_name = %s",
                              (table,))}


def exists(dsn: str, relation: str) -> bool:
    return sql(dsn, "SELECT to_regclass(%s) IS NOT NULL", (relation,))[0][0]


def sql_dir(tmp_path: Path, extra: dict[str, str] | None = None, *, edit: dict[str, str] | None = None) -> Path:
    """A copy of the shipped files plus ``extra``; ``edit`` replaces a file's text."""
    out = tmp_path / "sql"
    shutil.copytree(migrate.SQL_DIR, out)
    for name, text in {**(extra or {}), **(edit or {})}.items():
        (out / name).write_text(text, encoding="utf-8")
    return out


def text_of(name: str) -> str:
    return next(m.text for m in FILES if m.name == name)


@contextlib.asynccontextmanager
async def web_tier(monkeypatch, dsn: str, files: Path | None = None):
    """The real web lifespan on ``dsn`` (``files``: the sql dir its schema step verifies)."""
    monkeypatch.setenv("PG_DSN", dsn)
    if files is not None:
        class Store(PgStore):
            async def verify_schema(self, sql_dir: Path = files) -> list[str]:
                return await PgStore.verify_schema(self, sql_dir=sql_dir)

        monkeypatch.setattr(app, "PgStore", Store)
    application = create_app()
    async with application.router.lifespan_context(application):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://t") as client:
            yield application, client


async def health(client: httpx.AsyncClient) -> tuple[int, dict[str, Any]]:
    r = await client.get("/api/health")
    return r.status_code, r.json()


def run_threads(n: int, target) -> list[Any]:
    """``target()`` on ``n`` threads released together; each result or exception, in order."""
    barrier = threading.Barrier(n)
    out: list[Any] = [None] * n

    def one(i: int) -> None:
        barrier.wait()
        try:
            out[i] = target()
        except BaseException as exc:  # noqa: BLE001 - the test inspects it
            out[i] = exc

    threads = [threading.Thread(target=one, args=(i,)) for i in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert not any(t.is_alive() for t in threads), "a runner hung"
    return out


def schema_of(dsn: str) -> dict[str, list[tuple]]:
    """Every relation, column, constraint and function in ``public``."""
    return {
        "relations": sql(dsn, "SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                              "WHERE n.nspname = 'public' ORDER BY 1"),
        "columns": sql(dsn, "SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns "
                            "WHERE table_schema = 'public' ORDER BY 1, 2"),
        "constraints": sql(dsn, "SELECT conrelid::regclass::text, conname, contype FROM pg_constraint c "
                                "JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' ORDER BY 1, 2"),
        "functions": sql(dsn, "SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n "
                              "ON n.oid = p.pronamespace WHERE n.nspname = 'public' ORDER BY 1"),
    }


def assert_only_accounts_remain(dsn: str) -> None:
    """The latest schema: the web tier's tables and the ledger, and nothing of the earlier beta."""
    tables = {name for name, kind in schema_of(dsn)["relations"] if kind == "r"}
    assert tables == {*app.WEB_TABLES, "schema_migrations"}, tables
    assert not any(exists(dsn, t) for t in EARLIER_BETA_TABLES)
    assert sql(dsn, "SELECT to_regprocedure('next_session_seq(text)') IS NULL") == [(True,)]
    assert "openrouter_key_enc" not in columns(dsn, "users")
    assert columns(dsn, "familysearch_tokens") == {"user_id", "access_token_enc", "expires_at", "granted_at",
                                                   "updated_at"}, "no refresh token or refresher column"


def seed_accounts(dsn: str) -> None:
    """A user with a FamilySearch token and a connector token: what the earlier beta's
    database holds that the latest one keeps."""
    sql(dsn, "INSERT INTO users (id, email, familysearch_id) VALUES ('usr_u9', 'u9@example.org', 'FS-U9')")
    sql(dsn, "INSERT INTO familysearch_tokens (user_id, access_token_enc, expires_at, granted_at) "
             "VALUES ('usr_u9', 'gAAAAA-access', now() + interval '1 hour', now())")
    sql(dsn, "INSERT INTO connector_tokens (token_sha256, user_id, client_id, scopes, expires_at) "
             "VALUES (%s, 'usr_u9', 'client', %s, now() + interval '30 days')", ("e" * 64, ["genealogy"]))


def assert_accounts_kept(dsn: str) -> None:
    assert sql(dsn, "SELECT id, email, familysearch_id FROM users") == [("usr_u9", "u9@example.org", "FS-U9")]
    assert sql(dsn, "SELECT user_id, access_token_enc FROM familysearch_tokens") == [("usr_u9", "gAAAAA-access")]
    assert sql(dsn, "SELECT token_sha256, user_id FROM connector_tokens") == [("e" * 64, "usr_u9")]


def wait_for(predicate, timeout_s: float = 5.0, what: str = "the condition") -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError(f"{what} did not hold within {timeout_s}s")


# ── the levels ───────────────────────────────────────────────────────────────────


def test_an_empty_database_reaches_the_latest_file(monkeypatch, capsys):
    with database(apply=False) as dsn:
        assert migrate.migrate(dsn) == NAMES
        assert NAMES == sorted(NAMES) and NAMES[-1] == LATEST
        assert ledger(dsn) == {m.name: migrate.digest(m.text) for m in FILES}
        assert sql(dsn, app.READY_SQL, (list(app.WEB_TABLES),)) == []
        assert_only_accounts_remain(dsn)
        assert migrate.migrate(dsn) == [], "a current database applies nothing"
        monkeypatch.setenv("MIGRATE_PG_DSN", dsn)
        assert migrate.main(["--status"]) == 0
        assert migrate.main([]) == 0
        assert capsys.readouterr().out.splitlines()[-1] == "ev=migrate applied=[] ahead=[]"
        assert asyncio.run(PgStore(dsn).verify_schema()) == NAMES


def test_a_005_database_with_live_rows_reaches_the_latest_file():
    with database(apply=False) as dsn:
        raw_apply(dsn, NAMES[:5])
        assert not exists(dsn, "users")
        sql(dsn, "INSERT INTO projects (project_id) VALUES ('proj_u9')")
        sql(dsn, "INSERT INTO sessions (session_id, project_id) VALUES ('sess_u9', 'proj_u9')")
        sql(dsn, "INSERT INTO turns (turn_id, session_id, project_id, message) VALUES "
                 "('turn_u9', 'sess_u9', 'proj_u9', '{}'::jsonb)")
        sql(dsn, "INSERT INTO session_entries (session_id, entry) VALUES ('sess_u9', '{\"n\": 1}'), "
                 "('sess_u9', '{\"n\": 2}')")
        # A pre-U9 start applied every file it shipped, recording nothing; accounts came later.
        raw_apply(dsn, BEFORE_DROP[5:])
        sql(dsn, "UPDATE projects SET owner_id = NULL")
        seed_accounts(dsn)
        sql(dsn, "UPDATE familysearch_tokens SET refresh_token_enc = 'gAAAAA-refresh', session_started_at = now()")
        assert migrate.migrate(dsn) == NAMES, "an unledgered database re-runs every file once"
        assert sorted(ledger(dsn)) == NAMES
        assert_only_accounts_remain(dsn)
        assert_accounts_kept(dsn)


def test_an_unledgered_database_missing_a_files_work_is_repaired_not_just_recorded():
    with database(apply=False) as dsn:
        raw_apply(dsn, NAMES)
        sql(dsn, "ALTER TABLE users DROP COLUMN terms_accepted_at")
        sql(dsn, "DROP INDEX signin_states_created_at_idx")
        assert migrate.migrate(dsn) == NAMES
        assert "terms_accepted_at" in columns(dsn, "users") and exists(dsn, "signin_states_created_at_idx")


def test_the_drop_is_idempotent_and_keeps_every_account():
    """021 run again, on a database it already ran on, finds nothing to drop: the same schema,
    the same rows. A second run is what a ledger lost to a restore would do."""
    with database() as dsn:
        seed_accounts(dsn)
        before = schema_of(dsn)
        raw_apply(dsn, [DROP_FILE])
        raw_apply(dsn, [DROP_FILE])
        assert schema_of(dsn) == before
        assert_only_accounts_remain(dsn)
        assert_accounts_kept(dsn)


def test_a_second_user_with_the_same_familysearch_id_is_refused():
    """S1 keys beta users by FamilySearch id; NULL ids still allow dev-login users."""
    with database(apply=False) as dsn:
        migrate.migrate(dsn)
        sql(dsn, "INSERT INTO users (id, email, familysearch_id) VALUES ('u1', 'one@example.org', 'fs1')")
        with pytest.raises(psycopg.errors.UniqueViolation):
            sql(dsn, "INSERT INTO users (id, email, familysearch_id) VALUES ('u2', 'two@example.org', 'fs1')")
        sql(dsn, "INSERT INTO users (id, email, familysearch_id) VALUES "
                 "('dev1', 'dev1@example.org', NULL), ('dev2', 'dev2@example.org', NULL)")
        assert sql(dsn, "SELECT id FROM users WHERE familysearch_id IS NULL ORDER BY id") == [("dev1",), ("dev2",)]


def test_deleting_a_user_removes_their_codes_and_tokens():
    """S1's codes and connector tokens cascade with their user and leave another user's rows."""
    with database(apply=False) as dsn:
        migrate.migrate(dsn)
        sql(dsn, "INSERT INTO users (id, email) VALUES ('u1', 'one@example.org'), ('u2', 'two@example.org')")
        for user_id, token_hash, code_hash in (("u1", "a" * 64, "b" * 64), ("u2", "c" * 64, "d" * 64)):
            sql(dsn, "INSERT INTO connector_tokens (token_sha256, user_id, client_id, scopes, expires_at) "
                     "VALUES (%s, %s, 'client', %s, now() + interval '1 hour')",
                (token_hash, user_id, ["read"]))
            sql(dsn, "INSERT INTO authorization_codes (code_sha256, user_id, client_id, redirect_uri, "
                     "redirect_uri_provided_explicitly, code_challenge, scopes, expires_at) "
                     "VALUES (%s, %s, 'client', 'https://example.org/callback', true, 'challenge', %s, "
                     "now() + interval '5 minutes')", (code_hash, user_id, ["read"]))
        assert sql(dsn, "SELECT user_id FROM connector_tokens ORDER BY user_id") == [("u1",), ("u2",)]
        assert sql(dsn, "SELECT user_id FROM authorization_codes ORDER BY user_id") == [("u1",), ("u2",)]
        sql(dsn, "DELETE FROM users WHERE id = 'u1'")
        assert sql(dsn, "SELECT token_sha256, user_id FROM connector_tokens") == [("c" * 64, "u2")]
        assert sql(dsn, "SELECT code_sha256, user_id FROM authorization_codes") == [("d" * 64, "u2")]
        assert sql(dsn, "SELECT id FROM users") == [("u2",)]


# ── the lock ─────────────────────────────────────────────────────────────────────


def _slow_files(tmp_path: Path) -> Path:
    """001 holds its transaction half a second, so runners released together overlap."""
    return sql_dir(tmp_path, edit={"001_schema.sql": text_of("001_schema.sql") + "\nSELECT pg_sleep(0.5);\n"})


def _no_retry(*_a) -> None:
    raise AssertionError("retried")


@pytest.mark.parametrize("isolation", [None, "repeatable read"], ids=["default", "repeatable-read-default"])
def test_concurrent_runners_on_an_empty_database_do_not_race(monkeypatch, tmp_path, isolation):
    """Also under a database whose default isolation is a snapshot one: the runner pins its own
    connection to READ COMMITTED, or the re-check under the lock misses a committed file."""
    files = _slow_files(tmp_path)
    monkeypatch.setattr(migrate, "_sleep", _no_retry)
    with database(apply=False) as dsn:
        if isolation:
            sql(dsn, f"ALTER DATABASE {psycopg.conninfo.conninfo_to_dict(dsn)['dbname']} "
                     f"SET default_transaction_isolation = '{isolation}'")
        # attempts=1: the baseline retry of the race classes would otherwise mask a broken lock.
        results = run_threads(8, lambda: migrate.migrate(dsn, sql_dir=files, attempts=1))
        errors = [r for r in results if isinstance(r, BaseException)]
        assert not errors, errors
        applied = [name for r in results for name in r]
        assert sorted(applied) == NAMES, "every file applied exactly once, by some runner"
        assert sql(dsn, "SELECT count(*), count(DISTINCT name) FROM schema_migrations") == [(len(NAMES), len(NAMES))]


@pytest.mark.parametrize("lock_sql", [
    "SELECT %s, %s",
    "SELECT pg_advisory_xact_lock(%s::int4, (%s + pg_backend_pid())::int4)",
], ids=["no-lock", "a-key-per-runner"])
def test_the_race_harness_races_without_a_shared_lock(monkeypatch, tmp_path, lock_sql):
    """The in-suite break proof of the test above: its guarantee comes from ONE shared key."""
    files = _slow_files(tmp_path)
    monkeypatch.setattr(migrate, "_sleep", _no_retry)
    monkeypatch.setattr(migrate, "LOCK_SQL", lock_sql)
    with database(apply=False) as dsn:
        results = run_threads(8, lambda: migrate.migrate(dsn, sql_dir=files, attempts=1))
        raced = [r for r in results if getattr(r, "sqlstate", None) in RACE_SQLSTATES]
        assert raced, f"no runner raced: {results}"


def test_concurrent_runners_on_an_applied_database_take_the_fast_path(monkeypatch):
    with database() as dsn:
        before = ledger_rows(dsn)
        monkeypatch.setattr(migrate, "LOCK_SQL", "SELECT 1/0, %s, %s")
        results = run_threads(8, lambda: migrate.migrate(dsn))
        assert results == [[]] * 8, results
        assert ledger_rows(dsn) == before, "applied_at unchanged: nothing re-ran"


def _old_style_apply(dsn: str, application_name: str, out: list) -> None:
    """The pre-U9 start-time apply: every file, one transaction."""
    try:
        with psycopg.connect(dsn, connect_timeout=5, application_name=application_name) as conn:
            for m in FILES:
                conn.execute(m.text)
            conn.commit()
        out.append("done")
    except psycopg.Error as exc:
        out.append(exc)


async def test_a_service_start_takes_no_table_lock(monkeypatch):
    with database() as dsn:
        reader = psycopg.connect(dsn)
        reader.execute("SELECT 1 FROM users")  # ACCESS SHARE, held: live traffic
        old_name = "u9-old-apply"
        old: list = []
        thread = None
        try:
            started = time.monotonic()
            async with web_tier(monkeypatch, dsn) as (application, _client):
                assert application.state.startup["schema"] == "ok", application.state.startup
            assert time.monotonic() - started < 5
            # The control: the same reader stalls the pre-U9 all-files apply at its first ALTER TABLE users.
            thread = threading.Thread(target=_old_style_apply, args=(dsn, old_name, old), daemon=True)
            thread.start()
            thread.join(3)
            assert thread.is_alive() and old == [], "the control did not block: the reader holds no lock"
        finally:
            if thread is not None and thread.is_alive():
                sql(dsn, "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE application_name = %s",
                    (old_name,))
                thread.join(10)
            reader.rollback()
            reader.close()


def test_lock_timeout_bounds_a_migration_queued_behind_traffic(monkeypatch, tmp_path):
    monkeypatch.setattr(migrate, "_sleep", _no_retry)
    files = sql_dir(tmp_path, {f"{NEXT}_probe_column.sql": "ALTER TABLE users ADD COLUMN x int;\n"})
    with database() as dsn:
        reader = psycopg.connect(dsn)
        try:
            reader.execute("SELECT 1 FROM users")
            started = time.monotonic()
            with pytest.raises(psycopg.errors.LockNotAvailable):
                migrate.migrate(dsn, sql_dir=files, lock_timeout_s=0.5, attempts=1)
            assert time.monotonic() - started < 3
            assert f"{NEXT}_probe_column.sql" not in ledger(dsn)
        finally:
            reader.rollback()
            reader.close()
        assert migrate.migrate(dsn, sql_dir=files) == [f"{NEXT}_probe_column.sql"]
        assert "x" in columns(dsn, "users")


def test_a_failing_file_rolls_back_and_keeps_earlier_files(monkeypatch, tmp_path):
    monkeypatch.setattr(migrate, "_sleep", _no_retry)
    broken = "ALTER TABLE users ADD COLUMN u9_probe int; SELECT 1/0;\n"
    with database(apply=False) as dsn:
        with pytest.raises(psycopg.errors.DivisionByZero) as raised:
            migrate.migrate(dsn, sql_dir=sql_dir(tmp_path / "a", {f"{NEXT}_broken.sql": broken}))
        assert raised.value.sqlstate == "22012"
        assert sorted(ledger(dsn)) == NAMES, "the files before the broken one stay applied"
        assert "u9_probe" not in columns(dsn, "users")
        fixed = sql_dir(tmp_path / "b", {f"{NEXT}_broken.sql": "ALTER TABLE users ADD COLUMN u9_probe int;\n"})
        assert migrate.migrate(dsn, sql_dir=fixed) == [f"{NEXT}_broken.sql"]
        assert "u9_probe" in columns(dsn, "users")


# ── refusals ─────────────────────────────────────────────────────────────────────


def test_a_changed_file_is_refused_and_a_comment_edit_is_not(monkeypatch, tmp_path, capsys):
    label = "schema: drift 017_connector_auth.sql"
    original = text_of("017_connector_auth.sql")
    edited = original.replace("client_id     text        NOT NULL", "client_id     varchar     NOT NULL")
    assert edited != original
    with database() as dsn:
        before = ledger_rows(dsn)
        files = sql_dir(tmp_path / "a", edit={"017_connector_auth.sql": edited})
        with pytest.raises(migrate.MigrateRefused) as raised:
            migrate.migrate(dsn, sql_dir=files)
        assert raised.value.label == label
        monkeypatch.setenv("MIGRATE_PG_DSN", dsn)
        monkeypatch.setattr(migrate, "SQL_DIR", files)
        assert migrate.main([]) == 1
        assert migrate.main(["--status"]) == 3
        assert label in capsys.readouterr().err
        assert ledger_rows(dsn) == before, "no ledger row changed"
        assert sql(dsn, "SELECT data_type FROM information_schema.columns WHERE table_name = 'connector_tokens' "
                        "AND column_name = 'client_id'") == [("text",)]
        with pytest.raises(ReadyCheckError) as web:
            asyncio.run(PgStore(dsn).verify_schema(sql_dir=files))
        assert web.value.label == label
        commented = sql_dir(tmp_path / "b", edit={"017_connector_auth.sql": "-- applied once by migrate.py\n" + original})
        assert migrate.migrate(dsn, sql_dir=commented) == []
        assert migrate.verdict(migrate.load(commented), ledger(dsn)).label is None
        assert asyncio.run(PgStore(dsn).verify_schema(sql_dir=commented)) == NAMES


async def test_build_and_schema_versions_in_either_order(monkeypatch):
    with database() as dsn:
        # A newer schema under this build: an old build stays healthy.
        sql(dsn, f"INSERT INTO schema_migrations (name, sha256) VALUES ('{NEXT}_future.sql', 'f')")
        got = migrate.verdict(FILES, ledger(dsn))
        assert got.label is None and got.ahead == [f"{NEXT}_future.sql"]
        assert await asyncio.to_thread(migrate.migrate, dsn) == []
        # A newer build on an older schema: 503 until someone migrates, then 200 with no restart.
        sql(dsn, f"DELETE FROM schema_migrations WHERE name IN ('{NEXT}_future.sql', %s)", (LATEST,))
        monkeypatch.setattr(app, "STARTUP_BACKOFF_FIRST_S", 0.05)
        monkeypatch.setattr(app, "STARTUP_BACKOFF_MAX_S", 0.05)
        async with web_tier(monkeypatch, dsn) as (_application, client):
            status, body = await health(client)
            assert status == 503 and body["checks"]["schema"] == {"ok": False, "error": f"schema: behind {LATEST}"}
            assert await asyncio.to_thread(migrate.migrate, dsn) == [LATEST]
            for _ in range(250):
                status, body = await health(client)
                if status == 200:
                    break
                await asyncio.sleep(0.02)
            assert status == 200 and body["checks"]["schema"] == {"ok": True}, body


async def test_a_lower_prefixed_new_file_is_refused(monkeypatch, tmp_path):
    early = "ALTER TABLE users ADD COLUMN u9_early int;\n"
    with database() as dsn:
        before = ledger_rows(dsn)
        files = sql_dir(tmp_path / "a", {"000_early.sql": early})
        label = "schema: out_of_order 000_early.sql"
        assert migrate.verdict(migrate.load(files), ledger(dsn)).label == label
        with pytest.raises(migrate.MigrateRefused, match=label):
            await asyncio.to_thread(migrate.migrate, dsn, sql_dir=files)
        assert "u9_early" not in columns(dsn, "users") and ledger_rows(dsn) == before
        async with web_tier(monkeypatch, dsn, files) as (_application, client):
            status, body = await health(client)
        assert status == 503 and body["checks"]["schema"] == {"ok": False, "error": label}
        # A file sorting below a row a newer build recorded.
        sql(dsn, f"INSERT INTO schema_migrations (name, sha256) VALUES ('{AFTER}_future.sql', 'f')")
        late = sql_dir(tmp_path / "b", {f"{NEXT}_late.sql": "ALTER TABLE users ADD COLUMN u9_late int;\n"})
        assert migrate.verdict(migrate.load(late), ledger(dsn)).label == f"schema: out_of_order {NEXT}_late.sql"
        with pytest.raises(migrate.MigrateRefused, match=f"out_of_order {NEXT}_late.sql"):
            await asyncio.to_thread(migrate.migrate, dsn, sql_dir=late)
        assert "u9_late" not in columns(dsn, "users")


# ── the services ─────────────────────────────────────────────────────────────────


async def test_the_web_start_runs_no_ddl_and_reports_unmigrated(monkeypatch):
    with database(apply=False) as dsn:
        async with web_tier(monkeypatch, dsn) as (_application, client):
            status, body = await health(client)
        assert not exists(dsn, "users") and not exists(dsn, "schema_migrations")
        assert status == 503 and body["checks"]["schema"] == {"ok": False, "error": "schema: unmigrated"}


async def test_a_dml_only_role_runs_the_services_but_not_the_migration(monkeypatch, tmp_path):
    with database() as dsn, dml_role(dsn) as (role, role_dsn):
        assert sql(dsn, "SELECT has_table_privilege(%s, 'schema_migrations', 'INSERT')", (role,)) == [(False,)]
        [(acl,)] = sql(dsn, "SELECT coalesce(relacl::text, '') FROM pg_class WHERE oid = 'schema_migrations'::regclass")
        assert role not in acl, acl
        async with web_tier(monkeypatch, role_dsn) as (application, client):
            status, body = await health(client)
            assert application.state.startup["schema"] == "ok", application.state.startup
        assert body["checks"]["schema"] == {"ok": True}, body
        assert await asyncio.to_thread(migrate.migrate, role_dsn) == []
        before = ledger_rows(dsn)
        pending = sql_dir(tmp_path, {f"{NEXT}_owner_only.sql": "ALTER TABLE users ADD COLUMN u9_dml int;\n"})
        with pytest.raises(psycopg.errors.InsufficientPrivilege) as raised:
            await asyncio.to_thread(migrate.migrate, role_dsn, sql_dir=pending)
        assert raised.value.sqlstate == "42501"
        assert ledger_rows(dsn) == before and "u9_dml" not in columns(dsn, "users")


# ── the baseline ─────────────────────────────────────────────────────────────────


def test_the_runner_survives_an_old_style_applier_racing_its_baseline(monkeypatch):
    slept: list[float] = []
    monkeypatch.setattr(migrate, "_sleep", slept.append)
    with database(apply=False) as dsn:
        old = psycopg.connect(dsn, application_name="u9-old-style")
        out: dict[str, Any] = {}

        def run() -> None:
            try:
                out["applied"] = migrate.migrate(dsn)
            except BaseException as exc:  # noqa: BLE001 - asserted below
                out["error"] = exc

        try:
            old.execute(text_of("001_schema.sql"))  # a pre-U9 start, mid-apply, uncommitted
            thread = threading.Thread(target=run, daemon=True)
            thread.start()
            wait_for(lambda: sql(dsn, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() "
                                      "AND application_name = %s AND wait_event_type = 'Lock'",
                                 (migrate.APPLICATION_NAME,))[0][0] > 0,
                     what="the runner waiting on the old-style applier")
            old.commit()
            thread.join(60)
        finally:
            old.close()
        assert not thread.is_alive()
        assert "error" not in out, out
        assert out["applied"] == NAMES
        assert len(slept) >= 1, "the runner's 001 hit the race and retried"
        assert sql(dsn, "SELECT count(*), count(DISTINCT name) FROM schema_migrations") == [(len(NAMES), len(NAMES))]


def test_the_runner_leaves_no_session_state():
    with database(apply=False) as dsn:
        c = psycopg.connect(dsn, options="-c statement_timeout=45s -c lock_timeout=7s")
        c.isolation_level = psycopg.IsolationLevel.READ_COMMITTED
        try:
            pid = c.info.backend_pid
            lt0 = c.execute("SHOW lock_timeout").fetchone()[0]
            st0 = c.execute("SHOW statement_timeout").fetchone()[0]
            c.rollback()
            assert (lt0, st0) == ("7s", "45s")
            for expected in (NAMES, []):  # a run, then the fast path
                assert migrate.migrate_on(c) == expected
                assert c.info.transaction_status == psycopg.pq.TransactionStatus.IDLE
                assert sql(dsn, "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND pid = %s",
                           (pid,)) == [(0,)]
                assert c.execute("SHOW lock_timeout").fetchone()[0] == lt0
                assert c.execute("SHOW statement_timeout").fetchone()[0] == st0
                c.rollback()
        finally:
            c.close()


def test_a_baseline_rerun_of_008_adds_no_second_foreign_key():
    """A guard, not a U9 behaviour: if this shows 2, the pre-U9 start-time apply has been
    piling up foreign keys, and the fix (a DROP CONSTRAINT migration) is the lead's call.
    008's key on projects goes with the table at 021; the keys on users that stay are one each."""
    with database(apply=False) as dsn:
        raw_apply(dsn, BEFORE_DROP)
        raw_apply(dsn, BEFORE_DROP)
        assert sql(dsn, "SELECT count(*) FROM pg_constraint WHERE conrelid = 'projects'::regclass "
                        "AND contype = 'f'") == [(1,)]
        migrate.migrate(dsn)
        assert not exists(dsn, "projects")
        assert sql(dsn, "SELECT conrelid::regclass::text, count(*) FROM pg_constraint WHERE confrelid = "
                        "'users'::regclass AND contype = 'f' GROUP BY 1 ORDER BY 1") == [
            ("authorization_codes", 1), ("connector_tokens", 1), ("familysearch_tokens", 1)]
