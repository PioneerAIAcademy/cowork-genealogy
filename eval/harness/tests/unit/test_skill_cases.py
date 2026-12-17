"""Skill cases (e2e-test-spec §18): finding and staging cases, the CLI call, the pass
rule and the runner's refusals. Offline: the CLI is never started."""
from __future__ import annotations

import json
import os
import re
import stat
import tempfile
from pathlib import Path

import pytest
import yaml

from e2e import lite, run_lite, skill_cases
from tests.unit.test_e2e_lite import _FakeTreeGroups

PLUGIN = "genealogy-skills"
PREFIX = f"mcp__plugin_{PLUGIN}_genealogy__"


@pytest.fixture(autouse=True)
def _settings_dir(tmp_path, monkeypatch):
    """Every test's FamilySearch settings folder is its own, signed in, and every temp
    folder the runner makes stays in the test's own temp."""
    d = tmp_path / "fs-settings"
    d.mkdir()
    (d / "tokens.json").write_text('{"access_token": "test"}', encoding="utf-8")
    monkeypatch.setattr(run_lite, "REAL_SETTINGS_DIR", d)
    systemp = tmp_path / "systemp"
    systemp.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(systemp))
    # No test reaches FamilySearch: the user-tree cleanup answers from a fake account.
    monkeypatch.setattr(run_lite, "tree_groups", _FakeTreeGroups())
    return d


def _case(root: Path, skill: str = "search-records", name: str = "c1", *, front: str | None = None,
          prompt: str = "Find the record.\n", graders: dict[str, str] | None = None) -> Path:
    d = root / skill / name
    d.mkdir(parents=True)
    head = "max_turns: 20\ntimeout_seconds: 600\n" if front is None else front
    (d / "prompt.md").write_text(f"---\n{head}---\n\n{prompt}", encoding="utf-8")
    for file, text in (graders or {}).items():
        (d / "graders").mkdir(exist_ok=True)
        (d / "graders" / file).write_text(text, encoding="utf-8")
    return d


# ---- what a case may call ---------------------------------------------------


def test_a_case_may_call_every_server_tool_but_the_withheld_ones():
    tools = skill_cases.granted_tools(PLUGIN)
    bare = {t.removeprefix(PREFIX) for t in tools}
    assert all(t.startswith(PREFIX) for t in tools)
    served = lite.manifest_tool_names()
    withheld = served - bare
    assert {"record_search", "record_read", "person_read", "auth_status"} <= bare <= served
    assert {"login", "logout", "user_tree_find", "user_tree_read"} <= withheld
    assert all(n in ("login", "logout") or n.startswith("user_tree_") for n in withheld)
    assert not any(n.startswith("user_tree_") for n in bare)
    assert tools == sorted(tools)


# ---- the repo's own cases ----------------------------------------------------


def test_every_case_in_the_repo_can_run():
    found = 0
    for skill in skill_cases.plugin_skills():
        for case in skill_cases.find_cases(skill):
            found += 1
            assert skill_cases.case_problems(case) == [], f"{skill}/{case.name}"
    assert found >= 2


def test_every_folder_under_a_skill_is_a_case():
    for skill_dir in skill_cases.CASES_ROOT.iterdir():
        if skill_dir.is_dir():
            strays = [d.name for d in skill_dir.iterdir() if d.is_dir() and not (d / "prompt.md").is_file()]
            assert strays == [], f"{skill_dir.name}: no prompt.md in {strays}"


# ---- finding and checking a case --------------------------------------------


def test_find_cases_lists_the_folders_that_hold_a_prompt(tmp_path):
    _case(tmp_path, name="b")
    _case(tmp_path, name="a")
    (tmp_path / "search-records" / "notes").mkdir()
    assert [c.name for c in skill_cases.find_cases("search-records", root=tmp_path)] == ["a", "b"]
    assert [c.name for c in skill_cases.find_cases("search-records", "b", root=tmp_path)] == ["b"]
    assert skill_cases.find_cases("search-records", "zzz", root=tmp_path) == []
    assert skill_cases.find_cases("no-such-skill", root=tmp_path) == []


def test_a_well_formed_case_has_no_problems(tmp_path):
    assert skill_cases.case_problems(_case(tmp_path)) == []


@pytest.mark.parametrize(
    ("front", "says"),
    [
        ("timeout_seconds: 600\n", "max_turns"),
        ("max_turns: 20\n", "timeout_seconds"),
        ("max_turns: true\ntimeout_seconds: 600\n", "max_turns"),
        ("max_turns: 0\ntimeout_seconds: 600\n", "max_turns"),
        ("max_turns: twenty\ntimeout_seconds: 600\n", "max_turns"),
        ("max_turns: 20\ntimeout_seconds: 600\nallowed_tools: [Read]\n", "allowed_tools"),
        ("- a\n- list\n", "no frontmatter"),
        ("max_turns: [unclosed\n", "no frontmatter"),
    ],
)
def test_a_case_with_bad_frontmatter_is_named(tmp_path, front, says):
    problems = skill_cases.case_problems(_case(tmp_path, front=front))
    assert any(says in p for p in problems), problems


def test_a_prompt_with_no_frontmatter_or_no_prompt_is_a_problem(tmp_path):
    bare = _case(tmp_path, name="bare")
    (bare / "prompt.md").write_text("Find the record.\n", encoding="utf-8")
    assert any("no frontmatter" in p for p in skill_cases.case_problems(bare))
    unclosed = _case(tmp_path, name="unclosed")
    (unclosed / "prompt.md").write_text("---\nmax_turns: 20\nFind the record.\n", encoding="utf-8")
    assert any("no frontmatter" in p for p in skill_cases.case_problems(unclosed))
    empty = _case(tmp_path, name="empty", prompt="  \n")
    assert any("no prompt" in p for p in skill_cases.case_problems(empty))


def test_a_case_may_not_carry_the_check_the_runner_adds(tmp_path):
    case = _case(tmp_path, graders={"loads-skill.md": "---\ntype: tool_used\ntool: Skill\n---\n"})
    assert any("loads-skill.md" in p for p in skill_cases.case_problems(case))


@pytest.mark.parametrize(
    ("text", "says"),
    [
        ("The reply names the father.\n", "needs frontmatter with type"),
        ("---\ntool: Skill\n---\n", "needs frontmatter with type"),
        ("---\ntype: tool_use\ntool: Skill\n---\n", "needs frontmatter with type"),
        ("---\ntype: [tool_used]\ntool: Skill\n---\n", "needs frontmatter with type"),
        ("---\ntype: tool_used\n---\n", "does not hold: None"),
        ("---\ntype: tool_used\ntool: record_search\n---\n", "does not hold: 'record_search'"),
        ("---\ntype: tool_used\ntool: mcp__genealogy__record_search\n---\n", "does not hold: 'mcp__genealogy__"),
        (f"---\ntype: tool_used\ntool: {PREFIX}record_serach\n---\n", "record_serach'"),
        (f"---\ntype: tool_used\ntool: {PREFIX}logout\n---\n", "logout'"),
        (f"---\ntype: tool_used\ntool: [{PREFIX}record_search]\n---\n", "does not hold: ["),
        ("---\ntype: tool_used\ntool: Read\n---\n", "does not hold: 'Read'"),
    ],
)
def test_a_check_file_no_run_could_pass_is_named(tmp_path, text, says):
    problems = skill_cases.case_problems(_case(tmp_path, graders={"found.md": text}))
    assert len(problems) == 1 and "graders/found.md" in problems[0] and says in problems[0], problems


def test_the_three_check_types_and_every_held_tool_are_accepted(tmp_path):
    case = _case(tmp_path, graders={
        "found.md": f"---\ntype: tool_used\ntool: {PREFIX}record_search\ninput_match: 'Sloa'\n---\n",
        "loaded-twice.md": "---\ntype: tool_used\ntool: Skill\n---\n",
        "looked-up-a-tool.md": "---\ntype: tool_used\ntool: ToolSearch\n---\n",
        "target-reaches.md": "---\ntype: regex\npattern: 'FMV5'\ntarget: trace\n---\n",
        "target-verdict.md": "---\ntype: llm\n---\nThe reply names the father.\n",
        "notes.txt": "not a check\n",
    })
    assert skill_cases.case_problems(case) == []


# ---- staging ----------------------------------------------------------------


def _staged(tmp_path: Path, *, skills: bool, graders: dict[str, str] | None = None) -> Path:
    case = _case(tmp_path / "cases", graders=graders)
    server = {"genealogy": {"type": "stdio", "command": "node", "args": ["x.js"], "env": {"HOME": "/h"}}}
    return skill_cases.stage_arm(
        tmp_path / ("with" if skills else "without"), skills=skills, cases=[case],
        skill="search-records", plugin=PLUGIN, tools=skill_cases.granted_tools(PLUGIN), server=server,
    )


def test_the_skills_arm_is_the_plugin_as_shipped_with_the_server_beside_it(tmp_path):
    copy = _staged(tmp_path, skills=True)
    assert (copy / "skills" / "search-records" / "SKILL.md").is_file()
    assert json.loads((copy / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))["name"] == PLUGIN
    mcp = json.loads((copy / ".mcp.json").read_text(encoding="utf-8"))
    assert mcp == {"mcpServers": {"genealogy": {"type": "stdio", "command": "node", "args": ["x.js"],
                                                "env": {"HOME": "/h"}}}}


def test_the_no_skills_arm_differs_only_by_the_skills(tmp_path):
    graders = {"found.md": "---\ntype: regex\npattern: 'x'\n---\n"}
    with_copy = _staged(tmp_path / "a", skills=True, graders=graders)
    without_copy = _staged(tmp_path / "b", skills=False, graders=graders)
    assert not (without_copy / "skills").exists()

    def files(root: Path) -> dict[str, bytes]:
        return {str(p.relative_to(root)): p.read_bytes() for p in sorted(root.rglob("*"))
                if p.is_file() and "skills" not in p.relative_to(root).parts[:1]}

    assert files(with_copy) == files(without_copy)
    assert set(files(without_copy)) == {
        os.path.join(".claude-plugin", "plugin.json"), ".mcp.json",
        os.path.join("evals", "c1", "prompt.md"),
        os.path.join("evals", "c1", "graders", "found.md"),
        os.path.join("evals", "c1", "graders", "loads-skill.md"),
    }


def test_a_staged_prompt_keeps_its_own_settings_and_gains_the_tools(tmp_path):
    copy = _staged(tmp_path, skills=True)
    front, prompt = skill_cases.split_prompt((copy / "evals" / "c1" / "prompt.md").read_text(encoding="utf-8"))
    assert front["max_turns"] == 20 and front["timeout_seconds"] == 600
    assert front["allowed_tools"] == ["Skill", "ToolSearch", *skill_cases.granted_tools(PLUGIN)]
    assert prompt.strip() == "Find the record."


def test_a_case_with_no_checks_of_its_own_still_checks_that_the_skill_loaded(tmp_path):
    copy = _staged(tmp_path, skills=True)
    assert [p.name for p in (copy / "evals" / "c1" / "graders").iterdir()] == ["loads-skill.md"]


def test_the_skill_loaded_check_matches_the_skill_by_either_name_and_no_other():
    front, _ = skill_cases.split_prompt(skill_cases.loads_skill_check(PLUGIN, "search-records"))
    assert front["type"] == "tool_used" and front["tool"] == "Skill"
    pattern = re.compile(front["input_match"])
    assert pattern.search(json.dumps({"skill": "genealogy-skills:search-records"}))
    assert pattern.search(json.dumps({"skill": "search-records"}, separators=(",", ":")))
    assert not pattern.search(json.dumps({"skill": "search-records-old"}))
    assert not pattern.search(json.dumps({"skill": "other-plugin:search-records"}))
    assert not pattern.search(json.dumps({"skill": "genealogy-skills:judge-a-match"}))


# ---- the CLI call -----------------------------------------------------------


def test_the_cli_call_runs_this_copy_with_the_real_server_and_no_arm_of_its_own(tmp_path):
    tools = skill_cases.granted_tools(PLUGIN)
    cmd = skill_cases.run_command(Path("/x/claude"), runs=3, tools=tools, model="m", json_path=tmp_path / "with.json")
    assert cmd[:4] == ["/x/claude", "plugin", "eval", "."]
    flags = [a for a in cmd if a.startswith("-")]
    assert cmd.index(".") < cmd.index(flags[0])

    def value(flag: str) -> list[str]:
        i = cmd.index(flag) + 1
        out = []
        while i < len(cmd) and not cmd[i].startswith("-"):
            out.append(cmd[i])
            i += 1
        return out

    assert value("--ablation") == ["none"]
    assert value("--mocks") == ["off"]
    assert value("--runs") == ["3"]
    assert value("--allow-tools") == tools
    assert value("--disallow-tools") == ["Agent", "TaskStop", "Read", "Glob", "Grep"]
    assert value("--model") == ["m"]
    assert value("--json") == [str(tmp_path / "with.json")]
    assert {"--keep-temp", "--no-publish", "--trust-plugin"} <= set(cmd)
    assert "--max-cost-usd" not in cmd
    capped = skill_cases.run_command(Path("/x/claude"), runs=1, tools=tools, model="m",
                                     json_path=tmp_path / "w.json", max_cost_usd=2.5)
    assert capped[-2:] == ["--max-cost-usd", "2.5"]


def test_the_pinned_cli_is_the_one_inside_the_sdk_wheel():
    cli = skill_cases.cli_path()
    assert cli is not None and cli.parent.name == "_bundled"


# ---- the pass rule ----------------------------------------------------------

LOADS = {"name": "loads-skill", "type": "tool_used", "config": {"tool": "Skill", "input_match": "x"}}
FOUND = {"name": "found", "type": "tool_used", "config": {"tool": PREFIX + "record_search"}}
TARGET = {"name": "target-verdict", "type": "llm", "config": {}}


def _run(error=None, **checks):
    return {"error": error, "tracePath": None,
            "graders": [{"name": n.replace("_", "-"), "passed": v, "scored": True} for n, v in checks.items()]}


def _result_case(graders, runs, name="c1"):
    return {"name": name, "graders": graders, "arms": {"with": runs}}


def _both(with_runs, without_runs, graders=(LOADS, FOUND, TARGET)):
    return skill_cases.summarise_case(
        _result_case(list(graders), with_runs),
        None if without_runs is None else _result_case(list(graders), without_runs),
    )


GOOD = dict(loads_skill=True, found=True, target_verdict=False)
BASE = dict(loads_skill=False, found=False, target_verdict=False)


def test_a_case_passes_when_the_skills_runs_pass_and_the_others_do_not():
    s = _both([_run(**GOOD)] * 3, [_run(**BASE)] * 3)
    assert s["verdict"] == "pass" and not s["loading_only"]
    assert s["runs_passed"] == {"with": [3, 3], "without": [0, 3]}
    by = {c["name"]: c for c in s["checks"]}
    assert by["found"] == {"name": "found", "kind": "counted", "with": [3, 3], "without": [0, 3]}
    assert by["loads-skill"]["kind"] == "loading" and by["loads-skill"]["without"] is None
    assert by["target-verdict"] == {"name": "target-verdict", "kind": "target", "with": [0, 3], "without": [0, 3]}
    assert skill_cases.exit_code([s]) == 0


def test_two_runs_of_three_pass_a_case_and_one_does_not():
    bad = _run(**{**GOOD, "found": False})
    assert _both([_run(**GOOD), _run(**GOOD), bad], None)["verdict"] == "pass"
    assert _both([_run(**GOOD), bad, bad], None)["verdict"] == "fail"
    assert [skill_cases.arm_passes(p, n) for p, n in [(2, 3), (1, 3), (1, 1), (0, 1), (3, 5), (4, 5), (0, 0)]] == [
        True, False, True, False, False, True, False]


def test_a_run_that_did_not_load_the_skill_does_not_pass_with_the_skills():
    unloaded = _run(**{**GOOD, "loads_skill": False})
    s = _both([unloaded] * 3, [_run(**BASE)] * 3)
    assert s["verdict"] == "fail" and s["runs_passed"]["with"] == [0, 3]
    assert skill_cases.exit_code([s]) == 1


def test_a_target_check_never_decides_a_case():
    assert _both([_run(**{**GOOD, "target_verdict": False})] * 3, None)["verdict"] == "pass"
    assert _both([_run(**{**GOOD, "target_verdict": True})] * 3, None)["verdict"] == "pass"


def test_a_case_that_passes_without_the_skills_does_not_measure_the_skill():
    s = _both([_run(**GOOD)] * 3, [_run(**{**BASE, "found": True})] * 3)
    assert s["verdict"] == "no_lift"
    assert s["runs_passed"]["without"] == [3, 3]
    assert skill_cases.exit_code([s]) == 1


def test_the_skill_loaded_check_never_counts_against_the_no_skills_arm():
    s = _both([_run(**GOOD)] * 3, [_run(**{**BASE, "found": True}), _run(**BASE), _run(**BASE)])
    assert s["runs_passed"]["without"] == [1, 3] and s["verdict"] == "pass"


def test_a_case_with_only_the_loading_check_is_marked_and_takes_no_baseline_verdict():
    graders = (LOADS, TARGET)
    s = _both([_run(loads_skill=True, target_verdict=False)] * 3,
              [_run(loads_skill=False, target_verdict=False)] * 3, graders)
    assert s["loading_only"] and s["verdict"] == "pass"
    assert s["runs_passed"] == {"with": [3, 3], "without": None}
    assert _both([_run(loads_skill=False, target_verdict=True)] * 3, None, graders)["verdict"] == "fail"


def test_a_run_that_ended_in_an_error_or_left_a_check_unscored_did_not_pass():
    errored = _run(error="timeout after 900s", **GOOD)
    s = _both([errored, errored, _run(**GOOD)], None)
    assert s["verdict"] == "fail" and s["errors"] == ["timeout after 900s"] * 2
    unscored = {"error": None, "graders": [{"name": "loads-skill", "passed": True, "scored": True},
                                           {"name": "found", "passed": True, "scored": False}]}
    missing = {"error": None, "graders": [{"name": "loads-skill", "passed": True, "scored": True}]}
    assert _both([unscored] * 3, None)["verdict"] == "fail"
    assert _both([missing] * 3, None)["verdict"] == "fail"


def test_a_baseline_that_ended_in_errors_is_no_verdict_on_the_skill():
    crashed = _run(error="API Error: 529", **BASE)
    passed = _run(**{**BASE, "found": True})
    s = _both([_run(**GOOD)] * 3, [crashed] * 3)
    assert s["verdict"] == "no_baseline" and s["runs_passed"]["without"] == [0, 3]
    assert skill_cases.exit_code([s]) == 2
    text = skill_cases.summary_markdown("search-records", [s], costs={"with": 1.0, "without": 0.0}, model="m")
    assert "- `c1`: NO BASELINE" in text and "a run ended in an error: API Error: 529" in text
    assert _both([_run(**GOOD)] * 3, [passed, crashed, _run(**BASE)])["verdict"] == "no_baseline"
    assert _both([_run(**GOOD)] * 3, [crashed, _run(**BASE), _run(**BASE)])["verdict"] == "pass"
    assert _both([_run(**GOOD)] * 3, [passed, passed, crashed])["verdict"] == "no_lift"
    failed = _both([_run(**BASE)] * 3, [crashed] * 3)
    assert failed["verdict"] == "fail" and skill_cases.exit_code([s, failed]) == 1


def test_a_crashed_baseline_decides_nothing_where_the_baseline_decides_nothing():
    graders = (LOADS, TARGET)
    crashed = _run(error="API Error: 529", loads_skill=False, target_verdict=False)
    s = _both([_run(loads_skill=True, target_verdict=False)] * 3, [crashed] * 3, graders)
    assert s["verdict"] == "pass" and s["loading_only"] and skill_cases.exit_code([s]) == 0


def test_the_table_names_each_check_and_what_it_decided():
    s = _both([_run(**GOOD)] * 3, [_run(**BASE)] * 3)
    text = skill_cases.summary_markdown("search-records", [s], costs={"with": 2.5, "without": 1.25}, model="m")
    assert "| Case | Check | With skills | No skills |" in text
    assert "| c1 | loads-skill | 3/3 |  |" in text
    assert "|  | found | 3/3 | 0/3 |" in text
    assert "|  | target-verdict (not counted) | 0/3 | 0/3 |" in text
    assert "| | **runs passed** | **3/3** | **0/3** |" in text
    assert "- `c1`: PASS" in text
    assert "Cost: $2.50 with skills, $1.25 no skills" in text
    alone = skill_cases.summary_markdown("search-records", [_both([_run(**GOOD)] * 3, None)], costs={"with": 1.0}, model="m")
    assert "| Case | Check | With skills |" in alone and "No skills" not in alone


# ---- traces -----------------------------------------------------------------


def _kept(tmp_path: Path, name: str = "e-abc123") -> Path:
    kept = tmp_path / name
    (kept / "out").mkdir(parents=True)
    (kept / "out" / "trace.jsonl").write_text('{"type":"system"}\n', encoding="utf-8")
    sealed = kept / "sealed" / "home"
    sealed.mkdir(parents=True)
    (sealed / "file.txt").write_text("x", encoding="utf-8")
    os.chmod(kept / "sealed", 0)
    os.chmod(kept, stat.S_IRUSR | stat.S_IXUSR)
    return kept


def test_each_trace_is_kept_beside_the_results_and_the_clis_sealed_folder_removed(tmp_path):
    kept = _kept(tmp_path)
    result = {"cases": [_result_case([LOADS], [{"tracePath": str(kept / "out" / "trace.jsonl")}, {"tracePath": None}])]}
    assert skill_cases.keep_traces(result, tmp_path / "out" / "traces", "with") == []
    assert (tmp_path / "out" / "traces" / "c1.with-1.jsonl").read_text(encoding="utf-8") == '{"type":"system"}\n'
    assert not kept.exists()


def test_a_trace_outside_a_kept_folder_is_copied_and_its_folder_left_alone(tmp_path):
    elsewhere = tmp_path / "mine" / "out"
    elsewhere.mkdir(parents=True)
    (elsewhere / "trace.jsonl").write_text("{}\n", encoding="utf-8")
    result = {"cases": [_result_case([LOADS], [{"tracePath": str(elsewhere / "trace.jsonl")}])]}
    assert skill_cases.keep_traces(result, tmp_path / "traces", "without") == []
    assert (tmp_path / "traces" / "c1.without-1.jsonl").is_file()
    assert (elsewhere / "trace.jsonl").is_file()


# ---- main -------------------------------------------------------------------


def _ready(monkeypatch, tmp_path: Path, *, runs_by_arm: dict[str, list[dict]] | None = None, partial: bool = False):
    """A `main` that can run: sign-ins stubbed, and the CLI replaced by one that writes
    the result each arm is given. Returns what each fake CLI call saw."""
    from harness.auth import AuthConfig

    monkeypatch.setattr(skill_cases, "load_env_file", lambda: None)
    monkeypatch.setattr(skill_cases, "resolve_auth",
                        lambda: AuthConfig(skill_runner_mode="api_key", api_key="x", detail="stub"))
    monkeypatch.delenv("CLAUDE_CODE_EFFORT_LEVEL", raising=False)
    entry = tmp_path / "index.js"
    entry.write_text("", encoding="utf-8")
    seen: list[dict] = []

    def fake_run_arm(command, *, cwd, env):
        arm = Path(cwd).name
        mcp = json.loads((Path(cwd) / ".mcp.json").read_text(encoding="utf-8"))
        home = Path(mcp["mcpServers"]["genealogy"]["env"]["HOME"])
        seen.append({
            "arm": arm, "command": command, "cwd": Path(cwd), "api_key": env.get("ANTHROPIC_API_KEY"),
            "signed_in": (home / ".familysearch-mcp" / "tokens.json").is_file(),
            "skills": (Path(cwd) / "skills").is_dir(),
            "cases": sorted(p.name for p in (Path(cwd) / "evals").iterdir()),
        })
        runs = (runs_by_arm or {}).get(arm)
        if runs is not None:
            json_path = Path(command[command.index("--json") + 1])
            json_path.write_text(json.dumps({
                "costUsd": 1.5, "partial": partial,
                "cases": [_result_case([LOADS, FOUND, TARGET], runs)],
            }), encoding="utf-8")
        return 1

    monkeypatch.setattr(skill_cases, "run_arm", fake_run_arm)
    return seen, entry


def _main(tmp_path: Path, entry: Path, *extra: str) -> int:
    return skill_cases.main([
        "--skill", "search-records", "--cases-root", str(tmp_path / "cases"),
        "--results-root", str(tmp_path / "results"), "--mcp-server-entry", str(entry), *extra,
    ])


def test_main_runs_both_arms_on_one_private_sign_in_and_reports(tmp_path, monkeypatch, capsys, _settings_dir):
    _case(tmp_path / "cases")
    seen, entry = _ready(monkeypatch, tmp_path, runs_by_arm={"with": [_run(**GOOD)] * 3, "without": [_run(**BASE)] * 3})
    assert _main(tmp_path, entry) == 0
    assert [s["arm"] for s in seen] == ["with", "without"]
    assert [s["skills"] for s in seen] == [True, False]
    assert all(s["signed_in"] and s["cases"] == ["c1"] and s["api_key"] == "x" for s in seen)
    assert not any(s["cwd"].exists() for s in seen)
    assert list((tmp_path / "systemp").iterdir()) == []
    (out,) = (tmp_path / "results" / "search-records").iterdir()
    assert {p.name for p in out.iterdir()} == {"with.json", "without.json", "summary.md", "summary.json"}
    printed = capsys.readouterr().out
    assert "- `c1`: PASS" in printed and (out / "summary.md").read_text(encoding="utf-8") in printed
    assert json.loads((out / "summary.json").read_text(encoding="utf-8"))[0]["verdict"] == "pass"
    assert sorted(x.name for x in _settings_dir.iterdir()) == ["tokens.json"]


def test_main_exits_1_when_a_case_fails_or_passes_without_the_skills(tmp_path, monkeypatch, capsys):
    _case(tmp_path / "cases")
    seen, entry = _ready(monkeypatch, tmp_path, runs_by_arm={"with": [_run(**BASE)] * 3, "without": [_run(**BASE)] * 3})
    assert _main(tmp_path, entry) == 1
    assert "FAIL" in capsys.readouterr().out
    seen, entry = _ready(monkeypatch, tmp_path, runs_by_arm={"with": [_run(**GOOD)] * 3,
                                                           "without": [_run(**{**BASE, "found": True})] * 3})
    assert _main(tmp_path, entry) == 1
    assert "NO LIFT" in capsys.readouterr().out


def test_no_baseline_runs_only_the_skills_arm(tmp_path, monkeypatch, capsys):
    _case(tmp_path / "cases")
    seen, entry = _ready(monkeypatch, tmp_path, runs_by_arm={"with": [_run(**GOOD)] * 3})
    assert _main(tmp_path, entry, "--no-baseline", "--runs", "1", "--max-cost-usd", "2") == 0
    assert [s["arm"] for s in seen] == ["with"]
    cmd = seen[0]["command"]
    assert cmd[cmd.index("--runs") + 1] == "1" and cmd[-2:] == ["--max-cost-usd", "2.0"]
    assert "No skills" not in capsys.readouterr().out


def test_an_arm_that_wrote_no_result_or_stopped_early_is_exit_2(tmp_path, monkeypatch, capsys):
    _case(tmp_path / "cases")
    seen, entry = _ready(monkeypatch, tmp_path, runs_by_arm={})
    assert _main(tmp_path, entry) == 2
    assert "wrote no result" in capsys.readouterr().err
    assert [s["arm"] for s in seen] == ["with"]
    assert list((tmp_path / "systemp").iterdir()) == []
    seen, entry = _ready(monkeypatch, tmp_path, partial=True,
                         runs_by_arm={"with": [_run(**GOOD)], "without": [_run(**BASE)]})
    assert _main(tmp_path, entry) == 2
    assert "stopped early" in capsys.readouterr().err


def test_main_exits_2_when_the_runs_without_the_skills_ended_in_errors(tmp_path, monkeypatch, capsys):
    _case(tmp_path / "cases")
    crashed = _run(error="API Error: 529", **BASE)
    seen, entry = _ready(monkeypatch, tmp_path, runs_by_arm={"with": [_run(**GOOD)] * 3, "without": [crashed] * 3})
    assert _main(tmp_path, entry) == 2
    printed = capsys.readouterr().out
    assert "- `c1`: NO BASELINE" in printed and "- `c1`: PASS" not in printed


def test_a_case_the_cli_returned_nothing_for_is_exit_2(tmp_path, monkeypatch, capsys):
    _case(tmp_path / "cases")
    _case(tmp_path / "cases", name="c2")
    seen, entry = _ready(monkeypatch, tmp_path, runs_by_arm={"with": [_run(**GOOD)] * 3, "without": [_run(**BASE)] * 3})
    assert _main(tmp_path, entry) == 2
    assert "no result for: c2" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("args", "says"),
    [
        (["--skill", "no-such-skill"], "no skill 'no-such-skill'"),
        (["--skill", "judge-a-match"], "no cases under"),
        (["--skill", "search-records", "--case", "zzz"], "no case 'zzz'"),
        (["--skill", "search-records", "--runs", "0"], "RUNS must be 1 or more"),
    ],
)
def test_main_refuses_before_anything_runs(tmp_path, monkeypatch, capsys, args, says):
    _case(tmp_path / "cases")
    seen, entry = _ready(monkeypatch, tmp_path)
    code = skill_cases.main([*args, "--cases-root", str(tmp_path / "cases"),
                             "--results-root", str(tmp_path / "results"), "--mcp-server-entry", str(entry)])
    assert code == 2 and seen == []
    assert says in capsys.readouterr().err
    assert not (tmp_path / "results").exists()


def test_main_refuses_a_bad_case_no_build_and_no_sign_in(tmp_path, monkeypatch, capsys, _settings_dir):
    _case(tmp_path / "cases", front="max_turns: 20\n")
    seen, entry = _ready(monkeypatch, tmp_path)
    assert _main(tmp_path, entry) == 2
    assert "search-records/c1: prompt.md frontmatter needs timeout_seconds" in capsys.readouterr().err

    (tmp_path / "cases" / "search-records" / "c1" / "prompt.md").write_text(
        "---\nmax_turns: 20\ntimeout_seconds: 600\n---\n\nFind it.\n", encoding="utf-8")
    assert _main(tmp_path, tmp_path / "missing.js") == 2
    assert "make engine-build" in capsys.readouterr().err

    (_settings_dir / "tokens.json").unlink()
    assert _main(tmp_path, entry) == 2
    assert "no FamilySearch sign-in" in capsys.readouterr().err
    assert seen == [] and not (tmp_path / "results").exists()


def test_main_refuses_with_exit_2_while_an_e2e_run_holds_its_lock(tmp_path, monkeypatch, capsys):
    """An e2e run's user-tree tools select its tree on the shared sign-in: a case waits."""
    _case(tmp_path / "cases")
    seen, entry = _ready(monkeypatch, tmp_path, runs_by_arm={"with": [_run(**GOOD)] * 3})
    folder = Path(tempfile.gettempdir()) / "lite-home-tree-e2e"
    folder.mkdir()
    lock = open(folder / run_lite.LOCK_FILE, "w+b")
    lock.write(b"\0")
    lock.flush()
    run_lite._lock(lock)
    try:
        assert _main(tmp_path, entry) == 2
    finally:
        lock.close()
    assert "runs alone" in capsys.readouterr().err
    assert seen == []


def test_main_refuses_when_no_claude_sign_in_resolves(tmp_path, monkeypatch, capsys):
    from harness.auth import AuthError

    _case(tmp_path / "cases")
    seen, entry = _ready(monkeypatch, tmp_path)

    def no_auth():
        raise AuthError("No auth available.")

    monkeypatch.setattr(skill_cases, "resolve_auth", no_auth)
    assert _main(tmp_path, entry) == 2
    assert "cannot start a session: No auth available." in capsys.readouterr().err
    assert seen == []


def test_the_staged_checks_are_yaml_the_cli_can_read(tmp_path):
    copy = _staged(tmp_path, skills=True)
    text = (copy / "evals" / "c1" / "graders" / "loads-skill.md").read_text(encoding="utf-8")
    assert text.startswith("---\n") and text.endswith("---\n")
    assert yaml.safe_load(text.split("---\n")[1])["input_match"].startswith('"skill"')
