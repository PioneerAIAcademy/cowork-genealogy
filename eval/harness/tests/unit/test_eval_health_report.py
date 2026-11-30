"""`make eval-health` (issue #3733), over planted run logs."""

import json
import subprocess

import pytest

import eval_health_report as ehr


def _plant(root, skill, first_runs, *, test_id="ut_x_001", retries=None, start=0, name=None,
           dims=None, validators=None, test_extra=None):
    """One committed log per entry of `first_runs`, each holding `test_id` whose
    first run has that outcome; returns the log paths, oldest first. `retries`
    appends later runs to every entry. `dims` replaces the one `Framing`
    dimension (scored 2 on a partial, else 3) with `(name, score)` pairs."""
    d = root / skill
    d.mkdir(parents=True, exist_ok=True)
    paths = []
    for i, outcome in enumerate(first_runs, start=start):
        ts = f"2026-10-{1 + i // 24:02d}_{i % 24:02d}-00-00"
        pairs = dims or [("Framing", 2 if outcome == "partial" else 3)]
        judge = [{"source": "rubric", "name": n, "score": s} for n, s in pairs]
        first = {"outcome": outcome, "judge": {"dimensions": judge}}
        if validators is not None:
            first["validators"] = validators
        runs = [first] + [{"outcome": o} for o in (retries or [])]
        entry = {"test_id": test_id, "runs": runs, "dimensions_gate_outcome": True,
                 **(test_extra or {})}
        path = d / (name or f"v1_{ts}.json")
        path.write_text(json.dumps({"timestamp": ts, "tests": [entry]}), encoding="utf-8")
        paths.append(path)
    return paths


def _annotate(log_path, corrections, test_id="ut_x_001"):
    """The sibling `.ann.json` the CRUD UI would write, one row per
    `(dimension_name, corrected_score)`."""
    rows = [{"test_id": test_id, "dimension_source": "rubric", "dimension_name": n,
             "llm_score": None, "corrected_score": s} for n, s in corrections]
    ann = log_path.with_name(log_path.name[:-len(".json")] + ".ann.json")
    ann.write_text(json.dumps({"run_log": log_path.name, "corrections": rows}), encoding="utf-8")


def _health(root, skill="skill-a"):
    (h,) = ehr.analyze(skill, ehr.load_logs(root / skill))
    return h


def _section(out, header):
    """The lines under one report header, up to the next header."""
    body = out.split(header)[1]
    for nxt in ("BELOW THE BAR", "CONSISTENTLY PARTIAL", "PASSED ON THE NEWEST LOG", "Too few"):
        if nxt != header and nxt in body:
            body = body.split(nxt)[0]
    return body


def _report(root, *extra):
    return ehr.main(["--runlogs-dir", str(root), "--no-issues", *extra])


@pytest.mark.parametrize("n, k", [(5, 2), (6, 2), (10, 2), (11, 3), (12, 3), (20, 3)])
def test_fail_threshold(n, k):
    assert ehr.fail_threshold(n) == k


@pytest.mark.parametrize(
    "fails, n, listed",
    [(3, 20, True), (2, 20, False), (2, 6, True), (1, 6, False), (2, 12, False), (2, 4, False)],
)
def test_below_the_bar(tmp_path, capsys, fails, n, listed):
    _plant(tmp_path, "skill-a", ["pass"] * (n - fails) + ["fail"] * fails)
    assert _report(tmp_path) == 0
    out = capsys.readouterr().out
    below = out.split("BELOW THE BAR")[1].split("CONSISTENTLY PARTIAL")[0]
    assert ("ut_x_001" in below) is listed


def test_fails_only_in_retries_do_not_count(tmp_path, capsys):
    _plant(tmp_path, "skill-a", ["pass"] * 20, retries=["fail", "fail"])
    _report(tmp_path)
    assert "BELOW THE BAR (0)" in capsys.readouterr().out


@pytest.mark.parametrize("partials, listed", [(10, True), (9, False)])
def test_consistently_partial(tmp_path, capsys, partials, listed):
    _plant(tmp_path, "skill-a", ["pass"] * (20 - partials) + ["partial"] * partials)
    _report(tmp_path)
    out = capsys.readouterr().out
    section = _section(out, "CONSISTENTLY PARTIAL")
    assert ("ut_x_001" in section) is listed
    if listed:
        assert "Framing (10)" in section


def test_window_keeps_the_newest_logs(tmp_path, capsys):
    _plant(tmp_path, "skill-a", ["fail"] * 3 + ["pass"] * 20 + ["fail"])
    _report(tmp_path)
    assert "BELOW THE BAR (0)" in capsys.readouterr().out
    assert ehr.fail_threshold(24) == 4
    _report(tmp_path, "--window", "24")
    assert "BELOW THE BAR (1)" in capsys.readouterr().out


def test_logs_order_by_envelope_timestamp_not_filename(tmp_path):
    """`v10.json` sorts before `v2_…` by name but is the newest run."""
    _plant(tmp_path, "skill-a", ["pass"] * 5, name=None)
    _plant(tmp_path, "skill-a", ["fail"], start=5, name="v10.json")
    logs = ehr.load_logs(tmp_path / "skill-a")
    assert [lg["tests"][0]["runs"][0]["outcome"] for lg in logs][-1] == "fail"


def test_every_suite_by_default_and_unknown_suite_exits_2(tmp_path, capsys):
    _plant(tmp_path, "skill-a", ["pass"] * 5)
    _plant(tmp_path, "skill-b", ["pass"] * 5)
    _report(tmp_path)
    out = capsys.readouterr().out
    assert "skill-a" in out and "skill-b" in out
    assert _report(tmp_path, "--skill", "nope") == 2


def test_a_gh_failure_still_prints_the_report(tmp_path, capsys, monkeypatch):
    _plant(tmp_path, "skill-a", ["pass"] * 17 + ["fail"] * 3)

    def boom(*a, **k):
        raise subprocess.CalledProcessError(1, "gh")

    monkeypatch.setattr(ehr.subprocess, "run", boom)
    assert ehr.main(["--runlogs-dir", str(tmp_path)]) == 0
    out = capsys.readouterr().out
    assert "Open issues: unavailable" in out
    assert "ut_x_001" in out


def test_a_retired_suite_is_skipped(tmp_path, capsys):
    """A suite with run logs but no `eval/tests/unit/<skill>/` dir was retired."""
    runlogs = tmp_path / "eval" / "runlogs" / "unit"
    (tmp_path / "eval" / "tests" / "unit" / "skill-live").mkdir(parents=True)
    _plant(runlogs, "skill-live", ["pass"] * 5)
    _plant(runlogs, "skill-gone", ["fail"] * 5)
    _report(runlogs)
    out = capsys.readouterr().out
    assert "BELOW THE BAR (0)" in out
    assert "Retired suites skipped (run logs, no tests): skill-gone." in out


# --- #4834: newest run must be non-pass; annotation-corrected first runs ---


def test_a_test_whose_newest_run_passed_moves_to_its_own_section(tmp_path, capsys):
    _plant(tmp_path / "a", "skill-a", ["partial"] * 3 + ["pass", "partial"])
    _report(tmp_path / "a")
    out = capsys.readouterr().out
    assert "ut_x_001" in _section(out, "CONSISTENTLY PARTIAL")
    assert "PASSED ON THE NEWEST LOG (0)" in out

    _plant(tmp_path / "b", "skill-a", ["partial"] * 4 + ["pass"])
    _report(tmp_path / "b")
    out = capsys.readouterr().out
    assert "CONSISTENTLY PARTIAL (0)" in out
    passed = _section(out, "PASSED ON THE NEWEST LOG")
    assert "ut_x_001" in passed and "4/5" in passed


def test_below_the_bar_with_a_passing_newest_run_is_not_listed(tmp_path, capsys):
    _plant(tmp_path, "skill-a", ["pass"] * 3)
    _plant(tmp_path, "skill-a", ["fail"] * 2, start=3, dims=[("Framing", 1)])
    _plant(tmp_path, "skill-a", ["pass"], start=5)
    _report(tmp_path)
    out = capsys.readouterr().out
    assert "BELOW THE BAR (0)" in out
    passed = _section(out, "PASSED ON THE NEWEST LOG")
    assert "ut_x_001" in passed and "2/6" in passed


def test_a_correction_up_removes_a_partial(tmp_path, capsys):
    paths = _plant(tmp_path, "skill-a", ["pass"] * 10 + ["partial"] * 10)
    _annotate(paths[10], [("Framing", 3)])
    assert _health(tmp_path).partials == 9
    _report(tmp_path)
    out = capsys.readouterr().out
    assert "CONSISTENTLY PARTIAL (0)" in out
    assert "ut_x_001" not in _section(out, "PASSED ON THE NEWEST LOG")


def test_a_correction_down_adds_a_fail(tmp_path, capsys):
    paths = _plant(tmp_path, "skill-a", ["pass"] * 18)
    _plant(tmp_path, "skill-a", ["fail"] * 2, start=18, dims=[("Framing", 1)])
    _annotate(paths[0], [("Framing", 1)])
    assert _health(tmp_path).fails == 3
    _report(tmp_path)
    assert "ut_x_001" in _section(capsys.readouterr().out, "BELOW THE BAR")


def test_a_correction_on_a_validator_fail_changes_nothing(tmp_path):
    (p,) = _plant(tmp_path, "skill-a", ["fail"], dims=[("Framing", 1)],
                  validators={"passed": False})
    _annotate(p, [("Framing", 3)])
    assert _health(tmp_path).fails == 1


def test_a_correction_on_a_fail_retried_entry_changes_nothing(tmp_path):
    (p,) = _plant(tmp_path, "skill-a", ["fail"], dims=[("Framing", 1)], retries=["pass"] * 3)
    _annotate(p, [("Framing", 3)])
    assert _health(tmp_path).fails == 1


def test_a_correction_where_the_dimensions_do_not_gate_changes_nothing(tmp_path):
    (p,) = _plant(tmp_path, "skill-a", ["pass"], test_extra={"dimensions_gate_outcome": False})
    _annotate(p, [("Framing", 1)])
    h = _health(tmp_path)
    assert (h.fails, h.newest) == (0, "pass")


def test_the_newest_run_rule_reads_the_corrected_outcome(tmp_path, capsys):
    paths = _plant(tmp_path, "skill-a", ["pass"] + ["partial"] * 4)
    _annotate(paths[-1], [("Framing", 3)])
    _report(tmp_path)
    out = capsys.readouterr().out
    assert "CONSISTENTLY PARTIAL (0)" in out
    passed = _section(out, "PASSED ON THE NEWEST LOG")
    assert "ut_x_001" in passed and "3/5" in passed


def test_a_null_correction_is_skipped(tmp_path):
    (p,) = _plant(tmp_path, "skill-a", ["partial"], dims=[("Framing", 2), ("Evidence", 3)])
    _annotate(p, [("Framing", None)])
    h = _health(tmp_path)
    assert (h.partials, h.newest) == (0, "pass")


def test_an_outcome_its_scores_do_not_explain_keeps_its_raw_value(tmp_path):
    """A `fail` scored all 3s (a routing-failed negative, say) is not score-gated."""
    (p,) = _plant(tmp_path, "skill-a", ["fail"])
    _annotate(p, [("Framing", 2)])
    h = _health(tmp_path)
    assert (h.fails, h.partials) == (1, 0)


def test_first_run_outcome():
    def entry(outcome, *scores, **extra):
        dims = [{"source": "rubric", "name": f"D{i}", "score": s} for i, s in enumerate(scores)]
        return {"test_id": "t", "runs": [{"outcome": outcome, "judge": {"dimensions": dims}}],
                "dimensions_gate_outcome": True, **extra}

    assert ehr.first_run_outcome(entry("partial", 2, 3), {}) == ("partial", ["D0"])
    assert ehr.first_run_outcome(entry("partial", 2, 3), {("t", "rubric", "D0"): 3}) == ("pass", [])
    assert ehr.first_run_outcome(entry("pass", 3, 3), {("t", "rubric", "D1"): 2}) == ("partial", ["D1"])
    assert ehr.first_run_outcome(entry("pass", 3), {("t", "rubric", "D0"): None}) == ("pass", [])
    assert ehr.first_run_outcome(entry("fail", 3), {("t", "rubric", "D0"): 3}) == ("fail", [])
    assert ehr.first_run_outcome(entry("partial", 2), {("t", "rubric", "D0"): None}) == ("pass", [])
    assert ehr.first_run_outcome(entry("aborted", 1), {}) is None
    assert ehr.first_run_outcome({"test_id": "t", "runs": []}, {}) is None


def test_a_log_older_than_the_gate_field_is_not_corrected(tmp_path):
    """No `dimensions_gate_outcome` means the log cannot say the scores gate."""
    (p,) = _plant(tmp_path, "skill-a", ["fail"], dims=[("Framing", 1)],
                  test_extra={"dimensions_gate_outcome": None})
    log = json.loads(p.read_text(encoding="utf-8"))
    del log["tests"][0]["dimensions_gate_outcome"]
    p.write_text(json.dumps(log), encoding="utf-8")
    _annotate(p, [("Framing", 3)])
    assert _health(tmp_path).fails == 1


def test_a_correction_on_a_run_that_never_activated_changes_nothing(tmp_path):
    (p,) = _plant(tmp_path, "skill-a", ["fail"], dims=[("Framing", 1)])
    log = json.loads(p.read_text(encoding="utf-8"))
    log["tests"][0]["runs"][0]["output"] = {"activated": False}
    p.write_text(json.dumps(log), encoding="utf-8")
    _annotate(p, [("Framing", 3)])
    assert _health(tmp_path).fails == 1


def test_an_aborted_newest_run_counts_as_non_pass(tmp_path, capsys):
    _plant(tmp_path, "skill-a", ["pass"] * 16 + ["fail"] * 3 + ["pass", "aborted"])
    _report(tmp_path)
    out = capsys.readouterr().out
    assert "ut_x_001" in _section(out, "BELOW THE BAR")
    assert "PASSED ON THE NEWEST LOG (0)" in out


@pytest.mark.parametrize("body", ['{"corrections": ["x", 3]}', '{"corrections": {"a": 1}}', "[1]"])
def test_a_malformed_annotation_is_ignored(tmp_path, body):
    (p,) = _plant(tmp_path, "skill-a", ["partial"])
    p.with_name(p.name[:-len(".json")] + ".ann.json").write_text(body, encoding="utf-8")
    assert _health(tmp_path).partials == 1
