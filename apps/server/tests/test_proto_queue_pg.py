"""U23 D7/D8/D10: holding and releasing a session's messages against REAL Postgres
(docs/plan/familysearch-handoff.md at the old-server tag, U23).

The web tier admitting a message (``PgStore.admit_message``) asks "is a turn running?" and
then acts on the answer, holding the session's queue lock (``grants.QUEUE_LOCK_NS``)
across the check and the act, so two admits on one session cannot both start a turn. No
fake proves anything about an advisory lock, so the interleaving runs here: a test-only
proxy over a real connection pauses one admit between its check and its insert, the other
runs into the window, and the pause ends when the other has finished or is seen waiting on
the queue lock in ``pg_locks`` -- never inferred from a sleep.

Without the DSN the module skips -- except under ``CI``, where it fails, so the job cannot
pass by skipping. ``make proto-grants-test`` runs it against the compose Postgres.
"""

from __future__ import annotations

import asyncio
import json
import sys
import time

import psycopg
import pytest

from proto import grants
from tests._proto_pg import PROTO, AsyncPausingConn, database, session, sql, turn

sys.path.insert(0, str(PROTO))

import web.app as web_app  # noqa: E402
from web.app import PgStore  # noqa: E402

WAIT_S = 10.0


@pytest.fixture(scope="module")
def pg_dsn():
    with database(prefix="u23_") as dsn:
        yield dsn


def running(dsn: str, sid: str) -> list[str]:
    """The texts of the session's open turns that are not held: started, or about to be."""
    rows = sql(dsn, "SELECT message->>'text' FROM turns WHERE session_id = %s AND completed_at IS NULL "
                    "AND outcome IS NULL ORDER BY enqueued_at", (sid,))
    return [r[0] for r in rows]


def held(dsn: str, sid: str) -> list[str]:
    rows = sql(dsn, "SELECT message->>'text' FROM turns WHERE session_id = %s AND completed_at IS NULL "
                    "AND outcome = 'queued' ORDER BY enqueued_at", (sid,))
    return [r[0] for r in rows]


def web_sends(admitted: tuple) -> list[str]:
    """What post_message enqueues for an ``admit_message`` result."""
    new, was_held, rescued = admitted
    return [str(rescued["text"])] if was_held and rescued else [] if was_held else [str(new.body["text"])]


async def queue_lock_waiter(dsn: str) -> bool:
    rows = await asyncio.to_thread(
        sql, dsn, "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted "
                  "AND classid::int8 = %s AND database = (SELECT oid FROM pg_database "
                  "WHERE datname = current_database())", (grants.QUEUE_LOCK_NS,))
    return bool(rows[0][0])


async def settle(dsn: str, other: asyncio.Future) -> None:
    """Until ``other`` has finished or waits on a queue lock; fail at the deadline."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + WAIT_S
    while loop.time() < deadline:
        if other.done() or await queue_lock_waiter(dsn):
            return
        await asyncio.sleep(0.05)
    raise AssertionError("the other tier neither finished nor waited on the queue lock")


# ── pausing proxies over real connections ──────────────────────────────────────────


def pausing_store(dsn: str, marker: str, pause) -> PgStore:
    store = PgStore(dsn)
    real = store._connect

    async def connect():
        return AsyncPausingConn(await real(), marker, pause)

    store._connect = connect  # type: ignore[method-assign]
    return store


# ── D8: the interleavings ──────────────────────────────────────────────────────────


async def test_two_messages_on_an_idle_session_start_one_turn(pg_dsn):
    """Two tabs, or a double-click: each saw no turn running and both went out."""
    row = session(pg_dsn)
    checked, go = asyncio.Event(), asyncio.Event()

    async def pause():
        checked.set()
        await asyncio.wait_for(go.wait(), WAIT_S)

    first = asyncio.ensure_future(pausing_store(pg_dsn, "INSERT INTO turns", pause).admit_message(row, "one"))
    try:
        await asyncio.wait_for(checked.wait(), WAIT_S)
        second = asyncio.ensure_future(PgStore(pg_dsn).admit_message(row, "two"))
        await settle(pg_dsn, second)
    finally:
        go.set()
    started = web_sends(await first) + web_sends(await second)
    assert started == ["one"], f"one turn starts on the session, not {started}"
    assert running(pg_dsn, row.session_id) == ["one"] and held(pg_dsn, row.session_id) == ["two"]


# ── D7 ─────────────────────────────────────────────────────────────────────────────


async def test_a_message_posted_while_an_older_one_waits_is_held_and_the_older_one_runs(pg_dsn):
    """B is held with no turn running (its release never came). C used to go straight
    out and overtake it; now C is held and B is rescued."""
    row = session(pg_dsn, held=("B",))
    new, was_held, rescued = await PgStore(pg_dsn).admit_message(row, "C")
    assert was_held and rescued is not None and rescued["text"] == "B"
    assert running(pg_dsn, row.session_id) == ["B"] and held(pg_dsn, row.session_id) == ["C"]


async def test_a_message_posted_behind_a_running_turn_and_a_held_one_waits(pg_dsn):
    row = session(pg_dsn, running=True, held=("B",))
    _, was_held, rescued = await PgStore(pg_dsn).admit_message(row, "C")
    assert was_held and rescued is None
    assert running(pg_dsn, row.session_id) == ["running"] and held(pg_dsn, row.session_id) == ["B", "C"]


async def test_a_message_on_an_idle_session_goes_out_and_clears_stop(pg_dsn):
    row = session(pg_dsn)
    sql(pg_dsn, "UPDATE sessions SET stop_requested_at = now() WHERE session_id = %s", (row.session_id,))
    new, was_held, rescued = await PgStore(pg_dsn).admit_message(row, "go")
    assert not was_held and rescued is None and running(pg_dsn, row.session_id) == ["go"]
    assert sql(pg_dsn, "SELECT stop_requested_at FROM sessions WHERE session_id = %s", (row.session_id,)) == [(None,)]


# ── the queue lock's wait is bounded ───────────────────────────────────────────────


def holding_queue_lock(dsn: str, session_id: str) -> psycopg.Connection:
    """A connection in an open transaction holding the session's queue lock, as a tier
    whose host vanished mid-admit leaves it until keepalive ends its backend."""
    conn = psycopg.connect(dsn)
    conn.execute(grants.QUEUE_LOCK_SQL, (grants.QUEUE_LOCK_NS, session_id))
    return conn


async def test_an_admit_behind_a_stuck_queue_lock_gives_up(pg_dsn, monkeypatch):
    monkeypatch.setattr(web_app.grants, "QUEUE_LOCK_TIMEOUT_S", 0.2)
    row = session(pg_dsn, held=("B",))
    holder = holding_queue_lock(pg_dsn, row.session_id)
    try:
        started = time.monotonic()
        with pytest.raises(psycopg.errors.LockNotAvailable):
            await asyncio.wait_for(PgStore(pg_dsn).admit_message(row, "C"), WAIT_S)
        assert time.monotonic() - started < 2
    finally:
        holder.close()
    assert held(pg_dsn, row.session_id) == ["B"], "the admit rolled back whole"


async def test_a_rescued_message_whose_send_failed_is_held_again_unless_it_was_received(pg_dsn):
    """The web tier's failed rescue send (U23): B goes back to held while no worker has
    received it; once one has (a send that landed after its timeout), it stays running."""
    row = session(pg_dsn, held=("B",))
    store = PgStore(pg_dsn)
    _, _, rescued = await store.admit_message(row, "C")
    assert await store.put_back_held(rescued["turn_id"]) is True
    assert held(pg_dsn, row.session_id) == ["B", "C"] and running(pg_dsn, row.session_id) == []
    _, _, again = await store.admit_message(row, "D")
    assert again["turn_id"] == rescued["turn_id"], "the retry rescues the older message first"
    sql(pg_dsn, "UPDATE turns SET receive_count = 1 WHERE turn_id = %s", (again["turn_id"],))
    assert await store.put_back_held(again["turn_id"]) is False
    assert running(pg_dsn, row.session_id) == ["B"]


# ── #4791: no host reply ───────────────────────────────────────────────────────────


def test_020_closes_a_held_host_reply_and_leaves_the_researcher_s_own(pg_dsn):
    """A reply the retired chain queued would otherwise be released ahead of the
    researcher's next message, since the claim no longer tells the two apart."""
    row = session(pg_dsn, held=("C",))
    auto = turn(pg_dsn, row.session_id, row.project_id, "Keep going.", outcome="queued")
    sql(pg_dsn, "UPDATE turns SET message = message || %s::jsonb WHERE turn_id = %s",
        (json.dumps({"auto": True}), auto))
    sql(pg_dsn, (PROTO / "sql" / "020_retire_auto_reply.sql").read_text(encoding="utf-8"))
    assert held(pg_dsn, row.session_id) == ["C"]
    assert sql(pg_dsn, "SELECT outcome, completed_at IS NOT NULL FROM turns WHERE turn_id = %s",
               (auto,))[0] == ("superseded", True)
    assert sql(pg_dsn, "SELECT count(*) FROM information_schema.columns "
                       "WHERE table_name = 'sessions' AND column_name = 'auto_reply'")[0][0] == 0
    assert sql(pg_dsn, "SELECT count(*) FROM pg_indexes WHERE indexname = 'turns_session_step_idx'")[0][0] == 0
