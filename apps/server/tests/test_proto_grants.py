"""proto/grants.py, offline: the encryption both tiers must agree on, and the sign-in's
admission lock key and lock-timeout value. The lock itself needs Postgres:
test_proto_admission_pg.py.
"""

from __future__ import annotations

import ast
import json
import sys
from pathlib import Path

import pytest

from proto import grants

PROTO = Path(__file__).resolve().parents[1] / "proto"
sys.path.insert(0, str(PROTO))

from web import app, auth  # noqa: E402


def test_web_auth_ciphertext_decrypts_through_grants(monkeypatch):
    """grants.decrypt reads what the web tier encrypts with auth.encrypt, under the one
    FS_TOKEN_ENC_KEY both read; under another key it is None, never plaintext."""
    monkeypatch.setenv("FS_TOKEN_ENC_KEY", "shared key")
    key = grants.enc_key()
    assert key == "shared key"
    assert grants.decrypt(auth.encrypt("from-web"), key) == "from-web"
    assert auth.decrypt(grants.encrypt("from-grants", key)) == "from-grants"
    assert grants.decrypt(auth.encrypt("from-web"), "another key") is None
    monkeypatch.delenv("FS_TOKEN_ENC_KEY")
    assert grants.enc_key() == auth.DEV_FS_TOKEN_ENC_KEY == grants.DEV_FS_TOKEN_ENC_KEY
    assert grants.enc_key({"FS_TOKEN_ENC_KEY": "  "}) == grants.DEV_FS_TOKEN_ENC_KEY


def test_the_admission_lock_is_a_two_int4_key():
    """Two-int4 (never the engine's single-bigint space), positive, and the call casts the
    namespace, so the overload never depends on how the driver types a Python int (psycopg 3
    sends these as smallint today; an int8 would find no (bigint, integer) form)."""
    assert isinstance(grants.ADMISSION_LOCK_NS, int) and 0 < grants.ADMISSION_LOCK_NS < 2**31
    assert "%s::int4" in grants.ADMISSION_LOCK_SQL
    assert grants.ADMISSION_LOCK_SQL.startswith("SELECT pg_advisory_xact_lock(")
    # The web image imports it as `grants`: one file, one key space.
    assert Path(app.grants.__file__).resolve() == Path(grants.__file__).resolve()


@pytest.mark.parametrize("seconds, value", [(None, "5000ms"), (0.25, "250ms"), (2, "2000ms"), (0, "1ms"), (0.0001, "1ms")])
def test_the_signin_lock_wait_is_always_bounded(seconds, value):
    """lock_timeout '0' is NO limit, so a cap that rounds to zero must not reach it."""
    assert grants.signin_lock_timeout(seconds) == value
    assert grants.SIGNIN_LOCK_TIMEOUT_SQL == "SELECT set_config('lock_timeout', %s, true)", \
        "is_local true: the bound ends with the transaction that holds the lock"


def _third_party_imports(source: str) -> set[str]:
    names: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            names.update(a.name.split(".")[0] for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            names.add(node.module.split(".")[0])
    return {n for n in names if n not in sys.stdlib_module_names and n != "__future__"}


def test_grants_imports_only_stdlib_and_cryptography():
    """grants.py stays importable with nothing but cryptography installed, and never reaches
    `app`, which no image copies."""
    assert _third_party_imports((PROTO / "grants.py").read_text(encoding="utf-8")) == {"cryptography"}


@pytest.mark.parametrize("source, expected", [
    ("import httpx", {"httpx"}),
    ("def f():\n    from app.config import x\n", {"app"}),
    ("import os, json\nfrom collections.abc import Mapping", set()),
    ("from cryptography.fernet import Fernet", {"cryptography"}),
])
def test_the_import_reader_sees_each_shape(source, expected):
    assert _third_party_imports(source) == expected


# -- the shared Fernet vector (self-hosted beta E1, issue #3984) ----------------------

# One fixture, two implementations. The engine decrypts the FamilySearch access
# token this tier encrypted, with its own ~60-line Fernet
# in packages/engine/mcp-server/src/auth/fernet.ts rather than a dependency in a
# tree that ships to desktops. Nothing else makes the two agree, so this vector
# is the contract.
#
# NEITHER SIDE MAY REGENERATE IT. A vector rewritten whenever the two disagree
# is a loopback, not a cross-language check: both implementations could drift
# together with both suites green. A failure here means an implementation is
# wrong.
_FERNET_VECTOR = (
    Path(__file__).resolve().parents[3]
    / "packages/engine/mcp-server/tests/fixtures/fernet-vector.json"
)


def test_the_shared_fernet_vector_decrypts_here_too():
    """The engine's tests/auth/fernet.test.ts decrypts this same file."""
    vector = json.loads(_FERNET_VECTOR.read_text(encoding="utf-8"))
    assert grants.decrypt(vector["token"], vector["key"]) == vector["plaintext"]


def test_the_shared_vector_carries_non_ascii():
    """Deliberate: a latin-1 or ascii decode on either side passes every ASCII
    token and corrupts real ones only in production."""
    vector = json.loads(_FERNET_VECTOR.read_text(encoding="utf-8"))
    assert not vector["plaintext"].isascii()


def test_the_shared_vector_is_padded_urlsafe_base64():
    """urlsafe_b64decode REQUIRES padding and raises without it, so an engine
    that emitted Node's unpadded `base64url` would write tokens this tier cannot
    read at all -- while its own round trip stayed green."""
    vector = json.loads(_FERNET_VECTOR.read_text(encoding="utf-8"))
    assert len(vector["token"]) % 4 == 0
