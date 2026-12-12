"""What a slept host BECOMES (issue #2974).

Detection (`SleepDetector`, issue #2983) already counts Windows Modern Standby.
This suite pins the consequence: a run whose heartbeat counted
`>= caps.inactivity_seconds` of sleep is relabeled `host_slept` — at the
wall-clock cap, at the inactivity-silence timer, and at the progress watchdog —
and, when a resume is armed, is stopped rather than resumed as if it had stalled.

`sleep_relabel` is the pure stop decision, tested directly (no SDK loop). This is
where the "worst plausible wrong PR" (relabel the cap only) dies: the
parametrization fails unless ALL THREE abort reasons relabel. Nothing here checks
the live Windows behaviour — that needs a real standby.
"""

from __future__ import annotations

import pytest

from e2e.lite_support import sleep_relabel

# The three cap/watchdog aborts a Windows standby can masquerade as.
_RELABELABLE = ("max_wall_clock_seconds", "sdk_stream_silence", "no_progress_stall")
# Stops a sleep cannot manufacture — must survive any amount of counted sleep.
_NEVER = ("max_tool_calls", "cost_cap", "max_turns", "error", "mcp_unavailable", None)


# --- sleep_relabel: the pure stop decision -----------------------------------


@pytest.mark.parametrize("reason", _RELABELABLE)
def test_sleep_relabel_relabels_each_abort_reason_at_and_above_threshold(reason):
    # `>=` — the boundary counts. Each of the three, individually: a PR that
    # fixes only the wall-clock cap fails the sdk_stream_silence/no_progress_stall
    # cases here (the issue's "worst plausible wrong PR").
    assert sleep_relabel(reason, 600.0, 600.0) == "host_slept"
    assert sleep_relabel(reason, 600.1, 600.0) == "host_slept"


@pytest.mark.parametrize("reason", _RELABELABLE)
def test_sleep_relabel_leaves_reason_unchanged_below_threshold(reason):
    # The other direction: a real cap/stall with little or no counted sleep must
    # keep its own reason, or every genuine timeout becomes host_slept.
    assert sleep_relabel(reason, 599.9, 600.0) == reason
    assert sleep_relabel(reason, 0.0, 600.0) == reason


@pytest.mark.parametrize("reason", _NEVER)
def test_sleep_relabel_never_touches_non_sleep_reasons(reason):
    # A tool-cap / cost / turn / harness-error / mcp stop is real regardless of
    # sleep, so even a huge counted figure must not relabel it.
    assert sleep_relabel(reason, 10_000.0, 600.0) == reason
