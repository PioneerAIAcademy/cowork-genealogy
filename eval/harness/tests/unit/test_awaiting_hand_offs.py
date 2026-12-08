"""`step_boundary.py`'s "waiting on the researcher" rule, over fixed vectors.

An external-site search is an errand: we hand out a URL, the researcher brings
back a capture. Between those the plan item is open but is NOT work the agent
can do, so the step boundary excludes it from `open_items` and one does not hold
a turn's boundary open.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

_REPO = Path(__file__).resolve().parents[4]
_PY_PATH = _REPO / "packages" / "engine" / "old-stack-runtime" / "hooks" / "step_boundary.py"


def _load_python():
    spec = importlib.util.spec_from_file_location("_genealogy_step_boundary_hand_offs", _PY_PATH)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {_PY_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


sb = _load_python()


def _hand_off(log_id, url, outcome, captured, item_id="pli_001", site="ancestry"):
    return {
        "id": log_id,
        "tool": "external_site",
        "outcome": outcome,
        "plan_item_id": item_id,
        "external_site": {"site": site, "url_generated": url, "capture_received": captured},
    }


URL = "https://example.test/search?q=flynn"
OTHER = "https://example.test/search?q=other"

# (label, log, the plan-item ids still waiting)
VECTORS: list[tuple[str, list, list[str]]] = [
    ("no log at all", [], []),
    (
        "an open hand-off waits",
        [_hand_off("log_001", URL, "partial", False)],
        ["pli_001"],
    ),
    (
        "a capture that came back closes it",
        [_hand_off("log_001", URL, "partial", True)],
        [],
    ),
    (
        "a later entry for the same url closes it, capture or not",
        [_hand_off("log_001", URL, "partial", False), _hand_off("log_002", URL, "error", False)],
        [],
    ),
    (
        "a later entry for a DIFFERENT url does not close it",
        [_hand_off("log_001", URL, "partial", False), _hand_off("log_002", OTHER, "positive", True, "pli_002")],
        ["pli_001"],
    ),
    (
        "a positive entry logged without a capture waits on nobody (#2864)",
        [_hand_off("log_001", URL, "positive", False)],
        [],
    ),
    (
        "an EARLIER close does not close a later hand-off at the same url",
        [_hand_off("log_001", URL, "error", False), _hand_off("log_002", URL, "partial", False)],
        ["pli_001"],
    ),
    (
        "two open hand-offs on different items",
        [
            _hand_off("log_001", URL, "partial", False, "pli_001"),
            _hand_off("log_002", OTHER, "partial", False, "pli_002"),
        ],
        ["pli_001", "pli_002"],
    ),
    (
        "a non-external_site entry is ignored",
        [{"id": "log_001", "tool": "record_search", "outcome": "partial", "plan_item_id": "pli_001"}],
        [],
    ),
    (
        "an entry with no id is ignored",
        [{k: v for k, v in _hand_off("log_001", URL, "partial", False).items() if k != "id"}],
        [],
    ),
    (
        "an entry with no url is ignored",
        [{"id": "log_001", "tool": "external_site", "outcome": "partial",
          "plan_item_id": "pli_001", "external_site": {"site": "ancestry", "capture_received": False}}],
        [],
    ),
    (
        "a hand-off with no plan item waits, but holds no item open",
        [_hand_off("log_001", URL, "partial", False, item_id=None)],
        [],
    ),
]


def _python_answer(log: list) -> list[str]:
    return sorted(sb.awaiting_upload_item_ids({"log": log}))


@pytest.mark.parametrize("label,log,expected", VECTORS, ids=[v[0] for v in VECTORS])
def test_the_python_copy_answers_this_vector(label, log, expected):
    assert _python_answer(log) == sorted(expected)


def test_the_python_rows_carry_what_the_host_posts():
    """The row the chat shows: id, site, url and item, a no-item hand-off included."""
    rows = sb.awaiting_hand_offs({"log": [_hand_off("log_001", URL, "partial", False, item_id=None)]})
    assert rows == [{"log_id": "log_001", "site": "ancestry", "url_generated": URL, "plan_item_id": None}]


def test_the_python_copy_was_actually_loaded():
    """A test over an unloaded module passes vacuously."""
    assert callable(getattr(sb, "awaiting_upload_item_ids", None))
    assert callable(getattr(sb, "awaiting_hand_offs", None))


