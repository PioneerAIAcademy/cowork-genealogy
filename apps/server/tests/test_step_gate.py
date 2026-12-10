"""The step boundary's `StepGate`: deny first, halt only on a second attempt.

Decision 25's enforcement; the web app's wiring is in `test_alpha_turn_hooks.py`. The
halt rate the gate logs is the measure of how often a run tries to cross a boundary it
was told to stop at.

`StepGate` is the stateful half: the pure predicate lives in the plugin's
`step_boundary.py` and is tested in `eval/harness/tests/unit/test_step_boundary.py`.
"""

from __future__ import annotations

import pytest

from app.agent.plugin_lib import load_step_boundary


@pytest.fixture()
def boundary():
    return load_step_boundary()


def gate(boundary, **kw):
    """The gate lives IN step_boundary.py, so every plane shares one copy -- the web
    app, the unit harness and the e2e orchestrator each load the same file."""
    return boundary.StepGate(boundary=boundary, **kw)


def spawn(name, tool="Task"):
    return (tool, {"subagent_type": name})


# ── what counts as a step ───────────────────────────────────────────────────────


@pytest.mark.parametrize("tool", ["Agent", "Task", "Skill"])
def test_every_spawn_tool_is_a_step(tool, boundary):
    assert boundary.step_candidate(tool, {"subagent_type": "research-plan"}) == "research-plan"


def test_an_ordinary_tool_is_not_a_step(boundary):
    assert boundary.step_candidate("Read", {"file_path": "/x"}) is None
    assert boundary.step_candidate("mcp__genealogy__research_append", {}) is None


def test_a_skill_call_names_the_skill(boundary):
    assert boundary.step_candidate("Skill", {"skill": "genealogy-research:research"}) == \
        "genealogy-research:research"


def test_a_spawn_with_no_name_is_a_general_purpose_step(boundary):
    """The runtime runs an unnamed spawn as a general-purpose agent, which can do any
    step's work, so letting it through ungated let a second step run in any turn. It
    does not deny every call: as a turn's first step it is allowed, it may repeat
    itself, and it is refused only where any other step would be -- as a second,
    different step. A `Skill` call naming nothing starts nothing."""
    for tool_input in ({}, {"subagent_type": "   "}, None):
        assert boundary.step_candidate("Task", tool_input) == boundary.UNNAMED_SPAWN
    assert boundary.step_candidate("Skill", {}) is None
    g = gate(boundary)
    assert g.check("Task", {}, subagent=False) is None
    assert g.check("Task", {"prompt": "again"}, subagent=False) is None
    assert g.check(*spawn("research-plan"), subagent=False)[0] == "deny"


# ── the boundary ────────────────────────────────────────────────────────────────


def test_the_turns_first_step_is_allowed_and_recorded(boundary):
    g = gate(boundary)
    assert g.check(*spawn("research-plan"), subagent=False) is None
    assert g.steps == ["research-plan"]
    assert g.first_step == "research-plan"


def test_a_group_member_follows_and_an_outsider_is_denied(boundary):
    g = gate(boundary)
    g.check(*spawn("search-records"), subagent=False)
    assert g.check(*spawn("search-images"), subagent=False) is None
    decision, reason = g.check(*spawn("proof-conclusion"), subagent=False)
    assert decision == "deny"
    assert "Continue with" in reason and "end your turn" in reason


def test_the_plugin_prefix_is_cut_at_the_last_colon(boundary):
    """Cowork spawns `genealogy-research:research-plan` (ADR-0005)."""
    g = gate(boundary)
    assert g.check(*spawn("genealogy-research:research-plan"), subagent=False) is None
    assert g.steps == ["research-plan"]


def test_the_router_is_never_recorded_as_a_step(boundary):
    g = gate(boundary)
    assert g.check("Skill", {"skill": "genealogy-research:research"}, subagent=False) is None
    assert g.steps == []


def test_a_subagent_call_is_never_a_step(boundary):
    """Work inside a step is that step running; gating it would cut a step in half."""
    g = gate(boundary)
    g.check(*spawn("search-records"), subagent=False)
    assert g.check(*spawn("proof-conclusion"), subagent=True) is None


# ── deny first, halt second ─────────────────────────────────────────────────────


def test_the_first_crossing_is_denied_and_the_second_halts(boundary):
    g = gate(boundary)
    g.check(*spawn("search-records"), subagent=False)
    assert g.check(*spawn("proof-conclusion"), subagent=False)[0] == "deny"
    assert g.check(*spawn("proof-conclusion"), subagent=False)[0] == "halt"


def test_a_second_crossing_of_a_DIFFERENT_step_also_halts(boundary):
    """The deny says report and end the turn. Spawning anything else ignored it."""
    g = gate(boundary)
    g.check(*spawn("search-records"), subagent=False)
    assert g.check(*spawn("proof-conclusion"), subagent=False)[0] == "deny"
    assert g.check(*spawn("person-evidence"), subagent=False)[0] == "halt"


def test_a_model_that_obeys_the_deny_never_reaches_the_halt(boundary):
    g = gate(boundary)
    g.check(*spawn("search-records"), subagent=False)
    g.check(*spawn("proof-conclusion"), subagent=False)
    assert g.denials == 1


def test_a_halt_keeps_the_step_its_reason_offers(boundary):
    """Two spawns in one message: the second halts before the model has read the first
    deny, so the turn ends with no offer line. The host answers this instead."""
    g = gate(boundary)
    g.check(*spawn("search-hints"), subagent=False)
    g.check(*spawn("search-records"), subagent=False)
    assert g.halt_offer is None, "a deny the model may still obey is no halt"
    assert g.check(*spawn("search-records"), subagent=False)[0] == "halt"
    assert g.halt_offer == "search"
    g.check(*spawn("proof-conclusion"), subagent=False)
    assert g.halt_offer == "search", "the first halt ended the turn; a later one changes nothing"


def test_the_offer_line_reads_back_as_the_step_it_offers(boundary):
    for key in boundary.STEP_LABELS:
        assert boundary.offered_step(boundary.offer_line(key)) == key, key
    assert boundary.offer_line("search-records") == "Continue with running the searches?"
    assert boundary.offer_line("no-such-step") is None


def test_every_crossing_is_logged(boundary):
    """Rider 2: the rate is the only measure we get of Cowork, which has no hook."""
    seen = []
    g = gate(boundary, log=lambda **kw: seen.append(kw), turn_id="t_1")
    g.check(*spawn("search-records"), subagent=False)
    g.check(*spawn("proof-conclusion"), subagent=False)
    g.check(*spawn("proof-conclusion"), subagent=False)
    assert [e["decision"] for e in seen] == ["deny", "halt"]
    assert all(e["ev"] == "step_boundary" and e["turn_id"] == "t_1" for e in seen)
    assert seen[0]["opened_with"] == "search-records"
    assert seen[0]["candidate"] == "proof-conclusion"


# ── redelivery ──────────────────────────────────────────────────────────────────


def test_a_redelivered_attempt_seeds_from_the_turn_row(boundary):
    """The hook is rebuilt per attempt and redelivery is the normal resume path.

    Without the seed a resumed attempt thinks it is starting the turn's first step,
    and lets a SECOND step through in one turn.
    """
    g = gate(boundary, steps=["search-records"])
    assert g.first_step == "search-records"
    assert g.check(*spawn("search-images"), subagent=False) is None
    assert g.check(*spawn("proof-conclusion"), subagent=False)[0] == "deny"


def test_without_the_seed_a_resumed_attempt_would_let_a_second_step_through(boundary):
    """The negative of the test above -- the bug the seed exists to stop."""
    g = gate(boundary)  # no seed
    assert g.check(*spawn("proof-conclusion"), subagent=False) is None


# ── modes ───────────────────────────────────────────────────────────────────────


def test_a_keep_going_message_runs_one_step(boundary):
    """#4791: "Keep going." is a step turn like "Continue.", so its second step is denied."""
    assert boundary.step_mode("Keep going.") == "step"
    g = gate(boundary, mode=boundary.step_mode("Keep going."))
    g.check(*spawn("search-records"), subagent=False)
    assert g.check(*spawn("proof-conclusion"), subagent=False)[0] == "deny"


def test_wrapup_mode_follows_its_order(boundary):
    g = gate(boundary, mode="wrapup", ctx={"open_items": True})
    assert g.check(*spawn("research-plan"), subagent=False) is None
    assert g.check(*spawn("person-evidence"), subagent=False) is None
    assert g.check(*spawn("search-records"), subagent=False)[0] == "deny"


def test_the_gated_follower_is_denied_when_the_host_could_not_read_ctx(boundary):
    """A host that cannot read research.json passes no ctx: one needless pause,
    never an unasked plan."""
    g = gate(boundary, ctx=None)
    g.check(*spawn("research-exhaustiveness"), subagent=False)
    assert g.check(*spawn("research-plan"), subagent=False)[0] == "deny"
    g2 = gate(boundary, ctx={"open_items": True})
    g2.check(*spawn("research-exhaustiveness"), subagent=False)
    assert g2.check(*spawn("research-plan"), subagent=False) is None


# ── ctx is lazy ─────────────────────────────────────────────────────────────────


def test_ctx_is_not_read_for_a_candidate_that_does_not_need_it(boundary):
    """The plan computes ctx "when a research-plan call is checked".

    Reading it on every call would query `research.json` on turns that never need it.
    """
    reads = []

    def ctx():
        reads.append(1)
        return {"open_items": True}

    g = gate(boundary, ctx=ctx)
    g.check(*spawn("search-records"), subagent=False)
    g.check(*spawn("search-images"), subagent=False)
    assert reads == [], "ctx was read for a candidate that never consults it"


def test_ctx_is_read_once_for_the_gated_follower(boundary):
    reads = []

    def ctx():
        reads.append(1)
        return {"open_items": True}

    g = gate(boundary, ctx=ctx)
    g.check(*spawn("research-exhaustiveness"), subagent=False)
    assert g.check(*spawn("research-plan"), subagent=False) is None
    assert reads == [1]
    # Cached: a second gated check does not re-read.
    g2 = gate(boundary, steps=["research-exhaustiveness"], ctx=ctx)
    g2.check(*spawn("research-plan"), subagent=False)
    g2.check(*spawn("research-plan"), subagent=False)
    assert reads == [1, 1]


def test_a_ctx_read_that_raises_denies_the_follower(boundary):
    """No ctx is the safe side: one needless pause, never an unasked plan."""
    logs: list[dict] = []

    def ctx():
        raise RuntimeError("store down")

    g = gate(boundary, ctx=ctx, log=lambda **kw: logs.append(kw))
    g.check(*spawn("research-exhaustiveness"), subagent=False)
    assert g.check(*spawn("research-plan"), subagent=False)[0] == "deny"
    assert any(e.get("ev") == "step_ctx_failed" for e in logs)


# ── the first-step seed ─────────────────────────────────────────────────────────


def test_the_first_allowed_step_is_persisted_once(boundary):
    seen: list[tuple] = []
    g = gate(boundary, on_first_step=lambda step, mode: seen.append((step, mode)))
    g.check(*spawn("search-records"), subagent=False)
    g.check(*spawn("search-images"), subagent=False)
    assert seen == [("search-records", "step")]


def test_a_seeded_gate_never_rewrites_the_turns_step(boundary):
    """A redelivery must not overwrite what the first attempt recorded."""
    seen: list[tuple] = []
    g = gate(boundary, steps=["search-records"],
             on_first_step=lambda step, mode: seen.append((step, mode)))
    g.check(*spawn("search-images"), subagent=False)
    assert seen == []


def test_after_init_project_the_group_fixing_step_is_persisted_too(boundary):
    """The step after init-project fixes the turn's group (spec section H), so a
    redelivery must seed from it, not from init-project."""
    seen: list[tuple] = []
    g = gate(boundary, on_first_step=lambda step, mode: seen.append((step, mode)))
    g.check(*spawn("init-project"), subagent=False)
    g.check(*spawn("search-records"), subagent=False)
    g.check(*spawn("record-structurer"), subagent=False)
    assert seen == [("init-project", "step"), ("search-records", "step")]
    assert g.first_step == "search-records"


def test_init_project_alone_is_the_turns_first_step(boundary):
    """What the e2e orchestrator records for a turn that only created the project."""
    g = gate(boundary)
    g.check(*spawn("init-project"), subagent=False)
    assert g.first_step == "init-project"


def test_a_gate_seeded_with_init_project_alone_still_persists_the_group_step(boundary):
    seen: list[tuple] = []
    g = gate(boundary, steps=["init-project"],
             on_first_step=lambda step, mode: seen.append((step, mode)))
    g.check(*spawn("search-records"), subagent=False)
    assert seen == [("search-records", "step")]
    assert g.check(*spawn("research-plan"), subagent=False)[0] == "deny"


def test_a_gate_seeded_with_the_group_step_denies_a_third_group(boundary):
    """What a redelivered bounded turn reads back from `turns.step`."""
    seen: list[tuple] = []
    g = gate(boundary, steps=["search-records"],
             on_first_step=lambda step, mode: seen.append((step, mode)))
    assert g.check(*spawn("research-plan"), subagent=False)[0] == "deny"
    assert seen == []


def test_a_failing_seed_write_does_not_fail_the_call(boundary):
    logs: list[dict] = []

    def boom(step, mode):
        raise RuntimeError("pg down")

    g = gate(boundary, on_first_step=boom, log=lambda **kw: logs.append(kw))
    assert g.check(*spawn("search-records"), subagent=False) is None
    assert any(e.get("ev") == "step_seed_failed" for e in logs)
