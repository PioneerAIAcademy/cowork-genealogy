"""Unit tests for the e2e tree-read block (a run integrity guard).

The model must not recover the stripped answer by reading it off the live
FamilySearch tree: a lite run refuses the tools that read it, and the person
tools answer from the fixture's starting tree. See e2e-test-spec.md §17.3.
"""

from __future__ import annotations

from e2e.lite_support import _bare_tool_name


def test_bare_tool_name_strips_mcp_prefix():
    assert _bare_tool_name("mcp__genealogy__person_read") == "person_read"
    assert _bare_tool_name("person_read") == "person_read"
    assert _bare_tool_name("Read") == "Read"


# --- per-fixture blocked tools (e2e-test-spec.md §3.1, `blocked_tools`) --

def test_fixture_blocked_tool_matches_bare_name():
    from e2e.lite_support import is_fixture_blocked_tool
    blocked = frozenset({"wiki_search"})
    assert is_fixture_blocked_tool("mcp__genealogy__wiki_search", blocked) is True
    assert is_fixture_blocked_tool("mcp__genealogy__record_search", blocked) is False


def test_fixture_blocked_tool_ignores_non_mcp_and_empty_set():
    from e2e.lite_support import is_fixture_blocked_tool
    assert is_fixture_blocked_tool("wiki_search", frozenset({"wiki_search"})) is False
    assert is_fixture_blocked_tool("Read", frozenset({"wiki_search"})) is False
    assert is_fixture_blocked_tool("mcp__genealogy__wiki_search", frozenset()) is False


def test_load_fixture_parses_blocked_tools(tmp_path):
    """fixture.json blocked_tools round-trips into Fixture.blocked_tools;
    omitted field defaults to an empty frozenset."""
    import json
    from e2e.lite_support import load_fixture

    base = {
        "id": "t",
        "researcher_question": "q?",
        "tags": {},
        "model": {},
    }
    findings = {"findings": []}
    for name, extra, want in (
        ("with-block", {"blocked_tools": ["wiki_search"]}, frozenset({"wiki_search"})),
        ("without-block", {}, frozenset()),
    ):
        d = tmp_path / name
        d.mkdir()
        (d / "fixture.json").write_text(
            json.dumps({**base, "id": name, **extra}), encoding="utf-8"
        )
        (d / "expected-findings.json").write_text(json.dumps(findings), encoding="utf-8")
        fx = load_fixture(d)
        assert fx.blocked_tools == want, name


# --- turn-cap error reclassification ----------------------------------

def test_turn_cap_error_recognized():
    from e2e.lite_support import is_turn_cap_error
    assert is_turn_cap_error("Claude Code returned an error result: Reached maximum number of turns (100)")
    assert is_turn_cap_error("Reached MAXIMUM NUMBER OF TURNS (250)")  # case-insensitive


def test_non_turn_cap_errors_not_reclassified():
    from e2e.lite_support import is_turn_cap_error
    assert not is_turn_cap_error("some other SDK error")
    assert not is_turn_cap_error(None)
    assert not is_turn_cap_error("")


# --- direct project-file write block (guardrail-enforcement-spec.md §6) --


