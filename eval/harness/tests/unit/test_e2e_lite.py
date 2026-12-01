"""Lite runs (e2e-test-spec §17): the runner, its tool surface and denials, the
session-start check, the prompt, the reply and the run log. Offline: the SDK stream is
faked, so there is no session and no model call."""
from __future__ import annotations

import asyncio
import inspect
import json
from pathlib import Path

import pytest
from claude_agent_sdk import (
    AssistantMessage,
    ResultMessage,
    SystemMessage,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)

from e2e import lite, orchestrator, run_lite
from e2e.orchestrator import load_fixture


def _stub_auth(monkeypatch):
    from harness.auth import AuthConfig

    monkeypatch.setattr(
        run_lite,
        "resolve_auth",
        lambda: AuthConfig(skill_runner_mode="api_key", api_key="x", detail="stub"),
    )


def _fixture_dir(tmp_path: Path, *, pid: str = "KNS4-P6W", caps=None, blocked=None) -> Path:
    d = tmp_path / "fixtures" / "fx"
    d.mkdir(parents=True)
    fixture = {
        "id": "fx",
        "name": "fx",
        "source_pid": pid,
        "researcher_question": "Who were Kenneth Werner Quass's parents?",
        "tags": {},
        "model": {"judge": "claude-haiku-4-5-20251001"},
        "caps": caps or {},
    }
    if blocked:
        fixture["blocked_tools"] = blocked
    (d / "fixture.json").write_text(json.dumps(fixture), encoding="utf-8")
    (d / "starting-research.json").write_text(json.dumps({"project": {}}), encoding="utf-8")
    (d / "starting-tree.gedcomx.json").write_text(json.dumps({"persons": []}), encoding="utf-8")
    (d / "expected-findings.json").write_text(
        json.dumps({"findings": [{"id": "f1", "type": "relationship", "description": "father", "required": True}]}),
        encoding="utf-8",
    )
    return d


class _Stream:
    """Drives the run's PreToolUse hook with scripted inputs, then yields messages."""

    def __init__(self, hook, hook_inputs, messages, sink):
        self._hook, self._inputs, self._messages, self._sink = hook, hook_inputs, messages, sink
        self._started, self.i = False, 0

    def __aiter__(self):
        return self

    async def __anext__(self):
        if not self._started:
            self._started = True
            for label, inp in self._inputs:
                self._sink[label] = await self._hook(inp, "tool-use-id", None)
        if self.i >= len(self._messages):
            raise StopAsyncIteration
        self.i += 1
        return self._messages[self.i - 1]

    async def aclose(self):
        return None


def _result(**over):
    kw = dict(subtype="result", duration_ms=4200, duration_api_ms=4000, is_error=False, num_turns=3, session_id="S1")
    kw.update(over)
    return ResultMessage(**kw)


def _init(tools=None):
    data = {"session_id": "S1"}
    if tools is not None:
        data["tools"] = tools
    return SystemMessage(subtype="init", data=data)


def _turn(tmp_path, monkeypatch, *, inputs=(), messages=None, caps=None, blocked=None, deny=()):
    """Run `run_lite_turn` against a fake stream. Returns (record, hook returns, options)."""
    _stub_auth(monkeypatch)
    sink: dict = {}
    seen: dict = {}

    def fake_open_query(*, prompt, options):
        seen["options"], seen["prompt"] = options, prompt
        hook = options.hooks["PreToolUse"][0].hooks[0]
        return _Stream(hook, list(inputs), messages if messages is not None else [_init(), _result()], sink)

    monkeypatch.setattr(run_lite, "open_query", fake_open_query)
    fixture = load_fixture(_fixture_dir(tmp_path, caps=caps, blocked=blocked))
    ws = tmp_path / "ws"
    ws.mkdir()
    record = asyncio.run(run_lite.run_lite_turn(
        fixture=fixture, prompt="Q", workspace=ws, mcp_server_entry=Path("dummy"),
        denied=lite.denied_tools(deny),
    ))
    return record, sink, seen["options"]


def _call(tool, **args):
    return {"tool_name": tool, "tool_input": args}


# ── the lead's decisions, pinned ─────────────────────────────────────────────


def test_the_answer_hiding_denials_are_the_leads_seven():
    assert set(lite.ANSWER_HIDING_DENIALS) == {
        "person_search", "person_record_matches", "person_person_matches",
        "record_person_matches", "source_attachments", "person_quality", "tree_gaps",
    }


def test_the_starting_tree_tools_are_refused_until_the_engine_serves_them():
    assert set(lite.STARTING_TREE_TOOLS) == {"person_read", "person_ancestors"}
    assert set(lite.STARTING_TREE_TOOLS) <= set(lite.denied_tools())


def test_the_runner_adds_no_path_to_the_orchestrator():
    """A runner of its own (lead, 2026-12-01): the orchestrator's old-stack path is
    being deleted, so a lite branch in it would go with it."""
    assert "lite" not in inspect.signature(orchestrator._run_agent).parameters
    assert not hasattr(orchestrator, "run_lite_turn")


# ── DENY= ───────────────────────────────────────────────────────────────────


def test_deny_adds_to_the_answer_hiding_set_once_each_in_order():
    denied = lite.denied_tools(lite.parse_deny("wiki_search, census_children_gap,wiki_search"))
    assert denied[: len(lite.ANSWER_HIDING_DENIALS)] == lite.ANSWER_HIDING_DENIALS
    assert denied[-2:] == ("wiki_search", "census_children_gap")
    assert lite.denied_tools(lite.parse_deny("tree_gaps")) == lite.denied_tools()


@pytest.mark.parametrize("raw", ["", None, " , ,"])
def test_an_empty_deny_adds_nothing(raw):
    assert lite.parse_deny(raw) == ()


@pytest.mark.parametrize("raw", ["mcp__genealogy__person_read", "Person_Read", "person read", "person-read"])
def test_deny_refuses_a_name_that_is_not_a_bare_tool_name(raw):
    with pytest.raises(ValueError, match="bare tool names"):
        lite.parse_deny(raw)


# ── the options ─────────────────────────────────────────────────────────────


def test_lite_options_carry_no_plugin_and_no_builtin_tools(tmp_path, monkeypatch):
    _stub_auth(monkeypatch)

    async def hook(*_a):
        return {}

    opts = run_lite.build_lite_options(
        workspace=tmp_path, mcp_server_entry=Path("dummy"), model="claude-opus-5-5",
        effort=None, max_turns=40, max_budget_usd=3.5, pretool_hook=hook,
    )
    assert opts.tools == []
    assert opts.setting_sources == []
    assert opts.allowed_tools == ["mcp__genealogy"]
    assert set(lite.BUILTIN_BACKSTOP) <= set(opts.disallowed_tools)
    assert opts.env.get("ENABLE_TOOL_SEARCH") in ("false", "0")
    assert opts.permission_mode == "dontAsk"
    assert opts.max_budget_usd == 3.5
    assert opts.model == "claude-opus-5-5"
    assert opts.effort is None  # the CLI's own, not the plugin's main-thread "low"
    assert set(opts.hooks) == {"PreToolUse"}
    assert opts.strict_mcp_config is True


# ── prompt and reply ────────────────────────────────────────────────────────


def test_the_prompt_is_the_question_and_the_familysearch_id():
    assert lite.lite_prompt("Who were X's parents? ", "KNS4-P6W") == (
        "Who were X's parents?\n\nThe subject's FamilySearch ID is KNS4-P6W."
    )


@pytest.mark.parametrize("pid", [None, "", "PID-TODO", "pid-todo-later", "  "])
def test_a_placeholder_id_leaves_the_question_alone(pid):
    assert lite.real_pid(pid) is None
    assert lite.lite_prompt("Q?", lite.real_pid(pid)) == "Q?"


def test_the_final_reply_is_every_main_thread_text_after_the_last_tool_call():
    narration = [
        {"kind": "assistant", "thread": "main", "text": "Let me search.", "tool_calls_before": 0},
        {"kind": "assistant", "thread": "main", "text": "Father: Ralph Quass (1917 birth record).", "tool_calls_before": 2},
        {"kind": "blocked", "text": "denied", "tool_calls_before": 2},
        {"kind": "assistant", "thread": "sub", "text": "subagent text", "tool_calls_before": 2},
        {"kind": "assistant", "thread": "main", "text": "Hope this helps.", "tool_calls_before": 2},
    ]
    assert lite.final_reply(narration, 2) == "Father: Ralph Quass (1917 birth record).\n\nHope this helps."


def test_no_text_after_the_last_tool_call_is_no_reply():
    narration = [{"kind": "assistant", "thread": "main", "text": "searching", "tool_calls_before": 0}]
    assert lite.final_reply(narration, 1) is None
    assert lite.final_reply(None, 0) is None


@pytest.mark.parametrize(
    "listed, extras",
    [
        (None, []),
        ([], []),
        (["mcp__genealogy__record_search"], []),
        (["mcp__genealogy__record_search", "Bash"], ["Bash"]),
        (["mcp__claude_ai_Gmail__search"], ["mcp__claude_ai_Gmail__search"]),
    ],
)
def test_a_session_may_list_few_server_tools_but_nothing_else(listed, extras):
    assert lite.off_surface_tools(listed) == extras


@pytest.mark.parametrize(
    "calls, failed",
    [
        ([], False),
        ([{"tool": "mcp__genealogy__record_search", "is_error": True}], True),
        ([{"tool": "mcp__genealogy__record_search", "is_error": True},
          {"tool": "mcp__genealogy__record_read", "is_error": False}], False),
        ([{"tool": "mcp__genealogy__person_search", "is_error": True}], False),
    ],
)
def test_a_run_is_research_only_if_some_allowed_call_succeeded(calls, failed):
    assert lite.every_usable_call_failed(calls, lite.denied_tools()) is failed


@pytest.mark.parametrize(
    "name, is_log",
    [
        ("run-2026-12-01_09-30-00.json", True),
        ("run-2026-12-01_09-30-00.ann.json", False),
        ("run-2026-12-01_09-30-00.final-reply.md", False),
        ("notes.json", False),
    ],
)
def test_only_the_run_itself_reads_as_a_run(name, is_log):
    assert lite.is_lite_log(Path(name)) is is_log


# ── the run, through run_lite_turn ──────────────────────────────────────────


def test_a_run_uses_the_lite_options(tmp_path, monkeypatch):
    _, _, options = _turn(tmp_path, monkeypatch)
    assert options.tools == [] and options.setting_sources == []
    assert set(options.hooks) == {"PreToolUse"}


@pytest.mark.parametrize("tool", [*lite.ANSWER_HIDING_DENIALS, *lite.STARTING_TREE_TOOLS])
def test_every_denied_tool_is_refused_and_recorded(tmp_path, monkeypatch, tool):
    record, sink, _ = _turn(tmp_path, monkeypatch, inputs=[("c", _call(lite.MCP_PREFIX + tool, personId="KNS4-P6W"))])
    out = sink["c"]["hookSpecificOutput"]
    assert out["permissionDecision"] == "deny"
    assert "record_search" in out["permissionDecisionReason"]
    assert record["blocked_tree_reads"] == [{"tool": tool, "args": {"personId": "KNS4-P6W"}, "blocked_by": "lite"}]


def test_a_deny_flag_tool_is_refused(tmp_path, monkeypatch):
    record, sink, _ = _turn(tmp_path, monkeypatch, inputs=[("w", _call("mcp__genealogy__wiki_search"))], deny=("wiki_search",))
    assert sink["w"]["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert record["blocked_tree_reads"][0]["tool"] == "wiki_search"


@pytest.mark.parametrize("tool", ["Bash", "WebFetch", "mcp__other__x"])
def test_a_tool_off_the_genealogy_server_is_refused(tmp_path, monkeypatch, tool):
    record, sink, _ = _turn(tmp_path, monkeypatch, inputs=[("c", _call(tool))])
    assert sink["c"]["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert record["blocked_context_calls"][0]["blocked_by"] == "lite_surface"


def test_an_allowed_tool_runs_and_counts_toward_the_cap(tmp_path, monkeypatch):
    _, sink, _ = _turn(
        tmp_path, monkeypatch,
        inputs=[(f"c{i}", _call("mcp__genealogy__record_search", surname="Quass")) for i in range(3)],
        caps={"tool_calls": 2},
    )
    assert sink["c0"] == {} and sink["c1"] == {}
    assert sink["c2"]["stopReason"] == "max_tool_calls"


def test_the_fixtures_own_blocked_tools_still_bind(tmp_path, monkeypatch):
    record, sink, _ = _turn(tmp_path, monkeypatch, inputs=[("w", _call("mcp__genealogy__wiki_search"))], blocked=["wiki_search"])
    assert sink["w"]["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert record["blocked_tree_reads"][0]["blocked_by"] == "fixture"


def test_a_session_offering_a_builtin_tool_is_not_a_lite_run(tmp_path, monkeypatch):
    record, _, _ = _turn(tmp_path, monkeypatch, messages=[_init(["mcp__genealogy__record_search", "Bash"]), _result()])
    assert record["aborted_reason"] == "lite_tool_surface"
    assert "Bash" in record["error"]


def test_a_session_still_connecting_its_server_is_fine(tmp_path, monkeypatch):
    record, _, _ = _turn(tmp_path, monkeypatch, messages=[_init(["mcp__genealogy__record_search"]), _result()])
    assert record["aborted_reason"] is None


def test_a_run_records_its_calls_its_reply_and_its_time_and_cost(tmp_path, monkeypatch):
    messages = [
        _init(),
        AssistantMessage(content=[ToolUseBlock(id="t1", name="mcp__genealogy__record_search", input={"surname": "Quass"})], model="m"),
        UserMessage(content=[ToolResultBlock(tool_use_id="t1", content=[{"type": "text", "text": "2 rows"}], is_error=False)]),
        AssistantMessage(content=[TextBlock(text="Father: Ralph Quass, Iowa County Births, Kenneth's entry.")], model="m"),
        _result(total_cost_usd=1.25, usage={"input_tokens": 10, "output_tokens": 20}),
    ]
    record, _, _ = _turn(tmp_path, monkeypatch, messages=messages)
    assert record["aborted_reason"] is None
    assert [c["tool"] for c in record["tool_calls"]] == ["mcp__genealogy__record_search"]
    assert record["tool_calls"][0]["is_error"] is False and record["tool_calls"][0]["response_summary"]
    assert lite.final_reply(record["narration"], len(record["tool_calls"])) == (
        "Father: Ralph Quass, Iowa County Births, Kenneth's entry."
    )
    usage = record["usage"]
    assert usage["duration_ms"] == 4200 and usage["total_cost_usd"] == 1.25
    assert "whole_run_cost_usd_estimated" in usage and "wall_clock_seconds" in usage


def test_a_budget_stop_is_a_cost_cap_not_an_error(tmp_path, monkeypatch):
    budget = _result(subtype="error_max_budget_usd", is_error=True, errors=["Reached maximum budget ($1)"])
    record, _, _ = _turn(tmp_path, monkeypatch, messages=[_init(), budget])
    assert record["aborted_reason"] == "cost_cap"
    assert "maximum budget" in record["error"]
    assert record["usage"]["result_subtype"] == "error_max_budget_usd"


# ── run_lite: the dry run and the run log ───────────────────────────────────


def test_a_dry_run_prints_what_a_run_would_send_and_starts_nothing(tmp_path, monkeypatch, capsys):
    _stub_auth(monkeypatch)

    def must_not_open(**_kw):
        raise AssertionError("a dry run opened a session")

    monkeypatch.setattr(run_lite, "open_query", must_not_open)
    fixtures = _fixture_dir(tmp_path).parent
    code = run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--dry-run", "--deny", "wiki_search"])
    assert code == 0
    report = json.loads(capsys.readouterr().out)
    assert report["builtin_tools"] == [] and report["setting_sources"] == []
    assert report["workspace"] == [] and report["hooks"] == ["PreToolUse"]
    assert report["max_budget_usd"] == 15.0
    assert report["denied_tools"][-1] == "wiki_search"
    assert report["prompt"].endswith("The subject's FamilySearch ID is KNS4-P6W.")
    assert "api_key" not in json.dumps(report).lower()


def test_a_bad_deny_name_stops_before_anything_runs(tmp_path, capsys):
    fixtures = _fixture_dir(tmp_path).parent
    with pytest.raises(SystemExit) as e:
        run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--dry-run", "--deny", "mcp__genealogy__x"])
    assert e.value.code == 2


def _fake_turn(record):
    async def fake(**kw):
        assert kw["prompt"].startswith("Who were Kenneth")
        assert list(kw["workspace"].iterdir()) == []
        return record

    return fake


def _record(**over):
    rec = {
        "prompt": "p",
        "tool_calls": [{"tool": "mcp__genealogy__record_read", "args": {"recordId": "ark:/61903/1:1:QVS9-DHDB"}, "is_error": False}],
        "narration": [{"kind": "assistant", "thread": "main", "text": "Father: Ralph.", "tool_calls_before": 1}],
        "usage": {"duration_ms": 61000, "total_cost_usd": 1.25, "whole_run_cost_usd_estimated": 0.9},
        "aborted_reason": None,
        "error": None,
        "blocked_tree_reads": [],
        "blocked_context_calls": [],
    }
    rec.update(over)
    return rec


def _run_one(tmp_path, root, deny=()):
    return asyncio.run(run_lite.run_one(
        _fixture_dir(tmp_path), runlog_root=root, mcp_server_entry=Path("dummy"),
        agent_model="claude-opus-5-5", effort=None, max_budget_usd=15.0, judge_model=None, deny=deny,
    ))


def test_a_run_is_graded_from_its_reply_and_written_under_e2e_lite(tmp_path, monkeypatch):
    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(_record()))
    calls = {}

    def fake_judge(**kw):
        calls.update(kw)
        return {"verdict": "pass", "per_finding": []}

    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", fake_judge)
    root = tmp_path / "runlogs" / "e2e-lite"
    path, ungraded = _run_one(tmp_path, root, deny=("wiki_search",))
    assert ungraded is None
    assert path.parent == root / "fx" and lite.is_lite_log(path)
    log = json.loads(path.read_text(encoding="utf-8"))
    assert log["mode"] == "lite" and log["agent_model"] == "claude-opus-5-5"
    assert log["denied_tools"][-1] == "wiki_search"
    assert log["final_reply"] == "Father: Ralph."
    assert log["judge"] == {"verdict": "pass", "per_finding": []}
    assert log["usage"]["duration_ms"] == 61000 and len(log["tool_calls"]) == 1
    assert "whole_run_cost_usd_estimated" in log["usage"]
    assert "engine_commit" in log
    assert calls == {
        "research_question": "Who were Kenneth Werner Quass's parents?",
        "expected_findings": calls["expected_findings"],
        "final_reply": "Father: Ralph.",
        "model": "claude-haiku-4-5-20251001",
    }
    reply = Path(str(path)[: -len(".json")] + ".final-reply.md")
    assert reply.read_text(encoding="utf-8").strip() == "Father: Ralph."


def test_a_run_with_no_reply_is_kept_ungraded(tmp_path, monkeypatch):
    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(_record(narration=[])))

    def judge_must_not_run(**_kw):
        raise AssertionError("judged an empty reply")

    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", judge_must_not_run)
    path, _ = _run_one(tmp_path, tmp_path / "out")
    log = json.loads(path.read_text(encoding="utf-8"))
    assert log["judge"] is None and log["judge_error"] == "no final reply to grade"
    # No reply file either, so the blind bundle refuses the run rather than hand a
    # grader an empty reply.
    assert not Path(str(path)[: -len(".json")] + ".final-reply.md").exists()


@pytest.mark.parametrize(
    "over, match",
    [
        ({"aborted_reason": "mcp_unavailable", "error": "boom"}, "boom"),
        ({"aborted_reason": "lite_tool_surface", "error": "Bash offered"}, "Bash"),
        ({"tool_calls": [{"tool": "mcp__genealogy__record_search", "args": {}, "is_error": True}]}, "every call"),
    ],
)
def test_a_run_that_never_happened_writes_nothing(tmp_path, monkeypatch, over, match):
    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(_record(**over)))
    out = tmp_path / "out"
    with pytest.raises(RuntimeError, match=match):
        _run_one(tmp_path, out)
    assert not out.exists()


# ── review fixes: usage on a cut-off run, the turn cap, DENY= names, exit codes ──


def _assistant(text="working", tokens=100, mid="m1"):
    return AssistantMessage(
        content=[TextBlock(text=text)], model="m", message_id=mid,
        usage={"input_tokens": tokens, "output_tokens": 7},
    )


def test_a_run_the_tool_call_cap_ends_keeps_its_streamed_tokens(tmp_path, monkeypatch):
    record, _, _ = _turn(
        tmp_path, monkeypatch,
        inputs=[(f"c{i}", _call("mcp__genealogy__record_search")) for i in range(3)],
        caps={"tool_calls": 2},
        messages=[_init(), _assistant(tokens=120)],
    )
    assert record["aborted_reason"] == "max_tool_calls"
    assert record["usage"]["usage"]["input_tokens"] == 120
    assert record["usage"]["usage_source"] == "streamed_fallback"


def test_a_run_the_cap_ends_still_reads_its_final_result_for_the_cost(tmp_path, monkeypatch):
    record, _, _ = _turn(
        tmp_path, monkeypatch,
        inputs=[(f"c{i}", _call("mcp__genealogy__record_search")) for i in range(3)],
        caps={"tool_calls": 2},
        messages=[_init(), _assistant(), _result(total_cost_usd=2.5)],
    )
    assert record["aborted_reason"] == "max_tool_calls"
    assert record["usage"]["total_cost_usd"] == 2.5


class _SlowStream(_Stream):
    async def __anext__(self):
        if self.i == 2:
            await asyncio.sleep(30)
        return await super().__anext__()


def test_a_run_the_clock_ends_keeps_its_streamed_tokens(tmp_path, monkeypatch):
    _stub_auth(monkeypatch)

    def fake_open_query(*, prompt, options):
        hook = options.hooks["PreToolUse"][0].hooks[0]
        return _SlowStream(hook, [], [_init(), _assistant(tokens=90), _result()], {})

    monkeypatch.setattr(run_lite, "open_query", fake_open_query)
    fixture = load_fixture(_fixture_dir(tmp_path, caps={"wall_clock_seconds": 1}))
    ws = tmp_path / "ws"
    ws.mkdir()
    record = asyncio.run(run_lite.run_lite_turn(
        fixture=fixture, prompt="Q", workspace=ws, mcp_server_entry=Path("dummy"), denied=lite.denied_tools(),
    ))
    assert record["aborted_reason"] == "timeout"
    assert record["usage"]["usage"]["input_tokens"] == 90


@pytest.mark.parametrize(
    "signal",
    [
        {"subtype": "error_max_turns"},
        {"terminal_reason": "max_turns"},
        {"errors": ["Reached maximum number of turns (5)"]},
    ],
    ids=["subtype", "terminal_reason", "error_text"],
)
def test_a_turn_cap_stop_is_max_turns_not_an_error(tmp_path, monkeypatch, signal):
    """Each signal the CLI gives for a turn-cap stop is enough on its own."""
    kw = {"subtype": "error_during_execution", "is_error": True, "stop_reason": "tool_use", **signal}
    record, _, _ = _turn(tmp_path, monkeypatch, messages=[_init(), _result(**kw)])
    assert record["aborted_reason"] == "max_turns"


def test_an_error_with_no_turn_cap_signal_stays_an_error(tmp_path, monkeypatch):
    plain = _result(subtype="error_during_execution", is_error=True, stop_reason="tool_use", errors=["boom"])
    record, _, _ = _turn(tmp_path, monkeypatch, messages=[_init(), plain])
    assert record["aborted_reason"] == "error"


def test_a_misspelt_deny_name_is_refused_and_a_served_one_is_not():
    served = frozenset({"wiki_search", "record_read"})
    assert lite.unknown_tools(("wiki_serch", "record_read"), served) == ["wiki_serch"]
    assert lite.unknown_tools(("wiki_search",), served) == []
    assert lite.unknown_tools(("wiki_search",)) == []  # the real manifest serves it


def test_the_runner_stops_on_a_misspelt_deny_name(tmp_path):
    fixtures = _fixture_dir(tmp_path).parent
    with pytest.raises(SystemExit) as e:
        run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--dry-run", "--deny", "wiki_serch"])
    assert e.value.code == 2


def test_a_fixture_blocked_call_is_a_denial_not_a_failed_call(tmp_path, monkeypatch):
    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(_record(
        tool_calls=[{"tool": "mcp__genealogy__wiki_search", "args": {}, "is_error": True}],
    )))
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", lambda **_kw: {"verdict": "fail", "per_finding": []})
    out = tmp_path / "out"
    path, _ = asyncio.run(run_lite.run_one(
        _fixture_dir(tmp_path, blocked=["wiki_search"]), runlog_root=out, mcp_server_entry=Path("dummy"),
        agent_model="m", effort=None, max_budget_usd=1.0, judge_model=None,
    ))
    assert path.exists()


@pytest.mark.parametrize(
    "outcome, code",
    [("graded", 0), ("ungraded", 1), ("never", 2)],
)
def test_main_exits_0_graded_1_ungraded_2_never_happened(tmp_path, monkeypatch, outcome, code):
    fixtures = _fixture_dir(tmp_path).parent
    log_path = tmp_path / "run-2026-12-01_10-00-00.json"
    log_path.write_text(json.dumps({
        "judge": {"verdict": "pass"} if outcome == "graded" else None,
        "judge_error": None if outcome == "graded" else "no final reply to grade",
        "tool_calls": [], "usage": {},
    }), encoding="utf-8")

    async def fake_run_one(*_a, **_kw):
        if outcome == "never":
            raise RuntimeError("the genealogy MCP server was unavailable at session start")
        return log_path, None

    monkeypatch.setattr(run_lite, "run_one", fake_run_one)
    monkeypatch.setattr(run_lite, "load_env_file", lambda: None)
    monkeypatch.setattr(run_lite, "stage_openrouter_key", lambda: None)
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures)]) == code
