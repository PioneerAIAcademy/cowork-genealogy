"""Lite e2e runs (docs/specs/e2e-test-spec.md §17).

Asks an autonomous fixture's research question, with the subject's FamilySearch ID,
of Opus holding only the genealogy server's tools: no plugin, no project, an empty
workspace, one turn. Grades the final reply against the fixture's expected findings
and writes the run to ``eval/runlogs/e2e-lite/<slug>/``.

    uv run python -m e2e.run_lite --test kenneth-quass-parents --dry-run
    uv run python -m e2e.run_lite --test kenneth-quass-parents --deny wiki_search,wiki_read

``--dry-run`` builds the run and prints what it would send, then stops: no session, no
model call, no cost. A real run is live and billed.

A runner of its own, not a path in ``orchestrator.py`` (lead, 2026-12-01): it imports
the orchestrator's fixture loading and result helpers and adds no branch to it.

Exit codes: 0 every run graded; 1 a run ended ungraded (no reply, judge failed);
2 a run never happened (the server or the tool surface failed at session start, or
every call to an allowed tool failed).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    HookMatcher,
    ResultMessage,
    SystemMessage,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)

from e2e import judge as judge_module
from e2e import provenance
from e2e.env import load_env_file, stage_openrouter_key
from e2e.lite import (
    BUILTIN_BACKSTOP,
    DEFAULT_LITE_MODEL,
    DEFAULT_LITE_RUNLOGS,
    DENIAL_REASON,
    LITE_SCHEMA_VERSION,
    MCP_PREFIX,
    bare_tool_name,
    denied_tools,
    every_usable_call_failed,
    final_reply,
    lite_log_paths,
    lite_prompt,
    off_surface_tools,
    parse_deny,
    real_pid,
    unknown_tools,
)
from e2e.mcp_health import classify_server_status, genealogy_mcp_config, should_abort_at_init
from e2e.orchestrator import (
    DEFAULT_MCP_SERVER_ENTRY,
    REPO_ROOT,
    Fixture,
    _accumulate_usage,
    _fallback_usage,
    _summarize_tool_response,
    apply_tool_result,
    is_fixture_blocked_tool,
    is_turn_cap_error,
    load_fixture,
    merge_whole_run_usage,
    message_thread,
)
from e2e.result import timestamp_slug
from harness.auth import env_for_sdk, resolve_auth
from harness.sdk_query import close_query, open_query

DEFAULT_FIXTURES = REPO_ROOT / "eval" / "tests" / "e2e"

#: A run that never happened: nothing to grade or keep.
NEVER_HAPPENED = frozenset({"mcp_unavailable", "lite_tool_surface"})

#: Messages read after the tool-call cap fires, waiting for the turn's ResultMessage
#: (the run's cost); past this the run ends without it.
_CAP_DRAIN_MESSAGES = 20


def build_lite_options(
    *,
    workspace: Path,
    mcp_server_entry: Path,
    model: str,
    effort: str | None,
    max_turns: int,
    max_budget_usd: float | None,
    pretool_hook: Any = None,
) -> ClaudeAgentOptions:
    """The SDK options of a lite run (spec §17.3), one builder for the run and the dry run.

    ``setting_sources=[]`` loads nothing from the empty workspace; ``tools=[]`` drops
    every built-in tool and ``disallowed_tools`` names them again; tool search is off,
    so the server's schemas load up front. The genealogy server is the one every run
    spawns, and once it serves only the lite list that is all the model sees.
    ``max_budget_usd`` is the CLI's own spend cap. ``effort`` passes through; ``None``
    is the CLI's own default, not the plugin's main-thread setting. The only hook is the
    run's PreToolUse hook: no relay, routing or sources note.
    """
    return ClaudeAgentOptions(
        cwd=str(workspace),
        setting_sources=[],
        tools=[],
        mcp_servers=genealogy_mcp_config(mcp_server_entry),
        strict_mcp_config=True,
        allowed_tools=["mcp__genealogy"],
        disallowed_tools=list(BUILTIN_BACKSTOP),
        permission_mode="dontAsk",
        env=env_for_sdk(resolve_auth(), tool_search=False),
        model=model,
        effort=effort,
        max_turns=max_turns,
        max_budget_usd=max_budget_usd,
        max_buffer_size=96 * 1024 * 1024,
        hooks=(
            {"PreToolUse": [HookMatcher(matcher=None, hooks=[pretool_hook])]}
            if pretool_hook is not None
            else {}
        ),
    )


def _deny(reason: str) -> dict[str, Any]:
    return {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    }


async def run_lite_turn(
    *,
    fixture: Fixture,
    prompt: str,
    workspace: Path,
    mcp_server_entry: Path = DEFAULT_MCP_SERVER_ENTRY,
    agent_model: str = DEFAULT_LITE_MODEL,
    effort: str | None = None,
    max_budget_usd: float | None = None,
    denied: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Ask the run's one question and return its record: ``tool_calls`` (the shape
    every e2e log uses), ``narration``, ``usage``, ``aborted_reason``, ``error``,
    ``blocked_tree_reads``, ``blocked_context_calls``. One turn, no resume, no nudges."""
    tool_calls: list[dict[str, Any]] = []
    narration: list[dict[str, Any]] = []
    pending: dict[str, dict[str, Any]] = {}
    blocked_tree_reads: list[dict[str, Any]] = []
    blocked_context_calls: list[dict[str, Any]] = []
    usage: dict[str, Any] = {}
    streamed: dict[str, dict[str, int]] = {}
    state: dict[str, Any] = {"aborted": None, "error": None, "calls": 0, "drained": 0}
    denied_set = frozenset(denied)

    async def pretool(input_data, _tool_use_id, _ctx):
        tool_name = input_data.get("tool_name", "")
        tool_input = dict(input_data.get("tool_input") or {})
        bare = bare_tool_name(tool_name)
        if not tool_name.startswith(MCP_PREFIX):
            blocked_context_calls.append({"tool": tool_name, "args": tool_input, "blocked_by": "lite_surface"})
            return _deny(f"{tool_name} is not available in this run.")
        blocked_by = None
        reason = None
        if bare in denied_set:
            blocked_by, reason = "lite", f"{bare} is disabled in this benchmark run: it {DENIAL_REASON}."
        elif is_fixture_blocked_tool(tool_name, fixture.blocked_tools):
            blocked_by, reason = "fixture", (
                f"{bare} is disabled for this benchmark fixture: its ground truth derives "
                "from a source this tool can surface directly. Recover the answer through records."
            )
        if reason is not None:
            blocked_tree_reads.append({"tool": bare, "args": tool_input, "blocked_by": blocked_by})
            narration.append({"tool_calls_before": len(tool_calls), "kind": "blocked", "text": f"`{bare}` denied — {reason}"})
            return _deny(reason)
        state["calls"] += 1
        if state["calls"] > fixture.caps.tool_calls:
            out = _deny(f"tool_calls cap ({fixture.caps.tool_calls}) exceeded")
            out["continue_"] = False
            out["stopReason"] = "max_tool_calls"
            return out
        return {}

    options = build_lite_options(
        workspace=workspace,
        mcp_server_entry=mcp_server_entry,
        model=agent_model,
        effort=effort,
        max_turns=fixture.caps.max_turns,
        max_budget_usd=max_budget_usd,
        pretool_hook=pretool,
    )

    async def consume(stream) -> None:
        async for message in stream:
            if isinstance(message, SystemMessage) and message.subtype == "init":
                data = message.data or {}
                extras = off_surface_tools(data.get("tools"))
                if extras:
                    state["aborted"] = "lite_tool_surface"
                    state["error"] = "the session offered tools outside the genealogy server: " + ", ".join(extras)
                    return
                health = classify_server_status(data.get("mcp_servers"))
                if should_abort_at_init(health, mcp_call_count=state["calls"]):
                    state["aborted"] = "mcp_unavailable"
                    state["error"] = "the genealogy MCP server was unavailable at session start"
                    return
            elif isinstance(message, AssistantMessage):
                # Kept for a run no ResultMessage closes (a cap or the clock):
                # its tokens are then all the usage the run has.
                _accumulate_usage(streamed, message)
                thread = message_thread(message)
                for block in message.content:
                    if isinstance(block, TextBlock):
                        narration.append({
                            "tool_calls_before": len(tool_calls),
                            "kind": "assistant",
                            "thread": thread,
                            "text": block.text,
                        })
                    elif isinstance(block, ToolUseBlock):
                        entry = {"tool": block.name, "args": dict(block.input or {}), "response_summary": None, "thread": thread}
                        tool_calls.append(entry)
                        pending[block.id] = entry
            elif isinstance(message, UserMessage) and isinstance(message.content, list):
                for block in message.content:
                    if isinstance(block, ToolResultBlock):
                        entry = pending.pop(block.tool_use_id, None)
                        summary = _summarize_tool_response(block.content, tool_name=entry["tool"] if entry else None)
                        if entry is not None:
                            apply_tool_result(entry, block, summary)
            elif isinstance(message, ResultMessage):
                usage.update({
                    "duration_ms": message.duration_ms,
                    "duration_api_ms": message.duration_api_ms,
                    "num_turns": message.num_turns,
                    "is_error": message.is_error,
                    "stop_reason": message.stop_reason,
                    "total_cost_usd": message.total_cost_usd,
                    "usage": message.usage,
                    "result_subtype": getattr(message, "subtype", None),
                    "terminal_reason": getattr(message, "terminal_reason", None),
                })
                if isinstance(getattr(message, "model_usage", None), dict):
                    usage["model_usage"] = message.model_usage
                if message.is_error and state["aborted"] is None:
                    subtype = getattr(message, "subtype", None)
                    errors = "; ".join(getattr(message, "errors", None) or [])
                    detail = message.result or errors or message.stop_reason or ""
                    if subtype == "error_max_budget_usd":
                        state["aborted"], state["error"] = "cost_cap", errors or "reached max_budget_usd"
                    elif (
                        subtype == "error_max_turns"
                        or getattr(message, "terminal_reason", None) == "max_turns"
                        or is_turn_cap_error(detail)
                    ):
                        state["aborted"], state["error"] = "max_turns", str(detail)
                    else:
                        state["aborted"], state["error"] = "error", str(detail)
                if state["aborted"] is None and message.stop_reason == "max_turns":
                    state["aborted"] = "max_turns"
                return
            if state["calls"] > fixture.caps.tool_calls and state["aborted"] is None:
                # The hook's `continue_: False` ends the turn; drain to its
                # ResultMessage (for the run's cost and tokens), within a bound.
                state["aborted"] = "max_tool_calls"
                state["error"] = f"tool_calls cap ({fixture.caps.tool_calls}) exceeded"
            if state["aborted"] == "max_tool_calls":
                state["drained"] += 1
                if state["drained"] > _CAP_DRAIN_MESSAGES:
                    return

    started = time.monotonic()
    stream = open_query(prompt=prompt, options=options)
    try:
        await asyncio.wait_for(consume(stream), timeout=fixture.caps.wall_clock_seconds)
    except asyncio.TimeoutError:
        state["aborted"] = state["aborted"] or "timeout"
        state["error"] = state["error"] or f"wall-clock cap ({fixture.caps.wall_clock_seconds}s) reached"
    except Exception as e:  # noqa: BLE001 - recorded, so the run is kept and labelled
        detail = f"{type(e).__name__}: {e}"
        if getattr(e, "subtype", None) == "error_max_budget_usd" or state["aborted"] == "cost_cap":
            state["aborted"] = "cost_cap"
            state["error"] = state["error"] or detail
        elif getattr(e, "subtype", None) == "error_max_turns" or is_turn_cap_error(detail):
            # The CLI exits non-zero after a turn-cap result and the SDK raises
            # for it; that names the stop, so it overrides a plain "error".
            if state["aborted"] in (None, "error"):
                state["aborted"], state["error"] = "max_turns", detail
        else:
            state["aborted"] = state["aborted"] or "error"
            state["error"] = state["error"] or detail
    finally:
        consume_ended = time.monotonic()
        await close_query(stream)
    result_message_seen = "num_turns" in usage
    if not result_message_seen:
        # No ResultMessage: a cap, the clock or an error cut the stream. Use what
        # the stream itself reported, as the orchestrator does.
        usage.update(_fallback_usage(streamed, int((consume_ended - started) * 1000)))
    # Which block this is: merge_whole_run_usage prices only a ResultMessage's.
    usage["usage_source"] = "result_message" if result_message_seen else "streamed_fallback"
    usage["wall_clock_seconds"] = round(consume_ended - started, 1)
    whole, whole_cost = merge_whole_run_usage(usage, [])
    usage["whole_run_usage"] = whole
    usage["whole_run_cost_usd_estimated"] = whole_cost
    return {
        "prompt": prompt,
        "tool_calls": tool_calls,
        "narration": narration,
        "usage": usage,
        "aborted_reason": state["aborted"],
        "error": state["error"],
        "blocked_tree_reads": blocked_tree_reads,
        "blocked_context_calls": blocked_context_calls,
    }


def fixture_pid(fixture_dir: Path) -> str | None:
    """The fixture's real ``source_pid``, or None for a placeholder."""
    raw = json.loads((fixture_dir / "fixture.json").read_text(encoding="utf-8"))
    return real_pid(raw.get("source_pid"))


def dry_run_report(
    fixture: Fixture,
    prompt: str,
    *,
    workspace: Path,
    mcp_server_entry: Path,
    agent_model: str,
    effort: str | None,
    max_budget_usd: float | None,
    denied: tuple[str, ...],
) -> dict[str, Any]:
    """What a real run would send, from the same builder. The environment is not
    printed: it can carry the operator's API key; only the tool-search switch is."""

    async def _stand_in_hook(_input, _id, _ctx):  # the run's own hook is built in run_lite_turn
        return {}

    options = build_lite_options(
        workspace=workspace,
        mcp_server_entry=mcp_server_entry,
        model=agent_model,
        effort=effort,
        max_turns=fixture.caps.max_turns,
        max_budget_usd=max_budget_usd,
        pretool_hook=_stand_in_hook,
    )
    return {
        "test_id": fixture.id,
        "model": options.model,
        "effort": options.effort,
        "builtin_tools": options.tools,
        "setting_sources": options.setting_sources,
        "permission_mode": options.permission_mode,
        "allowed_tools": list(options.allowed_tools),
        "disallowed_tools": list(options.disallowed_tools),
        "denied_tools": list(denied),
        "tool_search": (options.env or {}).get("ENABLE_TOOL_SEARCH"),
        "max_turns": options.max_turns,
        "max_budget_usd": options.max_budget_usd,
        "tool_call_cap": fixture.caps.tool_calls,
        "wall_clock_cap_seconds": fixture.caps.wall_clock_seconds,
        "hooks": sorted((options.hooks or {}).keys()),
        "workspace": sorted(p.name for p in workspace.iterdir()),
        "prompt": prompt,
    }


async def run_one(
    fixture_dir: Path,
    *,
    runlog_root: Path,
    mcp_server_entry: Path,
    agent_model: str,
    effort: str | None,
    max_budget_usd: float | None,
    judge_model: str | None,
    deny: tuple[str, ...] = (),
) -> tuple[Path, str | None]:
    """Run, grade and write one fixture. Returns (log path, aborted_reason when ungraded)."""
    fixture = load_fixture(fixture_dir)
    pid = fixture_pid(fixture_dir)
    prompt = lite_prompt(fixture.researcher_question, pid)
    denied = denied_tools(deny)
    with tempfile.TemporaryDirectory(prefix=f"e2e-lite-{fixture.id}-", ignore_cleanup_errors=True) as tmp:
        workspace = Path(tmp) / "workspace"
        workspace.mkdir()
        record = await run_lite_turn(
            fixture=fixture,
            prompt=prompt,
            workspace=workspace,
            mcp_server_entry=mcp_server_entry,
            agent_model=agent_model,
            effort=effort,
            max_budget_usd=max_budget_usd,
            denied=denied,
        )

    aborted = record["aborted_reason"]
    if aborted in NEVER_HAPPENED:
        raise RuntimeError(record.get("error") or aborted)
    # A call the fixture's own blocked_tools refused is a denial, not a failure.
    if every_usable_call_failed(record["tool_calls"], denied + tuple(fixture.blocked_tools)):
        raise RuntimeError("every call to an allowed tool failed; nothing to grade")

    reply = final_reply(record["narration"], len(record["tool_calls"]))
    used_judge_model = judge_model or fixture.judge_model
    graded: dict[str, Any] | None = None
    judge_error: str | None = None
    if reply is None:
        judge_error = "no final reply to grade"
    else:
        try:
            graded = judge_module.run_reply_judge(
                research_question=fixture.researcher_question,
                expected_findings=fixture.expected_findings,
                final_reply=reply,
                model=used_judge_model,
            )
        except Exception as e:  # noqa: BLE001 - recorded, and the run is kept ungraded
            judge_error = f"{type(e).__name__}: {e}"

    paths = lite_log_paths(runlog_root, fixture.id, timestamp_slug())
    paths["log"].parent.mkdir(parents=True, exist_ok=True)
    log = {
        "mode": "lite",
        "lite_schema_version": LITE_SCHEMA_VERSION,
        "test_id": fixture.id,
        "engine_commit": provenance.git_sha(REPO_ROOT),
        "agent_model": agent_model,
        "effort_level": effort,
        "max_budget_usd": max_budget_usd,
        "denied_tools": list(denied),
        "prompt": prompt,
        "subject_pid": pid,
        "final_reply": reply,
        "judge": graded,
        "judge_model": used_judge_model,
        "judge_error": judge_error,
        **record,
    }
    paths["log"].write_text(json.dumps(log, indent=2, ensure_ascii=False, default=str) + "\n", encoding="utf-8")
    # No reply, no reply file: an empty one would hand a grader nothing to grade,
    # and the bundle's missing-file check is what refuses such a run.
    if reply is not None:
        paths["reply"].write_text(reply + "\n", encoding="utf-8")
    return paths["log"], aborted if graded is None else None


def fixture_dirs(root: Path, tests: list[str]) -> list[Path]:
    out = []
    for t in tests:
        d = root / t
        if not (d / "fixture.json").is_file():
            raise SystemExit(f"no fixture at {d}")
        out.append(d)
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--test", nargs="+", required=True, help="fixture slug(s) under eval/tests/e2e/")
    parser.add_argument("--fixtures-root", type=Path, default=DEFAULT_FIXTURES)
    parser.add_argument("--runlog-root", type=Path, default=DEFAULT_LITE_RUNLOGS)
    parser.add_argument("--agent-model", default=DEFAULT_LITE_MODEL)
    parser.add_argument("--effort-level", default=None)
    parser.add_argument("--max-budget-usd", type=float, default=None,
                        help="the CLI's spend cap for the run; defaults to the fixture's max_cost_usd")
    parser.add_argument("--deny", default="",
                        help="bare tool names to refuse on top of the answer-hiding set, comma-separated")
    parser.add_argument("--mcp-server-entry", type=Path, default=DEFAULT_MCP_SERVER_ENTRY)
    parser.add_argument("--dry-run", action="store_true",
                        help="print what each run would send and stop; no session, no cost")
    args = parser.parse_args(argv)

    try:
        deny = parse_deny(args.deny)
    except ValueError as e:
        parser.error(str(e))
    if unknown := unknown_tools(deny):
        parser.error(f"DENY names tools the genealogy server does not serve: {', '.join(unknown)}")
    dirs = fixture_dirs(args.fixtures_root, args.test)

    if args.dry_run:
        for d in dirs:
            fixture = load_fixture(d)
            with tempfile.TemporaryDirectory(prefix="e2e-lite-dry-", ignore_cleanup_errors=True) as tmp:
                ws = Path(tmp) / "workspace"
                ws.mkdir()
                report = dry_run_report(
                    fixture,
                    lite_prompt(fixture.researcher_question, fixture_pid(d)),
                    workspace=ws,
                    mcp_server_entry=args.mcp_server_entry,
                    agent_model=args.agent_model,
                    effort=args.effort_level,
                    max_budget_usd=(args.max_budget_usd if args.max_budget_usd is not None else fixture.caps.max_cost_usd),
                    denied=denied_tools(deny),
                )
            print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0

    load_env_file()
    stage_openrouter_key()
    worst = 0
    for d in dirs:
        fixture = load_fixture(d)
        budget = args.max_budget_usd if args.max_budget_usd is not None else fixture.caps.max_cost_usd
        try:
            path, _ = asyncio.run(run_one(
                d,
                runlog_root=args.runlog_root,
                mcp_server_entry=args.mcp_server_entry,
                agent_model=args.agent_model,
                effort=args.effort_level,
                max_budget_usd=budget,
                judge_model=None,
                deny=deny,
            ))
        except RuntimeError as e:
            print(f"{d.name}: never happened: {e}", file=sys.stderr)
            worst = 2
            continue
        log = json.loads(path.read_text(encoding="utf-8"))
        usage = log.get("usage") or {}
        status = "graded" if log.get("judge") else f"UNGRADED ({log.get('judge_error')})"
        print(
            f"{d.name}: {status}; {len(log.get('tool_calls') or [])} tool calls, "
            f"{usage.get('duration_ms')} ms, cost {usage.get('total_cost_usd')}; log {path}"
        )
        if log.get("judge") is None:
            worst = max(worst, 1)
    return worst


if __name__ == "__main__":
    sys.exit(main())
