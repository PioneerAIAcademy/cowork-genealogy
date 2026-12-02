"""A lite run (e2e-test-spec.md §17) is graded blind, from its final reply alone.

The blind bundle of a lite run is three files: the fixture's
expected-findings.json, its fixture.json minus ``hint``, and
``<stem>.final-reply.md``. Never ``<stem>.json``, which holds the judge's grade.
``blind_bundle``, ``stamp_bundle_digest`` and ``calibrate_judge`` take ``--lite``
for it; without the flag they read the old-stack tree under ``eval/runlogs/e2e/``
as before.
"""

from __future__ import annotations

import inspect
import json
from pathlib import Path

import pytest

from e2e import blind_bundle
from e2e import calibrate_judge
from e2e import judge as judge_module
from e2e import stamp_bundle_digest as stamp_mod
from e2e.blind_bundle import bundle_digest, bundle_paths
from e2e.lite import lite_log_paths
from e2e.stamp_bundle_digest import stamp
from e2e.stamp_findings_hash import stamp as stamp_findings_hash

SLUG = "smith"
TS = "2026-06-15_10-00-00"
STEM = f"run-{TS}"
QUESTION = "Who was John Smith's father?"
JUDGE_MARK = "JUDGE-VERDICT-THE-GRADER-MUST-NOT-SEE"
REPLY = (
    "John Smith's father was William Smith, shown on the 1850 census "
    "ark:/61903/1:1:AAAA-BBB. — Zoë"
)
FINDINGS = [{"id": "f1", "required": True}, {"id": "f2", "required": True}]
GOOD = {"per_finding": {"f1": "true", "f2": "false"}}

#: Taken at import, before any test patches the module: a fake reply judge is
#: held to the real one's parameters, so an extra argument fails the call.
_REPLY_JUDGE_SIGNATURE = inspect.signature(judge_module.run_reply_judge)

_LITE_CASE_KEYS = {
    "id", "mode", "research_question", "expected_findings", "final_reply",
    "human", "findings_hash_present", "blind_bundle_digest_present",
}


def _write_json(path: Path, obj: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _fixture(fixtures_root: Path, slug: str = SLUG, *, hint: object = None) -> None:
    fx = {"id": slug, "researcher_question": QUESTION}
    if hint is not None:
        fx["hint"] = hint
    _write_json(fixtures_root / slug / "fixture.json", fx)
    _write_json(fixtures_root / slug / "expected-findings.json", {"findings": FINDINGS})


def _lite_run(
    lite_root: Path,
    slug: str = SLUG,
    ts: str = TS,
    *,
    reply: str = REPLY,
    ann: dict | None = None,
) -> dict[str, Path]:
    """A lite run as run_lite.run_one writes it, plus an annotation."""
    paths = lite_log_paths(lite_root, slug, ts)
    paths["log"].parent.mkdir(parents=True, exist_ok=True)
    _write_json(paths["log"], {"mode": "lite", "final_reply": reply, "judge": {"verdict": JUDGE_MARK}})
    paths["reply"].write_text(reply + "\n", encoding="utf-8")
    if ann is not None:
        _write_json(paths["ann"], ann)
    return paths


def _old_stack_run(runlogs_root: Path, slug: str = SLUG, stem: str = STEM) -> dict[str, Path]:
    """An old-stack run: the log, the final tree and the final research."""
    d = runlogs_root / slug
    files = {
        "log": d / f"{stem}.json",
        "tree": d / f"{stem}.final-tree.gedcomx.json",
        "research": d / f"{stem}.final-research.json",
    }
    _write_json(files["log"], {"verdict": "pass", "judge": {"verdict": JUDGE_MARK}})
    _write_json(files["tree"], {"persons": []})
    _write_json(files["research"], {"project": {}})
    return files


def _layout(tmp_path: Path, **run_kw) -> tuple[Path, Path, dict[str, Path]]:
    fixtures_root = tmp_path / "tests" / "e2e"
    lite_root = tmp_path / "runlogs" / "e2e-lite"
    _fixture(fixtures_root)
    run_kw.setdefault("ann", dict(GOOD))
    return fixtures_root, lite_root, _lite_run(lite_root, **run_kw)


def _three(fr: Path, paths: dict[str, Path]) -> list[Path]:
    return [fr / SLUG / "expected-findings.json", fr / SLUG / "fixture.json", paths["reply"]]


def _listed(out: str) -> list[str]:
    return [line.strip() for line in out.splitlines() if line.startswith("  ")]


def _lite_digest(fr: Path, rr: Path) -> str:
    return bundle_digest(bundle_paths(SLUG, STEM, fixtures_root=fr, runlogs_root=rr, lite=True))


def _ann(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


# --------------------------------------------------------------------------- #
# The bundle: exactly three files, never the run log
# --------------------------------------------------------------------------- #

def test_lite_bundle_is_exactly_the_three_files(tmp_path):
    fr, rr, paths = _layout(tmp_path)
    got = bundle_paths(SLUG, STEM, fixtures_root=fr, runlogs_root=rr, lite=True)
    assert got == _three(fr, paths)
    assert paths["log"] not in got and paths["ann"] not in got


def test_lite_cli_prints_the_three_files_and_no_judge_output(tmp_path, capsys):
    fr, rr, paths = _layout(tmp_path)
    rc = blind_bundle.main(
        ["--lite", SLUG, STEM, "--fixtures-root", str(fr), "--runlogs-root", str(rr)]
    )
    assert rc == 0
    out = capsys.readouterr().out
    assert _listed(out) == [str(p) for p in _three(fr, paths)]
    assert f"{STEM}.json" not in out and f"{STEM}.ann.json" not in out
    assert JUDGE_MARK not in out
    assert f"blind_bundle_digest={bundle_digest(_three(fr, paths))}" in out


def test_lite_run_log_is_chosen_by_name_and_never_opened(tmp_path, capsys):
    """The run log is a directory here, so any read of it would raise."""
    fr, rr, paths = _layout(tmp_path)
    paths["log"].unlink()
    paths["log"].mkdir()
    rc = blind_bundle.main(["--lite", SLUG, "--fixtures-root", str(fr), "--runlogs-root", str(rr)])
    assert rc == 0, capsys.readouterr().err
    assert str(paths["reply"]) in capsys.readouterr().out


@pytest.mark.parametrize("stem", ["final", f"{STEM}.json"])
def test_lite_refuses_a_stem_that_is_not_run_ts(tmp_path, capsys, stem):
    fr, rr, _ = _layout(tmp_path)
    rc = blind_bundle.main(["--lite", SLUG, stem, "--fixtures-root", str(fr), "--runlogs-root", str(rr)])
    assert rc == 1
    captured = capsys.readouterr()
    assert "run-<ts>" in captured.err
    assert JUDGE_MARK not in captured.out + captured.err


def test_blind_bundle_lite_with_no_stem_picks_the_newest_lite_run(tmp_path, monkeypatch, capsys):
    """Even when the slug has a newer OLD-STACK run under the old-stack root."""
    fr, lite_root, _ = _layout(tmp_path, ts="2026-06-01_00-00-00")
    newest = _lite_run(lite_root, ts="2026-07-01_00-00-00")
    old_root = tmp_path / "runlogs" / "e2e"
    old_stem = "run-2026-12-01_00-00-00"
    _old_stack_run(old_root, stem=old_stem)
    monkeypatch.setattr(blind_bundle, "DEFAULT_LITE_RUNLOGS", lite_root)
    monkeypatch.setattr(blind_bundle, "DEFAULT_RUNLOGS_ROOT", old_root)

    assert blind_bundle.main(["--lite", SLUG, "--fixtures-root", str(fr)]) == 0
    out = capsys.readouterr().out
    assert _listed(out) == [str(p) for p in _three(fr, newest)]
    assert old_stem not in out and "2026-06-01" not in out

    # Without --lite the same command still reads the old-stack root.
    assert blind_bundle.main([SLUG, "--fixtures-root", str(fr)]) == 0
    assert f"{old_stem}.final-tree.gedcomx.json" in capsys.readouterr().out


def test_without_lite_nothing_changes(tmp_path, capsys):
    fr = tmp_path / "tests" / "e2e"
    rr = tmp_path / "runlogs" / "e2e"
    _fixture(fr)
    run = _old_stack_run(rr)
    assert blind_bundle.main([SLUG, "--fixtures-root", str(fr), "--runlogs-root", str(rr)]) == 0
    four = [fr / SLUG / "expected-findings.json", fr / SLUG / "fixture.json", run["tree"], run["research"]]
    out = capsys.readouterr().out
    assert _listed(out) == [str(p) for p in four]
    assert f"blind_bundle_digest={bundle_digest(four)}" in out


# --------------------------------------------------------------------------- #
# The digest: the reply hashed as text, the hint and the run log left out
# --------------------------------------------------------------------------- #

_MULTILINE = "Findings:\n\n" + REPLY + "\nSources: 1850 census."


@pytest.mark.parametrize("on_disk", [
    (_MULTILINE + "\n").replace("\n", "\r\n"),
    (_MULTILINE + "\n").replace("\n", "\r"),
    _MULTILINE,
], ids=["crlf", "cr", "no-trailing-newline"])
def test_line_endings_do_not_move_the_digest(tmp_path, on_disk):
    """The legitimate variant: the same reply text saved another way."""
    fr, rr, paths = _layout(tmp_path, reply=_MULTILINE)
    before = _lite_digest(fr, rr)
    paths["reply"].write_bytes(on_disk.encode("utf-8"))
    assert _lite_digest(fr, rr) == before


@pytest.mark.parametrize("hint", [None, {"persona_ark": "ark:/61903/1:1:AAAA-BBB", "identity": "same"}])
def test_fixture_hint_is_left_out_of_the_lite_digest(tmp_path, hint):
    fr, rr, _ = _layout(tmp_path)
    before = _lite_digest(fr, rr)
    _fixture(fr, hint=hint if hint is not None else {"identity": "unresolved"})
    assert _lite_digest(fr, rr) == before


@pytest.mark.parametrize("which", ["expected-findings", "fixture", "reply"])
def test_every_graded_file_moves_the_digest(tmp_path, which):
    fr, rr, paths = _layout(tmp_path)
    before = _lite_digest(fr, rr)
    if which == "expected-findings":
        _write_json(fr / SLUG / "expected-findings.json", {"findings": FINDINGS[:1]})
    elif which == "fixture":
        _write_json(fr / SLUG / "fixture.json", {"id": SLUG, "researcher_question": "Who was his mother?"})
    else:
        paths["reply"].write_text(REPLY.replace("William", "Walter") + "\n", encoding="utf-8")
    assert _lite_digest(fr, rr) != before


@pytest.mark.parametrize("which", ["log", "ann"])
def test_the_run_log_and_the_annotation_do_not_move_the_digest(tmp_path, which):
    fr, rr, paths = _layout(tmp_path)
    before = _lite_digest(fr, rr)
    _write_json(paths[which], {"judge": {"verdict": "a different grade"}, "per_finding": {"f1": "false"}})
    assert _lite_digest(fr, rr) == before


# --------------------------------------------------------------------------- #
# Stamp, then check: calibrate's loader verifies the stamped digest
# --------------------------------------------------------------------------- #

def test_calibrate_lite_loads_a_stamped_annotation_as_a_reply_case(tmp_path):
    fr, rr, paths = _layout(tmp_path)
    stamp_findings_hash(paths["ann"], fr)
    stamped = stamp(paths["ann"], fr, rr, lite=True)
    assert _ann(paths["ann"])["blind_bundle_digest"] == stamped == _lite_digest(fr, rr)

    cases, problems = calibrate_judge.load_annotated_runs(rr, fr, lite=True)
    assert problems == []
    assert len(cases) == 1
    case = cases[0]
    assert set(case) == _LITE_CASE_KEYS
    assert case["id"] == f"{SLUG}/{STEM}"
    assert case["mode"] == "lite"
    assert case["final_reply"] == REPLY
    assert case["research_question"] == QUESTION
    assert case["expected_findings"] == {"findings": FINDINGS}
    assert case["human"] == {
        "verdict": calibrate_judge.derive_verdict(GOOD["per_finding"], FINDINGS),
        "per_finding": GOOD["per_finding"],
    }
    assert case["findings_hash_present"] is True
    assert case["blind_bundle_digest_present"] is True


def test_tampered_reply_fails_the_stamped_digest(tmp_path):
    fr, rr, paths = _layout(tmp_path)
    stamped = stamp(paths["ann"], fr, rr, lite=True)
    assert calibrate_judge.load_annotated_runs(rr, fr, lite=True)[1] == []

    paths["reply"].write_text(REPLY.replace("William", "Walter") + "\n", encoding="utf-8")

    assert _lite_digest(fr, rr) != stamped
    cases, problems = calibrate_judge.load_annotated_runs(rr, fr, lite=True)
    assert cases == []
    assert [p.severity for p in problems] == ["error"]
    assert "blind_bundle_digest mismatch" in problems[0].message


def test_a_reply_resaved_with_crlf_still_passes_the_stamped_digest(tmp_path):
    fr, rr, paths = _layout(tmp_path, reply=_MULTILINE)
    stamped = stamp(paths["ann"], fr, rr, lite=True)
    paths["reply"].write_bytes((_MULTILINE + "\n").replace("\n", "\r\n").encode("utf-8"))
    assert _lite_digest(fr, rr) == stamped
    cases, problems = calibrate_judge.load_annotated_runs(rr, fr, lite=True)
    assert problems == []
    assert [c["final_reply"] for c in cases] == [_MULTILINE]


def test_an_edited_run_log_under_a_stamped_annotation_still_passes(tmp_path):
    """The run log is not graded input, so rewriting the judge's grade in it
    leaves the stamped digest standing."""
    fr, rr, paths = _layout(tmp_path)
    stamp(paths["ann"], fr, rr, lite=True)
    _write_json(paths["log"], {"mode": "lite", "judge": {"verdict": "fail"}})
    cases, problems = calibrate_judge.load_annotated_runs(rr, fr, lite=True)
    assert problems == []
    assert [c["blind_bundle_digest_present"] for c in cases] == [True]


def test_stamp_cli_lite_stamps_and_without_lite_refuses(tmp_path):
    fr, rr, paths = _layout(tmp_path)
    args = [str(paths["ann"]), "--fixtures-root", str(fr), "--runlogs-root", str(rr)]
    assert stamp_mod.main(args) == 1  # old-stack bundle: no final tree to hash
    assert "blind_bundle_digest" not in _ann(paths["ann"])
    assert stamp_mod.main(["--lite", *args]) == 0
    assert _ann(paths["ann"])["blind_bundle_digest"] == _lite_digest(fr, rr)
    cases, problems = calibrate_judge.load_annotated_runs(rr, fr, lite=True)
    assert problems == [] and [c["blind_bundle_digest_present"] for c in cases] == [True]


def test_stamp_cli_lite_defaults_to_the_lite_root(tmp_path, monkeypatch):
    fr, rr, paths = _layout(tmp_path)
    monkeypatch.setattr(stamp_mod, "DEFAULT_LITE_RUNLOGS", rr)
    assert stamp_mod.main(["--lite", str(paths["ann"]), "--fixtures-root", str(fr)]) == 0
    assert _ann(paths["ann"])["blind_bundle_digest"] == _lite_digest(fr, rr)


# --------------------------------------------------------------------------- #
# calibrate's loader: each bad lite annotation is flagged, by itself
# --------------------------------------------------------------------------- #

def test_calibrate_lite_flags_each_bad_annotation(tmp_path):
    fr = tmp_path / "tests" / "e2e"
    rr = tmp_path / "runlogs" / "e2e-lite"
    good = {"per_finding": {"f1": "true", "f2": "partial"}}

    def run(slug: str, **kw) -> dict[str, Path]:
        _fixture(fr, slug)
        return _lite_run(rr, slug, **kw)

    stamp(run("good", ann=good)["ann"], fr, rr, lite=True)
    # No lite grade predates the stamp, so an unstamped one is an error, not legacy.
    run("unstamped", ann=good)
    run("inert", ann={"per_finding": {"f1": "true", "f2": None}})
    run("bad-label", ann={"per_finding": {"f1": "true", "f2": "yes"}})
    run("key-drift", ann={"per_finding": {"f1": "true", "f9": "true"}})
    run("digest-drift", ann={**good, "blind_bundle_digest": "0" * 64})
    run("reply-missing", ann=good)["reply"].unlink()
    run("reply-unreadable", ann=good)["reply"].write_bytes(b"\xff\xfe John Smith\n")
    tree_only = run("tree-not-reply", ann=good)
    tree_only["reply"].unlink()
    _write_json(tree_only["reply"].with_name(f"{STEM}.final-tree.gedcomx.json"), {"persons": []})

    cases, problems = calibrate_judge.load_annotated_runs(rr, fr, lite=True)

    def slug_of(file: str) -> str:
        return Path(file).parts[-2]

    assert {slug_of(p.file) for p in problems if p.severity == "error"} == {
        "unstamped", "bad-label", "key-drift", "digest-drift", "reply-missing", "reply-unreadable",
        "tree-not-reply",
    }
    assert [slug_of(p.file) for p in problems if p.severity == "warn"] == ["inert"]
    assert [c["id"] for c in cases] == [f"good/{STEM}"]
    assert cases[0]["blind_bundle_digest_present"] is True
    unstamped = next(p for p in problems if slug_of(p.file) == "unstamped")
    assert "stamp_bundle_digest --lite" in unstamped.message


@pytest.mark.parametrize("how", ["missing", "not-utf-8", "a-directory"])
def test_calibrate_lite_refuses_a_reply_it_cannot_read(tmp_path, how):
    fr, rr, paths = _layout(tmp_path)
    if how == "missing":
        paths["reply"].unlink()
    elif how == "not-utf-8":
        paths["reply"].write_bytes(b"\xff\xfe John Smith\n")
    else:
        paths["reply"].unlink()
        paths["reply"].mkdir()
    cases, problems = calibrate_judge.load_annotated_runs(rr, fr, lite=True)
    assert cases == []
    assert [p.severity for p in problems] == ["error"]
    if how == "missing":
        assert f"{paths['reply'].name} missing" in problems[0].message
    else:
        assert "final reply unreadable" in problems[0].message


def test_calibrate_without_lite_reads_a_lite_tree_as_old_stack(tmp_path):
    """The two walks are distinct: read without --lite, a lite annotation wants a
    final tree and is not graded from its reply."""
    fr, rr, _ = _layout(tmp_path)
    cases, problems = calibrate_judge.load_annotated_runs(rr, fr)
    assert cases == []
    assert [p.severity for p in problems] == ["error"]
    assert "final-tree.gedcomx.json missing" in problems[0].message


# --------------------------------------------------------------------------- #
# calibrate --lite: the reply judge, never the avoid guard
# --------------------------------------------------------------------------- #

def _reply_judge_recorder(calls: list[dict], per_finding: dict[str, str]):
    def _run(*args, **kwargs):
        _REPLY_JUDGE_SIGNATURE.bind(*args, **kwargs)
        calls.append(kwargs)
        return {
            "verdict": "partial",
            "per_finding": [{"finding_id": f, "matched": m} for f, m in per_finding.items()],
            "recall_required": 0.5,
            "recall_total": 0.5,
            "rationale": "fake",
        }
    return _run


def _guard_recorder(calls: list[dict]):
    def _guard(judge_output, **kwargs):
        calls.append(kwargs)
        return judge_output
    return _guard


def _never(name: str):
    def _boom(*_a, **_k):
        raise AssertionError(f"{name} was called")
    return _boom


def test_the_fake_reply_judge_refuses_an_argument_the_real_one_lacks():
    """What makes the call check below able to fail."""
    with pytest.raises(TypeError):
        _reply_judge_recorder([], {})(
            research_question="q", expected_findings={}, final_reply="r",
            records_in_run=[], model="m", client=None,
        )


def test_calibrate_lite_main_calls_the_reply_judge_and_never_the_avoid_guard(tmp_path, monkeypatch, capsys):
    fr, rr, paths = _layout(tmp_path, ann={**GOOD, "proof_quality_score": 2})
    stamp(paths["ann"], fr, rr, lite=True)
    calls: list[dict] = []
    guarded: list[dict] = []
    monkeypatch.setattr(judge_module, "run_reply_judge", _reply_judge_recorder(calls, GOOD["per_finding"]))
    monkeypatch.setattr(judge_module, "apply_avoid_guard", _guard_recorder(guarded))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-test")
    monkeypatch.setattr(calibrate_judge, "load_env_file", lambda *a, **k: None)

    rc = calibrate_judge.main(
        ["--lite", "--runlog-root", str(rr), "--fixtures-root", str(fr), "--model", "m"]
    )
    out = capsys.readouterr().out
    assert rc == 0, out
    assert guarded == []
    assert len(calls) == 1
    assert set(calls[0]) == {"research_question", "expected_findings", "final_reply", "model", "client"}
    assert calls[0]["final_reply"] == REPLY
    assert calls[0]["research_question"] == QUESTION
    assert calls[0]["expected_findings"] == {"findings": FINDINGS}
    assert calls[0]["model"] == "m"
    assert "per-finding agreement: 100% (2/2)" in out
    assert "proof-quality" not in out  # a lite run has no proof to score


def test_calibrate_lite_main_defaults_to_the_lite_root(tmp_path, monkeypatch, capsys):
    fr, rr, paths = _layout(tmp_path)
    stamp(paths["ann"], fr, rr, lite=True)
    monkeypatch.setattr(calibrate_judge, "DEFAULT_LITE_RUNLOGS", rr)
    assert calibrate_judge.main(["--lite", "--dry-run", "--fixtures-root", str(fr)]) == 0
    assert "1 graded annotation(s) ready" in capsys.readouterr().out


def test_grade_case_lite_never_reaches_the_tree_judge(monkeypatch):
    guarded: list[dict] = []
    monkeypatch.setattr(judge_module, "apply_avoid_guard", _guard_recorder(guarded))
    calls: list[dict] = []
    case = {
        "id": f"{SLUG}/{STEM}",
        "mode": "lite",
        "research_question": "q?",
        "expected_findings": {"findings": FINDINGS},
        "final_reply": REPLY,
        "human": {"verdict": "partial", "per_finding": {"f1": "true", "f2": "true"},
                  "proof_quality_score": 3},
    }
    r = calibrate_judge.grade_case(
        case, model="m", run_judge=_never("run_judge"),
        run_reply_judge=_reply_judge_recorder(calls, {"f1": "true", "f2": "false"}),
    )
    assert r.error is None
    assert guarded == []
    assert (r.finding_agreed, r.finding_total) == (1, 2)
    assert r.pq_agreed is None
    assert [c["final_reply"] for c in calls] == [REPLY]


def test_grade_case_old_stack_still_applies_the_avoid_guard(monkeypatch):
    guarded: list[dict] = []
    monkeypatch.setattr(judge_module, "apply_avoid_guard", _guard_recorder(guarded))
    case = {
        "id": "x/run-1",
        "research_question": "q?",
        "expected_findings": {"findings": [{"id": "f1"}]},
        "final_tree": {"persons": []},
        "human": {"verdict": "pass", "per_finding": {"f1": "true"}},
    }
    r = calibrate_judge.grade_case(
        case, model="m",
        run_judge=lambda **_k: {"verdict": "pass", "per_finding": [{"finding_id": "f1", "matched": "true"}]},
        run_reply_judge=_never("run_reply_judge"),
    )
    assert r.error is None and len(guarded) == 1
