"""U2: FamilySearch sign-in on the web tier (proto/web/auth.py).

Offline. The FamilySearch round-trip is monkeypatched at ``auth.exchange_code`` /
``auth.fetch_identity``; the routes run against ``FakeStore``. The user and token SQL the
real ``PgStore`` runs is exercised against a scripted connection further down, because
every route test drives the fake and a fake that mirrored the wrong rule would keep them
all green.
"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from tests.test_proto_web import (  # noqa: F401  (refused_pg and silent_pg are fixtures)
    AUTH_ENV, PROTO, USER_A, USER_B, FakeStore, make_client, refused_pg, silent_pg,
)
from web import app, auth, connector_auth
from web.app import EmailTaken, IdentityMismatch, create_app

FS_ID = "MMMM-AAA"


@pytest.fixture(autouse=True)
def _clean_auth_env(monkeypatch):
    for name in AUTH_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("DEV_LOGIN", "true")


@pytest.fixture
def fs_on(monkeypatch):
    """FamilySearch sign-in configured, with the repo's bundled client config and the real
    secrets ``preflight`` demands whenever sign-in is on."""
    monkeypatch.setenv("FAMILYSEARCH_WEB_ENABLED", "true")
    monkeypatch.setenv("SESSION_SECRET", "s" * 32)
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", "k" * 32)
    return monkeypatch


def _fake_fs(monkeypatch, *, email: str = "a@example.org", fs_id: str = FS_ID,
             refresh: str | None = "refresh-1", access: str = "access-1") -> list[str]:
    calls: list[str] = []

    async def exchange_code(code, verifier):
        calls.append(f"exchange {code} {verifier}")
        body = {"access_token": access}
        if refresh is not None:
            body["refresh_token"] = refresh
        return body

    async def fetch_identity(access_token):
        calls.append(f"identity {access_token}")
        return {"id": fs_id, "email": email}

    monkeypatch.setattr(auth, "exchange_code", exchange_code)
    monkeypatch.setattr(auth, "fetch_identity", fetch_identity)
    return calls


def _client(store: FakeStore, *, oauth: str | None = None, session_user: str | None = None) -> httpx.AsyncClient:
    cookies = {}
    if oauth is not None:
        cookies[auth.FS_OAUTH_COOKIE] = oauth
    if session_user is not None:
        cookies[auth.COOKIE_NAME] = auth.session_cookie_value(session_user)
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app(store)),
                             base_url="http://t", cookies=cookies)


async def _callback(store: FakeStore, *, state: str = "st", sent_state: str | None = None) -> httpx.Response:
    """A plain sign-in's callback, with the state record ``/auth/familysearch/login`` would
    have written."""
    store.signin_states.setdefault(auth.state_sha256(state), None)
    oauth = auth.oauth_state_cookie("verifier-1", state)
    async with _client(store, oauth=oauth) as c:
        return await c.get("/callback", params={"code": "code-1", "state": sent_state or state})


@pytest.fixture
def connector_on(fs_on):
    """The connector's authorization server on, at the default PUBLIC_URL."""
    fs_on.setenv("OAUTH_ISSUER", auth.DEFAULT_PUBLIC_URL)
    return fs_on


CHALLENGE = "c" * 43
PENDING = {
    "client_id": connector_auth.CLAUDE_CLIENT_ID, "redirect_uri": connector_auth.CLAUDE_REDIRECT_URI,
    "redirect_uri_provided_explicitly": True, "code_challenge": CHALLENGE, "scopes": [connector_auth.SCOPE],
    "state": "client-state", "resource": f"{auth.DEFAULT_PUBLIC_URL}/mcp",
}


async def _connector_callback(store: FakeStore, *, state: str = "st") -> httpx.Response:
    """The callback of a sign-in the connector's consent page started: the one flow that
    creates a user."""
    store.signin_states.setdefault(auth.state_sha256(state), None)
    oauth = auth.connector_state_cookie("verifier-1", state, PENDING)
    async with _client(store, oauth=oauth) as c:
        return await c.get("/callback", params={"code": "code-1", "state": state})


# ── the callback ────────────────────────────────────────────────────────────────


async def test_a_plain_sign_in_creates_no_user_and_writes_nothing(fs_on):
    _fake_fs(fs_on, email="stranger@example.org")
    store = FakeStore()
    before = dict(store.users)
    r = await _callback(store)
    assert r.status_code == 403 and "no account here yet" in r.text
    assert store.users == before and store.grants == {} and auth.COOKIE_NAME not in r.cookies


async def test_the_connectors_sign_in_creates_an_account_it_has_never_seen(connector_on):
    _fake_fs(connector_on, email="stranger@example.org")
    store = FakeStore()
    r = await _connector_callback(store)
    assert r.status_code == 302, r.text
    assert r.headers["location"].startswith(connector_auth.CLAUDE_REDIRECT_URI)
    user = next(u for u in store.users.values() if u.email == "stranger@example.org")
    assert user.id in store.grants and auth.COOKIE_NAME in r.cookies


@pytest.mark.parametrize("case", ["mismatch", "missing-cookie", "forged-cookie"])
async def test_callback_state_problems_are_400_and_touch_nothing(fs_on, case):
    calls = _fake_fs(fs_on)
    store = FakeStore()
    if case == "mismatch":
        r = await _callback(store, sent_state="other")
    else:
        oauth = None if case == "missing-cookie" else auth.oauth_state_cookie("v", "st") + "x"
        async with _client(store, oauth=oauth) as c:
            r = await c.get("/callback", params={"code": "code-1", "state": "st"})
    assert r.status_code == 400
    assert calls == [] and store.grants == {}, "no code exchange before the state is proven"


async def test_callback_stores_the_access_token_as_ciphertext_and_no_refresh_token(fs_on):
    calls = _fake_fs(fs_on, access="access-plain", refresh="refresh-plain")
    store = FakeStore()
    r = await _callback(store)
    assert r.status_code in (302, 307), r.text
    assert r.headers["location"] == "http://127.0.0.1:8085/"
    assert calls == ["exchange code-1 verifier-1", "identity access-plain"]
    user = next(u for u in store.users.values() if u.email == "a@example.org")
    assert user.familysearch_id == FS_ID
    grant = store.grants[user.id]
    stored = grant["access_token_enc"]
    assert stored.startswith("gAAAAA") and "access-plain" not in stored
    assert auth.decrypt(stored) == "access-plain"
    assert not any(auth.decrypt(v) == "refresh-plain" for v in grant.values() if isinstance(v, str)), \
        "nothing refreshes, so the refresh token is never stored"
    assert grant["granted_at"] is not None and grant["writes"] == 1
    cookie = auth.read_session_cookie(r.cookies.get(auth.COOKIE_NAME))
    assert cookie and cookie["uid"] == user.id


async def test_callback_refuses_a_second_fs_account_for_an_existing_email(fs_on):
    store = FakeStore()
    _fake_fs(fs_on, fs_id=FS_ID)
    assert (await _callback(store)).status_code in (302, 307)
    user_id = next(u.id for u in store.users.values() if u.email == "a@example.org")
    grant_before = dict(store.grants[user_id])
    _fake_fs(fs_on, fs_id="ZZZZ-999", access="attacker-access")
    r = await _callback(store, state="st2")
    assert r.status_code == 403 and "different FamilySearch" in r.text
    assert store.grants[user_id] == grant_before, "the refused sign-in must not overwrite the grant"
    assert auth.COOKIE_NAME not in r.cookies


async def test_a_second_sign_in_replaces_the_access_token_and_restarts_granted_at(fs_on):
    store = FakeStore()
    _fake_fs(fs_on, access="access-1")
    await _callback(store)
    user_id = next(u.id for u in store.users.values() if u.email == "a@example.org")
    first = dict(store.grants[user_id])
    time.sleep(0.01)
    _fake_fs(fs_on, access="access-2")
    await _callback(store, state="st2")
    second = store.grants[user_id]
    assert auth.decrypt(second["access_token_enc"]) == "access-2"
    assert second["granted_at"] > first["granted_at"]


async def test_familysearch_login_redirects_with_pkce_and_sets_the_state_cookie(fs_on):
    store = FakeStore()
    async with _client(store) as c:
        r = await c.get("/auth/familysearch/login")
    assert r.status_code in (302, 307)
    q = parse_qs(urlparse(r.headers["location"]).query)
    assert q["client_id"] == ["fs-internal-dev-key-000262"]
    assert q["redirect_uri"] == ["http://127.0.0.1:8085/callback"]
    assert q["code_challenge_method"] == ["S256"]
    assert "scope" not in q, "nothing refreshes, so no offline_access"
    state = auth.read_oauth_state_cookie(r.cookies.get(auth.FS_OAUTH_COOKIE))
    assert state and state["state"] == q["state"][0]


async def test_familysearch_login_is_501_when_not_configured():
    async with _client(FakeStore()) as c:
        assert (await c.get("/auth/familysearch/login")).status_code == 501


# ── U28: a path prefix on PUBLIC_URL ────────────────────────────────────────────

PREFIX = "/service/search/agent-tools/web"


@pytest.fixture
def prefixed(fs_on):
    fs_on.setenv("PUBLIC_URL", f"http://edge.test{PREFIX}/")
    return fs_on


def _cookie_paths(r: httpx.Response) -> dict[str, str]:
    """Set-Cookie name -> its Path attribute."""
    out = {}
    for line in r.headers.get_list("set-cookie"):
        name = line.split("=", 1)[0]
        attrs = {k.strip().lower(): v for k, _, v in (a.partition("=") for a in line.split(";")[1:])}
        out[name] = attrs.get("path")
    return out


def test_base_path_and_cookie_path_follow_public_url(monkeypatch):
    assert (auth.base_path(), auth.cookie_path()) == ("", "/")
    monkeypatch.setenv("PUBLIC_URL", f"https://edge.test{PREFIX}/")
    assert (auth.base_path(), auth.cookie_path()) == (PREFIX, PREFIX)
    assert auth.cookie_kwargs()["path"] == PREFIX


@pytest.mark.parametrize("url", [
    "http://127.0.0.1:8085/?x=1",
    f"http://edge.test{PREFIX}?x=1",
    f"https://edge.test{PREFIX}#frag",
    "http://edge.test/a b",
    "http://edge.test/a<b",
    'http://edge.test/a"b',
    "http://edge.test/a/../b",
    "http://edge.test/./a",
])
def test_a_bad_public_url_path_refuses_at_any_scheme(monkeypatch, url):
    monkeypatch.setenv("PUBLIC_URL", url)
    with pytest.raises(RuntimeError, match="Refusing to start: PUBLIC_URL"):
        auth.preflight()
    with pytest.raises(RuntimeError, match="Refusing to start: PUBLIC_URL"):
        create_app(FakeStore())


def test_redirect_target_keeps_the_prefix_and_its_trailing_slash(prefixed):
    assert auth.redirect_target() == f"http://edge.test{PREFIX}/"


async def test_familysearch_login_under_a_prefix_carries_it_in_redirect_uri_and_cookie_path(prefixed):
    assert auth.redirect_uri() == f"http://edge.test{PREFIX}/callback"
    async with _client(FakeStore()) as c:
        r = await c.get("/auth/familysearch/login")
    assert parse_qs(urlparse(r.headers["location"]).query)["redirect_uri"] == [f"http://edge.test{PREFIX}/callback"]
    assert _cookie_paths(r) == {auth.FS_OAUTH_COOKIE: PREFIX}


async def test_callback_under_a_prefix_lands_and_scopes_both_cookies_to_it(prefixed):
    _fake_fs(prefixed)
    store = FakeStore()
    r = await _callback(store)
    assert r.status_code in (302, 307), r.text
    assert r.headers["location"] == f"http://edge.test{PREFIX}/"
    assert _cookie_paths(r) == {auth.COOKIE_NAME: PREFIX, auth.FS_OAUTH_COOKIE: PREFIX}
    deleted = [ln for ln in r.headers.get_list("set-cookie") if ln.startswith(f"{auth.FS_OAUTH_COOKIE}=")]
    assert len(deleted) == 1 and "Max-Age=0" in deleted[0], "the state cookie is deleted at the path it was set"


async def test_dev_login_and_logout_scope_the_cookie_to_the_prefix(monkeypatch):
    monkeypatch.setenv("PUBLIC_URL", f"http://edge.test{PREFIX}")
    async with _client(FakeStore()) as c:
        login = await c.post("/auth/dev-login", json={})
        assert login.status_code == 200 and _cookie_paths(login) == {auth.COOKIE_NAME: PREFIX}
        out = await c.post("/auth/logout")
    assert _cookie_paths(out) == {auth.COOKIE_NAME: PREFIX}
    assert "Max-Age=0" in out.headers["set-cookie"]


async def test_cookies_stay_at_the_root_without_a_prefix(fs_on):
    async with _client(FakeStore()) as c:
        assert _cookie_paths(await c.get("/auth/familysearch/login")) == {auth.FS_OAUTH_COOKIE: "/"}
        assert _cookie_paths(await c.post("/auth/logout")) == {auth.COOKIE_NAME: "/"}


# ── sessions: cookie, logout, dev-login ──────────────────────────────────────────


async def test_logout_revokes_existing_cookie():
    store = FakeStore()
    old = auth.session_cookie_value(USER_A.id, iat=time.time() - 60)
    app_ = create_app(store)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app_), base_url="http://t",
                                 cookies={auth.COOKIE_NAME: old}) as c:
        assert (await c.get("/api/account")).status_code == 200
        assert (await c.post("/auth/logout")).json() == {"ok": True}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app_), base_url="http://t",
                                 cookies={auth.COOKIE_NAME: old}) as c:
        assert (await c.get("/api/account")).status_code == 401, "a copied cookie outlives the logout"
    fresh = auth.session_cookie_value(USER_A.id, iat=time.time() + 1)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app_), base_url="http://t",
                                 cookies={auth.COOKIE_NAME: fresh}) as c:
        assert (await c.get("/api/account")).status_code == 200, "signing in again works"


async def test_dev_login_signs_in_distinct_patrons_and_sets_the_cookie():
    store = FakeStore()
    async with _client(store) as c:
        a = await c.post("/auth/dev-login", json={"email": "One@Example.org"})
        assert a.status_code == 200 and a.json()["email"] == "one@example.org"
        assert (await c.get("/api/account")).json()["accountId"] == a.json()["id"]
        blank = (await c.post("/auth/dev-login", json={})).json()
    assert blank["email"] == auth.DEV_LOGIN_EMAIL and blank["id"] != a.json()["id"]


@pytest.mark.parametrize("env", [{"FAMILYSEARCH_WEB_ENABLED": "true"},
                                 {"PUBLIC_URL": "https://search.example.org",
                                  "SESSION_SECRET": "s" * 32, "FS_TOKEN_ENC_KEY": "k" * 32}])
async def test_dev_login_disabled_when_fs_configured_or_https(monkeypatch, env):
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    store = FakeStore()
    async with _client(store) as c:
        assert (await c.get("/auth/config")).json()["devLogin"] is False
        assert (await c.post("/auth/dev-login", json={"email": "x@y.z"})).status_code == 403
    assert all(u.email != "x@y.z" for u in store.users.values())


@pytest.mark.parametrize("value", [None, "", "false", "1", "yes", "on"])
async def test_dev_login_is_opt_in(monkeypatch, value):
    """U13: FamilySearch off and PUBLIC_URL unset (http) is what a deployed host that forgot
    both looks like; without DEV_LOGIN=true it still offers no sign-in that takes any email."""
    if value is None:
        monkeypatch.delenv("DEV_LOGIN")
    else:
        monkeypatch.setenv("DEV_LOGIN", value)
    assert not auth.familysearch_enabled() and not auth.is_https()
    assert not auth.dev_login_enabled()
    store = FakeStore()
    async with _client(store) as c:
        assert (await c.get("/auth/config")).json()["devLogin"] is False
        assert (await c.post("/auth/dev-login", json={"email": "x@y.z"})).status_code == 403
    assert all(u.email != "x@y.z" for u in store.users.values())


@pytest.mark.parametrize("value", ["true", " TRUE ", "True"])
def test_dev_login_accepts_true_in_any_case(monkeypatch, value):
    monkeypatch.setenv("DEV_LOGIN", value)
    assert auth.dev_login_enabled()


# ── U10: the lifespan listens with Postgres down ─────────────────────────────────


@pytest.mark.parametrize("postgres", ["refused", "silent"])
async def test_the_lifespan_listens_with_postgres_down(monkeypatch, refused_pg, silent_pg, postgres):
    monkeypatch.setenv("PG_DSN", (refused_pg if postgres == "refused" else silent_pg).dsn)
    monkeypatch.setattr(app, "READY_TIMEOUT_S", 0.3)
    application = create_app()
    started = time.monotonic()
    async with application.router.lifespan_context(application):
        entered = time.monotonic() - started
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://t") as c:
            r = await c.get("/api/health")
    assert entered < 6, f"{entered:.1f}s: the inline step must keep to its budget"
    body = r.json()
    assert r.status_code == 503
    assert set(body["checks"]) == {"postgres", "schema"}, "the store is installed while Postgres is down"
    assert not any(check["ok"] for check in body["checks"].values()), body
    assert "probeuser" not in r.text and "127.0.0.1" not in r.text


# ── U29: PG_SAS_OBJECT ───────────────────────────────────────────────────────────


async def test_the_lifespan_reads_pg_from_sas(monkeypatch, refused_pg, caplog):
    """SAS set and PG_DSN unset: the store's credentials come from the SAS object, the tier
    listens with that Postgres down, and the password never reaches the body or the log."""
    import logging
    import pg_credentials

    caplog.set_level(logging.DEBUG)
    fetched: list[str] = []

    def fetch(name: str) -> dict[str, str]:
        fetched.append(name)
        return {"fchUser": "sasuser", "fchPassword": "rotating-pw-7",
                "fchDbConnectUrl": f"jdbc:postgresql://127.0.0.1:{refused_pg.port}/proto"}

    monkeypatch.delenv("PG_DSN", raising=False)
    monkeypatch.setenv("PG_SAS_OBJECT", "fch-web")
    monkeypatch.setattr(pg_credentials, "sas_installed", lambda: True)
    monkeypatch.setattr(pg_credentials, "_fetch_sas_object", fetch)
    monkeypatch.setattr(app, "READY_TIMEOUT_S", 0.3)
    application = create_app()
    async with application.router.lifespan_context(application):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://t") as c:
            r = await c.get("/api/health")
        store = application.state.store
        assert application.state.pg_creds is store.creds
        assert store.creds.mode == "sas" and store.dsn.endswith(f"@127.0.0.1:{refused_pg.port}/proto")
    assert r.status_code == 503 and not r.json()["checks"]["postgres"]["ok"]
    assert fetched and set(fetched) == {"fch-web"}
    assert "pg_credentials=SAS object fch-web" in caplog.text
    for text in (r.text, caplog.text):
        assert "rotating-pw-7" not in text and "sasuser" not in text


async def test_the_lifespan_refuses_both_pg_variables(monkeypatch):
    import pg_credentials

    monkeypatch.setenv("PG_DSN", "postgresql://u:p@127.0.0.1:1/proto")
    monkeypatch.setenv("PG_SAS_OBJECT", "fch-web")
    monkeypatch.setattr(pg_credentials, "sas_installed", lambda: True)
    monkeypatch.setattr(pg_credentials, "_fetch_sas_object", lambda name: pytest.fail("fetched"))
    application = create_app()
    with pytest.raises(RuntimeError, match="both PG_DSN and PG_SAS_OBJECT are set"):
        async with application.router.lifespan_context(application):
            pass
    assert getattr(application.state, "store", None) is None


async def test_the_lifespan_refuses_sas_without_the_client(monkeypatch):
    import pg_credentials

    monkeypatch.delenv("PG_DSN", raising=False)
    monkeypatch.setenv("PG_SAS_OBJECT", "fch-web")
    monkeypatch.setattr(pg_credentials, "sas_installed", lambda: False)
    application = create_app()
    with pytest.raises(RuntimeError, match="PG_SAS_OBJECT is set but the sas_client package is not installed"):
        async with application.router.lifespan_context(application):
            pass
    assert getattr(application.state, "store", None) is None


class FlakyStore(FakeStore):
    """The schema check fails its first call."""

    def __init__(self) -> None:
        super().__init__()
        self.calls = 0

    async def verify_schema(self) -> list[str]:
        self.calls += 1
        if self.calls == 1:
            raise OSError("connection refused")
        return ["001_schema.sql"]


async def test_a_failed_schema_check_turns_green_in_the_background(fs_on):
    fs_on.setattr(app, "STARTUP_BACKOFF_FIRST_S", 0.0)
    store = FlakyStore()
    fs_on.setattr(app, "PgStore", lambda dsn, **kw: store)
    application = create_app()
    cookies = {auth.COOKIE_NAME: auth.session_cookie_value(USER_A.id)}
    async with application.router.lifespan_context(application):
        assert application.state.startup == {"schema": "OSError"}, "the inline attempt failed"
        for _ in range(200):
            if application.state.startup == {"schema": "ok"}:
                break
            await asyncio.sleep(0.01)
        assert application.state.startup == {"schema": "ok"}, application.state.startup
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://t",
                                     cookies=cookies) as c:
            assert (await c.get("/api/account")).status_code == 200
            assert (await c.get("/api/health")).status_code == 200
    assert store.calls == 2


# ── encryption, preflight, the client config ────────────────────────────────────


def test_decrypt_soft_fails_to_none_under_wrong_key(monkeypatch):
    token = auth.encrypt("secret")
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", "another key")
    assert auth.decrypt(token) is None
    assert auth.decrypt("not ciphertext") is None
    assert auth.decrypt("café") is None


@pytest.mark.parametrize("secret, key", [("", ""), (auth.DEV_SESSION_SECRET, "k" * 32), ("s" * 32, auth.DEV_FS_TOKEN_ENC_KEY)])
def test_preflight_refuses_default_secrets_on_https(monkeypatch, secret, key):
    monkeypatch.setenv("PUBLIC_URL", "https://search.example.org")
    if secret:
        monkeypatch.setenv("SESSION_SECRET", secret)
    if key:
        monkeypatch.setenv("FS_TOKEN_ENC_KEY", key)
    with pytest.raises(RuntimeError, match="Refusing to start"):
        auth.preflight()


@pytest.mark.parametrize("secret, key", [
    (None, None),                                          # both unset
    ("", ""),                                              # both empty
    ("   ", "k" * 32),                                     # whitespace-only session secret
    (auth.DEV_SESSION_SECRET, "k" * 32),                   # default session secret
    ("s" * 32, None),                                      # key unset
    ("s" * 32, ""),                                        # key empty
    ("s" * 32, auth.DEV_FS_TOKEN_ENC_KEY),                 # default key
])
def test_preflight_refuses_default_secrets_on_http_when_familysearch_is_on(monkeypatch, secret, key):
    """Sign-in can run over http (a loopback PUBLIC_URL), so the scheme cannot be the only
    trigger: sign-in on stores patron grants and signs sessions."""
    monkeypatch.setenv("PUBLIC_URL", "http://127.0.0.1:1837")
    monkeypatch.setenv("FAMILYSEARCH_WEB_ENABLED", "true")
    for name, value in (("SESSION_SECRET", secret), ("FS_TOKEN_ENC_KEY", key)):
        if value is not None:
            monkeypatch.setenv(name, value)
    assert not auth.is_https()
    with pytest.raises(RuntimeError, match="Refusing to start: FAMILYSEARCH_WEB_ENABLED is on"):
        auth.preflight()


def test_preflight_passes_on_http_with_defaults_and_on_https_with_real_secrets(monkeypatch):
    # compose's dev-login tier: http, FamilySearch off, DEV_LOGIN on, every secret default.
    assert auth.dev_login_enabled() and not auth.familysearch_enabled()
    auth.preflight()
    monkeypatch.setenv("SESSION_SECRET", "")
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", auth.DEV_FS_TOKEN_ENC_KEY)
    auth.preflight()
    monkeypatch.setenv("PUBLIC_URL", "https://search.example.org")
    monkeypatch.setenv("SESSION_SECRET", "s" * 32)
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", "k" * 32)
    auth.preflight()


def test_preflight_passes_on_http_with_familysearch_on_and_real_secrets(monkeypatch):
    monkeypatch.setenv("PUBLIC_URL", "http://127.0.0.1:1837")
    monkeypatch.setenv("FAMILYSEARCH_WEB_ENABLED", "true")
    monkeypatch.setenv("SESSION_SECRET", "s" * 32)
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", "k" * 32)
    auth.preflight()


def test_the_fs_signin_overlay_requires_both_secrets():
    """The overlay turns sign-in on, so compose must refuse to start it on the base file's
    `${VAR:-}` (empty, hence the development default) before preflight has to."""
    import re

    import yaml

    overlay = yaml.safe_load((PROTO / "docker-compose.fs-signin.yml").read_text(encoding="utf-8"))
    env = overlay["services"]["web"]["environment"]
    assert env["FAMILYSEARCH_WEB_ENABLED"] == "true"
    for name in ("SESSION_SECRET", "FS_TOKEN_ENC_KEY"):
        assert re.fullmatch(rf"\$\{{{name}:\?[^}}]+\}}", str(env.get(name))), (name, env.get(name))


def test_fs_enabled_with_missing_client_config_fails_boot(monkeypatch, tmp_path):
    monkeypatch.setenv("FAMILYSEARCH_WEB_ENABLED", "true")
    monkeypatch.setenv("FAMILYSEARCH_CONFIG", str(tmp_path / "missing.json"))
    with pytest.raises(auth.ClientConfigError):
        auth.preflight()
    (tmp_path / "empty.json").write_text("{}", encoding="utf-8")
    monkeypatch.setenv("FAMILYSEARCH_CONFIG", str(tmp_path / "empty.json"))
    with pytest.raises(auth.ClientConfigError):
        auth.preflight()
    # Disabled, the same missing file is not an error: dev-login needs no client id.
    monkeypatch.setenv("FAMILYSEARCH_WEB_ENABLED", "false")
    auth.preflight()


def test_the_repo_client_config_is_found_without_configuration():
    assert auth.client_id() == "fs-internal-dev-key-000262"


# ── the real PgStore SQL, against a scripted connection ─────────────────────────


class ScriptedConn:
    """Records every statement; ``answer(sql)`` decides what fetchone returns."""

    def __init__(self, answer: Callable[[str], Any] = lambda sql: None) -> None:
        self.sql: list[str] = []
        self.params: list[tuple] = []
        self.answer = answer

    async def execute(self, sql, params=()):
        self.sql.append(" ".join(sql.split()))
        self.params.append(params)
        return self

    async def fetchone(self):
        return self.answer(self.sql[-1])

    async def fetchall(self):
        return []

    def transaction(self):
        class _Tx:
            async def __aenter__(self): return None
            async def __aexit__(self, *exc): return False
        return _Tx()

    async def __aenter__(self): return self
    async def __aexit__(self, *exc): return False


def _store(conn: ScriptedConn) -> app.PgStore:
    store = app.PgStore("postgresql://unused")

    async def connect():
        return conn

    store._connect = connect  # type: ignore[method-assign]
    return store


T0 = datetime(2026, 9, 29, tzinfo=timezone.utc)
SESSION_ROW = {"session_id": "sess_1", "project_id": "proj_1", "title": "t", "model": "m",
               "created_at": T0, "updated_at": T0, "owner_id": "usr_a", "retired_at": None}


async def test_pgstore_store_grant_upserts_the_access_token_only():
    """The sign-in's token write: one upsert of the ciphertext, which restarts granted_at on
    every sign-in. No refresh token column exists to write."""
    conn = ScriptedConn()
    await _store(conn).store_grant("usr_a", "gAAAAA-access", T0)
    (upsert,) = conn.sql
    assert "ON CONFLICT (user_id)" in upsert and "granted_at = now()" in upsert.split("DO UPDATE SET", 1)[1]
    assert "refresh" not in upsert
    assert conn.params[0] == ("usr_a", "gAAAAA-access", T0)


async def test_token_calls_send_the_browser_user_agent(monkeypatch):
    """Imperva's rules for ident differ by endpoint (handoff step 18, 2026-10-24), so the
    code exchange sends the browser UA."""
    agents: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        agents.append(request.headers.get("user-agent"))
        return httpx.Response(200, json={"access_token": "a", "refresh_token": "r"})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient",
                        lambda **kw: real_client(transport=httpx.MockTransport(handler), **kw))
    await auth.exchange_code("c", "v")
    assert agents == [auth.BROWSER_USER_AGENT]


def _user_rows(*rows: dict) -> Callable[[str], Any]:
    """A scripted ``users`` table: each SELECT answers with the row its WHERE clause names,
    so the id lookup and the email lookup are told apart (#3992)."""
    def answer_for(conn: ScriptedConn) -> Callable[[str], Any]:
        def answer(sql: str):
            if not sql.startswith("SELECT id, email"):
                return None
            value = conn.params[-1][0]
            key = "familysearch_id" if "WHERE familysearch_id" in sql else "email"
            return next((r for r in rows if r[key] == value), None)
        return answer
    return answer_for


def _row(email: str, fs_id: str | None, uid: str = "usr_a") -> dict:
    return {"id": uid, "email": email, "familysearch_id": fs_id, "sessions_revoked_at": None, "blocked_at": None}


def _scripted(*rows: dict) -> tuple[ScriptedConn, app.PgStore]:
    conn = ScriptedConn()
    conn.answer = _user_rows(*rows)(conn)
    return conn, _store(conn)


@pytest.mark.parametrize("stored, presented, raises", [
    (FS_ID, FS_ID, False), (None, FS_ID, False), (FS_ID, None, False), (FS_ID, "ZZZZ-999", True),
])
async def test_pgstore_upsert_user_pins_the_familysearch_id(stored, presented, raises):
    conn, store = _scripted(_row("a@example.org", stored))
    if raises:
        with pytest.raises(IdentityMismatch):
            await store.upsert_user("A@example.org", presented)
        assert not any(q.startswith("UPDATE users") for q in conn.sql)
        return
    user = await store.upsert_user("A@example.org", presented)
    assert user.familysearch_id == (stored or presented)
    assert any(q.startswith("UPDATE users SET familysearch_id") for q in conn.sql) is (stored is None and presented is not None)
    assert user.email == "a@example.org"
    assert not any(q.startswith("UPDATE users SET email") for q in conn.sql), "emails compare lower-cased"


async def test_pgstore_upsert_user_finds_the_user_by_id_and_updates_a_changed_email():
    """#3992: FamilySearch reports a new email for a known id: same row, email replaced."""
    conn, store = _scripted(_row("old@example.org", FS_ID))
    user = await store.upsert_user("New@example.org", FS_ID)
    assert (user.id, user.email, user.familysearch_id) == ("usr_a", "new@example.org", FS_ID)
    assert ("UPDATE users SET email = %s WHERE id = %s", ("new@example.org", "usr_a")) in zip(conn.sql, conn.params)
    assert not any(q.startswith("INSERT INTO users") for q in conn.sql)


async def test_pgstore_upsert_user_refuses_a_new_email_another_user_holds():
    conn, store = _scripted(_row("old@example.org", FS_ID), _row("b@example.org", None, uid="usr_b"))
    with pytest.raises(EmailTaken):
        await store.upsert_user("b@example.org", FS_ID)
    assert not any(q.startswith(("UPDATE users", "INSERT INTO users")) for q in conn.sql)


async def test_pgstore_upsert_user_keeps_a_blocked_users_email():
    row = {**_row("old@example.org", FS_ID), "blocked_at": datetime(2026, 11, 1, tzinfo=timezone.utc)}
    conn, store = _scripted(row)
    user = await store.upsert_user("new@example.org", FS_ID)
    assert user.email == "old@example.org" and user.blocked_at is not None
    assert not any(q.startswith("UPDATE users") for q in conn.sql)


async def test_pgstore_upsert_user_inserts_a_new_user_with_its_id():
    conn, store = _scripted()
    real_answer = conn.answer
    inserted: list[dict] = []

    def answer(sql: str):
        if sql.startswith("INSERT INTO users"):
            uid, email, fs_id = conn.params[-1]
            inserted.append(_row(email, fs_id, uid))
            return None
        if sql.startswith("SELECT id, email") and inserted:
            return _user_rows(*inserted)(conn)(sql)
        return real_answer(sql)

    conn.answer = answer
    original_execute = conn.execute

    async def execute(sql, params=()):
        await original_execute(sql, params)
        if conn.sql[-1].startswith("INSERT INTO users"):
            conn.answer(conn.sql[-1])
        return conn

    conn.execute = execute  # type: ignore[method-assign]
    user = await store.upsert_user("c@example.org", FS_ID)
    assert (user.email, user.familysearch_id) == ("c@example.org", FS_ID)
    insert = next(q for q in conn.sql if q.startswith("INSERT INTO users"))
    assert "(id, email, familysearch_id)" in insert and "ON CONFLICT DO NOTHING" in insert


async def test_pgstore_upsert_user_turns_a_unique_violation_into_busy():
    """#3992: a racing sign-in took the email or id between the read and the write. The
    callback answers 503 and a retry lands on the right branch, never a 500."""
    from psycopg import errors

    conn, store = _scripted(_row("a@example.org", None))
    original_execute = conn.execute

    async def execute(sql, params=()):
        if " ".join(sql.split()).startswith("UPDATE users SET familysearch_id"):
            raise errors.UniqueViolation("duplicate key value violates unique constraint")
        return await original_execute(sql, params)

    conn.execute = execute  # type: ignore[method-assign]
    with pytest.raises(app.AdmissionBusy):
        await store.upsert_user("a@example.org", FS_ID)


def test_the_client_config_lookup_survives_the_image_layout():
    """In the image web/auth.py sits at /app/web/auth.py, so PROTO_DIR is /app and has no
    third parent. Indexing it unguarded raised IndexError at import: the tier would never
    start, and every test here ran from a checkout where the index exists."""
    assert auth.client_config_candidates(Path("/app")) == (Path("/app/config/familysearch.json"),)
    deep = auth.client_config_candidates(Path("/r/apps/server/proto"))
    assert deep[1] == Path("/r/packages/engine/mcp-server/config/familysearch.json")


# ── #3992: the single-use sign-in state and the 24-hour session ─────────────────


async def _login(c: httpx.AsyncClient) -> tuple[str, str]:
    """``/auth/familysearch/login`` -> (the state FamilySearch would echo, the state cookie)."""
    r = await c.get("/auth/familysearch/login")
    assert r.status_code in (302, 307), r.text
    state = parse_qs(urlparse(r.headers["location"]).query)["state"][0]
    return state, r.cookies[auth.FS_OAUTH_COOKIE]


def _app_client(store: FakeStore) -> tuple[Any, httpx.AsyncClient]:
    application = create_app(store)
    return application, httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://t")


async def _sign_in(c: httpx.AsyncClient, state: str, oauth: str) -> httpx.Response:
    c.cookies.set(auth.FS_OAUTH_COOKIE, oauth)
    return await c.get("/callback", params={"code": "code-1", "state": state})


def _signed_at(monkeypatch, uid: str, seconds_ago: float) -> str:
    """A session cookie whose signature (the timestamp itsdangerous checks ``max_age``
    against, not the payload's ``iat``) was made ``seconds_ago``."""
    real = time.time
    monkeypatch.setattr(time, "time", lambda: real() - seconds_ago)
    try:
        return auth.session_cookie_value(uid)
    finally:
        monkeypatch.setattr(time, "time", real)


@pytest.mark.parametrize("age, status", [(auth.SESSION_MAX_AGE_S - 60, 200), (auth.SESSION_MAX_AGE_S + 1, 401)])
async def test_the_session_ends_at_24_hours_on_the_server(monkeypatch, age, status):
    """The signature check ends the session, so a captured cookie dies at 24 h whatever its
    Max-Age said."""
    assert auth.SESSION_MAX_AGE_S == 24 * 60 * 60
    cookie = _signed_at(monkeypatch, USER_A.id, age)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app(FakeStore())),
                                 base_url="http://t", cookies={auth.COOKIE_NAME: cookie}) as c:
        assert (await c.get("/api/account")).status_code == status


def _max_age(r: httpx.Response) -> int:
    header = next(h for h in r.headers.get_list("set-cookie") if h.startswith(auth.COOKIE_NAME + "="))
    return int(next(p.split("=", 1)[1] for p in header.split("; ") if p.lower().startswith("max-age=")))


async def test_the_sign_in_cookie_lasts_24_hours(fs_on):
    _fake_fs(fs_on)
    store = FakeStore()
    _app, c = _app_client(store)
    async with c:
        state, oauth = await _login(c)
        r = await _sign_in(c, state, oauth)
    assert r.status_code in (302, 307), r.text
    assert _max_age(r) == auth.SESSION_MAX_AGE_S


async def test_the_dev_login_cookie_lasts_24_hours():
    async with _client(FakeStore()) as c:
        r = await c.post("/auth/dev-login", json={"email": "dev@example.org"})
    assert _max_age(r) == auth.SESSION_MAX_AGE_S


async def test_login_records_the_state_and_a_sign_in_consumes_it(fs_on):
    calls = _fake_fs(fs_on)
    store = FakeStore()
    _app, c = _app_client(store)
    async with c:
        state, oauth = await _login(c)
        assert store.signin_states == {auth.state_sha256(state): None}
        r = await _sign_in(c, state, oauth)
    assert r.status_code in (302, 307), r.text
    assert store.signin_states[auth.state_sha256(state)] is not None, "the record is used"
    assert len(calls) == 2


async def test_a_replayed_callback_is_refused_before_any_familysearch_call(fs_on):
    calls = _fake_fs(fs_on)
    store = FakeStore()
    _app, c = _app_client(store)
    async with c:
        state, oauth = await _login(c)
        assert (await _sign_in(c, state, oauth)).status_code in (302, 307)
        grants_before = dict(store.grants)
        calls.clear()
        r = await _sign_in(c, state, oauth)
    assert r.status_code == 400 and "already used" in r.text
    assert calls == [], "a used state is refused before the code exchange"
    assert store.grants == grants_before and auth.COOKIE_NAME not in r.cookies


async def test_a_state_with_no_record_is_refused(fs_on):
    """A signed cookie alone is not enough: the record must exist."""
    calls = _fake_fs(fs_on)
    store = FakeStore()
    oauth = auth.oauth_state_cookie("verifier-1", "st")
    async with _client(store, oauth=oauth) as c:
        r = await c.get("/callback", params={"code": "code-1", "state": "st"})
    assert r.status_code == 400 and calls == [] and store.grants == {}


# -- the sign-in budget --


def test_the_budget_takes_both_units_or_neither_in_a_sliding_minute():
    now = [100.0]
    budget = auth.SigninBudget(3, clock=lambda: now[0])
    assert budget.try_take(2)
    assert not budget.try_take(2), "two more would make four"
    assert budget.try_take(1), "the refused take took nothing"
    assert not budget.try_take(1)
    now[0] += 59.9
    assert not budget.try_take(1)
    now[0] += 0.1
    assert budget.try_take(2) and budget.try_take(1)


@pytest.mark.parametrize("value", ["0", "1", "-2", "abc", "2.5", "1_000"])
def test_preflight_refuses_a_bad_signin_budget(monkeypatch, value):
    monkeypatch.setenv("GENEALOGY_SIGNIN_CALLS_PER_MINUTE", value)
    with pytest.raises(RuntimeError, match="GENEALOGY_SIGNIN_CALLS_PER_MINUTE"):
        auth.preflight()


@pytest.mark.parametrize("value, limit", [("", None), ("2", 2), ("30", 30)])
def test_the_signin_budget_is_off_unless_set(monkeypatch, value, limit):
    monkeypatch.setenv("GENEALOGY_SIGNIN_CALLS_PER_MINUTE", value)
    auth.preflight()
    budget = create_app(FakeStore()).state.signin_budget
    assert (budget.limit if budget else None) == limit


@pytest.mark.parametrize("case", ["mismatch", "no-record", "used"])
async def test_a_bad_state_leaves_the_budget_untouched(fs_on, case):
    fs_on.setenv("GENEALOGY_SIGNIN_CALLS_PER_MINUTE", "2")
    calls = _fake_fs(fs_on)
    store = FakeStore()
    application, c = _app_client(store)
    async with c:
        state, oauth = await _login(c)
        if case == "mismatch":
            r = await _sign_in(c, "other-state", oauth)
        elif case == "no-record":
            store.signin_states.clear()
            r = await _sign_in(c, state, oauth)
        else:
            store.signin_states[auth.state_sha256(state)] = datetime.now(tz=timezone.utc)
            r = await _sign_in(c, state, oauth)
        assert r.status_code == 400 and calls == []
        assert len(application.state.signin_budget._taken) == 0, "the budget was touched"
        if case == "mismatch":
            assert (await _sign_in(c, state, oauth)).status_code in (302, 307), "both units are still there"


@pytest.mark.parametrize("case", ["no-record", "used"])
async def test_with_the_budget_spent_a_bad_state_answers_400_not_503(fs_on, case):
    """The unused check runs before the budget: once the budget is spent, a used or missing
    state still answers 400, not a 503 "try again" that no reload can fix."""
    fs_on.setenv("GENEALOGY_SIGNIN_CALLS_PER_MINUTE", "2")
    calls = _fake_fs(fs_on)
    store = FakeStore()
    application, c = _app_client(store)
    application.state.signin_budget._clock = lambda: 1000.0
    async with c:
        first, first_oauth = await _login(c)
        assert (await _sign_in(c, first, first_oauth)).status_code in (302, 307)
        assert not application.state.signin_budget.try_take(1), "the budget is spent"
        second, second_oauth = await _login(c)
        if case == "no-record":
            store.signin_states.clear()
        else:
            store.signin_states[auth.state_sha256(second)] = datetime.now(tz=timezone.utc)
        calls.clear()
        r = await _sign_in(c, second, second_oauth)
        assert r.status_code == 400 and "already used or has expired" in r.text
        assert calls == []


async def test_past_the_budget_the_callback_answers_503_and_keeps_the_state(fs_on):
    fs_on.setenv("GENEALOGY_SIGNIN_CALLS_PER_MINUTE", "2")
    calls = _fake_fs(fs_on)
    store = FakeStore()
    application, c = _app_client(store)
    now = [1000.0]
    application.state.signin_budget._clock = lambda: now[0]
    async with c:
        first, first_oauth = await _login(c)
        assert (await _sign_in(c, first, first_oauth)).status_code in (302, 307)
        second, second_oauth = await _login(c)
        calls.clear()
        r = await _sign_in(c, second, second_oauth)
        assert r.status_code == 503 and "busy" in r.text
        assert calls == [], "no FamilySearch call past the budget"
        assert store.signin_states[auth.state_sha256(second)] is None, "the state record is not consumed"
        assert not any(h.startswith(auth.FS_OAUTH_COOKIE + "=") for h in r.headers.get_list("set-cookie")), \
            "the fs_oauth cookie is not deleted, so a reload retries"
        now[0] += 60
        assert (await _sign_in(c, second, second_oauth)).status_code in (302, 307), "a reload retries"


# -- the redirect setting --


def test_the_redirect_defaults_to_the_public_urls_callback(monkeypatch):
    assert auth.redirect_uri() == "http://127.0.0.1:8085/callback"
    assert auth.callback_path() == "/callback"


async def test_the_redirect_setting_moves_the_request_and_the_route(fs_on):
    fs_on.setenv("FS_REDIRECT_URI", "http://127.0.0.1:1837/fs/return")
    calls = _fake_fs(fs_on)
    store = FakeStore()
    async with _client(store) as c:
        r = await c.get("/auth/familysearch/login")
        assert parse_qs(urlparse(r.headers["location"]).query)["redirect_uri"] == ["http://127.0.0.1:1837/fs/return"]
        assert auth.redirect_uri() == "http://127.0.0.1:1837/fs/return", "exchange_code sends the same value"
        store.signin_states[auth.state_sha256("st")] = None
        c.cookies.set(auth.FS_OAUTH_COOKIE, auth.oauth_state_cookie("v", "st"))
        assert (await c.get("/callback", params={"code": "c", "state": "st"})).status_code == 404
        assert (await c.get("/fs/return", params={"code": "c", "state": "st"})).status_code in (302, 307)
    assert len(calls) == 2


@pytest.mark.parametrize("public, redirect, path", [
    ("https://edge.test/pf", "https://edge.test/pf/cb", "/cb"),
    ("https://edge.test/pf", "http://127.0.0.1:1837/callback", "/callback"),
    ("https://edge.test", "https://edge.test/a/b", "/a/b"),
])
def test_the_callback_path_strips_the_prefix_only_on_a_segment(monkeypatch, public, redirect, path):
    monkeypatch.setenv("PUBLIC_URL", public)
    monkeypatch.setenv("FS_REDIRECT_URI", redirect)
    assert auth.callback_path() == path


@pytest.mark.parametrize("redirect", [
    "callback", "/callback", "ftp://edge.test/cb", "https://edge.test", "https://edge.test/",
    "https://edge.test/cb?x=1", "https://edge.test/cb#f", "https:///cb",
    "https://edge.test/cb/", "https://edge.test/fs%20return", "https://edge.test//cb",
])
def test_preflight_refuses_a_bad_redirect_setting(monkeypatch, redirect):
    monkeypatch.setenv("FS_REDIRECT_URI", redirect)
    with pytest.raises(RuntimeError, match="FS_REDIRECT_URI"):
        auth.preflight()


@pytest.mark.parametrize("redirect", [
    "https://edge.test/pfx/cb", "https://EDGE.test/cb", "https://edge.test:443/cb", "https://edge.test./cb",
])
def test_preflight_refuses_a_redirect_on_the_public_host_outside_its_prefix(monkeypatch, redirect):
    """Both cookies are scoped to the prefix, so a callback on the same host outside it never
    gets the state cookie back. Another host (the loopback bounce, P0.4) stays allowed."""
    monkeypatch.setenv("PUBLIC_URL", "https://edge.test/pf")
    monkeypatch.setenv("SESSION_SECRET", "s" * 32)
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", "k" * 32)
    monkeypatch.setenv("FS_REDIRECT_URI", redirect)
    with pytest.raises(RuntimeError, match="outside its path"):
        auth.preflight()


@pytest.mark.parametrize("redirect", [
    "http://edge.test/pf/cb",          # the Secure state cookie is not sent over http
    "https://user@edge.test/pf/cb",    # user info
    "https://edge.test/pf/../cb",      # the browser sends /cb, outside the prefix
    "https://edge.test/pf/./cb",       # the browser sends /pf/cb, not the route /./cb
])
def test_preflight_refuses_a_redirect_the_browser_would_not_bring_back(monkeypatch, redirect):
    monkeypatch.setenv("PUBLIC_URL", "https://edge.test/pf")
    monkeypatch.setenv("SESSION_SECRET", "s" * 32)
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", "k" * 32)
    monkeypatch.setenv("FS_REDIRECT_URI", redirect)
    with pytest.raises(RuntimeError, match="FS_REDIRECT_URI"):
        auth.preflight()


def test_preflight_refuses_a_redirect_at_the_prefix_itself(monkeypatch):
    """The edge strips the prefix, so a callback at the prefix would arrive at ``/``, the SPA."""
    monkeypatch.setenv("PUBLIC_URL", "https://edge.test/pf")
    monkeypatch.setenv("SESSION_SECRET", "s" * 32)
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", "k" * 32)
    monkeypatch.setenv("FS_REDIRECT_URI", "https://edge.test/pf")
    with pytest.raises(RuntimeError, match="FS_REDIRECT_URI"):
        auth.preflight()


# -- users keyed by FamilySearch id --


async def test_a_returning_user_whose_email_changed_keeps_their_account(fs_on):
    store = FakeStore()
    _fake_fs(fs_on, email="a@example.org")
    assert (await _callback(store)).status_code in (302, 307)
    user_id = next(u.id for u in store.users.values() if u.email == "a@example.org")
    _fake_fs(fs_on, email="new@example.org")
    r = await _callback(store, state="st2")
    assert r.status_code in (302, 307), r.text
    assert auth.read_session_cookie(r.cookies.get(auth.COOKIE_NAME))["uid"] == user_id
    assert store.users[user_id].email == "new@example.org"
    assert not any(u.email == "a@example.org" for u in store.users.values())


async def test_a_new_email_another_user_holds_is_refused_and_writes_nothing(fs_on):
    store = FakeStore()
    _fake_fs(fs_on, email="a@example.org")
    assert (await _callback(store)).status_code in (302, 307)
    users_before, grants_before = dict(store.users), dict(store.grants)
    _fake_fs(fs_on, email=USER_B.email)
    r = await _callback(store, state="st2")
    assert r.status_code == 403 and "already belongs to another user" in r.text
    assert store.users == users_before and store.grants == grants_before
    assert auth.COOKIE_NAME not in r.cookies


async def test_an_identity_with_no_email_is_refused_and_writes_nothing(fs_on):
    _fake_fs(fs_on, email="")
    store = FakeStore()
    users_before = dict(store.users)
    r = await _callback(store)
    assert r.status_code == 403 and "no email" in r.text
    assert store.users == users_before and store.grants == {}


def test_the_budget_gives_back_the_most_recent_units():
    now = [0.0]
    budget = auth.SigninBudget(2, clock=lambda: now[0])
    assert budget.try_take(2) and not budget.try_take(2)
    budget.give_back(2)
    assert budget.try_take(2)


async def test_a_callback_that_loses_the_consume_gives_its_units_back(fs_on):
    """Two callbacks with one state: both pass the unused check and take the budget, one
    consumes. The loser calls nothing, so it must not keep the next patron's units."""
    fs_on.setenv("GENEALOGY_SIGNIN_CALLS_PER_MINUTE", "2")
    calls = _fake_fs(fs_on)
    store = FakeStore()
    application, c = _app_client(store)

    async def lost(state_sha256: str) -> bool:
        return False

    async with c:
        state, oauth = await _login(c)
        store.consume_signin_state = lost  # type: ignore[method-assign]
        r = await _sign_in(c, state, oauth)
        assert r.status_code == 400 and calls == []
        assert len(application.state.signin_budget._taken) == 0


async def test_pgstore_upsert_user_turns_a_deadlock_into_busy():
    """Two users each reporting the other's email lock their own row, then the other's;
    Postgres aborts one. The callback answers 503, never a 500."""
    from psycopg import errors

    conn, store = _scripted(_row("old@example.org", FS_ID), _row("b@example.org", "OTHER-ID", uid="usr_b"))
    original_execute = conn.execute

    async def execute(sql, params=()):
        if "WHERE email = %s FOR UPDATE" in " ".join(sql.split()):
            raise errors.DeadlockDetected("deadlock detected")
        return await original_execute(sql, params)

    conn.execute = execute  # type: ignore[method-assign]
    with pytest.raises(app.AdmissionBusy):
        await store.upsert_user("b@example.org", FS_ID)
