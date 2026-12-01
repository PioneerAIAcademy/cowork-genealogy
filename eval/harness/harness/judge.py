"""LLM judge — grades skill output against the base + skill + per-test rubric.

Uses the Anthropic SDK directly (not the Claude Agent SDK) so we have tight
control over the tool_use schema. Forced `submit_grading` tool_use produces
structured output without prose-parsing brittleness.

Pricing for cost accounting is centralized in harness.judge.JUDGE_PRICING so
the rates can be edited in one place when Anthropic updates them.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable

import anthropic

from harness.auth import AuthConfig
from harness.rubric import Rubric


HARNESS_DIR = Path(__file__).resolve().parents[1]
JUDGE_PROMPT_PATH = HARNESS_DIR / "judge" / "prompt.md"

DEFAULT_JUDGE_MODEL = "claude-sonnet-4-6"
# Pin the judge's first sample to greedy decoding so one transcript grades the
# same way run to run. Scope matters: only the *judge* is pinned. The skill run
# under test still samples freely (claude-agent-sdk exposes no temperature), so
# this removes grading jitter, not test-outcome jitter. Greedy decoding narrows
# variance; it is not a determinism guarantee.
#
# Model-gated: Sonnet 4.6, the unit judge, accepts sampling params. The e2e judge's Opus 4.8 does
# not — `temperature` is removed on the Opus 4.7/4.8 family and returns a 400,
# so that judge cannot be pinned at all (see e2e/judge.py).
JUDGE_TEMPERATURE = 0.0
# The last API version that accepts sampling parameters; 2026-10-21 rejects them.
LEGACY_SAMPLING_API_VERSION = "2023-06-01"
# One judge call's ceiling. A grading call takes about 20 s; the largest
# answer measured in the #2995 runs (about 2,200 output tokens) is under 50 s.
# Stalls are frequent, and a stalled call finished on a quick retry, so a short
# ceiling with more attempts recovers fastest: at 180 s, one call in fifteen ran
# out all six attempts, and in locality-guide one ran out ten. The SDK's default of
# 600 s let a hung call sit for ten
# minutes. The SDK's own retries are off (`max_retries=0`), so `_call_judge`'s
# loop, with its backoff, is the only one.
JUDGE_TIMEOUT_SECONDS = 90.0
# Sending the request and opening the connection get their own short limits.
# The #4054 regrade's stalls were uploads, not generation: the server closed
# the socket mid-request (25 bytes received, the ~70K prompt still in the send
# queue), and the client sat out the full read limit before retrying. A 70K
# body uploads in under a second from the same host, so 20 s of no progress
# is a dead connection; generation keeps the 90 s read limit.
JUDGE_TIMEOUT = anthropic.Timeout(JUDGE_TIMEOUT_SECONDS, connect=15.0, write=20.0)
JUDGE_PRICING = {
    # Per-million-token prices as of January 2026 list price. Update here
    # when Anthropic publishes new rates; the judge will pick them up.
    "claude-haiku-4-5-20251001": {"input": 1.0, "output": 5.0, "cached_input": 0.10},
    # Sonnet 4.6 is the unit judge (lead, 2026-11-06, #4330). Haiku 4.5 and
    # Opus 4.7 stay listed so that changing DEFAULT_JUDGE_MODEL, a module
    # constant with no CLI override, cannot silently start reporting $0. An
    # unpriced model falls back to _FALLBACK_PRICING and warns.
    "claude-sonnet-4-6": {"input": 3.0, "output": 15.0, "cached_input": 0.30},
    # Opus 4.7 — cost is much higher, so the table matters more, not less.
    "claude-opus-4-7": {"input": 15.0, "output": 75.0, "cached_input": 1.50},
}

# When the chosen judge model isn't in JUDGE_PRICING, fall back to these
# rates (conservatively Sonnet-class) and warn at first encounter. Better
# to over-estimate than to under-estimate by zero.
_FALLBACK_PRICING = {"input": 3.0, "output": 15.0, "cached_input": 0.30}
_warned_about_pricing: set[str] = set()


GRADING_TOOL = {
    "name": "submit_grading",
    "description": "Submit the structured grading for this skill execution.",
    "input_schema": {
        "type": "object",
        "required": ["dimensions"],
        "additionalProperties": False,
        "properties": {
            "dimensions": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["source", "name", "rationale", "score"],
                    "additionalProperties": False,
                    "properties": {
                        "source": {"enum": ["base", "rubric"]},
                        "name": {"type": "string"},
                        # Rationale before score: the model emits keys in
                        # schema order, and a score written first is one the
                        # rationale then argues against (#4833).
                        "rationale": {"type": "string", "minLength": 20},
                        # Tool Arguments may be null (N/A) when zero MCP
                        # calls happened. Correctness and Completeness
                        # must be 1/2/3 — validated post-hoc in
                        # _extract_dimensions.
                        "score": {
                            "anyOf": [
                                {"enum": [1, 2, 3]},
                                {"type": "null"},
                            ]
                        },
                    },
                },
            }
        },
    },
}

# Base dimensions the judge is required to emit. Tool Arguments may be
# null when zero MCP calls happened; the others must always be 1/2/3.
_REQUIRED_BASE_DIMENSIONS = ("Correctness", "Completeness", "Tool Arguments")
_NULLABLE_BASE_DIMENSIONS = ("Tool Arguments",)

# The fields a grading dimension may carry — derived from the tool schema so
# it stays in sync. Used to strip any extra keys a judge model emits (Sonnet 5
# adds a null `index`) before the run-log's strict schema rejects them.
_GRADING_DIM_KEYS = frozenset(
    GRADING_TOOL["input_schema"]["properties"]["dimensions"]["items"]["properties"]
)


class JudgeError(Exception):
    pass


@dataclass
class JudgeOutput:
    dimensions: list[dict[str, Any]]
    cost_usd: float
    input_tokens: int
    cached_input_tokens: int
    output_tokens: int
    prompt_hash: str
    model: str = ""
    # Advisories from _extract_dimensions: a dropped unknown/duplicate
    # dimension (#1361). Empty on the common path. Shape matches the
    # run-log's generic `output.warnings[]` (kind + additionalProperties),
    # NOT the judge_results schema (additionalProperties:false, no
    # warnings field) — the caller folds these into output.warnings.
    warnings: list[dict[str, Any]] = field(default_factory=list)


@lru_cache(maxsize=1)
def judge_prompt_template() -> str:
    return JUDGE_PROMPT_PATH.read_text(encoding="utf-8")


def judge_prompt_hash() -> str:
    return hashlib.sha256(judge_prompt_template().encode("utf-8")).hexdigest()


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
    a graded deliverable written to a file (see orchestrator._summarize_changes)
    pass a larger value so e.g. a full proof narrative, including its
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


# Excerpts around what the agent cited, appended to a tool string cut at
# _RESPONSE_STRING_MAX (issue #4054). A FamilySearch Wiki page runs 20-34K
# chars, so a URL the agent correctly took from char 6,118 read to the judge as
# invented. Raising the cap instead was rejected: six timeline tests
# (`build-patrick-timeline.json` and siblings) each list two ~33K wiki pages,
# 68K between them, over _TOOL_CALLS_MAX_CHARS -- the size guard would drop
# whole earlier calls, turning a truncated string into a missing one. Excerpts
# cost nothing unless the agent cites text past the cut, and are bounded per
# string however many needles match. Kept out of `_summarize_response`, which
# the e2e run-log capture also uses.
#
# Each needle gets one excerpt, at its first hit, and none if that hit is in
# the first _RESPONSE_STRING_MAX chars the judge already sees:
# `www.familysearch.org` recurs every ~100 chars of a wiki page. Radius 150
# with 16 slots shows nearly every cited URL past the cut, where 300 with 6
# shows about half, for about the same chars. Recounted 2026-11-16 with these
# helpers over the agent's reply in the v7h runs of locality-guide v5.json and
# v5_2026-10-26_16-22-37.json, against the current Ireland church-records
# fixture: 19 of 19 and 15 of 15, against 9 and 6. The counts move with which
# text the needles are taken from; the comparison has held in every count.
# Excerpts are left out of the size guard's drop budget (see
# `_render_tool_calls_with_size_guard`): the motivating locality-guide runs sit
# at 47-50K already, and counting excerpts dropped the very page they came from.
_EXCERPT_RADIUS = 150
_EXCERPTS_PER_STRING_MAX = 16

_URL_RE = re.compile(r"https?://[^\s<>\"'()\[\]{}`|\\]+", re.IGNORECASE)
# `file_changes_summary` is JSON-dumped content: a guide's line break arrives as
# the two characters `\n`, which would glue `n-` onto a bullet-list URL and
# hide a line-initial hostname behind the `n`.
_JSON_ESCAPE_RE = re.compile(r"\\[nrt\"\\/]")
_HOSTNAME_RE = re.compile(
    r"(?<![\w@./-])(?:[a-z0-9-]+\.)+([a-z]{2,6})(?![\w-])(?!\.\w)", re.IGNORECASE
)
# A hostname ends in a two-letter country code or one of these. An open-ended
# TLD match took `et.birth`, `fn.Josiah` and `project.status` from agent prose.
_GENERIC_TLDS = frozenset({"com", "org", "net", "gov", "edu", "info", "mil", "int"})
# Two-letter file extensions that are also country codes.
_NOT_A_TLD = frozenset({"md", "py", "js", "ts", "sh", "gz"})


def _citation_needles(*texts: str) -> tuple[str, ...]:
    """The URLs and bare hostnames in what the agent wrote, lower-cased.

    Each URL also yields its host without `www.`, so a citation that differs
    from the page only in scheme or `www.` still finds it.
    """
    needles: set[str] = set()
    for text in texts:
        if not text:
            continue
        text = _JSON_ESCAPE_RE.sub(" ", text)
        for m in _URL_RE.finditer(text):
            url = m.group(0).rstrip(".,;:!?*_").rstrip("/").lower()
            if len(url) > len("https://"):
                needles.add(url)
                host = url.split("://", 1)[1].split("/", 1)[0]
                needles.add(host.removeprefix("www."))
        for m in _HOSTNAME_RE.finditer(text):
            tld = m.group(1).lower()
            if (len(tld) == 2 and tld not in _NOT_A_TLD) or tld in _GENERIC_TLDS:
                needles.add(m.group(0).lower())
    return tuple(sorted(needles))


def _excerpts_past_cut(text: str, needles: tuple[str, ...]) -> str:
    """The excerpt block for one string longer than _RESPONSE_STRING_MAX, or "".

    Each window is at most 2 * _EXCERPT_RADIUS + the needle: a hit inside an
    earlier window is already shown and opens none of its own.
    """
    hits: list[tuple[int, int]] = []
    for needle in needles:
        # Searched case-insensitively in `text` itself, not in `text.lower()`,
        # whose offsets drift wherever lowering changes a length ("İ").
        m = re.search(re.escape(needle), text, re.IGNORECASE)
        if m and m.end() > _RESPONSE_STRING_MAX:
            hits.append(m.span())
    windows: list[tuple[int, int, int]] = []
    for hit_start, hit_end in sorted(hits):
        if windows and hit_end <= windows[-1][2]:
            continue
        lo = max(0, hit_start - _EXCERPT_RADIUS)
        hi = min(len(text), hit_end + _EXCERPT_RADIUS)
        windows.append((hit_start, lo, hi))
        if len(windows) == _EXCERPTS_PER_STRING_MAX:
            break
    return "".join(
        f"\n[harness excerpt at char {pos} of {len(text)}] ...{text[lo:hi]}..."
        for pos, lo, hi in windows
    )


def _carries_excerpt(response: Any, needles: tuple[str, ...]) -> bool:
    """Whether the render of `response` shows at least one excerpt.

    Defined by the render itself (#4682 case 1): a string at
    _RESPONSE_MAX_DEPTH is replaced by the depth marker and shows none, and a
    walk of its own that ignored that cap protected calls from the size guard
    for excerpts the judge never saw. Not merely "mentions a needle" either:
    nearly every wiki page names familysearch.org, which every guide cites, and
    protecting all of those from the size guard dropped three more calls from
    v7h for no excerpt.
    """
    if not needles:
        return False
    summary = _summarize_response(response, array_sample=None)
    return _with_excerpts(response, summary, needles) != summary


def _with_excerpts(original: Any, summarized: Any, needles: tuple[str, ...]) -> Any:
    """`summarized` with excerpts appended to each string the cut hid a needle in.

    Walks the raw response beside its summary. Lists map one to one because the
    render passes `array_sample=None`; any other shape mismatch (the depth-cap
    marker) is returned as is. Returns new values; never mutates either input.
    """
    if not needles:
        return summarized
    if isinstance(original, dict) and isinstance(summarized, dict):
        return {
            k: _with_excerpts(original.get(k), v, needles) if k in original else v
            for k, v in summarized.items()
        }
    if (
        isinstance(original, list)
        and isinstance(summarized, list)
        and len(original) == len(summarized)
    ):
        return [_with_excerpts(o, s, needles) for o, s in zip(original, summarized)]
    if (
        isinstance(original, str)
        and isinstance(summarized, str)
        and len(original) > _RESPONSE_STRING_MAX
    ):
        return summarized + _excerpts_past_cut(original, needles)
    return summarized


def render_prompt(
    *,
    rubric: Rubric,
    judge_context: list[str],
    scenario_readme: str,
    user_message: str,
    skills_invoked: list[str],
    text_response: str,
    file_changes_summary: str,
    tool_calls: list[dict[str, Any]],
    before_state: str = "(none)",
    validator_failures: list[str] | None = None,
    harness_observations: list[str] | None = None,
    state_observations: list[str] | None = None,
) -> str:
    """Fill the judge prompt template slots into one flat string.

    Retained for tests that just want the final text. The harness's
    `grade()` uses `render_prompt_parts()` instead so the stable prefix
    can be marked cacheable for prompt caching (spec §11).
    """
    prefix, suffix = render_prompt_parts(
        rubric=rubric,
        judge_context=judge_context,
        scenario_readme=scenario_readme,
        user_message=user_message,
        skills_invoked=skills_invoked,
        text_response=text_response,
        file_changes_summary=file_changes_summary,
        tool_calls=tool_calls,
        before_state=before_state,
        validator_failures=validator_failures,
        harness_observations=harness_observations,
        state_observations=state_observations,
    )
    return prefix + suffix


def render_prompt_parts(
    *,
    rubric: Rubric,
    judge_context: list[str],
    scenario_readme: str,
    user_message: str,
    skills_invoked: list[str],
    text_response: str,
    file_changes_summary: str,
    tool_calls: list[dict[str, Any]],
    before_state: str = "(none)",
    validator_failures: list[str] | None = None,
    harness_observations: list[str] | None = None,
    state_observations: list[str] | None = None,
) -> tuple[str, str]:
    """Render the prompt as (stable_prefix, varying_suffix).

    Stable prefix: system preamble + skill rubric. Identical across all
    tests for a single skill, so caching it as one block lets the
    Anthropic prompt cache hit on the second + subsequent tests in a
    batched skill run (spec §11 targets 50%+ judge cache hits at N=1).

    Varying suffix: per-test context, scenario, user message, skill
    output, tool calls. Naturally cache-cold.

    `scenario_readme` carries the scenario's judge-brief.md, never its README
    outside a forced README arm (`harness/scenario_brief.py`, issue #2478).
    """
    if rubric.dimensions:
        rubric_text = rubric.raw
    else:
        rubric_text = "(none — base dimensions only)"
    ctx_block = (
        "\n".join(f"- {c}" for c in judge_context)
        if judge_context
        else "(none)"
    )
    skills_text = ", ".join(skills_invoked) if skills_invoked else "(none)"
    # Needles come from everything the judge sees the agent wrote. A persisted
    # deliverable's citations are in `file_changes_summary` only when the test
    # sets `judge_reads_files`; otherwise it carries counts and adds none.
    tool_calls_text = _render_tool_calls_with_size_guard(
        tool_calls, _citation_needles(text_response, file_changes_summary)
    )
    # FAILURES only, never the full validator list. A passing validator list is
    # a *conclusion*, and handing the judge a conclusion is the defect diagnosed
    # across issues #1007, #1330 and #1603 — the test tells the judge what to
    # find and the judge finds it. "All validators passed" would invite exactly
    # that and raise the pinned-at-3 rate. A failure is an observation the judge
    # would otherwise miss, and it cannot be rubber-stamped into a pass.
    failures_text = (
        "\n".join(f"- {name}" for name in validator_failures)
        if validator_failures
        else "(none failed)"
    )
    observations_text = (
        "\n".join(f"- {obs}" for obs in harness_observations)
        if harness_observations
        else "(no observations)"
    )
    state_obs_text = (
        "\n".join(f"- {obs}" for obs in state_observations)
        if state_observations
        else "(no observations)"
    )

    stable_slots = {
        "rubric": rubric_text,
    }
    varying_slots = {
        "judge_context": ctx_block,
        "before_state": before_state or "(none)",
        "scenario_readme": scenario_readme or "(stateless test)",
        "user_message": user_message,
        "skills_invoked": skills_text,
        "text_response": text_response or "(empty)",
        "file_changes_summary": file_changes_summary or "(no file changes)",
        "tool_calls": tool_calls_text,
        "validator_failures": failures_text,
        "harness_observations": observations_text,
        "state_observations": state_obs_text,
    }

    template = judge_prompt_template()
    # The template has a clear boundary after the rubric section, before
    # the first per-test slot — see judge/prompt.md. Split there so the
    # stable prefix can be cached.
    #
    # This marker must name the first heading whose section contains a
    # VARYING slot, and nothing above it may contain one. Everything
    # before the marker is substituted from `stable_slots` ({rubric}
    # only) and everything after from `varying_slots`; an unmatched slot
    # is passed through verbatim by the `m.group(0)` fallback below. So a
    # marker set too late silently ships a prompt containing the literal
    # text "{user_message}" and puts cache_control on per-test content.
    # It was "# Per-test context" until that section moved down beside
    # "How to report" (#1403), which left "# Before-state" first.
    # Pinned by test_render_prompt_parts_splits_at_context_boundary and
    # test_render_prompt_parts_leaves_no_unsubstituted_slot.
    split_marker = "# Before-state"
    if split_marker not in template:
        # Defensive fallback: if the template structure changes, render
        # everything as one big varying slot. Loses caching but stays
        # correct.
        slots = {**stable_slots, **varying_slots}
        return "", _SLOT_RE.sub(
            lambda m: slots.get(m.group(1), m.group(0)), template
        )

    prefix_template, suffix_template = template.split(split_marker, 1)
    suffix_template = split_marker + suffix_template

    prefix = _SLOT_RE.sub(
        lambda m: stable_slots.get(m.group(1), m.group(0)),
        prefix_template,
    )
    suffix = _SLOT_RE.sub(
        lambda m: varying_slots.get(m.group(1), m.group(0)),
        suffix_template,
    )
    return prefix, suffix


_SLOT_RE = re.compile(r"\{([a-z_]+)\}")


# Size guard for the tool_calls slot. Even with per-response summarization,
# many calls × moderate sizes can blow past the judge's context. The budget is
# spent on evidence: once the block exceeds _TOOL_CALLS_MAX_CHARS the harness
# drops whole tool calls, oldest first with a call that carries a harness
# excerpt last, then adds back, newest first, each dropped call that still fits
# without moving the render to a later pass (see
# `_render_tool_calls_with_size_guard`), and prepends a "_dropped_for_size"
# marker that counts them so reviewers can see truncation happened. That budget
# is measured with the args of every live call (matched.kind == "live": the
# mock answered it from the real implementation, which is how every writer
# runs) stood in by a short omission marker, because those args are the
# agent's own output, not evidence. A locality guide persisted through
# research_append carries the whole ~20K-char guide in its args, and counting
# it pushed the earliest survey calls out, so the judge called their correctly
# cited values fabricated (#3442). The real calls are then rendered, held under
# _TOOL_CALLS_HARD_MAX_CHARS by cutting live args (first their strings to the
# per-string cap, then the args whole to the marker), never by dropping more
# evidence. ~50K chars ≈ ~12K tokens and the 100K ceiling ≈ ~25K, both well
# under the judge's window even with the rest of the prompt.
_TOOL_CALLS_MAX_CHARS = 50_000
_TOOL_CALLS_HARD_MAX_CHARS = 2 * _TOOL_CALLS_MAX_CHARS


def _is_live_call(call: dict[str, Any]) -> bool:
    return (call.get("matched") or {}).get("kind") == "live"


def _live_args_as_is(args: Any) -> Any:
    return args


def _live_args_string_capped(args: Any) -> Any:
    return _summarize_response(args, array_sample=None)


def _live_args_omitted(args: Any) -> Any:
    full_len = len(json.dumps(args))
    marker = (
        f"[args omitted by harness for prompt size; full length {full_len} chars]"
    )
    return marker if full_len > len(marker) else args


# A tool that REFUSED a call wrote nothing, but its args were rendered verbatim
# and read by the judge as the agent's conclusion (issue #3839): in
# ut_proof_conclusion_32f the failing rationales quoted the refused draft's
# narrative while the saved rewrite passed every validator. `judge_context`
# already forbids that in prose, and prose does not hold.
#
# WRITERS ONLY. Of the 121 refused reader calls in the committed corpus, 67
# carry argument values that appear nowhere in their response, and `Tool
# Arguments` is a base dimension graded on every run — blanking a read would
# erase evidence the judge is still required to score. A refused reader's args
# are the question asked; a refused writer's are a conclusion it did not reach.
# Kept in step with `docs/specs/schemas/ownership.json`'s `writerTools` union
# by `test_writer_tools_classifies_every_ownership_writer`, which fails when a
# new writer tool ships unclassified. A blind sync would be wrong, so every
# divergence is named here with its reason.
_WRITER_TOOLS = frozenset(
    {
        "research_append",
        # `research_append` scoped to `evaluations` by tool identity (issue
        # #1491); a refused gps-mentor verdict is a conclusion it did not reach,
        # so its draft is blanked like research_append's.
        "evaluation_append",
        "extraction_append",
        "tree_edit",
        "tree_correct",
        "materialize_facts",
        "merge_tree_persons",
        "timeline_build",
        "project_create",
        "tree_forget",
    }
)

# Writer tools whose refused args stay, with the rule that keeps them. Blanking
# these would delete evidence a rubric or the judge prompt directs the judge to
# read -- the same mistake as blanking a reader.
_WRITER_ARGS_ALWAYS_KEPT = {
    # `search-full-text/rubric.md`: "the research-log entry's `query` object
    # records a filter that the `fulltext_search` tool call never actually
    # sent -- check the executed args, not just the narrated summary". A log
    # entry's args are the record of the search that ran, not a conclusion.
    # 69 refused calls in the corpus, 14 never retried.
    "research_log_append": "search rubrics grade its executed args",
    # `search-external-sites/rubric.md` fails a call "with fabricated arguments".
    "build_external_search_url": "search-external-sites grades its args",
}

# Ownership writers with NO refusal path: `_is_refused_writer` is False for
# these whatever a call returns, so there is no draft to blank and no rendering
# decision to make.
#
# Why they are not simply listed in one of the two sets above: both are READ by
# `_is_refused_writer`, which `render_prompt_parts` reaches, so adding an inert
# name to either moves `judge_render_hash` -- billing a regrade of every suite
# whose latest log carries it (measured 2026-11-17: 30 suites, 595 tests, none
# already stale) for an entry that cannot change one rendered byte. Nothing in
# the render graph reads THIS set, and an unreferenced module binding is not
# walked, which is what keeps it out of the fingerprint.
#
# So: do not reference this from rendering code, and do not delete it as unused
# -- `test_writer_tools_classifies_every_ownership_writer` is its consumer.
# An entry is a claim that the tool is absent from `_WRITER_TOOLS`, pinned by
# `test_no_refusal_path_writers_are_inert`. Giving one a blanked draft later
# means moving it up and paying the regrade then, which is the trip-wire.
_WRITER_NO_REFUSAL_PATH = {
    # `record_search` writes only its own nil-search log entry (#4527) and
    # returns `ok: false` from nowhere -- a refused append surfaces as
    # `nilLogRefused` on an otherwise ok answer. Its args are the question
    # asked, and two rubrics grade them: `search-records/rubric.md` routes an
    # anchorless query to "a Tool Arguments failure, not a strategy one", and
    # `survey-surname/rubric.md` grades the place mapped onto `recordCountry`/
    # `recordSubdivision`/`residencePlace` and the per-year
    # `residenceYearFrom`/`residenceYearTo`.
    "record_search": "no ok:false path; search rubrics grade its executed args",
    # `image_transcribe` writes only its own page-read log entry (#4721); a refused
    # append surfaces as `logRefused` on an otherwise ok answer.
    "image_transcribe": "no ok:false path; a refused log write is `logRefused` on the read",
}

# Says only what is always true. "it wrote nothing" would be FALSE for
# `extraction_append`'s recordIds mode, which persists its research_log_append
# batch BEFORE the per-record writes and returns ok: false when every record is
# refused -- its own summary then reads "read and logged as <logId>, but the
# write was refused" (extraction-append.ts). Asserting "wrote nothing" beside
# that response_summary would hand the judge a fabricated conclusion: the
# defect this change exists to remove, inverted.
#
# Must stay <= the ~66 chars `_live_args_omitted` renders a live call's args at
# in the MEASURED view, or the refusal marker grows the drop budget and pushes
# out the earliest calls -- the regression #3442 records, where a dropped call
# made the judge score a correct citation as fabricated.
# `test_refusal_marker_is_shorter_than_the_omission_marker_it_replaces` and
# `test_refusal_marker_growth_against_raw_args_is_bounded_and_measured` pin it.
_REFUSED_ARGS_MARKER = "[args omitted: the tool refused this call]"


def _is_refused_writer(call: dict[str, Any]) -> bool:
    """A writer call the tool refused.

    The predicate is `resp.get("ok") is False`, never `resp["ok"]`: 8,502 calls
    in the corpus carry `response: None` and 2,518 dict responses have no `ok`
    key at all. Tool names are fully qualified (`mcp__genealogy__<name>`), so
    this suffix-matches -- a bare-name set silently matches nothing.
    """
    resp = call.get("response")
    if not (isinstance(resp, dict) and resp.get("ok") is False):
        return False
    bare = str(call.get("tool", "")).rsplit("__", 1)[-1]
    return bare in _WRITER_TOOLS and bare not in _WRITER_ARGS_ALWAYS_KEPT


def _args_for_render(call: dict[str, Any], live_args: Callable[[Any], Any]) -> Any:
    """The `args` value to render. Returns a new value; never mutates `call` --
    `_run_judge` runs before `output.tool_calls` is built from these same dicts,
    so an in-place write would land a fabricated value in the committed run log.
    """
    if _is_refused_writer(call):
        return _REFUSED_ARGS_MARKER
    return live_args(call["args"]) if _is_live_call(call) else call["args"]


def _dropped_for_size_marker(dropped: int, dropped_cited: int) -> str:
    """The line before a calls list the size guard cut.

    It counts the dropped calls and the ones among them that carried a harness
    excerpt (#4682 case 2). It names no order: after the refill pass the
    missing calls are not "the oldest" ones. It sits in the measured view and
    in every render pass. The drop pass measures with the old line's length and
    keeps the calls the old guard kept, so a longer line here could push those
    calls over the budget, or their render to a later pass that cuts a write or
    drops excerpts the old guard showed;
    `test_dropped_marker_cannot_grow_the_size_guard_budget` pins it.
    """
    return (
        f"(_dropped_for_size: {dropped} tool calls dropped whole, "
        f"{dropped_cited} of them with harness excerpts, "
        f"to keep tool calls under "
        f"{_TOOL_CALLS_MAX_CHARS} chars, "
        f"not counting live calls' args, a refused writer's "
        f"omitted args, or harness excerpts)\n"
    )


def _render_kept_calls(
    tool_calls: list[dict[str, Any]],
    keep: list[bool],
    cited: list[bool],
    live_args: Callable[[Any], Any],
    excerpt_needles: tuple[str, ...] = (),
) -> str:
    """The calls `keep` marks, in their original order, after a
    `_dropped_for_size_marker` line if `keep` marks any call dropped."""
    body = json.dumps(
        [
            {
                "tool": c["tool"],
                "args": _args_for_render(c, live_args),
                "expected_args": c.get("expected_args"),
                "matched": c["matched"],
                # array_sample=None: render EVERY result, not the first 3.
                # The default (3) suits argument-quality grading, but a
                # grounding rubric marks a correct citation of result 4+ as
                # fabricated when the judge can only see results 1-3 (#1902).
                # The prompt-size bound is the size guard, which drops whole
                # calls with a stated marker.
                "response_summary": _with_excerpts(
                    c.get("response"),
                    _summarize_response(c.get("response"), array_sample=None),
                    excerpt_needles,
                ),
            }
            for c, kept in zip(tool_calls, keep)
            if kept
        ],
        indent=2,
    )
    dropped = keep.count(False)
    if not dropped:
        return body
    dropped_cited = sum(1 for kept, c in zip(keep, cited) if c and not kept)
    return _dropped_for_size_marker(dropped, dropped_cited) + body


def _pre_4682_marker_len(dropped: int) -> int:
    """How long the `_dropped_for_size` line was before #4682, at `dropped`.

    The drop pass measures with it so it stops exactly where the guard stopped
    before. Measured with the shorter line it stopped up to 22 chars early and
    kept a call the old guard dropped, and that call could push the render to a
    later pass and cost every excerpt (#4682 review). The refill measures with
    the real line.
    """
    return len(
        f"(_dropped_for_size: {dropped} tool calls dropped, oldest "
        f"first but keeping any that carries a harness excerpt, "
        f"to keep tool calls under "
        f"{_TOOL_CALLS_MAX_CHARS} chars, "
        f"not counting live calls' args, a refused writer's "
        f"omitted args, or harness excerpts)\n"
    )


def _size_guard_fits(
    tool_calls: list[dict[str, Any]],
    keep: list[bool],
    cited: list[bool],
    *,
    as_before: bool = False,
) -> bool:
    """Whether the measured view of the calls `keep` marks is within budget.

    `as_before` measures it with the pre-#4682 marker's length, for the drop
    pass (see `_pre_4682_marker_len`)."""
    measured = len(_render_kept_calls(tool_calls, keep, cited, _live_args_omitted))
    dropped = keep.count(False)
    if as_before and dropped:
        dropped_cited = sum(1 for kept, c in zip(keep, cited) if c and not kept)
        measured += _pre_4682_marker_len(dropped) - len(
            _dropped_for_size_marker(dropped, dropped_cited)
        )
    return measured <= _TOOL_CALLS_MAX_CHARS


def _size_guard_drop_loop(
    tool_calls: list[dict[str, Any]], cited: list[bool]
) -> list[bool]:
    """The size guard's drop pass: the same victim rule and stop as before
    #4682, measured with the old marker's length, so it keeps exactly the calls
    the old guard kept wherever `cited` agrees (`cited` now follows the render).
    Returns the kept mask."""
    keep = [True] * len(tool_calls)
    while keep.count(True) > 1 and not _size_guard_fits(tool_calls, keep, cited, as_before=True):
        kept = [i for i, k in enumerate(keep) if k]
        # Oldest first, but a call that carries an excerpt goes last: in
        # locality-guide v6 `k9d` the guard dropped the church-records page
        # every excerpt came from, and the judge saw neither head nor excerpt.
        # Writes get no place in this order (#4682 case 5): putting them ahead
        # of a cited call dropped ut_locality_guide_029's call #4, the only
        # Pulaski County locality_survey, to keep writes #7-12, and the judge
        # would have read a Pulaski guide with no Pulaski source. The refill
        # pass in `_size_guard_keep` brings writes back when there is room.
        victim = next((i for i in kept if not cited[i]), kept[0])
        keep[victim] = False
    return keep


def _render_passes() -> tuple[tuple[Callable[[Any], Any], bool], ...]:
    """The render passes, in order: (live-args strategy, with excerpts).

    A function, not a module constant: `judge_render`'s walk follows a call
    and the names a reached function reads, but not the names inside a
    module-level value, so a tuple constant here left `_live_args_as_is` and
    `_live_args_string_capped` outside the render hash.
    """
    return (
        (_live_args_as_is, True),
        (_live_args_string_capped, True),
        (_live_args_string_capped, False),
    )


def _render_pass(
    tool_calls: list[dict[str, Any]],
    keep: list[bool],
    cited: list[bool],
    needles: tuple[str, ...],
) -> int:
    """Index of the first render pass whose output is within
    _TOOL_CALLS_HARD_MAX_CHARS; len(_render_passes()) means the measured view."""
    passes = _render_passes()
    for n, (live_args, with_excerpts) in enumerate(passes):
        excerpt_needles = needles if with_excerpts else ()
        rendered = _render_kept_calls(tool_calls, keep, cited, live_args, excerpt_needles)
        if len(rendered) <= _TOOL_CALLS_HARD_MAX_CHARS:
            return n
    return len(passes)


def _size_guard_keep(
    tool_calls: list[dict[str, Any]],
    cited: list[bool],
    needles: tuple[str, ...],
) -> list[bool]:
    """The calls the size guard keeps: the drop pass, then the refill pass.

    The refill re-adds dropped calls newest first, each only if the measured
    view, its marker recounted, still fits AND the render stays on the pass the
    drop pass's calls render at. The measured view stands a live call's args in
    by a short marker, so a re-added write can cost ~250 chars there and 100K in
    the real render, pushing it to a later pass: every excerpt lost, or another
    write cut to the string cap. Holding the pass means refill never costs the
    judge anything it saw before. It only adds, so every call the drop pass
    keeps is kept. The drop pass takes every uncited call before a cited one,
    the agent's writes among them; in ut_locality_guide_q4m it dropped all four
    research_append calls although dropping the 44.6K survey alone left room
    for them.
    """
    keep = _size_guard_drop_loop(tool_calls, cited)
    if all(keep):
        return keep
    held = _render_pass(tool_calls, keep, cited, needles)
    for i in range(len(keep) - 1, -1, -1):
        if keep[i]:
            continue
        keep[i] = True
        if not (
            _size_guard_fits(tool_calls, keep, cited)
            and _render_pass(tool_calls, keep, cited, needles) <= held
        ):
            keep[i] = False
    return keep


def _render_tool_calls_with_size_guard(
    tool_calls: list[dict[str, Any]], needles: tuple[str, ...] = ()
) -> str:
    """Render the tool_calls slot with a total-size cap.

    The drop budget is measured on a view in which each live call's args are
    replaced by `_live_args_omitted`: while that view exceeds
    _TOOL_CALLS_MAX_CHARS, drop the oldest call that carries no excerpt (the
    oldest call once every remaining one carries one). Then add dropped calls
    back, newest first, each only if the view still fits, and prepend a marker
    that counts the calls still dropped and the ones among them that carried an
    excerpt. The drop pass measures with the pre-#4682 marker's length, so it
    keeps exactly what the guard kept before; a call is added back only if the
    real render stays on the same pass (listed below) as the drop pass's
    calls, so the refill never costs the judge an excerpt or a whole write it
    saw before. The kept calls are then rendered
    with their real args. If that
    render exceeds _TOOL_CALLS_HARD_MAX_CHARS, live args are rendered with
    their strings cut to the per-string cap, and if it still does, as in the
    measured view. Worst case (single call still too large), keep one call and
    accept the overage: the newest that carries an excerpt if any does, else
    the newest.

    `needles` (from `_citation_needles`) adds excerpts to every cut string that
    hides one. Like live args, excerpts are left out of the measured view, so
    they never cost an earlier call its place; they are rendered in every pass
    after it, and a final pass without them precedes the measured view.
    """
    if not tool_calls:
        return "(none)"

    cited = [_carries_excerpt(c.get("response"), needles) for c in tool_calls]
    keep = _size_guard_keep(tool_calls, cited, needles)
    for live_args, with_excerpts in _render_passes():
        excerpt_needles = needles if with_excerpts else ()
        rendered = _render_kept_calls(tool_calls, keep, cited, live_args, excerpt_needles)
        if len(rendered) <= _TOOL_CALLS_HARD_MAX_CHARS:
            return rendered
    return _render_kept_calls(tool_calls, keep, cited, _live_args_omitted)


def _grading_tool_for_rubric(rubric: Rubric) -> dict[str, Any]:
    """Build the submit_grading tool schema for one grading call.

    Constrains `name` to this rubric's known set — base dimensions union
    this skill's rubric dimension names — via a JSON-schema `enum`. This
    is UNENFORCED steering, not a guarantee: tool_use input is not
    validated against its schema without strict mode (see the comment on
    `_GRADING_DIM_KEYS` above), so the model can still emit a name outside
    the enum — Haiku draws do, routinely (#1361). It reduces how often
    that happens; the drop-with-warning behavior in `_extract_dimensions`
    is what actually guarantees a clean, schema-safe result.
    """
    valid_names = sorted(set(_REQUIRED_BASE_DIMENSIONS) | rubric.dimension_names())
    tool = copy.deepcopy(GRADING_TOOL)
    tool["input_schema"]["properties"]["dimensions"]["items"]["properties"]["name"] = {
        "type": "string",
        "enum": valid_names,
    }
    return tool


def grade(
    *,
    rubric: Rubric,
    judge_context: list[str],
    scenario_readme: str,
    user_message: str,
    skills_invoked: list[str],
    text_response: str,
    file_changes_summary: str,
    tool_calls: list[dict[str, Any]],
    auth: AuthConfig,
    model: str = DEFAULT_JUDGE_MODEL,
    before_state: str = "(none)",
    validator_failures: list[str] | None = None,
    harness_observations: list[str] | None = None,
    state_observations: list[str] | None = None,
) -> JudgeOutput:
    """Run the judge and return structured dimensions + cost.

    `scenario_readme` carries the scenario's judge-brief.md, never its README
    outside a forced README arm (`harness/scenario_brief.py`, issue #2478).
    """
    prefix, suffix = render_prompt_parts(
        rubric=rubric,
        judge_context=judge_context,
        scenario_readme=scenario_readme,
        user_message=user_message,
        skills_invoked=skills_invoked,
        text_response=text_response,
        file_changes_summary=file_changes_summary,
        tool_calls=tool_calls,
        before_state=before_state,
        validator_failures=validator_failures,
        harness_observations=harness_observations,
        state_observations=state_observations,
    )

    client = _make_client(auth)
    grading_tool = _grading_tool_for_rubric(rubric)

    # Judge output is non-deterministic: the model occasionally emits a
    # malformed submit_grading call (dimensions not a list, >1 tool_use, or a
    # null on a non-nullable base dimension). Those are transient — a fresh
    # sample almost always parses — so re-sample the create+extract a few times
    # before giving up rather than failing the whole test on one bad draw.
    # (A max_tokens clip is NOT transient: re-sampling won't help, so surface
    # it immediately so the operator bumps the cap.)
    #
    # Only the first attempt is pinned to JUDGE_TEMPERATURE. Re-samples
    # deliberately fall back to default sampling: at temperature=0 a retry
    # re-decodes the identical prompt to the identical malformed output, so
    # pinning every attempt would collapse this recovery loop into three copies
    # of one bad draw. Pinned when it can be, sampled when it has to be.
    last_parse_error: JudgeError | None = None
    for attempt in range(3):
        response = _create_message_with_retry(
            client=client,
            model=model,
            prefix=prefix,
            suffix=suffix,
            grading_tool=grading_tool,
            temperature=JUDGE_TEMPERATURE if attempt == 0 else None,
        )
        if response.stop_reason == "max_tokens":
            raise JudgeError(
                "judge response hit max_tokens — tool_use input was clipped. "
                "Bump max_tokens (currently 4096) or shorten rubric/criteria."
            )
        try:
            dimensions, extraction_warnings = _extract_dimensions(
                response, rubric, tool_calls=tool_calls
            )
            break
        except JudgeError as e:
            last_parse_error = e
            continue
    else:
        raise last_parse_error  # exhausted re-samples on malformed judge output

    cost = _compute_cost(response, model)
    usage = response.usage
    # Prefer the response's own model id over the requested model string:
    # Anthropic normalises aliases (e.g. "claude-haiku-4-5" → the dated id),
    # and the stamped value should reflect what actually ran. Falls back to
    # the requested model when the response omits it (older SDKs).
    actual_model = getattr(response, "model", None) or model
    return JudgeOutput(
        dimensions=dimensions,
        warnings=extraction_warnings,
        cost_usd=cost,
        input_tokens=getattr(usage, "input_tokens", 0) or 0,
        cached_input_tokens=(
            getattr(usage, "cache_read_input_tokens", 0) or 0
        ),
        output_tokens=getattr(usage, "output_tokens", 0) or 0,
        prompt_hash=judge_prompt_hash(),
        model=actual_model,
    )


def _create_message_with_retry(
    *, client, model, prefix, suffix, grading_tool, temperature=None, _attempts=15
):
    """Call Anthropic with retry-with-backoff on transient errors.

    Wraps client.messages.create so a 529 overload or rate-limit response
    doesn't abort one test out of the suite. Returns the response on
    success; raises JudgeError after _attempts exhausted with the last
    error captured. The waits (2, 4, 8, 16, 30 s) span about a minute: a
    connection that drops for longer than the old 1 + 2 s fails the test
    ungraded, which costs a full paid re-run of the suite.

    Splits the prompt into a cacheable prefix (rubric, stable per skill)
    and a varying suffix (per-test content). cache_control: ephemeral on
    the prefix lets the second+ test in a batched skill run hit the
    Anthropic prompt cache (spec §11 targets 50%+ at N=1).

    `grading_tool` is the per-rubric submit_grading schema from
    `_grading_tool_for_rubric` — required, not defaulted to the module-level
    `GRADING_TOOL`, so a caller can't silently grade against the wrong
    rubric's enum steering.

    `temperature=None` omits the parameter entirely rather than sending the
    API's default value — the caller asks for default sampling without this
    module having to hardcode what that default currently is.

    A set `temperature` goes out in the body on API version 2023-06-01. SDK 2.x
    sends 2026-10-21, which answers any sampling parameter with a 400, and drops
    `temperature` from `create()`'s signature; the migration guide's remedy for a
    request that relies on a non-default value is to keep it on 2023-06-01.
    """
    import time as _time

    sampling_kwargs: dict[str, Any] = {}
    if temperature is not None:
        sampling_kwargs["extra_body"] = {"temperature": temperature}
        sampling_kwargs["extra_headers"] = {"anthropic-version": LEGACY_SAMPLING_API_VERSION}

    import sys

    delay = 2.0
    last_error: Exception | None = None
    for attempt in range(_attempts):
        started = _time.monotonic()
        try:
            return client.messages.create(
                model=model,
                max_tokens=4096,
                tools=[grading_tool],
                tool_choice={"type": "tool", "name": "submit_grading"},
                messages=[
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "text",
                                "text": prefix,
                                "cache_control": {"type": "ephemeral"},
                            },
                            {"type": "text", "text": suffix},
                        ],
                    }
                ],
                **sampling_kwargs,
            )
        except (anthropic.APIStatusError, anthropic.APIConnectionError) as e:
            last_error = e
            # Retry on 529 overload, 429 rate limit, or any connection
            # error. Other status codes (4xx auth/invalid) won't be fixed
            # by retrying — fail fast.
            status = getattr(e, "status_code", None)
            if status not in (429, 529) and not isinstance(
                e, anthropic.APIConnectionError
            ):
                raise JudgeError(f"judge API call failed: {e}") from e
            # Retries were silent, so a suite that spent half an hour in them
            # looked hung (issue #4054's regrade).
            # The SDK's "Connection error." hides why; name the cause.
            cause = e.__cause__ or e.__context__
            print(
                f"judge: attempt {attempt + 1}/{_attempts} failed after "
                f"{_time.monotonic() - started:.0f}s: {type(e).__name__}: {e}"
                + (f" (cause: {type(cause).__name__}: {cause})" if cause else ""),
                file=sys.stderr,
            )
            if attempt + 1 >= _attempts:
                break
            _time.sleep(delay)
            delay = min(delay * 2, 30.0)

    raise JudgeError(
        f"judge API call failed after {_attempts} attempts: {last_error}"
    )


def _make_client(auth: AuthConfig) -> anthropic.Anthropic:
    """Build the Anthropic SDK client.

    The judge always uses an API key — the Anthropic SDK has no
    subscription path. `auth.api_key` is set by `resolve_auth` whenever
    a key is available (regardless of skill_runner_mode); if it's None,
    the operator never configured one and the judge can't run.
    """
    if auth.api_key:
        return anthropic.Anthropic(api_key=auth.api_key, timeout=JUDGE_TIMEOUT, max_retries=0)
    import os
    if os.environ.get("ANTHROPIC_API_KEY"):
        # Defensive — should be picked up by resolve_auth, but if the env
        # changed since the AuthConfig was built, use what's there.
        return anthropic.Anthropic(timeout=JUDGE_TIMEOUT, max_retries=0)
    raise JudgeError(
        "The judge requires an Anthropic API key. Subscription auth "
        "alone is not enough for the judge layer. Set ANTHROPIC_API_KEY "
        "in eval/.env or in your shell."
    )


def _extract_dimensions(
    response, rubric: Rubric, *, tool_calls: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Parse and validate the judge's submit_grading tool_use.

    `rubric` supplies the authoritative set of valid `source: "rubric"`
    dimension names for this skill (#1361) — every call site already holds
    one (`grade()` takes it as a parameter), so this is a threading change,
    not new plumbing. `tool_calls` is the run's MCP call list, threaded the
    same way for the Tool Arguments N/A rule below (#1406).

    `tool_calls` is deliberately a REQUIRED keyword argument with no
    default. A default of `[]` would read as "this run made zero MCP tool
    calls" at every call site that had not been updated — silently firing
    the N/A coercion across the whole corpus, including the replay test
    that exists to measure it.

    Returns `(dimensions, warnings)`. Two different failure shapes here,
    by design (#1361):

    - **Structural garbage still raises JudgeError**, entering grade()'s
      3-attempt resample loop: a `source` outside {"base","rubric"}, or a
      non-string `name`. Both are unrecoverable downstream — a drifted
      `source` sails past every check below untouched and then fails
      run-log-schema validation at flush time (judge_dimension.source is
      `enum: ["base","rubric"]`, and judge_results is
      additionalProperties:false — docs/specs/schemas/run-log.schema.json),
      crashing the *entire* run log, not just this test; a non-string
      `name` would raise a bare (non-JudgeError) TypeError when hashed
      below, which escapes the resample loop entirely. Neither has been
      observed in the committed run-log corpus (see
      test_corpus_replay_never_raises_on_committed_run_logs) — this is a
      defensive floor, not a fix for something that fires in practice.
    - **An unknown rubric name or a repeated (source, name) pair is
      dropped, not raised.** A first cut of this fix raised JudgeError for
      both (#1361's literal AC1/AC3), and replaying it against every
      committed run log's real judge output showed why that is wrong: the
      judge re-types rubric headings from raw markdown and routinely
      truncates or re-cases them (e.g. `## Score discipline (advisory)` ->
      "Score discipline"), and on a handful of tests invents one every
      single run because the rubric has no matching heading at all. Since
      `_compute_outcome` fails a positive test outright whenever the judge
      layer never produced dimensions (`judge_skipped=True`), and the
      resample loop can't rescue a *prompt-correlated* mistake (attempt 0
      is temperature-pinned and the model repeats its own mistake),
      raising here would convert correct skill output into a recorded
      `fail`. Measured against the committed run-log corpus, resolving
      each run's rubric.md snapshot to the text actually in force at run
      time (a sha256 digest snapshot is resolved against git history, not
      assumed to match today's on-disk file): one test drops on every
      historical draw (research-plan's FAN-pivot test,
      ut_research_plan_007, 5/5) and 21 more drop on at least one draw (22
      tests total; see test_corpus_replay_never_raises_on_committed_run_logs).
      Dropping the offending entry and recording why in the returned warnings list
      (surfaced by the caller as `output.warnings` — see grade()) keeps
      the run gradable on its real dimensions while still surfacing the
      judge's naming failure for a human to read, rather than either
      silently accepting it (the pre-#1361 defect) or silently failing
      the skill for it (what a hard raise would do here).
    """
    tool_uses = [b for b in response.content if getattr(b, "type", None) == "tool_use"]
    if len(tool_uses) != 1:
        raise JudgeError(
            f"expected exactly one submit_grading tool_use; got {len(tool_uses)}"
        )
    tu = tool_uses[0]
    if tu.name != "submit_grading":
        raise JudgeError(f"unexpected tool_use name: {tu.name}")
    dims = tu.input.get("dimensions", [])
    if not isinstance(dims, list):
        raise JudgeError(
            f"submit_grading.dimensions is not a list "
            f"(got {type(dims).__name__}): {str(dims)[:300]}"
        )

    # Project each dimension to the known field set. The grading-tool schema
    # is additionalProperties:False, but that is NOT enforced on tool_use
    # input without strict mode, so a model can emit extra fields — Sonnet 5
    # adds an `index` key to array items. The run-log schema
    # (additionalProperties:False on dimensions) then rejects the whole run
    # log, crashing the entire suite at flush time. Keep only the fields we
    # consume and persist so the judge is robust to any model's extras.
    dims = [
        {k: v for k, v in d.items() if k in _GRADING_DIM_KEYS}
        for d in dims
        if isinstance(d, dict)
    ]

    # Coerce string null markers to None — the model occasionally returns "N/A"
    # or "null" as a string despite the tool schema specifying {type: null}.
    _NULL_STRINGS = {"null", "n/a", "N/A", "na", "NA"}
    for d in dims:
        if isinstance(d.get("score"), str) and d["score"] in _NULL_STRINGS:
            d["score"] = None

    # Structural garbage: raise, don't drop-with-warning. See the
    # docstring's "Structural garbage still raises" note. Checked before
    # the duplicate pass below builds a (source, name) tuple key, so a
    # non-string name can't reach a hashing operation as a bare TypeError.
    for d in dims:
        source = d.get("source")
        if source not in ("base", "rubric"):
            raise JudgeError(
                f"judge emitted a dimension with invalid source {source!r}; "
                f"must be 'base' or 'rubric'"
            )
        name = d.get("name")
        if not isinstance(name, str):
            raise JudgeError(
                f"judge emitted a dimension with a non-string name {name!r} "
                f"(source={source!r})"
            )

    # Drop a duplicate (source, name) pair beyond its first occurrence,
    # recording a warning rather than failing the run (#1361). Keeping the
    # first occurrence and dropping the rest keeps the annotation join key
    # `(test_id, dimension_source, dimension_name)` unique without
    # discarding the whole run. Historically the paired scores always
    # agreed, but nothing guarantees that, so this no longer trusts
    # agreement — it always drops the repeat.
    warnings: list[dict[str, Any]] = []
    seen_dim_keys: set[tuple[str, str]] = set()
    deduped: list[dict[str, Any]] = []
    for d in dims:
        dim_key = (d["source"], d["name"])
        if dim_key in seen_dim_keys:
            warnings.append({
                "kind": "dropped_duplicate_dimension",
                "advisory": (
                    f"judge emitted dimension source={d['source']!r} "
                    f"name={d['name']!r} more than once in this run; kept "
                    "the first occurrence and dropped this one"
                ),
                "source": d["source"],
                "name": d["name"],
                # The dropped draw's own score/rationale, not the survivor's
                # — otherwise a dropped fail (score 1) or partial (score 2)
                # vanishes from judge_dimensions with no trace, and
                # orchestrator._compute_outcome's `scores = [d["score"] for
                # d in judge_dimensions]` can silently flip the outcome
                # (fail/partial -> a more lenient one) since the dropped
                # entry no longer contributes to that list (#1361 review).
                # `.get()`, not `[...]`: a dimension missing "score" or
                # "rationale" entirely is a separate, pre-existing gap this
                # warning must not crash on while recording it.
                "score": d.get("score"),
                "rationale": d.get("rationale"),
            })
            continue
        seen_dim_keys.add(dim_key)
        deduped.append(d)
    dims = deduped

    # Drop a source:"rubric" dimension name that isn't in the parsed
    # rubric.md, recording a warning rather than failing the run (#1361).
    # Invented names, a rubric sub-heading misread as a dimension, and a
    # truncated/re-cased variant of a real name (e.g. "Assertion Atomicity"
    # vs the real "Assertion atomicity") all land here. The comparison is
    # exact-string / case-sensitive by design and the name is never
    # normalized to its nearest real match — silently coercing it would
    # hide a judge that isn't following the rubric verbatim, which is
    # itself worth knowing even though it's no longer fatal.
    # `_grading_tool_for_rubric` narrows the model's tool-schema `name`
    # enum toward the valid set, but that's unenforced steering (tool_use
    # input isn't schema-validated without strict mode) — this drop is the
    # actual guarantee.
    # The same drop for an invented `source: "base"` name. The rubric pass
    # below only inspects source=="rubric", and the required-base check
    # further down only verifies the three ARE PRESENT — it never rejects a
    # fourth. So a judge that emits {"source": "base", "name":
    # "Thoroughness", "score": 1} sails through, and that 1 reaches
    # _compute_outcome's fail gate.
    #
    # This has never happened: across the committed corpus's 5418
    # base-sourced dimensions, zero carry a name outside the required three.
    # It is a floor, not a fix for something observed — added because the
    # asymmetry is not defensible once noticed, and because the invented-name
    # guarantee this module advertises was only ever true of rubric names.
    kept_base: list[dict[str, Any]] = []
    for d in dims:
        if d["source"] == "base" and d["name"] not in _REQUIRED_BASE_DIMENSIONS:
            warnings.append({
                "kind": "dropped_unknown_base_dimension",
                "advisory": (
                    f"judge emitted base dimension {d['name']!r}, which is not "
                    f"one of the required base dimensions; dropped it. Valid "
                    f"base dimensions: {sorted(_REQUIRED_BASE_DIMENSIONS)}"
                ),
                "name": d["name"],
                "valid_names": sorted(_REQUIRED_BASE_DIMENSIONS),
                "score": d.get("score"),
                "rationale": d.get("rationale"),
            })
            continue
        kept_base.append(d)
    dims = kept_base

    valid_rubric_names = rubric.dimension_names()
    kept: list[dict[str, Any]] = []
    for d in dims:
        if d["source"] == "rubric" and d["name"] not in valid_rubric_names:
            warnings.append({
                "kind": "dropped_unknown_rubric_dimension",
                "advisory": (
                    f"judge emitted rubric dimension {d['name']!r}, not "
                    f"found in the {rubric.skill!r} rubric; dropped it. "
                    f"Valid rubric dimensions: {sorted(valid_rubric_names)}"
                ),
                "name": d["name"],
                "valid_names": sorted(valid_rubric_names),
                # See the duplicate-warning dict above: preserve the
                # dropped draw's own score/rationale so a dropped fail/
                # partial can't silently disappear from the outcome
                # computation with no trace (#1361 review).
                "score": d.get("score"),
                "rationale": d.get("rationale"),
            })
            continue
        kept.append(d)
    dims = kept

    # Enforce the Tool Arguments N/A rule instead of asking for it (#1406).
    #
    # judge/prompt.md states it as an instruction: "the test made zero MCP
    # tool calls. Report `score: null`." The caller already knows the
    # answer — `grade()` takes `tool_calls` and renders it into the very
    # prompt that asks the question — so a run that made no MCP calls has
    # no arguments to grade and `null` is the only truthful value. The
    # judge ignores the rule some fraction of the time: measured over the
    # 43 search-records run logs that were ever in main's own tree, 4
    # entries scored an integer with zero tool calls (`ut_search_records_003`
    # in v1_2026-08-01_13-11-14 and v1_2026-08-06_01-03-04, `_005` in
    # v1_2026-06-23_07-06-12 and v1_2026-07-23_08-43-26).
    #
    # Coerce with a warning, never raise — the shape #1361 settled on. A
    # raise enters grade()'s 3-attempt resample loop, attempt 0 is
    # temperature-pinned so the model repeats a prompt-correlated mistake,
    # and a judge that never produces dimensions sets judge_skipped=True,
    # which _compute_outcome turns into a hard `fail`. Coerce rather than
    # drop, because annotations key on (test_id, dimension_source,
    # dimension_name) and dropping the entry would fork that join key.
    #
    # KNOWN CONSEQUENCE, deliberate: _compute_outcome has two `1 in scores`
    # gates — orchestrator.py's positive-test gate, and the out-of-scope
    # negative gate for `correct_skill: []` tests, where the judge's base
    # dimensions are the only outcome signal. Coercing a 1 to null on
    # either shape turns a recorded `fail` into `pass`. That is intended:
    # a Tool Arguments score on a run with no tool calls grades something
    # that does not exist, and "the skill did work it should not have" or
    # "a required action never happened" belong on Correctness/Completeness
    # per prompt.md's negative-test and Correctness sections.
    #
    # It applies to a 2 as well as a 1, so it can also turn `partial` into
    # `pass` via _compute_outcome's `if 2 in scores` gate. Same reasoning,
    # same intent — there is nothing to deduct for on a run with no tool
    # calls, at any band. Pinned by
    # test_na_rule_coercion_flips_a_positive_test_outcome,
    # test_na_rule_coercion_flips_a_positive_test_from_partial and
    # test_na_rule_coercion_flips_an_out_of_scope_negative_outcome.
    if not tool_calls:
        for d in dims:
            if (
                d.get("source") == "base"
                and d.get("name") == "Tool Arguments"
                and d.get("score") is not None
            ):
                warnings.append({
                    "kind": "coerced_tool_arguments_to_na",
                    "advisory": (
                        f"judge scored Tool Arguments {d['score']!r} on a run "
                        f"that made zero MCP tool calls; coerced to null per "
                        f"the N/A rule in judge/prompt.md"
                    ),
                    "name": d["name"],
                    # The score the judge tried to emit, and its reasoning —
                    # preserved for the same reason #1361 preserves a dropped
                    # dimension's: a silently-vanished 1 or 2 is exactly what
                    # makes this class of defect untrendable.
                    "score": d.get("score"),
                    "rationale": d.get("rationale"),
                })
                # Rewrite the rationale too, following
                # orchestrator.apply_deterministic_deference — the established
                # pattern here for overriding a judge score after the fact.
                # A null score sitting next to a rationale still arguing about
                # specific tool arguments reads as a harness bug to whoever
                # opens the run log, and the CRUD UI never surfaces
                # output.warnings, so the annotator correcting this dimension
                # would otherwise see only the stale text.
                orig = d.get("rationale") or ""
                d["rationale"] = (
                    f"[coerced-to-na] the run made zero MCP tool calls, so "
                    f"Tool Arguments is N/A; the judge's {d['score']!r} was "
                    f"coerced to null. Original judge rationale: {orig}"
                )
                d["score"] = None

    # Enforce per-base-dimension null policy. The grading-tool schema
    # accepts null on every score; that flexibility exists for Tool
    # Arguments. We reject null on Correctness/Completeness here so the
    # judge can't silently skip a substantive base dimension. The
    # rubric-name-drop pass above never touches a base dimension (it only
    # inspects source=="rubric"), but a duplicate base dimension IS a drop
    # candidate in the dedup pass, and that changes behavior relative to
    # main: main's base_by_name dict comprehension (below) silently kept
    # whichever duplicate came LAST; the dedup pass above now keeps the
    # FIRST and drops the rest with a warning instead. Deliberate, pinned
    # by test_extract_dimensions_drops_duplicate_base_dimension — not an
    # oversight, and not a no-op relative to pre-#1361 behavior.
    base_by_name = {
        d.get("name"): d for d in dims if d.get("source") == "base"
    }
    for name in _REQUIRED_BASE_DIMENSIONS:
        d = base_by_name.get(name)
        if d is None:
            raise JudgeError(f"judge omitted required base dimension: {name}")
        if d.get("score") is None and name not in _NULLABLE_BASE_DIMENSIONS:
            raise JudgeError(
                f"base dimension '{name}' returned null score; only "
                f"{_NULLABLE_BASE_DIMENSIONS} may be null (N/A)"
            )
    return dims, warnings


def _compute_cost(response, model: str) -> float:
    pricing = JUDGE_PRICING.get(model)
    if not pricing:
        # Unknown model — warn once per model so the operator can update
        # JUDGE_PRICING. Fall back to the conservative default rather than
        # zero so suite totals don't silently understate cost.
        import sys
        if model not in _warned_about_pricing:
            _warned_about_pricing.add(model)
            print(
                f"WARNING: judge model {model!r} is not in JUDGE_PRICING; "
                f"falling back to conservative default rates. Cost figures "
                f"are approximate. Add {model!r} to harness/judge.py "
                f"JUDGE_PRICING to make them exact.",
                file=sys.stderr,
            )
        pricing = _FALLBACK_PRICING
    usage = response.usage
    inp = getattr(usage, "input_tokens", 0) or 0
    cached = getattr(usage, "cache_read_input_tokens", 0) or 0
    out = getattr(usage, "output_tokens", 0) or 0
    # `input_tokens` and `cache_read_input_tokens` are DISJOINT in the API's
    # accounting — `input_tokens` already excludes cache reads, so the two are
    # summed, never subtracted. Subtracting `cached` here double-counted the
    # discount and drove the fresh-input term negative on any warm cache; when
    # the output term could not cover it the total went negative, tripping
    # `judge_cost_usd`'s `minimum: 0` and killing the run mid-suite.
    #
    # Every term is now a non-negative count times a non-negative rate, so the
    # result cannot be negative and needs no clamp — a clamp would have hidden
    # the ~19% under-count rather than fixing it.
    return (
        inp * pricing["input"] / 1_000_000
        + cached * pricing["cached_input"] / 1_000_000
        + out * pricing["output"] / 1_000_000
    )
