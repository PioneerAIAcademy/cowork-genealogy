"""#3985: the web tier's routes, admission and the user cap, the account route, and /livez.

Offline, on ``FakeStore``; the cap's count-and-insert race against real Postgres is
``test_proto_admission_pg.py``. Any FamilySearch account signs in, and
``GENEALOGY_MAX_USERS`` set caps how many users sign-in creates. A blocked user is refused in
every mode.
"""

from __future__ import annotations

import asyncio
import re

import httpx
import pytest

from tests.test_proto_auth import _callback, _connector_callback, _fake_fs, connector_on  # noqa: F401  (a fixture)
from web.app import AdmissionBusy
from tests.test_proto_web import AUTH_ENV, USER_A, USER_B, FakeStore, make_client
from web import auth
from web.app import create_app


@pytest.fixture(autouse=True)
def _clean_auth_env(monkeypatch):
    for name in AUTH_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("DEV_LOGIN", "true")


@pytest.fixture
def fs_on(monkeypatch):
    monkeypatch.setenv("FAMILYSEARCH_WEB_ENABLED", "true")
    monkeypatch.setenv("SESSION_SECRET", "s" * 32)
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", "k" * 32)
    return monkeypatch


def _app_client(application) -> httpx.AsyncClient:
    cookies = {auth.COOKIE_NAME: auth.session_cookie_value(USER_A.id)}
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://t", cookies=cookies)


# ── preflight ────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(("name", "value"), [
    ("GENEALOGY_MAX_USERS", "0"), ("GENEALOGY_MAX_USERS", "-1"), ("GENEALOGY_MAX_USERS", "abc"),
    ("GENEALOGY_MAX_USERS", "2.5"), ("GENEALOGY_MAX_USERS", "1_000"), ("GENEALOGY_MAX_USERS", "+5"),
    ("GENEALOGY_MAX_USERS", "\u0665"),
])
def test_preflight_refuses_a_bad_value_on_the_http_dev_tier_too(monkeypatch, name, value):
    monkeypatch.setenv(name, value)
    with pytest.raises(RuntimeError, match=re.escape(f"{name} is {value!r}")):
        auth.preflight()


@pytest.mark.parametrize("cap", ["", "5", "1"])
def test_preflight_accepts_the_good_values(monkeypatch, cap):
    monkeypatch.setenv("GENEALOGY_MAX_USERS", cap)
    auth.preflight()
    assert auth.max_users() == (int(cap) if cap else None)


# ── admission on every request ───────────────────────────────────────────────────


@pytest.mark.parametrize("mode", ["dev-login", "familysearch", "cap"])
async def test_a_blocked_users_existing_cookie_is_refused(monkeypatch, mode):
    if mode != "dev-login":
        monkeypatch.setenv("FAMILYSEARCH_WEB_ENABLED", "true")
    if mode == "cap":
        monkeypatch.setenv("GENEALOGY_MAX_USERS", "5")
    store = FakeStore()
    async with make_client(store) as c:
        assert (await c.get("/api/account")).status_code == 200
        store.block(USER_A.id)
        r = await c.get("/api/account")
    assert r.status_code == 403 and r.json() == {"detail": "Account blocked"}


# ── admission at sign-in ─────────────────────────────────────────────────────────


async def test_cap_mode_admits_a_new_user_under_the_cap(connector_on):
    connector_on.setenv("GENEALOGY_MAX_USERS", "5")
    _fake_fs(connector_on, email="new@example.org")
    store = FakeStore()
    r = await _connector_callback(store)
    assert r.status_code == 302, r.text
    user = next(u for u in store.users.values() if u.email == "new@example.org")
    assert user.id in store.grants


async def test_cap_mode_refuses_a_new_user_at_the_cap_and_writes_nothing(connector_on):
    connector_on.setenv("GENEALOGY_MAX_USERS", "2")  # the fake starts with two users
    _fake_fs(connector_on, email="new@example.org")
    store = FakeStore()
    before = dict(store.users)
    r = await _connector_callback(store)
    assert r.status_code == 403 and "user limit" in r.text
    assert store.users == before and store.grants == {}
    assert auth.COOKIE_NAME not in r.cookies


async def test_cap_mode_admits_an_existing_user_at_the_cap(fs_on):
    fs_on.setenv("GENEALOGY_MAX_USERS", "1")
    _fake_fs(fs_on, email=USER_A.email)
    store = FakeStore()
    r = await _callback(store)
    assert r.status_code in (302, 307), r.text
    assert USER_A.id in store.grants


@pytest.mark.parametrize("cap", ["", "5"])
async def test_a_blocked_user_is_refused_at_sign_in_and_nothing_is_written(fs_on, cap):
    fs_on.setenv("GENEALOGY_MAX_USERS", cap)
    _fake_fs(fs_on, email=USER_A.email)
    store = FakeStore()
    store.block(USER_A.id)
    r = await _callback(store)
    assert r.status_code == 403 and "is blocked" in r.text
    assert store.grants == {} and store.users[USER_A.id].familysearch_id is None
    assert auth.COOKIE_NAME not in r.cookies


async def _callback_on(application) -> httpx.Response:
    application.state.store.signin_states[auth.state_sha256("st")] = None
    oauth = auth.oauth_state_cookie("verifier-1", "st")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://t",
                                 cookies={auth.FS_OAUTH_COOKIE: oauth}) as c:
        return await c.get("/callback", params={"code": "code-1", "state": "st"})


async def test_a_busy_admission_lock_answers_503_and_writes_nothing(fs_on):
    fs_on.setenv("GENEALOGY_MAX_USERS", "5")
    _fake_fs(fs_on, email="new@example.org")
    store = FakeStore()

    async def upsert_user(email, familysearch_id, *, max_users=None, create=True, accept_terms=False):
        raise AdmissionBusy(email)

    store.upsert_user = upsert_user
    r = await _callback_on(create_app(store))
    assert r.status_code == 503 and "Sign-in is busy" in r.text
    assert store.grants == {} and auth.COOKIE_NAME not in r.cookies


@pytest.mark.parametrize("cap", ["", "5"])
async def test_familysearch_sign_in_starts_with_no_admission_step(fs_on, cap):
    fs_on.setenv("GENEALOGY_MAX_USERS", cap)
    application = create_app(store=FakeStore())
    async with application.router.lifespan_context(application):
        assert application.state.startup == {}


# ── the routes ───────────────────────────────────────────────────────────────────

ROUTES = {"/livez", "/api/health", "/auth/config", "/auth/dev-login", "/auth/logout", "/auth/familysearch/login",
          "/callback", "/", "/privacy", "/terms", "/api/account"}


def test_the_tier_serves_its_own_routes_and_nothing_of_the_earlier_beta():
    paths = {getattr(r, "path", "") for r in create_app(FakeStore()).routes}
    assert ROUTES <= paths
    stale = [p for p in paths if p.startswith(("/api/sessions", "/api/projects", "/api/feedback", "/upload",
                                               "/pdfjs", "/openrouter", "/auth/me"))]
    assert not stale, stale


@pytest.mark.parametrize("path", ["/privacy", "/terms"])
async def test_the_policy_pages_need_no_cookie(path):
    async with make_client(FakeStore(), user=None) as c:
        r = await c.get(path)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/html")
    assert "Placeholder" in r.text


async def test_account_returns_the_callers_id_and_code_only(monkeypatch):
    async with make_client(FakeStore()) as c:
        r = await c.get("/api/account")
    assert r.status_code == 200
    assert r.headers["cache-control"] == "private, no-store"
    assert r.json() == {"accountId": USER_A.id, "deletionCode": auth.deletion_code(USER_A.id)}
    async with make_client(FakeStore(), user=USER_B.id) as c:
        b = (await c.get("/api/account")).json()
    assert b["accountId"] == USER_B.id and b["deletionCode"] != r.json()["deletionCode"]


async def test_account_needs_a_session(monkeypatch):
    async with make_client(FakeStore(), user=None) as c:
        r = await c.get("/api/account")
    assert r.status_code == 401
    assert r.headers["cache-control"] == "private, no-store" and "cookie" in r.headers["vary"].lower()


async def test_account_does_not_shadow_a_sibling_path(monkeypatch):
    """The prefix match is on a path segment: /api/accountant is not an account route."""
    async with make_client(FakeStore()) as c:
        r = await c.get("/api/accountant")
    assert "no-store" not in r.headers.get("cache-control", "")


@pytest.mark.parametrize("how", ["blocked", "revoked"])
async def test_account_refuses_a_blocked_or_revoked_session(monkeypatch, how):
    store = FakeStore()
    async with make_client(store) as c:
        assert (await c.get("/api/account")).status_code == 200, "control"
        if how == "blocked":
            store.block(USER_A.id)
        else:
            await asyncio.sleep(1.1)  # the cookie's iat is whole seconds
            await store.revoke_sessions(USER_A.id)
        r = await c.get("/api/account")
    assert r.status_code in (401, 403) and "deletionCode" not in r.text


def test_deletion_code_is_stable_per_user_and_follows_the_secret(monkeypatch):
    monkeypatch.setenv("SESSION_SECRET", "s" * 32)
    code = auth.deletion_code("usr_a")
    assert code == auth.deletion_code("usr_a")
    assert re.fullmatch(r"[0-9a-f]{20}", code)
    assert code != auth.deletion_code("usr_b")
    monkeypatch.setenv("SESSION_SECRET", "t" * 32)
    assert auth.deletion_code("usr_a") != code


# ── /livez ───────────────────────────────────────────────────────────────────────


class ExplodingStore:
    """Armed after ``create_app``, which reads ``creds`` once while it builds (U29)."""

    armed = False

    def __getattr__(self, name):
        if not self.armed:
            return None
        raise AssertionError(f"/livez touched the store ({name})")


async def test_livez_answers_without_a_store_or_a_cookie():
    store = ExplodingStore()
    application = create_app(store=store)
    store.armed = True
    application.state.startup = {"schema": "pending"}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://t") as c:
        r = await c.get("/livez")
    assert r.status_code == 200 and r.json() == {"ok": True}
