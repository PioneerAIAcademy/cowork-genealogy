"""U19: ``grants.QUEUE_TRY_LOCK_SQL``, the try-variant of a session's queue lock."""

from __future__ import annotations

from proto import grants


def test_the_try_lock_takes_the_queue_lock_s_own_key():
    """Spelled differently, the try would lock another key and exclude nothing."""
    assert grants.QUEUE_TRY_LOCK_SQL == grants.QUEUE_LOCK_SQL.replace("pg_advisory_xact_lock",
                                                                      "pg_try_advisory_xact_lock")
