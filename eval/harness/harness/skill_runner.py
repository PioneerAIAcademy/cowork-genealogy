"""Per-test skill execution via the Claude Agent SDK.

This module wires the mock MCP server, allowed/disallowed tools, hooks, and
output collection. It does not run validators or the judge — that's the
orchestrator's job.

Honors the execution caps from unit-test-spec.md §15:
- max_turns: passed directly to ClaudeAgentOptions, enforced by the SDK.
- max_wall_clock_seconds: asyncio.wait_for around the query loop. On
  timeout, aborts the run with aborted_reason="max_wall_clock_seconds".
- max_tool_calls: counted in the PreToolUse hook. The hook denies the
  over-limit call and signals stop. The run aborts with reason
  "max_tool_calls".
- sdk_message_silence_seconds: asyncio.wait_for around each message, widened
  to SUBAGENT_TASK_SILENCE_SECONDS while a subagent task is open. On timeout,
  aborts with "sdk_stream_silence", which the orchestrator retries.
- max_input_tokens_per_turn: **post-hoc.** Checked on each AssistantMessage's
  `usage.input_tokens` after the turn returned. The offending turn has
  already been billed by the time we abort — this catches runaway context
  growth (a skill re-reading files until the window saturates) but does
  not prevent the over-budget call from happening. To pre-emptively cap,
  the SDK would need a pre-turn hook with token estimation; deferred.
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    HookMatcher,
    RateLimitEvent,
    ResultMessage,
    TERMINAL_TASK_STATUSES,
    SystemMessage,
    TaskNotificationMessage,
    TaskStartedMessage,
    TaskUpdatedMessage,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)

from harness.auth import AuthConfig, env_for_sdk
from harness.context_policy import (
    bare_tool_name,
    builtin_spawn_denial,
    main_thread_denial,
    relay_note_context,
    sources_note_hook,
    owned_section_denial,
    owner_denied,
    protected_file_denial,
    subagent_only_denial,
    subagent_only_violation,
)
from harness.delegation import foreground_rewrite, keeping_the_rewrite, without_plugin_prefix
from harness.main_thread import MAIN_THREAD
from harness.mock_mcp import create_mock_server
from harness.sdk_query import close_query, open_query
from harness.skill_stubs import (
    fill_stub_fields,
    stub_denial,
    stub_resume_denial,
    stub_return_output,
    stub_return_text,
    stub_spawn_rewrite,
)


_STEP_BOUNDARY = (
    Path(__file__).resolve().parents[3]
    / "packages" / "engine" / "old-stack-runtime" / "hooks" / "step_boundary.py"
)


def load_step_boundary():
    """The plugin's step boundary, loaded as a library -- the same file the worker and
    the e2e orchestrator load, so the three planes cannot drift apart. Mirrors how
    `context_policy.py` loads `guard_project_files.py`."""
    spec = importlib.util.spec_from_file_location("_genealogy_step_boundary", _STEP_BOUNDARY)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load the step boundary at {_STEP_BOUNDARY}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# v1 permissive allowlist + disallow-tool backstop (per the user's tightening).
# "Task" is allowed unconditionally (matching the e2e orchestrator's
# BASELINE_ALLOWED_TOOLS): plugin subagents are staged into every workspace
# and a skill delegates via `@plugin:<name>` only when its SKILL.md says to —
# the model doesn't spawn subagents unprompted, so no per-test flag is needed.
# "Agent" sits beside "Task" because the CLI emits `Agent`: across the committed
# unit corpus there are 383 `Agent` records and zero `Task`. Measured caveat, and
# the plan asserts no more than the measurement — all 141 `Agent` calls in the two
# paired suites carry no `agent_id` (main-thread spawns) under an allowlist that
# does NOT list `Agent`, so the main thread can already spawn one today and this
# entry is insurance, not a fix. Why it works is undetermined; do not claim one.
BASELINE_ALLOWED = [
    "Read", "Write", "Edit", "Glob", "Grep", "Skill", "Task", "Agent",
]
DISALLOWED_BACKSTOP = ["Bash", "WebFetch", "WebSearch", "NotebookEdit"]

DEFAULT_MODEL = MAIN_THREAD.model
DEFAULT_EFFORT = MAIN_THREAD.effort
DEFAULT_MAX_TURNS = 20
DEFAULT_MAX_WALL_CLOCK_SECONDS = 300
DEFAULT_MAX_TOOL_CALLS = 50
DEFAULT_MAX_INPUT_TOKENS_PER_TURN = 200_000
# Per-message silence watchdog: if no SDK message arrives within this
# window (AssistantMessage, ResultMessage, etc.), the upstream API has
# almost certainly stalled mid-generation. Aborts with
# `sdk_stream_silence`, which the orchestrator treats as a transient
# error and retries (vs. `max_wall_clock_seconds`, which is the
# deterministic outer ceiling).
#
# 60s was the original default; empirical analysis (2026-05-24) showed
# it killed legitimate runs where the model spends a long time on a
# single generation step. Two distinct slow-step modes were observed:
# (1) extended-thinking blocks lasting 100–160s during which the API
# emits SSE keepalives but no content events, and (2) large structured-
# JSON Write turns emitting ~15+ assertions in one AssistantMessage.
# 180s comfortably exceeds both observed durations while still bailing
# out ~1.7× faster than the 300s wall-clock cap. Tests whose record
# requires longer thinking should also bump `execution.max_wall_clock_
# seconds` (see eval/tests/unit/record-extraction/*.json).
DEFAULT_SDK_MESSAGE_SILENCE_SECONDS = 180

# The window while a subagent task is open (between its `task_started` and a
# terminal `task_notification` / `task_updated`). CLI 2.1.294 forwards a
# subagent's tool calls but nothing of a turn that makes none, so its final
# report streams no message at all until the task ends. Measured on
# ut_locality_guide_027 (#3251, 2026-10-23): last tool call at 80s, then 334s
# of silence for a 16,308-token final turn, against 7,485 tokens on 2.1.139.
# A test's own `sdk_message_silence_seconds` still applies when larger.
SUBAGENT_TASK_SILENCE_SECONDS = 600


# When the harness abandons a run mid-stream (wall-clock / silence abort or
# a routing short-circuit), the SDK tears down the CLI subprocess while it may
# still be mid-hook. The CLI's hook callback then tries a control-channel
# `sendRequest` on the already-closed stream, throws "Stream closed", and bun
# dumps a minified JS stack + code frame to the subprocess's stderr. It is pure
# teardown noise — the outcome is already recorded — but on any suite with
# aborts it floods the console (see the `record-extraction` run: four aborts,
# dozens of stack-trace lines). Registering a `stderr` callback is also the
# only way to intercept it at all: with `stderr=None` the SDK leaves the
# subprocess stderr attached to our own fd (subprocess_cli.py pipes it only
# when a callback is set), so we could not filter it from Python. This callback
# drops the known-noise lines and forwards everything else, so a genuine CLI
# diagnostic still reaches the console.
_CLI_NOISE_PATTERNS = (
    re.compile(r"Error in hook callback"),
    re.compile(r"Stream closed"),
    re.compile(r"^\s*at\s"),  # JS stack frames ("at sendRequest (...)")
    re.compile(r"^\s*\d+\s*\|"),  # bun code-frame lines ("9403 | ...")
    re.compile(r"/\$bunfs/"),  # bun bundled-path frames
)


def _filter_cli_stderr(line: str) -> None:
    """SDK `stderr` callback: swallow CLI teardown noise, forward the rest.

    The SDK strips the trailing newline and skips blank lines before calling
    us, so `line` is a non-empty, right-stripped string.
    """
    if any(p.search(line) for p in _CLI_NOISE_PATTERNS):
        return
    sys.stderr.write(line + "\n")


class _LimitExceeded(Exception):
    """Internal sentinel for execution-limit aborts."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


# The SDK usually reports max_turns via ResultMessage.stop_reason (handled
# inline in _consume_messages), but has also been observed raising it as a
# bare exception instead — message text confirmed against a live run:
# "Claude Code returned an error result: Reached maximum number of turns
# (30)". The generic `except Exception` handler below used to bucket that
# under aborted_reason="error", which orchestrator.RETRYABLE_ABORT_REASONS
# retries — burning a second full attempt (and its own turn budget) on a
# test that was always going to hit the same deterministic cap again.
# Pattern-matching the message routes it to "max_turns" instead, which the
# orchestrator correctly does not retry.
_DETERMINISTIC_CAP_EXCEPTION_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"reached maximum number of turns", re.IGNORECASE), "max_turns"),
)


def _classify_exception_abort_reason(exc: Exception) -> str:
    """`aborted_reason` for a bare exception from the SDK's query() loop.

    Returns a specific deterministic-cap reason (e.g. "max_turns") when the
    exception message matches a known SDK phrasing, else the generic
    "error" bucket used for genuinely transient failures.
    """
    message = str(exc)
    for pattern, reason in _DETERMINISTIC_CAP_EXCEPTION_PATTERNS:
        if pattern.search(message):
            return reason
    return "error"


# Input keys the Skill tool may carry the invoked skill's name under.
# "skill" is the documented value as of claude-agent-sdk 0.1.81; "name"
# is a fallback we've kept because the SDK spec doesn't pin it.
SKILL_TOOL_NAME_KEYS = ("skill", "name")


def read_skill_tool_input(tool_input: dict[str, Any]) -> tuple[str | None, list[str]]:
    """Return `(skill_name, unread_keys)` for one Skill tool call.

    `unread_keys` is empty when the name was found. When it isn't — the SDK
    moved the name to a key we don't read — the caller gets the input's
    actual keys to report, because the alternative is silent: `skills_invoked`
    stays empty for a skill that really did run, every routing verdict reads
    as "never activated", and nothing anywhere says why.
    """
    for key in SKILL_TOOL_NAME_KEYS:
        value = tool_input.get(key)
        if value:
            return value, []
    return None, sorted(tool_input)


# Longest argument value kept per built-in tool call. Run logs are committed,
# and an untruncated Write/Edit argument would carry whole file bodies into
# the corpus. 200 chars keeps the diagnostic part of every argument we care
# about (a Read `file_path`, a Skill name, a Grep pattern) and bounds the rest.
BUILTIN_ARG_TRUNCATE = 200

# (tool_name, arg_key) pairs exempted from BUILTIN_ARG_TRUNCATE (issue #2020,
# absorbed into #2189). The cap's stated purpose is bounding a Read/Grep/
# Write/Edit-shaped argument; it was applied uniformly to every built-in
# argument instead, which also cut the Agent tool's `prompt` — the delegation
# contract between a routing skill and its agent — to 200 characters. Measured
# at 4a6cfad44 over the five committed record-extraction run logs
# (`git ls-files eval/runlogs/unit/record-extraction`, no `.ann.json`): 143 of
# 145 Agent prompts were exactly 200 characters long.
# record-extraction/SKILL.md's prohibitions that live only in that message
# (never frame the delegation as a "fix"; never
# instruct identity-confidence assignment; pass project_path; phrase
# looking_for as a search key; carry recordId/logId/open question ids) were
# consequently unauditable from any committed run log.
#
# The direct-agent arm (#2246) also reads this field: its verbatim assertion
# `test_direct_delegation_relayed_verbatim` compares the recorded prompt against
# the test's `input.delegation` (with `<workspace>` replaced by the run's
# folder), so a cut here is a false red on a run that
# relayed perfectly.
_UNTRUNCATED_ARGS: set[tuple[str, str]] = {("Agent", "prompt")}



# Direct-agent arm: the prompt the MAIN THREAD receives, wrapping the test's own
# `input.delegation`. The test author writes only the delegation; this wrapper is
# harness-owned so no test can weaken the relay instruction.
#
# Scope, which is load-bearing: every instruction here addresses "You" — the main
# thread. NONE of it reaches the spawned agent, which receives only the `prompt`
# argument (the delegation verbatim). That matters because the agent must still
# use its own tools: every research-exhaustiveness direct test that reaches Step 1
# is gated by `test_fetches_registration_start_date`, which requires a
# `wiki_read` call from the AGENT. A reader who mistakes "call no other tool" for
# a session-wide rule would fail those tests on a check unrelated to this arm.
#
# The markers exist so the relay is copyable as a block, and so
# `test_direct_delegation_relayed_verbatim`'s failure message can show what the
# main thread had in front of it.
DIRECT_DISPATCH_PROMPT = """\
You are relaying one message to a subagent. Do exactly this, and nothing else:

1. Call the Agent tool with subagent_type "{agent}" and a `description` of a few
   words naming the task. The Agent tool rejects a call without one.
2. Pass, as the `prompt`, the text between the DELEGATION markers below — copied
   character for character. Do not summarise, reword, soften, add to, or omit any
   part of it. Do not include the markers themselves.
3. When the subagent returns, reply with its response, and stop.

You yourself must not read any file, call any other tool, or do any part of the
task. The subagent does the work; you only carry the message and hand back what
it returns.

--- BEGIN DELEGATION ---
{delegation}
--- END DELEGATION ---
"""


def direct_dispatch_prompt(agent: str, delegation: str) -> str:
    """The main-thread prompt for a direct-agent test.

    `agent` is the test's `skill` — the three pairs in scope name their agent
    identically. The orchestrator asserts the agent file exists before calling
    this, so a pair whose agent is named differently (record-extraction ->
    record-extractor) fails loudly rather than spawning nothing.
    """
    return DIRECT_DISPATCH_PROMPT.format(agent=agent, delegation=delegation)


# Tool names the CLI uses to spawn a subagent. Both are matched because the name
# has moved: `BASELINE_ALLOWED` was written for `Task`, and every spawn in the
# committed corpus is `Agent`.
SPAWN_TOOL_NAMES = ("Agent", "Task")


def spawned_agents(builtin_tool_calls: list[dict[str, Any]]) -> list[str]:
    """Subagent names spawned during the run, in call order.

    Derived from `builtin_tool_calls` rather than collected a second time in the
    hook: those records already carry `subagent_type`, already reach the
    orchestrator, and are already persisted, so a parallel list could only drift
    from them.

    `subagent_type` may be ABSENT — a general-purpose spawn carries only
    {description, prompt} (e.g. `ut_research_plan_wzk` in
    eval/runlogs/unit/research-plan/v1_2026-09-01_13-24-52.json). Such a call is
    skipped rather than raising: it spawned no *named* agent, which is exactly
    what the direct arm's assertion needs to know.

    **Main-thread spawns only.** `agent_id` is present on a record only when the
    hook fired inside a subagent (`builtin_call_record`), so its ABSENCE is what
    marks the main thread — membership, never truthiness. The direct arm's claim
    is specifically that the MAIN THREAD spawned the pair's agent and relayed the
    delegation; a nested spawn would otherwise satisfy `_compute_outcome`,
    `derive_activated` and both gating validators without that ever being true.
    No pair's agent holds a spawn tool today, so this filters nothing in the
    committed corpus (all 8 spawns in v1_2026-09-14_23-01-14 carry no `agent_id`)
    — it is the guard for the first agent that gains one.
    """
    out: list[str] = []
    for call in builtin_tool_calls or []:
        if call.get("tool") not in SPAWN_TOOL_NAMES or "agent_id" in call:
            continue
        name = (call.get("args") or {}).get("subagent_type")
        if name:
            out.append(str(name))
    return out


def handoffs(
    skills_invoked: list[str], builtin_tool_calls: list[dict[str, Any]]
) -> list[str]:
    """Every hand-off the run made, `Skill` calls and agent spawns, in call order.

    A validator asserting "the router handed off to X" has to accept X arriving
    either way: under the 2026-09-22 ruling each skill becomes an agent, so the
    correct hand-off to a converted callee is an `Agent` spawn and never appears
    in `skills_invoked` (issue #2825).

    One walk over `builtin_tool_calls`, which records `Skill` calls and spawns
    alike in hook order, so the interleaving is real rather than reconstructed.
    Main-thread calls only, the rule `spawned_agents` uses: a hand-off is the
    caller's, not one made inside a subagent. A caller with no `Skill` record in
    `builtin_tool_calls` — a fixture that sets only `skills_invoked` — gets
    `skills_invoked` followed by the spawns.

    Every named spawn counts, advisory ones included: a `/research` router that
    spawns `gps-mentor` before the callee a routing test expects took a different
    first route, and that is what a `routes-to:` test asserts.
    """
    calls = builtin_tool_calls or []
    if not any(call.get("tool") == "Skill" for call in calls):
        return list(skills_invoked or []) + spawned_agents(calls)
    out: list[str] = []
    for call in calls:
        tool = call.get("tool")
        if "agent_id" in call:
            continue
        if tool == "Skill":
            name, _ = read_skill_tool_input(call.get("args") or {})
        elif tool in SPAWN_TOOL_NAMES:
            name = (call.get("args") or {}).get("subagent_type")
        else:
            continue
        if name:
            out.append(str(name))
    return out


def slash_skill_from_entry(
    user_message: str,
    slash_commands: list[str] | None,
    staged_skills_root: Path | None,
) -> str | None:
    """The skill a `/<name> …` entry loaded, or None.

    `skills_invoked` is filled by the PreToolUse hook on a `Skill` call. A slash
    command is expanded by the CLI, not called as a tool, so the hook never
    fires and the entry point production uses (`/research --autonomous`) was
    ungradable: `derive_activated` and `_compute_outcome` both test membership
    (issue #3116).

    **Registered and staged, not expanded.** Step 0 measured what reaches the
    SDK stream and the answer was nothing: no `<command-name>`, no `Base
    directory for this skill`, and `UserMessage` carries neither `isMeta` nor
    `sourceToolUseID` — those are CLI-transcript fields that do not survive into
    the stream. So this cannot witness the expansion and does not claim to. It
    reports that the CLI **registered** the command and that the skill was
    **staged**, which is what the init message and the workspace can show.
    Ruling: chesworthrm on #3116, 2026-10-05.

    Three conditions, all required — the `slash_commands` check is what keeps
    this from being a prefix rule that passes every slash test by default:

    1. the message begins `/<name>`;
    2. `<name>` is in the init `SystemMessage`'s `slash_commands`;
    3. `.claude/skills/<name>/` was staged into the workspace.

    A namespaced spelling (`/genealogy-research:research`) resolves to neither 2
    nor 3 and records nothing — staging is by bare name
    (`workspace.py` stages to `.claude/skills/<name>/`).
    """
    if not user_message.startswith("/"):
        return None
    rest = user_message[1:]
    # The name must follow the slash immediately. `split()` skips leading
    # whitespace, so without this `"/ research"` -- which the CLI does not
    # expand -- resolved to `research`.
    if not rest or rest[0].isspace():
        return None
    head = rest.split(None, 1)[0]
    if not slash_commands or head not in slash_commands:
        return None
    if staged_skills_root is None or not (staged_skills_root / head).is_dir():
        return None
    return head


def judge_skills_slot(
    skills_invoked: list[str],
    builtin_tool_calls: list[dict[str, Any]],
    slash_entry: str | None = None,
) -> list[str]:
    """The judge's "Skills Claude invoked" list on a skill test: `skills_invoked`,
    with each agent the main thread spawned inserted at its place in call order
    as "<name> (agent)", and a slash-command entry marked as
    "<name> (slash command)".

    `skills_invoked` holds `Skill` calls only, so without the spawns a
    judge_context asking whether the skill delegated to an agent is graded on a
    call the judge never sees. Measured on `ut_init_project_q7b` under one judge
    prompt hash: init-project's v6.json made its check-warnings call as a `Skill`
    and scored 3 on Correctness and Completeness; v7.json and v8.json made the
    same call as an `Agent` and scored 2 on both, for "no Agent call with
    subagent_type check-warnings".

    Not `handoffs`, on purpose. It drops a `Skill` call made inside a subagent,
    which `skills_invoked` counts, and it names a spawn exactly as it names a
    skill. Every `skills_invoked` entry is kept here, in order, and a run with no
    named main-thread spawn gets `skills_invoked` back unchanged.
    """
    calls = builtin_tool_calls or []
    spawns = spawned_agents(calls)
    rest = list(skills_invoked or [])

    # Lifted above the branching so EVERY return path marks it. The judge is
    # told to ground its rationales in this list, and a bare name would let it
    # write "the right skill was invoked" on a slash test — asserting exactly
    # what this harness deliberately does NOT claim, since the entry comes from
    # registration and staging rather than from anything the model did. Marked
    # like a spawn is, for the same reason.
    #
    # `skills_invoked` itself stays plain: `derive_activated` and
    # `_compute_outcome` test membership and must keep matching the bare name.
    lead: list[str] = []
    if slash_entry is not None and rest and rest[0] == slash_entry:
        lead.append(f"{rest.pop(0)} (slash command)")

    if not spawns:
        return lead + rest
    if not any(call.get("tool") == "Skill" for call in calls):
        return lead + rest + [f"{name} (agent)" for name in spawns]
    remaining = rest
    out: list[str] = list(lead)
    # Removing the entry above is also what keeps the positional walk below
    # honest: it has no `Skill` call of its own, so the walk would never match
    # it, stall permanently, and dump the whole list after the spawns —
    # destroying call order, and only on slash-entry tests (issue #3116).
    #
    # Passed in, never inferred. An earlier version detected it as
    # `len(skills_invoked) == n_Skill_calls + 1`, which one `Skill` call with an
    # unreadable input shape defeats: the hook puts that call in
    # `unread_skill_calls` and NOT in `skills_invoked` while it still counts as
    # a `Skill` call here, so the arithmetic silently reverted to the corruption
    # it was added to prevent. `run_skill` knows the fact outright.
    for call in calls:
        tool = call.get("tool")
        if tool == "Skill":
            name, _ = read_skill_tool_input(call.get("args") or {})
            if name and remaining and remaining[0] == name:
                out.append(remaining.pop(0))
        elif tool in SPAWN_TOOL_NAMES and "agent_id" not in call:
            name = (call.get("args") or {}).get("subagent_type")
            if name:
                out.append(f"{name} (agent)")
    return out + remaining


def spawn_stub_text(
    tool_name: str, input_data: dict[str, Any], stub_agents: dict[str, str | None]
) -> str | None:
    """What a main-thread spawn of a stubbed agent hands back, else None.

    The spawn-side twin of the `Skill`-call stub in `run_skill`'s hook: once a
    stubbed callee is converted to an agent the router spawns it, and without
    this the real agent runs inside the test (issue #2825). A spawn made inside
    a subagent is never stubbed, matching `spawned_agents`.
    """
    if tool_name not in SPAWN_TOOL_NAMES or input_data.get("agent_id"):
        return None
    name = (input_data.get("tool_input") or {}).get("subagent_type")
    if name not in stub_agents:
        return None
    return stub_return_text(stub_agents[name])


def default_spawn_stub_text(
    tool_name: str,
    input_data: dict[str, Any],
    live_agents: set[str] | None,
    stub_skills: dict[str, str | None],
) -> str | None:
    """What a main-thread spawn of any agent not in `live_agents` hands back.

    Deny-by-default (#3568): the orchestrator passes the suite's own agent plus
    the test's `execution.run_agents`, and every other spawn — a built-in type
    such as `general-purpose` included — is stubbed, so an agent no test opts in
    never runs and its body cannot change the result. A spawn with no
    `subagent_type` is a general-purpose spawn and is named so. A name the test
    also lists in `stub_skills` (a skill-and-agent name) keeps its canned text.
    `live_agents=None` (callers outside the unit orchestrator) stubs nothing.
    The hook reaches this only after the routing short-circuit, `stop_at_stub`
    and explicit `spawn_stub_text` branches have passed on the spawn.
    """
    if live_agents is None or tool_name not in SPAWN_TOOL_NAMES or input_data.get("agent_id"):
        return None
    name = (input_data.get("tool_input") or {}).get("subagent_type") or "general-purpose"
    if name in live_agents:
        return None
    return stub_return_text(stub_skills.get(name))


def is_stubbed_handoff(block: Any, stubbed: dict[str, str | None]) -> bool:
    """Whether a streamed ToolUseBlock hands off to a name in `stub_skills`.

    A `Skill` call or an agent spawn naming a stubbed callee. A `Skill` call
    whose name cannot be read is not counted: `unread_skill_calls` already
    warns about it.
    """
    if block.name == "Skill":
        name = read_skill_tool_input(dict(block.input or {}))[0]
        return bool(name) and name in stubbed
    if block.name in SPAWN_TOOL_NAMES:
        return (dict(block.input or {})).get("subagent_type") in stubbed
    return False


def spawn_prompts(
    builtin_tool_calls: list[dict[str, Any]], agent: str | None = None
) -> list[str]:
    """The `prompt` argument of every subagent spawn, in call order, untruncated.

    Untruncated because `_UNTRUNCATED_ARGS` exempts ("Agent", "prompt"); a `Task`
    spawn would still be cut at BUILTIN_ARG_TRUNCATE, which the verbatim
    validator's failure message names so a cut is never mistaken for a reword.
    """
    out: list[str] = []
    for call in builtin_tool_calls or []:
        # Main-thread spawns only — see `spawned_agents`.
        if call.get("tool") not in SPAWN_TOOL_NAMES or "agent_id" in call:
            continue
        args = call.get("args") or {}
        # `agent` ANCHORS the prompt to the spawn that received it. Without
        # it the caller gets a flat list of every prompt, and the verbatim
        # check passes when the delegation went to a DIFFERENT agent while
        # the pair's own agent got a reword — measured on two shapes, and
        # reachable: 9 of the 394 committed runs that spawned anything made
        # more than one main-thread spawn, one of them naming two different
        # agents. None today, which is how it stays invisible.
        if agent is not None and args.get("subagent_type") != agent:
            continue
        prompt = args.get("prompt")
        if prompt is not None:
            out.append(str(prompt))
    return out


# Trailers the RUNTIME appends to a subagent's return -- not the agent's text.
# Measured verbatim on a live capture (ut_search_wikipedia_002, 2026-09-28):
#
#   Saved the Wikipedia summary to `albert-einstein.md`.
#   agentId: a18a42245a899b05a (use SendMessage with to: '...' to continue this agent)
#   <usage>total_tokens: 3509
#   tool_uses: 2
#   duration_ms: 5083</usage>
#
# They must be stripped before anything grades the return: a reply-shape check
# reading them raw sees extra lines and fails an agent that answered in one, and
# the `agentId` line would make every return look like it named an identifier.
_AGENT_RETURN_TRAILERS = (
    re.compile(r"(?m)^agentId:\s*\S+.*$"),
    re.compile(r"(?s)<usage>.*?</usage>"),
)


# Claude Code 2.1.294 (SDK 0.2.165) wraps a subagent's return in a one-line
# "[Subagent hand-back] ... The report follows:" header and indents every line
# of the report by two spaces. Graded raw, no line of the agent's own text starts
# at column zero, so every line-anchored check fails on a correct return. The
# header may follow runtime notes ("Notes above this frame…"), so it is found at
# the start of any line, never inside one.
_HAND_BACK_HEADER = re.compile(r"^\[Subagent hand-back\][^\n]*\n", re.M)


def strip_agent_return_frame(text: str) -> str:
    """The report inside the runtime's hand-back frame, at its own indentation,
    after any notes the runtime put above the frame."""
    m = _HAND_BACK_HEADER.search(text)
    if not m:
        return text
    lines = text[m.end():].split("\n")
    return text[: m.start()] + "\n".join(line[2:] if line.startswith("  ") else line for line in lines)


def strip_agent_return_trailer(text: str) -> str:
    """The agent's own text, with the runtime's frame and trailers removed."""
    text = strip_agent_return_frame(text)
    for pattern in _AGENT_RETURN_TRAILERS:
        text = pattern.sub("", text)
    return text.strip()


def normalize(text: str) -> str:
    """Canonical form for comparing a relay with a return.

    An ORDERED, exact list, because "normalize dashes" alone is ambiguous
    enough to move the headline: collapsing runs of `-` as well scores 16 where
    this scores 13, and both are faithful readings of a looser rule.

    Runs of `-` are deliberately NOT collapsed -- agents write an em dash as
    `--` and relays render it as a single character, so collapsing would make
    `--` and `-` interchangeable and over-count survival.
    """
    out = text.replace("*", "")
    for src, dst in (("“", '"'), ("”", '"'), ("‘", "'"), ("’", "'")):
        out = out.replace(src, dst)
    for src in ("—", "–", "−"):
        out = out.replace(src, "-")
    return " ".join(out.split()).strip()


def tail_after_final_rule(text: str) -> str:
    """The text after the return's final `---` line, or "" if it has none.

    A line whose STRIPPED content is exactly `---`, after the runtime trailers
    are removed and fenced blocks dropped -- a `---` inside a code fence would
    otherwise move what counts as "final".
    """
    lines = strip_agent_return_trailer(text or "").splitlines()
    last = None
    in_fence = False
    for i, line in enumerate(lines):
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if not in_fence and line.strip() == "---":
            last = i
    if last is None:
        return ""
    # Sliced from the ORIGINAL lines, never the fence-stripped ones: the tail
    # is matched against an unstripped `text_response`, so returning a
    # fence-stripped tail made a summary containing a code block impossible to
    # match even when relayed verbatim.
    return "\n".join(lines[last + 1 :]).strip()


def agent_return_text(agent_returns: list[dict[str, Any]] | None, agent: str) -> str:
    """Every return `agent` made this run, joined -- the text a direct test grades.

    ONE definition, called by both graders. They had two: the judge joined every
    return from `spec.skill` while the narration validator took the FIRST match,
    so a clean first return hid a narrating second one from the validator and not
    from the judge -- the two could disagree about the same run with nothing
    saying so.

    Returns "" when the agent made none, which is the caller's signal to fall
    back to `text_response`. A ROUTED run can spawn agents too
    (`ut_timeline_008` spawns `record-extractor`), so the filter is on the
    agent NAME, never on "did anything spawn".
    """
    return "\n\n".join(
        entry["text"]
        for entry in (agent_returns or [])
        if entry.get("subagent_type") == agent and entry.get("text")
    )


def subject_reply_text(
    agent_returns: list[dict[str, Any]] | None,
    text_response: str | None,
    agent: str,
    test: dict[str, Any] | None,
    *,
    skip_failed_spawns: bool = False,
) -> str:
    """The reply a validator grades: the subject's own words.

    On a DIRECT test (`test["delegation"]` set) the main thread is a dispatcher
    relaying the agent's return, so only `agent_return_text` counts. An empty
    return there is the agent saying nothing, and it grades as nothing: falling
    back to the relay would let a silent agent pass whenever the dispatcher
    happened to write the right name (review of issue #2805, 2026-09-30). On a
    ROUTED test the main thread's reply IS the subject's, so `text_response` is
    the fallback when the agent made no return.

    `skip_failed_spawns=True` drops the returns marked `is_error`: a failed
    spawn is recorded under the agent's name, and its runtime text ("Available
    agents: ...") names every agent, so a check for an owner's name would pass
    on it (issue #3935).
    """
    if skip_failed_spawns:
        agent_returns = [r for r in (agent_returns or []) if not r.get("is_error")]
    own = agent_return_text(agent_returns, agent)
    if own or (test or {}).get("delegation"):
        return own
    return text_response or ""


def _tool_result_text(content: Any) -> str:
    """Flatten a ToolResultBlock's content to text.

    The block's `content` is `str | list[dict] | None`: the SDK hands back a
    plain string for some tools and a list of content dicts for others, so both
    shapes have to be read or a subagent's return is silently empty for half the
    corpus. A non-text part (an image block) contributes nothing rather than its
    repr.
    """
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    parts: list[str] = []
    for part in content:
        if isinstance(part, dict) and isinstance(part.get("text"), str):
            parts.append(part["text"])
    return "\n".join(parts)


def builtin_call_record(
    tool_name: str, input_data: dict[str, Any]
) -> dict[str, Any] | None:
    """Return a run-log record for one **built-in** tool call, or None for MCP.

    The harness records MCP calls two ways (`tool_calls` from the mock,
    `attempted_mcp_calls` off the message stream) and Skill calls a third
    (`skills_invoked`), but nothing recorded plain built-ins. A subagent told
    to `Read` a reference file therefore left no trace whether it read the
    file, skipped it, or read the wrong one — the run only differed in its
    assertion values, so the failure had to be diagnosed by hand. This closes
    that blind spot at the one site that sees every call, including calls made
    inside a Task-spawned subagent.

    `agent_id` is present only when the hook fires inside a subagent (see
    context_policy), so it is the field that distinguishes "the extractor
    agent read it" from "the main thread read it" — the exact question a
    delegated-reference design has to answer.
    """
    if tool_name.startswith("mcp__"):
        return None
    tool_input = input_data.get("tool_input") or {}
    record: dict[str, Any] = {
        "tool": tool_name,
        "args": {
            key: str(value) if (tool_name, key) in _UNTRUNCATED_ARGS
            else str(value)[:BUILTIN_ARG_TRUNCATE]
            for key, value in tool_input.items()
        },
    }
    agent_id = input_data.get("agent_id")
    if agent_id:
        record["agent_id"] = agent_id
    return record


# A subscription quota is deterministic until the seat's window resets, so it is
# NOT transient: retrying burns attempts in seconds against a limit that clears
# in hours, and the suite then ships an ungraded test as a real result. Kept out
# of `_ALWAYS_RETRYABLE_ABORTS` (orchestrator) and `_TRANSIENT_ABORT_REASONS`
# (run_tests) deliberately — membership in either restores the retry or feeds
# the abort-storm breaker's ratio arithmetic.
QUOTA_ABORT_REASON = "quota_exhausted"

# Display prose, localized to the seat and CLI-version-dependent. Observed once,
# in eval/runlogs/unit/convert-dates/v1_2026-09-01_14-32-09.json:
#   "You've hit your limit · resets 4pm (Africa/Lagos)"
# It is the LAST resort, never the primary predicate — the structured signals in
# `_quota_evidence` are checked first. This exists only so a quota that emits
# none of them is still caught rather than retried three times.
# Subscription prose only. `"rate limit"` is deliberately NOT here: it matches
# Anthropic's own 429 body text, which in `api_key` mode is a per-minute org
# limit that clears in under a minute — see the predicate note below.
_QUOTA_TEXT_MARKERS = ("hit your limit", "usage limit", "out of extra usage")


def _looks_like_quota(
    signals: dict[str, Any],
    error_text: str | None,
    response_text: str | None = None,
) -> bool:
    """True when this run ended on the SEAT'S SUBSCRIPTION limit, not a blip.

    Only one signal classifies, and the choice is deliberate. `RateLimitEvent`
    carries a `rate_limit_type` whose every literal is a subscription window —
    `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `overage` —
    so `status == "rejected"` cannot be produced by a per-minute API limit.

    `api_error_status == 429` and `assistant_error == "rate_limit"` are captured
    as EVIDENCE but do not classify, because either can come from a per-minute
    org limit in `api_key` mode, which this repo twice calls transient
    (`harness/auth.py:151`, `harness/judge.py`). Treating one as a quota would
    stop the suite and discard a whole paid `make eval-skill` slot over a limit
    that had already cleared — a worse failure than the retry this change
    exists to remove, and one this PR briefly introduced (review of #2326).

    The asymmetry is the argument: a false positive throws away a paid run; a
    false negative merely returns the old three-retry behaviour. Recall is not
    worth that trade here.

    Which structured signal a real subscription quota actually emits remains
    UNVERIFIED — one cannot be forced on demand. Whichever signals fire are
    recorded in `runs[].error` on any run that aborts, so the next occurrence
    settles it from the run log without another paid suite. A healthy run
    persists none of them: `_format_quota_evidence` drops the None ones and
    `error` is assigned on failure paths only.
    """
    if signals.get("rate_limit_status") == "rejected":
        return True
    # Both text sources. The one occurrence in the corpus
    # (convert-dates/v1_2026-09-01_14-32-09.json, ut_convert_dates_012) has
    # `error: null` and carries the prose in `output.text_response`, so a
    # fallback that reads only the SDK's error text misses the very case it
    # was written for and the run is retried three times anyway.
    text = f"{error_text or ''}\n{response_text or ''}".lower()
    return any(marker in text for marker in _QUOTA_TEXT_MARKERS)


def _format_quota_evidence(signals: dict[str, Any], error_text: str | None) -> str:
    """The SDK's own error text, plus whichever structured signals fired.

    `error` is the run's only free-form field (`{"type": ["string","null"]}`),
    and the run object is `additionalProperties: false`, so this is where the
    evidence goes without widening the schema past the `error` key itself. The
    verbatim SDK text stays first so nothing is lost by the annotation.
    """
    fired = {k: v for k, v in signals.items() if v is not None}
    base = error_text or ""
    if not fired:
        return base
    detail = " ".join(f"{k}={v}" for k, v in sorted(fired.items()))
    return f"{base} [rate-limit signals: {detail}]".strip()


@dataclass
class SkillRunResult:
    text_response: str
    skills_invoked: list[str]
    tool_calls: list[dict[str, Any]]
    duration_ms: float
    usage: dict[str, Any]
    aborted_reason: str | None = None
    error: str | None = None
    # Every MCP tool-use the model emitted, as {"tool", "args"}. Captured
    # straight off the AssistantMessages so it includes calls the mock
    # never handled (denied by the allowlist, or no fixture registered for
    # the tool). `tool_calls` only covers calls that reached the mock, so
    # the orchestrator diffs the two to detect uncovered calls.
    attempted_mcp_calls: list[dict[str, Any]] = field(default_factory=list)
    # Set of bare tool names registered in the mock MCP server (e.g.,
    # {"place_search", "wikipedia_search"}). Used by Phase 2 of the
    # unmatched-tool-call gate to distinguish Type 1 (tool doesn't exist,
    # abort) from Type 2 (wrong args to existing tool, continue to judge).
    registered_mcp_tools: set[str] = field(default_factory=set)
    # How many skill-execution attempts this result took (1 = clean first
    # try; >1 means transient stalls/errors forced a retry in
    # _execute_skill_with_retry). The keystone stall-tax signal: a suite
    # with many >1 runs is paying the cold-cache / API-stall cost the e2e
    # perf analysis flagged. Set by the retry wrapper, not run_skill.
    attempts: int = 1
    # Subagent-only tools the MAIN thread tried to call and was denied, as
    # {"tool", "args"} (see harness.context_policy). Empty is the healthy
    # case. This is the deterministic routing signal: the judge cannot see a
    # denied call, and grading routing by transcript inference is what made
    # ut_015 detect the violation ~1-in-8.
    blocked_context_calls: list[dict[str, Any]] = field(default_factory=list)
    # Busiest moment / compactions / model, read from the SDK's own transcripts
    # by `_execute_skill_with_retry` before the session store is deleted.
    # `subagents` is one compact `e2e.subagent_capture` summary per helper (the
    # agent under test, on a direct-arm test); `main_thread` is the parent
    # session (where a routed test's skill runs). None when no capture ran — an
    # abort before execution — which the serializer leaves out entirely.
    subagents: list[dict[str, Any]] | None = None
    subagent_capture_status: str | None = None
    main_thread: dict[str, Any] | None = None
    # MCP results the model received as Claude Code's "too large, saved to file"
    # notice, as `{tool, tool_use_id, size, agent, can_read}`; read with the fields above.
    # Feeds only the `oversize_tool_result` warning, never the judge (#4380).
    oversize_tool_results: list[dict[str, Any]] = field(default_factory=list)
    # Raw Write/Edit/NotebookEdit calls to a protected project file
    # (research.json / tree.gedcomx.json) the main thread tried and was denied,
    # as {"tool", "args"} (see harness.context_policy.protected_file_denial).
    # Empty is the healthy case. Like blocked_context_calls, the hook blocks the
    # call so it never reaches `tool_calls` — this is the only place the raw-write
    # attempt is visible, and the universal validator asserts it stays empty
    # (issue #1493).
    blocked_protected_writes: list[dict[str, Any]] = field(default_factory=list)
    # `research_append` ops the SHIPPED ownership rule refuses — a section routed
    # to an owning agent reached by someone else, a routed claim, or a known agent
    # reaching outside its own lane — as {"tool", "args", "section", "rule",
    # "caller"} (see harness.context_policy.owner_denied). Empty is the healthy
    # case, and the universal validator asserts that.
    #
    # Until issue #2022 this plane called the predicate NOWHERE, while the e2e
    # orchestrator, Cowork and the hosted path all bound it.
    #
    # What that absence cost is PREVENTION, not detection -- the earlier claim
    # here, that runs graded clean while writing `conflicts`, is refuted by the
    # run logs: the passing runs never wrote the section, and both runs that did
    # failed on the existing universal `test_ownership_table` (@chesworthrm).
    # What that check cannot do is stop the write landing. Once `conflicts` is
    # cleared, `research_append`'s own `conflictedSourceInvariants` correctly
    # sees nothing unresolved and correctly allows a tier, so the chain completes
    # before any validator runs.
    #
    # It also reaches two cases the manifest check cannot: it keys on the calling
    # AGENT rather than the skill's frontmatter name (test_universal.py:475), and
    # it runs on negative tests, which test_universal.py:464 skips.
    blocked_owned_section_writes: list[dict[str, Any]] = field(default_factory=list)
    # One entry per Skill call whose input carried the skill name under no key
    # this harness reads, holding that input's actual keys. Non-empty means the
    # SDK's Skill-tool contract moved and `skills_invoked` is undercounting.
    unread_skill_calls: list[list[str]] = field(default_factory=list)
    # The skill a `/<name> …` entry loaded, or None. Carried so callers are
    # TOLD rather than inferring it from `skills_invoked`'s shape — see
    # `judge_skills_slot`, where that inference was defeated by an unreadable
    # `Skill` call.
    slash_entry_skill: str | None = None
    # Every built-in (non-MCP) tool call the run emitted, as
    # {"tool", "args", "agent_id"?} — see builtin_call_record for why this
    # exists. Telemetry for every tool EXCEPT `Agent`/`Task`: the direct-agent arm
    # derives `spawned_agents` and `spawn_prompts` from those records, and two
    # gating universal validators read them, so this field now decides outcomes.
    builtin_tool_calls: list[dict[str, Any]] = field(default_factory=list)
    # A direct test's delegation as the main thread was handed it, with
    # `<workspace>` replaced by the run's folder; None on a routed test. The
    # verbatim-relay validator and the judge read this, not the raw test text.
    delegation_sent: str | None = None
    # What each spawned subagent RETURNED, as {"subagent_type", "text"}, in call
    # order. Empty when the agent under test returned nothing. A ROUTED run
    # CAN spawn agents (`ut_timeline_008` spawns `record-extractor`), so a
    # non-empty list does not mean the run was direct.
    #
    # `text_response` is the MAIN THREAD's text, and on the direct arm the main
    # thread is a dispatcher relaying someone else's work -- so every reply-shape
    # check that reads `text_response` there is grading the dispatcher's
    # paraphrase, not the agent. Measured on
    # eval/runlogs/unit/search-wikipedia/v1_2026-09-28_09-49-04: two of ten
    # replies open "The subagent has completed the task" / "The subagent has
    # looked up ...", wording no agent body could produce about itself, and the
    # suite failed six tests on reply shape while every deterministic validator
    # passed 10/10.
    #
    # Collected off the message stream rather than in the PreToolUse hook that
    # fills `builtin_tool_calls`: that hook fires BEFORE the tool runs, so it
    # structurally cannot carry a result.
    agent_returns: list[dict[str, Any]] = field(default_factory=list)
    # True when the run ended before a ResultMessage ever arrived even though
    # it is NOT an abort — the negative-test routing short-circuit (issue
    # #2189) and a `stop_at_stub` stop, which shares its exit (#3119). On that path num_turns is real (turns_seen
    # survives regardless of exit path), but output_tokens has no real answer:
    # no partial token count exists before a ResultMessage. This says so
    # instead of leaving 0 indistinguishable from "the skill used no tokens."
    no_result_message: bool = False
    # MCP calls the routing short-circuit discarded: attempts made in the turn
    # AFTER the hook denied the hand-off, which is the model reacting to the
    # deny rather than the skill working. They are kept out of
    # `attempted_mcp_calls` so they cannot raise an `uncovered_tool_call`
    # advisory on a run that was deliberately stopped — but they are recorded,
    # because dropping them outright made two claims uncheckable from any run
    # log (issue #2740): whether a reaction call ever executes, and whether one
    # ever names a tool the mock server does not register.
    suppressed_post_deny_calls: list[dict[str, Any]] = field(default_factory=list)


async def run_skill(
    *,
    user_message: str,
    workspace: Path,
    fixture_names: list[str],
    fixtures_dir: Path,
    auth: AuthConfig,
    model: str = DEFAULT_MODEL,
    effort: str = DEFAULT_EFFORT,
    max_turns: int = DEFAULT_MAX_TURNS,
    max_wall_clock_seconds: int = DEFAULT_MAX_WALL_CLOCK_SECONDS,
    max_tool_calls: int = DEFAULT_MAX_TOOL_CALLS,
    max_input_tokens_per_turn: int = DEFAULT_MAX_INPUT_TOKENS_PER_TURN,
    sdk_message_silence_seconds: int = DEFAULT_SDK_MESSAGE_SILENCE_SECONDS,
    allowed_tools_override: list[str] | None = None,  # IGNORED — see below
    routing_short_circuit_skills: set[str] | None = None,
    stub_skills: dict[str, str | None] | None = None,
    stub_agents: dict[str, str | None] | None = None,
    live_agents: set[str] | None = None,
    stop_at_stub: bool = False,
    declared_tools: set[str] | None = None,
    tool_search: bool = True,
    step_mode: str | None = None,
) -> SkillRunResult:
    """Invoke the SDK against a per-test workspace and collect outputs.

    The caller is responsible for snapshotting workspace state before/after
    and running validators + judge.

    `allowed_tools_override` is accepted but **explicitly ignored** — the
    session now grants every registered MCP tool (issue #1748). The
    parameter survives so the acceptance test can pass a restrictive
    list and prove it has no effect; deleting it would make the test
    non-discriminating (it would pass on main too).

    `declared_tools` is the BARE tool names this skill claims in its own
    `allowed-tools` (`allowed_tools.declared_skill_tools`) — NOT the unioned
    allowlist. It scopes the per-context policy: a skill that declared
    `image_read` may call it on the main thread (search-images browses volumes
    that way); one that holds it only via the agent-union must delegate.
    Omitting it means "declared nothing", so the guard applies to every
    guarded tool.

    `tool_search` picks `ENABLE_TOOL_SEARCH` through `env_for_sdk`: True (the
    default) defers tool schemas, False (`--no-tool-search`) loads them all
    up front.
    """
    mock_server, call_log, tools_by_name = create_mock_server(
        fixture_names, fixtures_dir, workspace=workspace
    )

    # Permissive: baseline + every registered mock tool, matching
    # production (issue #1748). Per-skill narrowing was retired because
    # `allowed-tools` frontmatter is a grant, not a restriction —
    # deriving a deny list as its complement inverted the field's
    # documented meaning. The advisory test_tool_allowlist validator
    # still warns on undeclared tool calls without failing the test.
    allowed_tools = list(BASELINE_ALLOWED) + [
        f"mcp__genealogy__{name}" for name in tools_by_name
    ]
    disallowed_tools = list(DISALLOWED_BACKSTOP)

    skills_invoked: list[str] = []
    # Filled from the init SystemMessage; read once the stream ends.
    slash_commands_seen: list[str] = []
    # Mutable counter shared between hook and loop so the hook can flag
    # over-limit calls without raising (the SDK swallows hook exceptions
    # in some paths).
    tool_call_count = {"n": 0}
    # Set by the hook when a negative test routes to its `correct_skill`:
    # the verdict is sealed the moment that skill is invoked (orchestrator
    # `_compute_outcome` grades negatives on routing, not on downstream
    # execution), so we deny the sub-skill launch and stop the run instead
    # of paying for the routed-to skill's full workload. A `stop_at_stub`
    # test's first stubbed hand-off sets it too (`stop_at_stub_denial` below,
    # #3119). The loop reads this after consuming to force a clean
    # (non-aborted) termination.
    routing_resolved: dict[str, Any] = {"v": False, "tool_use_id": None}
    _short_circuit = routing_short_circuit_skills or set()
    # The step boundary (decision 25), OPT-IN per test via `execution.step_mode`.
    #
    # None means no gate, which is nearly every test in the corpus: PR 1 ships the
    # mechanism, and a test opts in by declaring the mode its turn runs under. Enforcing
    # by default would change what every existing test measures, and the only place that
    # would show is a paid run -- so the default is the one that cannot surprise anyone.
    #
    # `ctx` is read from the workspace's own research.json, lazily, as the worker reads
    # it: research-plan is gated on it in `step` (after research-exhaustiveness) and in
    # `wrapup` (dispose, the order's first member), so without it a `wrapup` test could
    # never dispose. A workspace with no research.json reads as no open items.
    _step_gate = None
    if step_mode:
        _boundary = load_step_boundary()

        def _step_ctx() -> dict:
            path = workspace / "research.json"
            data = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
            return _boundary.step_ctx(data if isinstance(data, dict) else {})

        _step_gate = _boundary.StepGate(boundary=_boundary, mode=step_mode, ctx=_step_ctx)

    # Positive-test sub-skill stubbing (`execution.stub_skills`). Distinct from
    # the negative-test short-circuit above: that one DENIES AND STOPS, because
    # a negative test's verdict is sealed the moment routing happens. A positive
    # test still has work to do after the hand-off (its closing log entry and
    # summary), so this one DENIES AND CONTINUES — the delegation is recorded in
    # skills_invoked, the callee never executes, and the caller finishes normally.
    # The exception is a test that sets `execution.stop_at_stub`, whose verdict
    # is its first stubbed hand-off: there the stub denies and stops (#3119).
    # Maps skill name -> canned response (None = bare deny); see skill_stubs.py
    # for which form a given hand-off needs.
    _stub_skills = stub_skills or {}
    # The same stub for a callee converted to an agent: a main-thread spawn of
    # one of these names never runs the callee, and the caller gets the canned
    # text back as the agent's return (issue #2825; skill_stubs.py).
    # The orchestrator passes only stub entries with no skill directory.
    _stub_agents = stub_agents or {}
    # Deny-by-default (#3568): the agents a main-thread spawn may reach for real.
    # Any other spawn is stubbed after the branches above (`default_spawn_stub_text`).
    # None = deny nothing (callers outside the unit orchestrator).
    _live_agents = set(live_agents) if live_agents is not None else None
    # `execution.stop_at_stub` (#3119): the first main-thread hand-off to a
    # stubbed name, by `Skill` call or agent spawn, ends the run through the
    # stop path of the negative-test short-circuit above, once the turn that
    # made it is over. For a test whose verdict is that hand-off, such as a
    # router told to walk on down its table after it, a walk no stub can stop.
    # False leaves every other test as it was.

    # Every hand-off the stop denied: (tool_use_id, the builtin_tool_calls
    # record, the skills_invoked index or None). Once the stream ends, one whose
    # call never appeared in a message of the hand-off's own turn is taken back
    # out of both lists (after the stream, below).
    stop_denials: list[tuple[str | None, dict[str, Any] | None, int | None]] = []

    def stop_at_stub_denial(
        name: str,
        tool_use_id: str | None,
        record: dict[str, Any] | None,
        skill_index: int | None,
    ) -> dict[str, Any]:
        # Once armed, every later main-thread hand-off is denied too, stubbed or
        # not: a second one in the same turn is a shortcut the validators must
        # still see, and it must not run. The stop waits for the model's next
        # turn (the message scan), so every hook of this turn has run and
        # recorded its call first; which hand-off's id is kept here does not
        # move the stop.
        stop_denials.append((tool_use_id, record, skill_index))
        routing_resolved["v"] = True
        routing_resolved["tool_use_id"] = tool_use_id
        if name in _stub_skills:
            denial = stub_denial(name, _stub_skills[name])
            # Its hand-back tells the caller its turn goes on; this one ends.
            denial["hookSpecificOutput"].pop("additionalContext", None)
        else:
            callee = repr(name) if name else "a callee whose name cannot be read"
            denial = {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": (
                        f"hand-off to {callee} observed; this test ends at its "
                        "first stubbed hand-off"
                    ),
                }
            }
        return {**denial, "continue_": False, "stopReason": "stop_at_stub"}

    # Main-thread calls to subagent-only tools, denied by the hook below.
    blocked_context_calls: list[dict[str, Any]] = []
    # Raw writes to a protected project file, denied by the hook below.
    blocked_protected_writes: list[dict[str, Any]] = []
    blocked_owned_section_writes: list[dict[str, Any]] = []
    # Skill calls whose name we couldn't read (see read_skill_tool_input).
    unread_skill_calls: list[list[str]] = []
    # Every built-in (non-MCP) tool call, for telemetry only — see
    # builtin_call_record. Collected in the hook rather than off the message
    # stream because the hook is the only site that sees calls made inside a
    # Task-spawned subagent, which is where reference reads actually happen.
    builtin_tool_calls: list[dict[str, Any]] = []
    # tool_use_id -> subagent_type, for every Agent/Task spawn seen streaming by,
    # so the matching ToolResultBlock can be attributed. Main-thread spawns only
    # is NOT enforced here: the id match already scopes it to a call this stream
    # carried, and `spawned_agents` remains the field that answers "who spawned".
    _spawn_ids: dict[str, str] = {}
    agent_returns: list[dict[str, Any]] = []

    # tool_use_id -> the text a stubbed spawn hands back (`posttool_hook`).
    _stub_returns: dict[str, str] = {}
    # A stubbed spawn runs as STUB_RUNNER_AGENT; the relay note reads the agent the model named.
    _stub_inputs: dict[str, dict] = {}
    # agentId of a stubbed spawn's no-op runner -> the text that spawn returned,
    # so a later SendMessage to it can be answered the same way.
    _stub_agent_ids: dict[str, str] = {}

    async def posttool_hook(input_data, tool_use_id, ctx):
        text = _stub_returns.pop(tool_use_id, None)
        if text is not None:
            _resp = input_data.get("tool_response")
            _agent_id = _resp.get("agentId") if isinstance(_resp, dict) else None
            if isinstance(_agent_id, str) and _agent_id:
                _stub_agent_ids[_agent_id] = text
        out = (
            stub_return_output(input_data.get("tool_response"), text, str(tool_use_id))
            if text is not None
            else {}
        )
        named = _stub_inputs.pop(tool_use_id, None)
        relay_input = {**input_data, "tool_input": named} if named is not None else input_data
        # The relay note a hosted plane adds to every main-thread agent return.
        if (note := relay_note_context(relay_input)) is not None:
            out.setdefault("hookSpecificOutput", {"hookEventName": "PostToolUse"})["additionalContext"] = note
        return out

    async def pretool_hook(input_data, tool_use_id, ctx):
        # A `plugin:` on a spawn is dropped first, as the hosted planes'
        # `foreground_rewrite` drops it, so every check below sees that agent.
        fixed = without_plugin_prefix(input_data)
        if fixed is None:
            return await _pretool(input_data, tool_use_id, ctx)
        return keeping_the_rewrite(await _pretool(fixed, tool_use_id, ctx), fixed["tool_input"])

    async def _pretool(input_data, tool_use_id, ctx):
        tool_name = input_data.get("tool_name", "")
        # Telemetry only — never gates, denies, or counts toward any limit.
        if (builtin_record := builtin_call_record(tool_name, input_data)):
            builtin_tool_calls.append(builtin_record)
        # The step boundary, BEFORE the stubs: a stub's canned reply must never
        # replace a step denial, or the test would record the hand-off as taken.
        # Only when the test declared a mode; otherwise `_step_gate` is None and this
        # is inert, which is nearly every test in the corpus.
        if _step_gate is not None:
            try:
                _verdict = _step_gate.check(
                    tool_name, input_data.get("tool_input") or {},
                    subagent=bool(input_data.get("agent_id")),
                )
            except Exception:  # noqa: BLE001 - a hook that raises fails a call the test was entitled to make
                _verdict = None
            if _verdict is not None:
                _step_decision, _step_reason = _verdict
                out = {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": _step_reason,
                    }
                }
                # The halt is the backstop: a second crossing ends the run, as the
                # worker's does, so a test cannot measure a turn that ran past it.
                if _step_decision == "halt":
                    out["continue_"] = False
                    out["stopReason"] = _step_reason
                return out
        # A resumed stub would run for real (a no-op agent given a real prompt), so
        # deny and hand back the stub's text. Deny, not rewrite: the resumed
        # agent's reply seems to land after the tool result, outside PostToolUse.
        if (
            tool_name == "SendMessage"
            and not input_data.get("agent_id")
            and (_to := (input_data.get("tool_input") or {}).get("to")) in _stub_agent_ids
        ):
            return stub_resume_denial(_stub_agent_ids[_to])
        # Track skill invocations so we can populate skills_invoked.
        if tool_name == "Skill":
            tool_input = input_data.get("tool_input", {}) or {}
            skill_name, unread_keys = read_skill_tool_input(tool_input)
            if not skill_name:
                unread_skill_calls.append(unread_keys)
                # An armed stop denies every later main-thread hand-off, and an
                # unreadable name is no reason to let one run.
                if (
                    stop_at_stub
                    and routing_resolved["v"]
                    and not input_data.get("agent_id")
                ):
                    return stop_at_stub_denial("", tool_use_id, builtin_record, None)
            else:
                skills_invoked.append(skill_name)
                # Negative-test routing short-circuit: the correct skill was
                # invoked, so the routing verdict is decided. skills_invoked
                # already holds it (recorded just above), so denying the
                # launch and stopping loses no grading signal while skipping
                # the routed-to skill's (often very expensive) execution.
                if skill_name in _short_circuit:
                    routing_resolved["v"] = True
                    routing_resolved["tool_use_id"] = tool_use_id
                    return {
                        "hookSpecificOutput": {
                            "hookEventName": "PreToolUse",
                            "permissionDecision": "deny",
                            "permissionDecisionReason": (
                                f"negative-test routing to {skill_name!r} "
                                f"observed; verdict decided, stopping"
                            ),
                        },
                        "continue_": False,
                        "stopReason": "routing_resolved",
                    }
                if (
                    stop_at_stub
                    and not input_data.get("agent_id")
                    and (skill_name in _stub_skills or routing_resolved["v"])
                ):
                    return stop_at_stub_denial(
                        skill_name, tool_use_id, builtin_record, len(skills_invoked) - 1
                    )
                # Positive-test stub: record the hand-off, skip the callee's
                # execution, but let this run finish its own remaining work —
                # handing back the canned response when the caller reads one.
                if skill_name in _stub_skills:
                    return stub_denial(skill_name, _stub_skills[skill_name])
        elif (
            tool_name in SPAWN_TOOL_NAMES
            and not input_data.get("agent_id")
            and (_spawned := (input_data.get("tool_input") or {}).get("subagent_type"))
            in _short_circuit
        ):
            # Negative-test routing short-circuit, agent form. The Skill branch
            # above is the original; this is its twin for a callee that has since
            # been CONVERTED to an agent. Without it such a negative can never
            # resolve -- `skills_invoked` records Skill calls only, so the run ends
            # with an empty list and the routing verdict reads as "went nowhere".
            # That is how `ut_init_project_009` broke: project-status became an
            # agent in #3092 (2026-10-03) and the next init-project run was three
            # days later. The stub path already had this twin (issue #2825); the
            # routing path did not.
            skills_invoked.append(_spawned)
            routing_resolved["v"] = True
            routing_resolved["tool_use_id"] = tool_use_id
            return {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": (
                        f"negative-test routing to agent {_spawned!r} "
                        f"observed; verdict decided, stopping"
                    ),
                },
                "continue_": False,
                "stopReason": "routing_resolved",
            }
        elif (
            stop_at_stub
            and tool_name in SPAWN_TOOL_NAMES
            and not input_data.get("agent_id")
            and (
                (input_data.get("tool_input") or {}).get("subagent_type") in _stub_skills
                or routing_resolved["v"]
            )
        ):
            agent = (input_data.get("tool_input") or {}).get("subagent_type") or ""
            return stop_at_stub_denial(agent, tool_use_id, builtin_record, None)
        elif (builtin_denial := builtin_spawn_denial(input_data)) is not None:
            # The shipped hook's deny of a built-in agent type on the main thread,
            # before any stub: production never runs one in a plugin agent's place.
            return builtin_denial
        elif (
            (stub_text := spawn_stub_text(tool_name, input_data, _stub_agents)) is not None
            # Last on purpose: the short-circuit, the stop and an explicit stub's
            # canned text all win over the default (#3568).
            or (
                stub_text := default_spawn_stub_text(
                    tool_name, input_data, _live_agents, _stub_skills
                )
            ) is not None
        ):
            # The callee never runs: a no-op agent does, and `posttool_hook`
            # hands its caller `stub_text` as that agent's return (skill_stubs.py).
            _stub_returns[tool_use_id] = fill_stub_fields(stub_text, input_data.get("tool_input"))
            _stub_inputs[tool_use_id] = dict(input_data.get("tool_input") or {})
            return stub_spawn_rewrite(input_data.get("tool_input"))
        # Per-context tool policy: deny a subagent-only tool (see
        # context_policy.SUBAGENT_ONLY_TOOLS — image_read and the shipped hook's
        # AGENT_ONLY_TOOLS; `extraction_append` left the set in issue #2937) on
        # the main thread UNLESS this skill declared it itself. That exemption is
        # now REACHED rather than theoretical: record-extraction declares
        # `extraction_append` and calls it from the main thread. Checked BEFORE
        # the max_tool_calls counter — a denied call never executes, so it
        # shouldn't consume the budget (same ordering rationale as the e2e
        # tree-read block).
        violation = subagent_only_violation(input_data, declared_tools)
        if violation:
            blocked_context_calls.append(
                {
                    "tool": violation,
                    "args": dict(input_data.get("tool_input") or {}),
                }
            )
            return subagent_only_denial(violation)
        if (never := main_thread_denial(input_data)) is not None:
            blocked_context_calls.append(
                {
                    "tool": bare_tool_name(input_data.get("tool_name") or ""),
                    "args": dict(input_data.get("tool_input") or {}),
                }
            )
            return never
        # Protected-file lockdown: deny a raw Write/Edit/NotebookEdit to
        # research.json / tree.gedcomx.json — creates included — which must go
        # through the MCP writer tools that validate before persisting (issue
        # #1493). Denies identically to the three shipping copies (no
        # bootstrap-create exemption): `project_create` (#1690) now seeds both
        # files in one validated call, so no skill raw-creates them. The decision
        # (protected basename? — with the never-raise fail-open) lives in the
        # unit-tested `protected_file_denial`; here we only record the block.
        # Checked BEFORE the max_tool_calls counter for the same reason as the
        # block above — a denied call never executes, so it must not consume the
        # budget.
        protected_denial = protected_file_denial(
            tool_name, input_data.get("tool_input")
        )
        if protected_denial is not None:
            blocked_protected_writes.append(
                {
                    "tool": tool_name,
                    "args": dict(input_data.get("tool_input") or {}),
                }
            )
            return protected_denial
        # Section-ownership lockdown: deny a `research_append` op the SHIPPED
        # ownership rule refuses — reached through `context_policy`'s re-export of
        # the hook's own predicate, never a second copy of the maps (a copy of
        # this rule drifted once already; see
        # test_no_unregistered_copy_of_the_lockdown_exists).
        #
        # This plane called the predicate nowhere until issue #2022, while the e2e
        # orchestrator, Cowork and the hosted path all bound it. What that cost is
        # PREVENTION, not detection: the universal test_ownership_table already
        # fails such a run after the fact, but cannot stop the write landing (see
        # the field's own comment above). Checked BEFORE the
        # max_tool_calls counter for the same reason as the two blocks above: a
        # denied call never executes, so it must not consume the budget.
        #
        # The decision (which arm, and the caller identity) lives in the
        # unit-tested predicate; the payload text comes from
        # `owned_section_denial`, which branches on `rule` rather than on the
        # shape of the section string — a `declaration` denial carries a dotted
        # `section.field` that keys neither owner map.
        # isinstance-guarded for consistency with the two neighbours: the shipped
        # hook checks this before calling owner_denied, and protected_file_denial
        # above guards it internally. A truthy non-dict raises inside the
        # predicate. Not shown to be reachable — the SDK catches the exception
        # rather than killing the run — so this is consistency, not a bug fix.
        raw_input = input_data.get("tool_input")
        denied = owner_denied(
            tool_name, raw_input if isinstance(raw_input, dict) else {}, input_data
        )
        if denied is not None:
            section, rule, caller = denied
            blocked_owned_section_writes.append(
                {
                    "tool": tool_name,
                    "args": dict(input_data.get("tool_input") or {}),
                    "section": section,
                    "rule": rule,
                    "caller": caller,
                }
            )
            return owned_section_denial(denied)
        # Count MCP tool calls toward max_tool_calls. Block over-limit calls
        # with a permission deny so the SDK doesn't actually execute them; the
        # outer loop reads tool_call_count after the iteration ends and sets
        # aborted_reason.
        if tool_name.startswith("mcp__"):
            tool_call_count["n"] += 1
            if tool_call_count["n"] > max_tool_calls:
                return {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": (
                            f"max_tool_calls ({max_tool_calls}) exceeded"
                        ),
                    },
                    "continue_": False,
                    "stopReason": "max_tool_calls",
                }
        return foreground_rewrite(tool_name, input_data.get("tool_input")) or {}

    options = ClaudeAgentOptions(
        cwd=str(workspace),
        # v1.5 reverts to "project" only. The earlier ["user", "project"]
        # tried to match production Cowork fidelity, but production runs
        # in a fresh VM where ~/.claude/ is a known clean state — eval
        # runs on developer machines where ~/.claude/skills/ may contain
        # arbitrary custom skills that contaminate routing tests and make
        # outcomes depend on whoever happens to run the suite. Eval needs
        # reproducibility across machines and CI; "project" only achieves
        # that. The spec was updated to match.
        setting_sources=["project"],
        mcp_servers={"genealogy": mock_server},
        # Only the genealogy mock — ignore every other MCP source the CLI would
        # otherwise load. Without this, a run under subscription auth inherits the
        # developer's claude.ai account connectors (`mcp__claude_ai_Claude_Docs__*`,
        # Google_Drive, Slack, …); the model reaches for one, the genealogy mock
        # can't match it, and the run aborts with `unmatched_tool_call` — a spurious
        # failure that has nothing to do with the skill (locality-guide ut_003).
        # `setting_sources=["project"]` does not cover these; account connectors
        # arrive through the login, not settings.json.
        strict_mcp_config=True,
        allowed_tools=allowed_tools,
        disallowed_tools=disallowed_tools,
        # bypassPermissions auto-approves all path-level permission checks.
        # Tool-level access control is still enforced by allowed_tools /
        # disallowed_tools — dangerous tools (Bash, WebFetch, etc.) and
        # out-of-allowlist MCP tools remain blocked. The original "dontAsk"
        # mode denied Write/Edit in Claude Code >=2.1 even when those tools
        # were listed in allowed_tools, because dontAsk also blocks
        # path-level approval prompts that Write/Edit require.
        permission_mode="bypassPermissions",
        model=model,
        effort=effort,
        max_turns=max_turns,
        env=env_for_sdk(auth, tool_search=tool_search),
        hooks={
            "PreToolUse": [HookMatcher(matcher=None, hooks=[pretool_hook])],
            "PostToolUse": [HookMatcher(matcher=None, hooks=[posttool_hook])],
            # Issue #4011: the sentence every production path carries, added as Cowork does.
            "UserPromptSubmit": [HookMatcher(matcher=None, hooks=[sources_note_hook])],
        },
        # Intercept the CLI subprocess stderr so we can drop teardown noise
        # (see _filter_cli_stderr) instead of letting it flood the console on
        # aborted runs. Setting this is also what makes the SDK pipe stderr.
        stderr=_filter_cli_stderr,
    )

    text_chunks: list[str] = []
    attempted_mcp_calls: list[dict[str, Any]] = []
    usage: dict[str, Any] = {}
    # Turns counted as they stream, NOT read back off the ResultMessage.
    # `usage` is populated only in the ResultMessage branch below, and a
    # wall-clock timeout cancels this coroutine before that message ever
    # arrives — so on the timeout path `usage` is always `{}` and cannot tell
    # a run that did work from one that never started. This counter is the
    # only progress signal that survives cancellation, and the retry guard
    # in the orchestrator depends on it (`_is_zero_progress_timeout`).
    # A mutable holder because the nested consumer rebinds `usage` wholesale.
    turns_seen: dict[str, int] = {"n": 0}
    # True once the AssistantMessage carrying the denied hand-off has been
    # scanned. The stop needs it because `routing_resolved["v"]` alone does
    # not say WHERE in the stream we are: under the early-hook ordering the
    # flag is already up while messages that PRECEDE the hand-off are still
    # arriving, and stopping on one of those drops the hand-off entirely.
    handoff_seen: dict[str, bool] = {"v": False}
    # A `stop_at_stub` run stops at the model's next turn, not at the hand-off
    # message. The CLI streams one block per AssistantMessage, so a second
    # hand-off in the same turn arrives as a message of its own, and its hook
    # can run after the first one's. Stopping at the hand-off message, or
    # reading that block as the model's reaction, ended the run before its
    # hook ran, and the validators never saw it. Every block of one turn
    # carries that API response's `message_id`, and the next turn cannot begin
    # until every hook of this one has returned, so the first main-thread
    # message with another id is the reaction. With no id to compare, the
    # first main-thread tool result after the hand-off marks the turn's end.
    # `tool_ids` holds the id of every call in a main-thread message of the
    # hand-off's turn; a denied hand-off outside it belongs to the next turn.
    handoff_turn: dict[str, Any] = {
        "message_id": None, "results_seen": False, "tool_ids": set()
    }

    def after_handoff_turn(message: Any) -> bool:
        message_id = getattr(message, "message_id", None)
        if message_id is not None and handoff_turn["message_id"] is not None:
            return message_id != handoff_turn["message_id"]
        return handoff_turn["results_seen"]

    # See SkillRunResult.suppressed_post_deny_calls.
    suppressed_post_deny_calls: list[dict[str, Any]] = []
    # Set on the routing short-circuit path when no ResultMessage arrived, so
    # output_tokens: 0 there is legible as "no real count exists" rather than
    # "the skill used no tokens" (issue #2189). A mutable holder, not read
    # straight off routing_resolved["v"]: guarded on `usage` being empty at
    # the point it is set, so a genuine trailing ResultMessage (raced ahead of
    # the flag becoming visible) is never mistaken for one that never arrived.
    no_result_message_flag: dict[str, bool] = {"v": False}
    # Rate-limit evidence, collected from all three places the SDK offers it and
    # recorded whether or not any fired. Every key stays present-but-None on a
    # healthy run so a future occurrence shows which signals a real subscription
    # quota actually emits — that question is currently unverified and cannot be
    # settled by forcing a quota on demand.
    rate_limit_signals: dict[str, Any] = {
        "api_error_status": None,
        "assistant_error": None,
        "rate_limit_status": None,
        "resets_at": None,
        "rate_limit_type": None,
    }
    aborted_reason: str | None = None
    error: str | None = None
    # The open_query() async generator, hoisted so the finally below can close
    # it deterministically on every exit path (see that finally for why).
    iterator: Any = None
    silence_window: float = sdk_message_silence_seconds

    async def _consume_messages():
        nonlocal usage, error, aborted_reason, iterator, silence_window
        # Manual iteration so each `__anext__()` can be wrapped in a
        # per-message silence watchdog. The SDK has no internal
        # generation-side timeout — once the control-channel
        # `initialize` succeeds, an upstream API stall mid-generation
        # would otherwise consume the entire `max_wall_clock_seconds`
        # budget before aborting. This watchdog fires faster and emits
        # a distinguishable `sdk_stream_silence` reason that the
        # orchestrator retries.
        iterator = open_query(prompt=user_message, options=options).__aiter__()
        open_tasks: set[str] = set()
        while True:
            silence_window = (
                max(sdk_message_silence_seconds, SUBAGENT_TASK_SILENCE_SECONDS)
                if open_tasks
                else sdk_message_silence_seconds
            )
            try:
                message = await asyncio.wait_for(
                    iterator.__anext__(),
                    timeout=silence_window,
                )
            except StopAsyncIteration:
                return
            except asyncio.TimeoutError:
                raise _LimitExceeded("sdk_stream_silence")
            if isinstance(message, TaskStartedMessage):
                open_tasks.add(message.task_id)
            elif isinstance(message, TaskNotificationMessage) or (
                isinstance(message, TaskUpdatedMessage)
                and message.status in TERMINAL_TASK_STATUSES
            ):
                open_tasks.discard(message.task_id)
            if (
                isinstance(message, SystemMessage)
                and getattr(message, "subtype", None) == "init"
            ):
                # The init message is the only carrier of `slash_commands`, and
                # nothing else in the stream shows a command was registered
                # (#3116 Step 0). Filtered on `subtype` because SystemMessage
                # covers several kinds, and `isinstance(data, dict)` because a
                # non-mapping `data` on some other subtype would otherwise
                # raise inside the stream loop and abort a paid run.
                data = getattr(message, "data", None)
                cmds = data.get("slash_commands") if isinstance(data, dict) else None
                if isinstance(cmds, list):
                    slash_commands_seen.extend(
                        c for c in cmds if isinstance(c, str)
                    )
            if isinstance(message, RateLimitEvent):
                # The CLI emits this whenever rate-limit state transitions. It
                # is in the SDK's Message union and streamed straight past this
                # loop until now — `status == "rejected"` is the limit actually
                # being hit, as opposed to `allowed_warning` approaching it.
                info = message.rate_limit_info
                rate_limit_signals["rate_limit_status"] = getattr(info, "status", None)
                rate_limit_signals["resets_at"] = getattr(info, "resets_at", None)
                rate_limit_signals["rate_limit_type"] = getattr(
                    info, "rate_limit_type", None
                )
            elif isinstance(message, AssistantMessage):
                turns_seen["n"] += 1
                # One of the AssistantMessageError literals; "rate_limit" is the
                # one that matters here. Absent on a healthy turn.
                if getattr(message, "error", None):
                    rate_limit_signals["assistant_error"] = message.error
                # Collected per-turn, not appended to text_chunks block by
                # block: multiple TextBlocks in one AssistantMessage are the
                # same utterance, but two different AssistantMessages are two
                # different turns and must not run together (issue #2189 —
                # measured at 4a6cfad44 over every committed run log under
                # eval/runlogs/unit/ (`git ls-files`, no `.ann.json`): 1,385
                # of 1,755 texted runs carried a word-final ./!/?/` against a
                # capital with no boundary between them).
                turn_text_parts: list[str] = []
                # True when THIS message carries the ToolUseBlock the hook
                # denied for routing. Checking message CONTENT rather than
                # the routing_resolved["v"] flag alone is what makes the stop
                # point exact: the flag can already be true by the time a
                # LATER message (the model reacting to the denial) streams
                # in, and stopping on "whatever arrives next" would record
                # that reaction as the skill's own turns and text (review of
                # #2189, round 2).
                routed_call_seen = False
                # A subagent's own messages carry the spawn's id here. Like the
                # hook arms, which skip a call carrying `agent_id`, the stop
                # reads only the main thread's.
                main_thread = getattr(message, "parent_tool_use_id", None) is None
                # Held per-turn rather than appended straight through: a turn
                # that turns out to be the model's reaction to the deny is not
                # the skill's own work and must not reach the run log.
                #
                # This suppresses the ATTEMPT record, and the orchestrator's
                # `unmatched_tool_call` abort reads that list — so in principle
                # a hallucinated tool name issued in the reaction turn would go
                # unseen. NOT settled by the two verification runs: both had
                # `tool_calls` empty, which a reaction turn that made no call at
                # all explains just as well, and the suppressed attempts are in
                # no field of the run log to tell the two apart. Accepted for
                # now because keeping them would fire an `uncovered_tool_call`
                # advisory on any short-circuited negative test whose reaction
                # turn does call a tool, and a reaction call to an unregistered
                # name would trip the Type-1 `unmatched_tool_call` ABORT. The
                # reverse would be real too -- a reaction call that executes
                # and matches a fixture raises `covered` while `attempted`
                # stays suppressed, so `len(attempted) > covered` could mask an
                # uncovered call from an EARLIER turn. Both are closed by
                # RECORDING what is suppressed rather than dropping it: the
                # orchestrator's gate counts these on the attempted side and
                # scans them for unregistered names, while `_build_warnings`
                # still reads `attempted_mcp_calls` alone so no advisory fires
                # on a deliberately stopped run (issue #2740).
                turn_mcp_calls: list[dict[str, Any]] = []
                for block in message.content:
                    if isinstance(block, TextBlock):
                        turn_text_parts.append(block.text)
                    elif isinstance(block, ToolUseBlock):
                        # Matched by NAME first, and by the hook's id only as a
                        # fallback. An id-first match is what broke this stop:
                        # under the ordering where the SDK delivers the message
                        # before running PreToolUse for it, routing_resolved is
                        # still empty here, so no id is available to match and
                        # the hand-off message scans clean.
                        if (
                            block.name == "Skill"
                            and read_skill_tool_input(dict(block.input or {}))[0]
                            in _short_circuit
                        ) or (
                            # the agent twin of the line above, for a converted callee
                            block.name in SPAWN_TOOL_NAMES
                            and (dict(block.input or {})).get("subagent_type")
                            in _short_circuit
                        ) or (
                            routing_resolved["tool_use_id"] is not None
                            and block.id == routing_resolved["tool_use_id"]
                        ) or (
                            # By name too, for the ordering where the hook has
                            # not run yet; only on the main thread, since a
                            # subagent's call is never the hand-off. Which
                            # message ends the hand-off's turn is decided by
                            # `after_handoff_turn`, not by this match.
                            stop_at_stub
                            and main_thread
                            and is_stubbed_handoff(block, _stub_skills)
                        ):
                            routed_call_seen = True
                        if block.name in SPAWN_TOOL_NAMES:
                            subagent = (dict(block.input or {})).get("subagent_type")
                            if isinstance(subagent, str) and block.id:
                                _spawn_ids[block.id] = subagent
                        if block.name.startswith("mcp__"):
                            turn_mcp_calls.append(
                                {"tool": block.name, "args": dict(block.input or {})}
                            )
                # The hook fires either before or after the message carrying
                # the call it denies, and the stop has to survive both. When
                # the flag is already up and THIS message is not the hand-off,
                # the message is the model reacting to the deny: it is not the
                # skill's turn, so nothing from it is recorded and the turn it
                # was already counted as is given back. On a `stop_at_stub`
                # run, a later block of the hand-off's own turn is still the
                # skill's turn; only a message of the next turn is the
                # reaction (`handoff_turn` above).
                if stop_at_stub:
                    post_routing_reaction = (
                        routing_resolved["v"]
                        and handoff_seen["v"]
                        and main_thread
                        and after_handoff_turn(message)
                    )
                else:
                    post_routing_reaction = (
                        routing_resolved["v"] and handoff_seen["v"] and not routed_call_seen
                    )
                if routed_call_seen and not handoff_seen["v"]:
                    handoff_turn["message_id"] = getattr(message, "message_id", None)
                if routed_call_seen:
                    handoff_seen["v"] = True
                if (
                    stop_at_stub
                    and main_thread
                    and handoff_seen["v"]
                    and not post_routing_reaction
                ):
                    handoff_turn["tool_ids"].update(
                        b.id for b in message.content
                        if isinstance(b, ToolUseBlock) and b.id
                    )
                if post_routing_reaction:
                    turns_seen["n"] -= 1
                    suppressed_post_deny_calls.extend(turn_mcp_calls)
                    # Withheld from text_chunks — it is not the skill's own
                    # utterance — but still handed to the quota classifier
                    # below. A subscription rejection reaches us as PROSE as
                    # often as as a RateLimitEvent, and this turn is exactly
                    # where it lands when the model is cut off right after the
                    # deny. Dropping it outright let #2192's suite breaker
                    # miss a real quota and keep submitting.
                    suppressed_text = "".join(turn_text_parts)
                else:
                    suppressed_text = ""
                    attempted_mcp_calls.extend(turn_mcp_calls)
                    if turn_text_parts:
                        text_chunks.append("".join(turn_text_parts))
                # Per-turn input-token cap, post-hoc: the SDK exposes usage
                # on the AssistantMessage *after* the model returned, so
                # the offending turn was already billed. This still catches
                # runaway context growth between turns — but doesn't prevent
                # the over-budget call itself. See module docstring.
                #
                # Not applied to a suppressed post-deny reaction. That turn
                # carries the largest context of the run -- the hand-off
                # context plus the deny -- so it is the likeliest of any to
                # breach the cap, and it is the one turn this loop has just
                # declared is not the skill's own work: nothing from it
                # reaches text_chunks, attempted_mcp_calls, or turns_seen.
                # Aborting on it would fail a run whose routing verdict was
                # already captured, on the content of a turn that is about to
                # be discarded, two lines before the stop that discards it.
                if message.usage and not post_routing_reaction:
                    turn_input = int(
                        message.usage.get("input_tokens", 0) or 0
                    )
                    if turn_input > max_input_tokens_per_turn:
                        raise _LimitExceeded("max_input_tokens_per_turn")
                # A `stop_at_stub` run never stops at the hand-off message
                # itself: the rest of that turn, and its hooks, come first.
                stop_here = post_routing_reaction or (
                    routed_call_seen and not stop_at_stub
                )
                if routing_resolved["v"] and stop_here:
                    # Negative-test routing short-circuit: the hook denied the
                    # correct-skill launch when it saw the ToolUseBlock and set
                    # routing_resolved. Keyed on the flag, never on this message
                    # carrying the call, so the stop is reached under either
                    # hook/message ordering; `post_routing_reaction` above is
                    # what keeps the stop point exact in the late-hook case.
                    #
                    # The SDK does NOT honor
                    # the hook's `continue_: False` to end the run (it just
                    # retries other tools), so we stop consuming here — the
                    # routing verdict is already captured in skills_invoked.
                    #
                    # A quota rejection can arrive as a RateLimitEvent BEFORE
                    # this message — rate_limit_signals is already populated
                    # in that case — and the classification below normally
                    # only runs from a ResultMessage, which this path never
                    # reaches. Check it here too: #2192's whole point is that
                    # the suite must stop submitting once a real subscription
                    # quota is hit, and it can only do that off
                    # aborted_reason, so a quota that happens to coincide with
                    # a routing short-circuit must not go undetected.
                    if aborted_reason is None and _looks_like_quota(
                        rate_limit_signals, None, "".join(text_chunks) + suppressed_text
                    ):
                        aborted_reason = QUOTA_ABORT_REASON
                        error = _format_quota_evidence(
                            rate_limit_signals, suppressed_text or None
                        )
                    # No ResultMessage will arrive on this path in the common
                    # case (the downstream skill never launched), so `usage`
                    # never gets its SDK-reported fields — UNLESS one already
                    # arrived from an earlier iteration before the flag became
                    # visible here, guarded against by checking `usage` is
                    # still empty before touching it, so a genuine
                    # ResultMessage's real num_turns is never overwritten by
                    # the manufactured count below. turns_seen counts every
                    # AssistantMessage regardless of exit path, the same
                    # counter the wall-clock-timeout path below uses for the
                    # identical reason. output_tokens has no real answer
                    # either way pre-ResultMessage; no_result_message_flag
                    # says so instead of leaving a fabricated 0
                    # indistinguishable from "the skill used no tokens."
                    if not usage:
                        usage["num_turns"] = turns_seen["n"]
                        no_result_message_flag["v"] = True
                    return
            elif isinstance(message, UserMessage):
                # Tool results stream back as ToolResultBlocks on a UserMessage.
                # Only a spawn's result is kept; every other tool's result is
                # already recorded by the mock (`tool_calls`) or is noise.
                result_blocks = message.content if isinstance(message.content, list) else []
                # The end of the hand-off turn when no `message_id` can say so
                # (`handoff_turn` above).
                if (
                    stop_at_stub
                    and handoff_seen["v"]
                    and getattr(message, "parent_tool_use_id", None) is None
                    and any(isinstance(b, ToolResultBlock) for b in result_blocks)
                ):
                    handoff_turn["results_seen"] = True
                for block in result_blocks:
                    if not isinstance(block, ToolResultBlock):
                        continue
                    subagent = _spawn_ids.get(block.tool_use_id)
                    if subagent is None:
                        continue
                    agent_returns.append(
                        {
                            "subagent_type": subagent,
                            "text": strip_agent_return_trailer(
                                _tool_result_text(block.content)
                            ),
                            **({"is_error": True} if block.is_error else {}),
                        }
                    )
            elif isinstance(message, ResultMessage):
                usage = {
                    "duration_ms": message.duration_ms,
                    "duration_api_ms": message.duration_api_ms,
                    "num_turns": message.num_turns,
                    "is_error": message.is_error,
                    "stop_reason": message.stop_reason,
                    "total_cost_usd": message.total_cost_usd,
                    "usage": message.usage,
                    # Per-model ledger, keyed by model id, each entry carrying
                    # inputTokens / outputTokens / cacheReadInputTokens /
                    # cacheCreationInputTokens. This is the authoritative token
                    # count: the CLI documents it as covering the same
                    # query-pipeline calls as `total_cost_usd` and sharing its
                    # lifecycle, whereas `usage` above may be a per-turn
                    # main-loop value. A skill that delegates to a plugin agent
                    # on its own `model:` pin shows up here as a second key and
                    # nowhere in `usage`. See orchestrator._skill_tokens.
                    "model_usage": message.model_usage,
                }
                rate_limit_signals["api_error_status"] = getattr(
                    message, "api_error_status", None
                )
                if message.is_error:
                    # ResultMessage.is_error is the SDK's signal for "the
                    # session ended in a recoverable API/auth/rate-limit
                    # failure." Treat it as an abort so the run doesn't
                    # get scored against the empty/partial output that
                    # landed before the failure.
                    #
                    # Split the rate-limit case back out of that bucket: a
                    # quota is NOT recoverable on this suite's timescale, and
                    # bucketing it under "error" retried it three times in
                    # seconds and then shipped the run as releasable (#2192).
                    error = _format_quota_evidence(
                        rate_limit_signals, message.result or message.stop_reason
                    )
                    if aborted_reason is None:
                        aborted_reason = (
                            QUOTA_ABORT_REASON
                            if _looks_like_quota(
                                rate_limit_signals,
                                message.result or message.stop_reason,
                                "".join(text_chunks),
                            )
                            else "error"
                        )
                if message.stop_reason == "max_turns":
                    aborted_reason = "max_turns"
            # No catch-all fallback keyed on routing_resolved["v"] alone, on
            # purpose: that flag can already be true on the very first
            # iteration (set during hook-driving, before any message is
            # delivered), so a check keyed on the flag alone — checked every
            # iteration regardless of message type — fires on whatever
            # happens to arrive first, not on the message that actually
            # carries the routed tool_use_id. Measured: a RateLimitEvent
            # arriving before the routed AssistantMessage tripped exactly
            # that, returning at turns_seen["n"] == 0 before the hand-off
            # message was ever processed. The AssistantMessage branch above
            # is the only correct stop point for a run that has one.
            #
            # The hook's tool_use_id is `str | None` on the SDK's own hook
            # request type (read with `.get()`), so there can in principle be
            # no id to key on. That case is covered inside the
            # AssistantMessage branch above, which matches the ToolUseBlock's
            # own Skill name against `_short_circuit` FIRST and falls back to
            # the id — not by a second flag-only check after the message is
            # processed. A flag-only check here still fires on whichever
            # message arrives first once the flag is set (e.g. an earlier
            # RateLimitEvent), dropping the hand-off exactly like the bug that
            # match fixes — reproduced and removed during review (round 3).
            #
            # The ordering where the hand-off is consumed BEFORE the hook runs
            # is closed, and closing it is what `handoff_seen` is for: the stop
            # keys on the flag only once the hand-off has actually been
            # scanned, so it cannot fire on a message that precedes it. What
            # stays open is the routed ToolUseBlock never appearing on the
            # stream at all; there the loop keeps consuming until the stream
            # ends naturally (StopAsyncIteration, a cap, or a timeout already
            # handle that case).

    start = time.perf_counter()
    try:
        await asyncio.wait_for(_consume_messages(), timeout=max_wall_clock_seconds)
    except asyncio.TimeoutError:
        aborted_reason = "max_wall_clock_seconds"
        error = f"wall-clock timeout after {max_wall_clock_seconds}s"
        # No ResultMessage arrived (the wait_for cancelled the consumer), so
        # `usage` is empty. Record the turns actually streamed so the caller
        # can tell a slow run from one that never started — without this the
        # orchestrator's zero-progress retry guard would fire on EVERY
        # wall-clock abort and retry slow tests until the attempt budget ran
        # out, at 3x the tokens.
        usage["num_turns"] = turns_seen["n"]
    except _LimitExceeded as e:
        aborted_reason = e.reason
        # Same reason as the wall-clock branch above: this path abandons the
        # stream mid-run, so no ResultMessage ever lands and `usage` is empty.
        # Without this the orchestrator reads num_turns 0 and cannot tell a run
        # that aborted after real work from one that never started. Guarded on
        # `usage` being empty so a ResultMessage that did arrive earlier keeps
        # its own SDK-reported count rather than this manufactured one.
        if not usage:
            usage["num_turns"] = turns_seen["n"]
        if e.reason == "sdk_stream_silence":
            error = (
                f"no SDK message received within "
                f"{silence_window}s — likely an upstream "
                f"API stall mid-generation"
            )
        else:
            error = f"{e.reason} exceeded"
    except Exception as e:  # pragma: no cover — exercised in e2e
        error = f"{type(e).__name__}: {e}"
        aborted_reason = _classify_exception_abort_reason(e)
    finally:
        teardown_started = time.perf_counter()
        # Close the stream while this event loop is still running. The SDK
        # stops the CLI subprocess only inside process_query's own `finally`;
        # on the routing short-circuit and _LimitExceeded paths we stop
        # between messages, so without this the CLI would be left to a
        # garbage-collection close that the synchronous judge and then
        # asyncio.run()'s shutdown cancel, orphaning it until the harness
        # exits. open_query hands back process_query itself, so close_query
        # reaches that `finally` and waits for the CLI to exit (about 10s at
        # most; harness/sdk_query.py). asyncio.wait_for has fully settled
        # _consume_messages by now, so no __anext__ is in flight and the close
        # can't race; close_query's bound keeps a stuck close from hanging the
        # worker thread.
        if iterator is not None:
            await close_query(iterator)

    # If the hook denied an MCP call past the limit, surface that as the abort.
    if aborted_reason is None and tool_call_count["n"] > max_tool_calls:
        aborted_reason = "max_tool_calls"
        error = f"max_tool_calls ({max_tool_calls}) exceeded"

    # A routing short-circuit is a deliberate, successful early stop — not a
    # failure. The SDK may surface the hook-initiated stop as an error/abort
    # on the trailing ResultMessage, so clear any such state and keep the
    # run clean. The downstream skill never ran; that's the whole point.
    #
    # Exempt a genuine subscription-quota classification from that clearing:
    # #2192 depends on aborted_reason surviving so the suite-level breaker can
    # see it and stop submitting. A real quota rejection is real regardless of
    # whether routing also happened to resolve on the same run — clearing it
    # here would silently discard the one signal that decision is made from.
    #
    # Only the SDK-surfaced "error" bucket is cleared. A harness-imposed cap --
    # max_turns, max_wall_clock_seconds, max_tool_calls, sdk_stream_silence,
    # max_input_tokens_per_turn -- cannot be fabricated by the hook's stop, and
    # clearing one is what hid the 2026-09-14 break for a week: ut_citation_003
    # (citation/v1_2026-09-18_21-06-39) ran the full 305.1s wall clock over 38
    # turns and was still logged `aborted_reason: null, outcome: pass`. Across
    # the 168 committed post-2026-09-14 negative runs, not one carries an abort
    # reason. The single alarm that would have caught this was being switched
    # off by the same flag the broken stop was keyed to.
    if routing_resolved["v"] and aborted_reason in (None, "error"):
        aborted_reason = None
        error = None

    # Measured to the start of the teardown, not to now: the close above waits
    # for the CLI to exit (about 10s at most), which is not time the skill ran, and
    # stopping here keeps the figure comparable with run logs from before the
    # close reached the CLI.
    duration_ms = (teardown_started - start) * 1000.0

    # A `stop_at_stub` run keeps a denied hand-off only if its call appeared in
    # a message of the hand-off's own turn. The hook records before it decides,
    # and the model's next turn can reach the hook before its message reaches
    # the loop, so its hand-offs were recorded as the skill's: the walk the stop
    # exists to cut off, failing `test_no_paired_skill_shortcut` on a run that
    # stopped correctly. A call with no id is kept, as before. Skipped when no
    # hand-off message was seen: a stream that ended before it arrived (an
    # abort, a cap) has no turn to measure against, and filtering would drop the
    # first hand-off, the run's routing evidence. Every denial is kept then, a
    # second one too: with no message, a same-turn shortcut and a next-turn walk
    # cannot be told apart. Done before the slash-command entry is inserted,
    # while every index still holds.
    if stop_at_stub and stop_denials and handoff_seen["v"]:
        turn_ids = handoff_turn["tool_ids"]
        dropped = [
            (record, index) for tool_use_id, record, index in stop_denials
            if tool_use_id is not None and tool_use_id not in turn_ids
        ]
        if dropped:
            dropped_records = [record for record, _ in dropped if record is not None]
            builtin_tool_calls[:] = [
                call for call in builtin_tool_calls
                if not any(call is record for record in dropped_records)
            ]
            dropped_indexes = {index for _, index in dropped if index is not None}
            skills_invoked[:] = [
                name for i, name in enumerate(skills_invoked) if i not in dropped_indexes
            ]

    # Index 0: `derive_activated` and `_compute_outcome` test membership, and
    # the judge's slot and the routing validators both read position. Inserted
    # after the stream because `slash_commands` only arrives with the init
    # message — never appended, which would put the entry point last.
    slash_entry = slash_skill_from_entry(
        user_message, slash_commands_seen, workspace / ".claude" / "skills"
    )
    if slash_entry:
        # Unconditional, because "recorded first" is the contract the spec and
        # every position-reading caller rest on. A `slash_entry not in
        # skills_invoked` guard looked like sensible de-duplication and broke
        # it: when the model ALSO reached the skill through a `Skill` call, the
        # entry point was left at whatever position that call produced. The two
        # are different events — entered-by-slash and called-as-a-tool — and
        # collapsing them loses the one this change exists to record.
        skills_invoked.insert(0, slash_entry)

    return SkillRunResult(
        # Turn-separated, not "".join: two AssistantMessages' text must not
        # run together (issue #2189). Each text_chunks entry is already one
        # turn's own TextBlocks joined with no separator (they're one
        # utterance); "\n\n" is the boundary between separate turns.
        text_response="\n\n".join(text_chunks),
        skills_invoked=skills_invoked,
        tool_calls=call_log,
        duration_ms=duration_ms,
        usage=usage,
        aborted_reason=aborted_reason,
        error=error,
        attempted_mcp_calls=attempted_mcp_calls,
        blocked_context_calls=blocked_context_calls,
        blocked_owned_section_writes=blocked_owned_section_writes,
        blocked_protected_writes=blocked_protected_writes,
        registered_mcp_tools=set(tools_by_name.keys()),
        unread_skill_calls=unread_skill_calls,
        slash_entry_skill=slash_entry,
        builtin_tool_calls=builtin_tool_calls,
        agent_returns=agent_returns,
        no_result_message=no_result_message_flag["v"],
        suppressed_post_deny_calls=suppressed_post_deny_calls,
    )
