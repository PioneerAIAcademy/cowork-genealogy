"""`skill_invocation.is_settled_conflict`, over fixed vectors.

`resolved` and `moot` both settle a conflict. Issue #2359 was a definition that
skipped only `resolved`, so a moot conflict still blocked a tier and a question
resolve, and the refusal called it "unresolved".
"""

from __future__ import annotations

import pytest

from harness.skill_invocation import is_settled_conflict

# (label, conflict, settled?)
VECTORS: list[tuple[str, object, bool]] = [
    ("resolved", {"id": "c_001", "status": "resolved"}, True),
    ("moot", {"id": "c_001", "status": "moot"}, True),
    ("unresolved", {"id": "c_001", "status": "unresolved"}, False),
    ("status absent", {"id": "c_001"}, False),
    ("status null", {"id": "c_001", "status": None}, False),
    ("status in the wrong case", {"id": "c_001", "status": "Resolved"}, False),
    ("status not a string", {"id": "c_001", "status": ["resolved"]}, False),
    ("not an object", None, False),
]


@pytest.mark.parametrize("label,conflict,expected", VECTORS, ids=[v[0] for v in VECTORS])
def test_is_settled_conflict_answers_this_vector(label, conflict, expected):
    assert is_settled_conflict(conflict) is expected
