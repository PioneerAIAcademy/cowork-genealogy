"""Patron sign-in for the prototype web tier (docs/plan/familysearch-handoff.md at the old-server tag, U2).

A vendored port of the E2B/Fly/Neon alpha's FamilySearch front door
(its ``app/{fs_oauth,auth,crypto,config}.py``, at the ``old-server`` tag): PKCE, the signed session cookie
and Fernet encryption of the access token at rest. Vendored, not imported: the web image
copies only ``grants.py``, ``migrate.py``, ``pg_credentials.py``, ``sql/``, ``web/`` and the
client config (``proto/web/Dockerfile``). ``test_proto_auth.py`` pins that with an AST check.
The Fernet derivation the tools tier decrypts with lives in ``grants.py``.

Settings are read from the environment at call time, so a test can set them per case:

  PUBLIC_URL                 the tier's public origin; the default callback hangs off it. Its scheme
                             is the production discriminant: https turns on secure
                             cookies, turns off dev-login and arms ``preflight``
                             (as FAMILYSEARCH_WEB_ENABLED does, at any scheme). Its path
                             is the prefix an edge strips before the origin (U28): it
                             scopes the cookies.
  SESSION_SECRET             signs the session cookie and the OAuth state cookie
  FS_TOKEN_ENC_KEY           any string; a Fernet key is derived from it
  FAMILYSEARCH_WEB_ENABLED   true to offer FamilySearch sign-in (needs the client config)
  FAMILYSEARCH_CONFIG        path to the engine's familysearch.json
  DEV_LOGIN                  true to offer dev-login (compose sets it; U11's packaging
                             guard keeps every DEV_ variable out of the templates)
  GENEALOGY_MAX_USERS        a positive integer: sign-in creates no user past that many;
                             unset: any FamilySearch account signs in. Anything else refuses
                             to start
  FS_REDIRECT_URI            the FamilySearch redirect URI (#3992); the callback is served at
                             its path, less PUBLIC_URL's prefix. Unset: PUBLIC_URL + /callback.
                             Refuses to start unless it is an absolute http(s) URL whose path is
                             unreserved segments (no '.' or '..'), with no user info, query or
                             fragment, and, on PUBLIC_URL's host, PUBLIC_URL's scheme and a path
                             under its prefix (``callback_path``)
  GENEALOGY_SIGNIN_CALLS_PER_MINUTE  the sign-in budget (#3992): the code exchange and the
                             identity read share this many calls per sliding minute, two per
                             sign-in. Unset: no budget. Anything but a whole number of at least
                             2 refuses to start
  OAUTH_ISSUER               the connector's authorization server (#3997, web/connector_auth.py).
                             Unset: none of its routes exist. Set: it must equal PUBLIC_URL, which
                             must have no path, with FamilySearch sign-in on; anything else
                             refuses to start. The tools tier takes the same value

The session cookie lasts 24 hours (#3992), sign-in asks for no ``offline_access``, so no
refresh token is issued, and each sign-in consumes a single-use state record
(``signin_states``) before it calls FamilySearch. A plain sign-in creates no user (#3997):
only the connector's consent does, so a tier with no ``OAUTH_ISSUER`` admits existing users
only.

"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from cryptography.fernet import Fernet
from itsdangerous import BadSignature, URLSafeTimedSerializer

PROTO_DIR = Path(__file__).resolve().parent.parent
# grants.py is a sibling of web/ in the repo (proto/) and in the image (/app), imported as
# a top-level module.
if str(PROTO_DIR) not in sys.path:
    sys.path.insert(0, str(PROTO_DIR))

import grants  # noqa: E402  (the Fernet key both tiers share)


def client_config_candidates(proto_dir: Path) -> tuple[Path, ...]:
    """/app/config/familysearch.json in the image (the Dockerfile copies it there); the
    engine's own file in a checkout, where proto_dir is apps/server/proto. In the image
    proto_dir is /app, which has no third parent -- indexing ``parents[2]`` there raised
    at import and the tier never started, which no offline test could see."""
    candidates = [proto_dir / "config" / "familysearch.json"]
    if len(proto_dir.parents) > 2:
        candidates.append(
            proto_dir.parents[2] / "packages" / "engine" / "mcp-server" / "config" / "familysearch.json"
        )
    return tuple(candidates)


CLIENT_CONFIG_CANDIDATES = client_config_candidates(PROTO_DIR)

# The alpha's development defaults, kept identical so ciphertext the alpha wrote under
# its default key decrypts here too. ``preflight`` refuses both on an https PUBLIC_URL
# and whenever FamilySearch sign-in is on.
DEV_SESSION_SECRET = "dev-insecure-secret-change-me"
DEV_FS_TOKEN_ENC_KEY = grants.DEV_FS_TOKEN_ENC_KEY
DEFAULT_PUBLIC_URL = "http://127.0.0.1:8085"

COOKIE_NAME = "wb_session"
# #3992: the session's life, in the cookie and in the signature check that actually ends it.
SESSION_MAX_AGE_S = 60 * 60 * 24  # a beta user signs in every sitting
FS_OAUTH_COOKIE = "fs_oauth"
FS_OAUTH_MAX_AGE = 600
DEV_LOGIN_EMAIL = "dev@localhost"
# FamilySearch endpoints (packages/engine/mcp-server/src/auth/config.ts).
FS_AUTHORIZE_URL = "https://ident.familysearch.org/cis-web/oauth2/v3/authorization"
FS_TOKEN_URL = "https://ident.familysearch.org/cis-web/oauth2/v3/token"
FS_CURRENT_USER_URL = "https://api.familysearch.org/platform/users/current"
FS_ACCEPT = "application/x-fs-v1+json"
# api.familysearch.org and ident.familysearch.org sit behind Imperva, which 403s
# non-browser UAs (packages/engine/mcp-server/src/constants.ts BROWSER_USER_AGENT). From
# FamilySearch's own AWS ident's discovery endpoint 403s python-httpx while its token
# endpoint takes it (handoff step 18, 2026-10-24); the rules differ by endpoint, so the
# token calls send the browser UA too.
BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"
)
# No ``expires_in`` in FamilySearch's token response (measured 2026-09-23); an access
# token lives 8 h idle / 24 h max, so 8 h from issue is the lower bound. Equal to the
# engine's FS_ACCESS_TOKEN_LIFETIME_S.
FS_ACCESS_TOKEN_LIFETIME_S = 8 * 60 * 60

# PUBLIC_URL's path: unreserved segments only, since it is written into a cookie Path.
BASE_PATH_RE = re.compile(r"^(/[A-Za-z0-9._~-]+)*$")


# ── settings ─────────────────────────────────────────────────────────────────────


def _env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or "").strip() or default


def public_url() -> str:
    return _env("PUBLIC_URL", DEFAULT_PUBLIC_URL).rstrip("/")


def base_path() -> str:
    """PUBLIC_URL's path without its trailing slash, ``''`` at the root. Raises on a path
    outside ``BASE_PATH_RE`` or any query or fragment, at any scheme."""
    parts = urlsplit(public_url())
    path = parts.path.rstrip("/")
    if (parts.query or parts.fragment or "?" in public_url() or "#" in public_url() or not BASE_PATH_RE.match(path)
            or _has_dot_segment(path)):
        raise RuntimeError(
            f"Refusing to start: PUBLIC_URL {public_url()!r} must be an origin plus an optional path of "
            "unreserved segments (A-Z a-z 0-9 . _ ~ -), with no query or fragment"
        )
    return path


def _has_dot_segment(path: str) -> bool:
    """``.`` or ``..`` as a whole segment: ``BASE_PATH_RE`` admits them, and a browser
    normalizes them away, so the path it sends is not the one written."""
    return any(seg in (".", "..") for seg in path.split("/"))


def cookie_path() -> str:
    return base_path() or "/"


def is_https() -> bool:
    return public_url().startswith("https")


def session_secret() -> str:
    return _env("SESSION_SECRET", DEV_SESSION_SECRET)


def deletion_code(user_id: str) -> str:
    """The code a user quotes to ask for their account to be deleted: 20 lowercase hex characters.

    Rotating ``SESSION_SECRET`` changes every code. That is harmless: rotation also signs
    everyone out, and the account page shows the new code. Never log it, or return it from
    any route but ``GET /api/account`` and the signed-in page at ``GET /`` (#4001), both
    ``private, no-store``.
    """
    return hmac.new(session_secret().encode(), b"deletion-code:" + user_id.encode(), hashlib.sha256).hexdigest()[:20]


def fs_token_enc_key() -> str:
    return grants.enc_key(os.environ)


def positive_int_env(name: str) -> int | None:
    """``name`` as a positive integer, or None when unset or empty. Raises otherwise, so a
    typo never falls back to the unset behaviour."""
    raw = _env(name)
    if not raw:
        return None
    # ASCII digits only: int() would also take "1_000", "+5" and non-ASCII digits.
    value = int(raw) if re.fullmatch(r"[0-9]+", raw) else 0
    if value < 1:
        raise RuntimeError(f"{name} is {raw!r}: set it to a positive integer, or leave it unset")
    return value


def max_users() -> int | None:
    """``GENEALOGY_MAX_USERS``: the user cap, or None (unset or empty) for no cap."""
    return positive_int_env("GENEALOGY_MAX_USERS")


def signin_calls_per_minute() -> int | None:
    """``GENEALOGY_SIGNIN_CALLS_PER_MINUTE`` (#3992): the sign-in budget, or None (unset) for
    none. At least 2: a sign-in takes two calls at once, so 1 would refuse every sign-in."""
    value = positive_int_env("GENEALOGY_SIGNIN_CALLS_PER_MINUTE")
    if value == 1:
        raise RuntimeError(
            "GENEALOGY_SIGNIN_CALLS_PER_MINUTE is '1': a sign-in takes two calls, so set it to 2 or more, "
            "or leave it unset"
        )
    return value


def oauth_issuer() -> str | None:
    """``OAUTH_ISSUER`` (#3997): the connector's authorization server, or None (unset) for
    none. The issuer is this tier's own origin, printed byte for byte as the tools tier
    prints it, so it must equal ``public_url()`` (which never ends in a slash) and
    PUBLIC_URL can carry no path: ``/.well-known/oauth-authorization-server`` cannot sit
    under a prefix the edge strips. The flow signs users in with FamilySearch, so that is
    required."""
    issuer = _env("OAUTH_ISSUER")
    if not issuer:
        return None
    problems = []
    if issuer != public_url():
        problems.append(f"it must equal PUBLIC_URL ({public_url()}), with no trailing slash")
    if base_path():
        problems.append("PUBLIC_URL must have no path")
    if not familysearch_enabled():
        problems.append("FAMILYSEARCH_WEB_ENABLED must be on")
    if problems:
        raise RuntimeError(f"Refusing to start: OAUTH_ISSUER is {issuer!r}, but " + "; ".join(problems))
    return issuer


def familysearch_enabled() -> bool:
    return _env("FAMILYSEARCH_WEB_ENABLED").lower() in {"1", "true", "yes", "on"}


class ClientConfigError(RuntimeError):
    """FamilySearch sign-in is enabled but the bundled client config cannot be read."""


def client_config_path() -> Path | None:
    explicit = _env("FAMILYSEARCH_CONFIG")
    if explicit:
        return Path(explicit)
    return next((p for p in CLIENT_CONFIG_CANDIDATES if p.is_file()), None)


def client_id() -> str:
    """The FamilySearch client id from the engine's bundled config -- its sole source
    (packages/engine/CLAUDE.md, auth). Raises rather than returning None: an unreadable config while
    sign-in is enabled must stop the tier, never fall through to "unconfigured", which
    is the state that turns dev-login back on."""
    path = client_config_path()
    if path is None:
        raise ClientConfigError(
            "FAMILYSEARCH_WEB_ENABLED is on but no familysearch.json was found; set "
            "FAMILYSEARCH_CONFIG or ship packages/engine/mcp-server/config/familysearch.json "
            "in the image"
        )
    try:
        value = json.loads(path.read_text(encoding="utf-8")).get("clientId")
    except (OSError, ValueError, AttributeError) as exc:
        raise ClientConfigError(f"cannot read the FamilySearch client config at {path}: {exc}") from exc
    if not isinstance(value, str) or not value.strip():
        raise ClientConfigError(f"{path} has no clientId")
    return value.strip()


def familysearch_configured() -> bool:
    return familysearch_enabled() and bool(client_id())


def dev_login_enabled() -> bool:
    """A local convenience only: offered when ``DEV_LOGIN=true`` AND FamilySearch is off
    AND the tier is not on an https host. Opt-in, so a deploy that forgot both FamilySearch
    and PUBLIC_URL (http by default) cannot expose a sign-in that takes any email unchecked."""
    dev = (os.environ.get("DEV_LOGIN") or "").strip().lower() == "true"
    return dev and not familysearch_enabled() and not is_https()


def preflight() -> None:
    """Refuse to start a misconfigured tier. Called first in the lifespan.

    - FamilySearch enabled with no readable client config: named error, not a silent
      fall-through to dev-login.
    - On an https PUBLIC_URL (a deployed host), or with FamilySearch sign-in on at any scheme
      (a token is real whatever the scheme, e.g. an http loopback PUBLIC_URL): a default or
      empty SESSION_SECRET forges every session and the OAuth state; a default or empty
      FS_TOKEN_ENC_KEY encrypts every token under a public string. Only http with sign-in off
      (compose's dev-login tier) may start on the defaults.
    - ``GENEALOGY_MAX_USERS`` other than a positive integer,
      ``GENEALOGY_SIGNIN_CALLS_PER_MINUTE`` other than a whole number of at least 2, or an
      ``FS_REDIRECT_URI`` that is not an absolute http(s) URL with a path, at any scheme.
    - An ``OAUTH_ISSUER`` that is not PUBLIC_URL, or one set with a PUBLIC_URL path or
      FamilySearch sign-in off (``oauth_issuer``).
    """
    base_path()
    max_users()
    signin_calls_per_minute()
    callback_path()
    oauth_issuer()
    fs_on = familysearch_enabled()
    if fs_on:
        client_id()
    if not (is_https() or fs_on):
        return
    problems = []
    for name, dev in (("SESSION_SECRET", DEV_SESSION_SECRET), ("FS_TOKEN_ENC_KEY", DEV_FS_TOKEN_ENC_KEY)):
        if _env(name) in ("", dev):
            problems.append(f"  {name} is unset or the development default; set it to a random secret")
    if problems:
        why = (f"PUBLIC_URL is {public_url()} (a deployed host)" if is_https()
               else "FAMILYSEARCH_WEB_ENABLED is on (patron tokens are stored)")
        raise RuntimeError(f"Refusing to start: {why}, but\n" + "\n".join(problems))


# ── cookies ──────────────────────────────────────────────────────────────────────


def _session_serializer() -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(session_secret(), salt="wb-session")


FS_OAUTH_SALT = "fs-oauth"


def _state_cookie(payload: dict[str, Any]) -> str:
    return URLSafeTimedSerializer(session_secret(), salt=FS_OAUTH_SALT).dumps(payload)


def session_cookie_value(user_id: str, *, iat: float | None = None) -> str:
    return _session_serializer().dumps({"uid": user_id, "iat": time.time() if iat is None else iat})


def read_session_cookie(token: str | None) -> dict[str, Any] | None:
    """``{uid, iat}``, or None for a missing, forged or expired cookie: the signature check
    is what ends the session."""
    if not token:
        return None
    try:
        data = _session_serializer().loads(token, max_age=SESSION_MAX_AGE_S)
    except BadSignature:
        return None
    return data if isinstance(data, dict) and isinstance(data.get("uid"), str) else None


def cookie_kwargs() -> dict[str, Any]:
    return {"httponly": True, "samesite": "lax", "secure": is_https(), "path": cookie_path()}


def oauth_state_cookie(verifier: str, state: str) -> str:
    return _state_cookie({"verifier": verifier, "state": state})


def connector_state_cookie(verifier: str, state: str, connector: dict[str, Any]) -> str:
    """The FamilySearch state cookie of a sign-in the connector's consent page started
    (#3997): the plain flow's, plus the pending authorization request and the terms
    acceptance the consent click gave. The same cookie and salt, so the one callback reads
    either; only the consent POST writes this shape, after checking the request it signed."""
    return _state_cookie({"verifier": verifier, "state": state, "connector": connector, "terms": True})


def read_oauth_state_cookie(token: str | None) -> dict[str, Any] | None:
    """The payload, or None for a missing, forged, expired or non-dict cookie."""
    if not token:
        return None
    try:
        data = URLSafeTimedSerializer(session_secret(), salt=FS_OAUTH_SALT).loads(token, max_age=FS_OAUTH_MAX_AGE)
    except BadSignature:
        return None
    return data if isinstance(data, dict) else None


def redirect_target() -> str:
    """Where a plain sign-in lands the browser: the account page, ``<PUBLIC_URL>/``, with the
    trailing slash a prefix needs."""
    return f"{public_url()}/"


def revoked(iat: Any, sessions_revoked_at: datetime | None) -> bool:
    if sessions_revoked_at is None:
        return False
    at = sessions_revoked_at if sessions_revoked_at.tzinfo else sessions_revoked_at.replace(tzinfo=timezone.utc)
    return float(iat or 0) <= at.timestamp()


# ── encryption at rest ───────────────────────────────────────────────────────────


def _fernet() -> Fernet:
    """The alpha's derivation, now ``grants.fernet`` -- so the tools tier decrypts what this
    tier writes."""
    return grants.fernet(fs_token_enc_key())


def encrypt(value: str) -> str:
    return grants.encrypt(value, fs_token_enc_key())


def decrypt(value: str | None) -> str | None:
    """Soft-fails to None on a value written under another key or not ciphertext at all;
    callers treat None as "no grant". Never use an undecryptable value as plaintext."""
    return grants.decrypt(value, fs_token_enc_key())


# ── the FamilySearch round-trip ──────────────────────────────────────────────────


def pkce() -> tuple[str, str]:
    """(verifier, S256 challenge), both base64url without padding."""
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    return verifier, challenge


def redirect_uri() -> str:
    """``FS_REDIRECT_URI`` (#3992), else a TOP-LEVEL /callback on the public URL. The dev
    key's only registration is http://127.0.0.1:1837/callback, which is why the compose
    override publishes this tier on 1837. Under a prefix PUBLIC_URL carries it, so the
    default registration is ``<prefix>/callback``. ``authorize_url`` and ``exchange_code``
    both send this value, as FamilySearch requires."""
    return _env("FS_REDIRECT_URI", f"{public_url()}/callback")


def callback_path() -> str:
    """The path the callback route is served at: ``redirect_uri()``'s, less PUBLIC_URL's
    prefix when it sits under it on a segment boundary (the edge strips the prefix before
    the request reaches the tier). The path is taken exactly as FamilySearch will send the
    browser back to it, so it must be unreserved segments (``BASE_PATH_RE``: no trailing
    slash, no percent-encoding, which the route would match differently). Raises on a
    redirect that is not an absolute http(s) URL, carries a query or fragment, or whose path
    is empty, ``/`` or the prefix itself (each of those is the account page), and on one on
    PUBLIC_URL's host outside its prefix, where the cookies are scoped. Another host stays
    allowed: P0.4's loopback bounce forwards to this one."""
    prefix = base_path()  # first, so a bad PUBLIC_URL is reported as itself
    uri = redirect_uri()
    parts = urlsplit(uri)
    path = parts.path
    if (parts.scheme not in ("http", "https") or not parts.hostname or "@" in parts.netloc
            or parts.query or parts.fragment or "?" in uri or "#" in uri or not path
            or not BASE_PATH_RE.match(path) or _has_dot_segment(path) or path == prefix):
        raise RuntimeError(
            f"Refusing to start: FS_REDIRECT_URI {uri!r} must be an absolute http(s) URL with no user "
            "info, whose path is one or more unreserved segments (A-Z a-z 0-9 . _ ~ -, no '.' or '..' "
            "segment) other than PUBLIC_URL's own path, with no trailing slash, query or fragment"
        )
    public = urlsplit(public_url())
    # Cookies are scoped to a host, whatever its port or spelling.
    same_host = parts.hostname.rstrip(".") == (public.hostname or "").rstrip(".")
    if same_host and parts.scheme != public.scheme:
        raise RuntimeError(
            f"Refusing to start: FS_REDIRECT_URI {uri!r} is on PUBLIC_URL's host under another scheme, "
            "where the sign-in cookies are not sent"
        )
    if prefix and same_host and not path.startswith(prefix + "/"):
        raise RuntimeError(
            f"Refusing to start: FS_REDIRECT_URI {uri!r} is on PUBLIC_URL's host but outside its path "
            f"{prefix!r}, where the sign-in cookies are not sent"
        )
    if prefix and path.startswith(prefix + "/"):
        path = path[len(prefix):]
    return path


def state_sha256(state: str) -> str:
    """The single-use state record's key (017_connector_auth.sql): lowercase hex sha256 of
    the UTF-8 state."""
    return hashlib.sha256(state.encode("utf-8")).hexdigest()


def authorize_url(challenge: str, state: str) -> str:
    """No ``scope`` at all (#3992): nothing refreshes, so it asks for no ``offline_access``."""
    from urllib.parse import urlencode

    params = {
        "response_type": "code",
        "client_id": client_id(),
        "redirect_uri": redirect_uri(),
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    }
    return FS_AUTHORIZE_URL + "?" + urlencode(params)


class SigninBudget:
    """The web tier's own FamilySearch sign-in budget (#3992, ``GENEALOGY_SIGNIN_CALLS_PER_MINUTE``):
    at most ``limit`` calls in any sliding 60 s, held in process memory. ``try_take`` checks
    and takes in one synchronous step, so no other coroutine runs between the two, and takes
    all ``n`` units or none. ``clock`` is for tests."""

    WINDOW_S = 60.0

    def __init__(self, limit: int, clock: Any = time.monotonic) -> None:
        from collections import deque

        self.limit = limit
        self._clock = clock
        self._taken: deque[float] = deque()

    def try_take(self, n: int) -> bool:
        now = self._clock()
        while self._taken and now - self._taken[0] >= self.WINDOW_S:
            self._taken.popleft()
        if len(self._taken) + n > self.limit:
            return False
        self._taken.extend([now] * n)
        return True

    def give_back(self, n: int) -> None:
        """Return the ``n`` most recent units: a sign-in that took them and then made no
        FamilySearch call (it lost the state's consume) spent nothing."""
        for _ in range(min(n, len(self._taken))):
            self._taken.pop()


async def exchange_code(code: str, verifier: str) -> dict[str, Any] | None:
    """Code + verifier -> the raw token JSON, or None on any non-200."""
    import httpx

    async with httpx.AsyncClient(timeout=30) as client:
        resp = await client.post(
            FS_TOKEN_URL,
            data={
                "grant_type": "authorization_code",
                "code": code,
                "client_id": client_id(),
                "code_verifier": verifier,
                "redirect_uri": redirect_uri(),
            },
            headers={"Accept": "application/json", "User-Agent": BROWSER_USER_AGENT},
        )
    if resp.status_code != 200:
        return None
    body = resp.json()
    return body if isinstance(body, dict) and body.get("access_token") else None


async def fetch_identity(access_token: str) -> dict[str, Any] | None:
    """``users[0]`` of /platform/users/current, or None. Read only the email and id: the
    endpoint also returns account PII."""
    import httpx

    async with httpx.AsyncClient(timeout=30) as client:
        resp = await client.get(
            FS_CURRENT_USER_URL,
            headers={"Authorization": f"Bearer {access_token}", "Accept": FS_ACCEPT, "User-Agent": BROWSER_USER_AGENT},
        )
    if resp.status_code != 200:
        return None
    users = resp.json().get("users") or []
    return users[0] if users and isinstance(users[0], dict) else None


def expires_at_from(token_json: dict[str, Any]) -> datetime:
    seconds = int(token_json.get("expires_in", FS_ACCESS_TOKEN_LIFETIME_S))
    return datetime.now(timezone.utc).replace(microsecond=0) + timedelta(seconds=seconds)
