"""Direct tests for the research-exhaustiveness unextracted-find check (issue #1157).

Same reason as the sibling validator tests: `pyproject.toml` sets
`testpaths = ["tests"]`, so nothing under `validators/` is collected by
`make harness-test`, and a validator's pass/fail set otherwise appears only
inside a paid per-skill run.

The scenario cases build an after-state from `flynn-skipped-death-cert`, whose
every positive log entry has its finds extracted, so a scenario edit that
leaves a find unextracted fails here, not in a paid run. The synthetic cases
pin the counting rules `logAssertionCounter` uses
(packages/engine/mcp-server/src/utils/log-assertion-count.ts).
"""

import copy
import json
import sys
from pathlib import Path

import pytest

_VALIDATORS_DIR = Path(__file__).resolve().parents[2] / "validators"
sys.path.insert(0, str(_VALIDATORS_DIR))

# Aliased: pyproject.toml collects `test_*`, so the name imported as-is would
# be collected here with fixtures pytest cannot supply.
from test_research_exhaustiveness import (  # noqa: E402
    test_declared_cites_no_unextracted_find as _check,
    unextracted_finds,
)

_SCENARIOS = Path(__file__).resolve().parents[3] / "fixtures" / "scenarios"
BEFORE = json.loads((_SCENARIOS / "flynn-skipped-death-cert" / "research.json").read_text(encoding="utf-8"))
ALL_LOG_IDS = [e["id"] for e in BEFORE["log"]]


def _declared(research: dict, stopped_because: str = "question_answered") -> dict:
    after = copy.deepcopy(research)
    q = next(q for q in after["questions"] if q["id"] == "q_001")
    q["status"] = "exhaustive_declared"
    q["search_stop"] = {
        "stopped_because": stopped_because,
        "justification": "Parentage established.",
        "log_entry_ids": list(ALL_LOG_IDS),
        "stop_criteria": {k: "met" for k in (
            "goal_alignment", "repository_breadth", "original_substitution",
            "independent_verification", "evidence_class", "conflict_resolution", "overturn_risk")},
    }
    return after


def _run(after: dict, before: dict = BEFORE) -> None:
    try:
        _check({"research_json": before, "files": {}}, {"research_json": after, "files": {}})
    except pytest.skip.Exception as exc:  # a skip here is a broken gate, not a pass
        pytest.fail(f"check skipped instead of running: {exc}")


def _assertions_of(research: dict, log_id: str) -> list[dict]:
    return [a for a in research["assertions"] if a.get("log_entry_id") == log_id]


# --- the scenario: fires ---------------------------------------------

def test_fires_when_a_cited_finds_assertions_lose_their_log_id():
    after = _declared(BEFORE)
    for a in _assertions_of(after, "log_012"):
        a["log_entry_id"] = None
    with pytest.raises(AssertionError, match="log_012"):
        _run(after)


def test_fires_when_a_cited_finds_assertions_are_all_superseded():
    after = _declared(BEFORE)
    for a in _assertions_of(after, "log_012"):
        a["superseded_by"] = "a_999"
    with pytest.raises(AssertionError, match="log_012"):
        _run(after)


# --- the scenario: stays quiet ---------------------------------------

def test_passes_on_the_scenario_as_built():
    _run(_declared(BEFORE))


def test_passes_when_one_of_two_assertions_loses_its_log_id():
    after = _declared(BEFORE)
    pair = _assertions_of(after, "log_012")
    assert len(pair) == 2
    pair[0]["log_entry_id"] = None
    _run(after)


def test_passes_when_the_unextracted_find_is_logged_partial():
    after = _declared(BEFORE)
    for a in _assertions_of(after, "log_012"):
        a["log_entry_id"] = None
    next(e for e in after["log"] if e["id"] == "log_012")["outcome"] = "partial"
    _run(after)


def test_passes_when_only_negative_entries_are_cited():
    after = _declared(BEFORE)
    q = next(q for q in after["questions"] if q["id"] == "q_001")
    q["search_stop"]["log_entry_ids"] = [e["id"] for e in after["log"] if e["outcome"] == "negative"]
    for a in after["assertions"]:
        a["log_entry_id"] = None
    _run(after)


def test_passes_when_no_declaration_is_written():
    after = copy.deepcopy(BEFORE)
    for a in _assertions_of(after, "log_012"):
        a["log_entry_id"] = None
    _run(after)


def test_passes_when_the_stop_is_not_a_gate_value():
    after = _declared(BEFORE, stopped_because=None)
    for a in _assertions_of(after, "log_012"):
        a["log_entry_id"] = None
    _run(after)


# --- the engine's counting rules, on a synthetic log -----------------

_ARK = "ark:/61903/1:1:"


def _sidecar(rows: list[dict]) -> str:
    return json.dumps({"payload": {"results": rows}})


def _synthetic_state() -> dict:
    log = [
        {"id": "log_001", "tool": "record_search", "outcome": "positive", "results_ref": "results/log_001.json"},
        {"id": "log_002", "tool": "record_read", "outcome": "positive",
         "query": {"recordId": _ARK + "AAAA-111"}, "results_ref": "results/log_002.json"},
        {"id": "log_003", "tool": "record_search", "outcome": "positive", "results_ref": "results/log_003.json"},
        {"id": "log_004", "tool": "wiki_search", "outcome": "positive"},
        {"id": "log_005", "tool": "record_search", "outcome": "positive", "results_ref": "results/log_005.json"},
        {"id": "log_006", "tool": "image_transcribe", "outcome": "positive", "written_by": "image_transcribe"},
        {"id": "log_007", "tool": "fulltext_search", "outcome": "positive", "results_ref": "results/log_007.json"},
    ]
    files = {
        "results/log_001.json": _sidecar([{"recordId": _ARK + "AAAA-111"}]),
        "results/log_002.json": _sidecar([
            {"recordId": _ARK + "AAAA-111"},
            {"recordId": _ARK + "CCCC-CHILD",
             "gedcomx": {"persons": [{"ark": _ARK + "CCCC-CHILD"}, {"ark": _ARK + "CCCC-FATHER"}]}},
        ]),
        "results/log_003.json": _sidecar([{"recordId": _ARK + "BBBB-222"}]),
        # A hit on the father's persona; the record was read and extracted under the child's.
        "results/log_005.json": _sidecar([{"recordId": _ARK + "CCCC-FATHER"}]),
        # fulltext_search hits carry `id`, not `recordId`.
        "results/log_007.json": _sidecar([{"id": _ARK + "AAAA-111"}]),
    }
    assertions = [
        {"id": "a_001", "log_entry_id": "log_002", "record_id": _ARK + "AAAA-111"},
        {"id": "a_002", "log_entry_id": "log_002", "record_id": _ARK + "CCCC-CHILD"},
    ]
    return {"research_json": {"log": log, "assertions": assertions}, "files": files}


@pytest.mark.parametrize("log_id", [
    "log_001",  # a search whose hit was extracted under its own record_read entry
    "log_002",  # the record_read itself
    "log_004",  # wiki_search: the engine gives it no count
    "log_005",  # a hit on another persona of an extracted record
    "log_006",  # a page image_transcribe logged itself: a read, not a find
    "log_007",  # a fulltext_search hit, read from `id`
])
def test_counts_as_the_engine_does_when_extracted_or_uncounted(log_id):
    assert unextracted_finds(_synthetic_state(), [log_id]) == []


def test_flags_a_search_whose_hit_nobody_extracted():
    assert unextracted_finds(_synthetic_state(), ["log_003"]) == ["log_003"]


def test_flags_a_read_once_its_assertions_are_superseded():
    state = _synthetic_state()
    for a in state["research_json"]["assertions"]:
        a["superseded_by"] = "a_009"
    assert unextracted_finds(state, ["log_001", "log_002"]) == ["log_001", "log_002"]
