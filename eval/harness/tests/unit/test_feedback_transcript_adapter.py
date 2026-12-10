"""Unit tests for the hosted-feedback transcript adapter + its detector wiring
(issue #1558). All input is SYNTHETIC Claude-Code-shaped JSONL written here by
hand — never a real feedback bundle (bundle content must not enter the repo;
root CLAUDE.md, docs/alpha-feedback-guide.md)."""

from __future__ import annotations

import json
from pathlib import Path

from e2e.feedback_transcript_adapter import adapt_bundle, adapt_bundle_transcript
from harness.skill_invocation import find_unguarded_protected_writes


def _write_jsonl(path: Path, records: list[dict]) -> None:
    path.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")


def _assistant(tool_use_blocks: list[dict], *, session_id: str = "s1") -> dict:
    return {
        "type": "assistant",
        "sessionId": session_id,
        "message": {"role": "assistant", "content": tool_use_blocks},
    }


def _user_result(blocks: list[dict], *, session_id: str = "s1") -> dict:
    return {
        "type": "user",
        "sessionId": session_id,
        "message": {"role": "user", "content": blocks},
    }


def test_tool_use_block_becomes_one_entry(tmp_path):
    log = tmp_path / "session-log.jsonl"
    _write_jsonl(log, [
        _assistant([
            {"type": "text", "text": "thinking out loud"},
            {"type": "tool_use", "id": "tu1", "name": "research_append",
             "input": {"section": "assertions", "op": "append"}},
        ]),
    ])
    out = adapt_bundle_transcript(log)
    assert len(out["tool_calls"]) == 1
    entry = out["tool_calls"][0]
    assert entry["tool"] == "research_append"
    assert entry["args"] == {"section": "assertions", "op": "append"}


def test_non_dict_tool_use_input_coerces_to_empty_args(tmp_path):
    """A tool_use `input` that is a number, list or bool is valid JSONL but
    `dict(42)` raises TypeError, which the scanner does not catch — one bad block
    would take the whole directory scan down (#1741 round 5). Coerce a non-dict
    input to empty args instead of raising."""
    log = tmp_path / "session-log.jsonl"
    _write_jsonl(log, [
        _assistant([
            {"type": "tool_use", "id": "n", "name": "record_read", "input": 42},
            {"type": "tool_use", "id": "l", "name": "record_read", "input": ["a"]},
            {"type": "tool_use", "id": "b", "name": "record_read", "input": True},
            # A bare string is the case a blocklist refactor would leak into
            # `_iter_ops` — pin it explicitly, not just via the allowlist.
            {"type": "tool_use", "id": "s", "name": "record_read", "input": "s"},
            {"type": "tool_use", "id": "d", "name": "record_read", "input": {"ok": 1}},
        ]),
    ])
    out = adapt_bundle_transcript(log)  # must not raise
    assert [e["args"] for e in out["tool_calls"]] == [{}, {}, {}, {}, {"ok": 1}]


def test_is_error_joins_from_matching_tool_result(tmp_path):
    """is_error on a tool_result may be absent, explicitly false, or true — all
    three occur in real transcripts (explicit false is the most common). bool()
    reads each correctly; a missing key must read as success, not be left unset
    (the #999 trap)."""
    log = tmp_path / "session-log.jsonl"
    _write_jsonl(log, [
        _assistant([
            {"type": "tool_use", "id": "ok", "name": "record_search", "input": {}},
            {"type": "tool_use", "id": "plain", "name": "record_search", "input": {}},
            {"type": "tool_use", "id": "bad", "name": "record_search", "input": {}},
        ]),
        _user_result([
            {"type": "tool_result", "tool_use_id": "ok", "content": "hits"},  # no is_error key
            {"type": "tool_result", "tool_use_id": "plain", "content": "ok", "is_error": False},
            {"type": "tool_result", "tool_use_id": "bad", "content": "boom", "is_error": True},
        ]),
    ])
    out = adapt_bundle_transcript(log)
    assert out["tool_calls"][0]["is_error"] is False  # missing key -> success
    assert out["tool_calls"][1]["is_error"] is False   # explicit false -> success
    assert out["tool_calls"][2]["is_error"] is True    # explicit true -> error


def test_truncation_note_line_sets_truncated(tmp_path):
    log = tmp_path / "session-log.jsonl"
    _write_jsonl(log, [
        {"type": "_truncation_note", "dropped_leading_entries": 12},
        _assistant([{"type": "tool_use", "id": "t", "name": "record_read", "input": {}}]),
    ])
    out = adapt_bundle_transcript(log)
    assert out["truncated"] is True
    assert len(out["tool_calls"]) == 1  # the note is not itself a tool call


def test_no_truncation_note_stays_false(tmp_path):
    log = tmp_path / "session-log.jsonl"
    _write_jsonl(log, [_assistant([{"type": "tool_use", "id": "t", "name": "x", "input": {}}])])
    assert adapt_bundle_transcript(log)["truncated"] is False


def test_forked_session_ids_are_all_returned(tmp_path):
    """A resumed session can fork its id — return both, first-seen order, so a
    caller never assumes one transcript is one session."""
    log = tmp_path / "session-log.jsonl"
    _write_jsonl(log, [
        _assistant([{"type": "tool_use", "id": "a", "name": "x", "input": {}}], session_id="s1"),
        _assistant([{"type": "tool_use", "id": "b", "name": "y", "input": {}}], session_id="s2"),
    ])
    assert adapt_bundle_transcript(log)["session_ids"] == ["s1", "s2"]


def test_malformed_and_blank_lines_do_not_raise(tmp_path):
    log = tmp_path / "session-log.jsonl"
    log.write_text(
        json.dumps(_assistant([{"type": "tool_use", "id": "t", "name": "x", "input": {}}]))
        + "\n\n{ this is not json\n",
        encoding="utf-8",
    )
    out = adapt_bundle_transcript(log)  # must not raise
    assert len(out["tool_calls"]) == 1


def _bundle(tmp_path, name, submitted, platform="web"):
    b = tmp_path / name
    (b / "_feedback").mkdir(parents=True)
    (b / "_feedback" / "feedback.json").write_text(
        json.dumps({"submitted_at": submitted, "platform": platform}), encoding="utf-8"
    )
    (b / "research.json").write_text('{"questions": []}', encoding="utf-8")
    return b


def test_no_project_write_does_not_manufacture_a_violation(tmp_path):
    """`did_not_land` has two clauses and the second reads `response_summary`
    for the no-project answer (issue #1695) — deliberately the ONE failure that
    does NOT set `is_error` (`tool-result.ts`), with twelve tools on that return
    shape since Phase 1b. Hardwiring `response_summary: None` in the adapter made
    that clause unfirable over a bundle, so a `research_append` that wrote
    NOTHING was counted as a landed protected write. That function's own
    docstring names the consequence: "manufactures a violation"."""
    from harness.skill_invocation import did_not_land, find_unguarded_protected_writes

    log = tmp_path / "session-log.jsonl"
    # The envelope shape the orchestrator stores verbatim under 500 chars, where
    # the tool's document is an escaped string — so the BARE name is what
    # matches, never '"no_project"'.
    envelope = [{"type": "text", "text": json.dumps({"reason": "no_project"})}]
    _write_jsonl(log, [
        _assistant([{
            "type": "tool_use", "id": "t1",
            "name": "mcp__genealogy__research_append",
            "input": {"section": "proof_summaries", "question_id": "q_001",
                      "entries": [{}]},
        }]),
        # No `is_error` key at all: that is the point of the no-project answer.
        {"type": "user", "sessionId": "s1", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": envelope}
        ]}},
    ])
    adapted = adapt_bundle_transcript(log)
    entry = adapted["tool_calls"][0]

    assert entry["is_error"] is False, "no-project deliberately does not set is_error"
    assert entry["response_summary"] is not None, (
        "response_summary must carry the tool_result content, or did_not_land's "
        "no-project clause can never fire over a bundle"
    )
    assert did_not_land(entry) is True
    assert find_unguarded_protected_writes(adapted["tool_calls"], window=40) == [], (
        "a write that never landed was counted as a bypass"
    )


def test_response_summary_survives_a_plain_string_result(tmp_path):
    """Real transcripts carry `content` as a bare string as well as a block
    list; both must reach `did_not_land` rather than only the list shape."""
    log = tmp_path / "session-log.jsonl"
    _write_jsonl(log, [
        _assistant([{"type": "tool_use", "id": "t1", "name": "record_search", "input": {}}]),
        {"type": "user", "sessionId": "s1", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": "plain text result"}
        ]}},
    ])
    assert adapt_bundle_transcript(log)["tool_calls"][0]["response_summary"] == "plain text result"


# --- subagent transcripts: splice, do not append (issue #1880) --------------
#
# The summons and the write live in different streams. The summons is in the
# parent: a `Skill` call, or a typed `Agent`/`Task` spawn of the owner's name.
# The protected write is in the child's own transcript.
# `find_unguarded_protected_writes` walks ONE flat list and scans the 40
# entries BY INDEX before each write for that summons. Append the child after a
# long parent and the write lands far from its summons: a violation that never
# happened.
#
# A write whose own `agent_type` IS the owner is guarded by definition and
# never flagged wherever it lands, so the splice test below uses a non-owner
# child (`general-purpose`): with the owner's name it could not fail.

_PROOF_WRITE = {
    "type": "tool_use", "id": "w", "name": "mcp__genealogy__research_append",
    "input": {"section": "proof_summaries", "entry": {"id": "ps_1"}},
}


def _subagent_bundle(
    bundle: Path,
    *,
    parent_tail: int = 0,
    tool_use_id: str = "spawn-1",
    meta_tool_use_id: str | None = "spawn-1",
    write_meta: bool = True,
    submitted: str = "2026-09-01T10:00:00Z",
    agent_type: str = "proof-conclusion",
    depth: int = 1,
) -> Path:
    """A post-split bundle: the summons and spawn in the parent, the protected
    write in the subagent's own transcript."""
    (bundle / "_feedback" / "subagents").mkdir(parents=True, exist_ok=True)
    parent = [
        _assistant([{"type": "tool_use", "id": "s", "name": "Skill",
                     "input": {"skill": "proof-conclusion"}}]),
        _assistant([{"type": "tool_use", "id": tool_use_id, "name": "Agent",
                     "input": {"subagent_type": agent_type}}]),
    ]
    # Filler AFTER the spawn. This is what makes the check falsifiable: with a
    # short parent, an appending implementation also lands inside the window.
    parent += [
        _assistant([{"type": "tool_use", "id": f"f{i}", "name": "record_search",
                     "input": {}}])
        for i in range(parent_tail)
    ]
    _write_jsonl(bundle / "_feedback" / "session-log.jsonl", parent)
    _write_jsonl(bundle / "_feedback" / "subagents" / "agent-a1.jsonl", [
        _assistant([{"type": "tool_use", "id": "c1", "name": "project_context",
                     "input": {}}]),
        _assistant([_PROOF_WRITE]),
    ])
    if write_meta:
        (bundle / "_feedback" / "subagents" / "agent-a1.meta.json").write_text(
            json.dumps({"agentType": agent_type, "description": "conclude q_001",
                        "toolUseId": meta_tool_use_id, "spawnDepth": depth}),
            encoding="utf-8",
        )
    (bundle / "research.json").write_text("{}", encoding="utf-8")
    (bundle / "_feedback" / "feedback.json").write_text(
        json.dumps({"submitted_at": submitted, "platform": "web"}), encoding="utf-8")
    return bundle


def test_the_subagent_write_is_spliced_beside_its_own_summons(tmp_path):
    """The whole point. 41 parent calls sit AFTER the spawn, so an appending
    implementation would put the write >40 entries from its `Skill` call and
    report a violation that never happened. The child is a non-owner, so only
    the summons in the window can clear the write."""
    bundle = _subagent_bundle(tmp_path / "post-split", parent_tail=41, agent_type="general-purpose")
    adapted = adapt_bundle(bundle)
    tools = [c["tool"] for c in adapted["tool_calls"]]
    assert any("research_append" in t for t in tools), "the agent-owned write must be visible"
    assert find_unguarded_protected_writes(adapted["tool_calls"], window=40) == []


def test_a_write_by_the_owning_agent_is_cleared_wherever_it_lands(tmp_path):
    """The owner rule, not the splice, clears this one: move the spliced write
    41 calls past its summons and it is still not a violation, while the same
    move under a non-owner child is one."""
    def _moved(agent_type):
        bundle = _subagent_bundle(tmp_path / agent_type, agent_type=agent_type)
        calls = adapt_bundle(bundle)["tool_calls"]
        write = next(c for c in calls if "research_append" in c["tool"])
        rest = [c for c in calls if c is not write]
        filler = [{"tool": "record_search", "args": {}}] * 41
        return rest + filler + [write]

    assert find_unguarded_protected_writes(_moved("proof-conclusion"), window=40) == []
    assert len(find_unguarded_protected_writes(_moved("general-purpose"), window=40)) == 1


def test_a_subagent_transcript_with_no_meta_is_excluded_and_named(tmp_path):
    bundle = _subagent_bundle(tmp_path / "no-meta", write_meta=False)
    adapted = adapt_bundle(bundle)
    assert adapted["unanchored_subagents"] == ["agent-a1"]
    assert not any("research_append" in c["tool"] for c in adapted["tool_calls"])


def test_a_nested_subagent_anchors_inside_its_parent_subagent(tmp_path):
    """Depth 2: the spawning call exists only inside a depth-1 transcript.
    Reachable through the general-purpose fallback (#939) — the very failure
    this evidence is for — since no declared plugin agent can spawn one."""
    bundle = _subagent_bundle(tmp_path / "nested", parent_tail=41)
    _write_jsonl(bundle / "_feedback" / "subagents" / "agent-a1.jsonl", [
        _assistant([{"type": "tool_use", "id": "c1", "name": "project_context", "input": {}}]),
        _assistant([{"type": "tool_use", "id": "spawn-2", "name": "Task",
                     "input": {"subagent_type": "general-purpose"}}]),
    ])
    _write_jsonl(bundle / "_feedback" / "subagents" / "agent-a2.jsonl", [
        _assistant([_PROOF_WRITE]),
    ])
    (bundle / "_feedback" / "subagents" / "agent-a2.meta.json").write_text(
        json.dumps({"agentType": "general-purpose", "description": "nested",
                    "toolUseId": "spawn-2", "spawnDepth": 2}), encoding="utf-8")
    adapted = adapt_bundle(bundle)
    assert adapted["unanchored_subagents"] == []
    assert any("research_append" in c["tool"] for c in adapted["tool_calls"])
    assert find_unguarded_protected_writes(adapted["tool_calls"], window=40) == []


def test_spliced_entries_carry_who_made_the_call(tmp_path):
    """`find_protected_writes_by_unnamed_delegate` reads `agent_id is None` as
    "the main thread did it". An unstamped subagent write therefore fails OPEN
    the moment that detector is wired to bundles — silently, since no detector
    running today reads the field."""
    bundle = _subagent_bundle(tmp_path / "stamped")
    adapted = adapt_bundle(bundle)
    write = next(c for c in adapted["tool_calls"] if "research_append" in c["tool"])
    assert write["agent_type"] == "proof-conclusion"
    assert write["agent_id"], "never None on a child — None means main thread"
    summons = next(c for c in adapted["tool_calls"] if c["tool"] == "Skill")
    assert not summons.get("agent_type"), "a parent-stream call is not a child"


