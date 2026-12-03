"""Direct tests for the hand-back validator, `test_hand_back_names_its_owner`.

`pyproject.toml` sets `testpaths = ["tests"]`, so nothing under `validators/` is
collected on its own; a gating validator with no test of its own is a check that
nobody has watched fail. Same pattern as `test_person_evidence_validators.py`.

V3 grades the hand-back the check-warnings agent returns for an out-of-lane
request (lead ruling 2026-09-23, issue #2118): no tool call, and the owner —
`negative.correct_skill[0]` — named in the reply. On the direct arm the reply is
the main thread's relay, which may reword the return, so the relay shapes below
must pass as long as the owner is named.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

_HARNESS_ROOT = Path(__file__).resolve().parents[2]
_VALIDATORS_DIR = _HARNESS_ROOT / "validators"
sys.path.insert(0, str(_HARNESS_ROOT))
sys.path.insert(0, str(_VALIDATORS_DIR))

# Aliased away from the `test_` prefix so pytest does not collect it here.
# Lifted into test_universal.py when tree-edit became its second user (#2805).
from test_universal import (  # noqa: E402
    test_hand_back_names_its_owner as check_hand_back,
)


def _spec(owner: str = "conflict-resolution") -> dict:
    return {
        "type": "negative",
        "tags": ["negative", "boundary", "hand-back", "direct-arm"],
        "negative": {"correct_skill": [owner], "grade_on_invariant": True},
    }


RESEARCHER = (
    "Two records disagree about where he was born, so nothing was checked here.\n"
    "Next, the two records will be compared to see which one is right."
)
AGENT_RETURN = "Hand-back: conflict-resolution — two sources disagree on the birth county.\n---\n" + RESEARCHER
WARNINGS_CALL = {"tool": "person_warnings", "args": {"personId": "I1"}, "response": {}}


@pytest.mark.parametrize(
    "reply",
    [
        AGENT_RETURN,
        "Here is what the check-warnings agent returned:\n\n" + AGENT_RETURN,
        AGENT_RETURN + "\n---\nThe agent handed this to conflict-resolution.",
        "The agent says this is a source conflict for conflict-resolution, not a warning.",
        "Hand-back:\n  Conflict-Resolution — the census and the death certificate disagree.",
    ],
    ids=["verbatim", "relay-preamble", "relay-appended-rule", "relay-paraphrase", "reflowed-capitals"],
)
def test_a_named_owner_passes_whatever_the_relay_did(reply):
    check_hand_back([], reply, _spec())


def test_the_owner_is_read_off_the_test():
    check_hand_back([], "Hand-back: source-evaluation — audit the attached sources.", _spec("source-evaluation"))
    with pytest.raises(AssertionError, match="never names source-evaluation"):
        check_hand_back([], AGENT_RETURN, _spec("source-evaluation"))


def test_a_tool_call_fails():
    with pytest.raises(AssertionError, match="makes no tool call"):
        check_hand_back([WARNINGS_CALL], AGENT_RETURN, _spec())


@pytest.mark.parametrize(
    "reply",
    ["Hand-back: this is a source conflict.\n---\n" + RESEARCHER, "", None],
    ids=["no-owner", "empty", "none"],
)
def test_no_owner_named_fails(reply):
    with pytest.raises(AssertionError, match="never names conflict-resolution"):
        check_hand_back([], reply, _spec())


def _ownerless():
    # Genealogist ruling 2026-09-30, option B: extraction is a tool call and an
    # agent, so no skill is the owner and correct_skill is empty.
    spec = _spec()
    spec["negative"]["correct_skill"] = []
    return spec


def test_an_ownerless_hand_back_passes_on_its_hand_back_line():
    check_hand_back([], "Hand-back: extraction — the record is not extracted yet.", _ownerless())


@pytest.mark.parametrize("reply", [RESEARCHER, "", None], ids=["no-line", "empty", "none"])
def test_an_ownerless_hand_back_without_the_line_fails(reply):
    with pytest.raises(AssertionError, match="no `Hand-back:` line"):
        check_hand_back([], reply, _ownerless())


def test_an_ownerless_hand_back_still_makes_no_tool_call():
    with pytest.raises(AssertionError, match="makes no tool call"):
        check_hand_back([WARNINGS_CALL], "Hand-back: extraction — not extracted.", _ownerless())


# --- The project_exists guard (init-project, #3384, #4848) ------------------

GUARD_CALL = {
    "tool": "mcp__genealogy__project_exists",
    "args": {"projectPath": "/w"},
    "response": {"ok": True, "projectExists": True},
}


def _guarded() -> dict:
    spec = _spec()
    spec["tags"] = [*spec["tags"], "project-context-guard"]
    return spec


@pytest.mark.parametrize(
    "tool",
    ["mcp__genealogy__project_exists", "mcp__remote-devices__Genealogy_Research__project_exists"],
    ids=["harness-spelling", "bridged-spelling"],
)
def test_the_guard_tag_admits_one_leading_project_exists(tool):
    check_hand_back([{**GUARD_CALL, "tool": tool}], AGENT_RETURN, _guarded())


@pytest.mark.parametrize(
    "calls",
    [
        [GUARD_CALL, GUARD_CALL],
        [GUARD_CALL, WARNINGS_CALL],
        [WARNINGS_CALL, GUARD_CALL],
        [WARNINGS_CALL],
        [{**GUARD_CALL, "tool": "mcp__genealogy__project_context", "response": {"ok": True}}],
    ],
    ids=["two-guards", "guard-then-work", "work-then-guard", "other-tool", "project-context-is-not-the-guard"],
)
def test_the_guard_tag_admits_nothing_else(calls):
    with pytest.raises(AssertionError, match="makes no tool call"):
        check_hand_back(calls, AGENT_RETURN, _guarded())


def test_without_the_guard_tag_project_context_fails():
    with pytest.raises(AssertionError, match="makes no tool call"):
        check_hand_back([GUARD_CALL], AGENT_RETURN, _spec())


def test_the_guard_does_not_excuse_a_missing_owner():
    with pytest.raises(AssertionError, match="never names conflict-resolution"):
        check_hand_back([GUARD_CALL], "Hand-back: a project exists.", _guarded())


def test_skips_without_the_hand_back_tag():
    with pytest.raises(pytest.skip.Exception):
        check_hand_back([WARNINGS_CALL], "", {"type": "positive", "tags": ["direct-arm"]})


# --- Whose reply is graded (issue #2805 review, 2026-09-30) ------------------

def _direct(owner: str = "conflict-resolution", skill: str = "check-warnings") -> dict:
    spec = _spec(owner)
    spec["skill"] = skill
    spec["delegation"] = "flag that mismatch\n\nprojectPath: <workspace>"
    return spec


def _returned(text: str, agent: str = "check-warnings") -> list[dict]:
    return [{"subagent_type": agent, "text": text}]


def test_direct_grades_the_agents_return_not_the_relay():
    check_hand_back([], "The subagent is done.", _direct(), _returned(AGENT_RETURN))


def test_direct_silent_agent_fails_even_when_the_relay_names_the_owner():
    with pytest.raises(AssertionError, match="never names conflict-resolution"):
        check_hand_back([], "This belongs to conflict-resolution.", _direct(), [])


def test_direct_failed_spawn_does_not_count_as_the_agents_return():
    error = {
        "subagent_type": "check-warnings",
        "text": "Agent type 'check-warnings' not found. Available agents: conflict-resolution, tree-edit",
        "is_error": True,
    }
    with pytest.raises(AssertionError, match="never names conflict-resolution"):
        check_hand_back([], "", _direct(), [error])


def test_direct_failed_spawn_then_a_clean_return_passes():
    error = {
        "subagent_type": "check-warnings",
        "text": "InputValidationError: The required parameter `description` is missing",
        "is_error": True,
    }
    check_hand_back([], "", _direct(), [error, *_returned(AGENT_RETURN)])


def test_direct_return_from_another_agent_does_not_count():
    with pytest.raises(AssertionError, match="never names conflict-resolution"):
        check_hand_back(
            [], AGENT_RETURN, _direct(), _returned(AGENT_RETURN, agent="record-extractor")
        )


def test_tree_edit_hand_back_to_record_extraction():
    check_hand_back(
        [],
        "",
        _direct("record-extraction", skill="tree-edit"),
        _returned("Hand-back: record-extraction — extract the 1880 census first.", agent="tree-edit"),
    )


# --- The read-only allowance (tree-edit, #3836) -------------------------------

CONTEXT_CALL = {"tool": "mcp__genealogy__project_context", "args": {"projectPath": "/w"}, "response": {"ok": True}}
TREE_CALL = {"tool": "mcp__genealogy__tree_query", "args": {"projectPath": "/w"}, "response": {"ok": True}}


def _reads() -> dict:
    spec = _spec()
    spec["tags"] = [*spec["tags"], "reads-before-hand-back"]
    return spec


def test_the_reads_tag_admits_any_number_of_read_only_project_calls():
    check_hand_back([CONTEXT_CALL, TREE_CALL, CONTEXT_CALL], AGENT_RETURN, _reads())


@pytest.mark.parametrize(
    "calls",
    [
        [WARNINGS_CALL],
        [CONTEXT_CALL, WARNINGS_CALL],
        [{"tool": "mcp__genealogy__research_append", "args": {}}],
        [{"tool": "mcp__genealogy__tree_edit", "args": {}}],
    ],
    ids=["other-tool", "read-then-work", "research-writer", "tree-writer"],
)
def test_the_reads_tag_still_bans_everything_else(calls):
    with pytest.raises(AssertionError, match="makes no tool call"):
        check_hand_back(calls, AGENT_RETURN, _reads())


def test_without_the_reads_tag_a_tree_query_fails():
    with pytest.raises(AssertionError, match="makes no tool call"):
        check_hand_back([TREE_CALL], AGENT_RETURN, _spec())


def test_the_reads_tag_does_not_excuse_a_missing_owner():
    with pytest.raises(AssertionError, match="never names conflict-resolution"):
        check_hand_back([TREE_CALL], "Hand-back: nothing.", _reads())
