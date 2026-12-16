"""The web tier on malachi: connector sign-in, the account page and the policy pages.

It keeps accounts and tokens in Postgres and nothing else. Routes:

  GET  /livez                                   200 {ok: true}, touching no store (#3985)
  GET  /api/health                              readiness, 200 or 503 (below)
  GET  /auth/config, POST /auth/dev-login, /auth/logout, GET /auth/familysearch/login,
  GET  /callback   sign-in (web/auth.py), served at FS_REDIRECT_URI's path, /callback by
                   default (#3992)
  GET  /           onboarding signed out, the account signed in (#4001)
  GET  /privacy, /terms (no sign-in), GET /api/account (the id and deletion code) (#3993)
  GET  /.well-known/oauth-authorization-server, GET|POST /authorize, POST /token, GET|POST /connect
                                                Claude's authorization server for the connector
                                                (#3997, web/connector_auth.py; served only with
                                                OAUTH_ISSUER set)

Env: PG_DSN (postgresql://postgres:proto@localhost:5434/proto) or PG_SAS_OBJECT (the SAS
fchDatabase object to read instead, U29; both set refuses to start),
GENEALOGY_MAX_USERS (unset: any FamilySearch account signs in; a positive integer: the user cap),
PG_POOL_MAX_SIZE (unset: one connection per query; a positive integer: a checked pool of that size),
FS_REDIRECT_URI (unset: PUBLIC_URL + /callback; the callback route is served at its path),
GENEALOGY_SIGNIN_CALLS_PER_MINUTE (unset: no sign-in budget; a whole number of at least 2:
the code exchange and identity read share that many calls per sliding minute),
OAUTH_ISSUER (unset: no connector authorization server; set: it must equal PUBLIC_URL, with
FamilySearch sign-in on). Startup verifies the schema -- reads the ledger ``migrate.py``
keeps and compares it with the proto/sql/*.sql this tier ships, running no DDL (U9) -- in
one inline attempt under ``STARTUP_BUDGET_S``; a failure is retried in the background and
never stops the tier listening (U10). ``GET /api/health`` is readiness: 200 or 503, the
same keys either way, plus ``checks`` (``postgres``, ``schema``) whose ``error`` is a
label, never a message.

Run: ``make proto-web``.
"""

from __future__ import annotations

import asyncio
import contextlib
import html
import logging
import os
import re
import secrets
import sys
import time
import uuid
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import urlparse

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from pydantic import BaseModel
from starlette.datastructures import MutableHeaders
from starlette.routing import get_route_path
from starlette.types import ASGIApp, Message, Receive, Scope, Send

HERE = Path(__file__).resolve().parent
PROTO_DIR = HERE.parent
SQL_DIR = PROTO_DIR / "sql"
# grants.py, migrate.py and pg_credentials.py are siblings of this package in the repo
# (proto/) and in the container (/app); make them importable from wherever uvicorn or
# pytest started.
if str(PROTO_DIR) not in sys.path:
    sys.path.insert(0, str(PROTO_DIR))

import grants  # noqa: E402  (the Fernet key and the sign-in's lock settings)
import migrate  # noqa: E402  (U9: the ledger and the verdict; this tier runs no DDL)
import pg_credentials  # noqa: E402  (U29: the DSN from the environment or from SAS)
from pg_credentials import PgCredentials  # noqa: E402
from web import auth  # noqa: E402  (patron sign-in, vendored from the alpha)
from web import pages  # noqa: E402  (#4001: the tier's own pages)
from web import policies  # noqa: E402  (#3993: the privacy and terms text)

log = logging.getLogger("proto.web")
# uvicorn configures only its own loggers, so without a handler of its own every INFO line
# here -- the schema line and an ok health transition -- is dropped.
if not log.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(levelname)s:     %(name)s: %(message)s"))
    log.addHandler(_handler)
    log.setLevel(logging.INFO)

DEFAULT_PG_DSN = "postgresql://postgres:proto@localhost:5434/proto"
# U10: readiness. The probe's whole deadline sits under the image HEALTHCHECK's
# urlopen(timeout=2); psycopg's connect_timeout floor is 2 s, so it is a race.
READY_TIMEOUT_S = 1.5
READY_CONNECT_TIMEOUT_S = 2
READY_STATEMENT_TIMEOUT_MS = 1500
# Every table this tier queries; a missing one fails `postgres`.
WEB_TABLES = ("users", "familysearch_tokens", "signin_states", "connector_tokens", "authorization_codes")
READY_SQL = "SELECT t FROM unnest(%s::text[]) t WHERE to_regclass(t) IS NULL"
# The lifespan's inline schema check is bounded by this, so a blackholed
# Postgres holds uvicorn at most this long before it listens; each background retry is
# bounded by it too, and backs off STARTUP_BACKOFF_FIRST_S doubling to _MAX_S.
STARTUP_BUDGET_S = 5.0
STARTUP_BACKOFF_FIRST_S = 1.0
STARTUP_BACKOFF_MAX_S = 30.0


# ── rows ─────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class User:
    id: str
    email: str
    familysearch_id: str | None = None
    sessions_revoked_at: datetime | None = None
    # 016: set by an operator to refuse the patron at sign-in and on every request.
    blocked_at: datetime | None = None


class IdentityMismatch(Exception):
    """A FamilySearch sign-in presented an email already pinned to a DIFFERENT
    FamilySearch account. The hosted alpha's upsert never compared the two
    (its app/auth.py _upsert_user, at the old-server tag), so any account carrying a known email
    signed in as the existing user."""


class EmailTaken(IdentityMismatch):
    """#3992: a known FamilySearch account now reports an email another user holds, so the
    sign-in cannot move the account to it. A subclass, so a caller that catches only
    IdentityMismatch still refuses; the callback answers it with its own page."""


class AdmissionRefused(Exception):
    """A new user's sign-in found ``GENEALOGY_MAX_USERS`` users already (blocked users
    count). No row is written; the callback answers 403 before any grant."""


class NoAccount(Exception):
    """#3997: a sign-in for an identity with no user row, where the caller may not create
    one (``upsert_user(create=False)``): only the connector's consent
    creates a user. No row is written; the callback answers 403 before any grant."""


# #3985: status, API detail and sign-in page text ({who}: the escaped account) for each
# reason ``_admission_refusal`` returns. upsert_user's own outcomes
# (AdmissionRefused, AdmissionBusy) are answered at the callback's ``except``s.
ADMISSION_REFUSALS: dict[str, tuple[int, str, str]] = {
    "blocked": (403, "Account blocked", "{who} is blocked. Ask the administrator."),
}


class SessionRefused(HTTPException):
    """``current_user``'s refusal of a signed-in user (#4001): the API answer is unchanged,
    an HTTPException with the reason's status and detail, but it carries the reason and the
    account email, so a page can say what happened and to whom without matching text."""

    def __init__(self, reason: str, email: str) -> None:
        status, detail, _page = ADMISSION_REFUSALS[reason]
        super().__init__(status_code=status, detail=detail)
        self.reason = reason
        self.email = email


class AdmissionBusy(Exception):
    """A capped sign-in could not take the user's row (a returning user) or the admission
    lock (a new one) within ``grants.SIGNIN_LOCK_TIMEOUT_S``, or a racing sign-in took the
    email or the FamilySearch id between this one's read and its write, or deadlocked with it
    (#3992); the callback answers 503 and nothing is written. A retry lands on the right branch."""


class Store(Protocol):
    # 008: sign-in. store_grant takes CIPHERTEXT; web/auth.py encrypts before the call.
    async def get_user(self, user_id: str) -> User | None: ...
    async def upsert_user(
        self, email: str, familysearch_id: str | None, *, max_users: int | None = None, create: bool = True,
        accept_terms: bool = False,
    ) -> User: ...
    # #3992: single-use sign-in state (017 signin_states), keyed by auth.state_sha256.
    async def create_signin_state(self, state_sha256: str) -> None: ...
    async def signin_state_unused(self, state_sha256: str) -> bool: ...
    async def consume_signin_state(self, state_sha256: str) -> bool: ...
    # #3997: the connector's codes and tokens (017), keyed by sha256 (web/connector_auth.py).
    async def issue_authorization_code(
        self, code_sha256: str, user_id: str, pending: dict[str, Any], lifetime_s: int,
    ) -> None: ...
    async def load_authorization_code(self, code_sha256: str) -> dict[str, Any] | None: ...
    async def exchange_authorization_code(self, code_sha256: str, token_sha256: str, lifetime_s: int) -> bool: ...
    async def revoke_sessions(self, user_id: str) -> None: ...
    async def store_grant(self, user_id: str, access_token_enc: str, expires_at: datetime) -> None: ...


def _pg_creds_from_env() -> PgCredentials:
    """``PG_DSN`` or ``PG_SAS_OBJECT`` (U29); a configuration error raises ``RuntimeError``."""
    creds = PgCredentials.from_env(dsn_var="PG_DSN", sas_var="PG_SAS_OBJECT", default=DEFAULT_PG_DSN)
    if creds.problem:
        raise RuntimeError(creds.problem)
    return creds


# ── readiness labels (U10) ───────────────────────────────────────────────────────

_DSN_CREDENTIALS = re.compile(r"\b[\w.+-]+://[^\s@/]*@")


class ReadyCheckError(Exception):
    """A readiness failure whose label is not an error code or type name."""

    def __init__(self, label: str, message: str) -> None:
        super().__init__(message)
        self.label = label


def ready_label(exc: BaseException) -> str:
    """What a failed check reports: the SQLSTATE when there is one, else the type name.
    Never ``str(exc)``: /api/health is unauthenticated, and psycopg's message carries the
    host, the port and the user. The worker has the same rule (``worker.ready_label``);
    the web image does not ship the worker, so it is not imported."""
    if isinstance(exc, ReadyCheckError):
        return exc.label
    sqlstate = getattr(exc, "sqlstate", None)
    return str(sqlstate) if sqlstate else type(exc).__name__


def redact(text: str) -> str:
    """A message for the log, with any ``scheme://user:password@`` and any password read
    from SAS taken out."""
    return pg_credentials.scrub(_DSN_CREDENTIALS.sub("", text))


def check_out(state: str) -> dict[str, Any]:
    """One ``app.state.startup`` value (``ok``, ``pending`` or a label) as a check."""
    return {"ok": True} if state == "ok" else {"ok": False, "error": state}


# ── Postgres store ───────────────────────────────────────────────────────────────


# #3980: the optional pool's bounds. A borrow waits at most POOL_TIMEOUT_S, as a direct
# connect does (U23's connect_timeout); a failing background connect keeps retrying on its
# backoff for at most POOL_RECONNECT_TIMEOUT_S (psycopg_pool's default is 300 s), so a borrow
# after Postgres returns starts a fresh attempt instead of waiting out a long backoff.
POOL_TIMEOUT_S = 10.0
POOL_RECONNECT_TIMEOUT_S = 10.0
# Each hand-out check's own cap, inside POOL_TIMEOUT_S: a connection whose peer went silent
# (no RST) would otherwise hold the check until the kernel gives up, about 15 minutes.
POOL_CHECK_TIMEOUT_S = 2.0


def _abandon_check(conn: Any, check: asyncio.Future) -> None:
    """Give up on a hand-out check still running: close the socket, which psycopg would
    otherwise keep waiting on even to cancel, so the check ends and the pool discards it."""
    if not check.done():
        conn.pgconn.finish()
        check.cancel()
    check.add_done_callback(lambda f: f.cancelled() or f.exception())


def pool_max_size() -> int | None:
    """``PG_POOL_MAX_SIZE`` (#3980): the query pool's size, or None (unset) for one
    connection per call, the handoff's behaviour. Anything but a positive integer refuses."""
    return auth.positive_int_env("PG_POOL_MAX_SIZE")


class PgStore:
    """Queries run on ``_connect``: one AsyncConnection per call by default, or, with
    ``pool_max_size`` (``PG_POOL_MAX_SIZE``, #3980), a connection borrowed from a
    ``psycopg_pool`` pool that checks each one as it hands it out, so one the server closed
    while idle (Neon does) is replaced rather than handed to a query. The lifespan opens and
    closes the pool. Readiness and the schema check always connect on their own (``_aconn``).

    Connections are ``autocommit=True``: a read is one round trip, and the writers that
    need several statements to land together say so with ``conn.transaction()``. Nothing on
    ``_connect`` sets session state: lock timeouts are transaction-local. So a pooled
    connection carries nothing to its next borrower."""

    def __init__(self, creds: PgCredentials | str, *, pool_max_size: int | None = None) -> None:
        self.creds = PgCredentials.fixed(creds) if isinstance(creds, str) else creds
        self.pool_max_size = pool_max_size
        self._pool: Any = None
        # U10: the one readiness probe in flight, shared by concurrent /api/health calls,
        # and the postgres check's last outcome for the transition log.
        self._ready_task: asyncio.Task | None = None
        self._ready_last: bool | None = None

    @property
    def dsn(self) -> str:
        return self.creds.cached() or ""

    async def _aconn(self, **kw: Any):
        """Every connection this store opens: re-resolves once on an invalid password (U29)."""
        import psycopg

        return await pg_credentials.aconnect(
            self.creds, lambda d, **k: psycopg.AsyncConnection.connect(d, **k), **kw)

    async def check_ready(self, timeout_s: float | None = None) -> dict[str, Any]:
        """``{ok, checks: {postgres}}`` from a connection of its own that must see every
        table this tier queries, raced against ``timeout_s`` (``READY_TIMEOUT_S``, read per
        call). The race runs INSIDE one shared task, so its report is the raced one and no
        caller's cancellation reaches it: each caller waits through ``asyncio.shield``, and
        the slot clears when the task finishes. Never raises."""
        task = self._ready_task
        if task is None:
            task = self._ready_task = asyncio.create_task(
                self._probe_ready(READY_TIMEOUT_S if timeout_s is None else timeout_s)
            )
            task.add_done_callback(self._ready_done)
        return await asyncio.shield(task)

    def _ready_done(self, task: asyncio.Task) -> None:
        if self._ready_task is task:
            self._ready_task = None

    async def _probe_ready(self, timeout_s: float) -> dict[str, Any]:
        try:
            await asyncio.wait_for(self._probe_postgres(), timeout_s)
            check, detail = {"ok": True}, ""
        except Exception as exc:  # noqa: BLE001 - TimeoutError included; every failure is a label
            check, detail = {"ok": False, "error": ready_label(exc)}, redact(f"{type(exc).__name__}: {exc}")
        if self._ready_last is not check["ok"]:
            self._ready_last = check["ok"]
            if check["ok"]:
                log.info("ev=health check=postgres ok=true")
            else:
                log.warning("ev=health check=postgres ok=false error=%s", detail or check["error"])
        return {"ok": check["ok"], "checks": {"postgres": check}}

    async def _probe_postgres(self) -> None:
        conn = await self._aconn(
            autocommit=True, connect_timeout=READY_CONNECT_TIMEOUT_S,
            options=f"-c statement_timeout={READY_STATEMENT_TIMEOUT_MS}",
        )
        try:
            cur = await conn.execute(READY_SQL, (list(WEB_TABLES),))
            missing = [str(row[0]) for row in await cur.fetchall()]
        finally:
            await conn.close()
        if missing:
            names = ",".join(missing)
            raise ReadyCheckError(f"schema: missing {names}", f"web tables missing: {names}")

    async def _connect(self):
        """An async context manager over one query connection: a pooled one, returned to the
        pool on exit, or a connection of its own, closed on exit. Used as
        ``async with await self._connect() as conn``."""
        if self._pool is not None:
            return self._borrow()
        from psycopg.rows import dict_row

        # U23: a connect to a vanished host fails in 10 s rather than the OS's TCP timeout.
        return await self._aconn(row_factory=dict_row, autocommit=True, connect_timeout=10)

    @contextlib.asynccontextmanager
    async def _borrow(self):
        """A pooled connection that has just answered a check, within one POOL_TIMEOUT_S.
        A dead one is discarded (the pool replaces it in the background) and the next is
        tried at once. The pool's own ``check=`` would sleep its reconnect backoff (1 s, 2 s,
        4 s...) after each failure, and Neon suspending an idle compute kills every pooled
        connection together. Each check is capped at POOL_CHECK_TIMEOUT_S, for a peer that
        went silent rather than closing; a cancelled borrow gives its connection back."""
        from psycopg_pool import AsyncConnectionPool, PoolTimeout

        pool = self._pool
        deadline = time.monotonic() + POOL_TIMEOUT_S
        for _ in range(pool.max_size + 1):
            conn = await pool.getconn(max(deadline - time.monotonic(), 0.001))
            check = asyncio.ensure_future(AsyncConnectionPool.check_connection(conn))
            try:
                limit = min(POOL_CHECK_TIMEOUT_S, max(deadline - time.monotonic(), 0.001))
                done, _ = await asyncio.wait({check}, timeout=limit)
                if not done:
                    raise TimeoutError(f"the connection check did not answer in {limit:.1f}s")
                check.result()
            except Exception:  # noqa: BLE001 - a dead or silent connection; putconn discards it
                _abandon_check(conn, check)
                await pool.putconn(conn)
                continue
            except BaseException:  # cancellation (a closed tab): give it back
                _abandon_check(conn, check)
                await pool.putconn(conn)
                raise
            try:
                async with conn:
                    yield conn
            finally:
                await pool.putconn(conn)
            return
        raise PoolTimeout(f"no live connection in {pool.max_size + 1} hand-outs")

    async def open_pool(self) -> None:
        """Open the query pool when ``pool_max_size`` is set; a no-op otherwise, so no
        ``psycopg_pool`` object exists. Never waits for a connection: the tier listens and
        reports 503 while Postgres is down (U10 D8). Every pooled connect goes through
        ``pg_credentials.aconnect``, so it resolves the current DSN and re-reads SAS once on
        an invalid password (U29), as ``_aconn`` does; the pool's own conninfo is unused.
        ``kwargs`` names no ``sslmode``/``sslrootcert``: libpq reads ``PGSSL*`` from the
        environment."""
        if self.pool_max_size is None or self._pool is not None:
            return
        import psycopg
        from psycopg.rows import dict_row
        from psycopg_pool import AsyncConnectionPool

        creds = self.creds

        class CredentialsConnection(psycopg.AsyncConnection):
            @classmethod
            async def connect(cls, conninfo: str = "", **kwargs: Any):
                return await pg_credentials.aconnect(
                    creds, lambda d, **k: super(CredentialsConnection, cls).connect(d, **k), **kwargs)

        self._pool = AsyncConnectionPool(
            "", connection_class=CredentialsConnection, open=False, name="web",
            min_size=0, max_size=self.pool_max_size,
            timeout=POOL_TIMEOUT_S, reconnect_timeout=POOL_RECONNECT_TIMEOUT_S,
            # prepare_threshold=None: psycopg prepares a query server-side after five runs on
            # one connection, and a pooled one lives long enough; a migration that changes a
            # result type would then fail that statement until the connection expired.
            kwargs={"row_factory": dict_row, "autocommit": True, "connect_timeout": 10,
                    "prepare_threshold": None},
        )
        await self._pool.open(wait=False)

    async def close_pool(self) -> None:
        pool, self._pool = self._pool, None
        if pool is not None:
            await pool.close()

    async def verify_schema(self, sql_dir: Path = SQL_DIR) -> list[str]:
        """The ledger ``migrate.py`` keeps against the files under ``sql_dir``: the shipped
        names when it is at this build's level (or ahead of it), else ``ReadyCheckError``
        with the verdict's label (``schema: unmigrated``, ``behind``, ``drift``,
        ``out_of_order``). Runs no DDL, so a DML-only role passes once someone has
        migrated. A connection of its own with positional rows and a server-side
        statement_timeout, like ``_probe_postgres``, and awaited rather than run on a
        thread, so the shared startup budget can cancel it."""
        shipped = migrate.load(sql_dir)
        conn = await self._aconn(
            autocommit=True, connect_timeout=READY_CONNECT_TIMEOUT_S,
            options=f"-c statement_timeout={READY_STATEMENT_TIMEOUT_MS}",
        )
        try:
            exists = bool((await (await conn.execute(migrate.LEDGER_EXISTS_SQL)).fetchone())[0])
            rows = await (await conn.execute(migrate.LEDGER_SELECT_SQL)).fetchall() if exists else []
        finally:
            await conn.close()
        found = migrate.verdict(shipped, migrate.ledger_from_rows(exists, rows))
        if found.label is not None:
            raise ReadyCheckError(found.label, f"{found.label}; run migrate.py with MIGRATE_PG_DSN or MIGRATE_PG_SAS_OBJECT")
        return [m.name for m in shipped]

    # -- sign-in (008) --------------------------------------------------------------

    @staticmethod
    def _user(r: dict[str, Any]) -> User:
        return User(
            id=r["id"], email=r["email"], familysearch_id=r["familysearch_id"],
            sessions_revoked_at=r["sessions_revoked_at"], blocked_at=r["blocked_at"],
        )

    _USER = "SELECT id, email, familysearch_id, sessions_revoked_at, blocked_at FROM users"

    async def get_user(self, user_id: str) -> User | None:
        async with await self._connect() as conn:
            cur = await conn.execute(self._USER + " WHERE id = %s", (user_id,))
            row = await cur.fetchone()
        return self._user(row) if row else None

    async def upsert_user(
        self, email: str, familysearch_id: str | None, *, max_users: int | None = None, create: bool = True,
        accept_terms: bool = False,
    ) -> User:
        """The user for this FamilySearch identity, created on first sign-in (#3992).

        With ``create=False`` (#3997: a sign-in the connector's consent did not start) an identity with no row raises NoAccount instead of being inserted; an
        existing user is updated and returned as below. With ``accept_terms`` (the consent
        click) the terms acceptance is recorded, once, in the same transaction that finds or
        creates the user, so no user the consent created exists without it; never for a
        blocked user, whose row a refusal leaves unchanged.

        With a FamilySearch id, in this order: (1) a row with this id is the user, and a new
        email FamilySearch reports replaces the stored one, unless another row holds it
        (EmailTaken); (2) else a row with this email and no id gets the id pinned (trust
        on first use); (3) a row with this email and a different id is IdentityMismatch; (4)
        else a new row. Without one (dev-login) the email alone keys the user. A blocked user
        is returned unchanged -- not pinned, its email not updated -- so the caller's refusal
        writes nothing; every other refusal raises inside the transaction, so it writes nothing
        either.

        With ``max_users`` (#3985, ``GENEALOGY_MAX_USERS``), an existing user is returned
        whatever the count, without the admission lock; a new one is inserted only while
        ``users`` holds fewer rows, else AdmissionRefused. Only a new user takes the tier-wide
        admission lock, and counts and inserts under it, so two sign-ins at cap-1 cannot both
        pass; a wait past ``grants.SIGNIN_LOCK_TIMEOUT_S`` on that lock or on the user's row
        raises AdmissionBusy. So does a unique violation (a racing sign-in took this email or
        id between the read and the write, and a retry finds the row it wrote) and a deadlock
        (two users each reporting the other's email at once)."""
        from psycopg import errors

        email = email.strip().lower()
        new_id = "usr_" + uuid.uuid4().hex[:16]
        insert = "INSERT INTO users (id, email, familysearch_id) VALUES (%s, %s, %s) ON CONFLICT DO NOTHING"
        by_email = self._USER + " WHERE email = %s FOR UPDATE"
        by_id = self._USER + " WHERE familysearch_id = %s FOR UPDATE"

        async def existing(conn: Any) -> User | None:
            """Steps 1-3: the user this identity already is, updated; None for a new one."""
            if familysearch_id:
                row = await (await conn.execute(by_id, (familysearch_id,))).fetchone()
                if row is not None:
                    user = self._user(row)
                    if user.blocked_at is None and user.email != email:
                        taken = await (await conn.execute(by_email, (email,))).fetchone()
                        if taken is not None:
                            raise EmailTaken(email)
                        await conn.execute("UPDATE users SET email = %s WHERE id = %s", (email, user.id))
                        user = replace(user, email=email)
                    return user
            row = await (await conn.execute(by_email, (email,))).fetchone()
            if row is None:
                return None
            user = self._user(row)
            if familysearch_id and user.familysearch_id and user.familysearch_id != familysearch_id:
                raise IdentityMismatch(email)
            if familysearch_id and not user.familysearch_id and user.blocked_at is None:
                await conn.execute("UPDATE users SET familysearch_id = %s WHERE id = %s", (familysearch_id, user.id))
                user = replace(user, familysearch_id=familysearch_id)
            return user

        try:
            async with await self._connect() as conn:
                async with conn.transaction():
                    if max_users is not None:
                        # One bounded wait for every lock below: the user's row, else the
                        # admission lock, then the same reads again (a sign-in for this
                        # identity may have inserted while this one waited), the count, the
                        # insert.
                        await conn.execute(grants.SIGNIN_LOCK_TIMEOUT_SQL, (grants.signin_lock_timeout(),))
                    user = await existing(conn)
                    if user is None and not create:
                        raise NoAccount(email)
                    if user is None and max_users is not None:
                        await conn.execute(grants.ADMISSION_LOCK_SQL, (grants.ADMISSION_LOCK_NS,))
                        user = await existing(conn)
                        if user is None:
                            cur = await conn.execute("SELECT count(*) AS n FROM users")
                            if (await cur.fetchone())["n"] >= max_users:
                                raise AdmissionRefused(email)
                    if user is None:
                        await conn.execute(insert, (new_id, email, familysearch_id or None))
                        user = await existing(conn)
                    if user is None:
                        # The insert hit a conflict whose row neither read finds: another
                        # identity's row holds this email and a racing sign-in changed it.
                        raise AdmissionBusy(email)
                    if accept_terms and user.blocked_at is None:
                        await conn.execute(
                            "UPDATE users SET terms_accepted_at = COALESCE(terms_accepted_at, now()) WHERE id = %s",
                            (user.id,),
                        )
        except (errors.LockNotAvailable, errors.UniqueViolation, errors.DeadlockDetected) as exc:
            # DeadlockDetected: two users each took their own row and then the other's, each
            # reporting the other's email. Postgres aborts one; a retry refuses it as EmailTaken.
            raise AdmissionBusy(email) from exc
        return user

    async def create_signin_state(self, state_sha256: str) -> None:
        """Record one sign-in's state (#3992). Rows older than the state cookie's life
        (``auth.FS_OAUTH_MAX_AGE``) can never pass the callback, whose cookie has expired, so
        each insert deletes them, through 019's index on ``created_at``: the table holds about
        ten minutes of sign-ins."""
        async with await self._connect() as conn:
            async with conn.transaction():
                await conn.execute(
                    "DELETE FROM signin_states WHERE created_at < now() - make_interval(secs => %s)",
                    (auth.FS_OAUTH_MAX_AGE,),
                )
                await conn.execute("INSERT INTO signin_states (state_sha256) VALUES (%s)", (state_sha256,))

    async def signin_state_unused(self, state_sha256: str) -> bool:
        async with await self._connect() as conn:
            cur = await conn.execute(
                "SELECT 1 FROM signin_states WHERE state_sha256 = %s AND used_at IS NULL", (state_sha256,)
            )
            return (await cur.fetchone()) is not None

    async def consume_signin_state(self, state_sha256: str) -> bool:
        """One atomic UPDATE: of two concurrent callbacks with one state, exactly one gets True."""
        async with await self._connect() as conn:
            cur = await conn.execute(
                "UPDATE signin_states SET used_at = now() WHERE state_sha256 = %s AND used_at IS NULL RETURNING 1",
                (state_sha256,),
            )
            return (await cur.fetchone()) is not None

    async def revoke_sessions(self, user_id: str) -> None:
        """Sign-out: every browser session of the user, and (#3997) every connector token and
        every code not yet exchanged, in one transaction, so signing out also disconnects
        Claude. The door refuses a token whose ``ended_at`` is set.

        The codes go first. An exchange running at the same moment has either not yet
        deleted its code, and then this DELETE takes it and the exchange gets no token, or
        holds its row, and then this DELETE waits for the exchange to commit and the UPDATE
        after it sees the new token. The other order leaves that token live."""
        async with await self._connect() as conn:
            async with conn.transaction():
                await conn.execute("UPDATE users SET sessions_revoked_at = now() WHERE id = %s", (user_id,))
                await conn.execute("DELETE FROM authorization_codes WHERE user_id = %s", (user_id,))
                await conn.execute(
                    "UPDATE connector_tokens SET ended_at = now() WHERE user_id = %s AND ended_at IS NULL", (user_id,)
                )

    # -- the connector's codes and tokens (#3997, 017) ---------------------------------

    async def issue_authorization_code(
        self, code_sha256: str, user_id: str, pending: dict[str, Any], lifetime_s: int,
    ) -> None:
        """Store one authorization code's hash for ``pending`` (``connector_auth.checked_pending``).
        Expiry is Postgres's ``now()`` plus ``lifetime_s``. Each insert deletes the codes
        already past expiry, so the table holds about two minutes of sign-ins."""
        async with await self._connect() as conn:
            async with conn.transaction():
                await conn.execute("DELETE FROM authorization_codes WHERE expires_at <= now()")
                await conn.execute(
                    "INSERT INTO authorization_codes (code_sha256, user_id, client_id, redirect_uri, "
                    "redirect_uri_provided_explicitly, code_challenge, scopes, resource, expires_at) "
                    "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, now() + make_interval(secs => %s))",
                    (code_sha256, user_id, pending["client_id"], pending["redirect_uri"],
                     pending["redirect_uri_provided_explicitly"], pending["code_challenge"],
                     list(pending["scopes"]), pending["resource"], lifetime_s),
                )

    _CODE_COLUMNS = ("user_id, client_id, redirect_uri, redirect_uri_provided_explicitly, code_challenge, "
                     "scopes, resource")

    async def load_authorization_code(self, code_sha256: str) -> dict[str, Any] | None:
        """An unexpired code's row, or None. Reads only: the exchange is what consumes it."""
        async with await self._connect() as conn:
            cur = await conn.execute(
                f"SELECT {self._CODE_COLUMNS} FROM authorization_codes WHERE code_sha256 = %s AND expires_at > now()",
                (code_sha256,),
            )
            row = await cur.fetchone()
        return dict(row) if row else None

    async def exchange_authorization_code(self, code_sha256: str, token_sha256: str, lifetime_s: int) -> bool:
        """Turn one code into one token: the DELETE takes the code's row, so of two
        exchanges of one code the second deletes nothing and returns False, and the token's
        hash is inserted in the same transaction. Only hashes are stored."""
        async with await self._connect() as conn:
            async with conn.transaction():
                cur = await conn.execute(
                    "DELETE FROM authorization_codes WHERE code_sha256 = %s AND expires_at > now() "
                    "RETURNING user_id, client_id, scopes, resource",
                    (code_sha256,),
                )
                row = await cur.fetchone()
                if row is None:
                    return False
                await conn.execute(
                    "INSERT INTO connector_tokens (token_sha256, user_id, client_id, scopes, resource, expires_at) "
                    "VALUES (%s, %s, %s, %s, %s, now() + make_interval(secs => %s))",
                    (token_sha256, row["user_id"], row["client_id"], list(row["scopes"]), row["resource"], lifetime_s),
                )
        return True

    async def store_grant(self, user_id: str, access_token_enc: str, expires_at: datetime) -> None:
        """The sign-in's FamilySearch access token, ciphertext only, replacing the user's last
        one. granted_at records the sign-in."""
        async with await self._connect() as conn:
            await conn.execute(
                "INSERT INTO familysearch_tokens (user_id, access_token_enc, expires_at, granted_at, updated_at) "
                "VALUES (%s, %s, %s, now(), now()) "
                "ON CONFLICT (user_id) DO UPDATE SET access_token_enc = EXCLUDED.access_token_enc, "
                "expires_at = EXCLUDED.expires_at, granted_at = now(), updated_at = now()",
                (user_id, access_token_enc, expires_at),
            )


# ── app ──────────────────────────────────────────────────────────────────────────


class DevLoginBody(BaseModel):
    email: str | None = None


def _relative_self_location(location: str, host: str | None, base_path: str = "") -> str:
    """U28: a redirect to this tier's own host, made root-relative and put under the prefix.
    Behind the edge this tier sees http from its load balancer and a path with the prefix
    stripped, so an absolute URL Starlette builds from the request (its trailing-slash 307)
    leaves the prefix and drops https. A path already under the prefix (the callback's
    PUBLIC_URL target) keeps it once. The query and fragment are kept. Any other host, or a
    host:port that differs from the request's, is left alone."""
    if not host:
        return location
    parts = urlparse(location)
    if parts.scheme not in ("http", "https") or parts.netloc.lower() != host.lower():
        return location
    path = parts.path or "/"
    if base_path and path != base_path and not path.startswith(f"{base_path}/"):
        path = f"{base_path}{path}"
    return path + (f"?{parts.query}" if parts.query else "") + (f"#{parts.fragment}" if parts.fragment else "")


# ── startup (U10) ────────────────────────────────────────────────────────────────


async def startup_attempt(
    startup: dict[str, str], name: str, step: Callable[[], Awaitable[Any]], *, timeout_s: float | None = None,
) -> bool:
    """One attempt at a startup step; ``startup[name]`` becomes ``ok`` or the error's
    label, logged once per change. Never raises."""
    try:
        result = await (step() if timeout_s is None else asyncio.wait_for(step(), timeout_s))
    except Exception as exc:  # noqa: BLE001 - recorded, retried, reported by /api/health
        label = ready_label(exc)
        if startup.get(name) != label:
            log.warning("startup %s failing (%s): %s", name, label, redact(f"{type(exc).__name__}: {exc}"))
        startup[name] = label
        return False
    if name == "schema" and isinstance(result, list) and result:
        log.info("schema at %s", result[-1])
    else:
        log.info("startup %s ok", name)
    startup[name] = "ok"
    return True


async def retry_startup(startup: dict[str, str], steps: dict[str, Callable[[], Awaitable[Any]]]) -> None:
    """Retry each failed startup step independently, backing off STARTUP_BACKOFF_FIRST_S
    doubling to STARTUP_BACKOFF_MAX_S, until it lands -- so a schema check failing until
    someone migrates turns green with no restart.
    Cancelled at lifespan exit."""

    async def one(name: str, step: Callable[[], Awaitable[Any]]) -> None:
        delay = STARTUP_BACKOFF_FIRST_S
        while True:
            await asyncio.sleep(delay)
            if await startup_attempt(startup, name, step, timeout_s=STARTUP_BUDGET_S):
                return
            delay = min(delay * 2, STARTUP_BACKOFF_MAX_S)

    await asyncio.gather(*(one(name, step) for name, step in steps.items()))


def create_app(store: Store | None = None) -> FastAPI:
    """Factory. With no arguments the lifespan builds PgStore(PG_DSN or PG_SAS_OBJECT) from
    env; tests pass a fake store."""

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        auth.preflight()  # before anything binds: a misconfigured tier must not come up
        pool_size = pool_max_size()  # #3980: a bad PG_POOL_MAX_SIZE refuses here too
        # U10 D8: the store goes on app.state before either step, so every route and
        # /api/health see it while Postgres is down; neither step can stop the tier listening.
        # U29: SAS unreachable, or slower than STARTUP_BUDGET_S, is an outage (the tier
        # listens, readiness reports it); a configuration error refuses here.
        creds = _pg_creds_from_env()
        try:
            await asyncio.to_thread(creds.check_at_start, STARTUP_BUDGET_S)
        except pg_credentials.PgCredentialsError as exc:
            raise RuntimeError(str(exc)) from None
        app.state.pg_creds = getattr(app.state.store, "creds", None) or creds
        log.info("postgres: pg_credentials=%s", app.state.pg_creds.description)
        steps: dict[str, Callable[[], Awaitable[Any]]] = {}
        if app.state.store is None:
            app.state.store = PgStore(creds, pool_max_size=pool_size)
            steps["schema"] = app.state.store.verify_schema
        store = app.state.store
        startup: dict[str, str] = {name: "pending" for name in steps}
        app.state.startup = startup

        async def inline() -> None:
            for name, step in steps.items():
                await startup_attempt(startup, name, step)

        # One shared budget, not one per step: a blackholed Postgres holds uvicorn at most
        # STARTUP_BUDGET_S before it listens.
        try:
            await asyncio.wait_for(inline(), STARTUP_BUDGET_S)
        except TimeoutError:
            log.warning("startup: Postgres did not answer within %ss; retrying in the background", STARTUP_BUDGET_S)
        failing = {name: step for name, step in steps.items() if startup[name] != "ok"}
        retry = asyncio.create_task(retry_startup(startup, failing)) if failing else None
        try:
            # #3980: inside the try, so a startup cancelled from here on still closes it, and
            # after the inline steps, which run on connections of their own exactly as with
            # no pool: the tier listens at once with Postgres down, each check naming its
            # cause. Opening never waits for a connection (U10 D8).
            if hasattr(store, "open_pool"):
                await store.open_pool()
            yield
        finally:
            if retry is not None:
                retry.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await retry
            if hasattr(store, "close_pool"):
                await store.close_pool()

    # U12: no /docs, /redoc or /openapi.json -- FastAPI serves them unauthenticated on a
    # public host, and nothing in the repo reads them.
    app = FastAPI(title="Genealogy Research - web tier", lifespan=lifespan,
                  docs_url=None, redoc_url=None, openapi_url=None)
    # #3992: the sign-in budget, None when unset; a bad value refuses here.
    calls = auth.signin_calls_per_minute()
    app.state.signin_budget = auth.SigninBudget(calls) if calls is not None else None
    # #3992: the callback's route path, from FS_REDIRECT_URI; a bad value refuses here.
    app.state.callback_path = auth.callback_path()
    # #3997: the connector's authorization server, None when OAUTH_ISSUER is unset; a bad
    # value refuses here. Its routes are registered at the end.
    oauth_issuer = auth.oauth_issuer()
    app.state.connector = None
    app.state.store = store
    app.state.pg_creds = getattr(store, "creds", None)
    # U10: what the lifespan's startup steps reached (`ok`, `pending` or a label). None
    # when no lifespan ran (a test's ASGITransport).
    app.state.startup = None
    # U28: PUBLIC_URL's path, the prefix the edge strips. Raises on a bad PUBLIC_URL, so a
    # tier that would scope its cookies wrongly never constructs.
    app.state.base_path = auth.base_path()
    prefix_mismatch_logged = False

    # Every route that returns one user's data goes here: it gets `private, no-store` and
    # `Vary: Cookie`, refusals included. A new per-user route outside these paths gets neither.
    # "/" is the page that carries the deletion code (#4001). The match is per path segment:
    # "/" covers only "/".
    PER_USER_CACHE_PATHS = ("/api/account", "/")

    class AccountCacheHeaders:
        def __init__(self, app: ASGIApp) -> None:
            self.app = app

        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            if scope["type"] != "http":
                await self.app(scope, receive, send)
                return
            path = get_route_path(scope)
            if not any(path == p or path.startswith(p + "/") for p in PER_USER_CACHE_PATHS):
                await self.app(scope, receive, send)
                return

            async def send_headers(message: Message) -> None:
                if message["type"] == "http.response.start":
                    headers = MutableHeaders(scope=message)
                    headers["Cache-Control"] = "private, no-store"
                    vary = []
                    for line in headers.getlist("Vary"):
                        for value in line.split(","):
                            value = value.strip()
                            if value and (value.lower() != "cookie" or not any(v.lower() == "cookie" for v in vary)):
                                vary.append(value)
                    if not any(value.lower() == "cookie" for value in vary):
                        vary.append("Cookie")
                    headers["Vary"] = ", ".join(vary)
                await send(message)

            await self.app(scope, receive, send_headers)

    app.add_middleware(AccountCacheHeaders)

    class PrefixMismatchWarning:
        """One warning per process, the first time the edge's ``X-Orig-Base`` disagrees with
        PUBLIC_URL's path: a PUBLIC_URL missing its prefix scopes the session cookie to the
        whole shared host. The header only warns; it is forgeable off the edge."""

        def __init__(self, app: ASGIApp) -> None:
            self.app = app

        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            nonlocal prefix_mismatch_logged
            if scope["type"] in ("http", "websocket") and not prefix_mismatch_logged:
                for name, value in scope.get("headers") or ():
                    if name == b"x-orig-base":
                        seen = value.decode("latin-1").strip().rstrip("/")
                        if seen != app.state.base_path:
                            prefix_mismatch_logged = True
                            log.warning("ev=prefix_mismatch x_orig_base=%r base_path=%r",
                                        seen[:200], app.state.base_path)
                        break
            await self.app(scope, receive, send)

    app.add_middleware(PrefixMismatchWarning)

    class RelativeSelfRedirects:
        """U28: see ``_relative_self_location``."""

        def __init__(self, app: ASGIApp) -> None:
            self.app = app

        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            if scope["type"] != "http":
                await self.app(scope, receive, send)
                return
            host = next((v.decode("latin-1") for k, v in scope.get("headers") or () if k == b"host"), None)

            async def send_relative(message: Message) -> None:
                if message["type"] == "http.response.start" and 300 <= message["status"] < 400:
                    headers = MutableHeaders(scope=message)
                    location = headers.get("location")
                    if location is not None:
                        headers["location"] = _relative_self_location(location, host, app.state.base_path)
                await send(message)

            await self.app(scope, receive, send_relative)

    app.add_middleware(RelativeSelfRedirects)

    def _store(request: Request) -> Store:
        return request.app.state.store

    def _admission_refusal(user: User) -> str | None:
        """The one admission check (#3985), for ``current_user`` and ``/callback``: the
        ``ADMISSION_REFUSALS`` reason to refuse with, or None. A blocked user is refused always.
        Any other FamilySearch account is admitted: an existing user here, and a new one through
        ``upsert_user``, which refuses it once ``GENEALOGY_MAX_USERS`` users exist."""
        if user.blocked_at is not None:
            return "blocked"
        return None

    async def current_user(request: Request) -> User:
        """The signed-in patron, or 401/403."""
        data = auth.read_session_cookie(request.cookies.get(auth.COOKIE_NAME))
        if data is None:
            raise HTTPException(status_code=401, detail="Not signed in")
        store = _store(request)
        user = await store.get_user(data["uid"])
        if user is None:
            raise HTTPException(status_code=401, detail="Unknown user")
        if auth.revoked(data.get("iat"), user.sessions_revoked_at):
            raise HTTPException(status_code=401, detail="Session revoked")
        if (reason := _admission_refusal(user)) is not None:
            raise SessionRefused(reason, user.email)
        return user

    # -- health ---------------------------------------------------------------------

    @app.get("/livez")
    async def livez() -> dict:
        """Liveness (#3985): the process answers. Touches no store and no startup step, so a
        Postgres outage never cycles an instance."""
        return {"ok": True}

    @app.get("/api/health")
    async def health(request: Request) -> JSONResponse:
        """Readiness (U10): 200 or 503, the same keys either way, plus ``checks`` -- the
        store's probe when it has one, and the lifespan's startup steps when it ran. A report
        that raises is a 503 without ``checks``, never a 500."""
        state = request.app.state
        body: dict[str, Any] = {"ok": True, "tier": "proto-web", "base_path": state.base_path}
        checks: dict[str, Any] = {}
        try:
            if hasattr(state.store, "check_ready"):
                checks.update((await state.store.check_ready())["checks"])
            for name, value in (state.startup or {}).items():
                checks[name] = check_out(value)
        except Exception as exc:  # noqa: BLE001 - the load balancer reads the status
            log.warning("health: %s", redact(f"{type(exc).__name__}: {exc}"))
            return JSONResponse({**body, "ok": False}, status_code=503)
        if checks:
            body["ok"] = all(c["ok"] for c in checks.values())
            body["checks"] = checks
        return JSONResponse(body, status_code=200 if body["ok"] else 503)

    # -- sign-in (web/auth.py) ------------------------------------------------------

    def _signed_in(response: Response, user: User) -> dict:
        response.set_cookie(
            auth.COOKIE_NAME, auth.session_cookie_value(user.id), max_age=auth.SESSION_MAX_AGE_S,
            **auth.cookie_kwargs(),
        )
        return {"id": user.id, "email": user.email}

    @app.get("/auth/config")
    async def auth_config() -> dict:
        return {"familysearch": auth.familysearch_configured(), "devLogin": auth.dev_login_enabled()}

    @app.post("/auth/dev-login")
    async def dev_login(body: DevLoginBody, request: Request, response: Response) -> dict:
        """Local only (auth.dev_login_enabled). Any email signs in, unchecked, so a
        developer can act as two patrons."""
        if not auth.dev_login_enabled():
            raise HTTPException(status_code=403, detail="Dev-login disabled; sign in with FamilySearch")
        email = (body.email or "").strip().lower() or auth.DEV_LOGIN_EMAIL
        return _signed_in(response, await _store(request).upsert_user(email, None))

    @app.post("/auth/logout")
    async def logout(request: Request, response: Response) -> dict:
        """Ends every session the user holds and, since #3997, their connector tokens.

        With the connector's sign-in on, a cookie that is already revoked ends nothing:
        otherwise a stale cookie could keep disconnecting Claude for the rest of its life.
        Without it there is no connector token to protect, and sign-out is the handoff's,
        unchanged: any cookie with a valid signature revokes."""
        data = auth.read_session_cookie(request.cookies.get(auth.COOKIE_NAME))
        if data is not None:
            store = _store(request)
            stale = False
            if app.state.connector is not None:
                user = await store.get_user(data["uid"])
                stale = user is None or auth.revoked(data.get("iat"), user.sessions_revoked_at)
            if not stale:
                await store.revoke_sessions(data["uid"])
        response.delete_cookie(auth.COOKIE_NAME, path=auth.cookie_path(), samesite="lax", secure=auth.is_https())
        return {"ok": True}

    @app.get("/auth/familysearch/login")
    async def familysearch_login(request: Request) -> Response:
        if not auth.familysearch_configured():
            raise HTTPException(
                status_code=501,
                detail="FamilySearch sign-in is not configured (FAMILYSEARCH_WEB_ENABLED); use dev-login locally",
            )
        verifier, challenge = auth.pkce()
        state = secrets.token_urlsafe(16)
        # #3992: the single-use record the callback consumes before it calls FamilySearch.
        await _store(request).create_signin_state(auth.state_sha256(state))
        resp = RedirectResponse(auth.authorize_url(challenge, state))
        resp.set_cookie(
            auth.FS_OAUTH_COOKIE, auth.oauth_state_cookie(verifier, state),
            max_age=auth.FS_OAUTH_MAX_AGE, **auth.cookie_kwargs(),
        )
        return resp

    async def _claim_signin_state(request: Request, state: str, fail: str) -> Response | None:
        """The sign-in's claim on FamilySearch (#3992), after the signed state cookie has
        matched ``state``: None to go on, else the refusal. One helper, so the connector flow
        (#3997) runs the same check: the state's record must be present and unused (400), then
        the budget (503), then the one atomic consume (400 if a racing callback won). A refusal
        before the budget leaves it untouched, and the budget's own 503 consumes nothing and
        keeps the ``fs_oauth`` cookie, so a reload retries."""
        store = _store(request)
        digest = auth.state_sha256(state)
        if not await store.signin_state_unused(digest):
            return HTMLResponse(f"This sign-in link was already used or has expired. {fail}", status_code=400)
        budget = app.state.signin_budget
        if budget is not None and not budget.try_take(2):  # the code exchange and the identity read
            return HTMLResponse("Sign-in is busy; try again.", status_code=503)
        if not await store.consume_signin_state(digest):
            if budget is not None:
                budget.give_back(2)  # a racing callback won; this one calls nothing
            return HTMLResponse(f"This sign-in link was already used or has expired. {fail}", status_code=400)
        return None

    @app.get(app.state.callback_path)
    async def familysearch_callback(request: Request, code: str | None = None, state: str | None = None) -> Response:
        """The registered FamilySearch redirect, served at ``auth.callback_path()``:
        ``FS_REDIRECT_URI``'s path, a TOP-LEVEL /callback by default (auth.redirect_uri).

        Order matters, and each refusal writes nothing: state, its claim
        (``_claim_signin_state``: the single-use record and the sign-in budget), code exchange, identity,
        then the user (refused if the email is
        pinned to another FamilySearch account, if it is new and the cap is reached, or if it
        is blocked), and only then the access token -- encrypted here, so the store sees
        ciphertext.

        One callback serves both flows (#3997), told apart by the signed state cookie: a
        sign-in the connector's consent page started (``connector_auth``) ends with an
        authorization code at the client's redirect, where a plain one ends on this tier.
        Only that flow creates a user."""
        fail = "FamilySearch sign-in failed; return to the app and try again."
        data = auth.read_oauth_state_cookie(request.cookies.get(auth.FS_OAUTH_COOKIE))
        if data is None:
            return HTMLResponse(f"Missing or invalid OAuth state. {fail}", status_code=400)
        # #3997: a sign-in the connector's consent page started carries its authorization
        # request in the cookie. It is re-checked against the client allowlist here, and a cookie
        # that claims the flow without a valid request is refused before anything is spent.
        pending = None
        if "connector" in data:
            connector = app.state.connector
            pending = connector.checked_pending(data["connector"]) if connector is not None else None
            if pending is None or data.get("terms") is not True:
                return HTMLResponse(f"Missing or invalid OAuth state. {fail}", status_code=400)
            fail = "FamilySearch sign-in failed; go back to Claude and connect again."
        if not code or not state or state != data.get("state"):
            return HTMLResponse(f"OAuth state mismatch. {fail}", status_code=400)
        if (refusal := await _claim_signin_state(request, state, fail)) is not None:
            return refusal
        token_json = await auth.exchange_code(code, str(data.get("verifier") or ""))
        if token_json is None:
            return HTMLResponse(f"Token exchange failed. {fail}", status_code=502)
        identity = await auth.fetch_identity(token_json["access_token"])
        if identity is None:
            return HTMLResponse(f"Could not read your FamilySearch identity. {fail}", status_code=502)
        email = str(identity.get("email") or "").strip().lower()
        if not email:
            return HTMLResponse(
                "Your FamilySearch account returned no email address, and an account here needs one. "
                "Ask the administrator.",
                status_code=403,
            )
        store = _store(request)

        def refused(reason: str) -> HTMLResponse:
            status, _detail, page = ADMISSION_REFUSALS[reason]
            who = f"The FamilySearch account <strong>{html.escape(email)}</strong>"
            return HTMLResponse(page.format(who=who), status_code=status)

        fs_id = identity.get("id")
        try:
            # #3997: only the connector's consent (terms accepted) creates a user; a plain
            # browser sign-in is for users who already have an account.
            user = await store.upsert_user(
                email, str(fs_id) if fs_id else None, max_users=auth.max_users(),
                create=pending is not None, accept_terms=pending is not None,
            )
        except NoAccount:
            # Only a tier that serves the connector's sign-in can point at it.
            how = (f"Add the {html.escape(pages.CONNECTOR_NAME)} connector in Claude, under Settings, then "
                   "Plugins; connecting it creates your account." if app.state.connector is not None
                   else "This server is not creating accounts. Ask the administrator.")
            return HTMLResponse(
                f"There is no account here yet for <strong>{html.escape(email)}</strong>. {how}", status_code=403,
            )
        except EmailTaken:
            return HTMLResponse(
                f"Your FamilySearch account's email, <strong>{html.escape(email)}</strong>, already belongs "
                "to another user here, so this sign-in cannot move your account to it. Ask the administrator.",
                status_code=403,
            )
        except IdentityMismatch:
            return HTMLResponse(
                f"<strong>{html.escape(email)}</strong> is already linked to a different FamilySearch "
                "account. Sign in with that account, or ask the administrator.",
                status_code=403,
            )
        except AdmissionRefused:
            return HTMLResponse(
                "This app has reached its user limit, so a new account cannot sign in. Ask the administrator.",
                status_code=403,
            )
        except AdmissionBusy:
            return HTMLResponse(f"Sign-in is busy; try again. {fail}", status_code=503)
        if (reason := _admission_refusal(user)) is not None:
            return refused(reason)
        # Only the access token: nothing refreshes it, so a refresh token is never stored.
        await store.store_grant(user.id, auth.encrypt(token_json["access_token"]), auth.expires_at_from(token_json))
        if pending is not None:
            # The connector flow ends at the client, with a code only its PKCE verifier can
            # exchange (POST /token). Only the code's hash is stored.
            connector = app.state.connector
            auth_code = secrets.token_urlsafe(32)
            await store.issue_authorization_code(
                connector.sha256_hex(auth_code), user.id, pending, connector.CODE_LIFETIME_S,
            )
            resp = RedirectResponse(connector.client_redirect(pending, auth_code), status_code=302,
                                    headers=connector.REDIRECT_HEADERS)
        else:
            resp = RedirectResponse(auth.redirect_target())
        resp.set_cookie(
            auth.COOKIE_NAME, auth.session_cookie_value(user.id), max_age=auth.SESSION_MAX_AGE_S,
            **auth.cookie_kwargs(),
        )
        resp.delete_cookie(auth.FS_OAUTH_COOKIE, path=auth.cookie_path())
        return resp

    # -- pages and account (#3993) -------------------------------------------------

    def _refused_page(exc: SessionRefused) -> HTMLResponse:
        """A refused session's page on ``/``: its reason's wording, naming the account, and
        never the account data."""
        _status, _detail, page = ADMISSION_REFUSALS[exc.reason]
        message = page.format(who=f"The FamilySearch account {exc.email}")
        return HTMLResponse(pages.refused_page(message), status_code=exc.status_code)

    def connector_url() -> str | None:
        """The address a user adds in Claude's Connectors (the pages' step 1): the issuer plus the
        connector's MCP path, which is the one place that path is named. None with no issuer: the
        tier serves no connector sign-in, and on the compose stack ``/mcp`` is on the tools port,
        not this origin, so the pages say the address is not configured instead of guessing one."""
        if oauth_issuer is None:
            return None
        return f"{oauth_issuer}{app.state.connector.MCP_PATH}"

    @app.api_route("/", methods=["GET", "HEAD"])
    async def home(request: Request) -> HTMLResponse:
        """#4001: onboarding signed out, the account signed in. A refused session (blocked)
        gets its reason's wording, naming the account, instead of the onboarding, so a
        blocked patron is not sent round the sign-in again."""
        try:
            user = await current_user(request)
        except SessionRefused as exc:
            return _refused_page(exc)
        except HTTPException as exc:
            if exc.status_code != 401:
                raise
            sign_in = ("familysearch" if auth.familysearch_configured()
                       else "dev" if auth.dev_login_enabled() else None)
            return HTMLResponse(pages.signed_out_page(sign_in=sign_in, connector_url=connector_url()))
        return HTMLResponse(pages.signed_in_page(
            email=user.email, familysearch_id=user.familysearch_id, account_id=user.id,
            deletion_code=auth.deletion_code(user.id), connector_url=connector_url(),
        ))

    @app.get("/privacy")
    async def privacy_page() -> HTMLResponse:
        return HTMLResponse(policies.PRIVACY_HTML)

    @app.get("/terms")
    async def terms_page() -> HTMLResponse:
        return HTMLResponse(policies.TERMS_HTML)

    @app.get("/api/account")
    async def account(user: User = Depends(current_user)) -> dict:
        """The account's id and deletion code. AccountCacheHeaders adds ``private, no-store``
        and ``Vary: Cookie`` to every response here, refusals included."""
        return {"accountId": user.id, "deletionCode": auth.deletion_code(user.id)}

    if oauth_issuer is not None:
        # Imported here, never at the top: a tier without OAUTH_ISSUER loads none of the mcp SDK.
        from web import connector_auth

        connector_auth.register(app, oauth_issuer)
        app.state.connector = connector_auth

    return app


app = create_app()


if __name__ == "__main__":
    # The house pattern: a Windows console defaults to cp1252 and dies on the box-drawing
    # glyphs in this module's own section rules (test_encoding_lint.py).
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")

    import uvicorn

    # uvicorn's CLI builds the loop before this module is imported, and on Windows that
    # is ProactorEventLoop, which psycopg3 async refuses; loop="none" lets us choose.
    server = uvicorn.Server(uvicorn.Config(
        app, host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT") or 8085), loop="none"
    ))
    asyncio.run(server.serve(), loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None)
