"""Offline tests for the web tier (apps/server/proto/web/app.py): readiness, its Postgres
credentials, the path prefix, the session cookie and the image's contents.

No Postgres: a ``FakeStore`` goes in through ``create_app``. The sign-in routes are
test_proto_auth.py's, the account page test_proto_pages.py's and Claude's sign-in
test_proto_connector_auth.py's; they share the fakes here.

``proto/`` goes on sys.path: the tier imports ``grants`` and ``pg_credentials`` as
top-level modules because that is how the container lays them out.
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import re
import socket
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
import pytest
import yaml

PROTO = Path(__file__).resolve().parents[1] / "proto"
sys.path.insert(0, str(PROTO))

from web import app, auth  # noqa: E402
from web.app import (  # noqa: E402
    AdmissionRefused,
    EmailTaken,
    IdentityMismatch,
    NoAccount,
    User,
    create_app,
)


# ── fakes ────────────────────────────────────────────────────────────────────────


# The user every route test signs in as (make_client), and a second one.
USER_A = User("usr_a", "a@example.org")
USER_B = User("usr_b", "b@example.org")


class FakeStore:
    """Re-implements the store in Python: users, sign-in states, Claude's authorization
    codes and connector tokens, and the FamilySearch token rows."""

    def __init__(self) -> None:
        self.users: dict[str, User] = {USER_A.id: USER_A, USER_B.id: USER_B}
        self.grants: dict[str, dict[str, Any]] = {}
        # #3992: signin_states, state_sha256 -> used_at (None while unused).
        self.signin_states: dict[str, datetime | None] = {}
        # #3997: authorization_codes and connector_tokens by sha256, users.terms_accepted_at,
        # and the clock their expiry reads (a test moves it).
        self.authorization_codes: dict[str, dict[str, Any]] = {}
        self.connector_tokens: dict[str, dict[str, Any]] = {}
        self.terms_accepted: dict[str, datetime] = {}
        self.now = lambda: datetime.now(tz=timezone.utc)

    async def get_user(self, user_id: str) -> User | None:
        return self.users.get(user_id)

    async def upsert_user(self, email: str, familysearch_id: str | None, *, max_users: int | None = None,
                          create: bool = True, accept_terms: bool = False) -> User:
        """PgStore.upsert_user's four steps (#3992), without the locks."""
        email = email.strip().lower()
        by_email = next((u for u in self.users.values() if u.email == email), None)
        user = next((u for u in self.users.values() if familysearch_id and u.familysearch_id == familysearch_id), None)
        if user is not None:
            if user.blocked_at is None and user.email != email:
                if by_email is not None:
                    raise EmailTaken(email)
                user = dataclasses.replace(user, email=email)
        elif by_email is not None:
            user = by_email
            if familysearch_id and user.familysearch_id and user.familysearch_id != familysearch_id:
                raise IdentityMismatch(email)
            if familysearch_id and not user.familysearch_id and user.blocked_at is None:
                user = dataclasses.replace(user, familysearch_id=familysearch_id)
        else:
            if not create:
                raise NoAccount(email)
            if max_users is not None and len(self.users) >= max_users:
                raise AdmissionRefused(email)
            user = User(f"usr_{len(self.users) + 1}", email, familysearch_id=familysearch_id or None)
        self.users[user.id] = user
        if accept_terms and user.blocked_at is None:
            self.terms_accepted.setdefault(user.id, self.now())
        return user

    async def create_signin_state(self, state_sha256: str) -> None:
        self.signin_states[state_sha256] = None

    async def signin_state_unused(self, state_sha256: str) -> bool:
        return state_sha256 in self.signin_states and self.signin_states[state_sha256] is None

    async def consume_signin_state(self, state_sha256: str) -> bool:
        if not await self.signin_state_unused(state_sha256):
            return False
        self.signin_states[state_sha256] = datetime.now(tz=timezone.utc)
        return True

    def block(self, user_id: str) -> None:
        """The operator's block (016): refused at sign-in and on every request."""
        self.users[user_id] = dataclasses.replace(self.users[user_id], blocked_at=datetime.now(tz=timezone.utc))

    async def revoke_sessions(self, user_id: str) -> None:
        now = datetime.now(tz=timezone.utc)
        self.users[user_id] = dataclasses.replace(self.users[user_id], sessions_revoked_at=now)
        # #3997: sign-out also ends the user's connector tokens and unexchanged codes.
        for token in self.connector_tokens.values():
            if token["user_id"] == user_id and token["ended_at"] is None:
                token["ended_at"] = now
        self.authorization_codes = {k: v for k, v in self.authorization_codes.items() if v["user_id"] != user_id}

    async def issue_authorization_code(self, code_sha256: str, user_id: str, pending: dict[str, Any],
                                       lifetime_s: int) -> None:
        """PgStore's, with a clock of its own (``self.now``) in place of Postgres's."""
        self.authorization_codes[code_sha256] = {
            "user_id": user_id, **{k: pending[k] for k in (
                "client_id", "redirect_uri", "redirect_uri_provided_explicitly", "code_challenge", "scopes", "resource",
            )},
            "expires_at": self.now() + timedelta(seconds=lifetime_s),
        }

    async def load_authorization_code(self, code_sha256: str) -> dict[str, Any] | None:
        row = self.authorization_codes.get(code_sha256)
        if row is None or row["expires_at"] <= self.now():
            return None
        return {k: v for k, v in row.items() if k != "expires_at"}

    async def exchange_authorization_code(self, code_sha256: str, token_sha256: str, lifetime_s: int) -> bool:
        row = self.authorization_codes.get(code_sha256)
        if row is None or row["expires_at"] <= self.now():
            return False
        del self.authorization_codes[code_sha256]
        self.connector_tokens[token_sha256] = {
            "user_id": row["user_id"], "client_id": row["client_id"], "scopes": row["scopes"],
            "resource": row["resource"], "expires_at": self.now() + timedelta(seconds=lifetime_s), "ended_at": None,
        }
        return True

    async def store_grant(self, user_id: str, access_token_enc: str, expires_at: datetime) -> None:
        old = self.grants.get(user_id, {})
        self.grants[user_id] = {
            "access_token_enc": access_token_enc,
            "expires_at": expires_at,
            "granted_at": datetime.now(tz=timezone.utc),
            "writes": old.get("writes", 0) + 1,
        }


def make_client(store: FakeStore, *, user: str | None = USER_A.id) -> httpx.AsyncClient:
    """A client signed in as ``user`` (a session cookie minted the way /auth/dev-login
    mints one); ``user=None`` sends no cookie."""
    application = create_app(store)
    cookies = {auth.COOKIE_NAME: auth.session_cookie_value(user)} if user else None
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://t", cookies=cookies)


AUTH_ENV = ("PUBLIC_URL", "SESSION_SECRET", "FS_TOKEN_ENC_KEY",
            "FAMILYSEARCH_WEB_ENABLED", "FAMILYSEARCH_CONFIG", "DEV_LOGIN", "GENEALOGY_MAX_USERS",
            "FS_REDIRECT_URI", "GENEALOGY_SIGNIN_CALLS_PER_MINUTE", "OAUTH_ISSUER")


@pytest.fixture(autouse=True)
def _clean_auth_env(monkeypatch):
    """A developer's shell can carry PUBLIC_URL, FAMILYSEARCH_WEB_ENABLED or DEV_LOGIN;
    each changes whether dev-login is on and so what every route test here means. Then
    DEV_LOGIN=true, as compose sets it."""
    for name in AUTH_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("DEV_LOGIN", "true")


# ── compose and the image ─────────────────────────────────────────────────────────

COMPOSE = PROTO / "docker-compose.yml"


def _compose() -> dict:
    return yaml.safe_load(COMPOSE.read_text(encoding="utf-8"))


def _env(service: dict) -> dict[str, str]:
    raw = service.get("environment") or {}
    if isinstance(raw, dict):
        return {str(k): str(v) for k, v in raw.items()}
    return dict(str(item).partition("=")[::2] for item in raw)


def test_web_service_is_published_and_depends_on_postgres_and_the_migration_only():
    web = _compose()["services"]["web"]
    assert web["container_name"] == "proto-web"
    assert web["ports"], "the browser reaches the tier from the host"
    assert all(str(p).startswith("127.0.0.1:") for p in web["ports"]), "dev-login signs anyone in: publish on loopback only"
    assert web["depends_on"] == {
        "postgres": {"condition": "service_healthy"},
        "migrate": {"condition": "service_completed_successfully"},
    }, "U9: the tier runs no DDL, so it starts once the one-shot has migrated"


def test_web_build_context_carries_grants_sql_and_the_client_config():
    """The context is the repo root (like the tools image) so the image can carry the
    engine's familysearch.json, the client id's sole source. The paths are checked against
    the repo too, so a moved file reds here and not in `docker build`."""
    web = _compose()["services"]["web"]
    assert web["build"] == {"context": "../../..", "dockerfile": "apps/server/proto/web/Dockerfile"}
    repo = PROTO.parents[2]
    assert (repo / web["build"]["dockerfile"]).is_file()
    stages = _dockerfile_stages(PROTO / "web" / "Dockerfile")
    assert list(stages) == [""], "one stage: the tier"
    copies, _ = _copies(stages[""])
    for module in ("grants.py", "migrate.py", "pg_credentials.py"):
        assert copies[f"apps/server/proto/{module}"] == "./", module
    assert copies["apps/server/proto/sql"] == "./sql"
    assert copies["apps/server/proto/web"] == "./web"
    assert copies["packages/engine/mcp-server/config/familysearch.json"] == "./config/familysearch.json"
    for src in copies:
        assert (repo / src).exists(), f"the web Dockerfile copies {src}, which is not in the repo"
    # ./config/familysearch.json under WORKDIR /app is the path web/auth.py looks at first.
    assert auth.CLIENT_CONFIG_CANDIDATES[0].relative_to(auth.PROTO_DIR).as_posix() == "config/familysearch.json"


def _dockerfile_stages(path: Path) -> dict[str, list[str]]:
    """Logical lines (comments dropped, continuations joined) per stage, keyed by the
    stage's AS name ('' for an unnamed one)."""
    text = "\n".join(ln for ln in path.read_text(encoding="utf-8").splitlines() if not ln.lstrip().startswith("#"))
    stages: dict[str, list[str]] = {}
    current: list[str] = []
    for line in (" ".join(ln.split()) for ln in text.replace("\\\n", " ").splitlines()):
        if not line:
            continue
        if line.startswith("FROM "):
            m = re.search(r" AS (\S+)$", line, re.I)
            current = stages.setdefault(m.group(1) if m else "", [])
        current.append(line)
    return stages


def _copies(lines: list[str]) -> tuple[dict[str, str], dict[str, str]]:
    """(source -> dest for the build context, source -> dest for COPY --from=<stage>)."""
    context: dict[str, str] = {}
    staged: dict[str, str] = {}
    for line in lines:
        if not line.startswith("COPY "):
            continue
        words = line.split()[1:]
        flags = [w for w in words if w.startswith("--")]
        *srcs, dest = [w for w in words if not w.startswith("--")]
        target = staged if any(f.startswith("--from=") for f in flags) else context
        target.update(dict.fromkeys(srcs, dest))
    return context, staged


def test_the_start_line_reaches_the_container_log():
    """uvicorn configures only its own loggers: without a handler of its own, proto.web's
    INFO start line is dropped in the container while caplog still sees it here."""
    import logging

    assert app.log.handlers, "proto.web has no handler: its INFO lines never reach the log"
    assert app.log.getEffectiveLevel() <= logging.INFO


async def test_docs_and_openapi_are_off():
    async with make_client(FakeStore(), user=None) as c:
        for path in ("/docs", "/redoc", "/openapi.json", "/docs/oauth2-redirect"):
            assert (await c.get(path)).status_code == 404, path


async def test_a_forged_or_unknown_cookie_is_401():
    store = FakeStore()
    async with make_client(store, user="usr_nobody") as c:
        assert (await c.get("/api/account")).status_code == 401
    forged = auth.session_cookie_value(USER_A.id) + "x"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app(store)), base_url="http://t",
                                 cookies={auth.COOKIE_NAME: forged}) as c:
        assert (await c.get("/api/account")).status_code == 401


# ── U10: /api/health as readiness ────────────────────────────────────────────────


class SilentPostgres:
    """A local listener that accepts and never answers: a blackholed Postgres, no
    network. ``accepted`` counts the connections the probes opened."""

    hang_up = False

    def __init__(self) -> None:
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(16)
        self.sock.settimeout(0.05)
        self.port = self.sock.getsockname()[1]
        self.accepted: list[socket.socket] = []
        self.stopped = threading.Event()
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self) -> None:
        while not self.stopped.is_set():
            try:
                conn, _ = self.sock.accept()
            except (TimeoutError, socket.timeout):
                continue
            except OSError:
                return
            if self.hang_up:
                conn.close()
            else:
                self.accepted.append(conn)

    @property
    def dsn(self) -> str:
        return f"postgresql://probeuser:secretpw@127.0.0.1:{self.port}/proto"

    def close(self) -> None:
        self.stopped.set()
        self.sock.close()
        for conn in self.accepted:
            conn.close()


@pytest.fixture
def silent_pg():
    pg = SilentPostgres()
    yield pg
    pg.close()


class RefusingPostgres(SilentPostgres):
    """A local listener that hangs up on every connection at once: a Postgres that is down
    and says so fast on every OS. Port 1 is not that on Windows, which retries a refused
    loopback connect for about two seconds, past ``READY_TIMEOUT_S``."""

    hang_up = True


@pytest.fixture
def refused_pg():
    pg = RefusingPostgres()
    yield pg
    pg.close()


REFUSED_DSN = "postgresql://probeuser:secretpw@127.0.0.1:1/proto"
HEALTH_KEYS = {"ok", "tier", "base_path"}


class ReadyStore(FakeStore):
    """A FakeStore with the optional probe, answering ``check``."""

    def __init__(self, check: dict[str, Any]) -> None:
        super().__init__()
        self.check = check

    async def check_ready(self, timeout_s: float | None = None) -> dict[str, Any]:
        return {"ok": self.check["ok"], "checks": {"postgres": self.check}}


async def test_health_is_503_when_the_store_is_not_ready():
    store = ReadyStore({"ok": False, "error": "OperationalError"})
    async with make_client(store, user=None) as c:
        r = await c.get("/api/health")
    body = r.json()
    assert r.status_code == 503 and HEALTH_KEYS <= set(body) and body["ok"] is False
    assert body["checks"] == {"postgres": {"ok": False, "error": "OperationalError"}}


async def test_health_is_200_with_checks_when_ready():
    async with make_client(ReadyStore({"ok": True}), user=None) as c:
        r = await c.get("/api/health")
    assert r.status_code == 200 and r.json()["checks"] == {"postgres": {"ok": True}}
    async with make_client(FakeStore(), user=None) as c:
        r = await c.get("/api/health")
    assert r.status_code == 200 and "checks" not in r.json(), "a store with no probe keeps today's body"


async def test_health_that_raises_is_503_not_500():
    class Broken(FakeStore):
        async def check_ready(self, timeout_s=None):
            raise RuntimeError("probe exploded")

    async with make_client(Broken(), user=None) as c:
        r = await c.get("/api/health")
    assert r.status_code == 503 and "checks" not in r.json() and HEALTH_KEYS <= set(r.json())


def test_the_tier_logs_its_info_lines_under_a_bare_interpreter():
    """uvicorn configures only its own loggers; an ok health transition is an info line,
    and the live stack showed none until proto.web had its own handler."""
    import subprocess

    code = (
        "import asyncio, sys; sys.path.insert(0, sys.argv[1]); from web import app\n"
        "store = app.PgStore(sys.argv[2])\n"
        "async def fake(): return None\n"
        "store._probe_postgres = fake\n"
        "asyncio.run(store.check_ready())\n"
    )
    out = subprocess.run([sys.executable, "-c", code, str(PROTO), REFUSED_DSN], capture_output=True,
                         text=True, encoding="utf-8", timeout=60)
    assert out.returncode == 0, out.stderr
    assert "ev=health check=postgres ok=true" in out.stderr, out.stderr


async def test_pgstore_check_ready_fails_fast_on_refused_and_silent_postgres(refused_pg, silent_pg):
    refused = await app.PgStore(refused_pg.dsn).check_ready()
    assert refused == {"ok": False, "checks": {"postgres": {"ok": False, "error": "OperationalError"}}}
    started = time.monotonic()
    silent = await app.PgStore(silent_pg.dsn).check_ready(timeout_s=0.3)
    elapsed = time.monotonic() - started
    assert silent["checks"]["postgres"] == {"ok": False, "error": "TimeoutError"}
    assert elapsed < 0.8, f"{elapsed:.2f}s: psycopg's own connect_timeout decided, not the race"
    for report in (refused, silent):
        raw = json.dumps(report)
        assert "probeuser" not in raw and "127.0.0.1" not in raw and "secretpw" not in raw


# ── U29: credentials from SAS, re-resolved on an invalid password ────────────────


class AuthFailPostgres(SilentPostgres):
    """A local listener that refuses every startup packet with libpq's invalid-password
    ErrorResponse (28P01), declining SSL and GSS encryption first."""

    def _accept(self) -> None:
        while not self.stopped.is_set():
            try:
                conn, _ = self.sock.accept()
            except (TimeoutError, socket.timeout):
                continue
            except OSError:
                return
            self.accepted.append(conn)
            threading.Thread(target=self._refuse, args=(conn,), daemon=True).start()

    @staticmethod
    def _refuse(conn: socket.socket) -> None:
        try:
            conn.settimeout(5)
            while True:
                head = conn.recv(8, socket.MSG_WAITALL)
                if len(head) < 8:
                    return
                length, code = int.from_bytes(head[:4], "big"), int.from_bytes(head[4:], "big")
                if length > 8:
                    conn.recv(length - 8, socket.MSG_WAITALL)
                if code in (80877103, 80877104):  # SSLRequest, GSSENCRequest
                    conn.sendall(b"N")
                    continue
                fields = b"".join(k + v.encode() + b"\0" for k, v in (
                    (b"S", "FATAL"), (b"V", "FATAL"), (b"C", "28P01"),
                    (b"M", 'password authentication failed for user "probeuser"'),
                )) + b"\0"
                conn.sendall(b"E" + (len(fields) + 4).to_bytes(4, "big") + fields)
                return
        except OSError:
            return
        finally:
            conn.close()


@pytest.fixture
def auth_fail_pg():
    pg = AuthFailPostgres()
    yield pg
    pg.close()


def _sas_object(port: int, password: str) -> dict[str, str]:
    return {"fchUser": "probeuser", "fchPassword": password,
            "fchDbConnectUrl": f"jdbc:postgresql://127.0.0.1:{port}/proto?ssl=true"}


def _record_async_connects(monkeypatch) -> list[str]:
    import psycopg

    tried: list[str] = []
    real = psycopg.AsyncConnection.connect

    async def connect(dsn, **kw):
        tried.append(dsn)
        return await real(dsn, **kw)

    monkeypatch.setattr(psycopg.AsyncConnection, "connect", connect)
    return tried


async def test_pgstore_reresolves_after_28P01(monkeypatch, auth_fail_pg, refused_pg):
    """The first SAS object points at a server that rejects its password; the store fetches
    again and retries once, with the second object's DSN."""
    import psycopg
    import pg_credentials

    objects = [_sas_object(auth_fail_pg.port, "old-pw-1"), _sas_object(refused_pg.port, "new-pw-2")]
    fetched: list[str] = []

    def fetch(name: str) -> dict[str, str]:
        fetched.append(name)
        return objects[len(fetched) - 1]

    tried = _record_async_connects(monkeypatch)
    creds = pg_credentials.PgCredentials(mode="sas", sas_object="fch-web", fetch=fetch, min_interval_s=0)
    store = app.PgStore(creds)
    with pytest.raises(psycopg.OperationalError) as caught:
        await store._probe_postgres()
    first, second = (pg_credentials.jdbc_to_dsn(o) for o in objects)
    assert tried == [first, second], "one retry, with the re-resolved DSN"
    assert fetched == ["fch-web", "fch-web"]
    assert not pg_credentials.is_auth_failure(caught.value), "the retry reached the second server"
    assert store.dsn == second


async def test_pgstore_does_not_reresolve_an_environment_dsn(monkeypatch, auth_fail_pg):
    import psycopg

    tried = _record_async_connects(monkeypatch)
    dsn = f"postgresql://probeuser:pw@127.0.0.1:{auth_fail_pg.port}/proto"
    with pytest.raises(psycopg.OperationalError):
        await app.PgStore(dsn)._probe_postgres()
    assert tried == [dsn]


async def test_pgstore_sas_outage_is_the_tiers_own_unavailable_error(caplog):
    """A5: the store raises the top-level ``pg_credentials`` module's error (the one the web
    image ships), readiness labels it, and the SAS client's message never surfaces."""
    import logging
    import pg_credentials

    assert app.pg_credentials is pg_credentials
    caplog.set_level(logging.DEBUG)

    def fetch(name: str) -> dict[str, str]:
        raise RuntimeError("sas said token=leaky-secret-9")

    store = app.PgStore(pg_credentials.PgCredentials(mode="sas", sas_object="fch-web", fetch=fetch))
    with pytest.raises(pg_credentials.PgCredentialsUnavailable):
        await store._connect()
    report = await store.check_ready(timeout_s=2)
    assert report["checks"]["postgres"] == {"ok": False, "error": "PgCredentialsUnavailable"}
    assert "leaky-secret-9" not in json.dumps(report) and "leaky-secret-9" not in caplog.text


async def test_lifespan_refuses_a_malformed_sas_object_and_listens_through_a_sas_outage(monkeypatch):
    """D5: an unusable SAS object refuses start-up; an unreachable SAS does not."""
    import pg_credentials

    monkeypatch.delenv("PG_DSN", raising=False)
    monkeypatch.setenv("PG_SAS_OBJECT", "fch-web")
    monkeypatch.setattr(pg_credentials, "sas_installed", lambda: True)
    monkeypatch.setattr(pg_credentials, "_fetch_sas_object",
                        lambda name: {"fchUser": "u", "fchPassword": "zz-web-pw"})
    application = create_app(store=FakeStore())
    with pytest.raises(RuntimeError, match="fchDbConnectUrl") as exc:
        async with application.router.lifespan_context(application):
            pytest.fail("listened with an unusable SAS object")
    assert "zz-web-pw" not in str(exc.value)

    def down(name):
        raise TimeoutError("sas down")
    monkeypatch.setattr(pg_credentials, "_fetch_sas_object", down)
    application = create_app(store=FakeStore())
    async with application.router.lifespan_context(application):
        assert application.state.pg_creds is not None


async def test_concurrent_health_share_one_probe(monkeypatch, silent_pg):
    monkeypatch.setattr(app, "READY_TIMEOUT_S", 0.3)
    async with make_client(app.PgStore(silent_pg.dsn), user=None) as c:
        replies = await asyncio.gather(*(c.get("/api/health") for _ in range(3)))
    accepted = len(silent_pg.accepted)
    assert [r.status_code for r in replies] == [503, 503, 503]
    assert all(r.json()["checks"]["postgres"] == {"ok": False, "error": "TimeoutError"} for r in replies)
    assert accepted == 1, f"{accepted} connections: a stalled host must cost one, not one per probe"


# ── U28: a path prefix on PUBLIC_URL ────────────────────────────────────────────

PREFIX = "/service/search/agent-tools/web"


async def test_health_reports_the_base_path(monkeypatch):
    async with make_client(FakeStore(), user=None) as c:
        assert (await c.get("/api/health")).json()["base_path"] == ""
    monkeypatch.setenv("PUBLIC_URL", f"https://edge.test{PREFIX}/")
    async with make_client(FakeStore(), user=None) as c:
        assert (await c.get("/api/health")).json()["base_path"] == PREFIX


async def test_an_x_orig_base_mismatch_warns_once_per_process(monkeypatch, caplog):
    monkeypatch.setenv("PUBLIC_URL", f"http://edge.test{PREFIX}")
    with caplog.at_level("WARNING", logger="proto.web"):
        async with make_client(FakeStore(), user=None) as c:
            await c.get("/api/health", headers={"X-Orig-Base": f"{PREFIX}/"})
            await c.get("/api/health")
            assert not [r for r in caplog.records if "prefix_mismatch" in r.message], "a match is silent"
            await c.get("/api/health", headers={"X-Orig-Base": "/service/search/agent-tools/other"})
            await c.get("/api/health", headers={"X-Orig-Base": "/elsewhere"})
    lines = [r.message for r in caplog.records if "ev=prefix_mismatch" in r.message]
    assert len(lines) == 1 and "agent-tools/other" in lines[0], lines


@pytest.mark.parametrize("public_url, prefix", [(f"https://edge.test{PREFIX}", PREFIX), ("https://edge.test", "")])
async def test_a_trailing_slash_redirect_stays_under_the_prefix_and_relative(monkeypatch, public_url, prefix):
    # FS112 u28-web, 2026-10-31: the edge strips the prefix and the load balancer speaks http, so
    # Starlette's slash redirect answered `http://<host>/api/health` -- off the prefix, and http.
    monkeypatch.setenv("PUBLIC_URL", public_url)
    async with make_client(FakeStore(), user=None) as c:
        for path, want in (("/api/health/", f"{prefix}/api/health"),
                           ("/auth/config/?x=1&y=2", f"{prefix}/auth/config?x=1&y=2")):
            r = await c.get(path, headers={"Host": "integration.example.org"}, follow_redirects=False)
            assert r.status_code == 307 and r.headers["location"] == want, (path, r.headers.get("location"))


@pytest.mark.parametrize("location, host, base, want", [
    ("http://h.test/api/health", "h.test", "", "/api/health"),
    ("https://h.test/p/x?q=1", "h.test", "", "/p/x?q=1"),
    ("http://h.test", "h.test", "", "/"),
    ("http://h.test/api/health", "h.test", PREFIX, f"{PREFIX}/api/health"),
    ("http://h.test", "h.test", PREFIX, f"{PREFIX}/"),
    (f"https://h.test{PREFIX}/", "h.test", PREFIX, f"{PREFIX}/"),
    (f"https://h.test{PREFIX}", "h.test", PREFIX, PREFIX),
    (f"https://h.test{PREFIX}x/y", "h.test", PREFIX, f"{PREFIX}{PREFIX}x/y"),
    ("https://ident.example.org/authorize?a=1", "h.test", PREFIX, "https://ident.example.org/authorize?a=1"),
    ("http://h.test:8085/x", "h.test", PREFIX, "http://h.test:8085/x"),
    ("/already/relative", "h.test", PREFIX, "/already/relative"),
    ("http://h.test/x", None, PREFIX, "http://h.test/x"),
    ("http://h.test/#/x", "h.test", "", "/#/x"),
    ("http://h.test/?a=1#/s/x", "h.test", PREFIX, f"{PREFIX}/?a=1#/s/x"),
])
def test_self_redirects_become_root_relative_under_the_prefix_and_others_are_untouched(location, host, base, want):
    assert app._relative_self_location(location, host, base) == want


def test_redact_scrubs_a_password_read_from_sas():
    """A message that quotes a SAS password outside the URL shape still loses it."""
    import pg_credentials

    creds = pg_credentials.PgCredentials(mode="sas", sas_object="fch-web", fetch=lambda name: {
        "fchUser": "u", "fchPassword": "p@ss w/rd-31", "fchDbConnectUrl": "jdbc:postgresql://db:5432/proto"})
    creds.dsn()
    out = app.redact("server said p@ss w/rd-31 and p%40ss%20w%2Frd-31 for host=db")
    assert "p@ss w/rd-31" not in out and "p%40ss%20w%2Frd-31" not in out and "host=db" in out
