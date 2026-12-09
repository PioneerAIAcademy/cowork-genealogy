"""Phase 0 of `docs/specs/research-step-mode-spec.md`: the premises a step boundary rests on.

Step mode ends every turn at a step boundary. This file pins facts about what
the hosted alpha's hook already does with the call that would start the next step,
so the design is not written against a guess, and so a later change to it fails
here rather than in a billed run.

**These premises outlived the design that prompted them.** When this was written
the boundary was to be a `PreToolUse` deny. Phase 0 falsified that: denied at the
boundary the model reports the refusal and carries on (`dev/probe_step_deny.py`,
run 2). Under decision 25 the boundary is a deny and then a **halt** (#4791). The
facts below are unaffected, because they are about `DELEGATION_TOOLS` and
`foreground_rewrite`.

Nothing here is a product change -- phase 0 changes none. These are assertions
about code that already exists.

**Why a test rather than a note in the plan.** Each fact below was measured once,
offline, and a measurement nobody re-runs is a belief by the following month.
Two of them are also the kind that flip silently: the `Skill` gap widens the
moment someone adds `Skill` to `DELEGATION_TOOLS`, and the explicit-`False`
shape is a property of the *call*, so it changes with whatever the model emits.
"""
from __future__ import annotations

import pytest

from app.agent import real_agent
from app.agent.continue_policy import DELEGATION_TOOLS, foreground_rewrite

NAMED = "record-extractor"


async def _alpha(tool_name, tool_input):
    """The alpha's hook output for one call."""
    return await real_agent._pretool_hook({"tool_name": tool_name, "tool_input": tool_input}, None, None)


def _is_foregrounded(out):
    hook = out.get("hookSpecificOutput") or {}
    return (
        hook.get("permissionDecision") == "allow"
        and hook.get("updatedInput", {}).get("run_in_background") is False
    )


# ── premise 1: which tools the rewrite actually claims ───────────────────────


def test_skill_is_not_a_delegation_tool():
    """Phase 0 item 1 asks about `Agent|Task|Skill` as one group. They are not one
    group, and `Skill` is how the router is entered -- so this is the case most
    likely to matter and the one the phase-0 line obscures."""
    assert DELEGATION_TOOLS == frozenset({"Agent", "Task"})
    assert "Skill" not in DELEGATION_TOOLS
    assert foreground_rewrite("Skill", {}) is None


@pytest.mark.parametrize("tool", sorted(DELEGATION_TOOLS))
async def test_the_alpha_foregrounds_a_bare_delegation(tool):
    alpha = await _alpha(tool, {"subagent_type": NAMED, "prompt": "go"})
    assert _is_foregrounded(alpha), alpha


@pytest.mark.parametrize("tool", sorted(DELEGATION_TOOLS))
async def test_the_alpha_foregrounds_an_unnamed_spawn(tool):
    """U14: a spawn naming no agent starts a general-purpose one, without any plugin
    agent's limits. The alpha foregrounds it."""
    alpha = await _alpha(tool, {"prompt": "go"})
    assert _is_foregrounded(alpha), alpha


async def test_the_alpha_has_no_opinion_on_a_skill_call():
    alpha = await _alpha("Skill", {"command": "research"})
    assert alpha == {}


# ── premise 2: the arm order is shape-dependent ──────────────────────────────
#
# THE TRAP this file exists for. An earlier draft of the phase-0 plan proposed
# buying two live turns to learn "a deny placed after the rewrite never fires".
# That is false for one input shape, and a live n=1 would have recorded whichever
# shape the model happened to emit as the answer.


def test_the_rewrite_declines_a_call_that_is_already_in_the_foreground():
    """`foreground_rewrite` returns None on an explicit `run_in_background: False`
    (`continue_policy.py:171`). A deny placed AFTER the rewrite is therefore
    reachable for this shape and unreachable for the bare one -- so "after" is
    not a single answer, and the ordering question cannot be settled by one run."""
    for tool in sorted(DELEGATION_TOOLS):
        assert foreground_rewrite(tool, {"run_in_background": False}) is None
        assert foreground_rewrite(tool, {}) is not None
        # Only an explicit False declines. None/absent/True are all rewritten,
        # because the CLI backgrounds an agent when the key is absent (2.1.220, 2.1.294).
        assert foreground_rewrite(tool, {"run_in_background": True}) is not None
        assert foreground_rewrite(tool, {"run_in_background": None}) is not None


@pytest.mark.parametrize("tool", sorted(DELEGATION_TOOLS))
async def test_an_already_foreground_delegation_falls_through(tool):
    """The other half of the shape-dependence, at the hook level: with the key
    explicitly False the alpha reaches its no-opinion fallthrough, because the rewrite
    is the last arm before it."""
    alpha = await _alpha(tool, {"subagent_type": NAMED, "prompt": "go", "run_in_background": False})
    assert alpha == {}


# ── premise 3: the alpha's deny hook does not end a turn ─────────────────────


async def test_the_alphas_deny_hook_does_not_end_a_turn():
    """The alpha's `_pretool_hook` carries no turn-ending field and says so deliberately ("No `stopReason`
    -- a denied write is a recoverable mistake. The turn continues"); the alpha
    ends a turn at a step boundary from its own step hook instead
    (`test_alpha_turn_hooks.py`).
    """
    # Every arm the alpha's hook can take, on a call it has an opinion about:
    # none of them carries a turn-ending field.
    denied = await real_agent._pretool_hook(
        {"tool_name": "Write", "tool_input": {"file_path": "/p/research.json"}}, None, None
    )
    assert denied["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert "continue_" not in denied and "stopReason" not in denied
