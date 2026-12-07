"""The alpha's turn hooks: the pending-message halt, the completion halt, the system
prompt. The Stop hook (PR #2870 item 1d) was deleted in step mode's phase 2.

"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from pathlib import Path

import pytest

from app.agent import real_agent


class FakeMatcher:
    def __init__(self, **kw):
        self.kw = kw


def _hooks(project_dir: Path, monkeypatch) -> dict:
    return real_agent._build_hooks(FakeMatcher, project_dir)


def _write(project_dir: Path, status: str | None) -> None:
    doc = {} if status is None else {"project": {"status": status}}
    (project_dir / "research.json").write_text(json.dumps(doc), encoding="utf-8")


def _call(hook, payload=None):
    return asyncio.run(hook(payload or {"tool_name": "Read", "tool_input": {}}, "tid", None))


# ── 1d: the cap has to REACH the sandbox, and must not crash it ──────────────────


# ── 1b/1e reach the alpha: the two signals the shared predicate always accepted ──────


class _FakeAgent:
    """Just the surface `_build_hooks` reads off a RealAgent."""

    def __init__(self, *, spend: float = 0.0, pending: bool = False) -> None:
        self._spend, self._pending = spend, pending
        self.pending_user_message = lambda: self._pending

    def session_spend_usd(self) -> float:
        return self._spend


def _pretool(agent):
    """The unscoped PreToolUse callback -- the one that sees EVERY tool call."""
    from claude_agent_sdk import HookMatcher

    from app.agent import real_agent as ra

    hooks = ra._build_hooks(HookMatcher, Path("/project"), agent)
    return hooks["PreToolUse"][0].hooks[0]
def test_a_message_typed_mid_turn_is_taken_at_the_next_step_on_the_alpha():
    """`runner.serve` holds a pending message while `turn_task` is not done -- and under
    1d that task is the whole job, so the message waited a JOB boundary. The prototype
    answers at the next tool call, a median 2.6 s away.

    The FIRST call must do work: two messages typed in quick succession are held
    together (serve pops one, leaves the rest pending), so without the prototype's
    one-call rule the turn released for the first would halt at its own first tool
    call, do no work on it -- and that message is never re-queued."""
    quiet = asyncio.run(_pretool(_FakeAgent(pending=False))({}, None, None))
    assert quiet == {}

    hook = _pretool(_FakeAgent(pending=True))
    assert asyncio.run(hook({}, None, None)) == {}, \
        "the turn must engage with its own message before handing over"
    waiting = asyncio.run(hook({}, None, None))
    assert waiting.get("continue") is False
    assert "message" in waiting["stopReason"].lower()


def test_the_one_call_guard_holds_on_every_turn_not_only_the_first():
    """The hooks dict lives for the SESSION (the SDK client is cached), so a guard on the
    session-wide `tool_calls` lets every turn after the first halt at its own first call
    and the message that turn was released for gets no work. The guard counts per turn."""
    from app.agent import real_agent as ra

    agent = _FakeAgent(pending=True)
    hook = _pretool(agent)
    asyncio.run(hook({}, None, None))
    asyncio.run(hook({}, None, None))           # turn 1 hands over at its second call
    ra.RealAgent._begin_turn_hook_state(agent)  # turn 2, released for a held message
    assert asyncio.run(hook({}, None, None)) == {}, \
        "turn 2's first call must do work on its own message before handing over"
    assert asyncio.run(hook({}, None, None)).get("continue") is False


def test_a_subagent_call_does_not_take_a_waiting_message_on_the_alpha():
    """#3376: the pending-message halt is gated on the MAIN thread.
    A subagent call -- one carrying an `agent_id` KEY, membership not truthiness so None and
    "" count -- must run to the end of its task even with a message waiting; the message is
    taken at the orchestrator's next main-thread call. Without the gate a mid-task halt
    strands the orchestrator with the subagent's last in-progress note as its final report."""
    # ONE hook across the sequence, as in a real session: the counter is past the
    # one-call guard by the time the main-thread call arrives.
    hook = _pretool(_FakeAgent(pending=True))
    assert asyncio.run(hook({"agent_id": "record-extractor"}, None, None)) == {}
    assert asyncio.run(hook({"agent_id": None}, None, None)) == {}, (
        "agent_id present but falsy is STILL a subagent -- a truthiness test would halt it"
    )
    # The main thread (no agent_id key) still hands over at the next call.
    main = asyncio.run(hook({}, None, None))
    assert main.get("continue") is False and "message" in main["stopReason"].lower()


def test_the_halt_never_fails_a_tool_call_the_researcher_was_entitled_to_make():
    """This hook runs on EVERY tool call and it is not the restraint -- the deny hook is.
    A raising check here would fail calls for a reason that has nothing to do with them,
    so it allows and logs, exactly like the Stop hook's own except arm."""
    class Exploding:
        pending_user_message = staticmethod(lambda: False)

        def session_spend_usd(self):
            raise RuntimeError("the accumulator is broken")

    assert asyncio.run(_pretool(Exploding())({}, None, None)) == {}


def test_the_runner_is_what_tells_the_agent_a_message_is_waiting():
    """`pending` is a local of `serve()` -- the runner owns the backlog -- so the agent
    cannot see it any other way. Without this wire the hook above reads a lambda that is
    permanently False and the whole handover is dead code."""
    import ast
    import inspect
    import textwrap

    from app.agent import runner

    # Asserted on the STRUCTURE, not on the exact lambda text: an earlier draft matched
    # the source line verbatim and failed a legitimate refactor to a named closure, which
    # is how a guard gets `skip`ped within a month.
    tree = ast.parse(textwrap.dedent(inspect.getsource(runner.serve)))
    assigned = [
        node for node in ast.walk(tree)
        if isinstance(node, ast.Assign)
        and any(isinstance(t, ast.Attribute) and t.attr == "pending_user_message"
                for t in node.targets)
    ]
    assert assigned, (
        "the runner no longer publishes its backlog to the agent; the mid-turn handover "
        "silently reverts to a job boundary"
    )
    # ...and whatever it assigns has to actually read the backlog. A closure defined
    # elsewhere in serve() counts: resolve it by name rather than requiring a lambda.
    value = assigned[-1].value
    if isinstance(value, ast.Name):
        value = next(
            (n for n in ast.walk(tree)
             if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == value.id),
            value,
        )
    names = {n.id for n in ast.walk(value) if isinstance(n, ast.Name)}
    assert "pending" in names, (
        f"what the runner publishes does not read `pending`: {ast.dump(value)[:120]}"
    )


def test_the_alpha_carries_no_spend_limit():
    """Lead ruling 2026-09-25: no spend limit on the alpha. E2B is replaced by the
    search-agent prototype in about two months, so the alpha is not worth hardening -- and
    the meter this branch briefly added carried three defects of its own:

    1. It DOUBLE-COUNTED. `_record_usage` ran on every streamed message, and
       `ResultMessage.usage` is CUMULATIVE session totals -- said so in `_usage_delta`'s
       own docstring, in the same file -- so each turn added the whole running total again
       on top of the per-message sum.
    2. It NEVER RESET. `_usage_by_message` lived for the life of the RealAgent, so with the
       doubling a project locked up permanently at roughly $17.50 of real spend.
    3. `SESSION_SPEND_CAP_USD=0` halted every tool call, because the comparison was `>=`.

    None of the three was caught by the tests that shipped with it: those drove a fake
    agent returning a fixed number, so they exercised the HALT'S DECISION and never the
    METER. That is why this guard is spelled against the module rather than a verdict --
    what must not come back is that meter.

    The control plane's credential proxy records what every call cost (`api_calls`) and
    must never refuse one on it. It takes its prices from `app.agent.spend`, beside the
    prototype's cap, so the cap is the name it must not read.

    The prototype's $35 cap is untouched and stays as built."""
    import inspect

    from app import anthropic_proxy
    from app.agent import real_agent as ra

    src = inspect.getsource(ra)
    for gone in ("session_spend_usd", "_record_usage", "_usage_by_message",
                 "SPEND_CAP_USD", "usage_tokens"):
        assert gone not in src, (
            f"`{gone}` is back in real_agent.py. The alpha's sandbox carries no spend meter "
            f"(lead ruling 2026-09-25); the prototype's cap is the one that ships."
        )
    assert "SPEND_CAP_USD" not in inspect.getsource(anthropic_proxy), (
        "the credential proxy reads the spend cap. It records what calls cost and refuses "
        "none on it: the alpha has no spend limit (lead ruling 2026-09-25)."
    )
    proto = (Path(__file__).resolve().parents[1]
             / "proto" / "worker" / "worker.py").read_text(encoding="utf-8")
    assert "SPEND_CAP_USD" in proto, "the prototype's $35 session cap must stay"


def _counting_hook(hooks: dict):
    """The `matcher=None` PreToolUse callback -- the one that sees EVERY call."""
    return hooks["PreToolUse"][0].kw["hooks"][0]


def test_an_ordinary_tool_call_does_not_halt(tmp_path, monkeypatch):
    hooks = _hooks(tmp_path, monkeypatch)
    assert _call(_counting_hook(hooks)) == {}


def test_the_alpha_system_prompt_is_true_before_a_project_exists(tmp_path):
    """Issue #3768. On a fresh session the folder holds no research.json; a note saying it
    did pointed the model at a project that was not there, and first messages were answered
    from one lookup. The no-project note routes them to research, and the env
    carries the flag that keeps the Cowork-only `no_project_route.py` hook silent here."""
    opts = real_agent.build_options(tmp_path)
    append = opts.system_prompt["append"]
    assert append.startswith("You are the hosted genealogy research agent")
    assert "contains research.json" not in append
    assert "Once a project exists there it holds research.json" in append
    assert real_agent.NO_PROJECT_NOTE in append
    assert "no_project" in real_agent.NO_PROJECT_NOTE
    assert "starts a project first" in real_agent.NO_PROJECT_NOTE
    assert opts.env[real_agent.HOSTED_PLANE_ENV] == "1"


def test_the_alpha_system_prompt_tells_the_agent_what_the_researcher_can_see(tmp_path):
    """Issue #4241: the agent told a researcher to open a report at a sandbox path they
    can't reach, and didn't know a written proof conclusion is shown under Findings."""
    opts = real_agent.build_options(tmp_path)
    assert real_agent.RESEARCHER_VIEW_NOTE in opts.system_prompt["append"]
    note = real_agent.RESEARCHER_VIEW_NOTE
    # Issue #4684: the agent told a researcher to drag a PDF into the chat, which the app
    # did not support. Issue #4683 made 📎, drop and paste work, during a turn too.
    assert "the researcher clicks the 📎 button below the message box, drags the files onto the chat, or pastes them into the message box" in note
    assert "They can do this while you are working, and you receive their message about the files at your next step" in note
    assert "does not work" not in note
    assert "off while you are working" not in note


def test_the_hosted_flag_is_the_one_the_plugin_hook_reads():
    """The server and the plugin hook each define `GENEALOGY_HOSTED_PLANE`. A rename on one
    side alone leaves every server test green while the hook speaks on both hosted planes,
    so this loads the hook from the repo and checks its behaviour under the server's name."""
    import importlib.util

    path = Path(__file__).resolve().parents[3] / "packages/engine/old-stack-runtime/hooks/no_project_route.py"
    spec = importlib.util.spec_from_file_location("_no_project_route", path)
    hook = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hook)
    payload = {"prompt": "Research PID L8PL-3W8."}
    assert hook.decision(payload, {real_agent.HOSTED_PLANE_ENV: "1"}) == {}
    assert hook.decision(payload, {}) != {}

    # The guard reads the same flag to deny the hosted main thread a built-in agent.
    path = Path(__file__).resolve().parents[3] / "packages/engine/old-stack-runtime/hooks/guard_project_files.py"
    spec = importlib.util.spec_from_file_location("_guard_project_files", path)
    guard = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(guard)
    spawn = {"tool_name": "Agent", "tool_input": {"subagent_type": "claude", "prompt": "p"}}
    assert guard.decision(spawn, {real_agent.HOSTED_PLANE_ENV: "1"}) != {}
    assert guard.decision(spawn, {}) == {}


def test_the_sources_sentence_is_the_one_the_plugin_hook_adds(tmp_path):
    """Issue #4011. The alpha appends `SOURCES_GUIDANCE` and the Cowork hook carries
    its own copy (the hook runs in the VM and cannot import the server); a reword on one
    side alone leaves the two paths saying different things."""
    import importlib.util

    from app.agent.continue_policy import SOURCES_GUIDANCE

    path = Path(__file__).resolve().parents[3] / "packages/engine/old-stack-runtime/hooks/no_project_route.py"
    spec = importlib.util.spec_from_file_location("_no_project_route", path)
    hook = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hook)
    assert hook.SOURCES_NOTE == SOURCES_GUIDANCE
    added = hook.decision({"prompt": "What Kenyan records can I search?"}, {})
    assert SOURCES_GUIDANCE in added["hookSpecificOutput"]["additionalContext"]
    assert SOURCES_GUIDANCE in real_agent.build_options(tmp_path).system_prompt["append"]



def test_the_routing_sentence_is_the_one_the_plugin_hook_adds(tmp_path):
    """The alpha appends `ROUTING_GUIDANCE`, and the harnesses add the hook's copy to
    measure it; a reword on one side alone leaves the harness measuring another
    sentence. The Cowork hook itself does not add it: Cowork and Desktop run their own
    model (lead, 2026-11-24)."""
    import importlib.util

    from app.agent.continue_policy import ROUTING_GUIDANCE

    path = Path(__file__).resolve().parents[3] / "packages/engine/old-stack-runtime/hooks/no_project_route.py"
    spec = importlib.util.spec_from_file_location("_no_project_route", path)
    hook = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hook)
    assert hook.ROUTING_NOTE == ROUTING_GUIDANCE
    added = hook.decision({"prompt": "Investigate Patrick Flynn."}, {})
    assert ROUTING_GUIDANCE not in added["hookSpecificOutput"]["additionalContext"]
    assert ROUTING_GUIDANCE in real_agent.build_options(tmp_path).system_prompt["append"]


class _Turns:
    """Stands in for the session, borrowing the REAL turn-boundary method.

    `pending_user_message` is part of the interface `_build_hooks` binds, so the
    stand-in has to carry it; returning False keeps that arm out of the way of
    what these tests are about.
    """
    _begin_turn_hook_state = real_agent.RealAgent._begin_turn_hook_state

    def pending_user_message(self) -> bool:
        return False


def _session(tmp_path, monkeypatch):
    """Hooks plus the object the turn boundary runs against."""
    _write(tmp_path, "active")
    agent = _Turns()
    hooks = real_agent._build_hooks(FakeMatcher, tmp_path, agent)
    return agent, _counting_hook(hooks)


def test_the_providers_pass_neither_deleted_cap():
    """The Stop veto is gone (step mode phase 2) and so is the runner's auto-continue
    chain, so no provider hands the sandbox AUTONOMOUS_MAX_NUDGES or AUTO_CONTINUE."""
    import inspect

    from app.sandbox import e2b, local

    for source in (inspect.getsource(e2b.E2BProvider._agent_env),
                   inspect.getsource(local.LocalProvider)):
        assert "AUTONOMOUS_MAX_NUDGES" not in source
        assert "AUTO_CONTINUE" not in source


def test_build_hooks_publishes_the_counter_to_the_turn_boundary(tmp_path, monkeypatch):
    """Without this the boundary method is a no-op and every test below passes
    vacuously, because `getattr(self, "_hook_counter", None)` returns None."""
    agent, _ = _session(tmp_path, monkeypatch)
    assert getattr(agent, "_hook_counter", None) is not None
    assert agent._hook_counter["turn_tool_calls"] == 0


# ── the step boundary (decision 25): one step per turn on the web app ───────────


def _load_boundary():
    from app.agent.plugin_lib import load_step_boundary

    return load_step_boundary()


def _step_hook(hooks: dict):
    """The PreToolUse callback bound to the step tools -- the one that holds the gate."""
    (matcher,) = [m for m in hooks["PreToolUse"] if m.kw["matcher"] == real_agent._STEP_MATCHER]
    return matcher.kw["hooks"][0]


def _turn(tmp_path, text):
    """A session whose turn has begun on `text`: the stand-in agent and the step hook."""
    _write(tmp_path, "active")
    agent = _Turns()
    hooks = real_agent._build_hooks(FakeMatcher, tmp_path, agent)
    agent._begin_turn_hook_state(text)
    return agent, _step_hook(hooks)


def _spawn(name, **extra):
    return {"tool_name": "Agent", "tool_input": {"subagent_type": name, "prompt": "go"}, **extra}


def _denied(out) -> bool:
    return out.get("hookSpecificOutput", {}).get("permissionDecision") == "deny"


def test_the_step_matcher_is_every_tool_that_can_start_a_step():
    """A skill such as question-selection is a step, so a matcher on the delegation tools
    alone would let a Skill call through ungated."""
    boundary = _load_boundary()
    assert real_agent._STEP_MATCHER == "^(" + "|".join(sorted(boundary.STEP_TOOLS)) + ")$"


@pytest.mark.parametrize("text", ["Which question should we work on?", "Continue.", "Keep going."])
def test_a_turn_opened_by_question_selection_denies_the_plan_then_halts(tmp_path, text):
    """The first out-of-group step is denied with the instruction to report and end the
    turn; a second attempt ends the turn and denies the call it stops. "Keep going." is a
    step turn like any other."""
    agent, hook = _turn(tmp_path, text)
    assert agent._hook_counter["step_gate"].mode == "step"
    assert _call(hook, _spawn("question-selection")) == {}

    first = _call(hook, _spawn("genealogy-research:research-plan"))
    assert _denied(first), first
    assert "continue" not in first, "the first crossing is a deny, not a halt"

    second = _call(hook, _spawn("research-plan"))
    assert second.get("continue") is False, second
    assert _denied(second), "a halt also denies the call it stops"
    assert second["stopReason"] == second["hookSpecificOutput"]["permissionDecisionReason"]


def test_a_skill_call_is_gated_too(tmp_path):
    _agent, hook = _turn(tmp_path, "Continue.")
    assert _call(hook, {"tool_name": "Skill", "tool_input": {"skill": "question-selection"}}) == {}
    assert _denied(_call(hook, {"tool_name": "Skill", "tool_input": {"skill": "research-plan"}}))


def test_a_subagent_call_is_never_gated(tmp_path):
    """Work inside a step is that step running. `agent_id` by membership, as `count_only`
    reads it: a present-but-None id is still a subagent."""
    _agent, hook = _turn(tmp_path, "Keep going.")
    assert _call(hook, _spawn("question-selection")) == {}
    for agent_id in ("sub-1", None, ""):
        assert _call(hook, _spawn("research-plan", agent_id=agent_id)) == {}, agent_id
    # None of those counted: the main thread's first crossing is still a deny.
    out = _call(hook, _spawn("research-plan"))
    assert _denied(out) and "continue" not in out


def test_each_turn_gets_its_own_gate(tmp_path):
    """The hooks dict lives for the session; the gate must not."""
    agent, hook = _turn(tmp_path, "Continue.")
    assert _call(hook, _spawn("question-selection")) == {}
    agent._begin_turn_hook_state("Continue.")
    assert _call(hook, _spawn("research-plan")) == {}, "a new turn may open with any step"


class _GatedClient:
    """Drives the step hook as the CLI would during a turn, then ends the turn."""

    def __init__(self, hooks, spawns, *, last_text=None, during_query=False):
        self.hooks, self.spawns, self.last_text = hooks, spawns, last_text
        self.during_query = during_query
        self.results: list[dict] = []

    async def _fire(self):
        hook = _step_hook(self.hooks)
        for name in self.spawns:
            self.results.append(await hook(_spawn(name), "tid", None))

    async def query(self, _text):
        if self.during_query:
            await self._fire()

    async def receive_response(self):
        from claude_agent_sdk import AssistantMessage, ResultMessage, TextBlock

        if not self.during_query:
            await self._fire()
        if self.last_text is not None:
            yield AssistantMessage(content=[TextBlock(text=self.last_text)], model="m",
                                   parent_tool_use_id=None)
        yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1,
                            is_error=False, num_turns=1, session_id="s1")


def _real_turn(tmp_path, text, spawns, **kw):
    """One turn through the real `handle_turn`, with the session's real hooks."""
    from _fakes import attach, turn_events

    agent = real_agent.RealAgent(tmp_path)
    hooks = real_agent._build_hooks(FakeMatcher, tmp_path, agent)
    client = attach(agent, _GatedClient(hooks, spawns, **kw))
    return asyncio.run(turn_events(agent, text)), client


def _texts(events):
    return [e["text"] for e in events if e["kind"] == "text"]


def test_a_halted_turn_with_no_offer_ends_on_the_halts_offer(tmp_path):
    """`stopReason` never reaches the browser on this plane, so a halted turn would end
    on no offer and the researcher would get no buttons."""
    events, client = _real_turn(tmp_path, "Keep going.",
                                ["question-selection", "research-plan", "research-plan"],
                                last_text="I chose the question.")
    assert client.results[-1].get("continue") is False
    offer = _load_boundary().offer_line("plan")
    assert offer and _texts(events) == ["I chose the question.", offer]
    kinds = [e["kind"] for e in events]
    assert kinds.index("usage") > max(i for i, k in enumerate(kinds) if k == "text")


def test_a_halted_turn_that_already_offers_adds_nothing(tmp_path):
    offered = "Done.\nContinue with planning the searches?"
    events, _client = _real_turn(tmp_path, "Continue.",
                                 ["question-selection", "research-plan", "research-plan"],
                                 last_text=offered)
    assert _texts(events) == [offered]


def test_a_turn_that_was_only_denied_adds_no_offer(tmp_path):
    events, _client = _real_turn(tmp_path, "Continue.", ["question-selection", "research-plan"],
                                 last_text="I chose the question.")
    assert _texts(events) == ["I chose the question."]


def test_the_gate_is_in_place_before_the_turns_query(tmp_path):
    """The hook callbacks are answered off the transport's read loop, so a call can land
    while `query()` is still in flight; it must meet this turn's gate, not none."""
    _events, client = _real_turn(tmp_path, "Continue.", ["question-selection", "research-plan"],
                                 during_query=True)
    assert client.results[0] == {}
    assert _denied(client.results[1]), client.results


