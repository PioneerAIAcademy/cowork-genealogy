"""The unit harness's step boundary: opt-in, and inert until a test asks for it.

The gate itself is tested twice over -- the pure predicate in
`test_step_boundary.py`, the stateful half in `apps/server/tests/test_step_gate.py`.
What is tested HERE is the wiring: that the harness loads the same file the worker
does, that a test with no `execution.step_mode` gets no boundary at all, and that
the mode a test declares reaches the runner.

The default matters more than it looks. Enforcing by default would change what every
test in the committed corpus measures, and the only place that would show is a PAID
run -- so the default is the one that cannot surprise anyone.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(REPO / "eval" / "harness"))

from harness import orchestrator  # noqa: E402
from harness import skill_runner  # noqa: E402


# ── the harness loads the plugin's own copy ─────────────────────────────────────


def test_the_harness_loads_the_same_file_the_worker_does():
    """One copy, three planes. A second copy would drift exactly as the
    write-lockdown's did (#1228)."""
    assert skill_runner._STEP_BOUNDARY == (
        REPO / "packages" / "engine" / "plugin" / "hooks" / "step_boundary.py"
    )
    assert skill_runner._STEP_BOUNDARY.is_file()


def test_the_loaded_module_carries_the_predicate_and_the_gate():
    boundary = skill_runner.load_step_boundary()
    assert callable(boundary.step_allowed)
    assert callable(boundary.step_mode)
    gate = boundary.StepGate(boundary=boundary, mode="step")
    assert gate.check("Task", {"subagent_type": "search-records"}, subagent=False) is None
    assert gate.check("Task", {"subagent_type": "proof-conclusion"}, subagent=False)[0] == "deny"


def test_a_missing_boundary_raises_rather_than_enforcing_nothing(monkeypatch, tmp_path):
    monkeypatch.setattr(skill_runner, "_STEP_BOUNDARY", tmp_path / "absent.py")
    with pytest.raises((ImportError, FileNotFoundError)):
        skill_runner.load_step_boundary()


# ── the per-test mode ───────────────────────────────────────────────────────────


class _Spec:
    def __init__(self, execution):
        self.execution = execution


@pytest.mark.parametrize(
    "execution,expected",
    [
        (None, None),
        ({}, None),
        ({"stop_at_stub": True}, None),
        ({"step_mode": "step"}, "step"),
        ({"step_mode": "wrapup"}, "wrapup"),
        ({"step_mode": ""}, None),
        ({"step_mode": "   "}, None),
        ({"step_mode": 3}, None),
    ],
)
def test_the_mode_is_read_off_the_test(execution, expected):
    assert orchestrator._step_mode(_Spec(execution)) is expected or \
        orchestrator._step_mode(_Spec(execution)) == expected


# The tests that declare a mode, each a deliberate choice. ut_research_b4w measures
# the prototype's gate on a turn init-project opens (issue #2813). ut_research_rb1
# ends its turn at the search step, as production does, so its reply is the one a
# search batch's relay is read from (issue #4660).
DECLARING_TESTS = [
    "eval/tests/unit/research/bounded-first-message-runs-in-the-setup-turn-step-gate.json",
    "eval/tests/unit/research/relays-search-batch-summaries.json",
]


def test_only_the_listed_tests_declare_a_mode():
    """Every other committed test omits it, so none of them changes behaviour."""
    corpus = sorted((REPO / "eval" / "tests" / "unit").glob("*/*.json"))
    assert corpus, "no tests found; this assertion would pass vacuously"
    declaring = [
        p.relative_to(REPO).as_posix()
        for p in corpus
        if isinstance(
            (json.loads(p.read_text(encoding="utf-8")).get("execution") or {}).get("step_mode"),
            str,
        )
    ]
    assert declaring == DECLARING_TESTS, (
        f"these tests declare execution.step_mode: {declaring}. That is allowed, but each one "
        "changes what that test measures and owes a paid run, so it must be a deliberate choice "
        "rather than something that arrived with a refactor."
    )


# ── the schema admits it, and only the two modes ────────────────────────────────


def test_the_schema_admits_the_two_modes_and_nothing_else():
    schema = json.loads(
        (REPO / "docs" / "specs" / "schemas" / "unit-test.schema.json").read_text(encoding="utf-8")
    )
    field = schema["properties"]["execution"]["properties"]["step_mode"]
    assert field["enum"] == ["step", "wrapup"]
    assert "step_mode" not in (schema["properties"]["execution"].get("required") or [])


# ── rider 3: three planes, one file ─────────────────────────────────────────────


def test_all_three_planes_load_the_same_boundary_file():
    """The worker and the harness each load the plugin's `step_boundary.py` with
    importlib -- two loaders, because the worker image carries no eval harness, and
    the e2e orchestrator uses the unit harness's. ONE file either way, which is the
    whole reason StepGate lives in the plugin rather than in the worker.

    A plane that grew its own copy would drift exactly as the write-lockdown's three
    copies did, one of which was a silent no-op on Windows for two releases (#1228).
    """
    sys.path.insert(0, str(REPO / "apps" / "server"))
    from e2e import orchestrator
    from proto.worker import options

    expected = REPO / "packages" / "engine" / "plugin" / "hooks" / "step_boundary.py"
    assert skill_runner._STEP_BOUNDARY == expected
    assert orchestrator.load_step_boundary is skill_runner.load_step_boundary
    # The worker resolves its path through ENGINE_PLUGIN_DIR, so compare what it loads.
    assert options._default_plugin_dir() / "hooks" / "step_boundary.py" == expected


def test_each_plane_gets_a_module_carrying_the_gate():
    sys.path.insert(0, str(REPO / "apps" / "server"))
    from e2e import orchestrator
    from proto.worker import options

    for load in (skill_runner.load_step_boundary, orchestrator.load_step_boundary,
                 options.load_step_boundary):
        module = load()
        assert callable(module.step_allowed), load
        assert hasattr(module, "StepGate"), load


# ── Section F: the e2e persistent-session path ────────────────────────────────────

import ast as _ast  # noqa: E402

from e2e import orchestrator as _e2e  # noqa: E402
from e2e.turn_loop import Turn as _Turn  # noqa: E402


def _calls_in(func_name: str, callee: str) -> list[_ast.Call]:
    tree = _ast.parse(Path(_e2e.__file__).read_text(encoding="utf-8"))
    for node in _ast.walk(tree):
        if isinstance(node, (_ast.FunctionDef, _ast.AsyncFunctionDef)) and node.name == func_name:
            return [c for c in _ast.walk(node) if isinstance(c, _ast.Call)
                    and isinstance(c.func, _ast.Name) and c.func.id == callee]
    raise AssertionError(f"{func_name} not found")


def test_run_e2e_test_hands_its_step_mode_to_the_agent_run():
    """The step path was once reachable from nowhere: no caller passed `step_mode`, so
    `--step-mode` would have run the old one long turn and reported it as step mode."""
    calls = _calls_in("run_e2e_test", "_run_agent")
    assert calls, "run_e2e_test no longer calls _run_agent"
    for call in calls:
        passed = {k.arg: k.value for k in call.keywords}
        if "single_ask" in passed:
            continue  # the one-message ask is its own path, one turn by definition
        assert isinstance(passed.get("step_mode"), _ast.Name) and passed["step_mode"].id == "step_mode", \
            "run_e2e_test must pass its own step_mode through"


def test_the_cli_flag_reaches_run_e2e_test():
    from e2e import run_e2e

    source = Path(run_e2e.__file__).read_text(encoding="utf-8")
    assert '"--step-mode"' in source and '"step_mode": args.step_mode' in source


def test_an_e2e_run_is_unattended_unless_told_otherwise(tmp_path, monkeypatch):
    """`unattended` is the e2e default, so a run with no `--step-mode` cannot fall
    back to the one long turn, and `job` is no longer a mode."""
    from tests.unit.test_e2e_tool_search_switch import _argv, _record_run

    calls = _record_run(monkeypatch)
    from e2e import run_e2e

    assert run_e2e.main(_argv(tmp_path)) == 0
    assert calls[0]["step_mode"] == "unattended"
    assert "resume_on_stall" not in calls[0]
    assert run_e2e.main(_argv(tmp_path, "--step-mode", "step")) == 0
    assert calls[1]["step_mode"] == "step"
    with pytest.raises(SystemExit):
        run_e2e.main(_argv(tmp_path, "--step-mode", "job"))


def test_run_e2e_test_defaults_to_an_unattended_run_too():
    """A caller that skips the CLI gets the same default as `run_e2e`."""
    import inspect

    from e2e.orchestrator import run_e2e_test

    params = inspect.signature(run_e2e_test).parameters
    assert params["step_mode"].default == "unattended"
    assert "resume_on_stall" not in params


@pytest.mark.parametrize("flag", ["--resume-on-stall", "--no-resume-on-stall"])
def test_the_resume_flag_is_gone(tmp_path, monkeypatch, flag):
    """A step run ends on a stall rather than resuming, so the flag could never act."""
    from tests.unit.test_e2e_tool_search_switch import _argv, _record_run

    calls = _record_run(monkeypatch)
    from e2e import run_e2e

    with pytest.raises(SystemExit):
        run_e2e.main(_argv(tmp_path, flag))
    assert not calls


def test_each_turn_runs_under_the_mode_of_the_message_that_started_it():
    boundary = orchestrator_boundary()
    assert _e2e.step_turn_mode(boundary, _Turn(index=0, sent="Find her parents.")) == "step"
    assert _e2e.step_turn_mode(boundary, _Turn(index=1, sent="Continue.")) == "step"
    assert _e2e.step_turn_mode(boundary, _Turn(index=2, sent="Keep going.")) == "step"
    assert _e2e.step_turn_mode(boundary, _Turn(index=3, sent="Wrap it up.")) == "wrapup"


def test_the_host_does_not_answer_a_wrap_up_turn():
    """A "Wrap it up." turn is a wrapup turn and the run ends after it."""
    from e2e.turn_loop import next_reply

    boundary = orchestrator_boundary()
    mode = _e2e.step_turn_mode(boundary, _Turn(index=3, sent=boundary.REPLY_WRAP_UP))
    decision = next_reply(boundary, {}, mode, "research-plan", "research-plan",
                          "Continue with planning the searches?", "ok")
    assert decision["reply"] is None


def test_a_keep_going_turn_is_one_step_per_turn():
    """"Keep going." is retired: a step turn, the same as "Continue."."""
    boundary = orchestrator_boundary()
    gate = boundary.StepGate(boundary=boundary, mode=boundary.step_mode("Keep going."))
    assert gate.check("Task", {"subagent_type": "research-plan"}, subagent=False) is None
    assert gate.check("Task", {"subagent_type": "search-records"}, subagent=False)[0] == "deny"


def orchestrator_boundary():
    return _e2e.load_step_boundary()
