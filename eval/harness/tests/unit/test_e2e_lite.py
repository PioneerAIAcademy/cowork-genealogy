"""Lite runs (e2e-test-spec §17): the runner, its tool surface and denials, the
session-start check, the prompt, the reply and the run log. Offline: the SDK stream is
faked, so there is no session and no model call."""
from __future__ import annotations

import asyncio
import json
import os
import tempfile
import time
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

from e2e import lite, run_lite
from e2e.lite_support import load_fixture


class _FakeTreeGroups:
    """Stands in for ``dev/lite-tree-groups.ts``: an account holding ``groups``, and a
    log of every call with whether the run's lock was held and its tokens still there."""

    def __init__(self, groups=()):
        self.groups = list(groups)
        self.calls = []

    def __call__(self, home, *args):
        self.calls.append({
            "args": args,
            "lock_held": run_lite._held(Path(home) / run_lite.LOCK_FILE),
            "tokens": (Path(home) / ".familysearch-mcp" / "tokens.json").is_file(),
        })
        if args[0] == "list":
            return [g for g in self.groups if g.startswith(args[1])]
        out = {}
        for name in args[1:]:
            out[name] = "deleted" if name in self.groups else "absent"
            self.groups = [g for g in self.groups if g != name]
        return out


@pytest.fixture(autouse=True)
def _settings_dir(tmp_path, monkeypatch):
    """Every test's FamilySearch settings folder is its own, signed in: no test reads or
    copies the operator's real sign-in."""
    d = tmp_path / "fs-settings"
    d.mkdir()
    (d / "tokens.json").write_text('{"access_token": "test"}', encoding="utf-8")
    monkeypatch.setattr(run_lite, "REAL_SETTINGS_DIR", d)
    # The run's settings folders, and the sweep of stale ones, stay in the test's own temp.
    systemp = tmp_path / "systemp"
    systemp.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(systemp))
    # No test reaches FamilySearch: the user-tree cleanup answers from a fake account.
    monkeypatch.setattr(run_lite, "tree_groups", _FakeTreeGroups())
    return d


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


def _init(tools=None, **extra):
    data = {"session_id": "S1", **extra}
    if tools is not None:
        data["tools"] = tools
    return SystemMessage(subtype="init", data=data)


def _turn(tmp_path, monkeypatch, *, inputs=(), messages=None, caps=None, blocked=None, deny=(), tree_ids=None,
          skills=(), plugin_dir=None, tool_search=False):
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
        denied=lite.denied_tools(deny), tree_ids=tree_ids,
        skills=skills, plugin_dir=plugin_dir or (tmp_path / "plugin-copy" if skills else None),
        tool_search=tool_search,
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


USER_TREE_TOOLS = (
    "user_tree_find", "user_tree_read", "user_tree_copy", "user_tree_save", "user_tree_note", "user_tree_merge",
)


def test_the_user_tree_tools_are_served_and_not_refused():
    """Each run writes to a user tree of its own (run_settings), so the six are on."""
    assert set(USER_TREE_TOOLS) <= lite.manifest_tool_names()
    assert not set(USER_TREE_TOOLS) & set(lite.denied_tools())


@pytest.mark.parametrize("tool", USER_TREE_TOOLS)
def test_a_user_tree_call_passes_the_hook(tmp_path, monkeypatch, tool):
    record, sink, _ = _turn(tmp_path, monkeypatch, inputs=[("c", _call(lite.MCP_PREFIX + tool, personIds=["PJPP-JHR"]))])
    assert sink["c"] == {}
    assert record["blocked_tree_reads"] == [] and record["blocked_context_calls"] == []


def test_deny_still_refuses_a_user_tree_tool_by_name():
    assert lite.denied_tools(("user_tree_save",))[-1] == "user_tree_save"


@pytest.mark.parametrize("tool", ["person_read", "person_ancestors", "person_warnings"])
def test_the_person_tools_are_served_from_the_starting_tree_not_refused(tmp_path, monkeypatch, tool):
    """The engine answers them from the run's `treeFixture`, so the run lets them through."""
    assert tool not in lite.denied_tools()
    record, sink, _ = _turn(tmp_path, monkeypatch, inputs=[("c", _call(lite.MCP_PREFIX + tool, personId="KNS4-P6W"))])
    assert sink["c"] == {}
    assert record["blocked_tree_reads"] == []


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


@pytest.mark.parametrize("tool", lite.ANSWER_HIDING_DENIALS)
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
    assert "wall_clock_seconds" in usage
    # Cost is the CLI's own total at the run's model (Richard, 2026-12-02); no
    # Sonnet-priced estimate beside it.
    assert "whole_run_cost_usd_estimated" not in usage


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
    skills = list(run_lite.run_skills(True))
    assert report["skills_would_offer"] == skills
    assert report["builtin_tools"] == (["Skill"] if skills else []) and report["setting_sources"] == []
    assert report["workspace"] == [] and report["hooks"] == ["PreToolUse"]
    # No hard budget unless asked: the fixture's cost cap only labels the run, as in e2e-test-spec.md §17.2.
    assert report["max_budget_usd"] is None and report["cost_cap_label_usd"] == 15.0
    assert report["inactivity_cap_seconds"] == 600 and report["progress_stall_cap_seconds"] == 600
    assert report["fixture_blocked_tools"] == []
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
        "usage": {"duration_ms": 61000, "total_cost_usd": 1.25},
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
    assert log["usage"]["total_cost_usd"] == 1.25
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
        ({"aborted_reason": "tree_fixture_ignored", "error": "person_read answered with LXYZ-123"}, "LXYZ-123"),
        ({"aborted_reason": "skills_unavailable", "error": "a plugin failed to load"}, "failed to load"),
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
    assert record["aborted_reason"] == "max_wall_clock_seconds"  # the wall-clock cap's label (e2e-test-spec.md §17.2)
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
    # The log lists the fixture's own refusals beside the lite ones (§17.3).
    assert json.loads(path.read_text(encoding="utf-8"))["fixture_blocked_tools"] == ["wiki_search"]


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
    _live_main_ready(monkeypatch)
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures)]) == code


def _live_main_ready(monkeypatch, *, key="sk-test", rejected=None, old_stack=False, stale_build=False,
                     no_tree_name=False):
    """Everything a live `main` checks before it spends, stubbed to pass unless told not to."""
    _stub_auth(monkeypatch)
    monkeypatch.setattr(run_lite, "load_env_file", lambda: None)
    monkeypatch.setattr(run_lite, "old_stack_server", lambda: old_stack)
    monkeypatch.setattr(run_lite, "server_lacks_tree_fixture", lambda _entry: stale_build)
    monkeypatch.setattr(run_lite, "server_lacks_user_tree_name", lambda _entry: no_tree_name)
    monkeypatch.setattr(run_lite, "verify_judge_key", lambda _key, _model: rejected)
    if key is None:
        monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    else:
        monkeypatch.setenv("ANTHROPIC_API_KEY", key)


# ── independent review fixes (PLAN revision 6) ──────────────────────────────


def test_an_api_error_is_not_the_reply(tmp_path, monkeypatch):
    """The CLI ends a failed run with an assistant message carrying `error`; its text
    is the CLI's, so the run has no reply and is never judged."""
    messages = [
        _init(),
        AssistantMessage(content=[ToolUseBlock(id="t1", name="mcp__genealogy__record_search", input={})], model="m"),
        UserMessage(content=[ToolResultBlock(tool_use_id="t1", content=[{"type": "text", "text": "2 rows"}], is_error=False)]),
        AssistantMessage(content=[TextBlock(text="API Error: Repeated 529 Overloaded errors")], model="m", error="server_error"),
        _result(subtype="success", is_error=True, result="API Error: Repeated 529 Overloaded errors"),
    ]
    record, _, _ = _turn(tmp_path, monkeypatch, messages=messages)
    assert record["aborted_reason"] == "error"
    assert [e["kind"] for e in record["narration"]] == ["api_error"]
    assert lite.final_reply(record["narration"], len(record["tool_calls"])) is None

    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(record))

    def judge_must_not_run(**_kw):
        raise AssertionError("judged the CLI's error text")

    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", judge_must_not_run)
    path, ungraded = _run_one(tmp_path / "second", tmp_path / "out")
    log = json.loads(path.read_text(encoding="utf-8"))
    assert ungraded == "error" and log["judge"] is None
    assert log["judge_error"] == "no final reply to grade (the run stopped: error)"


@pytest.mark.parametrize("tool", lite.NON_RESEARCH_TOOLS)
def test_a_working_sign_in_call_does_not_make_a_failed_run_research(tool):
    calls = [
        {"tool": "mcp__genealogy__record_search", "is_error": True},
        {"tool": lite.MCP_PREFIX + tool, "is_error": False},
    ]
    assert lite.every_usable_call_failed(calls, lite.denied_tools()) is True
    assert lite.every_usable_call_failed(calls[1:], lite.denied_tools()) is False


def test_a_deny_flag_tool_gets_a_neutral_reason(tmp_path, monkeypatch):
    record, sink, _ = _turn(tmp_path, monkeypatch, inputs=[("w", _call("mcp__genealogy__wiki_search"))], deny=("wiki_search",))
    assert sink["w"]["hookSpecificOutput"]["permissionDecisionReason"] == "wiki_search is not available in this run."
    assert record["blocked_tree_reads"][0]["blocked_by"] == "deny"


def test_an_answer_hiding_reason_names_no_tool_the_run_refuses(tmp_path, monkeypatch):
    _, sink, _ = _turn(
        tmp_path, monkeypatch, inputs=[("p", _call("mcp__genealogy__person_search"))],
        deny=("record_search", "fulltext_search"),
    )
    reason = sink["p"]["hookSpecificOutput"]["permissionDecisionReason"]
    assert "live Family Tree" in reason and "record_read" in reason
    assert "record_search" not in reason and "fulltext_search" not in reason


def test_a_judge_failure_keeps_the_run_ungraded(tmp_path, monkeypatch):
    from e2e.judge import JudgeOutputError

    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(_record()))

    def broken_judge(**_kw):
        raise JudgeOutputError("truncated")

    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", broken_judge)
    path, ungraded = _run_one(tmp_path, tmp_path / "out")
    log = json.loads(path.read_text(encoding="utf-8"))
    assert ungraded is None and log["judge"] is None
    assert log["judge_error"].startswith("JudgeOutputError")
    # The reply is kept for a grader, so the run can be graded later.
    assert Path(str(path)[: -len(".json")] + ".final-reply.md").exists()


def test_main_exits_1_when_the_judge_fails(tmp_path, monkeypatch):
    fixtures = _fixture_dir(tmp_path).parent
    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(_record()))

    def broken_judge(**_kw):
        raise RuntimeError("judge down")  # a RuntimeError must not read as "never happened"

    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", broken_judge)
    _live_main_ready(monkeypatch)
    out = tmp_path / "out"
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--runlog-root", str(out)]) == 1
    assert len(list((out / "fx").glob("run-*.json"))) == 1


def test_a_missing_fixture_never_happened(tmp_path, capsys):
    code = run_lite.main(["--test", "no-such-slug", "--fixtures-root", str(tmp_path), "--dry-run"])
    assert code == 2
    assert "no fixture at" in capsys.readouterr().err


def test_no_claude_sign_in_never_happened(tmp_path, monkeypatch, capsys):
    from harness.auth import AuthError

    def no_auth():
        raise AuthError("No auth available.")

    monkeypatch.setattr(run_lite, "resolve_auth", no_auth)
    fixtures = _fixture_dir(tmp_path).parent
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--dry-run"]) == 2
    assert "No auth available" in capsys.readouterr().err


def _must_not_run(*_a, **_kw):
    raise AssertionError("a run started")


@pytest.mark.parametrize(
    "ready, says",
    [
        ({"old_stack": True}, "old stack"),
        ({"stale_build": True}, "no starting-tree switch"),
        ({"no_tree_name": True}, "no userTreeName switch"),
        ({"key": None}, "no ANTHROPIC_API_KEY"),
        ({"key": "   "}, "no ANTHROPIC_API_KEY"),
        ({"rejected": 401}, "rejected ANTHROPIC_API_KEY (401)"),
    ],
)
def test_a_live_run_that_could_not_be_graded_or_would_leak_never_starts(tmp_path, monkeypatch, capsys, ready, says):
    fixtures = _fixture_dir(tmp_path).parent
    monkeypatch.setattr(run_lite, "run_one", _must_not_run)
    _live_main_ready(monkeypatch, **ready)
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures)]) == 2
    assert says in capsys.readouterr().err


def test_the_old_stack_check_reads_the_served_list():
    assert lite.old_stack_server(frozenset({"project_create", "record_search"})) is True
    assert lite.old_stack_server(frozenset({"record_search"})) is False


def test_a_dry_run_on_the_old_stack_is_still_allowed(tmp_path, monkeypatch):
    _stub_auth(monkeypatch)
    monkeypatch.setattr(run_lite, "old_stack_server", lambda: True)
    monkeypatch.setattr(run_lite, "open_query", _must_not_run)
    fixtures = _fixture_dir(tmp_path).parent
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--dry-run"]) == 0


def test_a_cost_over_the_fixtures_cap_is_a_label_and_still_graded(tmp_path, monkeypatch):
    record, _, _ = _turn(tmp_path, monkeypatch, messages=[_init(), _result(total_cost_usd=20.0)])
    assert record["aborted_reason"] == "cost_cap" and record["error"] is None

    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(_record(aborted_reason="cost_cap")))
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", lambda **_kw: {"verdict": "pass", "per_finding": []})
    path, ungraded = _run_one(tmp_path / "second", tmp_path / "out")
    assert ungraded is None
    assert json.loads(path.read_text(encoding="utf-8"))["judge"] == {"verdict": "pass", "per_finding": []}


def test_a_cost_under_the_cap_is_no_stop(tmp_path, monkeypatch):
    record, _, _ = _turn(tmp_path, monkeypatch, messages=[_init(), _result(total_cost_usd=14.99)])
    assert record["aborted_reason"] is None


class _PausedStream(_Stream):
    """Sleeps before yielding message ``pause_at``."""

    def __init__(self, *a, pause_at, seconds, **kw):
        super().__init__(*a, **kw)
        self._pause_at, self._seconds = pause_at, seconds

    async def __anext__(self):
        if self.i == self._pause_at:
            await asyncio.sleep(self._seconds)
        return await super().__anext__()


def _paused_turn(tmp_path, monkeypatch, *, caps, messages, pause_at, seconds, detector=None):
    _stub_auth(monkeypatch)

    def fake_open_query(*, prompt, options):
        hook = options.hooks["PreToolUse"][0].hooks[0]
        return _PausedStream(hook, [], messages, {}, pause_at=pause_at, seconds=seconds)

    monkeypatch.setattr(run_lite, "open_query", fake_open_query)
    if detector is not None:
        monkeypatch.setattr(run_lite, "SleepDetector", detector)
    fixture = load_fixture(_fixture_dir(tmp_path, caps=caps))
    ws = tmp_path / "ws"
    ws.mkdir()
    return asyncio.run(run_lite.run_lite_turn(
        fixture=fixture, prompt="Q", workspace=ws, mcp_server_entry=Path("dummy"), denied=lite.denied_tools(),
    ))


def test_a_silent_stream_ends_at_the_inactivity_cap(tmp_path, monkeypatch):
    record = _paused_turn(
        tmp_path, monkeypatch, caps={"inactivity_seconds": 1, "wall_clock_seconds": 60},
        messages=[_init(), _assistant(tokens=50), _result()], pause_at=2, seconds=30,
    )
    assert record["aborted_reason"] == "sdk_stream_silence"
    assert record["usage"]["usage"]["input_tokens"] == 50


def test_a_stream_with_no_progress_ends_at_the_stall_cap(tmp_path, monkeypatch):
    status = SystemMessage(subtype="status", data={})
    record = _paused_turn(
        tmp_path, monkeypatch, caps={"progress_stall_seconds": 1, "wall_clock_seconds": 60},
        messages=[_init(), status, _result()], pause_at=1, seconds=1.5,
    )
    assert record["aborted_reason"] == "no_progress_stall"


def test_assistant_text_counts_as_progress(tmp_path, monkeypatch):
    record = _paused_turn(
        tmp_path, monkeypatch, caps={"progress_stall_seconds": 1, "wall_clock_seconds": 60},
        messages=[_init(), _assistant(), _result()], pause_at=1, seconds=1.5,
    )
    assert record["aborted_reason"] is None


class _SleptDetector:
    def __init__(self, **_kw):
        self.tick_seconds = 5.0
        self.counted_sleep_seconds = 10_000.0

    def tick(self):
        return None


def test_a_cap_a_host_sleep_set_off_is_host_slept_and_not_graded(tmp_path, monkeypatch):
    record = _paused_turn(
        tmp_path, monkeypatch, caps={"wall_clock_seconds": 1},
        messages=[_init(), _assistant(), _result()], pause_at=2, seconds=30, detector=_SleptDetector,
    )
    assert record["aborted_reason"] == "host_slept"
    assert "host slept" in record["error"]

    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(_record(aborted_reason="host_slept", error="host slept")))
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", _must_not_run)
    path, ungraded = _run_one(tmp_path / "second", tmp_path / "out")
    log = json.loads(path.read_text(encoding="utf-8"))
    assert ungraded == "host_slept" and log["judge"] is None
    assert log["judge_error"].startswith("not graded: the run stopped host_slept")


def test_a_dry_run_prints_a_question_outside_cp1252_to_a_redirected_stdout(tmp_path):
    """A redirected stdout on Windows is cp1252; the runner writes UTF-8, as run_single_ask."""
    import os
    import subprocess
    import sys

    d = _fixture_dir(tmp_path)
    raw = json.loads((d / "fixture.json").read_text(encoding="utf-8"))
    raw["researcher_question"] = "Who were Łucja Skóra's parents?"
    (d / "fixture.json").write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if k not in ("PYTHONUTF8", "CLAUDE_CODE_EFFORT_LEVEL")}
    env.update({"PYTHONIOENCODING": "cp1252", "ANTHROPIC_API_KEY": env.get("ANTHROPIC_API_KEY") or "sk-test"})
    out = subprocess.run(
        [sys.executable, "-m", "e2e.run_lite", "--test", "fx", "--fixtures-root", str(d.parent), "--dry-run"],
        cwd=Path(run_lite.__file__).resolve().parents[1], env=env, capture_output=True,
    )
    assert out.returncode == 0, out.stderr.decode("utf-8", "replace")
    assert "Łucja Skóra" in json.loads(out.stdout.decode("utf-8"))["prompt"]


# ── Precious's review of PR #5008 ───────────────────────────────────────────

REPO = Path(run_lite.__file__).resolve().parents[3]


@pytest.mark.parametrize(
    "fixture, research, want",
    [
        ({"source_pid": "LCPC-PZK"}, {"project": {"subject_person_ids": ["MJ7L-SL9"]}}, "MJ7L-SL9"),
        ({"source_pid": "PID-TODO"}, {"project": {"subject_person_ids": ["I1"]}}, None),
        ({"source_pid": "KNS4-P6W"}, {"project": {"subject_person_ids": ["I1", "MJ7L-SL9"]}}, "MJ7L-SL9"),
        ({"source_pid": "KNS4-P6W"}, {"project": {}}, "KNS4-P6W"),
        ({"source_pid": "KNS4-P6W"}, None, "KNS4-P6W"),
    ],
    ids=["a-relative-snapshotted", "placeholder-and-tree-id", "tree-id-skipped", "no-subjects", "no-research"],
)
def test_the_prompt_names_the_questions_subject(fixture, research, want):
    """A fixture can snapshot a relative; the prompt names the person asked about, and a
    tree ID such as I1 never reaches it."""
    assert lite.subject_pid(fixture, research) == want


def test_broyles_siblings_asks_about_the_son_not_the_snapshotted_father():
    assert run_lite.fixture_pid(REPO / "eval" / "tests" / "e2e" / "broyles-siblings") == "MJ7L-SL9"


_LITE_LIST = frozenset({"record_search", "record_read", "wiki_search", *lite.denied_tools()})


def test_a_tool_off_the_lite_list_ends_the_run_as_never_happened(tmp_path, monkeypatch):
    """A stale build or an old server entry can still serve project_create after the
    manifest drops it; the run ends at once and nothing is graded."""
    monkeypatch.setattr(run_lite, "manifest_tool_names", lambda: _LITE_LIST)
    record, sink, _ = _turn(tmp_path, monkeypatch, inputs=[
        ("ok", _call("mcp__genealogy__record_search")),
        ("old", _call("mcp__genealogy__project_create")),
    ])
    assert sink["ok"] == {}
    assert sink["old"]["continue_"] is False
    assert sink["old"]["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert record["aborted_reason"] == "lite_tool_surface"
    assert "project_create" in record["error"]

    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(record))
    out = tmp_path / "out"
    with pytest.raises(RuntimeError, match="project_create"):
        _run_one(tmp_path / "second", out)
    assert not out.exists()


def test_a_run_the_hook_ends_stops_without_waiting_for_the_stream(tmp_path, monkeypatch):
    """Once the hook ends a run that is not a lite run, the runner stops at the next
    message rather than waiting out a silent stream."""
    import time

    _stub_auth(monkeypatch)
    monkeypatch.setattr(run_lite, "manifest_tool_names", lambda: _LITE_LIST)

    def fake_open_query(*, prompt, options):
        hook = options.hooks["PreToolUse"][0].hooks[0]
        return _PausedStream(
            hook, [("old", _call("mcp__genealogy__project_create"))],
            [_init(), _assistant(), _result()], {}, pause_at=2, seconds=30,
        )

    monkeypatch.setattr(run_lite, "open_query", fake_open_query)
    fixture = load_fixture(_fixture_dir(tmp_path, caps={"wall_clock_seconds": 60}))
    ws = tmp_path / "ws"
    ws.mkdir()
    started = time.monotonic()
    record = asyncio.run(run_lite.run_lite_turn(
        fixture=fixture, prompt="Q", workspace=ws, mcp_server_entry=Path("dummy"), denied=lite.denied_tools(),
    ))
    assert record["aborted_reason"] == "lite_tool_surface"
    assert time.monotonic() - started < 15


def test_a_session_listing_a_tool_off_the_lite_list_is_not_a_lite_run(tmp_path, monkeypatch):
    monkeypatch.setattr(run_lite, "manifest_tool_names", lambda: _LITE_LIST)
    record, _, _ = _turn(tmp_path, monkeypatch, messages=[
        _init(["mcp__genealogy__record_search", "mcp__genealogy__project_create"]), _result(),
    ])
    assert record["aborted_reason"] == "lite_tool_surface"
    assert "mcp__genealogy__project_create" in record["error"]


def test_a_session_listing_only_lite_tools_runs(tmp_path, monkeypatch):
    monkeypatch.setattr(run_lite, "manifest_tool_names", lambda: _LITE_LIST)
    record, _, _ = _turn(tmp_path, monkeypatch, messages=[_init(["mcp__genealogy__record_search"]), _result()])
    assert record["aborted_reason"] is None


def _old_run(tmp_path, *, version=9, narration=None, tool_calls=None, name="run-2026-11-23_15-18-10.json"):
    d = tmp_path / "runlogs" / "e2e" / "fx"
    d.mkdir(parents=True, exist_ok=True)
    calls = tool_calls if tool_calls is not None else [
        {"tool": "mcp__genealogy__record_search", "thread": "main"},
        {"tool": "mcp__genealogy__record_read", "thread": "sub"},
    ]
    nar = narration if narration is not None else [
        {"kind": "assistant", "thread": "main", "text": "Searching.", "tool_calls_before": 0},
        {"kind": "assistant", "thread": "main", "text": "Father: Ralph Quass (Iowa births, 1917).", "tool_calls_before": 2},
    ]
    path = d / name
    path.write_text(json.dumps({
        "test_id": "fx", "harness_schema_version": version, "tool_calls": calls, "narration": nar,
    }), encoding="utf-8")
    (d / name.replace(".json", ".final-tree.gedcomx.json")).write_text("{}", encoding="utf-8")
    return path


def _snapshot(folder: Path) -> dict[str, bytes]:
    return {p.name: p.read_bytes() for p in sorted(folder.iterdir())}


def _grading_judge(calls):
    def fake(**kw):
        calls.append(kw)
        return {"verdict": "pass", "per_finding": []}
    return fake


def test_an_old_stack_run_is_graded_from_its_reply_into_the_lite_folder(tmp_path, monkeypatch):
    fixtures = _fixture_dir(tmp_path).parent
    run = _old_run(tmp_path)
    before = _snapshot(run.parent)
    calls: list = []
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", _grading_judge(calls))
    lite_root = tmp_path / "runlogs" / "e2e-lite"
    out = run_lite.grade_old_run(run, fixtures_root=fixtures, runlog_root=lite_root)
    assert out == lite_root / "fx" / "old-stack-run-2026-11-23_15-18-10.reply-grade.json"
    assert not lite.is_lite_log(out)  # no reader takes the grade for a run
    assert _snapshot(run.parent) == before  # the old run's files are untouched
    graded = json.loads(out.read_text(encoding="utf-8"))
    assert graded["final_reply"] == "Father: Ralph Quass (Iowa births, 1917)."
    assert graded["judge"] == {"verdict": "pass", "per_finding": []}
    assert graded["source_harness_schema_version"] == 9
    assert calls[0]["final_reply"] == graded["final_reply"]
    assert calls[0]["research_question"] == "Who were Kenneth Werner Quass's parents?"


def test_a_background_subagents_backfilled_calls_do_not_hide_the_reply(tmp_path, monkeypatch):
    """Calls a background subagent made are appended after the stream with no thread."""
    fixtures = _fixture_dir(tmp_path).parent
    run = _old_run(tmp_path, tool_calls=[
        {"tool": "mcp__genealogy__record_search", "thread": "main"},
        {"tool": "mcp__genealogy__record_read", "thread": "sub"},
        {"tool": "mcp__genealogy__record_read", "agent_id": "bg1"},
    ])
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", _grading_judge([]))
    out = run_lite.grade_old_run(run, fixtures_root=fixtures, runlog_root=tmp_path / "lite")
    assert json.loads(out.read_text(encoding="utf-8"))["final_reply"].startswith("Father: Ralph")


@pytest.mark.parametrize(
    "kw, match",
    [
        ({"narration": [{"kind": "assistant", "thread": "main", "text": "Searching.", "tool_calls_before": 0}]}, "no final reply"),
        ({"version": 7}, "predates thread tags"),
        ({"name": "run-2026-11-23_15-18-10.final-tree.json"}, "not a run log"),
        # Six schema-8 runs of 2026-10-19 to 10-21 tag no call; counting none would
        # take the run's opening text for its reply.
        ({"tool_calls": [{"tool": "mcp__genealogy__record_search"}, {"tool": "mcp__genealogy__record_read"}]},
         "thread tag"),
        # The old stack kept the CLI's API failure as ordinary assistant text.
        ({"narration": [
            {"kind": "assistant", "thread": "main", "text": "Searching.", "tool_calls_before": 0},
            {"kind": "assistant", "thread": "main", "text": "API Error: Can't reach the API server",
             "tool_calls_before": 2},
        ]}, "no final reply"),
    ],
    ids=["no-reply", "before-thread-tags", "not-a-run-log", "no-call-tagged", "ends-on-api-error"],
)
def test_an_old_run_with_nothing_gradable_writes_nothing(tmp_path, monkeypatch, kw, match):
    fixtures = _fixture_dir(tmp_path).parent
    run = _old_run(tmp_path, **kw)
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", _must_not_run)
    lite_root = tmp_path / "lite"
    with pytest.raises(ValueError, match=match):
        run_lite.grade_old_run(run, fixtures_root=fixtures, runlog_root=lite_root)
    assert not lite_root.exists()


def test_an_answer_before_an_api_error_is_still_the_reply(tmp_path, monkeypatch):
    """Only the CLI's own error text is dropped; the model's answer around it stays."""
    fixtures = _fixture_dir(tmp_path).parent
    run = _old_run(tmp_path, narration=[
        {"kind": "assistant", "thread": "main", "text": "Father: Ralph Quass (Iowa births, 1917).", "tool_calls_before": 2},
        {"kind": "assistant", "thread": "main", "text": "API Error: Can't reach the API server", "tool_calls_before": 2},
    ])
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", _grading_judge([]))
    out = run_lite.grade_old_run(run, fixtures_root=fixtures, runlog_root=tmp_path / "lite")
    assert json.loads(out.read_text(encoding="utf-8"))["final_reply"] == "Father: Ralph Quass (Iowa births, 1917)."


def test_a_lite_run_is_not_regraded_as_an_old_one(tmp_path):
    fixtures = _fixture_dir(tmp_path).parent
    run = _old_run(tmp_path)
    run.write_text(json.dumps({"mode": "lite", "test_id": "fx"}), encoding="utf-8")
    with pytest.raises(ValueError, match="lite run"):
        run_lite.grade_old_run(run, fixtures_root=fixtures, runlog_root=tmp_path / "lite")


def test_main_grades_an_old_run_and_exits_0(tmp_path, monkeypatch, capsys):
    fixtures = _fixture_dir(tmp_path).parent
    run = _old_run(tmp_path)
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", _grading_judge([]))
    _live_main_ready(monkeypatch)
    lite_root = tmp_path / "lite"
    code = run_lite.main(["--grade-run", str(run), "--fixtures-root", str(fixtures), "--runlog-root", str(lite_root)])
    assert code == 0
    assert (lite_root / "fx" / "old-stack-run-2026-11-23_15-18-10.reply-grade.json").exists()
    assert "graded from its reply" in capsys.readouterr().out


@pytest.mark.parametrize(
    "extra, ready, code",
    [
        ([], {"key": None}, 2),
        ([], {"rejected": 401}, 2),
        (["--dry-run"], {}, 2),
        (["--deny", "wiki_search"], {}, 2),
    ],
    ids=["no-judge-key", "rejected-key", "with-dry-run", "with-deny"],
)
def test_main_grade_run_refuses_before_the_judge(tmp_path, monkeypatch, extra, ready, code):
    fixtures = _fixture_dir(tmp_path).parent
    run = _old_run(tmp_path)
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", _must_not_run)
    _live_main_ready(monkeypatch, **ready)
    argv = ["--grade-run", str(run), "--fixtures-root", str(fixtures), "--runlog-root", str(tmp_path / "lite"), *extra]
    try:
        got = run_lite.main(argv)
    except SystemExit as e:  # argparse refuses the combination
        got = e.code
    assert got == code
    assert not (tmp_path / "lite").exists()


def test_main_needs_a_test_or_a_run_to_grade(tmp_path):
    with pytest.raises(SystemExit) as e:
        run_lite.main(["--fixtures-root", str(tmp_path)])
    assert e.value.code == 2


def test_a_committed_old_stack_run_is_graded_from_its_reply(tmp_path, monkeypatch):
    """The run the reply judge was first checked on (spriggs-parents-1898)."""
    run = REPO / "eval" / "runlogs" / "e2e" / "spriggs-parents-1898" / "run-2026-11-23_15-18-10.json"
    before = run.read_bytes()
    calls: list = []
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", _grading_judge(calls))
    out = run_lite.grade_old_run(run, fixtures_root=REPO / "eval" / "tests" / "e2e", runlog_root=tmp_path / "lite")
    assert run.read_bytes() == before
    graded = json.loads(out.read_text(encoding="utf-8"))
    assert graded["source_run"] == "eval/runlogs/e2e/spriggs-parents-1898/run-2026-11-23_15-18-10.json"
    assert len(calls) == 1 and len(graded["final_reply"]) > 500


# ── the run's own settings folder: the person tools answer from the starting tree ──


def _tree_fixture_dir(tmp_path):
    d = _fixture_dir(tmp_path)
    tree = {"persons": [{"id": "KNS4-P6W", "gender": "Male", "names": [{"given": "Kenneth", "surname": "Quass"}]}],
            "relationships": [], "sources": []}
    (d / "starting-tree.gedcomx.json").write_text(json.dumps(tree), encoding="utf-8")
    return d, tree


def _settings_of(env):
    return Path(env["HOME"]) / ".familysearch-mcp"


def test_the_run_settings_hold_the_operators_keys_and_the_starting_tree(tmp_path, monkeypatch, _settings_dir):
    (_settings_dir / "config.json").write_text(json.dumps({"wikiApiUrl": "http://w"}), encoding="utf-8")
    before = (_settings_dir / "config.json").read_bytes()
    fixture_dir, tree = _tree_fixture_dir(tmp_path)
    with run_lite.run_settings(fixture_dir) as env:
        assert env["HOME"] == env["USERPROFILE"]
        config = json.loads((_settings_of(env) / "config.json").read_text(encoding="utf-8"))
        assert config == {"wikiApiUrl": "http://w", "treeFixture": tree, "userTreeName": run_lite.user_tree_name(Path(env["HOME"]))}
        assert (_settings_of(env) / "tokens.json").read_bytes() == (_settings_dir / "tokens.json").read_bytes()
        home = Path(env["HOME"])
    assert (_settings_dir / "config.json").read_bytes() == before
    assert sorted(x.name for x in _settings_dir.iterdir()) == ["config.json", "tokens.json"]
    assert not home.exists()


def test_run_settings_with_no_fixture_hold_no_starting_tree(_settings_dir):
    (_settings_dir / "config.json").write_text(
        json.dumps({"wikiApiUrl": "http://w", "treeFixture": {"persons": []}}), encoding="utf-8"
    )
    with run_lite.run_settings(None) as env:
        config = json.loads((_settings_of(env) / "config.json").read_text(encoding="utf-8"))
        assert config == {"wikiApiUrl": "http://w"}
        assert (_settings_of(env) / "tokens.json").read_bytes() == (_settings_dir / "tokens.json").read_bytes()
        home = Path(env["HOME"])
    assert not home.exists()


def _plant_run(name: str, held: bool):
    """A settings folder of another run in the test's temp, its lock held or not. Returns
    the open handle holding the lock (close it to release), or None."""
    folder = Path(tempfile.gettempdir()) / name
    folder.mkdir()
    lock = open(folder / run_lite.LOCK_FILE, "w+b")
    lock.write(b"\0")
    lock.flush()
    if held:
        run_lite._lock(lock)
        return lock
    lock.close()
    return None


def test_an_e2e_run_writes_its_own_tree_name(tmp_path):
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    outcome: dict = {}
    with run_lite.run_settings(fixture_dir, outcome=outcome) as env:
        home = Path(env["HOME"])
        config = json.loads((_settings_of(env) / "config.json").read_text(encoding="utf-8"))
    assert home.name.startswith(run_lite.TREE_HOME_PREFIX)
    assert config["userTreeName"] == run_lite.host_tree_prefix() + home.name
    assert config["userTreeName"].startswith("AI Research lite ")
    assert outcome == {"user_tree_name": config["userTreeName"], "user_tree_cleanup": "absent"}


def test_a_skill_case_run_writes_no_tree_name(_settings_dir):
    (_settings_dir / "config.json").write_text(json.dumps({"userTreeName": "AI Research lite x"}), encoding="utf-8")
    with run_lite.run_settings(None) as env:
        home = Path(env["HOME"])
        config = json.loads((_settings_of(env) / "config.json").read_text(encoding="utf-8"))
    assert "userTreeName" not in config
    assert not home.name.startswith(run_lite.TREE_HOME_PREFIX)
    assert run_lite.tree_groups.calls == []


def test_the_run_deletes_its_tree_when_it_ends_while_it_still_holds_its_lock(tmp_path):
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    for raises in (False, True):
        fake = run_lite.tree_groups
        fake.calls.clear()
        try:
            with run_lite.run_settings(fixture_dir) as env:
                name = run_lite.user_tree_name(Path(env["HOME"]))
                fake.groups.append(name)
                if raises:
                    raise RuntimeError("boom")
        except RuntimeError:
            pass
        delete = [c for c in fake.calls if c["args"][0] == "delete"]
        assert delete == [{"args": ("delete", name), "lock_held": True, "tokens": True}]
        assert name not in fake.groups


def test_a_refreshed_sign_in_is_copied_back_after_the_tree_is_deleted(tmp_path, _settings_dir, monkeypatch):
    """The delete may refresh the run's sign-in; the copy-back that follows keeps it."""
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    fake = run_lite.tree_groups

    def refreshing(home, *args):
        if args[0] == "delete":
            (Path(home) / ".familysearch-mcp" / "tokens.json").write_text('{"access_token": "after"}', encoding="utf-8")
        return fake(home, *args)

    monkeypatch.setattr(run_lite, "tree_groups", refreshing)
    with run_lite.run_settings(fixture_dir):
        pass
    assert json.loads((_settings_dir / "tokens.json").read_text(encoding="utf-8")) == {"access_token": "after"}


def test_stale_cleanup_deletes_a_dead_runs_tree_and_spares_a_live_one(tmp_path):
    """A dead run: its folder is gone, or no run holds its lock. Another host's tree and the
    run's own are never touched. (The runs-alone rule keeps a live e2e run from starting
    beside another, so the spare is tested on the cleanup itself.)"""
    home = Path(tempfile.gettempdir()) / "lite-home-tree-mine"
    (home / ".familysearch-mcp").mkdir(parents=True)
    live = _plant_run("lite-home-tree-live", held=True)
    _plant_run("lite-home-tree-dead", held=False)
    prefix = run_lite.host_tree_prefix()
    fake = run_lite.tree_groups
    other_host = "AI Research lite ffffffff lite-home-tree-gone"
    fake.groups = [
        prefix + "lite-home-tree-mine", prefix + "lite-home-tree-live", prefix + "lite-home-tree-dead",
        prefix + "lite-home-tree-gone", other_host,
    ]
    try:
        run_lite.remove_stale_trees(home, prefix + "lite-home-tree-mine")
    finally:
        live.close()
    assert fake.groups == [prefix + "lite-home-tree-mine", prefix + "lite-home-tree-live", other_host]


def test_stale_cleanup_never_deletes_the_operators_own_tree(tmp_path):
    home = Path(tempfile.gettempdir()) / "lite-home-tree-mine"
    (home / ".familysearch-mcp").mkdir(parents=True)
    prefix = run_lite.host_tree_prefix()
    fake = run_lite.tree_groups
    fake.groups = ["AI Research", "AI Research lite", prefix + "something-else", prefix + "lite-home-tree-gone"]
    run_lite.remove_stale_trees(home, prefix + "lite-home-tree-mine")
    assert fake.groups == ["AI Research", "AI Research lite", prefix + "something-else"]
    assert all("AI Research" not in c["args"][1:] for c in fake.calls if c["args"][0] == "delete")


def test_a_failed_list_lets_the_run_go_on(tmp_path, monkeypatch, capsys):
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    monkeypatch.setattr(run_lite, "tree_groups", lambda home, *args: None)
    outcome: dict = {}
    with run_lite.run_settings(fixture_dir, outcome=outcome):
        pass
    assert outcome["user_tree_cleanup"] == "not run"
    assert "was not deleted" in capsys.readouterr().err


def test_an_e2e_run_refuses_while_another_run_holds_its_lock(tmp_path):
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    for other in ("lite-home-skillcase", "lite-home-tree-other"):
        held = _plant_run(other, held=True)
        try:
            with pytest.raises(run_lite.RunsAloneRefusal, match="runs alone"):
                with run_lite.run_settings(fixture_dir):
                    pass
        finally:
            held.close()
    assert [c for c in run_lite.tree_groups.calls if c["args"][0] == "delete"] == []
    assert sorted(p.name for p in Path(tempfile.gettempdir()).iterdir()) == ["lite-home-skillcase", "lite-home-tree-other"]


def test_a_skill_case_refuses_while_an_e2e_run_holds_its_lock(tmp_path):
    held = _plant_run("lite-home-tree-other", held=True)
    try:
        with pytest.raises(run_lite.RunsAloneRefusal):
            with run_lite.run_settings(None):
                pass
    finally:
        held.close()


def test_skill_cases_run_beside_each_other_and_a_dead_e2e_folder(tmp_path):
    held = _plant_run("lite-home-skillcase", held=True)
    _plant_run("lite-home-tree-dead", held=False)
    try:
        with run_lite.run_settings(None):
            pass
    finally:
        held.close()


def test_an_old_server_build_is_refused(tmp_path):
    build = tmp_path / "build"
    for path, needle in lite.USER_TREE_NAME_BUILDS:
        (build / path).parent.mkdir(parents=True, exist_ok=True)
        (build / path).write_text(f"x {needle} y", encoding="utf-8")
    assert lite.server_lacks_user_tree_name(build / "index.js") is False
    (build / lite.USER_TREE_NAME_BUILDS[1][0]).write_text("AI_RESEARCH_TREE_NAME", encoding="utf-8")
    assert lite.server_lacks_user_tree_name(build / "index.js") is True
    (build / lite.USER_TREE_NAME_BUILDS[0][0]).unlink()
    assert lite.server_lacks_user_tree_name(build / "index.js") is True


def test_the_live_server_build_reads_the_tree_name():
    """`make e2e-lite-run` builds first; the build in this checkout has the switch."""
    entry = run_lite.DEFAULT_MCP_SERVER_ENTRY
    if not entry.is_file():
        pytest.skip("no server build in this checkout")
    assert lite.server_lacks_user_tree_name(entry) is False


def test_the_run_settings_folder_is_removed_after_a_run_that_raised(tmp_path):
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    with pytest.raises(RuntimeError, match="boom"):
        with run_lite.run_settings(fixture_dir) as env:
            home = Path(env["HOME"])
            raise RuntimeError("boom")
    assert not home.exists()


def test_a_sign_in_refreshed_in_the_run_is_copied_back(tmp_path, _settings_dir):
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    with run_lite.run_settings(fixture_dir) as env:
        (_settings_of(env) / "tokens.json").write_text('{"access_token": "refreshed"}', encoding="utf-8")
    assert json.loads((_settings_dir / "tokens.json").read_text(encoding="utf-8")) == {"access_token": "refreshed"}
    assert not (_settings_dir / "tokens.json.lite-run").exists()


def test_a_sign_in_the_operator_refreshed_meanwhile_is_kept(tmp_path, _settings_dir):
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    with run_lite.run_settings(fixture_dir) as env:
        (_settings_of(env) / "tokens.json").write_text('{"access_token": "run"}', encoding="utf-8")
        (_settings_dir / "tokens.json").write_text('{"access_token": "desktop"}', encoding="utf-8")
    assert json.loads((_settings_dir / "tokens.json").read_text(encoding="utf-8")) == {"access_token": "desktop"}


def test_a_sign_in_the_run_deleted_deletes_nothing_of_the_operators(tmp_path, _settings_dir):
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    before = (_settings_dir / "tokens.json").read_bytes()
    with run_lite.run_settings(fixture_dir) as env:
        (_settings_of(env) / "tokens.json").unlink()
    assert (_settings_dir / "tokens.json").read_bytes() == before


def test_an_unchanged_sign_in_is_not_written_back(tmp_path, _settings_dir):
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    tokens = _settings_dir / "tokens.json"
    stamp = tokens.stat().st_mtime_ns
    with run_lite.run_settings(fixture_dir):
        pass
    assert tokens.stat().st_mtime_ns == stamp


def test_no_sign_in_refuses_the_run_settings_and_a_live_main(tmp_path, monkeypatch, _settings_dir, capsys):
    (_settings_dir / "tokens.json").unlink()
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    with pytest.raises(RuntimeError, match="no FamilySearch sign-in"):
        with run_lite.run_settings(fixture_dir):
            pass
    _live_main_ready(monkeypatch)
    monkeypatch.setattr(run_lite, "run_one", lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("ran")))
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixture_dir.parent)]) == 2
    assert "no FamilySearch sign-in" in capsys.readouterr().err


def test_the_server_is_pointed_at_the_run_settings(tmp_path, monkeypatch):
    _stub_auth(monkeypatch)
    seen = {}

    async def fake_turn(**kw):
        env = kw["server_env"]
        seen["env"] = env
        seen["tree_ids"] = kw["tree_ids"]
        seen["config"] = json.loads((_settings_of(env) / "config.json").read_text(encoding="utf-8"))
        return _record()

    monkeypatch.setattr(run_lite, "run_lite_turn", fake_turn)
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", lambda **_kw: {"verdict": "pass", "per_finding": []})
    fixture_dir, tree = _tree_fixture_dir(tmp_path)
    path, _ = asyncio.run(run_lite.run_one(
        fixture_dir, runlog_root=tmp_path / "out", mcp_server_entry=Path("dummy"),
        agent_model="m", effort=None, max_budget_usd=None, judge_model=None,
    ))
    assert seen["config"]["treeFixture"] == tree
    assert seen["tree_ids"] == frozenset({"KNS4-P6W"})
    assert not Path(seen["env"]["HOME"]).exists()
    log = json.loads(path.read_text(encoding="utf-8"))
    assert log["tree_fixture"] == "eval/tests/e2e/fx/starting-tree.gedcomx.json"


def test_the_options_hand_the_server_its_environment(tmp_path, monkeypatch):
    _stub_auth(monkeypatch)
    options = run_lite.build_lite_options(
        workspace=tmp_path, mcp_server_entry=Path("dummy"), model="m", effort=None,
        max_turns=1, max_budget_usd=None, server_env={"HOME": "h", "USERPROFILE": "h"},
    )
    assert options.mcp_servers["genealogy"]["env"] == {"HOME": "h", "USERPROFILE": "h"}
    assert "env" not in run_lite.genealogy_mcp_config(Path("dummy"))["genealogy"]


def test_a_dry_run_says_the_person_tools_answer_from_the_starting_tree(tmp_path, monkeypatch, capsys):
    _stub_auth(monkeypatch)
    fixtures = _fixture_dir(tmp_path).parent
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--dry-run"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["tree_tools_answer_from"] == "eval/tests/e2e/fx/starting-tree.gedcomx.json"
    assert report["server_env"] == {"HOME": run_lite.DRY_RUN_HOME, "USERPROFILE": run_lite.DRY_RUN_HOME}


# ── a server that ignores the starting tree never grades ────────────────────


def _text(obj):
    return [{"type": "text", "text": json.dumps(obj)}]


def test_a_person_tool_naming_someone_outside_the_starting_tree_is_found():
    tree = frozenset({"P1", "P2"})
    read = {"persons": [{"id": "P1", "names": [{"id": "N9"}]}, {"id": "LIVE-1"}], "relationships": [{"parent": "LIVE-2"}]}
    assert lite.foreign_person_ids(_text(read), tree) == ["LIVE-1"]
    warnings = {"personId": "P1", "warnings": [{"relatedPersonId": "LIVE-3"}, {"relatedPersonId": "P2"}]}
    assert lite.foreign_person_ids(_text(warnings), tree) == ["LIVE-3"]
    assert lite.foreign_person_ids(json.dumps({"persons": [{"id": "LIVE-4"}]}), tree) == ["LIVE-4"]


@pytest.mark.parametrize(
    "content",
    [
        _text({"persons": [{"id": "P1"}, {"id": "P2"}]}),
        "Person 'LIVE-1' not found.",
        [{"type": "text", "text": "{not json"}],
        [{"type": "image", "data": "x"}],
        None,
    ],
)
def test_an_answer_naming_only_tree_persons_or_no_json_names_no_one(content):
    assert lite.foreign_person_ids(content, frozenset({"P1", "P2"})) == []


def _person_result(tool, body):
    return [
        _init(),
        AssistantMessage(content=[ToolUseBlock(id="t1", name=f"mcp__genealogy__{tool}", input={"personId": "P1"})], model="m"),
        UserMessage(content=[ToolResultBlock(tool_use_id="t1", content=_text(body), is_error=False)]),
        AssistantMessage(content=[TextBlock(text="Father: LIVE-1.")], model="m"),
        _result(),
    ]


@pytest.mark.parametrize("tool", lite.TREE_TOOLS)
def test_a_person_tool_answering_from_live_family_tree_ends_the_run(tmp_path, monkeypatch, tool):
    body = {"persons": [{"id": "P1"}, {"id": "LIVE-1"}]}
    record, _, _ = _turn(tmp_path, monkeypatch, messages=_person_result(tool, body), tree_ids=frozenset({"P1"}))
    assert record["aborted_reason"] == "tree_fixture_ignored"
    assert "LIVE-1" in record["error"] and tool in record["error"]
    assert "tree_fixture_ignored" in run_lite.NEVER_HAPPENED


@pytest.mark.parametrize(
    "tool, body",
    [
        ("person_read", {"persons": [{"id": "P1"}]}),
        ("record_read", {"persons": [{"id": "RECORD-PERSONA"}]}),
    ],
)
def test_a_tree_answer_and_a_record_answer_run_on(tmp_path, monkeypatch, tool, body):
    record, _, _ = _turn(tmp_path, monkeypatch, messages=_person_result(tool, body), tree_ids=frozenset({"P1"}))
    assert record["aborted_reason"] is None


def _build(tmp_path, *, switch=True, importers=("person-read.js", "person-ancestors.js")):
    entry = tmp_path / "build" / "index.js"
    (entry.parent / "utils").mkdir(parents=True)
    (entry.parent / "tools").mkdir()
    if switch:
        (entry.parent / "utils" / "tree-fixture.js").write_text("export {}", encoding="utf-8")
    for tool in ("person-read.js", "person-ancestors.js"):
        body = 'import { loadTreeFixture } from "../utils/tree-fixture.js";' if tool in importers else "export {}"
        (entry.parent / "tools" / tool).write_text(body, encoding="utf-8")
    return entry


def test_the_build_check_looks_for_the_switch_beside_the_server_entry(tmp_path):
    assert lite.server_lacks_tree_fixture(_build(tmp_path / "a")) is False
    assert lite.server_lacks_tree_fixture(_build(tmp_path / "b", switch=False)) is True


@pytest.mark.parametrize("importers", [("person-ancestors.js",), ("person-read.js",), ()])
def test_a_switch_file_left_beside_tools_built_without_it_is_refused(tmp_path, importers):
    assert lite.server_lacks_tree_fixture(_build(tmp_path, importers=importers)) is True


def test_the_real_build_passes_the_build_check():
    entry = REPO / "packages" / "engine" / "mcp-server" / "build" / "index.js"
    if not entry.is_file():
        pytest.skip("compiled MCP build absent")
    assert lite.server_lacks_tree_fixture(entry) is False


def test_a_dry_run_on_a_build_without_the_switch_is_still_allowed(tmp_path, monkeypatch):
    _stub_auth(monkeypatch)
    monkeypatch.setattr(run_lite, "server_lacks_tree_fixture", lambda _entry: True)
    monkeypatch.setattr(run_lite, "open_query", _must_not_run)
    fixtures = _fixture_dir(tmp_path).parent
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--dry-run"]) == 0


# ── the copied sign-in: owner-only, never left behind ───────────────────────


def test_a_copied_back_sign_in_is_owner_only(tmp_path, monkeypatch, _settings_dir):
    modes = []
    real_chmod = os.chmod

    def spy(path, mode, *a, **kw):
        modes.append((Path(path).name, mode))
        return real_chmod(path, mode, *a, **kw)

    monkeypatch.setattr(run_lite.os, "chmod", spy)
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    with run_lite.run_settings(fixture_dir) as env:
        (_settings_of(env) / "tokens.json").write_text('{"access_token": "refreshed"}', encoding="utf-8")
    assert ("tokens.json.lite-run", 0o600) in modes


def test_a_failed_copy_back_leaves_no_staged_sign_in(tmp_path, monkeypatch, _settings_dir, capsys):
    def refuse(*_a, **_kw):
        raise OSError("disk full")

    monkeypatch.setattr(run_lite.os, "replace", refuse)
    before = (_settings_dir / "tokens.json").read_bytes()
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    with run_lite.run_settings(fixture_dir) as env:
        (_settings_of(env) / "tokens.json").write_text('{"access_token": "refreshed"}', encoding="utf-8")
        home = Path(env["HOME"])
    assert (_settings_dir / "tokens.json").read_bytes() == before
    assert sorted(x.name for x in _settings_dir.iterdir()) == ["tokens.json"]
    assert not home.exists()
    assert "disk full" in capsys.readouterr().err


def test_a_killed_runs_settings_folder_is_swept_and_a_fresh_one_kept(tmp_path, capsys):
    systemp = Path(tempfile.gettempdir())
    old = systemp / "lite-home-killed"
    (old / ".familysearch-mcp").mkdir(parents=True)
    (old / ".familysearch-mcp" / "tokens.json").write_text("{}", encoding="utf-8")
    day_ago = time.time() - run_lite.STALE_SETTINGS_SECONDS - 60
    os.utime(old, (day_ago, day_ago))
    running = systemp / "lite-home-running"
    running.mkdir()
    other = systemp / "unrelated-old"
    other.mkdir()
    os.utime(other, (day_ago, day_ago))
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    with run_lite.run_settings(fixture_dir):
        assert not old.exists()
    assert running.exists() and other.exists()
    assert "lite-home-killed" in capsys.readouterr().err


# ── second review: false aborts, oversized answers, the run's own tree, live folders ──


def test_an_id_person_warnings_could_not_read_names_no_one():
    listed = {"results": [
        {"personId": "P1", "warningCount": 0, "warnings": []},
        {"personId": "LIVE-X", "error": "Person LIVE-X not found in the FamilySearch Family Tree."},
        {"personId": " P2", "warningCount": 0, "warnings": []},
    ]}
    assert lite.foreign_person_ids(_text(listed), frozenset({"P1", "P2"})) == []
    listed["results"][0]["warnings"] = [{"relatedPersonId": "LIVE-3"}]
    assert lite.foreign_person_ids(_text(listed), frozenset({"P1", "P2"})) == ["LIVE-3"]


def _pointer(saved_to, preview):
    return (
        f"<persisted-output>\nOutput too large (61.2KB). Full output saved to: {saved_to}\n\n"
        f"Preview (first 2KB):\n{preview}\n...\n</persisted-output>"
    )


def test_an_answer_the_cli_saved_to_a_file_is_checked_from_the_file(tmp_path):
    tree = frozenset({"P1", "N1"})
    saved = tmp_path / "toolu_1.txt"
    saved.write_text(json.dumps({"persons": [{"id": "P1"}, {"id": "LIVE-5"}]}), encoding="utf-8")
    assert lite.foreign_person_ids(_pointer(saved, '{"persons": [{"id": "P1"'), tree) == ["LIVE-5"]
    saved.write_text(json.dumps([{"type": "text", "text": json.dumps({"persons": [{"id": "LIVE-6"}]})}]), encoding="utf-8")
    assert lite.foreign_person_ids(_text_block(_pointer(saved, "{")), tree) == ["LIVE-6"]
    saved.write_text(json.dumps({"persons": [{"id": "P1", "names": [{"id": "N9"}]}]}), encoding="utf-8")
    assert lite.foreign_person_ids(_pointer(saved, '{"persons": [{"id": "P1"'), tree) == []


def _text_block(text):
    return [{"type": "text", "text": text}]


@pytest.mark.parametrize(
    "text, want",
    [
        (_pointer("C:/gone/toolu_2.txt", '{"persons": [{"id": "P1", "names": [{"id": "N1"}]}, {"id": "LIVE-7"'), ["LIVE-7"]),
        (_pointer("C:/gone/toolu_2.txt", '{"persons": [{"id": "P1", "names": [{"id": "N1"}]}'), []),
        ('Error: result (130,000 characters) exceeds maximum allowed tokens. Failed to save output to file: disk full. '
         '{\\"personId\\":\\"LIVE-8\\"}', ["LIVE-8"]),
        ('Output too large (90KB). It could not be saved, so only the first 2KB are shown; the rest was dropped.\n'
         '{"warnings": [{"relatedPersonId": "P1"}]}', []),
    ],
)
def test_an_answer_the_cli_cut_short_is_checked_from_what_it_shows(text, want):
    assert lite.foreign_person_ids(_text_block(text), frozenset({"P1", "N1"})) == want


def _local_id_fixture(tmp_path, *, subjects=("I1",)):
    d = _fixture_dir(tmp_path, pid="G7JB-Y46")
    tree = {
        "persons": [
            {"id": "I1", "gender": "Male", "names": [{"id": "N1", "given": "Charles"}]},
            {"id": "I2", "gender": "Male", "names": [{"id": "N2", "given": "William"}]},
        ],
        "relationships": [{"id": "R1", "type": "ParentChild", "parent": "I2", "child": "I1"}],
        "sources": [{"id": "S1", "title": "t"}],
    }
    (d / "starting-tree.gedcomx.json").write_text(json.dumps(tree), encoding="utf-8")
    (d / "starting-research.json").write_text(
        json.dumps({"project": {"subject_person_ids": list(subjects)}}), encoding="utf-8",
    )
    return d


def test_a_tree_keyed_by_local_ids_gives_its_subject_the_prompts_familysearch_id(tmp_path):
    d = _local_id_fixture(tmp_path)
    tree, changes = run_lite.run_tree(d)
    assert [p["id"] for p in tree["persons"]] == ["G7JB-Y46", "I2"]
    assert tree["relationships"][0]["child"] == "G7JB-Y46"
    assert changes == ["I1 is G7JB-Y46, the prompt's FamilySearch ID"]
    assert run_lite.starting_tree_ids(d) == frozenset({"G7JB-Y46", "I2", "N1", "N2", "R1", "S1"})


def test_the_person_the_tree_was_snapshotted_from_goes_first(tmp_path):
    d = _fixture_dir(tmp_path, pid="KNS4-P6W")
    tree = {"persons": [{"id": "FATHER-1", "names": []}, {"id": "KNS4-P6W", "names": []}], "relationships": [], "sources": []}
    (d / "starting-tree.gedcomx.json").write_text(json.dumps(tree), encoding="utf-8")
    run, changes = run_lite.run_tree(d)
    assert [p["id"] for p in run["persons"]] == ["KNS4-P6W", "FATHER-1"]
    assert changes == ["KNS4-P6W, the person the tree was snapshotted from, first"]
    with run_lite.run_settings(d) as env:
        config = json.loads((_settings_of(env) / "config.json").read_text(encoding="utf-8"))
    assert [p["id"] for p in config["treeFixture"]["persons"]] == ["KNS4-P6W", "FATHER-1"]


def test_every_fixtures_prompt_names_a_person_its_run_tree_holds_first_or_not():
    """The prompt's FamilySearch ID is a person the run's tree holds, and the person the tree
    was snapshotted from is its first person, in every e2e fixture."""
    checked = 0
    for d in sorted((REPO / "eval" / "tests" / "e2e").iterdir()):
        if not (d / "fixture.json").is_file() or not (d / run_lite.STARTING_TREE).is_file():
            continue
        tree, _ = run_lite.run_tree(d)
        persons = [p["id"] for p in tree.get("persons") or []]
        pid = run_lite.fixture_pid(d)
        assert pid is None or pid in persons, d.name
        source = lite.real_pid(json.loads((d / "fixture.json").read_text(encoding="utf-8")).get("source_pid"))
        assert source is None or not persons or persons[0] == source, d.name
        checked += 1
    assert checked > 150


def test_the_log_names_what_the_run_changed_in_the_tree(tmp_path, monkeypatch):
    _stub_auth(monkeypatch)
    monkeypatch.setattr(run_lite, "run_lite_turn", _fake_turn(_record()))
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", lambda **_kw: {"verdict": "pass", "per_finding": []})
    d = _local_id_fixture(tmp_path)
    path, _ = asyncio.run(run_lite.run_one(
        d, runlog_root=tmp_path / "out", mcp_server_entry=Path("dummy"),
        agent_model="m", effort=None, max_budget_usd=None, judge_model=None,
    ))
    log = json.loads(path.read_text(encoding="utf-8"))
    assert log["tree_fixture_changes"] == ["I1 is G7JB-Y46, the prompt's FamilySearch ID"]


def test_a_run_still_going_keeps_its_folder_however_old(tmp_path):
    fixture_dir, _ = _tree_fixture_dir(tmp_path)
    with run_lite.run_settings(fixture_dir) as env:
        home = Path(env["HOME"])
        run_lite.remove_stale_settings(now=time.time() + 10 * run_lite.STALE_SETTINGS_SECONDS)
        assert (_settings_of(env) / "tokens.json").is_file()
    assert not home.exists()


def test_a_killed_runs_folder_whose_lock_no_one_holds_is_swept(tmp_path, capsys):
    old = Path(tempfile.gettempdir()) / "lite-home-dead"
    (old / ".familysearch-mcp").mkdir(parents=True)
    (old / run_lite.LOCK_FILE).write_bytes(b"\0")
    day_ago = time.time() - run_lite.STALE_SETTINGS_SECONDS - 60
    os.utime(old, (day_ago, day_ago))
    run_lite.remove_stale_settings()
    assert not old.exists()
    assert "lite-home-dead" in capsys.readouterr().err


# ── the plugin's skills (issue #5162) ───────────────────────────────────────

_SKILL = "genealogy-skills:probe-opening"
#: What the CLI's own bundled skills look like in a session's list: there with the
#: plugin's skills on or off, and never offered to the model (live probe, CLI 2.1.308).
_BUNDLED = ["deep-research", "design", "dataviz", "update-config"]


def _plugin(tmp_path, *skills, name="genealogy-skills"):
    """A plugin folder as a checkout holds it: the manifest, the named skills, and the
    strays a run must not load."""
    root = tmp_path / "plugin-src"
    (root / ".claude-plugin").mkdir(parents=True)
    (root / ".claude-plugin" / "plugin.json").write_text(json.dumps({"name": name}), encoding="utf-8")
    (root / "skills").mkdir()
    (root / "skills" / ".gitkeep").write_text("", encoding="utf-8")
    for skill in skills:
        (root / "skills" / skill).mkdir()
        (root / "skills" / skill / "SKILL.md").write_text(
            f"---\nname: {skill}\ndescription: test\n---\nbody\n", encoding="utf-8",
        )
    (root / "hooks" / "__pycache__").mkdir(parents=True)
    (root / "hooks" / "hooks.json").write_text("{}", encoding="utf-8")
    (root / "agents").mkdir()
    (root / "agents" / "stray.md").write_text("stray", encoding="utf-8")
    return root


def _options(tmp_path, monkeypatch, **kw):
    _stub_auth(monkeypatch)

    async def hook(*_a):
        return {}

    return run_lite.build_lite_options(
        workspace=tmp_path, mcp_server_entry=Path("dummy"), model="claude-opus-5-5",
        effort=None, max_turns=40, max_budget_usd=None, pretool_hook=hook, **kw,
    )


def test_options_with_skills_load_the_runs_copy_and_grant_skill_alone(tmp_path, monkeypatch):
    copy = tmp_path / "copy"
    opts = _options(tmp_path, monkeypatch, skills=(_SKILL, "genealogy-skills:other"), plugin_dir=copy)
    assert opts.plugins == [{"type": "local", "path": str(copy)}]
    assert opts.tools == ["Skill"]
    assert opts.skills == [_SKILL, "genealogy-skills:other"]  # never "all"
    assert opts.setting_sources == []  # explicit: unset, skills= loads the operator's settings
    assert "Skill" not in opts.disallowed_tools
    assert set(lite.BUILTIN_BACKSTOP) - {"Skill"} <= set(opts.disallowed_tools)
    assert "Read" in opts.disallowed_tools
    assert opts.allowed_tools == ["mcp__genealogy"]


def test_options_with_no_skills_are_those_of_a_run_with_no_plugin(tmp_path, monkeypatch):
    """The switch off and an empty plugin both come here: `run_skills` gives ()."""
    opts = _options(tmp_path, monkeypatch, skills=(), plugin_dir=tmp_path / "copy")
    assert opts.plugins == [] and opts.skills is None
    assert opts.tools == [] and opts.setting_sources == []
    assert "Skill" in opts.disallowed_tools
    assert list(opts.disallowed_tools) == list(lite.BUILTIN_BACKSTOP)


def test_skills_without_the_runs_copy_of_the_plugin_are_refused(tmp_path, monkeypatch):
    with pytest.raises(ValueError, match="plugin"):
        _options(tmp_path, monkeypatch, skills=(_SKILL,))


def test_the_switch_off_and_an_empty_plugin_ask_for_no_skill(tmp_path):
    full = _plugin(tmp_path, "probe-opening", "b-skill")
    assert run_lite.run_skills(True, full) == ("genealogy-skills:b-skill", _SKILL)
    assert run_lite.run_skills(False, full) == ()
    empty = _plugin(tmp_path / "e")
    assert run_lite.run_skills(True, empty) == ()


def test_a_folder_with_no_skill_file_or_no_manifest_is_no_skill(tmp_path):
    root = _plugin(tmp_path, "real")
    (root / "skills" / "no-file").mkdir()
    (root / "skills" / "loose.md").write_text("x", encoding="utf-8")
    assert lite.folder_skills(root) == ("genealogy-skills:real",)
    (root / ".claude-plugin" / "plugin.json").write_text("{not json", encoding="utf-8")
    assert lite.folder_skills(root) == ()


def test_the_repos_plugin_lists_the_skills_its_folder_holds():
    skills = lite.SKILLS_PLUGIN / "skills"
    held = sorted(d.name for d in skills.iterdir() if (d / "SKILL.md").is_file())
    assert lite.plugin_name() == "genealogy-skills"
    assert lite.folder_skills() == tuple(f"genealogy-skills:{n}" for n in held)


def test_the_runs_copy_holds_only_what_the_plugin_ships(tmp_path):
    root = _plugin(tmp_path, "probe-opening")
    (root / "skills" / "probe-opening" / "__pycache__").mkdir()
    copy = lite.stage_plugin(tmp_path / "copy", root)
    files = sorted(p.relative_to(copy).as_posix() for p in copy.rglob("*") if p.is_file())
    assert files == [".claude-plugin/plugin.json", "skills/probe-opening/SKILL.md"]
    assert not list(copy.rglob("__pycache__"))
    assert not (copy / "hooks").exists() and not (copy / "agents").exists()


def test_the_runner_copies_what_the_packager_packs():
    import re

    source = (REPO / "scripts" / "package-plugin.mjs").read_text(encoding="utf-8")
    packed = re.search(r"^const INCLUDE = \[(.*?)\];", source, re.M)
    assert packed, "package-plugin.mjs no longer declares INCLUDE on one line"
    assert tuple(re.findall(r'"([^"]+)"', packed.group(1))) == lite.PLUGIN_INCLUDE


@pytest.mark.parametrize("asked", [_SKILL, "probe-opening", f" {_SKILL} "])
def test_a_skill_call_for_a_run_skill_is_let_through_and_counts_toward_the_cap(tmp_path, monkeypatch, asked):
    record, sink, _ = _turn(
        tmp_path, monkeypatch, skills=(_SKILL,), caps={"tool_calls": 1},
        inputs=[("s", _call("Skill", skill=asked)), ("next", _call("mcp__genealogy__record_search"))],
    )
    assert sink["s"] == {}
    assert sink["next"]["stopReason"] == "max_tool_calls"
    assert record["blocked_context_calls"] == []


@pytest.mark.parametrize(
    "args", [{"skill": "deep-research"}, {"skill": "other-plugin:probe-opening"}, {"skill": ""}, {"skill": None}, {}],
)
def test_a_skill_call_naming_anything_else_is_refused(tmp_path, monkeypatch, args):
    record, sink, _ = _turn(tmp_path, monkeypatch, skills=(_SKILL,), inputs=[("s", _call("Skill", **args))])
    assert sink["s"]["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert record["blocked_context_calls"][0]["blocked_by"] == "lite_surface"


def test_a_skill_call_in_a_run_without_skills_is_refused(tmp_path, monkeypatch):
    record, sink, _ = _turn(tmp_path, monkeypatch, inputs=[("s", _call("Skill", skill=_SKILL))])
    assert sink["s"]["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert record["blocked_context_calls"][0]["blocked_by"] == "lite_surface"


@pytest.mark.parametrize("tool", ["Bash", "Read"])
def test_a_run_with_skills_still_refuses_every_other_builtin(tmp_path, monkeypatch, tool):
    _, sink, _ = _turn(tmp_path, monkeypatch, skills=(_SKILL,), inputs=[("c", _call(tool, skill=_SKILL))])
    assert sink["c"]["hookSpecificOutput"]["permissionDecision"] == "deny"


def _skills_init(tools=("Skill",), skills=(_SKILL, *_BUNDLED), **extra):
    return _init(list(tools), skills=list(skills), **extra)


def test_a_session_listing_skill_is_a_lite_run_only_with_skills_on(tmp_path, monkeypatch):
    on, _, _ = _turn(tmp_path / "on", monkeypatch, skills=(_SKILL,), messages=[_skills_init(), _result()])
    assert on["aborted_reason"] is None
    off, _, _ = _turn(tmp_path / "off", monkeypatch, messages=[_skills_init(), _result()])
    assert off["aborted_reason"] == "lite_tool_surface" and "Skill" in off["error"]


def test_a_session_with_skills_offering_another_builtin_is_not_a_lite_run(tmp_path, monkeypatch):
    record, _, _ = _turn(
        tmp_path, monkeypatch, skills=(_SKILL,), messages=[_skills_init(tools=("Skill", "Read")), _result()],
    )
    assert record["aborted_reason"] == "lite_tool_surface" and "Read" in record["error"]


#: The two failures the live probe produced, as the CLI reported them.
_CORRUPT = {"plugin": "inline[0]", "type": "generic-error", "path": "/tmp/x/plugin",
            "message": "Failed to load plugin: Plugin plugin has a corrupt manifest file"}
_NO_PATH = {"plugin": "inline[0]", "type": "path-not-found", "path": "/tmp/x/nope",
            "message": "Path not found: /tmp/x/nope"}


@pytest.mark.parametrize(
    "init, says",
    [
        (_skills_init(skills=_BUNDLED, plugin_errors=[_CORRUPT]), "corrupt manifest"),
        (_skills_init(skills=_BUNDLED, plugin_errors=[_NO_PATH]), "Path not found"),
        # Listed, but a plugin still failed: the skill may be half a plugin.
        (_skills_init(plugin_errors=[_NO_PATH]), "Path not found"),
        (_skills_init(skills=_BUNDLED), _SKILL),
        (_skills_init(skills=["genealogy-skills:probe-openin", "probe-opening"]), _SKILL),
        (_init(["Skill"]), _SKILL),
        (_init(["Skill"], skills=None), _SKILL),
    ],
)
def test_a_session_without_the_runs_skills_never_happened(tmp_path, monkeypatch, init, says):
    record, _, _ = _turn(tmp_path, monkeypatch, skills=(_SKILL,), messages=[init, _assistant(), _result()])
    assert record["aborted_reason"] == "skills_unavailable"
    assert says in record["error"]
    assert record["narration"] == []  # ended at the init, before the model said anything
    assert "skills_unavailable" in run_lite.NEVER_HAPPENED


@pytest.mark.parametrize("extra", [{}, {"plugin_errors": None}, {"plugin_errors": []}])
def test_a_session_holding_the_runs_skills_runs_and_records_only_the_plugins(tmp_path, monkeypatch, extra):
    record, _, _ = _turn(tmp_path, monkeypatch, skills=(_SKILL,), messages=[_skills_init(**extra), _result()])
    assert record["aborted_reason"] is None
    assert record["skills_offered"] == [_SKILL]


def test_a_run_without_skills_ignores_a_plugin_error_and_offers_none(tmp_path, monkeypatch):
    """With the switch off no plugin is asked for, so one failing is not this run's."""
    record, _, _ = _turn(tmp_path, monkeypatch, messages=[
        _init([], skills=_BUNDLED, plugin_errors=[_NO_PATH]), _result(),
    ])
    assert record["aborted_reason"] is None
    assert record["skills_offered"] == [] and record["skills_loaded"] == []


def _skill_call(skill, *, summary="Launching skill", is_error=False):
    return {"tool": "Skill", "args": {"skill": skill}, "response_summary": summary, "is_error": is_error}


def test_a_skill_is_loaded_when_its_call_came_back_without_an_error():
    calls = [
        _skill_call("probe-opening"),
        _skill_call(_SKILL),  # the same skill again: once
        _skill_call("genealogy-skills:failed", is_error=True),
        _skill_call("genealogy-skills:cut-off", summary=None),  # no result arrived
        _skill_call("deep-research"),
        {"tool": "mcp__genealogy__record_search", "args": {"skill": _SKILL}, "response_summary": "{}", "is_error": False},
        _skill_call("genealogy-skills:second"),
    ]
    run = (_SKILL, "genealogy-skills:failed", "genealogy-skills:cut-off", "genealogy-skills:second")
    assert lite.loaded_skills(calls, run) == [_SKILL, "genealogy-skills:second"]
    assert lite.loaded_skills(calls, ()) == []
    assert lite.loaded_skills(None, run) == []


def test_a_run_records_the_skill_it_loaded(tmp_path, monkeypatch):
    use = AssistantMessage(content=[ToolUseBlock(id="t1", name="Skill", input={"skill": _SKILL})], model="m")
    back = UserMessage(content=[ToolResultBlock(tool_use_id="t1", content=f"Launching skill: {_SKILL}")])
    record, _, _ = _turn(tmp_path, monkeypatch, skills=(_SKILL,), messages=[_skills_init(), use, back, _result()])
    assert record["skills_offered"] == [_SKILL] and record["skills_loaded"] == [_SKILL]


def test_a_skill_call_that_errored_loaded_nothing(tmp_path, monkeypatch):
    use = AssistantMessage(content=[ToolUseBlock(id="t1", name="Skill", input={"skill": _SKILL})], model="m")
    back = UserMessage(content=[ToolResultBlock(tool_use_id="t1", content="no", is_error=True)])
    record, _, _ = _turn(tmp_path, monkeypatch, skills=(_SKILL,), messages=[_skills_init(), use, back, _result()])
    assert record["skills_offered"] == [_SKILL] and record["skills_loaded"] == []


def _run_one_with(tmp_path, monkeypatch, *, plugin, skills_enabled=True, tool_search=False, entry=Path("dummy")):
    """`run_one` with the turn faked; returns (log, what the turn was handed)."""
    got: dict = {}

    async def fake(**kw):
        got.update(skills=kw["skills"], plugin_dir=kw["plugin_dir"], workspace=list(kw["workspace"].iterdir()),
                   tool_search=kw.get("tool_search"))
        if kw["plugin_dir"] is not None:
            got["copied"] = sorted(p.relative_to(kw["plugin_dir"]).as_posix() for p in kw["plugin_dir"].rglob("*") if p.is_file())
            got["beside_workspace"] = kw["plugin_dir"].parent == kw["workspace"].parent
        return _record(skills_offered=list(kw["skills"]), skills_loaded=list(kw["skills"])[:1])

    monkeypatch.setattr(run_lite, "run_lite_turn", fake)
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", lambda **_kw: {"overall": "pass"})
    path, _ = asyncio.run(run_lite.run_one(
        _fixture_dir(tmp_path), runlog_root=tmp_path / "out", mcp_server_entry=entry,
        agent_model="claude-opus-5-5", effort=None, max_budget_usd=None, judge_model=None,
        skills_enabled=skills_enabled, plugin_source=plugin, tool_search=tool_search,
    ))
    return json.loads(path.read_text(encoding="utf-8")), got


def test_a_run_loads_a_copy_of_the_plugin_and_logs_its_skills(tmp_path, monkeypatch):
    plugin = _plugin(tmp_path, "probe-opening")
    log, got = _run_one_with(tmp_path, monkeypatch, plugin=plugin)
    assert got["skills"] == (_SKILL,)
    assert got["plugin_dir"] != plugin and got["beside_workspace"] and got["workspace"] == []
    assert got["copied"] == [".claude-plugin/plugin.json", "skills/probe-opening/SKILL.md"]
    assert not got["plugin_dir"].exists()  # the copy goes with the run's temp folder
    assert log["skills_enabled"] is True
    assert log["skills_offered"] == [_SKILL] and log["skills_loaded"] == [_SKILL]
    assert log["lite_schema_version"] == 1


def test_a_run_with_the_switch_off_loads_no_plugin_and_says_so(tmp_path, monkeypatch):
    log, got = _run_one_with(tmp_path, monkeypatch, plugin=_plugin(tmp_path, "probe-opening"), skills_enabled=False)
    assert got["skills"] == () and got["plugin_dir"] is None
    assert log["skills_enabled"] is False
    assert log["skills_offered"] == [] and log["skills_loaded"] == []


def test_a_run_on_an_empty_plugin_loads_no_plugin_with_the_switch_on(tmp_path, monkeypatch):
    log, got = _run_one_with(tmp_path, monkeypatch, plugin=_plugin(tmp_path))
    assert got["skills"] == () and got["plugin_dir"] is None
    assert log["skills_enabled"] is True and log["skills_offered"] == []


@pytest.mark.parametrize("flags, enabled", [([], True), (["--no-skills"], False)])
def test_a_dry_run_names_the_folders_skills_and_the_switch(tmp_path, monkeypatch, capsys, flags, enabled):
    _stub_auth(monkeypatch)
    monkeypatch.setattr(run_lite, "open_query", _must_not_run)
    monkeypatch.setattr(lite, "SKILLS_PLUGIN", _plugin(tmp_path, "probe-opening"))
    fixtures = _fixture_dir(tmp_path).parent
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--dry-run", *flags]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["skills_enabled"] is enabled
    assert report["skills_would_offer"] == ([_SKILL] if enabled else [])
    assert report["skills"] == ([_SKILL] if enabled else None)
    assert report["builtin_tools"] == (["Skill"] if enabled else [])
    assert ("Skill" in report["disallowed_tools"]) is (not enabled)
    assert report["plugins"] == ([{"type": "local", "path": run_lite.DRY_RUN_PLUGIN}] if enabled else [])
    assert report["workspace"] == [] and report["setting_sources"] == []


def test_a_dry_run_on_the_repos_plugin_offers_what_its_folder_holds(tmp_path, monkeypatch, capsys):
    _stub_auth(monkeypatch)
    fixtures = _fixture_dir(tmp_path).parent
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--dry-run"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["skills_enabled"] is True
    assert report["skills_would_offer"] == list(lite.folder_skills())


def test_the_switch_reaches_a_live_run(tmp_path, monkeypatch):
    _live_main_ready(monkeypatch)
    seen: list = []

    async def fake_run_one(d, **kw):
        seen.append(kw["skills_enabled"])
        raise RuntimeError("stop here")

    monkeypatch.setattr(run_lite, "run_one", fake_run_one)
    fixtures = _fixture_dir(tmp_path).parent
    run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures)])
    run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--no-skills"])
    assert seen == [True, False]


def test_grading_an_old_run_takes_no_skills_switch(tmp_path):
    with pytest.raises(SystemExit) as e:
        run_lite.main(["--grade-run", str(tmp_path / "run-2026-11-23_15-18-10.json"), "--no-skills"])
    assert e.value.code == 2


def test_the_makefile_passes_the_switch():
    recipe = (REPO / "Makefile").read_text(encoding="utf-8")
    line = next(l for l in recipe.splitlines() if "e2e.run_lite --test" in l)
    assert "$(if $(filter 0 false no off,$(SKILLS)),--no-skills,)" in line


# ── tool search (issue #5181: a mode that loads tools on demand, as Claude Desktop does) ──


def _sub(tmp_path, name):
    d = tmp_path / name
    d.mkdir()
    return d


def _options(tmp_path, monkeypatch, **kw):
    _stub_auth(monkeypatch)
    return run_lite.build_lite_options(
        workspace=tmp_path, mcp_server_entry=Path("dummy"), model="claude-opus-5-5",
        effort=None, max_turns=40, max_budget_usd=None, **kw,
    )


@pytest.mark.parametrize("skills", [(), (_SKILL,)])
def test_tool_search_on_holds_tool_search_and_defers_the_servers_tools(tmp_path, monkeypatch, skills):
    opts = _options(tmp_path, monkeypatch, tool_search=True, skills=skills,
                    plugin_dir=tmp_path / "plugin" if skills else None)
    assert opts.env.get("ENABLE_TOOL_SEARCH") == "true"
    assert "ToolSearch" in opts.tools and "ToolSearch" not in opts.disallowed_tools
    assert ("Skill" in opts.tools) is bool(skills)
    assert set(lite.BUILTIN_BACKSTOP) - {"ToolSearch", "Skill"} <= set(opts.disallowed_tools)


def test_tool_search_is_off_by_default_and_refused_by_name(tmp_path, monkeypatch):
    opts = _options(tmp_path, monkeypatch)
    assert "ToolSearch" not in opts.tools and "ToolSearch" in opts.disallowed_tools


@pytest.mark.parametrize("on, extras", [(False, ["ToolSearch"]), (True, [])])
def test_tool_search_is_an_extra_on_the_surface_only_when_off(on, extras):
    listed = ["mcp__genealogy__record_read", "ToolSearch"]
    assert lite.off_surface_tools(listed, tool_search_on=on) == extras
    assert lite.off_surface_tools([*listed, "Bash"], tool_search_on=on) == sorted([*extras, "Bash"])


def test_a_tool_search_session_listing_tool_search_starts(tmp_path, monkeypatch):
    init = _init(["mcp__genealogy__record_read", "ToolSearch"])
    on, _, _ = _turn(_sub(tmp_path, "on"), monkeypatch, tool_search=True, messages=[init, _result()])
    assert on["aborted_reason"] is None
    off, _, _ = _turn(_sub(tmp_path, "off"), monkeypatch, messages=[init, _result()])
    assert off["aborted_reason"] == "lite_tool_surface"


def test_the_hook_lets_tool_search_through_only_with_tool_search_on(tmp_path, monkeypatch):
    on, sink, _ = _turn(_sub(tmp_path, "on"), monkeypatch, tool_search=True, caps={"tool_calls": 1},
                        inputs=[("ts", _call("ToolSearch", query="record")), ("next", _call("mcp__genealogy__record_read"))])
    assert sink["ts"] == {} and on["blocked_context_calls"] == []
    assert sink["next"]["stopReason"] == "max_tool_calls"
    off, sink, _ = _turn(_sub(tmp_path, "off"), monkeypatch, inputs=[("ts", _call("ToolSearch", query="record"))])
    assert sink["ts"]["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert off["blocked_context_calls"][0]["blocked_by"] == "lite_surface"


def _misses(n):
    out = []
    for i in range(n):
        out += [
            AssistantMessage(content=[ToolUseBlock(id=f"m{i}", name="ToolSearch", input={"query": "genealogy"})], model="m"),
            UserMessage(content=[ToolResultBlock(tool_use_id=f"m{i}", content="No matching deferred tools found", is_error=False)]),
        ]
    return out


def test_three_tool_searches_finding_nothing_end_a_tool_search_run_as_never_happened(tmp_path, monkeypatch):
    record, _, _ = _turn(_sub(tmp_path, "three"), monkeypatch, tool_search=True, messages=[_init(), *_misses(3), _result()])
    assert record["aborted_reason"] == "mcp_unavailable"
    assert "mcp_unavailable" in run_lite.NEVER_HAPPENED
    two, _, _ = _turn(_sub(tmp_path, "two"), monkeypatch, tool_search=True, messages=[_init(), *_misses(2), _result()])
    assert two["aborted_reason"] is None


def test_a_genealogy_call_before_the_misses_keeps_the_run(tmp_path, monkeypatch):
    record, _, _ = _turn(tmp_path, monkeypatch, tool_search=True,
                         inputs=[("g", _call("mcp__genealogy__record_read"))],
                         messages=[_init(), *_misses(3), _result()])
    assert record["aborted_reason"] is None


@pytest.mark.parametrize("on", [False, True])
def test_the_log_records_the_tool_search_switch(tmp_path, monkeypatch, on):
    log, got = _run_one_with(tmp_path, monkeypatch, plugin=_plugin(tmp_path, "probe-opening"), tool_search=on)
    assert got["tool_search"] is on
    assert log["tool_search"] is on


def _reminder_build(tmp_path, text):
    build = tmp_path / "build"
    (build / "utils").mkdir(parents=True)
    if text is not None:
        (build / "utils" / "note-reminder.js").write_text(text, encoding="utf-8")
    return build / "index.js"


@pytest.mark.parametrize(
    "text, want",
    [
        ("export const SEARCH_REMINDER_ON = false;\n", False),
        ("export const SEARCH_REMINDER_ON = true;\n", True),
        ("export const SEARCH_REMINDER_ON=true;", True),
        ("export const SOMETHING_ELSE = true;\n", None),
        ("", None),
        (None, None),
        ("export const SEARCH_REMINDER_ON = true;\nexport const SEARCH_REMINDER_ON = false;\n", None),
    ],
    ids=["off", "on", "no-spaces", "no-constant", "empty-file", "no-file", "two-answers"],
)
def test_the_reminder_state_is_read_from_the_build(tmp_path, text, want):
    assert lite.search_reminder_on(_reminder_build(tmp_path, text)) is want


def test_the_log_records_the_builds_reminder_state(tmp_path, monkeypatch):
    entry = _reminder_build(_sub(tmp_path, "b"), "export const SEARCH_REMINDER_ON = false;\n")
    one = _sub(tmp_path, "one")
    log, _ = _run_one_with(one, monkeypatch, plugin=_plugin(one, "probe-opening"), entry=entry)
    assert log["search_reminder"] is False
    two = _sub(tmp_path, "two")
    log, _ = _run_one_with(two, monkeypatch, plugin=_plugin(two, "probe-opening"))
    assert log["search_reminder"] is None


def test_the_repos_build_reports_its_reminder_state():
    entry = lite.REPO_ROOT / "packages" / "engine" / "mcp-server" / "build" / "index.js"
    if not entry.is_file():
        pytest.skip("no engine build")
    assert lite.search_reminder_on(entry) in (True, False)


@pytest.mark.parametrize("flags, want", [([], "false"), (["--tool-search"], "true")])
def test_a_dry_run_names_the_tool_search_switch(tmp_path, monkeypatch, capsys, flags, want):
    _stub_auth(monkeypatch)
    monkeypatch.setattr(run_lite, "open_query", _must_not_run)
    fixtures = _fixture_dir(tmp_path).parent
    assert run_lite.main(["--test", "fx", "--fixtures-root", str(fixtures), "--dry-run", "--no-skills", *flags]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["tool_search"] == want
    assert ("ToolSearch" in report["builtin_tools"]) is (want == "true")


def test_grade_run_takes_no_tool_search(tmp_path, monkeypatch):
    run = _old_run(tmp_path)
    monkeypatch.setattr(run_lite.judge_module, "run_reply_judge", _must_not_run)
    with pytest.raises(SystemExit):
        run_lite.main(["--grade-run", str(run), "--tool-search"])
