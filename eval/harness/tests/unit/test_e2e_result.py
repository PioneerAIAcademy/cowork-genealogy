"""Unit tests for e2e.result — result schema and artifact writing."""

from __future__ import annotations

import dataclasses
import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from e2e.result import (
    HARNESS_SCHEMA_VERSION,
    _COMMITTABLE_VERDICTS,
    E2eResult,
    axes_from_runlog,
    detector_era_runlog,
    is_committable_run,
    overall_outcome,
    result_message_covers_last_query_only,
    runlog_prefix,
    timestamp_slug,
    write_result_files,
)
from e2e.runlog_selection import all_result_jsons


def committed_e2e_runlogs() -> list[tuple[Path, dict]]:
    """Every committed e2e run log, paired with its parsed payload.

    Discovery goes through `runlog_selection.all_result_jsons` — the same
    filter every corpus reader uses — so a change to what counts as a
    committed result reaches these tests instead of leaving a private glob
    behind to drift.
    """
    paths = all_result_jsons()
    if not paths:
        pytest.skip("no committed e2e runlogs in this checkout")
    return [(p, json.loads(p.read_text(encoding="utf-8"))) for p in paths]


def test_timestamp_slug_is_filesystem_safe():
    t = datetime(2026, 5, 26, 14, 30, 45, tzinfo=timezone.utc)
    slug = timestamp_slug(t)
    assert slug == "2026-05-26_14-30-45"
    # No characters that would need shell escaping
    assert all(c.isalnum() or c in "-_" for c in slug)


def test_subagent_capture_status_defaults_to_unknown():
    """The default is an argued decision, and nothing else pins it.

    The plan had this defaulting to "captured"; review changed it to "unknown"
    because a record claiming a successful capture beside an empty `subagents`
    list restates the exact ambiguity the field exists to remove (#2468). The
    orchestrator always sets it explicitly, so no other test constructs an
    `E2eResult` without it - both "captured" and "error" passed the suite.
    """
    result = E2eResult(
        test_id="smith-parents-1850",
        captured_at="2026-05-26_14-30-45",
        verdict="pass",
        stop_reason="completed",
        judge_output={},
        usage={},
        tool_calls=[],
        tags={},
    )

    assert result.subagents == []
    assert result.subagent_capture_status == "unknown"


def test_write_result_files_creates_all_artifacts(tmp_path: Path):
    runlog_dir = tmp_path / "runlogs" / "smith-parents-1850"
    result = E2eResult(
        test_id="smith-parents-1850",
        captured_at="2026-05-26_14-30-45",
        verdict="pass",
        stop_reason="completed",
        judge_output={"verdict": "pass", "recall_required": 1.0},
        usage={"total_cost_usd": 3.40},
        tool_calls=[{"tool": "mcp__genealogy__tree_read", "args": {}, "response_summary": "..."}],
        tags={"question_type": "parents"},
    )
    paths = write_result_files(
        result=result,
        runlog_dir=runlog_dir,
        final_tree={"persons": [{"id": "p1"}]},
        final_research={"project": {"status": "completed"}},
        timestamp="2026-05-26_14-30-45",
    )

    assert paths["result"].exists()
    assert paths["tree"].exists()
    assert paths["research"].exists()

    # Result is valid JSON with expected fields
    payload = json.loads(paths["result"].read_text(encoding="utf-8"))
    assert payload["test_id"] == "smith-parents-1850"
    assert payload["verdict"] == "pass"
    assert payload["stop_reason"] == "completed"
    assert payload["tags"]["question_type"] == "parents"
    assert payload["tool_calls"][0]["tool"] == "mcp__genealogy__tree_read"


def test_write_result_files_serializes_blocked_context_calls(tmp_path: Path):
    """The denied main-thread `extraction_append` (#942) reaches the runlog JSON.

    `test_e2e_context_block.py` proves the deny is DECIDED and threaded out of
    `_run_agent`; this closes the other end — that the `E2eResult` field is
    carried through `asdict()` into the committed `run-<ts>.json`, kept as a
    separate array from `blocked_tree_reads` (they are denied by different
    guards, spec §6.1.1). Together the two tests cover the whole path without a
    full `run_e2e_test` run.
    """
    runlog_dir = tmp_path / "runlogs" / "smith-parents-1850"
    result = E2eResult(
        test_id="smith-parents-1850",
        captured_at="2026-05-26_14-30-45",
        verdict="pass",
        stop_reason="completed",
        judge_output={"verdict": "pass"},
        usage={},
        blocked_tree_reads=[{"tool": "person_read", "args": {"personId": "X"}}],
        blocked_context_calls=[
            {
                "tool": "extraction_append",
                "args": {"assertions": [], "sources": []},
                "blocked_by": "context",
            }
        ],
    )
    paths = write_result_files(
        result=result,
        runlog_dir=runlog_dir,
        final_tree=None,
        final_research=None,
        timestamp="2026-05-26_14-30-45",
    )

    payload = json.loads(paths["result"].read_text(encoding="utf-8"))
    assert payload["blocked_context_calls"] == [
        {
            "tool": "extraction_append",
            "args": {"assertions": [], "sources": []},
            "blocked_by": "context",
        }
    ]
    # The two guards stay in distinct arrays — a write denied by the context
    # policy must not be conflated with a denied live-tree read.
    assert payload["blocked_tree_reads"] == [
        {"tool": "person_read", "args": {"personId": "X"}}
    ]


def test_write_result_files_defaults_blocked_context_calls_to_empty(tmp_path: Path):
    """A clean run writes an empty array, not a missing key — a reader can always
    index `blocked_context_calls` without a KeyError."""
    runlog_dir = tmp_path / "runlogs" / "clean-run"
    result = E2eResult(
        test_id="clean-run",
        captured_at="2026-05-26_14-30-45",
        verdict="pass",
        stop_reason="completed",
        judge_output={"verdict": "pass"},
        usage={},
    )
    paths = write_result_files(
        result=result,
        runlog_dir=runlog_dir,
        final_tree=None,
        final_research=None,
        timestamp="2026-05-26_14-30-45",
    )

    payload = json.loads(paths["result"].read_text(encoding="utf-8"))
    assert payload["blocked_context_calls"] == []


def test_write_result_files_handles_missing_tree_and_research(tmp_path: Path):
    """If the agent crashed before producing tree/research, we still get
    the result file."""
    runlog_dir = tmp_path / "runlogs" / "crashed-test"
    result = E2eResult(
        test_id="crashed-test",
        captured_at="2026-05-26_14-30-45",
        verdict="skipped",
        stop_reason="error",
        error="boom",
    )
    paths = write_result_files(
        result=result,
        runlog_dir=runlog_dir,
        final_tree=None,
        final_research=None,
        timestamp="2026-05-26_14-30-45",
    )
    assert paths["result"].exists()
    assert not paths["tree"].exists()
    assert not paths["research"].exists()


def test_is_committable_run_graded_verdicts():
    for v in ("pass", "partial", "fail", "ungraded"):
        assert is_committable_run(v) is True
    for v in ("skipped", "aborted", ""):
        assert is_committable_run(v) is False


def test_runlog_prefix_graded_vs_scratch():
    assert runlog_prefix("pass") == "run-"
    assert runlog_prefix("partial") == "run-"
    assert runlog_prefix("fail") == "run-"
    assert runlog_prefix("ungraded") == "run-"
    assert runlog_prefix("skipped") == "scratch_"


def test_host_slept_skipped_run_is_committed(tmp_path: Path):
    """#2974: a `skipped` verdict is normally a `scratch_` run, but when the skip
    is because the host slept (`stop_reason == "host_slept"`) the log IS committed
    so the operator can see why a run dropped out of the rates. Keyed on the
    stop_reason, since the verdict alone cannot tell it from an agent-crash skip.
    """
    assert is_committable_run("skipped", "host_slept") is True
    assert runlog_prefix("skipped", "host_slept") == "run-"
    # Any other stop_reason on a `skipped` run stays scratch — the exception is
    # host_slept alone, not "skipped run with some stop_reason".
    assert is_committable_run("skipped", "error") is False
    assert runlog_prefix("skipped", "timeout") == "scratch_"
    # host_slept never *demotes* an already-committable verdict.
    assert runlog_prefix("pass", "host_slept") == "run-"


def test_passing_run_uses_committable_run_prefix(tmp_path: Path):
    result = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="pass", stop_reason="completed",
    )
    paths = write_result_files(
        result=result, runlog_dir=tmp_path,
        final_tree=None, final_research=None, timestamp="2026-05-26_14-30-45",
    )
    assert paths["result"].name == "run-2026-05-26_14-30-45.json"
    assert paths["result"].exists()


def test_gradeable_non_pass_run_uses_committable_run_prefix(tmp_path: Path):
    """partial and fail produced a tree, so they commit as run-<ts>.* (retained
    signal, and gradeable) — not scratch."""
    for verdict in ("partial", "fail"):
        result = E2eResult(
            test_id="t", captured_at="2026-05-26_14-30-45",
            verdict=verdict, stop_reason="natural_end",
        )
        paths = write_result_files(
            result=result, runlog_dir=tmp_path,
            final_tree=None, final_research=None, timestamp="2026-05-26_14-30-45",
        )
        assert paths["result"].name == "run-2026-05-26_14-30-45.json", verdict


def test_skipped_run_uses_gitignored_scratch_prefix(tmp_path: Path):
    """A skipped run (judge never ran, no tree to grade) is named scratch_* so
    .gitignore keeps it out of version control."""
    result = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="skipped", stop_reason="error",
    )
    paths = write_result_files(
        result=result, runlog_dir=tmp_path,
        final_tree=None, final_research=None, timestamp="2026-05-26_14-30-45",
    )
    assert paths["result"].name == "scratch_2026-05-26_14-30-45.json"


def test_write_result_files_creates_runlog_dir(tmp_path: Path):
    """The runlog_dir is created if it doesn't exist (parents=True)."""
    runlog_dir = tmp_path / "deeply" / "nested" / "runlogs" / "id"
    assert not runlog_dir.exists()
    result = E2eResult(
        test_id="id",
        captured_at="2026-05-26_14-30-45",
        verdict="pass",
        stop_reason="completed",
    )
    write_result_files(
        result=result,
        runlog_dir=runlog_dir,
        final_tree=None,
        final_research=None,
    )
    assert runlog_dir.is_dir()


# --- The three axes (GitHub issue #972) -------------------------------------
#
# A run that gets the genealogy completely right and one that gets it wrong
# used to read identically: any guardrail violation overwrote the top-level
# verdict with "fail" and buried the judge's real result inside judge_output.


def test_clean_run_derives_pass_compliance_and_gate():
    r = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="pass", stop_reason="completed",
    )
    assert (r.verdict, r.compliance, r.outcome) == ("pass", "pass", "pass")


def test_guardrail_bypass_does_not_touch_the_genealogical_verdict():
    """The literal defect in issue #972 — isabel-carvajal-daughter's shape.

    Recall was 1.0/1.0 and the judge said `pass`; the run bypassed
    `same_person` and `conflict-resolution`. Both facts must survive.
    """
    r = E2eResult(
        test_id="isabel-carvajal-daughter", captured_at="2026-05-26_14-30-45",
        verdict="pass", stop_reason="completed",
        guardrail_bypass_violations=["'same_person' was never called for 'I1'"],
    )
    assert r.verdict == "pass", "the judge's genealogical result must survive"
    assert r.compliance == "fail"
    assert r.outcome == "pass", (
        "the gate is the verdict: the §8 detectors were demoted (lead ruling "
        "2026-09-25) and no longer veto. compliance still records the bypass "
        "on its own axis, which is the whole of what they now do."
    )


@pytest.mark.parametrize(
    "verdict,violations,expected_outcome",
    [
        ("pass", [], "pass"),
        ("partial", [], "partial"),
        ("fail", [], "fail"),
        ("ungraded", [], "ungraded"),
        ("skipped", [], "skipped"),
        # Violations no longer move the gate — the §8 detectors were demoted
        # on 2026-09-25, so each row below mirrors its violation-free twin.
        # These five rows expected "fail" until that ruling; over the committed
        # corpus that veto fired on 53 of 56 v1+ runs, 25 of them
        # genealogically `pass`, which is what stopped it discriminating.
        ("pass", ["v"], "pass"),
        ("partial", ["v"], "partial"),
        ("fail", ["v"], "fail"),
        ("ungraded", ["v"], "ungraded"),
        ("skipped", ["v"], "skipped"),
    ],
)
def test_outcome_derivation_table(verdict, violations, expected_outcome):
    r = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict=verdict, stop_reason="completed",
        guardrail_bypass_violations=violations,
    )
    assert r.outcome == expected_outcome
    assert r.verdict == verdict, "verdict is never rewritten by compliance"


def test_axes_are_persisted_and_judge_output_is_left_alone(tmp_path: Path):
    """The violations belong at the top level, not stuffed into judge_output —
    `interpret-e2e-result` is forbidden to read judge_output at all."""
    result = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="pass", stop_reason="completed",
        judge_output={"verdict": "pass", "recall_required": 1.0},
        guardrail_bypass_violations=["'same_person' was never called for 'I1'"],
    )
    paths = write_result_files(
        result=result, runlog_dir=tmp_path,
        final_tree={"persons": []}, final_research={},
        timestamp="2026-05-26_14-30-45",
    )
    payload = json.loads(paths["result"].read_text(encoding="utf-8"))
    assert payload["verdict"] == "pass"
    assert payload["compliance"] == "fail"
    assert payload["outcome"] == "pass"
    assert payload["guardrail_bypass_violations"] == [
        "'same_person' was never called for 'I1'"
    ]
    assert payload["harness_schema_version"] == HARNESS_SCHEMA_VERSION
    assert "guardrail_bypass_violations" not in payload["judge_output"]


def test_a_judgeless_run_with_violations_stays_a_scratch_run(tmp_path: Path):
    """`runlog_prefix` keys on the genealogical verdict, so a run with nothing
    to grade is not force-committed just because the guardrail check fired.
    Before the split it was, which put an ungradeable run in front of the
    same-PR grading gate."""
    result = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="skipped", stop_reason="error",
        guardrail_bypass_violations=["'person-evidence' was never invoked"],
    )
    # The gate is the verdict since the §8 demotion; `skipped` reaches the exit
    # code as itself and is caught by run_e2e.FAILING_OUTCOMES, not by the veto.
    assert result.outcome == "skipped"
    paths = write_result_files(
        result=result, runlog_dir=tmp_path,
        final_tree=None, final_research=None,
        timestamp="2026-05-26_14-30-45",
    )
    assert paths["result"].name.startswith("scratch_")


def test_ungraded_verdict_derives_correct_axes():
    """An ungraded run (judge exception) has a tree but was never graded.
    It is committable (run- prefix) and its outcome passes through as
    'ungraded' when compliance is clean."""
    r = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="ungraded", stop_reason="completed",
    )
    assert r.compliance == "pass"
    assert r.outcome == "ungraded"
    assert is_committable_run(r.verdict) is True
    assert runlog_prefix(r.verdict) == "run-"


def test_ungraded_run_with_violations_is_still_committed(tmp_path: Path):
    """An ungraded run with violations stays committable — the tree exists
    and can be re-graded, unlike a skipped run which has no tree."""
    result = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="ungraded", stop_reason="completed",
        guardrail_bypass_violations=["'person-evidence' was never invoked"],
    )
    assert result.outcome == "ungraded"
    paths = write_result_files(
        result=result, runlog_dir=tmp_path,
        final_tree={"persons": []}, final_research={},
        timestamp="2026-05-26_14-30-45",
    )
    assert paths["result"].name.startswith("run-")


# --- axes_from_runlog: reading the pre-#972 corpus --------------------------


def test_axes_from_runlog_rederives_and_ignores_a_stored_outcome():
    """The stored key is NOT read, for any vintage.

    55 of the 56 committed v1+ logs store `outcome: "fail"` under the old fused
    rule. Reading the stored value would leave every historical run reporting
    `fail`, so the corpus report would not move and this change would be
    invisible — with the suite green. The fixture below is that exact shape:
    a stored `fail` that must read back as `pass`.
    """
    data = {
        "harness_schema_version": 1,
        "verdict": "pass", "compliance": "fail", "outcome": "fail",
    }
    assert axes_from_runlog(data) == ("pass", "fail", "pass")


def test_axes_from_runlog_derives_a_missing_outcome_rather_than_raising():
    """A partially-written or future-shaped log must not blow up a reporter."""
    data = {"harness_schema_version": 1, "verdict": "partial", "compliance": "pass"}
    assert axes_from_runlog(data) == ("partial", "pass", "partial")


def test_axes_from_runlog_recovers_the_buried_verdict_from_a_legacy_log():
    """9 of the 17 committed logs in this shape are genealogically `pass` and
    2 are `partial`, presented as `fail` — the whole reason the issue was
    filed. Measured at 2c00dfd76."""
    data = {
        "verdict": "fail",  # the clobbered top-level value
        "guardrail_shadow_violations": [],
        "judge_output": {
            "verdict": "pass",
            "guardrail_bypass_violations": ["'same_person' was never called"],
        },
    }
    assert axes_from_runlog(data) == ("pass", "fail", "pass")


def test_axes_from_runlog_tolerates_a_legacy_log_whose_judge_never_ran():
    """`--skip-judge` plus a violation: judge_output carries no verdict."""
    data = {
        "verdict": "fail",
        "guardrail_shadow_violations": [],
        "judge_output": {"guardrail_bypass_violations": ["v"]},
    }
    # `skipped` reaches the gate as itself now. It is the one verdict NOT in
    # `_COMMITTABLE_VERDICTS`, so no committed log carries it at the top
    # level — but branch 2 can still emit it, which is what this pins.
    assert axes_from_runlog(data) == ("skipped", "fail", "skipped")


def test_axes_from_runlog_calls_pre_detector_runs_not_checked():
    """106 of 122 committed runs predate the detector. Reporting them `pass`
    would launder unknowns into confident passes."""
    data = {"verdict": "pass", "judge_output": {"verdict": "pass"}}
    assert axes_from_runlog(data) == ("pass", "not_checked", "pass")


def test_axes_from_runlog_calls_a_detector_era_clean_run_not_checked_too():
    """The fingerprint proves the detector was PRESENT, not that it was
    complete. The one committed run in this shape (bagley-father-1884)
    predates the `same_person` arm added because of it, and replaying today's
    checks against it finds a violation — so `pass` would be a known-false
    pass."""
    data = {"verdict": "pass", "guardrail_shadow_violations": []}
    assert axes_from_runlog(data) == ("pass", "not_checked", "pass")
    assert detector_era_runlog(data) is True


def test_detector_era_runlog_is_false_for_pre_detector_and_v1_logs():
    assert detector_era_runlog({"verdict": "pass"}) is False
    assert (
        detector_era_runlog(
            {"harness_schema_version": 1, "guardrail_shadow_violations": []}
        )
        is False
    ), "v1+ logs carry `compliance` directly; the fingerprint is meaningless there"


# --- The fingerprint is load-bearing; pin it --------------------------------


def test_the_fingerprint_field_still_exists_on_the_dataclass():
    """The structural half of the guarantee, and the one that actually bites.

    `detector_era_runlog` reads `guardrail_shadow_violations`, a
    `default_factory` field that landed in the same commit as the §4.4
    detector (25e61c9f). Its presence in a persisted runlog is the ONLY signal
    distinguishing "this log's writer had the detector" for the pre-v1 corpus:
    `usage.cli_version` is absent or null in every committed run, and nothing
    records a git sha.

    That field is documented as SHADOW MODE ONLY, and nothing is expected to
    retire it: §7 is shadow-only permanently unless a guardrail skill gains a
    completion signal, and the list is shared with the §8 and §7.5 stored
    families besides. This asserts the removal is a loud failure rather than a
    silent reclassification of every pre-v1 log.
    """
    names = {f.name for f in dataclasses.fields(E2eResult)}
    assert "guardrail_shadow_violations" in names, (
        "removing this field breaks axes_from_runlog's ability to date "
        "pre-v1 runlogs — read detector_era_runlog before deleting it"
    )


def test_the_known_detector_era_runlogs_are_still_identified():
    """The corpus half: the runs whose vintage was verified by hand.

    A SUBSET assertion, deliberately. Every e2e run committed before this
    schema version ships is also pre-v1 and also carries the fingerprint, so
    the set grows whenever someone lands a new run — an equality assertion
    here fails on an unrelated PR (it did, on this one). What must not change
    is that these six stop being recognized.
    """
    fingerprinted = set()
    for path, data in committed_e2e_runlogs():
        if detector_era_runlog(data):
            fingerprinted.add(path.parent.name)

    known_detector_era = {
        "amelia-gioiello-marriage",
        "bagley-father-1884",
        "estefania-zambrana-son",
        "eulogia-gatica-burial",
        "isabel-carvajal-daughter",
        "mary-dwyer-father",
    }
    assert known_detector_era <= fingerprinted


def test_no_pre_v1_runlog_is_reported_compliance_pass():
    """Corollary of the above, and the correction that matters most: every
    **pre-v1** log resolves to `fail` or `not_checked`, never a bare `pass`.
    The only run that could have claimed `pass` (bagley-father-1884) is one we
    can demonstrate was non-compliant.

    Scoped to pre-v1 logs deliberately: a v1+ log (`harness_schema_version`
    present) is allowed to report a genuine `compliance == "pass"` — that's
    the whole point of separating compliance from the pre-v1 conflation this
    test is about. Skip those here rather than asserting something false
    about them.
    """
    for path, data in committed_e2e_runlogs():
        if "harness_schema_version" in data:
            continue
        _verdict, compliance, _outcome = axes_from_runlog(data)
        assert compliance in {"fail", "not_checked"}, path


def test_the_pre_v1_gate_reports_the_recovered_verdict_not_the_clobbered_one():
    """The pre-v1 corpus, re-read under the demoted-detector rule.

    This test used to prove the opposite. Before the §8 detectors were demoted
    (lead ruling 2026-09-25) it asserted `outcome == data["verdict"]` over every
    pre-v1 log — a behaviour-preservation proof that the exit code still failed
    exactly the runs it failed before the three-axis split.

    That premise is what this change deletes. A pre-v1 bypass CLOBBERED the
    top-level `verdict` to "fail" and buried the judge's real verdict inside
    `judge_output`; `axes_from_runlog` branch 2 recovers it, and the gate now
    reports the recovered value. So for these logs `outcome` deliberately
    DISAGREES with the on-disk `verdict`, and that disagreement is the fix.

    Measured at 2c00dfd76: 17 committed logs are in this shape, 9 `pass` and
    2 `partial` underneath a clobbered `fail`.
    """
    disagreements = 0
    for path, data in committed_e2e_runlogs():
        if "harness_schema_version" in data:
            continue
        verdict, _compliance, outcome = axes_from_runlog(data)
        assert outcome == verdict, (
            f"{path}: the gate must report the verdict axes_from_runlog recovered"
        )
        if outcome != data.get("verdict"):
            disagreements += 1

    # The point of the change, asserted rather than assumed. If this ever hits
    # zero, either branch 2 stopped recovering or the corpus lost every
    # clobbered log — both need a look, not a silent pass.
    assert disagreements > 0, (
        "no pre-v1 log's recovered verdict differs from its clobbered on-disk "
        "verdict — branch 2 is no longer doing anything"
    )


def test_v1_plus_stored_outcome_is_not_read_and_may_disagree():
    """The v1+ counterpart, also inverted by the same ruling.

    This test used to assert that the persisted `data["outcome"]` equals
    `overall_outcome(verdict, compliance)` — the FUSION. Since `outcome` is now
    the verdict alone, and since committed logs are permanent and are never
    rewritten, 55 of the 56 committed v1+ logs still store `fail` under the old
    rule and 40 of those have a non-`fail` verdict. The stored key is therefore
    wrong by construction for v1-v5, which is why `axes_from_runlog` re-derives
    it for every vintage and never reads it.

    What must hold is the pair below: the DERIVED gate equals the verdict, and
    the stored value is allowed to differ. A future v6+ writer stores the two
    in agreement; that is `test_a_v6_log_stores_the_verdict_as_its_outcome`.
    """
    checked = stale = 0
    for path, data in committed_e2e_runlogs():
        if "harness_schema_version" not in data:
            continue
        verdict, _compliance, outcome = axes_from_runlog(data)
        assert outcome == verdict, f"{path}: the derived gate must be the verdict"
        if data.get("outcome") != verdict:
            stale += 1
        checked += 1

    # Meaningless if it silently checked zero logs — the premise (v1+ logs
    # exist) would have changed.
    assert checked > 0, "no v1+ runlogs found in the committed corpus"
    # And meaningless if nothing is stale: that would mean the stored key
    # already agrees everywhere, so re-deriving on read would be untested.
    assert stale > 0, (
        "every committed v1+ log's stored `outcome` already equals its verdict "
        "— re-deriving on read is no longer exercised by the corpus"
    )


def test_a_v6_log_stores_the_verdict_as_its_outcome(tmp_path: Path):
    """A log this code writes stores the two in agreement.

    The counterpart to `test_v1_plus_stored_outcome_is_not_read_and_may_disagree`:
    v1-v5 logs store a fused `outcome` that disagrees with their verdict and is
    re-derived on read, while everything written from v6 stores the verdict
    itself. That is the whole content of the schema bump — the key keeps its
    name and type, and only its meaning moved.
    """
    result = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="pass", stop_reason="completed",
        guardrail_bypass_violations=["'same_person' was never called for 'I1'"],
    )
    paths = write_result_files(
        result=result, runlog_dir=tmp_path,
        final_tree={"persons": []}, final_research={},
        timestamp="2026-05-26_14-30-45",
    )
    payload = json.loads(paths["result"].read_text(encoding="utf-8"))
    assert payload["harness_schema_version"] >= 6
    assert payload["outcome"] == payload["verdict"] == "pass"
    assert payload["compliance"] == "fail", "the bypass is still recorded"
    assert axes_from_runlog(payload) == ("pass", "fail", "pass")


def test_ungraded_and_skipped_still_fail_the_exit_code():
    """The veto used to mask these two.

    An `ungraded` or `skipped` verdict reached the exit code already downgraded
    to "fail" by the compliance veto whenever a detector had fired. Now it
    arrives as itself, so `run_e2e.FAILING_OUTCOMES` is what keeps those runs
    from exiting green — load-bearing in a way it was not before.

    Imported, not restated: a test that re-types the literal set proves nothing
    about the code under test.
    """
    from e2e.run_e2e import FAILING_OUTCOMES

    for verdict in ("ungraded", "skipped"):
        r = E2eResult(
            test_id="t", captured_at="2026-05-26_14-30-45",
            verdict=verdict, stop_reason="completed",
            guardrail_bypass_violations=["'person-evidence' was never invoked"],
        )
        assert r.outcome == verdict, "the gate no longer downgrades these"
        assert r.outcome in FAILING_OUTCOMES, (
            f"{verdict} must still fail the run; nothing else catches it now"
        )
    # And the axis it is NOT derived from: `_COMMITTABLE_VERDICTS` carries
    # `ungraded` but not `skipped`, so the two sets are not complements.
    assert "ungraded" in _COMMITTABLE_VERDICTS
    assert "skipped" not in _COMMITTABLE_VERDICTS


# ---- narration (replaced .transcript.md, 2026-08-03) ----------------------


def test_assistant_narration_persisted(tmp_path: Path):
    """The agent's prose between tool calls survives into the committed run
    log, in order, anchored to its position in `tool_calls`.

    This is the whole reason the transcript could be dropped: 93% of that file
    re-rendered `tool_calls`, but the narration lived nowhere else, and
    diagnosing a mid-loop yield (issue #1104) needs it *in position*.
    """
    result = E2eResult(
        test_id="t",
        captured_at="2026-05-26_14-30-45",
        verdict="pass",
        stop_reason="completed",
        tool_calls=[
            {"tool": "a", "args": {}, "response_summary": "x"},
            {"tool": "b", "args": {}, "response_summary": "y"},
        ],
        narration=[
            {"tool_calls_before": 0, "kind": "assistant", "text": "routing to question-selection"},
            {"tool_calls_before": 1, "kind": "blocked", "text": "`person_read` denied"},
            {"tool_calls_before": 2, "kind": "harness", "text": "continue-nudge 1/20"},
        ],
    )
    paths = write_result_files(
        result=result, runlog_dir=tmp_path,
        final_tree=None, final_research=None, timestamp="2026-05-26_14-30-45",
    )
    payload = json.loads(paths["result"].read_text(encoding="utf-8"))

    assert [n["kind"] for n in payload["narration"]] == ["assistant", "blocked", "harness"]
    assert [n["tool_calls_before"] for n in payload["narration"]] == [0, 1, 2]
    assert payload["narration"][0]["text"] == "routing to question-selection"


def test_narration_is_not_interleaved_into_tool_calls(tmp_path: Path):
    """`tool_calls` keeps its specced {tool, args, response_summary} shape and
    its length.

    Interleaving narration into it would break two shipped skills that do
    `tc['tool']` over every entry, inflate `n_tool_calls` in the latency
    report, and — worst — shift the *index* windows
    find_unguarded_protected_writes() and recently_succeeded() compute, which
    would silently change the §7 shadow-window violation rate between old and
    new runs.
    """
    result = E2eResult(
        test_id="t",
        captured_at="2026-05-26_14-30-45",
        verdict="pass",
        stop_reason="completed",
        tool_calls=[{"tool": "a", "args": {}, "response_summary": "x", "is_error": False}],
        narration=[{"tool_calls_before": 0, "kind": "assistant", "text": "hi"}],
    )
    paths = write_result_files(
        result=result, runlog_dir=tmp_path,
        final_tree=None, final_research=None, timestamp="2026-05-26_14-30-45",
    )
    payload = json.loads(paths["result"].read_text(encoding="utf-8"))

    assert len(payload["tool_calls"]) == 1
    assert set(payload["tool_calls"][0]) == {
        "tool",
        "args",
        "response_summary",
        "is_error",
    }


def test_no_transcript_artifact_is_written(tmp_path: Path):
    result = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="pass", stop_reason="completed",
    )
    paths = write_result_files(
        result=result, runlog_dir=tmp_path,
        final_tree=None, final_research=None, timestamp="2026-05-26_14-30-45",
    )
    assert "transcript" not in paths
    assert list(tmp_path.glob("*.transcript.md")) == []


# --- Provenance: git_sha + skills_hash (issue #1091) ------------------------


def _mini_skill_tree(tmp_path: Path) -> tuple[Path, Path]:
    """A synthetic, dotfile-free skills/ + agents/ pair — no __pycache__ or
    dotfile for `copytree` and the helper to diverge on (see the equality test).
    Includes a nested `references/*.md` and a LOOSE file directly in skills/
    (which build_workspace does NOT stage) to pin both edges."""
    skills = tmp_path / "skills"
    agents = tmp_path / "agents"
    skill = skills / "search-records"
    (skill / "references").mkdir(parents=True)
    (skill / "SKILL.md").write_text("# search-records\n", encoding="utf-8")
    (skill / "references" / "guide.md").write_text("guide\n", encoding="utf-8")
    (skills / "README.md").write_text("loose — not under a skill subdir\n", encoding="utf-8")
    agents.mkdir()
    (agents / "gps-mentor.md").write_text("---\nname: gps-mentor\n---\nbody\n", encoding="utf-8")
    return skills, agents


def test_skills_hash_covers_exactly_what_build_workspace_stages(tmp_path: Path):
    """The under-scoping guard: the helper's key set must equal the file set
    `build_workspace` actually stages under .claude/skills + .claude/agents. A
    wrong hash is otherwise a plausible-looking 64-hex string nothing catches.
    """
    from types import SimpleNamespace

    from e2e import provenance
    from e2e.orchestrator import build_workspace

    skills, agents = _mini_skill_tree(tmp_path)
    research = tmp_path / "research.json"
    tree = tmp_path / "tree.gedcomx.json"
    research.write_text("{}", encoding="utf-8")
    tree.write_text("{}", encoding="utf-8")
    # `dir` is read for a `provided-documents/` subdir (absent here); the other
    # two are the only fixture attrs build_workspace copies.
    fixture = SimpleNamespace(
        dir=tmp_path, starting_research_path=research, starting_tree_path=tree
    )

    target = tmp_path / "ws"
    target.mkdir()
    build_workspace(fixture, target, skills, agents_dir=agents)

    staged: set[str] = set()
    for base, prefix in ((target / ".claude" / "skills", "skills"),
                         (target / ".claude" / "agents", "agents")):
        for p in base.rglob("*"):
            if p.is_file():
                staged.add(f"{prefix}/{p.relative_to(base).as_posix()}")

    keys = set(provenance.staged_file_hashes(skills, agents))
    assert keys == staged, f"hash scope != staged scope: {keys ^ staged}"
    # The loose file in the skills root is staged by neither — build_workspace
    # only descends non-dot subdirs.
    assert "skills/README.md" not in keys


def test_skills_hash_changes_on_a_staged_file_and_not_on_an_excluded_one(tmp_path: Path):
    """Mutating a staged prompt file moves the digest; a __pycache__/dotfile the
    run would carry but that is not prompt content does not."""
    from e2e import provenance

    skills, agents = _mini_skill_tree(tmp_path)
    h0 = provenance.skills_hash(skills, agents)

    # A nested staged file moves the hash.
    (skills / "search-records" / "references" / "guide.md").write_text("CHANGED\n", encoding="utf-8")
    h1 = provenance.skills_hash(skills, agents)
    assert h1 != h0

    # An agent edit moves it too.
    (agents / "gps-mentor.md").write_text("---\nname: gps-mentor\n---\nedited\n", encoding="utf-8")
    h2 = provenance.skills_hash(skills, agents)
    assert h2 != h1

    # A __pycache__ file and a dotfile inside a skill do NOT — they are excluded.
    pyc = skills / "search-records" / "scripts" / "__pycache__"
    pyc.mkdir(parents=True)
    (pyc / "helper.cpython-312.pyc").write_bytes(b"\x00compiled")
    (skills / "search-records" / ".DS_Store").write_bytes(b"junk")
    assert provenance.skills_hash(skills, agents) == h2


def test_e2e_result_carries_provenance_keys_with_defaults():
    """Both keys serialize through asdict(), defaulting to None so every
    historical run log stays a valid E2eResult."""
    r = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="pass", stop_reason="completed",
    )
    d = dataclasses.asdict(r)
    assert d["git_sha"] is None
    assert d["skills_hash"] is None

    populated = E2eResult(
        test_id="t", captured_at="2026-05-26_14-30-45",
        verdict="pass", stop_reason="completed",
        git_sha="a" * 40, skills_hash="b" * 64,
    )
    pd = dataclasses.asdict(populated)
    assert pd["git_sha"] == "a" * 40
    assert pd["skills_hash"] == "b" * 64


def test_git_sha_returns_none_outside_a_git_repo(tmp_path: Path):
    """Best-effort: a run outside a checkout logs no SHA rather than raising."""
    from e2e import provenance

    assert provenance.git_sha(tmp_path) is None


# ---------------------------------------------------------------------------
# result_message_covers_last_query_only (#3128).
#
# The SDK's ResultMessage reports `usage`, `num_turns` and `duration_ms` for the
# last query only, and a query starts at each `system:init` timeline row. Rows
# are 2, 3 or 5 wide depending on when the run was written, so the helper must
# index them, never unpack them.
# ---------------------------------------------------------------------------


def _init_row(width: int) -> list:
    return [1.0, "system:init", [], "2026-09-24T07:23:44.000Z", None][:width]


@pytest.mark.parametrize("width", [2, 3, 5])
def test_two_queries_after_a_result_message_are_flagged_at_every_row_width(width):
    usage = {
        "num_turns": 3,
        "timeline": [_init_row(width), [2.0, "assistant"], _init_row(width)],
    }
    assert result_message_covers_last_query_only(usage) is True


def test_one_query_is_not_flagged_however_often_it_compacts():
    usage = {
        "num_turns": 40,
        "timeline": [
            _init_row(5),
            [2.0, "assistant"],
            [3.0, "system:compact_boundary"],
            [4.0, "assistant"],
            [5.0, "system:compact_boundary"],
        ],
    }
    assert result_message_covers_last_query_only(usage) is False


def test_a_fallback_block_is_not_flagged():
    """`_fallback_usage` writes `num_turns: None`, and its tokens come from the
    stream accumulator, which spans every query of the run."""
    usage = {
        "usage_source": "streamed_fallback",
        "num_turns": None,
        "timeline": [_init_row(5), _init_row(5)],
    }
    assert result_message_covers_last_query_only(usage) is False


def test_a_block_with_no_num_turns_key_is_not_flagged():
    assert result_message_covers_last_query_only({"timeline": [_init_row(3), _init_row(3)]}) is False


def test_a_block_written_before_usage_source_existed_is_flagged():
    """Five of the corpus's affected runs carry no `usage_source`; `num_turns` is
    what says their block came from a ResultMessage."""
    usage = {"num_turns": 59, "resumes": 1, "timeline": [_init_row(3), _init_row(3)]}
    assert result_message_covers_last_query_only(usage) is True


@pytest.mark.parametrize(
    "usage",
    [
        None,
        "not a dict",
        {},
        {"num_turns": 3},
        {"num_turns": 3, "timeline": []},
        {"num_turns": 3, "timeline": "not a list"},
        {"num_turns": 3, "timeline": [[1.0], "system:init", None, _init_row(5)]},
    ],
)
def test_shapes_with_at_most_one_readable_init_are_not_flagged(usage):
    assert result_message_covers_last_query_only(usage) is False


def test_external_collection_keys_reach_the_result_file(tmp_path: Path):
    """The §9.1 provenance count reads this field from committed runs (#2995)."""
    keys = {"Pennsylvania, United States": ["ancestry:7163"]}
    result = E2eResult(
        test_id="t", captured_at="2026-10-12_10-00-00", verdict="pass",
        stop_reason="completed", judge_output={}, usage={}, tool_calls=[], tags={},
        external_collection_keys=keys,
    )
    paths = write_result_files(
        result=result, runlog_dir=tmp_path, final_tree=None, final_research=None,
        timestamp="2026-10-12_10-00-00",
    )
    assert json.loads(paths["result"].read_text(encoding="utf-8"))["external_collection_keys"] == keys


def test_a_step_run_with_one_init_per_turn_is_not_flagged():
    """Step mode emits a `system:init` per turn and sums its figures over the turns
    (`turn_loop.accumulate_usage`), so they cover the whole run. Measured on the committed
    step-mode logs: every one has as many inits as `per_turn` rows."""
    usage = {
        "num_turns": 9,
        "per_turn": [{}, {}, {}],
        "timeline": [_init_row(5), [2.0, "assistant"], _init_row(5), _init_row(5)],
    }
    assert result_message_covers_last_query_only(usage) is False


def test_a_step_run_with_a_stall_resume_is_still_flagged():
    """A resume adds an init the turns do not account for."""
    usage = {
        "num_turns": 9,
        "per_turn": [{}, {}],
        "timeline": [_init_row(5), _init_row(5), _init_row(5)],
    }
    assert result_message_covers_last_query_only(usage) is True
