"""Latency-breakdown analyzer for e2e runs — the Phase 0 measurement tool.

The e2e roadmap's Phase 0 asks one question before any behaviour tuning is
sized: **of a run's wall-clock, how much is the model generating (thinking +
text + tool-use decisions — i.e. time inside the Anthropic API) versus tools
executing versus local orchestration?** The answer decides which levers matter
(fewer turns / less output per turn vs. faster tools).

The raw material is already captured by the orchestrator and persisted into the
committed result JSON (see e2e/result.py):

  - ``usage.duration_ms``      — the SDK's own total wall-clock for the agent loop
    (the last query's only, on a multi-query run, or on a step-mode run the sum of
    its turns: ``exclusion_reason``)
  - ``usage.duration_api_ms``  — cumulative time awaiting the model API
  - ``usage.num_turns``        — assistant turns
  - ``usage.usage.output_tokens`` (and input / cache counters)
  - ``usage.timeline``         — ``[[elapsed_s, kind, tool_names, wall_ts, message_id], ...]`` per SDK
                                 message, kind ∈ {assistant, tool_result, system:*,
                                 result}. ``tool_names`` (added 2026-07-26) is the
                                 list of ``_timeline_tool_label``-formatted names
                                 for any tool call in that message — a Skill call
                                 is labeled ``"Skill:<skill-name>"`` rather than
                                 the bare "Skill", so a run's Skill-phase
                                 boundaries are readable directly off the
                                 timeline. Runs from before that date have 2-element
                                 rows (no ``tool_names``); ``--by-skill`` degrades
                                 to "no data" rather than crashing on those.
  - ``tool_calls[].elapsed_s`` / ``result_elapsed_s`` — when a call was made and
                                 when its result arrived, on the timeline's clock
                                 (#4950). Absent on older runs, on a call whose
                                 result never came, and on a background subagent's
                                 backfilled calls; each absence is "no data".

This module is pure analysis on top of that — it adds **no** instrumentation to
a run. ``analyze_result`` is a pure function (unit-tested without a live run);
the CLI locates committed runs and prints a per-run block + a comparison table.

CLI (from eval/harness/):
  uv run python -m e2e.latency_report --test kenneth-quass-death
  uv run python -m e2e.latency_report --all
  uv run python -m e2e.latency_report --all --markdown > table.md
  uv run python -m e2e.latency_report --test kenneth-quass-death --by-skill
  uv run python -m e2e.latency_report path/to/run-<ts>.json [more.json ...]

Two independent decompositions are reported so they corroborate:
  1. usage-based  — duration_api_ms / duration_ms  (SDK-internal; left out for a
     multi-query run, whose two figures cover different spans)
  2. timeline-based — inter-message gaps split two ways by the *later* message's
     kind: gaps ending at ``tool_result`` are tool-execution; everything else
     (``assistant`` + ``system:*``) is non-tool (model generation, plus any
     stall/resume idle — not separable within one session). Wall-clock beyond the
     timeline span is flagged separately as stall/idle.

A third, optional decomposition — ``--by-skill`` — segments the run into
per-Skill-invocation phases (e.g. how long ``person-evidence`` vs.
``proof-conclusion`` ran) using the ``tool_names`` tags above. This used to
require the raw SDK ``session.jsonl`` (gitignored, and only reliably present
by accident — this is why the 2026-07-26 batching investigation could
instrument exactly one run end-to-end);
now every run committed after the tags were added carries what's needed, from
any contributor's normal PR, with no extra step.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from e2e.result import axes_from_runlog, result_message_covers_last_query_only
from e2e.runlog_selection import (
    E2E_RUNLOGS,
    add_since_arg,
    branch_scope_note,
    describe_window,
    filter_since,
    is_result_json as _is_result_json,
)


def _bare_tool_name(tool: str) -> str:
    """`mcp__genealogy__record_search` -> `record_search`; passthrough otherwise."""
    return tool.split("__")[-1] if tool else tool


@dataclass
class LatencyBreakdown:
    """Decision-grade latency summary for one e2e run."""

    test_id: str
    verdict: str
    stop_reason: str
    source_file: str | None = None

    # Totals (seconds). wall_clock_s prefers the harness active clock
    # (monotonic minus detected sleep, spec §6 "Clocks"); duration_s is the SDK's
    # own total. They differ by orchestration overhead outside the SDK loop, and
    # on Windows by detected standby too: duration_s (the SDK's figure, or the
    # monotonic `streamed_fallback` duration_ms) can include Modern Standby.
    wall_clock_s: float = 0.0
    # Sleep the harness heartbeat counted (Windows Modern Standby). The
    # timeline's offsets are raw monotonic, so they still include it: compare a
    # timeline figure against `timeline_clock_s`, never against `wall_clock_s`.
    counted_sleep_s: float = 0.0
    duration_s: float = 0.0
    api_s: float = 0.0

    # The headline: fraction of the SDK's own total spent awaiting the model.
    # Uses duration_api_ms / duration_ms — both SDK-internal, so internally
    # consistent regardless of harness-side overhead.
    api_pct: float | None = None

    num_turns: int | None = None
    n_tool_calls: int = 0

    # Token counters (from usage.usage).
    output_tokens: int | None = None
    input_tokens: int | None = None
    cache_read_input_tokens: int | None = None
    cache_creation_input_tokens: int | None = None
    output_tokens_per_turn: float | None = None

    total_cost_usd: float | None = None

    # Bare-tool-name -> count, most-common first (as a list of pairs so it is
    # JSON/round-trip friendly).
    tool_counts: list[tuple[str, int]] = field(default_factory=list)

    # Timeline-derived decomposition (None when the run predates the timeline).
    #
    # Only `tool_result`-terminated gaps are reliably tool-execution time. The
    # rest ("non-tool") is model generation PLUS any stall/resume idle — the two
    # are indistinguishable inside a single session, so we do not split them
    # here (an earlier 3-bucket model/overhead split mis-scored interim
    # `system:status` messages emitted mid-generation as "overhead"). What is
    # robust and decision-relevant is: tool time is tiny; everything else is not
    # reclaimable by faster/batched tools.
    timeline_present: bool = False
    timeline_span_s: float | None = None
    tool_time_s: float | None = None
    non_tool_time_s: float | None = None
    tool_time_pct: float | None = None
    # Wall-clock outside the timeline span (stalls/resumes/judge/setup). Large
    # only for runs that stalled + resumed; idle, not model or tool work.
    stall_s: float | None = None
    # Slowest single generation gaps (gaps ending at an assistant message):
    # [(elapsed_s_at_end, gap_s), ...], longest first — the longest single
    # model deliberations.
    slowest_gen_gaps: list[tuple[float, float]] = field(default_factory=list)

    # Per-Skill-invocation phases (--by-skill), from the timeline's tool_names
    # tags (see _skill_phase_breakdown). Empty for a run committed before the
    # tags existed, or a run with no Skill tool-use at all — never an error.
    skill_phases: list[dict[str, Any]] = field(default_factory=list)

    # Per-call times from `tool_calls[].elapsed_s` / `result_elapsed_s`.
    # `call_times_present` is False for a run committed before the stamps.
    call_times_present: bool = False
    # [(bare tool name, elapsed_s at the call, duration_s), ...], longest first.
    slowest_calls: list[tuple[str, float, float]] = field(default_factory=list)

    @property
    def timeline_clock_s(self) -> float:
        """The run on the timeline's own clock: active time plus counted sleep."""
        return self.wall_clock_s + self.counted_sleep_s


def _timeline_decomposition(timeline: list[list[Any]]) -> dict[str, Any]:
    """Split inter-message wall-clock gaps into tool-execution vs everything-else.

    A gap ending at a ``tool_result`` message is a tool executing between the
    preceding tool-use and its result — the one bucket the timeline measures
    cleanly. Every other gap (ending at ``assistant`` or ``system:*``) is the
    model generating or, on a stalled run, idle resume time; those are not
    separable from a single session's timeline and are lumped as "non-tool".
    Gaps ending at an ``assistant`` message are additionally surfaced as the
    longest single model deliberations.
    """
    tool = non_tool = 0.0
    gen_gaps: list[tuple[float, float]] = []
    prev_t: float | None = None
    first_t: float | None = None
    last_t: float | None = None
    for entry in timeline:
        # entry is [elapsed_seconds, kind]
        t = float(entry[0])
        kind = str(entry[1])
        if first_t is None:
            first_t = t
        last_t = t
        if prev_t is not None:
            gap = t - prev_t
            if gap < 0:
                gap = 0.0
            if kind == "tool_result":
                tool += gap
            else:
                non_tool += gap
                if kind == "assistant":
                    gen_gaps.append((round(t, 1), round(gap, 1)))
        prev_t = t
    span = (last_t - first_t) if (first_t is not None and last_t is not None) else 0.0
    total = tool + non_tool
    gen_gaps.sort(key=lambda p: p[1], reverse=True)
    return {
        "timeline_span_s": round(span, 1),
        "tool_time_s": round(tool, 1),
        "non_tool_time_s": round(non_tool, 1),
        "tool_time_pct": (tool / total) if total > 0 else None,
        "slowest_gen_gaps": gen_gaps[:5],
    }


def _skill_phase_breakdown(timeline: list[list[Any]]) -> list[dict[str, Any]]:
    """Segment a run into per-Skill-invocation phases using the timeline's
    ``tool_names`` tags (orchestrator.py's ``_timeline_tool_label``).

    A ``"Skill:<name>"`` tag marks a context switch, not a call-and-return —
    the skill's actual work happens in the turns that follow, until the next
    Skill invocation (or the run's end). So a phase's span is
    [this Skill tag's elapsed_s, the NEXT Skill tag's elapsed_s (or the
    timeline's last point)], not the gap to its own tool_result.

    Runs committed before the tags existed have 2-element timeline rows (or
    a 3rd element that's always ``[]``) and no ``"Skill:"``-prefixed names
    anywhere — this returns ``[]`` for those, never raises. A run with a
    tagged timeline but genuinely no Skill tool-use (crashed before routing)
    also returns ``[]``.

    Only a ``Skill`` call opens a phase. A paired agent the orchestrator spawns
    directly (the sanctioned route for any routing-table cell spelled
    ``@plugin:<name>``) emits no ``Skill:`` tag, so its
    time folds into the preceding phase, or, before the first ``Skill:`` tag,
    into no phase at all. Deliberate: tagging spawns would change the run-log
    timeline shape for this one report.
    """
    boundaries: list[tuple[float, str]] = []
    last_t = 0.0
    for entry in timeline:
        t = float(entry[0])
        last_t = t
        names = entry[2] if len(entry) > 2 else []
        if not isinstance(names, list):
            continue
        for name in names:
            if isinstance(name, str) and name.startswith("Skill:"):
                boundaries.append((t, name[len("Skill:"):]))
    if not boundaries:
        return []
    phases: list[dict[str, Any]] = []
    for i, (start, skill) in enumerate(boundaries):
        end = boundaries[i + 1][0] if i + 1 < len(boundaries) else last_t
        phases.append(
            {
                "skill": skill,
                "start_s": round(start, 1),
                "end_s": round(end, 1),
                "duration_s": round(max(0.0, end - start), 1),
            }
        )
    return phases


def _is_seconds(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _slowest_calls(tool_calls: list[Any], limit: int = 5) -> list[tuple[str, float, float]]:
    """The longest calls, from their own stamps: each call's result time minus
    its call time. A call missing either stamp, or whose difference is negative,
    is no data and is skipped."""
    timed: list[tuple[str, float, float]] = []
    for call in tool_calls:
        if not isinstance(call, dict):
            continue
        start, end = call.get("elapsed_s"), call.get("result_elapsed_s")
        if not (_is_seconds(start) and _is_seconds(end)) or end < start:
            continue
        timed.append(
            (_bare_tool_name(str(call.get("tool", ""))), float(start), round(end - start, 1))
        )
    timed.sort(key=lambda c: c[2], reverse=True)
    return timed[:limit]


def analyze_result(result: dict[str, Any], source_file: str | None = None) -> LatencyBreakdown:
    """Derive a LatencyBreakdown from a parsed e2e result dict (pure)."""
    usage = result.get("usage") or {}
    inner = usage.get("usage") if isinstance(usage.get("usage"), dict) else {}

    duration_ms = usage.get("duration_ms")
    duration_api_ms = usage.get("duration_api_ms")
    duration_s = (duration_ms / 1000.0) if duration_ms else 0.0
    api_s = (duration_api_ms / 1000.0) if duration_api_ms else 0.0
    wall_clock_s = usage.get("wall_clock_seconds") or duration_s
    counted_sleep_s = usage.get("counted_sleep_seconds") or 0.0
    api_pct = (
        (duration_api_ms / duration_ms)
        if (duration_api_ms and duration_ms)
        else None
    )

    num_turns = usage.get("num_turns")
    output_tokens = inner.get("output_tokens")
    out_per_turn = (
        (output_tokens / num_turns) if (output_tokens and num_turns) else None
    )

    tool_calls = result.get("tool_calls") or []
    counts = Counter(_bare_tool_name(c.get("tool", "")) for c in tool_calls)

    # Through the shim, so a pre-#972 log whose top-level `verdict` was
    # overwritten by a guardrail bypass still shows its real genealogical
    # verdict here. `compliance` rides along so a non-compliant run is not
    # silently indistinguishable from a clean one in the table.
    verdict, compliance, _outcome = axes_from_runlog(result)

    bd = LatencyBreakdown(
        test_id=result.get("test_id", "?"),
        verdict=verdict if compliance != "fail" else f"{verdict}/noncompliant",
        stop_reason=result.get("stop_reason", "?"),
        source_file=source_file,
        wall_clock_s=round(float(wall_clock_s), 1),
        counted_sleep_s=round(float(counted_sleep_s), 1),
        duration_s=round(duration_s, 1),
        api_s=round(api_s, 1),
        api_pct=api_pct,
        num_turns=num_turns,
        n_tool_calls=len(tool_calls),
        output_tokens=output_tokens,
        input_tokens=inner.get("input_tokens"),
        cache_read_input_tokens=inner.get("cache_read_input_tokens"),
        cache_creation_input_tokens=inner.get("cache_creation_input_tokens"),
        output_tokens_per_turn=(round(out_per_turn, 1) if out_per_turn else None),
        total_cost_usd=usage.get("total_cost_usd"),
        tool_counts=counts.most_common(),
        call_times_present=any(
            isinstance(c, dict) and _is_seconds(c.get("elapsed_s")) for c in tool_calls
        ),
        slowest_calls=_slowest_calls(tool_calls),
    )

    timeline = usage.get("timeline")
    if isinstance(timeline, list) and timeline:
        bd.timeline_present = True
        d = _timeline_decomposition(timeline)
        bd.timeline_span_s = d["timeline_span_s"]
        bd.tool_time_s = d["tool_time_s"]
        bd.non_tool_time_s = d["non_tool_time_s"]
        bd.tool_time_pct = d["tool_time_pct"]
        bd.slowest_gen_gaps = d["slowest_gen_gaps"]
        # Wall-clock beyond the timeline span is stall/resume/judge idle.
        if bd.timeline_span_s is not None:
            bd.stall_s = round(max(0.0, bd.timeline_clock_s - bd.timeline_span_s), 1)
        bd.skill_phases = _skill_phase_breakdown(timeline)

    return bd


# --- Presentation -----------------------------------------------------------

def _fmt_pct(x: float | None) -> str:
    return f"{x * 100:.1f}%" if x is not None else "n/a"


def _fmt_min(seconds: float | None) -> str:
    return f"{seconds / 60:.1f}m" if seconds else "n/a"


def format_breakdown(bd: LatencyBreakdown) -> str:
    """A per-run human block."""
    lines = [
        f"=== {bd.test_id}  ({bd.verdict} / {bd.stop_reason}) ===",
        f"  wall-clock:      {_fmt_min(bd.wall_clock_s)}  ({bd.wall_clock_s:.0f}s)",
        f"  model API time:  {_fmt_min(bd.api_s)}  = {_fmt_pct(bd.api_pct)} of active SDK loop",
        f"  turns:           {bd.num_turns}     tool calls: {bd.n_tool_calls}",
        f"  output tokens:   {bd.output_tokens}   ({bd.output_tokens_per_turn}/turn)"
        if bd.output_tokens
        else "  output tokens:   n/a",
        f"  cache read:      {bd.cache_read_input_tokens}   cost: ${bd.total_cost_usd}",
    ]
    if bd.timeline_present:
        # tool execution is the only reclaimable-by-tooling bucket; everything
        # else is model generation (+ any stall idle).
        lines.append(
            f"  tool execution:  {_fmt_min(bd.tool_time_s)} "
            f"({_fmt_pct(bd.tool_time_pct)} of timeline)  <- reclaimable ceiling for faster/batched tools"
        )
        lines.append(
            f"  non-tool time:   {_fmt_min(bd.non_tool_time_s)}  (model generation across turns)"
        )
        if bd.counted_sleep_s:
            # Only the total is persisted, so where it landed is unknown: the
            # tool or non-tool gap it interrupted, or stall/idle if it ended the run.
            lines.append(
                f"  host sleep:      {_fmt_min(bd.counted_sleep_s)}  (Windows standby; already counted in tool, non-tool or stall/idle, and not model or tool work)"
            )
        if bd.stall_s and bd.stall_s > 60:
            lines.append(
                f"  stall/idle:      {_fmt_min(bd.stall_s)}  (outside timeline span — stall/resume/judge, not model or tool)"
            )
        if bd.slowest_gen_gaps:
            gaps = ", ".join(f"{g:.0f}s@{t:.0f}s" for t, g in bd.slowest_gen_gaps)
            lines.append(f"  slowest gen gaps: {gaps}")
    top = ", ".join(f"{n}:{k}" for n, k in bd.tool_counts[:8])
    lines.append(f"  top tools:       {top}")
    lines.append(format_call_times(bd))
    return "\n".join(lines)


def format_call_times(bd: LatencyBreakdown) -> str:
    """The slowest calls, or one line saying the run has no per-call times.

    Names no test id: under an exclusion line it follows the run's path, and
    the exclusion tests assert the id appears nowhere else."""
    if not bd.call_times_present:
        return "  per-call times:  none (run predates tool-call stamping)"
    if not bd.slowest_calls:
        return "  per-call times:  none (no call has both stamps)"
    calls = ", ".join(f"{name} {d:.1f}s@{t:.0f}s" for name, t, d in bd.slowest_calls)
    return f"  slowest calls:   {calls}"


def format_markdown_table(bds: list[LatencyBreakdown]) -> str:
    """A comparison table across runs (Markdown)."""
    header = (
        "| fixture | verdict | wall | model-API % | turns | out tok | tok/turn | cost |\n"
        "|---|---|---|---|---|---|---|---|"
    )
    rows = []
    for bd in bds:
        rows.append(
            f"| {bd.test_id} | {bd.verdict} | {_fmt_min(bd.wall_clock_s)} | "
            f"{_fmt_pct(bd.api_pct)} | {bd.num_turns} | {bd.output_tokens} | "
            f"{bd.output_tokens_per_turn} | ${bd.total_cost_usd:.2f} |"
            if bd.total_cost_usd is not None
            else f"| {bd.test_id} | {bd.verdict} | {_fmt_min(bd.wall_clock_s)} | "
            f"{_fmt_pct(bd.api_pct)} | {bd.num_turns} | {bd.output_tokens} | "
            f"{bd.output_tokens_per_turn} | n/a |"
        )
    return "\n".join([header, *rows])


def format_skill_phases(bd: LatencyBreakdown) -> str:
    """A per-run block: how long each Skill invocation ran, in order."""
    if not bd.skill_phases:
        return (
            f"=== {bd.test_id} — no skill-phase data "
            "(run predates timeline tool-name tagging, or made no Skill tool-use) ==="
        )
    lines = [
        f"=== {bd.test_id} — per-skill phase breakdown ===",
        "  (a directly spawned agent opens no phase: its time folds into the preceding Skill phase,"
        " or is in no phase before the first one)",
    ]
    if bd.counted_sleep_s:
        lines.append(
            f"  (shares are of wall-clock plus {_fmt_min(bd.counted_sleep_s)} host sleep, "
            "the clock phase times are measured on)"
        )
    for p in bd.skill_phases:
        share = (
            (p["duration_s"] / bd.timeline_clock_s * 100) if bd.timeline_clock_s else None
        )
        share_str = f"{share:.0f}%" if share is not None else "n/a"
        lines.append(
            f"  {p['skill']:<28} {_fmt_min(p['duration_s']):>7}  "
            f"({p['start_s']:.0f}s → {p['end_s']:.0f}s, {share_str} of wall-clock)"
        )
    return "\n".join(lines)



def step_turns(result: dict[str, Any]) -> list[dict[str, Any]]:
    """A step-mode run's per-turn rows, or [] for every other run.

    `usage.per_turn` is written by `turn_loop.accumulate_usage` (step mode,
    section F). Absent on every run before it and on every non-step run, which
    is the normal case rather than a defect, so callers say "no per-step data"
    rather than reporting zeroes.
    """
    usage = result.get("usage")
    rows = usage.get("per_turn") if isinstance(usage, dict) else None
    return [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []


def per_step_wait(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """p50 and p90 of `wall_ms`, grouped by the step each turn ran.

    The headline step mode is measured on is how long a researcher waits for ONE
    response, so this groups by step rather than averaging the run. A turn that
    ran no step is grouped under `(no step)` rather than dropped: it still cost
    the researcher the wait, and dropping it would make the run's turns and the
    table's counts disagree.

    Steps come back in the order the RUN first reached them, not alphabetically
    and not in the canonical pipeline order. Alphabetical scrambles a reader's
    expectation (`conclude` printed above `setup`). The canonical order is not read
    because a REPORT should describe the run it has rather than an ideal one --
    not because `step_boundary` is hard to reach: it is stdlib-only, and
    `harness/skill_runner.py` loads it without the SDK. First
    appearance also describes a run that revisited a step, which a fixed pipeline
    order would silently flatten.
    """
    by_step: dict[str, list[float]] = {}
    costs: dict[str, list[float]] = {}
    order: list[str] = []
    for row in rows:
        # A wrap-up turn runs SEVERAL steps -- dispose, link, settle, assess,
        # conclude -- so charging its whole wall time to the step it opened
        # with reports that step's p90 as the wrap-up's. `proto/steps.py`
        # keeps those turns out of the per-step figures for the same reason;
        # here they get their own row rather than being dropped, because the
        # researcher waited for it either way.
        step = ("(wrap-up)" if row.get("mode") == "wrapup"
                else (row.get("step") or "(no step)"))
        if step not in order:
            order.append(step)
        wall = row.get("wall_ms")
        if isinstance(wall, (int, float)) and not isinstance(wall, bool):
            by_step.setdefault(step, []).append(float(wall) / 1000.0)
        cost = row.get("total_cost_usd")
        if isinstance(cost, (int, float)) and not isinstance(cost, bool):
            costs.setdefault(step, []).append(float(cost))
    out: dict[str, dict[str, Any]] = {}
    for step in order:
        waits = by_step.get(step, [])
        spend = costs.get(step, [])
        out[step] = {
            "n": max(len(waits), len(spend)),
            "p50_s": _percentile(waits, 0.5),
            "p90_s": _percentile(waits, 0.9),
            "cost_usd": round(sum(spend), 4) if spend else None,
        }
    return out


def _percentile(values: list[float], q: float) -> float | None:
    """Nearest-rank, the same definition `proto/steps.py` uses on the prototype
    side, so an e2e figure and a prototype figure mean the same thing."""
    if not values:
        return None
    ordered = sorted(values)
    idx = max(0, min(len(ordered) - 1, round(q * (len(ordered) - 1))))
    return ordered[idx]


def format_per_step(bd_test_id: str, rows: list[dict[str, Any]]) -> str:
    """A per-run block: what each step cost the researcher in wait and in money."""
    if not rows:
        return (
            f"=== {bd_test_id} — no per-step data "
            "(not a step-mode run, or predates usage.per_turn) ==="
        )
    table = per_step_wait(rows)
    lines = [
        f"=== {bd_test_id} — per-step wait and spend ({len(rows)} turn(s)) ===",
        "  (wait is query-to-last-message for ONE turn -- there is no queue here, so",
        "   it is not the prototype's enqueue-to-close figure; a whole-run figure",
        "   cannot answer either question)",
        f"  {'step':<26}{'n':>4}{'p50':>9}{'p90':>9}{'$':>9}",
    ]
    for step, fig in table.items():
        p50 = f"{fig['p50_s']:.0f}s" if fig["p50_s"] is not None else "-"
        p90 = f"{fig['p90_s']:.0f}s" if fig["p90_s"] is not None else "-"
        cost = f"{fig['cost_usd']:.2f}" if fig["cost_usd"] is not None else "-"
        lines.append(f"  {step:<26}{fig['n']:>4}{p50:>9}{p90:>9}{cost:>9}")
    replies = [r.get("reply") for r in rows if r.get("reply")]
    if replies:
        counted = ", ".join(f"{k} x{v}" for k, v in Counter(replies).most_common())
        lines.append(f"  replies the host sent: {counted}")
    return "\n".join(lines)

# --- Run discovery + CLI ----------------------------------------------------

def latest_run_for(test_slug: str) -> Path | None:
    d = E2E_RUNLOGS / test_slug
    if not d.is_dir():
        return None
    runs = sorted(p for p in d.iterdir() if _is_result_json(p))
    return runs[-1] if runs else None


def all_latest_runs() -> list[Path]:
    if not E2E_RUNLOGS.is_dir():
        return []
    out = []
    for d in sorted(E2E_RUNLOGS.iterdir()):
        if d.is_dir():
            r = latest_run_for(d.name)
            if r:
                out.append(r)
    return out


def _load(path: Path) -> LatencyBreakdown:
    data = json.loads(path.read_text(encoding="utf-8"))
    return analyze_result(data, source_file=str(path))


#: Why an excluded run prints no figures (issue #3128).
MULTI_QUERY_NOTE = (
    "its usage, num_turns and duration_ms describe the last query only (on a step-mode run, the sum of its turns); its "
    "duration_api_ms and cost describe the last CLI process, which is the whole "
    "run unless it resumed after a stall"
)


def exclusion_reason(result: dict[str, Any]) -> str | None:
    """`"multi-query"` when this run's figures cover only its last query, else None.

    The whole-run summary and the Markdown table print `duration_ms`, API time,
    turns, tokens and cost. On such a run the ResultMessage's `duration_ms`,
    turns and tokens cover the last query only (on a step-mode run, the sum of its
    turns) and its API time and cost the
    last CLI process (`result_message_covers_last_query_only`), so the row mixes
    scopes. The per-skill phase breakdown reads the timeline and
    `wall_clock_seconds`, which are whole-run, so `--by-skill` does not consult
    this.
    """
    if result_message_covers_last_query_only(result.get("usage")):
        return "multi-query"
    return None


def format_exclusion(path: Path, reason: str) -> str:
    return f"  excluded ({reason}): {path}: {MULTI_QUERY_NOTE}."


def main(argv: list[str] | None = None) -> int:
    # The house pattern (`e2e/author.py`). A Windows console defaults to cp1252
    # and dies on the arrows and box glyphs this module prints; the team it is
    # written for is on Windows. Guarded by tests/unit/test_encoding_lint.py.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description="e2e latency breakdown (Phase 0).")
    ap.add_argument("files", nargs="*", help="explicit result JSON paths")
    ap.add_argument("--test", help="latest committed run for this fixture slug")
    ap.add_argument("--all", action="store_true", help="latest run per fixture")
    add_since_arg(ap)
    ap.add_argument("--markdown", action="store_true", help="emit a Markdown table")
    ap.add_argument(
        "--by-skill",
        action="store_true",
        help="per-skill wall-clock phase breakdown instead of the whole-run summary "
        "(needs a run committed after 2026-07-26's timeline tool-name tagging)",
    )
    ap.add_argument(
        "--by-step",
        action="store_true",
        help="per-step wait (p50/p90) and spend instead of the whole-run summary "
        "(step-mode runs only -- needs usage.per_turn)",
    )
    args = ap.parse_args(argv)

    paths: list[Path] = [Path(f) for f in args.files]
    if args.test:
        r = latest_run_for(args.test)
        if not r:
            print(f"No committed run found for '{args.test}'.", file=sys.stderr)
            print(branch_scope_note(), file=sys.stderr)
            return 1
        paths.append(r)
        # --all gets the caveat via describe_window() below; --test does not
        # go through that branch, so it must print it here or never see it.
        print(branch_scope_note())
    if args.all:
        # The window applies to --all only. An explicit path or --test is a
        # deliberate request for that run; the cutoff guards *aggregate* reads,
        # where a fixture nobody has re-run in months would otherwise be
        # averaged in as if it described current latency.
        latest = all_latest_runs()
        cutoff = args.since
        fresh = filter_since(latest, cutoff)
        print(describe_window(cutoff, n_runs=len(fresh), n_total=len(latest)))
        paths.extend(fresh)
    if not paths:
        print("Nothing to analyze. Pass files, --test <slug>, or --all.", file=sys.stderr)
        return 1

    if args.by_skill:
        for bd in [_load(p) for p in paths]:
            print(format_skill_phases(bd))
            print()
        return 0

    if args.by_step:
        # Reads the raw result rather than a `LatencyBreakdown`: `usage.per_turn`
        # is per-TURN and the breakdown is one row per run. It skips
        # `exclusion_reason` for the same reason `--by-skill` does -- that guard
        # is about the whole-run summary's fields, and these are not those.
        for path in paths:
            result = json.loads(path.read_text(encoding="utf-8"))
            print(format_per_step(result.get("test_id") or path.stem, step_turns(result)))
            print()
        return 0

    # Read each run's usage before `_load` builds its breakdown, so a run whose
    # figures cover only its last query, or on a step-mode run the sum of its turns,
    # is named rather than printed (#3128).
    kept: list[Path] = []
    excluded: list[tuple[Path, str]] = []
    for p in paths:
        reason = exclusion_reason(json.loads(p.read_text(encoding="utf-8")))
        if reason:
            excluded.append((p, reason))
        else:
            kept.append(p)
    bds = [_load(p) for p in kept]
    if args.markdown:
        print(format_markdown_table(bds))
        if excluded:
            print()  # a line right after a GFM table would read as another row
    else:
        for bd in bds:
            print(format_breakdown(bd))
            print()
    for p, reason in excluded:
        print(format_exclusion(p, reason))
        # Per-call stamps are on the whole-run timeline clock, so the reason
        # for the exclusion does not reach them (as with --by-skill).
        print(format_call_times(_load(p)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
