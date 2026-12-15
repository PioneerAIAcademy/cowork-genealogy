"""#4001: the web tier's ``/``, signed out (onboarding) and signed in (the account).
Offline, on ``FakeStore``. Which paths exist is ``test_proto_admission.py``'s.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest

from tests.test_proto_auth import _fake_fs
from tests.test_proto_web import AUTH_ENV, USER_A, FakeStore, make_client
from web import auth, pages


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    for name in AUTH_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("DEV_LOGIN", "true")


async def _home(store: FakeStore, *, user: str | None = USER_A.id):
    async with make_client(store, user=user) as c:
        return await c.get("/")


# ── signed out ──────────────────────────────────────────────────────────────────


async def test_signed_out_is_the_onboarding_and_holds_no_account_data(monkeypatch):
    monkeypatch.setenv("PUBLIC_URL", "https://beta.example/gr")
    r = await _home(FakeStore(), user=None)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/html")
    assert "Get started" in r.text and "Do not store information about living people" in r.text
    assert auth.deletion_code(USER_A.id) not in r.text and "Deletion code" not in r.text
    assert r.headers["cache-control"] == "private, no-store" and "cookie" in r.headers["vary"].lower()


async def test_the_onboarding_says_what_this_server_keeps_and_offers_no_earlier_work():
    text = (await _home(FakeStore(), user=None)).text
    assert "What this server keeps." in text and "None of your research and none of your conversations." in text
    assert "earlier work" not in text and "api/projects" not in text and "Nothing is saved on this server" not in text


async def test_the_setup_steps_are_add_connect_always_allow_then_the_plugin():
    """The plan's D4, in order: the connector is added by its address (no prefilled add-connector
    link), then connected, and Always allow is set on the connector's page, where it is saved
    (lead, 2026-11-26). Then the skills plugin is uploaded from its release (lead, 2026-12-13)."""
    text = (await _home(FakeStore(), user=None)).text
    steps = text[text.index("<ol>"):text.index("</ol>")]
    order = [steps.index("Add custom connector"), steps.index("Connect it"), steps.index("Always allow"),
             steps.index("Upload plugin")]
    assert order == sorted(order) and steps.count("<li>") == 4
    assert f'href="{pages.PLUGIN_DOWNLOAD_URL}"' in steps
    assert "remove" not in steps.lower(), "the plugin to remove is only the note above the list"
    assert "add-custom-connector" not in text and "Add the custom connector" not in text
    assert "auth/" not in steps, "this page's own sign-in is not a setup step: connecting creates the account"


async def test_a_tester_of_the_earlier_beta_is_told_to_remove_its_plugin_first():
    text = (await _home(FakeStore(), user=None)).text
    assert "Remove its plugin first" in text and text.index("Remove its plugin first") < text.index("<ol>")
    assert "open Settings,\nthen Plugins" in text and "Customize" not in text
    assert "plugin and remove it" in text and "Start a new chat afterwards" in text


def test_the_address_is_shown_as_given_escaped_and_cannot_be_forgotten():
    """The address comes from the tier's own settings, but it lands in markup, so it is escaped. And
    the pages take it with no default: a caller that forgot it would ship "not configured"."""
    given = pages.signed_out_page(sign_in=None, connector_url="https://beta.example/mcp")
    assert "<code>https://beta.example/mcp</code>" in given
    hostile = pages.signed_in_page(
        email="a@example.org", familysearch_id=None, account_id="usr_a", deletion_code="c",
        connector_url='https://x.example/"><script>alert(1)</script>',
    )
    assert "<script>alert(1)" not in hostile and "&lt;script&gt;alert(1)" in hostile
    with pytest.raises(TypeError):
        pages.signed_out_page(sign_in=None)  # type: ignore[call-arg]


async def test_with_no_connector_the_steps_say_the_address_is_not_configured_and_name_no_url():
    """No ``OAUTH_ISSUER``: the tier signs no one in for the connector, and on the compose stack
    ``/mcp`` is on the tools port, not this origin. A guessed address would be wrong, so the page
    says there is none. The address itself is asserted under ``connector_on``, in
    test_proto_connector_auth.py."""
    for user in (None, USER_A.id):
        text = (await _home(FakeStore(), user=user)).text
        steps = text[text.index("<ol>"):text.index("</ol>")]
        assert "The connector address is not configured on this server." in steps
        assert "/mcp" not in text and "<code>http" not in steps


async def test_only_the_feedback_address_is_still_a_placeholder():
    text = (await _home(FakeStore(), user=None)).text
    assert text.count("Placeholder") == 1 and "Placeholder: the feedback address" in text
    assert "ordinary chat at claude.ai or in Claude Desktop" in text
    assert 'say "continue"' in text and "Reconnect a connector" in text


@pytest.mark.parametrize(("fs", "dev", "expect", "absent"), [
    (True, "false", 'href="auth/familysearch/login"', "auth/dev-login"),
    (False, "true", "auth/dev-login", "auth/familysearch/login"),
    (False, "false", "Sign-in is not configured", "auth/"),
])
async def test_signed_out_sign_in_line_follows_the_sign_in_that_is_on(monkeypatch, fs, dev, expect, absent):
    monkeypatch.setenv("DEV_LOGIN", dev)
    if fs:
        monkeypatch.setenv("FAMILYSEARCH_WEB_ENABLED", "true")
        monkeypatch.setenv("SESSION_SECRET", "s" * 32)
        monkeypatch.setenv("FS_TOKEN_ENC_KEY", "k" * 32)
    r = await _home(FakeStore(), user=None)
    assert r.status_code == 200
    assert expect in r.text and absent not in r.text
    assert r.text.index("</ol>") < r.text.index(expect), "under the setup steps, never one of them"


# ── signed in ───────────────────────────────────────────────────────────────────


async def test_signed_in_names_the_account_and_gives_its_deletion_code():
    r = await _home(FakeStore())
    assert r.status_code == 200
    assert f"Signed in as {USER_A.email}." in r.text and 'say "continue"' in r.text
    assert "FamilySearch account" not in r.text, "USER_A has no FamilySearch id (a dev-login user)"
    assert USER_A.id in r.text and auth.deletion_code(USER_A.id) in r.text
    assert "To have your account deleted" in r.text
    assert r.headers["cache-control"] == "private, no-store" and "cookie" in r.headers["vary"].lower()


async def test_signed_in_keeps_the_setup_steps_on_the_page():
    """Signed in before finishing setup, a patron still has the steps, folded away. Never
    "sign out to see them": once sign-out ends the connector's tokens too, that undoes the connection."""
    r = await _home(FakeStore())
    assert "<summary>Setup steps</summary>" in r.text and "Get started" not in r.text
    assert "Add custom connector" in r.text and "Always allow" in r.text
    assert "Install the plugin" not in r.text
    assert "Sign out to see" not in r.text


async def test_signed_in_offers_no_project_upload_or_openrouter():
    r = await _home(FakeStore())
    assert r.status_code == 200
    for gone in ("project", "api/projects", "upload/", "Upload a file", "OpenRouter", "openrouter/"):
        assert gone not in r.text, gone


async def test_the_email_and_familysearch_id_are_escaped():
    store = FakeStore()
    store.users[USER_A.id] = store.users[USER_A.id].__class__(
        USER_A.id, "<b>a</b>@example.org", familysearch_id="<i>FS</i>")
    r = await _home(store)
    assert "<b>a</b>" not in r.text and "&lt;b&gt;a&lt;/b&gt;@example.org" in r.text
    assert "<i>FS</i>" not in r.text and "&lt;i&gt;FS&lt;/i&gt;" in r.text


async def test_the_email_is_escaped_with_no_familysearch_id():
    store = FakeStore()
    store.users[USER_A.id] = store.users[USER_A.id].__class__(USER_A.id, "<b>a</b>@example.org")
    r = await _home(store)
    assert "<b>a</b>" not in r.text and "Signed in as &lt;b&gt;a&lt;/b&gt;@example.org." in r.text


async def test_a_refused_page_escapes_the_email():
    store = FakeStore()
    store.users[USER_A.id] = store.users[USER_A.id].__class__(USER_A.id, "<b>a</b>@example.org")
    store.block(USER_A.id)
    r = await _home(store)
    assert r.status_code == 403
    assert "<b>a</b>" not in r.text and "&lt;b&gt;a&lt;/b&gt;@example.org" in r.text


def test_the_connector_name_is_the_extensions_name():
    """The agents list their tools under the extension's display_name, so the name the
    page tells a patron to keep must be that one."""
    manifest = Path(__file__).resolve().parents[3] / "packages" / "engine" / "mcp-server" / "manifest.json"
    assert pages.CONNECTOR_NAME == json.loads(manifest.read_text(encoding="utf-8"))["display_name"]


@pytest.mark.parametrize("how", ["blocked", "revoked"])
async def test_a_refused_session_gets_no_account_page(how):
    store = FakeStore()
    async with make_client(store) as c:
        assert auth.deletion_code(USER_A.id) in (await c.get("/")).text, "control"
        if how == "blocked":
            store.block(USER_A.id)
        else:
            await asyncio.sleep(1.1)  # the cookie's iat is whole seconds
            await store.revoke_sessions(USER_A.id)
        r = await c.get("/")
    assert auth.deletion_code(USER_A.id) not in r.text
    if how == "blocked":
        assert r.status_code == 403 and "The FamilySearch account a@example.org is blocked. Ask the administrator." in r.text
        assert "auth/logout" in r.text, "a way out: sign out and use another account"
    else:
        assert r.status_code == 200 and "Get started" in r.text


async def test_a_familysearch_user_is_named_as_one():
    store = FakeStore()
    store.users[USER_A.id] = store.users[USER_A.id].__class__(USER_A.id, USER_A.email, familysearch_id="MMSW-0001")
    r = await _home(store)
    assert f"Signed in with the FamilySearch account {USER_A.email} (FamilySearch id" in r.text


@pytest.mark.parametrize("path", ["/privacy", "/terms"])
async def test_the_deletion_code_is_on_no_other_page(path):
    async with make_client(FakeStore()) as c:
        assert auth.deletion_code(USER_A.id) not in (await c.get(path)).text


# ── the sign-in round trip ───────────────────────────────────────────────────────


def _fs_on(monkeypatch) -> None:
    monkeypatch.setenv("FAMILYSEARCH_WEB_ENABLED", "true")
    monkeypatch.setenv("PUBLIC_URL", "http://t")
    monkeypatch.setenv("SESSION_SECRET", "s" * 32)
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", "k" * 32)
    _fake_fs(monkeypatch)


async def _sign_in(c):
    """The round trip on one client: /auth/familysearch/login (which records the single-use
    state, #3992), then the callback with the state FamilySearch would carry back."""
    login = await c.get("/auth/familysearch/login")
    assert login.status_code in (302, 307), login.text
    state = parse_qs(urlsplit(login.headers["location"]).query)["state"][0]
    return await c.get("/callback", params={"code": "code-1", "state": state})


async def test_a_sign_in_from_the_landing_page_ends_on_it(monkeypatch):
    _fs_on(monkeypatch)
    store = FakeStore()
    async with make_client(store, user=None) as c:
        r = await _sign_in(c)
        assert r.status_code in (302, 307) and urlsplit(r.headers["location"]).path == "/", r.text
        page = await c.get("/")
    assert page.status_code == 200 and "You're signed in" in page.text
