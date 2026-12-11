"""Unit tests for e2e.lite_support: what the lite runner (e2e/run_lite.py) keeps
from the old e2e orchestrator — fixture loading, tool-call capture and the run log."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from claude_agent_sdk import ToolResultBlock

from e2e.lite_support import apply_tool_result, FixtureCaps, _accumulate_usage, _fallback_usage, _raw_result_chars, _RESPONSE_STRING_MAX, _RUNLOG_MAX_CHARS, _RUNLOG_VERBATIM_MAX, _summarize_response, _summarize_tool_response, load_fixture


class _FakeAssistantMessage:
    """Stand-in for the SDK's AssistantMessage — only the two fields the
    usage accumulator reads."""

    def __init__(self, message_id, usage):
        self.message_id = message_id
        self.usage = usage


def _make_fixture_dir(tmp_path: Path, *, caps: dict | None = None) -> Path:
    fixture_dir = tmp_path / "test-fixture"
    fixture_dir.mkdir()
    fixture_json = {
        "id": "test-fixture",
        "name": "Test fixture",
        "source_pid": "ABCD-123",
        "captured": "2026-05-26",
        "researcher_question": "Who were John's parents?",
        "tags": {"question_type": "parents", "era": "1850s", "geography": "US-VA"},
        "model": {"agent": "claude-sonnet-4-6", "judge": "claude-haiku-4-5-20251001"},
    }
    if caps is not None:
        fixture_json["caps"] = caps
    (fixture_dir / "fixture.json").write_text(json.dumps(fixture_json), encoding="utf-8")
    (fixture_dir / "starting-research.json").write_text(
        json.dumps({"project": {"objective": "Find John's parents"}}), encoding="utf-8"
    )
    (fixture_dir / "starting-tree.gedcomx.json").write_text(json.dumps({"persons": []}), encoding="utf-8")
    (fixture_dir / "expected-findings.json").write_text(
        json.dumps({"findings": [{"id": "f1", "description": "...", "required": True}]}), encoding="utf-8"
    )
    return fixture_dir


def test_load_fixture_reads_all_required_fields(tmp_path: Path):
    fixture_dir = _make_fixture_dir(tmp_path)
    fixture = load_fixture(fixture_dir)
    assert fixture.id == "test-fixture"
    assert fixture.researcher_question == "Who were John's parents?"
    assert fixture.tags["question_type"] == "parents"
    assert not hasattr(fixture, "agent_model"), "the main thread's model is main-thread.json's"
    assert fixture.judge_model == "claude-haiku-4-5-20251001"
    assert fixture.expected_findings["findings"][0]["id"] == "f1"
    assert fixture.starting_research_path.exists()
    assert fixture.starting_tree_path.exists()


def test_load_fixture_applies_default_caps_when_missing(tmp_path: Path):
    fixture_dir = _make_fixture_dir(tmp_path, caps=None)
    fixture = load_fixture(fixture_dir)
    assert fixture.caps == FixtureCaps()  # all defaults


def test_load_fixture_uses_explicit_caps(tmp_path: Path):
    fixture_dir = _make_fixture_dir(
        tmp_path,
        caps={
            "wall_clock_seconds": 60,
            "inactivity_seconds": 30,
            "tool_calls": 5,
            "max_turns": 10,
            "max_cost_usd": 0.5,
        },
    )
    fixture = load_fixture(fixture_dir)
    assert fixture.caps.wall_clock_seconds == 60
    assert fixture.caps.inactivity_seconds == 30
    assert fixture.caps.tool_calls == 5
    assert fixture.caps.max_turns == 10
    assert fixture.caps.max_cost_usd == 0.5


def test_load_fixture_missing_fixture_json_raises(tmp_path: Path):
    fixture_dir = tmp_path / "empty"
    fixture_dir.mkdir()
    with pytest.raises(FileNotFoundError):
        load_fixture(fixture_dir)


# --- provided-documents (bundled external evidence) ------------------


def test_summarize_tool_response_short_string():
    assert _summarize_tool_response("hello") == "hello"


def test_summarize_tool_response_dict_is_json():
    out = _summarize_tool_response({"records": [1, 2, 3]})
    assert '"records"' in out


def test_summarize_tool_response_truncates_long_content():
    long = "x" * 2000
    out = _summarize_tool_response(long)
    # The bound is now the judge tier's explicit marker rather than a bare "...",
    # so a reader can tell a summary from a real response and knows what was lost.
    assert "[truncated by harness" in out
    assert "full length 2000 chars" in out
    # TWO-SIDED, deliberately. This asserted only `len(out) <= 500` at first,
    # which a *smaller* bound also satisfies — so it passed while a 200-char
    # string bound quietly cut 112 of the 284 tool results in
    # run-2026-07-31_13-02-13 below what the old 497-char head-truncation kept.
    # Replacing it with a bare floor then had the mirror-image hole: nothing
    # bounded the constants from ABOVE, so `_RUNLOG_STRING_MAX` could go to 50,000
    # and the whole suite still passed, in a module that justifies both numbers by
    # "this lands in a run log that is committed to git". Pin both ends.
    assert 497 <= out.count("x") <= 600


def test_summarize_tool_response_keeps_keys_after_a_huge_results_array():
    """The #1073 regression: head-truncation hid every field after `results`.

    `record_search` puts its largest field early, so a head bound dropped
    `ranked` from all 46 calls in run-2026-07-31_13-02-13. Summarizing by key
    means a trailing field survives no matter how much data precedes it.
    """
    response = {
        "totalMatches": 900,
        "rankingSkipped": "No `subjectId`, so match-score ranking ... did not run.",
        "results": [{"recordId": f"ark:/61903/1:1:{i:06d}", "filler": "y" * 400} for i in range(200)],
        "jurisdictionHints": {"searchedPlace": "Hill County, Texas"},
    }
    out = _summarize_tool_response(response)
    assert "rankingSkipped" in out
    # The point of the change: a field serialized AFTER the big array survives.
    assert "jurisdictionHints" in out
    assert "Hill County, Texas" in out


def test_summarize_tool_response_unwraps_an_mcp_text_block():
    """MCP results wrap the whole document in a text block, hiding its keys.

    Two things this has to get right, both of which an earlier version got wrong:

    The payload must exceed the verbatim-passthrough threshold, or
    `_summarize_tool_response` returns at its `len(raw) <= 500` early exit and
    `_unwrap_mcp_text_blocks` never runs at all — leaving the mechanism the whole
    `record_search` legibility fix depends on with zero coverage.

    And the assertion must be on the UNESCAPED key (`'"rankingSkipped"'`, with
    quotes). The bare substring `rankingSkipped` is present either way, inside the
    escaped `"text": "{\\"rankingSkipped\\": …}"` wrapper, so asserting on it
    cannot tell an unwrapped document from a wrapped one.
    """
    inner = json.dumps(
        {
            "totalMatches": 0,
            "rankingSkipped": "No `subjectId`, so ranking did not run. " + "pad " * 150,
        }
    )
    wrapped = [{"type": "text", "text": inner}]
    assert len(json.dumps(wrapped)) > 500, "fixture must clear the verbatim exit"

    out = _summarize_tool_response(wrapped)

    # Unescaped keys: only reachable if the inner document was actually parsed.
    assert '"rankingSkipped"' in out
    assert '"totalMatches"' in out
    # And the escaped wrapper is gone.
    assert '\\"rankingSkipped\\"' not in out


def test_summarize_tool_response_passes_through_non_json_text():
    """The unwrap's "anything that does not parse is left alone" branch.

    The fixture must clear _RUNLOG_VERBATIM_MAX or this test pins nothing: under
    it, `_summarize_tool_response` returns at its verbatim early exit and the
    unwrap never runs. That is how the first version of this test survived every
    mutation of the module, including replacing the unwrap with the identity.
    """
    body = "not json at all, " + "prose " * 120
    wrapped = [{"type": "text", "text": body}]
    assert len(json.dumps(wrapped)) > 500, "fixture must clear the verbatim exit"

    out = _summarize_tool_response(wrapped)

    assert "not json at all" in out
    # Still a text block, not a parsed document: the wrapper survives.
    assert '"type"' in out and '"text"' in out


def test_summarize_tool_response_does_not_coerce_json_scalars():
    """A tool result of "1" or "true" must stay the string the tool returned.

    Only reachable above the verbatim threshold, which is why it needs padding —
    a short scalar never reaches the unwrap at all.
    """
    for scalar, wrong in (("1" * 600, 1), ("true" + " " * 600, True)):
        wrapped = [{"type": "text", "text": scalar}]
        assert len(json.dumps(wrapped)) > 500
        out = _summarize_tool_response(wrapped)
        # The digits/word survive as text; no bare JSON value replaced them.
        assert '"text"' in out, f"{wrong!r} case lost its text block"


def test_unwrap_survives_a_pathologically_nested_json_string():
    """The unwrap's own RecursionError arm, which `json.loads` is what raises.

    Distinct from the `json.dumps` arm below: this one goes through the PARSE
    path, so a test that only nests a Python object never reaches it.
    """
    inner = "[" * 20_000 + "]" * 20_000
    wrapped = [{"type": "text", "text": inner}]
    assert len(json.dumps(wrapped)) > 500

    out = _summarize_tool_response(wrapped)  # must not raise
    assert isinstance(out, str)
    assert out


def test_summarize_tool_response_survives_pathological_nesting():
    """RecursionError must not escape and abort a run.

    Note the fallback cannot be `repr()`: repr recurses too, so on this input it
    raises identically and the guard becomes a no-op. That was the first version.
    """
    deep: list = []
    node: list = deep
    for _ in range(20_000):
        child: list = []
        node.append(child)
        node = child

    out = _summarize_tool_response(deep)  # must not raise
    assert isinstance(out, str)
    assert out


def test_summarize_tool_response_never_emits_a_shorter_capture():
    """The invariant that makes this change safe to land.

    A key-preserving summary can be SHORTER than a 500-char head cut on a long
    list of small items, which is how the first cut of this change silently
    narrowed 91 of 284 real tool results. Whatever the summarizer decides, the
    output is never shorter than head-truncating would have produced.

    Note precisely what this is: a **length** floor, not a content guarantee. A
    payload can clear it on one wide key while a sampled list drops entries the
    old head cut happened to include. Measured across all 1544 tool results in the
    six committed jimmie-jewel-neal runs, zero do — but the property asserted here
    is the length one, and the docstring says so rather than implying more.
    """
    shapes = [
        # long list of small items — samples to 3, so the summary is short
        {"ok": True, "results": [{"entryId": f"pe_{i:03d}"} for i in range(40)]},
        # long flat list of scalars
        list(range(500)),
        # one long string
        "x" * 5000,
        # many short keys
        {f"k{i}": f"v{i}" for i in range(200)},
        # nested
        {"a": {"b": {"c": [{"d": "e" * 50} for _ in range(30)]}}},
    ]
    for shape in shapes:
        raw = shape if isinstance(shape, str) else json.dumps(shape)
        head = raw if len(raw) <= 500 else raw[:497] + "..."
        out = _summarize_tool_response(shape)
        assert len(out) >= len(head), (
            f"regressed on {type(shape).__name__}: {len(out)} < {len(head)}"
        )


def test_summarize_tool_response_keeps_a_short_response_verbatim():
    """Anything the old bound captured whole is still captured whole."""
    shape = {"ok": True, "results": [{"entryId": f"pe_{i:03d}"} for i in range(8)]}
    raw = json.dumps(shape)
    assert len(raw) <= 500, "fixture must sit under the verbatim threshold"
    assert _summarize_tool_response(shape) == raw
    # No sampling marker, because nothing was sampled.
    assert "_summary_truncated" not in _summarize_tool_response(shape)


def test_summarize_tool_response_honours_the_overall_cap():
    """The 4000-char backstop, which 11 of 1544 real tool results reach.

    Untested until now, which is how a "backstop" quietly becomes decorative. The
    shape is a dict of many wide keys: `_summarize_response` preserves every key
    (that is the point), so key COUNT is the one axis the per-string bound and the
    list sampling do not constrain.

    Asserted against the CONSTANT, not the literal 4000. With the literal, the
    module comment's "`_RUNLOG_MAX_CHARS` must stay ABOVE `_RUNLOG_VERBATIM_MAX`"
    was documented and unenforced: drop the cap to 300 and the never-shorter floor
    hands back a 500-char head cut, which satisfies `len(out) <= 4000` and ends in
    "..." — green test, defeated cap. Against the constant it fails.
    """
    assert _RUNLOG_MAX_CHARS > _RUNLOG_VERBATIM_MAX, (
        "the never-shorter floor silently defeats the cap when they invert"
    )
    shape = {f"key_{i:04d}": "v" * 120 for i in range(200)}
    out = _summarize_tool_response(shape)
    assert len(out) <= _RUNLOG_MAX_CHARS
    assert out.endswith("...")


# --- per-key exemptions from truncation (issue #2561) -------------------------
# Three tests, each broken before committing, per the issue's Verify section:
#   1. A 6,000-char transcription survives whole (the _RUNLOG_MAX_CHARS arm).
#   2. A 6,000-char string under a different key is still bounded at 500.
#   3. A transcription under 500 chars passes through verbatim.


def test_exempt_transcription_survives_past_backstop():
    """A 6,000-char transcription must survive whole — both the per-string cap
    (_RUNLOG_STRING_MAX, 500) and the backstop (_RUNLOG_MAX_CHARS, 4000).

    This is the arm that fails today without the exemption: a >4000-char value
    is silently head-cut with a bare "...", looking complete. The longest
    transcriptions in the corpus run past the 4,000-char backstop.
    """
    transcription_text = "Á" * 6_000
    content = [{"type": "text", "text": json.dumps({
        "transcription": transcription_text,
        "imageId": "test_image_001",
    })}]
    out = _summarize_tool_response(
        content, tool_name="mcp__genealogy__image_transcribe"
    )
    # The output is a JSON array (the MCP unwrap preserves the list envelope),
    # so parse → index into [0] to reach the response dict.
    parsed = json.loads(out)
    assert isinstance(parsed, list) and len(parsed) == 1
    doc = parsed[0]
    assert doc["transcription"] == transcription_text
    assert len(doc["transcription"]) == 6_000
    # The non-exempt key is still present (not lost by the exemption).
    assert "imageId" in doc


def test_non_exempt_key_still_bounded():
    """A 6,000-char string under a key that is NOT exempted must still be
    truncated at _RUNLOG_STRING_MAX with its marker — the exemption is per-key,
    not "exempt everything".
    """
    content = [{"type": "text", "text": json.dumps({
        "someOtherField": "x" * 6_000,
        "imageId": "test_image_002",
    })}]
    out = _summarize_tool_response(
        content, tool_name="mcp__genealogy__image_transcribe"
    )
    # The non-exempt key must be truncated.
    assert "[truncated by harness" in out
    assert "full length 6000 chars" in out
    # Two-sided: the generic path's pin still holds — the x count is bounded.
    assert out.count("x") <= 600


def test_short_transcription_passes_through_verbatim():
    """A transcription already under 500 chars must pass through unchanged —
    the accept direction. A change that only ever widens must not reshape a
    short payload.
    """
    short_text = "María García, nacida en 1845"
    content = [{"type": "text", "text": json.dumps({
        "transcription": short_text,
        "imageId": "test_image_003",
    })}]
    raw = json.dumps(content)
    assert len(raw) <= _RUNLOG_VERBATIM_MAX, "fixture must sit under the verbatim threshold"
    out = _summarize_tool_response(
        content, tool_name="mcp__genealogy__image_transcribe"
    )
    # Under the verbatim threshold the raw serialization is returned as-is,
    # regardless of exemptions — this is the early exit.
    assert out == raw


def test_exempt_key_and_large_non_exempt_sibling_together():
    """The combination the shipped backstop-bypass comment warns about, which
    neither neighbour covers: an exempt `transcription` makes `saved` non-empty
    so the whole-response backstop (`if not saved …`) is skipped, WHILE a large
    NON-exempt sibling in the same response is still per-string capped at 500.

    `test_exempt_transcription_survives_past_backstop` has the exempt key but no
    large sibling; `test_non_exempt_key_still_bounded` has the sibling but no
    exempt key (so `saved` is empty and the bypass never fires). This exercises
    the `if not saved` branch with both present.
    """
    transcription_text = "Á" * 6_000
    content = [{"type": "text", "text": json.dumps({
        "transcription": transcription_text,
        "bigSibling": "x" * 6_000,
        "imageId": "test_image_004",
    })}]
    out = _summarize_tool_response(
        content, tool_name="mcp__genealogy__image_transcribe"
    )
    # The bypass fired: output exceeds the backstop rather than being cut to it.
    assert len(out) > _RUNLOG_MAX_CHARS
    parsed = json.loads(out)
    doc = parsed[0]
    # Exempt key preserved whole.
    assert doc["transcription"] == transcription_text
    # Non-exempt sibling still per-string capped with its marker — the bypass
    # widens the backstop, it does not disable the per-string cap.
    assert "[truncated by harness" in out
    assert "full length 6000 chars" in out
    assert out.count("x") <= 600


# --- timeline tool labeling ---------------------------------------------------
# Regression cover for the per-skill wall-clock gap: usage.timeline carried
# elapsed time + message kind but no tool identity, so a Skill-phase
# breakdown could only be reconstructed from the raw session.jsonl (gitignored,
# not reliably present for other contributors' PRs). _timeline_tool_label is
# what timeline.append now calls to tag each entry.


# --- streamed-usage fallback -------------------------------------------------
# Regression cover for the timeout blind spot: every `timeout` run in the
# corpus landed with no turns, duration or tokens because the SDK's
# ResultMessage never arrived. See _fallback_usage.


def test_accumulate_usage_sums_distinct_messages():
    acc: dict = {}
    _accumulate_usage(acc, _FakeAssistantMessage("msg_a", {
        "input_tokens": 3,
        "output_tokens": 274,
        "cache_read_input_tokens": 0,
        "cache_creation_input_tokens": 21404,
    }))
    _accumulate_usage(acc, _FakeAssistantMessage("msg_b", {
        "input_tokens": 1,
        "output_tokens": 110,
        "cache_read_input_tokens": 21404,
        "cache_creation_input_tokens": 320,
    }))
    usage = _fallback_usage(acc, 1000)
    assert usage["assistant_messages"] == 2
    assert usage["usage"]["output_tokens"] == 384
    assert usage["usage"]["cache_creation_input_tokens"] == 21724


def test_accumulate_usage_deduplicates_repeated_message_id():
    """The regression that made the first cut of this fallback wrong: the SDK
    re-emits one assistant message per content block, each copy carrying the
    same cumulative usage. Summing on arrival multiplied the totals ~3x."""
    acc: dict = {}
    for _ in range(4):
        _accumulate_usage(acc, _FakeAssistantMessage("msg_same", {"output_tokens": 376}))
    usage = _fallback_usage(acc, 1000)
    assert usage["assistant_messages"] == 1
    assert usage["usage"]["output_tokens"] == 376


def test_accumulate_usage_keeps_anonymous_messages_distinct():
    acc: dict = {}
    _accumulate_usage(acc, _FakeAssistantMessage(None, {"output_tokens": 5}))
    _accumulate_usage(acc, _FakeAssistantMessage(None, {"output_tokens": 7}))
    usage = _fallback_usage(acc, 1000)
    assert usage["assistant_messages"] == 2
    assert usage["usage"]["output_tokens"] == 12


def test_accumulate_usage_tolerates_missing_and_malformed_usage():
    acc: dict = {}
    _accumulate_usage(acc, _FakeAssistantMessage("msg_a", None))
    _accumulate_usage(
        acc, _FakeAssistantMessage("msg_b", {"output_tokens": None, "input_tokens": "lots"})
    )
    usage = _fallback_usage(acc, 1000)
    assert usage["assistant_messages"] == 2
    assert usage["usage"]["output_tokens"] == 0
    assert usage["usage"]["input_tokens"] == 0


def test_fallback_usage_reports_duration_and_message_count():
    acc: dict = {}
    for i in range(42):
        _accumulate_usage(acc, _FakeAssistantMessage(f"msg_{i}", {"output_tokens": 100}))
    usage = _fallback_usage(acc, 900_000)
    assert usage["duration_ms"] == 900_000
    assert usage["assistant_messages"] == 42
    assert usage["usage"]["output_tokens"] == 4200
    assert usage["is_error"] is True


def test_fallback_usage_nulls_the_fields_it_cannot_honestly_reconstruct():
    """Cost spans several models; num_turns has different semantics from the
    assistant-message count and feeds latency_report's tokens-per-turn. Both
    stay null rather than shipping a plausible-but-wrong number."""
    usage = _fallback_usage({}, 1000)
    assert usage["total_cost_usd"] is None
    assert usage["num_turns"] is None
    assert usage["duration_api_ms"] is None


def test_fallback_usage_estimates_cost_from_tokens_but_keeps_total_null():
    """`total_cost_usd_estimated` carries a flat-rate estimate over the exact
    token counts, while `total_cost_usd` stays null (issue #1484). The estimate
    is a separate, clearly-approximate field — the authoritative one is never a
    guess. The None-when-there-is-no-token-block-at-all case is a report-time
    path over committed runs, covered in test_e2e_corpus_report."""
    acc: dict = {}
    _accumulate_usage(acc, _FakeAssistantMessage("m", {"input_tokens": 1000, "output_tokens": 2000}))
    usage = _fallback_usage(acc, 1000)
    assert usage["total_cost_usd"] is None
    assert usage["total_cost_usd_estimated"] is not None
    assert usage["total_cost_usd_estimated"] > 0


# --- check_guardrail_compliance (issue #972) --------------------------------


# --- apply_tool_result (the #999 producer fix) -------------------------------
# Before #999 the old orchestrator set only `response_summary` on a `tool_calls`
# entry and never `is_error`, so skill_invocation.py's
# `entry.get("is_error") is True` gates were dead. These assert the producer now
# populates `is_error` — a gap the consumer tests in test_skill_invocation.py
# can't catch, because they fabricate `is_error` on the entry themselves.


def test_apply_tool_result_marks_a_failed_call():
    entry = {"tool": "Skill", "args": {"skill": "proof-conclusion"}, "response_summary": None}
    block = ToolResultBlock(tool_use_id="tu_1", content="boom", is_error=True)
    apply_tool_result(entry, block, "boom")
    assert entry["is_error"] is True
    assert entry["response_summary"] == "boom"


def test_apply_tool_result_normalizes_none_success_to_false():
    # A successful call: the SDK omits is_error, so it defaults to None (not
    # False). The gates match on `is True` and the field must be a clean bool,
    # so the producer normalizes None -> False.
    entry = {"tool": "Skill", "args": {"skill": "proof-conclusion"}, "response_summary": None}
    block = ToolResultBlock(tool_use_id="tu_1", content="ok")  # is_error defaults to None
    apply_tool_result(entry, block, "ok")
    assert entry["is_error"] is False


def test_apply_tool_result_false_stays_false():
    entry = {"tool": "mcp__genealogy__research_append", "args": {}, "response_summary": None}
    block = ToolResultBlock(tool_use_id="tu_1", content="ok", is_error=False)
    apply_tool_result(entry, block, "ok")
    assert entry["is_error"] is False
# --- #941: the mcp_unavailable abort contract -------------------------
#
# `_run_agent`'s detectors need a live MCP server to fire, which is why the decision
# logic lives in pure functions in e2e.mcp_health and is tested in
# test_e2e_mcp_health.py. What IS testable here is the exception type it raises.


# --- result_chars: the untruncated payload size ---
# `response_summary` caps at _RUNLOG_MAX_CHARS, so a saturated capture is a
# floor, not a measurement. These pin BOTH paths: the truncating one, and the
# short one that returns verbatim.


def test_raw_result_chars_measures_past_the_summary_cap():
    """A payload well over the cap reports its true length, not the cap."""
    content = "x" * 12_000
    assert len(_summarize_tool_response(content)) <= _RUNLOG_MAX_CHARS
    assert _raw_result_chars(content) == 12_000


def test_raw_result_chars_is_exact_on_the_verbatim_path():
    """The other direction: a payload SHORTER than _RUNLOG_VERBATIM_MAX comes
    back verbatim, and the field must still be its true length. A field that is
    only correct when truncation happens is half a measurement."""
    content = "y" * 200
    assert len(content) < _RUNLOG_VERBATIM_MAX
    assert _summarize_tool_response(content) == content
    assert _raw_result_chars(content) == 200


def test_raw_result_chars_counts_serialized_json_not_the_object():
    """Non-str content is measured as the harness serializes it."""
    content = [{"text": "abc"}]
    assert _raw_result_chars(content) == len(json.dumps(content))


# --- _thread_usage: column semantics, window arithmetic, thread split ---


def _acc(*cache_reads):
    """One accumulator entry per cache_read value. input/output/cache_creation
    are held at 1/2/4 so a transposed or dropped column is visible."""
    return {
        f"m{i}": {
            "input_tokens": 1,
            "output_tokens": 2,
            "cache_read_input_tokens": cr,
            "cache_creation_input_tokens": 4,
        }
        for i, cr in enumerate(cache_reads)
    }


def test_apply_tool_result_records_the_untruncated_length():
    """The WIRING, not the helper.

    Three tests above pin `_raw_result_chars` itself, and every one of them
    still passes if `apply_tool_result` writes `len(summary)` instead — which
    is the whole defect, since `summary` is capped at `_RUNLOG_MAX_CHARS` and a
    saturated capture is exactly the case the field exists to measure. Asserting
    on the entry is what makes the break-test fail.
    """
    content = "z" * 9_000
    summary = _summarize_tool_response(content)
    assert len(summary) <= _RUNLOG_MAX_CHARS < len(content)  # the cap really bit

    entry = {"tool": "mcp__genealogy__record_search", "args": {}, "response_summary": None}
    apply_tool_result(entry, ToolResultBlock(tool_use_id="tu_1", content=content), summary)

    assert entry["result_chars"] == 9_000
    assert entry["result_chars"] > len(entry["response_summary"])


# ---------------------------------------------------------------------------
# Whole-run usage merge (#2582).
#
# `usage["usage"]` counts the main thread only; subagent turns run in their own
# SDK sub-session and never enter it. Every cost figure over this corpus was
# therefore main-plus-a-subtraction, and one published claim was nothing but
# that gap restated (`docs/plan/cost-latency-10x.md` A3 item 4).
# ---------------------------------------------------------------------------

_MAIN = {
    "input_tokens": 100,
    "output_tokens": 200,
    "cache_read_input_tokens": 300,
    "cache_creation_input_tokens": 400,
}


def _sub(**fields):
    base = dict.fromkeys(_MAIN, 0)
    base.update(fields)
    return {"agent_type": "record-extractor", "usage": base}


def _timeline(*kinds):
    return [[float(i), kind, [], "2026-09-24T07:23:44.000Z", None] for i, kind in enumerate(kinds)]


# --- #3188: an Agent's return survives, and narration says which thread ------


def test_agent_return_is_not_cut_at_the_500_char_bound():
    """The return IS the thing #3188 measures, so a raw side cut at 500 reports
    "the relay dropped content" for content the LOG dropped. Measured at the
    change: 834 truncated Agent strings across the 203 committed logs, median
    2,274 / max 21,578."""
    from e2e.lite_support import _summarize_tool_response

    ret = "R" * 7000
    out = _summarize_tool_response(
        [
            {"type": "text", "text": ret},
            {"type": "text", "text": "agentId: x\n<usage>total_tokens: 1</usage>"},
        ],
        tool_name="Agent",
    )
    assert ret in out, "the full return must survive"
    assert "[truncated by harness" not in out


def test_the_agent_return_is_not_overwritten_by_the_usage_announcement():
    """Why this is NOT done through `_RUNLOG_EXEMPT_KEYS`.

    That path saves ONE value per key, last wins -- its own comment says "Safe
    for image_transcribe (always one text block)". An Agent result is two
    blocks, and the `agentId:/<usage>` announcement is LAST in all 845 parsed
    corpus summaries, so exempting `text` would save the announcement and write
    it over the return.
    """
    import json as _json

    from e2e.lite_support import _summarize_tool_response

    ret = "R" * 7000
    out = _summarize_tool_response(
        [
            {"type": "text", "text": ret},
            {"type": "text", "text": "agentId: x\n<usage>total_tokens: 1</usage>"},
        ],
        tool_name="Agent",
    )
    blocks = _json.loads(out)  # must still be parseable JSON
    assert blocks[0]["text"].startswith("R")
    assert "agentId" in blocks[1]["text"]


def test_other_tools_keep_the_old_500_char_bound():
    """The raised bound is for one tool, not a global relaxation."""
    from e2e.lite_support import _summarize_tool_response

    out = _summarize_tool_response(
        [{"type": "text", "text": "R" * 3000}], tool_name="record_search"
    )
    assert "[truncated by harness" in out


def test_image_transcribe_exemption_still_preserves_its_transcription():
    """The shared-path regression check: the Agent branch must not disturb the
    exemption that took HARNESS_SCHEMA_VERSION to 5."""
    import json as _json

    from e2e.lite_support import _summarize_tool_response

    tr = "T" * 9000
    out = _summarize_tool_response(
        [{"type": "text", "text": _json.dumps({"transcription": tr, "pad": "x" * 5000})}],
        tool_name="image_transcribe",
    )
    assert tr in out


def test_is_agent_tool_matches_every_server_spelling():
    """Suffix match, as `_exempt_keys_for` does -- the server is registered under
    more than one name (CLAUDE.md at the old-server tag). The corpus spells it `Agent` in all 1,738 calls."""
    from e2e.lite_support import _is_agent_tool

    assert _is_agent_tool("Agent")
    assert _is_agent_tool("Task")
    assert _is_agent_tool("mcp__remote-devices__Genealogy_Research__Agent")
    assert not _is_agent_tool("record_search")
    assert not _is_agent_tool(None)


# --- #2490: a staged image_transcribe page is captured from the workspace ------


def _staged_page(workspace: Path, rel: str, text: str, *, element_id: str = "007936749_00008", **env) -> None:
    path = workspace / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({
            "tool": "image_transcribe",
            **env,
            "payload": {"query": {}, "results": [{"id": element_id, "transcription": text}]},
        }),
        encoding="utf-8",
    )


def _staged_response(ref: str, text: str, *, element_id: str = "007936749_00008") -> list[dict]:
    return [{"type": "text", "text": json.dumps({
        "staged": {"resultsRef": ref, "returnedCount": 1},
        "digest": {"id": element_id, "chars": len(text), "excerpt": text[:300]},
    })}]


# --- #4950: every tool call and its result carry the run's elapsed time ------


from claude_agent_sdk import (  # noqa: E402
    AssistantMessage,
    ToolUseBlock,
    UserMessage,
)


_AGENT_ID = "tu_agent"


def _use(tool_use_id, name, args, *, parent=None):
    return AssistantMessage(
        content=[ToolUseBlock(id=tool_use_id, name=name, input=args)],
        model="claude",
        parent_tool_use_id=parent,
    )


def _done(tool_use_id, text, *, parent=None):
    return UserMessage(
        content=[ToolResultBlock(tool_use_id=tool_use_id, content=text, is_error=False)],
        parent_tool_use_id=parent,
    )


def _row_at(timeline, kind, label):
    """The timeline row of `kind` whose tool names carry `label`."""
    return next(r for r in timeline if r[1] == kind and label in r[2])




def test_summarize_response_truncates_long_strings():
    long = "x" * (_RESPONSE_STRING_MAX + 100)
    out = _summarize_response(long)
    assert "truncated by harness" in out
    assert str(len(long)) in out  # full length surfaced


def test_summarize_response_short_string_unchanged():
    """A typical Wikipedia extract (~300 chars) must NOT be truncated."""
    assert _summarize_response("short") == "short"
    medium = "x" * 1500  # under the cap
    assert _summarize_response(medium) == medium


def test_summarize_response_dict_recurses():
    out = _summarize_response(
        {"a": "x" * (_RESPONSE_STRING_MAX + 1), "b": 42}
    )
    assert "truncated by harness" in out["a"]
    assert out["b"] == 42


def test_summarize_response_small_array_passed_through():
    """Arrays at or under the sample size are returned intact."""
    assert _summarize_response([1, 2, 3]) == [1, 2, 3]


def test_summarize_response_large_array_keeps_length_and_sample():
    arr = list(range(20))
    out = _summarize_response(arr)
    assert out["_summary_truncated"] is True
    assert out["_full_length"] == 20
    assert out["_first_n"] == [0, 1, 2]


def test_summarize_response_nested_array_in_dict():
    out = _summarize_response({"hits": [{"title": "X" * 5000}] * 10})
    assert out["hits"]["_full_length"] == 10
    assert "truncated by harness" in out["hits"]["_first_n"][0]["title"]


def test_summarize_response_array_sample_none_keeps_every_element():
    """`array_sample=None` is what the file-content path passes.

    The default cap is right for a tool response — the first few hits show
    argument quality — and wrong for an artifact the judge is told to grade.
    """
    arr = list(range(20))
    assert _summarize_response(arr, array_sample=None) == arr


def test_summarize_response_array_sample_none_reaches_nested_lists():
    """The regression this fixes: the cap applied at EVERY depth, so a plan's
    `items[]` nested inside a single added entry was cut to 3 while the entry
    list itself looked complete. Assert the nested list, not the outer one."""
    entry = {"plan_id": "pl_001", "items": [{"id": f"pli_{i:03d}"} for i in range(9)]}

    capped = _summarize_response(entry)
    assert capped["items"]["_summary_truncated"] is True
    assert capped["items"]["_full_length"] == 9
    assert len(capped["items"]["_first_n"]) == 3

    full = _summarize_response(entry, array_sample=None)
    assert len(full["items"]) == 9
    assert [i["id"] for i in full["items"]][-1] == "pli_008"


def test_summarize_response_array_sample_none_still_truncates_strings():
    """Lifting the array cap must not lift the string cap — the prompt bound
    is what keeps a 9-item plan from becoming the whole judge call."""
    out = _summarize_response(
        [{"rationale": "X" * 5000}] * 9, array_sample=None, string_max=100
    )
    assert len(out) == 9
    assert "truncated by harness" in out[0]["rationale"]


def test_summarize_response_default_still_caps():
    """The default is unchanged, so the tool-response and before-state paths
    do not move. Without this the fix could be applied globally and no test
    would notice."""
    out = _summarize_response(list(range(20)))
    assert out["_summary_truncated"] is True
