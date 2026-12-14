"""What the lite e2e runner (`e2e/run_lite.py`) needs from the old e2e orchestrator.

The fixture loader and its caps, the sleep detector and heartbeat, the per-tool-call
run-log entry (`apply_tool_result`, `_summarize_tool_response`), the usage roll-up, the
message thread and two small predicates. Moved here verbatim from `e2e/orchestrator.py`
when the old-stack runner was deleted; the rest of that module is at the `old-server`
tag (docs/old-server.md). `bare_tool_name` and `_summarize_response` were copied in
verbatim from the deleted `harness/context_policy.py` and `harness/judge.py`.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from claude_agent_sdk import ToolResultBlock

from e2e import judge as judge_module
from e2e import pricing
from harness.redact import redact_secrets


def bare_tool_name(tool_name: str) -> str:
    """Strip the `mcp__<server>__` prefix to get the advertised tool name.

    Splits on *any* `__`, not only an `mcp__` prefix
    (`tests/unit/test_e2e_tree_block.py`).
    """
    return tool_name.rsplit("__", 1)[-1] if "__" in tool_name else tool_name



# The name the run log code below calls it by.
_bare_tool_name = bare_tool_name


_RESPONSE_STRING_MAX = 2000


_RESPONSE_ARRAY_SAMPLE = 3


_RESPONSE_MAX_DEPTH = 8  # guard against pathological nested responses


def _summarize_response(
    response: Any,
    _depth: int = 0,
    *,
    string_max: int = _RESPONSE_STRING_MAX,
    array_sample: int | None = _RESPONSE_ARRAY_SAMPLE,
) -> Any:
    """Produce a tight summary of a tool response for the judge prompt.

    Full responses can be thousands of tokens of census data. We bound the
    prompt size while preserving enough context for the judge to grade
    tool-usage quality.

    - dicts: keep keys; recurse on values
    - lists: keep length + first N items (recursed), with an explicit
      "_summary_truncated" marker so the judge doesn't mistake the
      summary for the actual response
    - strings: truncate to `string_max` with an explicit
      "[truncated by harness for prompt size; full length N chars]" suffix
    - everything else: passed through
    - depth cap: at _RESPONSE_MAX_DEPTH, replace nested content with a
      "_truncated_for_depth" marker so a fixture that recurses cannot
      hang the judge call

    `string_max` overrides the per-string truncation length. The default
    (_RESPONSE_STRING_MAX) suits noisy tool payloads; callers summarizing
    a graded deliverable written to a file (`_summarize_changes` in
    `eval/harness/harness/orchestrator.py` at the `old-server` tag) passed a larger value so e.g. a full proof narrative, including its
    citations, survives.

    `array_sample` overrides the list cap; **None means keep every element.**
    The default suits a tool response, where the first few hits show argument
    quality and the rest is noise. It is wrong for a graded artifact: the block
    the judge is told to grade as "the persisted artifact" was silently showing
    the first 3 of a plan's items, so a note saying "read the persisted plan
    items" pointed at a third of them. Sampling applies at every depth, so a
    nested `items[]` inside one added entry was cut even though the entry list
    itself was short.
    """
    if _depth >= _RESPONSE_MAX_DEPTH:
        return {"_truncated_for_depth": True, "_max_depth": _RESPONSE_MAX_DEPTH}
    if response is None:
        return None
    if isinstance(response, dict):
        return {
            k: _summarize_response(
                v, _depth + 1, string_max=string_max, array_sample=array_sample
            )
            for k, v in response.items()
        }
    if isinstance(response, list):
        if array_sample is None or len(response) <= array_sample:
            return [
                _summarize_response(
                    x, _depth + 1, string_max=string_max, array_sample=array_sample
                )
                for x in response
            ]
        sample = [
            _summarize_response(
                x, _depth + 1, string_max=string_max, array_sample=array_sample
            )
            for x in response[:array_sample]
        ]
        return {
            "_summary_truncated": True,
            "_full_length": len(response),
            "_first_n": sample,
        }
    if isinstance(response, str) and len(response) > string_max:
        full_len = len(response)
        return (
            response[:string_max]
            + f" [truncated by harness for prompt size; full length {full_len} chars]"
        )
    return response



REPO_ROOT = Path(__file__).resolve().parents[3]


DEFAULT_MCP_SERVER_ENTRY = REPO_ROOT / "packages" / "engine" / "mcp-server" / "build" / "index.js"


def is_turn_cap_error(detail: str | None) -> bool:
    """Whether an SDK error result is really a turn-cap hit.

    The SDK reports a max-turns stop as an *error result* ("Reached
    maximum number of turns (N)") rather than a clean stop_reason, so the
    runner reclassifies it to `max_turns`: a known stop condition, not an
    unexpected error.
    """
    return "maximum number of turns" in str(detail or "").lower()


def is_fixture_blocked_tool(tool_name: str, blocked_tools: frozenset) -> bool:
    """Whether a tool call is denied by THIS fixture's `blocked_tools`.

    Same matching rules as the universal tree block: MCP tools only,
    matched on the bare advertised name. Used for fixtures whose ground
    truth a specific tool can surface directly (e.g. `wiki_search` on a
    fixture built from a wiki case-study article that names the answer).
    """
    if not tool_name.startswith("mcp__"):
        return False
    return _bare_tool_name(tool_name) in blocked_tools


@dataclass
class FixtureCaps:
    # The DEFAULT caps every fixture inherits for any cap it doesn't set.
    # These are the single source of truth — load_fixture fills omitted
    # caps from here (don't re-hardcode the numbers there). Tuned so a real
    # full-GPS run fits: an early fixture hit the 100-turn cap mid-loop
    # (111 tool calls / 101 turns, still not done): e2e-test-spec.md §6 at the `old-server` tag.
    wall_clock_seconds: int = 7200  # 120 min — the formal GPS apparatus
    # (research-exhaustiveness + proof-conclusion, and the gps-mentor gates
    # until issue #2951 took them off the default path) pushes a
    # real full-GPS run well past 60 min; kenneth/elizabeth/teitje all hit the
    # old 3600 cap mid-proof-conclusion (morris already overrode to 4800).
    inactivity_seconds: int = 600   # 10 min with NO SDK message at all (silence)
    # Abort (or, with resume_on_stall, resume) when the agent makes no PROGRESS
    # — no assistant text and no tool call/result — for this long, even while the
    # SDK keeps emitting non-progress messages (so the inactivity timer never
    # fires). The observed stalls were exactly this: the stream stayed alive but
    # the model made no progress for ~40 min until the wall-clock cap. Conservative
    # default; tune down once the per-turn `timeline` shows the normal max gap.
    progress_stall_seconds: int = 600
    tool_calls: int = 500
    max_turns: int = 250
    max_cost_usd: float = 15.0


@dataclass
class Fixture:
    """In-memory representation of one fixture directory."""
    id: str
    dir: Path
    researcher_question: str
    tags: dict[str, str]
    judge_model: str
    caps: FixtureCaps
    expected_findings: dict[str, Any]
    # None for a single-ask empty-folder fixture (e2e-test-spec §16.2 at the `old-server` tag): both or
    # neither. `load_fixture` (autonomous e2e) always sets both.
    starting_research_path: Path | None
    starting_tree_path: Path | None
    # Extra tools denied for THIS fixture's runs, beyond the lite run's own
    # refusals (`lite.ANSWER_HIDING_DENIALS`, `lite.USER_TREE_DENIALS`): bare
    # advertised names (e.g. "wiki_search").
    # For fixtures whose ground truth derives from a source an MCP tool
    # can surface directly (a wiki case-study article naming the answer).
    # See e2e-test-spec.md §3.1, `blocked_tools`.
    blocked_tools: frozenset = frozenset()
    # The fixture's subject person id(s), from starting-research.json's
    # project.subject_person_ids (plus a real source_pid). Passed to the
    # avoid-guard so a same-name subject isn't mis-flagged as the avoided
    # namesake in a look-alike fixture.
    subject_person_ids: frozenset = frozenset()


def load_fixture(fixture_dir: Path) -> Fixture:
    """Read fixture.json + expected-findings.json from a fixture directory."""
    fixture_dir = Path(fixture_dir)
    fixture_json = json.loads((fixture_dir / "fixture.json").read_text(encoding="utf-8"))
    expected = json.loads((fixture_dir / "expected-findings.json").read_text(encoding="utf-8"))

    # Subject person id(s): the avoid guard's edge check reads the forbidden
    # role from the subject's side of an edge. Primary
    # source is starting-research.json's project.subject_person_ids; source_pid
    # is added when it's a real PID (not the "PID-TODO" marker).
    subject_ids: set[str] = set()
    try:
        starting_research = json.loads(
            (fixture_dir / "starting-research.json").read_text(encoding="utf-8")
        )
        for sid in (starting_research.get("project") or {}).get("subject_person_ids") or []:
            subject_ids.add(str(sid))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        pass
    src = fixture_json.get("source_pid")
    if src and "TODO" not in str(src):
        subject_ids.add(str(src))

    caps = load_caps(fixture_json.get("caps") or {})
    model = fixture_json.get("model") or {}
    return Fixture(
        id=fixture_json["id"],
        dir=fixture_dir,
        researcher_question=fixture_json["researcher_question"],
        tags=fixture_json.get("tags") or {},
        judge_model=model.get("judge", judge_module.DEFAULT_JUDGE_MODEL),
        caps=caps,
        expected_findings=expected,
        starting_research_path=fixture_dir / "starting-research.json",
        starting_tree_path=fixture_dir / "starting-tree.gedcomx.json",
        blocked_tools=frozenset(fixture_json.get("blocked_tools") or ()),
        subject_person_ids=frozenset(subject_ids),
    )


def load_caps(caps_raw: dict[str, Any]) -> FixtureCaps:
    """A fixture.json `caps` block, with every omitted cap filled from
    FixtureCaps() — the single source of default values (don't re-hardcode
    the numbers here, or they drift)."""
    defaults = FixtureCaps()
    return FixtureCaps(
        wall_clock_seconds=caps_raw.get("wall_clock_seconds", defaults.wall_clock_seconds),
        inactivity_seconds=caps_raw.get("inactivity_seconds", defaults.inactivity_seconds),
        progress_stall_seconds=caps_raw.get(
            "progress_stall_seconds", defaults.progress_stall_seconds
        ),
        tool_calls=caps_raw.get("tool_calls", defaults.tool_calls),
        max_turns=caps_raw.get("max_turns", defaults.max_turns),
        max_cost_usd=caps_raw.get("max_cost_usd", defaults.max_cost_usd),
    )


def _unwrap_mcp_text_blocks(content: Any) -> Any:
    """Parse the JSON document an MCP tool result carries inside a text block.

    MCP results arrive as `[{"type": "text", "text": "<a whole JSON document>"}]`,
    so to any generic summarizer the entire response is one very long *string*.
    Bounding strings then keeps the head and hides every key, which is the
    mechanism behind the `record_search` blindness described below. Parsing the
    inner document first is what lets the summarizer work on real structure.

    Anything that does not parse is passed through untouched — a plain-text tool
    result stays a plain-text tool result.

    Only an object or array is unwrapped. A bare JSON scalar is left as the string
    it arrived as, because `json.loads` would otherwise coerce a tool result of
    `"1"` to `1`, `"true"` to `True`, `"null"` to `None` and `"NaN"` to a float
    nan — changing what the run log says the tool returned, which is the one thing
    this artifact exists to record faithfully.
    """
    if not isinstance(content, list):
        return content
    out: list[Any] = []
    for block in content:
        text = (
            block.get("text")
            if isinstance(block, dict)
            else getattr(block, "text", None)
        )
        if isinstance(text, str) and text.lstrip()[:1] in ("{", "["):
            try:
                out.append(json.loads(text))
                continue
            except (ValueError, RecursionError):
                # RecursionError is not a ValueError: a deeply nested payload
                # would otherwise escape to the run-level handler and abort a
                # run that costs $7-25. The old code could not raise at all
                # because it never parsed, so this must not either.
                pass
        out.append(block)
    return out


# The old head-truncation's threshold. A response at or under this was captured
# whole before, so it is passed through whole now — the guarantee that this
# function can only ever widen the artifact, never narrow it.
_RUNLOG_VERBATIM_MAX = 500


# Must not sit below the 497 content chars the old head-truncation kept, or this
# function REGRESSES the artifact it exists to widen: a string-valued result
# (`Read`, `Glob`, `Grep`, and a `record_search` that came back as the MCP
# over-limit error) is one long string with no keys to preserve, so the string
# bound is the whole budget for it.
#
# What this constant is and is NOT responsible for, since a first draft of this
# comment credited it with the whole regression: at 200, 112 of the 284 tool
# results in `run-2026-07-31_13-02-13` captured less than the old head cut, but
# only **12** of those are string-valued (9 of them losing exactly 237 chars).
# The other 100 are list-valued, losing 52.8 chars on average to
# `_summarize_response`'s list sampling, which no string bound can fix — that is
# what the verbatim passthrough below is for. Raising 200 -> 500 fixes 23 of the
# 112 and introduces 2 new ones (the bound is not monotone: for a string of
# length just over 200, truncating at 200 plus the ~61-char marker is LONGER than
# leaving it whole at 500), for a net of 21. The passthrough fixes the rest.
#
# Still far under the judge tier's 2000, because that copy is a throwaway prompt
# and this one is committed to git.
_RUNLOG_STRING_MAX = 500


# Backstop for the widest tail: 11 of the 1544 tool results across the six
# committed jimmie-jewel-neal runs (0.7%) reach it. Kept at 4000 rather than
# raised, because at that hit rate a bigger cap grows a git-committed artifact for
# the long tail alone. Must stay ABOVE _RUNLOG_VERBATIM_MAX or the never-shorter
# floor at the end of _summarize_tool_response silently defeats it. Note what
# happens for those 11: the output degrades to a head cut *of a summary*, which
# reintroduces the un-reasonable-about bound this function otherwise rejects —
# acceptable at 0.7%, but that is the trade, not an absence of one.
_RUNLOG_MAX_CHARS = 4000


# An `Agent` result is the one payload whose VALUE is the thing being measured:
# issue #3188 compares what a subagent returned against what the main thread
# relayed, and a raw side cut at 500 chars reports "the relay dropped content"
# for content the LOG dropped. Measured over the 203 committed e2e logs: 834
# truncated strings inside `Agent` summaries, full lengths median 2,274 / p90
# 5,684 / p95 7,092 / max 21,578, ~2.06 MB dropped corpus-wide. 8,000 covers
# 97% of them and recovers ~1.97 MB of that; 25,000 would be needed for the
# last 3%, which is the tail this bound deliberately keeps out of a committed
# artifact. The whole-response companion is sized for two text blocks (the
# return, then the `agentId:/<usage>` announcement) plus the JSON envelope.
#
# NOT done through `_RUNLOG_EXEMPT_KEYS`: that path saves ONE value per key,
# last wins — safe for `image_transcribe` (always one text block) and wrong
# here, where 807 of 845 corpus summaries carry two text blocks and the
# announcement is last in all 845. Exempting `text` would save the
# announcement and overwrite the return with it.
_RUNLOG_AGENT_STRING_MAX = 8000


_RUNLOG_AGENT_MAX_CHARS = 12000


def message_thread(message: Any) -> str:
    """`"main"` or `"sub"`: the SDK sets `parent_tool_use_id` to None on the main
    thread and to the spawning Task's id on a subagent (message_parser.py)."""
    return "main" if getattr(message, "parent_tool_use_id", None) is None else "sub"


def _is_agent_tool(tool_name: str | None) -> bool:
    """Suffix match, as `_exempt_keys_for` does, so every server spelling
    resolves (CLAUDE.md "Dual-spelled tool names"). The corpus spells it
    `Agent` in all 1,738 calls; `Task` is accepted for the same reason."""
    return bool(tool_name) and (
        tool_name.endswith("Agent") or tool_name.endswith("Task")
    )


# Per-key exemptions from the string and backstop caps above. Each entry is
# (bare_tool_suffix, response_key): a tool matched by suffix (so every server
# spelling resolves — CLAUDE.md § "Dual-spelled tool names") and a top-level
# key in the unwrapped response dict. The full value is preserved verbatim,
# bypassing both `_RUNLOG_STRING_MAX` and `_RUNLOG_MAX_CHARS`.
#
# Scope of the bypass: `if not saved` below skips the backstop for the WHOLE
# response, not just the exempt key's bytes. Harmless for image_transcribe,
# where the transcription IS the payload. But a future (tool, key) pair added
# for a tool with a large non-exempt sibling field would take that sibling out
# of the cap too — silently. If that arises, split the backstop to exempt only
# the saved key's contribution and cap the rest.
#
# Shape follows the unit tier's `{(tool, response_key)}` convention (issue #2561).
_RUNLOG_EXEMPT_KEYS: set[tuple[str, str]] = {
    # Since #2490 the text is inline only when staging failed; a staged page is
    # saved under STAGED_TRANSCRIPTION_KEY by `capture_staged_transcription`.
    ("image_transcribe", "transcription"),
    # The hand-off URL replay rebuilds the log entry from; a curated link can
    # run past the cut, and a cut URL would replay as a different hand-off.
    ("build_external_search_url", "url"),
}


def _serialize_result(content: Any) -> str:
    """The full serialized tool result, before any truncation.

    Split out of `_summarize_tool_response` so `_raw_result_chars` can measure
    the untruncated payload without a second, drifting copy of the fallback
    ladder below.
    """
    try:
        return content if isinstance(content, str) else json.dumps(content)
    except (TypeError, ValueError):
        return repr(content)
    except RecursionError:
        # NOT `repr(content)`: repr recurses too, so on the only input class that
        # can raise here the fallback raises identically and the guard is a no-op.
        # (Measured: a 20,000-deep nested list raises in json.dumps AND in repr.)
        # Letting it escape aborts a run costing $7-25, so degrade to a marker
        # instead. Unreachable today — `ToolResultBlock.content` is a str or a
        # shallow list of dicts — but this function had no `json.dumps` of caller
        # data at all before, so the exposure is new.
        return f"<unserializable {type(content).__name__}: nesting too deep>"


def _raw_result_chars(content: Any) -> int:
    """Length of the tool result as the harness serialized it, untruncated.

    `response_summary` caps at `_RUNLOG_MAX_CHARS`, so a saturated capture is a
    floor rather than a measurement — 51 of 520 main-thread `record_search`
    results across the committed corpus sit exactly at the cap with their true
    size unrecorded. Joined with `agent_id`, this field is what makes per-tool,
    per-thread payload size readable from a committed run.

    Chars, not tokens: chars are exact, and the ÷4 estimate belongs in the
    analysis where its error can be stated. Measures the result as *the harness*
    serialized it, which is not necessarily byte-identical to what the model saw.
    """
    return len(_serialize_result(content))


def _exempt_keys_for(tool_name: str | None) -> set[str]:
    """Response keys exempted from truncation for this tool, if any."""
    if not tool_name:
        return set()
    return {
        key
        for suffix, key in _RUNLOG_EXEMPT_KEYS
        if tool_name.endswith(suffix)
    }


def _summarize_tool_response(
    content: Any, *, tool_name: str | None = None
) -> str:
    """Key-preserving summary of a tool result for the run log.

    This head-truncated at 497 chars before `HARNESS_SCHEMA_VERSION` 2, which
    made exactly the
    fields worth diffing invisible. `record_search` leads with `results`, its
    largest field by far, so every field serialized after it was cut: across the
    46 `record_search` calls in `run-2026-07-31_13-02-13`, `ranked` appears in
    the run log **0 times**, even though 18 of those calls supplied `subjectId`
    and 14 of them were ranked. The run log is the artifact we assert tool
    behavior from, and it was silently dropping the evidence — a head bound
    cannot be reasoned about, because whether a field survives depends on how
    much data happened to precede it.

    So summarize by KEY instead, reusing the unit tier's `_summarize_response`
    rather than growing a second summarizer: dicts keep every key, long lists
    keep their length plus a sample, long strings are bounded with an explicit
    marker. An overall cap stays as a backstop, since run logs are committed.

    Responses that already fit are passed through VERBATIM rather than summarized.
    That is not an optimization, it is what makes this strictly non-regressive:
    `_summarize_response` samples any list past three entries, so summarizing
    unconditionally *lost* content for 91 of the 284 tool results in
    `run-2026-07-31_13-02-13` — short responses made of many small items, which
    the old bound captured whole. Summarize only what the old code would have cut.

    KNOWN CONSEQUENCE of that passthrough: `response_summary` now has two shapes.
    Under the threshold it keeps the raw MCP envelope, where the tool's document is
    an escaped string (`[{"type": "text", "text": "{\\"totalMatches\\": 0}"}]`);
    over it, the document is unwrapped and its keys are real JSON keys. Two things
    follow. A call whose payload crosses the threshold between runs flips
    representation and shows a spurious diff, which matters because
    `docs/specs/e2e-test-spec.md` §11 tells readers to diff `tool_calls` across
    runs (§17.2 names the two shapes). And grepping a quoted key (`'"rankingSkipped"'`) undercounts, because the
    escaped form does not contain it — grep the bare name, which matches both.

    `tool_name` (HARNESS_SCHEMA_VERSION 5): when the tool has keys listed in
    `_RUNLOG_EXEMPT_KEYS`, those keys bypass both `_RUNLOG_STRING_MAX` and
    `_RUNLOG_MAX_CHARS`. `image_transcribe`'s `transcription` (a tool now at the
    `old-server` tag) was the first exemption: at v4 the field was truncated at 500
    chars though the transcriptions were often many times longer, making
    extraction-accuracy audits impossible. `make e2e-transcription-join SINCE=all`,
    a target at that tag, reported the truncated-capture count over its window.
    """
    raw = _serialize_result(content)
    if len(raw) <= _RUNLOG_VERBATIM_MAX:
        return raw

    exempt = _exempt_keys_for(tool_name)
    unwrapped = _unwrap_mcp_text_blocks(content)

    # Save full values of exempt keys before summarization truncates them.
    # One value per key: if multiple text blocks carry the same key, the last
    # wins. Safe for image_transcribe (always one text block).
    saved: dict[str, Any] = {}
    if exempt:
        docs = unwrapped if isinstance(unwrapped, list) else [unwrapped]
        for doc in docs:
            if isinstance(doc, dict):
                for key in exempt:
                    if key in doc:
                        saved[key] = doc[key]

    agentish = _is_agent_tool(tool_name)
    summary = _summarize_response(
        unwrapped,
        string_max=_RUNLOG_AGENT_STRING_MAX if agentish else _RUNLOG_STRING_MAX,
    )

    # Re-insert full values of exempt keys, replacing truncated copies.
    if saved:
        if isinstance(summary, dict):
            summary.update(saved)
        elif isinstance(summary, list):
            for item in summary:
                if isinstance(item, dict):
                    for key, val in saved.items():
                        if key in item:
                            item[key] = val

    try:
        text = summary if isinstance(summary, str) else json.dumps(summary)
    except (TypeError, ValueError):
        text = repr(summary)

    # The backstop cap is skipped when exempt keys contributed content — it
    # exists for git size on the long tail, and the whole point of an exemption
    # is to preserve the full value (issue #2561 item 2: the largest
    # transcriptions run past the 4000-char backstop, so it would truncate them
    # without this bypass).
    max_chars = _RUNLOG_AGENT_MAX_CHARS if agentish else _RUNLOG_MAX_CHARS
    if not saved and len(text) > max_chars:
        text = text[: max_chars - 3] + "..."

    # Never emit a SHORTER capture than the old head-truncation would have. A
    # key-preserving summary can come out shorter on a long list of small items —
    # 14 of the 284 tool results in `run-2026-07-31_13-02-13` — and in those cases
    # it is arguably the better record, since `_full_length: 26` beats an arbitrary
    # 497-char prefix that never says how many entries there were. But "arguably
    # better" is a judgement a reader takes on trust, whereas "never shorter" is a
    # property they can check, and its absence is exactly what made the first cut
    # of this change a regression.
    #
    # It is a LENGTH floor, not a content guarantee: a payload can clear it on one
    # wide key while a sampled list drops entries the head cut happened to include.
    # Zero of the 1544 tool results across the six committed runs do that, but do
    # not restate this as "captures everything it used to".
    #
    # `_RUNLOG_MAX_CHARS` must stay above `_RUNLOG_VERBATIM_MAX`, or this floor
    # silently defeats the cap applied just above it.
    head = raw[: _RUNLOG_VERBATIM_MAX - 3] + "..."  # raw > _RUNLOG_VERBATIM_MAX here
    return text if len(text) >= len(head) else head


def apply_tool_result(entry: dict[str, Any], block: ToolResultBlock, summary: str) -> None:
    """Populate the producer-side fields on a `tool_calls` entry when its
    `ToolResultBlock` arrives: the response summary, and `is_error`.

    Split out of `_consume` so the producer half is unit-testable — the
    guardrail gates in `skill_invocation.py` skip an entry when
    `entry.get("is_error") is True`, and until this set the field nothing did,
    so every gate treated a failed Skill call as a success (#999). The existing
    gate tests fabricate `is_error` themselves, so they can't catch that; this
    helper can. `is True` normalizes the SDK's None-on-success (`is_error` is
    `bool | None`, `None` when the call succeeded) into a clean bool the gates
    and the acceptance test can rely on.
    """
    # Scrub any credential the agent's Read of a host secret file (e.g.
    # ~/.familysearch-mcp/config.json or tokens.json) captured verbatim into the
    # summary, before it is persisted to the run log. Best-effort; never raises.
    entry["response_summary"] = redact_secrets(summary)
    entry["is_error"] = block.is_error is True
    # The untruncated length, which `response_summary` cannot carry past
    # `_RUNLOG_MAX_CHARS`. See `_raw_result_chars`.
    entry["result_chars"] = _raw_result_chars(block.content)


# The token fields `_accumulate_usage` sums, and the presence test the estimator
# uses — one definition (`pricing.PRICED_FIELDS`), so `_fallback_usage`'s emitted
# block and the estimator that prices it can never silently diverge (#1484).
_USAGE_FIELDS = pricing.PRICED_FIELDS


def _accumulate_usage(acc: dict[str, dict[str, int]], message: Any) -> str:
    """Record one AssistantMessage's usage, keyed by its message id, and
    return the key it used.

    Do NOT sum on arrival. The SDK re-emits the same assistant message once
    per content block, and every copy carries the SAME cumulative usage for
    that message — so adding each time multiplies the totals (verified by
    replaying a real run: naive summing reported 358,610 output tokens
    against a true 106,661, and 226 messages against 87 distinct ones).
    Keying by message id and letting the last write win reproduces the
    ResultMessage token totals exactly.

    Best-effort by design: the SDK types `usage` loosely (a dict on the
    observed path, an object on some versions) and a malformed or absent
    block must never take down a run.

    The returned key exists so a caller can tag the same entry in a parallel
    dict (`msg_thread`). It cannot be recomputed from `message` alone: the
    anonymous fallback below depends on `len(acc)` at call time, so a caller
    that re-derived it would misfile every untagged message. Adding a return
    value breaks no caller — all nine call sites in the unit suite are bare
    statements.
    """
    msg_id = getattr(message, "message_id", None)
    # No id to dedupe on — count it once under a synthetic key rather than
    # dropping it or letting it collide with another anonymous message.
    key = msg_id if msg_id else f"__anon_{len(acc)}"
    usage = getattr(message, "usage", None)

    def _get(field: str) -> int:
        if usage is None:
            return 0
        raw = usage.get(field) if isinstance(usage, dict) else getattr(usage, field, 0)
        return raw if isinstance(raw, int) else 0

    acc[key] = {field: _get(field) for field in _USAGE_FIELDS}
    return key


def _fallback_usage(acc: dict[str, dict[str, int]], elapsed_ms: int) -> dict[str, Any]:
    """Usage block reconstructed from the stream when no ResultMessage came.

    Two fields are deliberately left null rather than synthesized:

    `total_cost_usd`: only the CLI's final result carries the run's cost, and
    this run never got one. Pricing the tokens here instead would need a
    per-model price table (the old stack's runs spanned several models), and a
    plausible-but-wrong dollar figure is worse than a null here: it would be
    silently compared against real costs from clean runs. Token counts are
    exact, so cost stays derivable later from a per-model breakdown.

    `num_turns` — the SDK counts turns differently from distinct assistant
    messages (118 vs 87 on the replayed run), and `latency_report` divides
    output tokens by it. Publishing the smaller number under the same name
    would inflate tokens-per-turn by ~1.4x in exactly the metric the latency
    work depends on. The exact count we DO have is reported separately as
    `assistant_messages`.

    `duration_api_ms` is absent for the same reason: only the SDK knows the
    API/local split, and a monotonic clock can't recover it.
    """
    usage_tokens = {
        field: sum(m[field] for m in acc.values()) for field in _USAGE_FIELDS
    }
    return {
        "duration_ms": elapsed_ms,
        "duration_api_ms": None,
        "num_turns": None,
        "assistant_messages": len(acc),
        "is_error": True,
        "stop_reason": None,
        "total_cost_usd": None,
        # A separate, clearly-approximate field (#1484). `total_cost_usd` stays
        # null on purpose (see the docstring above); this flat-rate estimate is
        # what keeps abort-path spend from reading as zero. Report-time
        # estimation in corpus_report covers the runs already committed with a
        # null cost; this only ever fills a FUTURE aborted run.
        "total_cost_usd_estimated": pricing.estimate_cost_usd(usage_tokens),
        "usage": usage_tokens,
    }


class SleepDetector:
    """Counts host sleep that `time.monotonic()` did NOT leave out (issue #2983).

    On macOS/Linux monotonic pauses while the machine sleeps, so `real - active`
    already measures the sleep. On Windows it keeps advancing through Modern
    Standby, so that difference reads ~0. A heartbeat that should tick every
    `tick_seconds` sees such a sleep as one monotonic gap far above the interval;
    `gap - tick_seconds` of it is counted. A sleep monotonic left out shows no
    monotonic gap and adds nothing, so the two cases never double-count.

    A blocked event loop produces the same gap and is counted as sleep too.
    Nothing distinguishes the two: the guarantee is structural, via
    `run_with_heartbeat`, which observes only a window that never blocks.
    """

    def __init__(
        self,
        *,
        tick_seconds: float = 5.0,
        gap_threshold_seconds: float = 60.0,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self.tick_seconds = tick_seconds
        self.gap_threshold_seconds = gap_threshold_seconds
        self._monotonic = monotonic
        self._last = monotonic()
        self.counted_sleep_seconds = 0.0

    def tick(self) -> None:
        now = self._monotonic()
        gap = now - self._last
        self._last = now
        if gap > self.gap_threshold_seconds:
            self.counted_sleep_seconds += gap - self.tick_seconds


async def run_with_heartbeat(coro, detector: SleepDetector):
    """Await `coro` with `detector` ticking alongside it, and only alongside it.

    The heartbeat starts here and is cancelled and awaited before this returns,
    so a gap before or after `coro` (workspace build, the judge) is never
    observed. The last `tick()` in `finally` counts a sleep that ends as a cap
    fires, rather than leaving it to timer-heap order.
    """

    async def _beat() -> None:
        while True:
            await asyncio.sleep(detector.tick_seconds)
            detector.tick()

    beat = asyncio.create_task(_beat())
    try:
        return await coro
    finally:
        detector.tick()
        beat.cancel()
        try:
            await beat
        except asyncio.CancelledError:
            # The heartbeat's own cancel is expected; an outer cancel that
            # landed during this `finally` must still propagate.
            current = asyncio.current_task()
            if current is not None and current.cancelling():
                raise


def sleep_usage_fields(
    active_seconds: float, real_seconds: float, counted_sleep_seconds: float
) -> dict[str, float]:
    """The run log's clock fields (e2e-test-spec.md §17.2, "Clocks and host sleep").

    `active_seconds` is monotonic, `real_seconds` is `time.time()`. Sleep is the
    part monotonic left out (`real - active`, macOS/Linux) plus the part the
    heartbeat counted (Windows), and `wall_clock_seconds` is active time with the
    counted part removed, so it means the same thing on all three platforms.
    """
    return {
        "wall_clock_seconds": active_seconds - counted_sleep_seconds,
        "real_clock_seconds": real_seconds,
        "slept_seconds": max(0.0, real_seconds - active_seconds)
        + counted_sleep_seconds,
        "counted_sleep_seconds": counted_sleep_seconds,
    }


# Abort reasons a detected host sleep can override. On Windows `time.monotonic()`
# advances through Modern Standby, so these three caps/watchdogs count the sleep
# as run time and cut the run (issue #2974); when the heartbeat proves the cut
# was a sleep, the run is relabeled `host_slept` and left ungraded rather than
# scored as a capability timeout/stall.
_SLEEP_RELABELABLE = (
    "max_wall_clock_seconds",
    "sdk_stream_silence",
    "no_progress_stall",
)


def sleep_relabel(
    aborted_reason: str | None,
    counted_sleep_seconds: float,
    inactivity_seconds: float,
) -> str | None:
    """Relabel a cap/watchdog abort as `host_slept` when host sleep caused it.

    Returns `"host_slept"` when `aborted_reason` is one a sleep can consume
    (`_SLEEP_RELABELABLE`) and the heartbeat counted at least `inactivity_seconds`
    of sleep; otherwise returns `aborted_reason` unchanged. Pure and
    side-effect-free on purpose: it is the whole stop decision the lead ruling
    picks, so it is unit-testable without spinning the SDK query loop (issue
    #2974). The threshold is CUMULATIVE counted sleep — the ruling's
    ">= caps.inactivity_seconds" reading — so several shorter sleeps summing past
    the cap relabel too, which is correct: on Windows every counted second was
    billed against the wall-clock budget, so the grade is untrustworthy however
    the sleep was distributed.
    """
    if (
        aborted_reason in _SLEEP_RELABELABLE
        and counted_sleep_seconds >= inactivity_seconds
    ):
        return "host_slept"
    return aborted_reason

