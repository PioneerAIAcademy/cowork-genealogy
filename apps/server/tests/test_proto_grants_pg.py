"""U3: the grant locks against REAL Postgres (docs/plan/familysearch-handoff.md at the old-server tag, U3; list 3
step 19).

The lock semantics are the whole point -- a shared attempt lock that a refresher can only
win exclusively by a try, a write lock the sign-in callback waits on -- and no fake proves
anything about ``pg_try_advisory_lock`` (issue #2887's lesson, with SQLite). So these run
the real ``PgStore.refresh_grant`` / ``store_grant`` / ``due_grant_users`` on a database of
their own (``_proto_pg.database``), created per module from ``PROTO_TEST_PG_DSN``, migrated,
and dropped ``WITH (FORCE)`` at teardown. The FamilySearch call is a fake that records its
calls and can be held mid-flight on an ``asyncio.Event``. A wait is seen as
an ungranted advisory row in ``pg_locks``, never inferred from a sleep.

Without the DSN the module skips -- except under ``CI``, where it fails, so the job cannot
pass by skipping. ``make proto-grants-test`` runs it against the compose Postgres.
"""

from __future__ import annotations

import asyncio
import sys
import uuid
from datetime import datetime, timedelta, timezone

import psycopg
import pytest

from proto import grants, migrate
from tests._proto_pg import PROTO, database, sql, ungranted_advisory

sys.path.insert(0, str(PROTO))

from web import auth  # noqa: E402
from web.app import PgStore  # noqa: E402

KEY = "u3-test-grant-key"


@pytest.fixture(scope="module")
def pg_dsn():
    with database(prefix="u3_") as dsn:
        yield dsn


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", KEY)


def patron(dsn: str, *, age_s: float = 4000, refresh: str | None = "refresh-0", access: str = "access-0",
           open_turn: bool = True, pending: bool = False, refused: str | None = None,
           projects: int = 1) -> tuple[str, list[str]]:
    """A patron with a grant whose session is ``age_s`` old, owning ``projects`` projects
    (the first with an open turn when ``open_turn``). ``(user_id, project_ids)``."""
    user_id = "usr_" + uuid.uuid4().hex[:10]
    sql(dsn, "INSERT INTO users (id, email) VALUES (%s, %s)", (user_id, f"{user_id}@example.org"))
    sql(dsn, "INSERT INTO familysearch_tokens (user_id, access_token_enc, refresh_token_enc, expires_at, "
             "granted_at, session_started_at, refresh_started_at, refresh_refused_at, refresh_refused_reason) "
             "VALUES (%s, %s, %s, now(), now() - make_interval(secs => %s), now() - make_interval(secs => %s), "
             "CASE WHEN %s THEN now() END, CASE WHEN %s::text IS NOT NULL THEN now() END, %s)",
        (user_id, grants.encrypt(access, KEY), grants.encrypt(refresh, KEY) if refresh else None,
         age_s, age_s, pending, refused, refused))
    project_ids = []
    for i in range(projects):
        project_id = f"proj_{user_id}_{i}"
        sql(dsn, "INSERT INTO projects (project_id, owner_id) VALUES (%s, %s)", (project_id, user_id))
        project_ids.append(project_id)
    if open_turn:
        sql(dsn, "INSERT INTO turns (turn_id, session_id, project_id, message) VALUES (%s, %s, %s, '{}'::jsonb)",
            ("turn_" + uuid.uuid4().hex[:10], "sess_" + uuid.uuid4().hex[:10], project_ids[0]))
    return user_id, project_ids


def grant_row(dsn: str, user_id: str) -> dict:
    [row] = sql(dsn, "SELECT access_token_enc, session_started_at, refresh_started_at, refresh_refused_at, "
                     "refresh_refused_reason FROM familysearch_tokens WHERE user_id = %s", (user_id,))
    return {"access": grants.decrypt(row[0], KEY), "session_started_at": row[1], "marker": row[2],
            "refused_at": row[3], "reason": row[4]}


class FakeRefresh:
    """The FamilySearch refresh: records each call, optionally held on ``gate``."""

    def __init__(self, result: grants.RefreshResult | None = None, gate: asyncio.Event | None = None) -> None:
        self.result, self.gate = result, gate
        self.calls: list[str] = []
        self.started = asyncio.Event()

    async def __call__(self, refresh_token: str) -> grants.RefreshResult:
        self.calls.append(refresh_token)
        self.started.set()
        if self.gate is not None:
            await self.gate.wait()
        n = len(self.calls)
        return self.result or grants.RefreshResult("ok", f"access-{n}", f"refresh-{n}")


async def refresh(dsn: str, user_id: str, fake: FakeRefresh, *, refresh_age_s: float = 3600) -> str:
    return await PgStore(dsn).refresh_grant(user_id, refresh=fake, refresh_age_s=refresh_age_s)


# ── the schema ───────────────────────────────────────────────────────────────────


def test_a_baseline_run_backfills_session_start_from_granted_at():
    """A U2-era row (008, no session column, no ledger: what every pre-U9 start left) gets
    its session start from granted_at -- exact, since before 009 only a sign-in wrote a row.
    An unledgered database re-runs every file once, so the run applies all of them, and a
    second run changes nothing."""
    with database(apply=False, prefix="u3_") as dsn:
        files = migrate.load()
        names = [m.name for m in files]
        # Derived: a branch that adds a migration changes the last name, and these
        # `_pg` tests are skipped without Postgres, so a literal here goes stale
        # silently and only CI says so.
        expected_last = sorted(q.name for q in migrate.SQL_DIR.glob("*.sql"))[-1]
        assert names[-1] == expected_last
        with psycopg.connect(dsn, autocommit=True) as conn:
            for m in files[:names.index("009_grant_session.sql")]:
                conn.execute(m.text)
            granted = datetime(2026, 9, 29, 12, 0, tzinfo=timezone.utc)
            conn.execute("INSERT INTO users (id, email) VALUES ('usr_u2', 'u2@example.org')")
            conn.execute("INSERT INTO familysearch_tokens (user_id, access_token_enc, refresh_token_enc, expires_at, "
                         "granted_at) VALUES ('usr_u2', 'gAAAAA-a', 'gAAAAA-r', %s, %s)",
                         (granted + timedelta(hours=8), granted))
        assert migrate.migrate(dsn) == names
        assert migrate.migrate(dsn) == []
        [(started, marker, refused)] = sql(dsn, "SELECT session_started_at, refresh_started_at, refresh_refused_at "
                                                "FROM familysearch_tokens WHERE user_id = 'usr_u2'")
        assert started == granted and marker is None and refused is None


# ── the interleavings ────────────────────────────────────────────────────────────


async def test_two_refreshers_refresh_once(pg_dsn):
    """I5: two web instances. The second fails the write try while the first runs, and once
    it is done the re-check on the locked row says not_due. One FamilySearch call."""
    user_id, _ = patron(pg_dsn)
    gate = asyncio.Event()
    fake = FakeRefresh(gate=gate)
    first = asyncio.create_task(refresh(pg_dsn, user_id, fake))
    await fake.started.wait()
    assert await refresh(pg_dsn, user_id, fake) == "skipped_busy"
    gate.set()
    assert await first == "refreshed"
    assert await refresh(pg_dsn, user_id, fake) == "not_due"
    assert len(fake.calls) == 1


async def test_sign_in_mid_refresh_waits_and_its_grant_wins(pg_dsn):
    """I6a: the callback's grant rewrite takes the same write lock, so it waits for the
    refresher and lands after it -- the patron's fresh sign-in is the grant that stays."""
    user_id, _ = patron(pg_dsn)
    gate = asyncio.Event()
    fake = FakeRefresh(gate=gate)
    refreshing = asyncio.create_task(refresh(pg_dsn, user_id, fake))
    await fake.started.wait()
    signing_in = asyncio.create_task(PgStore(pg_dsn).store_grant(
        user_id, auth.encrypt("signin-access"), auth.encrypt("signin-refresh"),
        datetime.now(timezone.utc) + timedelta(hours=8)))
    await ungranted_advisory(pg_dsn)
    assert not signing_in.done()
    gate.set()
    assert await refreshing == "refreshed"
    await signing_in
    row = grant_row(pg_dsn, user_id)
    assert row["access"] == "signin-access" and row["marker"] is None and row["refused_at"] is None


async def test_an_ambiguous_refresh_keeps_its_marker_until_resolved(pg_dsn):
    """I9: a refresh that may have reached FamilySearch (a deadline, or the web process dying
    between the call and the write) may have revoked the stored token, so the marker stays;
    the loop still sees it as due and resolves it."""
    user_id, _ = patron(pg_dsn)
    assert await refresh(pg_dsn, user_id, FakeRefresh(grants.RefreshResult("ambiguous", reason="deadline"))) \
        == "ambiguous"
    assert grant_row(pg_dsn, user_id)["marker"] is not None
    assert user_id in [u for u, _ in await PgStore(pg_dsn).due_grant_users(10**9)], "a marked grant is due at any age"
    assert await refresh(pg_dsn, user_id, FakeRefresh(), refresh_age_s=10**9) == "refreshed"
    row = grant_row(pg_dsn, user_id)
    assert row["marker"] is None and row["access"] == "access-1"
    # The web process dying between the call and transaction 2 leaves the same marker. A
    # later refresh FamilySearch never received (not_sent: a 429, a refused connection)
    # proves nothing about the EARLIER one, which may have revoked access-1: the marker
    # stays until a refresh settles it.
    sql(pg_dsn, grants.MARK_REFRESH_SQL, (user_id,))
    for reason in ("http_429", "ConnectError", "client_config"):
        assert await refresh(pg_dsn, user_id, FakeRefresh(grants.RefreshResult("not_sent", reason=reason)),
                             refresh_age_s=10**9) == "not_sent"
        assert grant_row(pg_dsn, user_id)["marker"] is not None, f"a not_sent ({reason}) cleared an inherited marker"
    settled = FakeRefresh(grants.RefreshResult("ok", "access-2", "refresh-2"))
    assert await refresh(pg_dsn, user_id, settled, refresh_age_s=10**9) == "refreshed"
    assert grant_row(pg_dsn, user_id)["access"] == "access-2"
    # A not_sent of a refresh that set the marker itself clears it: the stored token was
    # never put at risk.
    assert grant_row(pg_dsn, user_id)["marker"] is None
    assert await refresh(pg_dsn, user_id, FakeRefresh(grants.RefreshResult("not_sent")), refresh_age_s=0) \
        == "not_sent"
    assert grant_row(pg_dsn, user_id)["marker"] is None
    assert grant_row(pg_dsn, user_id)["access"] == "access-2"


async def test_a_refused_refresh_is_recorded_and_never_retried(pg_dsn):
    user_id, _ = patron(pg_dsn)
    assert await refresh(pg_dsn, user_id, FakeRefresh(grants.RefreshResult("refused", reason="invalid_grant"))) \
        == "refused"
    row = grant_row(pg_dsn, user_id)
    assert row["refused_at"] is not None and row["reason"] == "invalid_grant" and row["marker"] is None
    assert user_id not in [u for u, _ in await PgStore(pg_dsn).due_grant_users(0)], "never retried"
    # A refresh token written under another key is undecryptable: refused, never sent.
    other, _ = patron(pg_dsn)
    sql(pg_dsn, "UPDATE familysearch_tokens SET refresh_token_enc = %s WHERE user_id = %s",
        (grants.encrypt("r", "another key"), other))
    fake = FakeRefresh()
    assert await refresh(pg_dsn, other, fake) == "refused" and fake.calls == []
    assert grant_row(pg_dsn, other)["reason"] == "undecryptable"
    # A sign-in clears the refusal.
    await PgStore(pg_dsn).store_grant(user_id, auth.encrypt("signin"), auth.encrypt("r2"), datetime.now(timezone.utc))
    assert grant_row(pg_dsn, user_id)["refused_at"] is None


async def test_due_query_selects_only_patrons_with_open_turns(pg_dsn):
    """The loop's candidates: renewable, not refused, old enough or marked, and owning an open
    turn (held rows included). Oldest first."""
    store = PgStore(pg_dsn)
    due_old, _ = patron(pg_dsn, age_s=90000)
    due, _ = patron(pg_dsn, age_s=5000)
    marked_young, _ = patron(pg_dsn, age_s=10, pending=True)
    idle, (idle_project,) = patron(pg_dsn, age_s=5000, open_turn=False)
    sql(pg_dsn, "INSERT INTO turns (turn_id, session_id, project_id, message, completed_at) "
                "VALUES (%s, 's', %s, '{}'::jsonb, now())", ("turn_done_" + idle, idle_project))
    young, _ = patron(pg_dsn, age_s=10)
    no_refresh, _ = patron(pg_dsn, age_s=5000, refresh=None)
    refused, _ = patron(pg_dsn, age_s=5000, refused="invalid_grant")
    mine = {due_old, due, marked_young, idle, young, no_refresh, refused}
    got = [u for u, _ in await store.due_grant_users(3600) if u in mine]
    assert got == [due_old, due, marked_young]
    ages = dict(await store.due_grant_users(3600))
    assert 89990 < ages[due_old] < 90100
