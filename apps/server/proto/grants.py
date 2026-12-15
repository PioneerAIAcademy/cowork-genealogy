"""The FamilySearch access token's encryption at rest, and the sign-in's admission lock.

The web tier encrypts each patron's access token into ``familysearch_tokens``; the tools
tier decrypts it with the same derivation (``packages/engine/mcp-server/src/auth/fernet.ts``,
pinned by ``tests/fixtures/fernet-vector.json``). The web image copies this module as
``/app/grants.py``, imported as ``grants``. Stdlib and ``cryptography`` only.

The admission lock is a two-int4 advisory key, ``(ADMISSION_LOCK_NS, 0)``, so the engine's
single-bigint key space never overlaps. It is transaction-scoped and ONE key for the whole
tier: a capped sign-in holds it across counting ``users`` and inserting the new row, so two
sign-ins at cap-1 cannot both pass the count. Taken inside ``upsert_user``'s transaction only
when ``GENEALOGY_MAX_USERS`` is set and neither the FamilySearch id nor the email has a row
(#3992). ``SIGNIN_LOCK_TIMEOUT_SQL`` bounds that wait and the returning user's row lock alike.
"""

from __future__ import annotations

import base64
import hashlib
import os
from collections.abc import Mapping

from cryptography.fernet import Fernet, InvalidToken

# The hosted alpha's development default (its app/config.py, at the old-server tag).
# web/auth.py's preflight refuses it on an https PUBLIC_URL or with FamilySearch sign-in on.
DEV_FS_TOKEN_ENC_KEY = "dev-insecure-fs-token-key-change-me"

ADMISSION_LOCK_NS = 30304
# One key for the tier, not per patron: the cap counts every user.
ADMISSION_LOCK_SQL = "SELECT pg_advisory_xact_lock(%s::int4, 0)"
# A sign-in holds its locks for a few single-row statements, so a wait this long means a
# holder that is not coming back (a host lost mid-transaction holds it until keepalive).
SIGNIN_LOCK_TIMEOUT_S = 5.0
# First in the sign-in's transaction; the value is ``signin_lock_timeout()``.
SIGNIN_LOCK_TIMEOUT_SQL = "SELECT set_config('lock_timeout', %s, true)"


def signin_lock_timeout(seconds: float | None = None) -> str:
    """``SIGNIN_LOCK_TIMEOUT_SQL``'s value (default ``SIGNIN_LOCK_TIMEOUT_S``): whole
    milliseconds, at least 1, since 0 is no limit at all."""
    seconds = SIGNIN_LOCK_TIMEOUT_S if seconds is None else seconds
    return f"{max(1, round(seconds * 1000))}ms"


def enc_key(env: Mapping[str, str] | None = None) -> str:
    """``FS_TOKEN_ENC_KEY``, else the development default."""
    value = ((os.environ if env is None else env).get("FS_TOKEN_ENC_KEY") or "").strip()
    return value or DEV_FS_TOKEN_ENC_KEY


def fernet(key: str) -> Fernet:
    """The hosted alpha's derivation (its app/crypto.py, at the old-server tag): SHA-256 of the configured
    string, urlsafe-base64 -- so any strong random value works as the key."""
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(key.encode("utf-8")).digest()))


def encrypt(value: str, key: str) -> str:
    return fernet(key).encrypt(value.encode("utf-8")).decode("ascii")


def decrypt(value: str | None, key: str) -> str | None:
    """Soft-fails to None on a value written under another key or not ciphertext at all;
    callers treat None as undecryptable. Never use such a value as plaintext."""
    if value is None:
        return None
    try:
        return fernet(key).decrypt(value.encode("ascii")).decode("utf-8")
    except (InvalidToken, UnicodeError):
        return None
