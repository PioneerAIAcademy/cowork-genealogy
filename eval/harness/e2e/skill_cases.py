"""Skill cases: a skill's regression cases, run with the plugin's skills and without them.

``make skill-cases SKILL=<skill>`` runs every case under ``eval/tests/skills/<skill>/``
through the pinned Claude Code CLI's plugin case runner, three runs a case, on two
copies of the plugin: one as ``make plugin`` ships it, one with its skills left out.
Both copies declare the genealogy server and hold the same tools, so the two arms
differ only by the skills. Live and billed: every run calls FamilySearch and the model.
Contract: ``docs/specs/e2e-test-spec.md`` §18.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import yaml

from e2e.env import load_env_file
from e2e.lite import (
    DEFAULT_LITE_MODEL,
    REPO_ROOT,
    SKILL_TOOL,
    SKILLS_PLUGIN,
    manifest_tool_names,
    plugin_name,
    stage_plugin,
)
from e2e.mcp_health import GENEALOGY_SERVER_NAME, genealogy_mcp_config
from e2e.lite_support import DEFAULT_MCP_SERVER_ENTRY
from e2e.result import timestamp_slug
from e2e.run_lite import RunsAloneRefusal, run_settings, sign_in_problem
from harness.auth import AuthError, env_for_sdk, resolve_auth

CASES_ROOT = REPO_ROOT / "eval" / "tests" / "skills"
DEFAULT_RESULTS = REPO_ROOT / "eval" / "runlogs" / "skill-cases"

DEFAULT_RUNS = 3
#: Runs in flight at once (the CLI allows 1 to 8). They share one FamilySearch sign-in.
PARALLEL = 3
#: The model that votes on an ``llm`` check, by the CLI's own name for it.
JUDGE_MODEL = "sonnet"

#: Server tools every case is refused: the two that change the sign-in, and every tool
#: of the researcher's own tree. The session still lists them; a call to one is denied.
WITHHELD_TOOLS: tuple[str, ...] = ("login", "logout")
WITHHELD_PREFIX = "user_tree_"
#: Built-ins the CLI's case session holds unless told otherwise. A case is the model
#: with the server's tools, ``Skill`` and ``ToolSearch`` (tool search is on, the CLI's default).
DISALLOWED_BUILTINS: tuple[str, ...] = ("Agent", "TaskStop", "Read", "Glob", "Grep")
BUILTINS: tuple[str, ...] = (SKILL_TOOL, "ToolSearch")
#: The check types a case may use.
CHECK_TYPES: tuple[str, ...] = ("tool_used", "regex", "llm")

#: The check the runner adds to every case: the case's own skill was loaded.
LOADS_SKILL = "loads-skill"
#: A check whose file name starts with this is run and shown, and never decides a case.
TARGET_PREFIX = "target-"

ARMS: tuple[str, ...] = ("with", "without")
ARM_TITLES = {"with": "With skills", "without": "No skills"}


def cli_path() -> Path | None:
    """The Claude Code CLI inside the pinned claude-agent-sdk wheel, the one a lite run
    spawns too; None when the wheel carries none."""
    import claude_agent_sdk

    name = "claude.exe" if sys.platform == "win32" else "claude"
    cli = Path(claude_agent_sdk.__file__).parent / "_bundled" / name
    return cli if cli.is_file() else None


def plugin_skills() -> tuple[str, ...]:
    """The plugin's skills by folder name."""
    skills = SKILLS_PLUGIN / "skills"
    if not skills.is_dir():
        return ()
    return tuple(d.name for d in sorted(skills.iterdir()) if (d / "SKILL.md").is_file())


def granted_tools(plugin: str) -> list[str]:
    """Every server tool a case may call, by the name the session gives a tool of a
    server that a plugin declares."""
    prefix = f"mcp__plugin_{plugin}_{GENEALOGY_SERVER_NAME}__"
    return [
        prefix + n for n in sorted(manifest_tool_names())
        if n not in WITHHELD_TOOLS and not n.startswith(WITHHELD_PREFIX)
    ]


def find_cases(skill: str, only: str | None = None, root: Path | None = None) -> list[Path]:
    """The skill's case folders, by name: each folder under ``<root>/<skill>/`` that
    holds a ``prompt.md``. ``only`` keeps the one case of that name."""
    folder = (root or CASES_ROOT) / skill
    if not folder.is_dir():
        return []
    return [
        d for d in sorted(folder.iterdir())
        if d.is_dir() and (d / "prompt.md").is_file() and (only is None or d.name == only)
    ]


def split_prompt(text: str) -> tuple[dict[str, Any] | None, str]:
    """A case file's frontmatter and the text under it (``prompt.md`` or a check file).
    The frontmatter is None when the file has none or it is not a mapping."""
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return None, text
    for i, line in enumerate(lines[1:], start=1):
        if line.strip() == "---":
            try:
                front = yaml.safe_load("".join(lines[1:i]))
            except yaml.YAMLError:
                return None, text
            return (front if isinstance(front, dict) else None), "".join(lines[i + 1:])
    return None, text


def case_problems(case_dir: Path) -> list[str]:
    """What stops a case from running, in words its author can act on."""
    problems: list[str] = []
    front, prompt = split_prompt((case_dir / "prompt.md").read_text(encoding="utf-8"))
    if front is None:
        problems.append("prompt.md has no frontmatter (max_turns and timeout_seconds between two --- lines)")
    else:
        for key in ("max_turns", "timeout_seconds"):
            if not isinstance(front.get(key), int) or isinstance(front.get(key), bool) or front[key] <= 0:
                problems.append(f"prompt.md frontmatter needs {key}: a whole number above 0")
        if "allowed_tools" in front:
            problems.append("prompt.md sets allowed_tools; the runner sets the tools of every case")
    if not prompt.strip():
        problems.append("prompt.md has no prompt after its frontmatter")
    if (case_dir / "graders" / f"{LOADS_SKILL}.md").exists():
        problems.append(f"graders/{LOADS_SKILL}.md is the check the runner adds; delete or rename it")
    held = (*BUILTINS, *granted_tools(plugin_name() or ""))
    for check in sorted((case_dir / "graders").glob("*.md")):
        head = split_prompt(check.read_text(encoding="utf-8"))[0] or {}
        tool = head.get("tool")
        if head.get("type") not in CHECK_TYPES:
            problems.append(f"graders/{check.name} needs frontmatter with type: tool_used, regex or llm")
        elif head["type"] == "tool_used" and (not isinstance(tool, str) or tool not in held):
            problems.append(
                f"graders/{check.name} names a tool the case does not hold: {tool!r} "
                f"(a server tool is written like {held[-1]})"
            )
    return problems


def loads_skill_check(plugin: str, skill: str) -> str:
    """The check file that passes when the run loaded ``skill``, by its full name or its
    folder name alone (the CLI loads a plugin skill by either)."""
    pattern = rf'"skill":\s*"({re.escape(plugin)}:)?{re.escape(skill)}"'
    front = yaml.safe_dump({"type": "tool_used", "tool": SKILL_TOOL, "input_match": pattern}, sort_keys=False)
    return f"---\n{front}---\n"


def stage_case(case_dir: Path, dest: Path, *, tools: list[str], plugin: str, skill: str) -> Path:
    """Copy one case into a plugin copy's ``evals/`` as the CLI reads it: the prompt with
    the tools every case holds, the case's own checks, and the skill-loaded check."""
    front, prompt = split_prompt((case_dir / "prompt.md").read_text(encoding="utf-8"))
    front = {**(front or {}), "allowed_tools": [*BUILTINS, *tools]}
    dest.mkdir(parents=True)
    (dest / "prompt.md").write_text(
        f"---\n{yaml.safe_dump(front, sort_keys=False)}---\n{prompt}", encoding="utf-8"
    )
    if (case_dir / "graders").is_dir():
        shutil.copytree(case_dir / "graders", dest / "graders")
    else:
        (dest / "graders").mkdir()
    (dest / "graders" / f"{LOADS_SKILL}.md").write_text(loads_skill_check(plugin, skill), encoding="utf-8")
    return dest


def stage_arm(
    dest: Path,
    *,
    skills: bool,
    cases: list[Path],
    skill: str,
    plugin: str,
    tools: list[str],
    server: dict[str, Any],
) -> Path:
    """One arm's plugin copy: what the plugin ships (``skills=False`` leaves its skills
    out), the genealogy server declared beside it, and the cases under ``evals/``."""
    if skills:
        stage_plugin(dest)
    else:
        dest.mkdir(parents=True)
        shutil.copytree(SKILLS_PLUGIN / ".claude-plugin", dest / ".claude-plugin")
    (dest / ".mcp.json").write_text(json.dumps({"mcpServers": server}, indent=2) + "\n", encoding="utf-8")
    for case in cases:
        stage_case(case, dest / "evals" / case.name, tools=tools, plugin=plugin, skill=skill)
    return dest


def run_command(
    cli: Path,
    *,
    runs: int,
    tools: list[str],
    model: str,
    json_path: Path,
    max_cost_usd: float | None = None,
) -> list[str]:
    """The CLI call for one arm, run from inside that arm's plugin copy. ``--ablation
    none`` because the CLI's own no-plugin arm holds no server; ``--mocks off`` starts
    the real one."""
    return [
        str(cli), "plugin", "eval", ".",
        "--runs", str(runs),
        "-j", str(PARALLEL),
        "--ablation", "none",
        "--mocks", "off",
        "--allow-tools", *tools,
        "--disallow-tools", *DISALLOWED_BUILTINS,
        "--model", model,
        "--judge-model", JUDGE_MODEL,
        "--no-publish",
        "--trust-plugin",
        "--keep-temp",
        "--json", str(json_path),
        *(["--max-cost-usd", str(max_cost_usd)] if max_cost_usd else []),
    ]


def run_arm(command: list[str], *, cwd: Path, env: dict[str, str]) -> int:
    """Run one arm; the CLI's own progress goes to the terminal."""
    return subprocess.run(command, cwd=str(cwd), env=env, check=False).returncode


def read_result(path: Path) -> dict[str, Any] | None:
    """The CLI's result file, or None when the arm wrote none that can be read."""
    try:
        result = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return result if isinstance(result, dict) and isinstance(result.get("cases"), list) else None


def case_runs(case: dict[str, Any]) -> list[dict[str, Any]]:
    """A case's runs. With ``--ablation none`` the CLI files every run under ``with``,
    whichever plugin copy it ran on."""
    runs = (case.get("arms") or {}).get("with")
    return [r for r in runs if isinstance(r, dict)] if isinstance(runs, list) else []


def remove_tree(root: Path) -> None:
    """Remove a folder the CLI may have sealed read-only."""
    def unseal(func: Any, path: str, _exc: BaseException) -> None:
        os.chmod(os.path.dirname(path), stat.S_IRWXU)
        os.chmod(path, stat.S_IRWXU)
        func(path)

    if not root.is_dir() or root.is_symlink():
        return
    os.chmod(root, stat.S_IRWXU)
    for folder, names, _files in os.walk(root):
        for name in names:
            sub = os.path.join(folder, name)
            if not os.path.islink(sub):
                os.chmod(sub, stat.S_IRWXU)
    shutil.rmtree(root, onexc=unseal)


def keep_traces(result: dict[str, Any], dest: Path, arm: str) -> list[str]:
    """Copy each run's trace beside the results and remove the folder the CLI kept it in
    (``<temp>/e-XXXX/out/trace.jsonl``). Returns what could not be done."""
    problems: list[str] = []
    for case in result["cases"]:
        for n, run in enumerate(case_runs(case), start=1):
            trace = Path(run["tracePath"]) if isinstance(run.get("tracePath"), str) else None
            if trace is None or not trace.is_file():
                continue
            try:
                dest.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(trace, dest / f"{case.get('name')}.{arm}-{n}.jsonl")
                kept = trace.parent.parent
                if trace.name == "trace.jsonl" and trace.parent.name == "out" and kept.name.startswith("e-"):
                    remove_tree(kept)
            except OSError as e:
                problems.append(f"{trace}: {e}")
    return problems


def check_kinds(case: dict[str, Any]) -> dict[str, str]:
    """Each check of a case by what it decides: ``loading`` (a skill was loaded),
    ``target`` (shown, never decides) or ``counted``."""
    kinds: dict[str, str] = {}
    for g in case.get("graders") or []:
        name = str(g.get("name"))
        if g.get("type") == "tool_used" and (g.get("config") or {}).get("tool") == SKILL_TOOL:
            kinds[name] = "loading"
        elif name.startswith(TARGET_PREFIX):
            kinds[name] = "target"
        else:
            kinds[name] = "counted"
    return kinds


def check_passed(run: dict[str, Any], name: str) -> bool:
    """Whether one run passed one check. A check the run never scored did not pass."""
    for g in run.get("graders") or []:
        if g.get("name") == name:
            return g.get("passed") is True and g.get("scored") is not False
    return False


def run_passed(run: dict[str, Any], kinds: dict[str, str], *, skills: bool) -> bool:
    """A run passes when it ended without error and passed every check that counts for
    its arm: every ``counted`` check, and with the skills the ``loading`` checks too."""
    if run.get("error"):
        return False
    counts = {"counted", "loading"} if skills else {"counted"}
    return all(check_passed(run, name) for name, kind in kinds.items() if kind in counts)


def arm_passes(passed: int, total: int) -> bool:
    """Two runs of three, and the same share of any other number."""
    return total > 0 and passed * 3 >= total * 2


def summarise_case(with_case: dict[str, Any], without_case: dict[str, Any] | None) -> dict[str, Any]:
    """One case's result over both arms (``without_case`` None when only the skills arm ran).

    ``verdict`` is ``pass``, ``fail`` (the runs with the skills did not pass),
    ``no_lift`` (they passed, and so did the runs without the skills, on a case with a
    counted check of its own: the case does not measure the skill) or ``no_baseline``
    (enough runs without the skills ended in an error that the case would be ``no_lift``
    had they passed: nothing was compared)."""
    kinds = check_kinds(with_case)
    runs = {"with": case_runs(with_case), "without": case_runs(without_case) if without_case else None}

    def tally(arm: str, name: str) -> list[int] | None:
        arm_runs = runs[arm]
        if arm_runs is None or (arm == "without" and kinds[name] == "loading"):
            return None
        return [sum(check_passed(r, name) for r in arm_runs), len(arm_runs)]

    def passes(arm: str) -> list[int] | None:
        arm_runs = runs[arm]
        if arm_runs is None:
            return None
        return [sum(run_passed(r, kinds, skills=arm == "with") for r in arm_runs), len(arm_runs)]

    behaviour = "counted" in kinds.values()
    summary: dict[str, Any] = {
        "case": with_case.get("name"),
        "loading_only": not behaviour,
        "checks": [
            {"name": name, "kind": kind, "with": tally("with", name), "without": tally("without", name)}
            for name, kind in kinds.items()
        ],
        "runs_passed": {"with": passes("with"), "without": passes("without") if behaviour else None},
        "errors": [str(r["error"]) for arm_runs in runs.values() for r in arm_runs or [] if r.get("error")],
    }
    with_ok = arm_passes(*summary["runs_passed"]["with"])
    without = summary["runs_passed"]["without"]
    errored = sum(bool(r.get("error")) for r in runs["without"] or [])
    if not with_ok:
        summary["verdict"] = "fail"
    elif without is not None and arm_passes(*without):
        summary["verdict"] = "no_lift"
    elif without is not None and arm_passes(without[0] + errored, without[1]):
        summary["verdict"] = "no_baseline"
    else:
        summary["verdict"] = "pass"
    return summary


VERDICT_TEXT = {
    "pass": "PASS",
    "fail": "FAIL: fewer than two runs of three passed with the skills",
    "no_lift": "NO LIFT: passes without the skills too, so it does not measure the skill; "
               "change its checks or delete the case",
    "no_baseline": "NO BASELINE: runs without the skills ended in an error, so nothing was compared; "
                   "run the case again",
}


def summary_markdown(skill: str, cases: list[dict[str, Any]], *, costs: dict[str, float], model: str) -> str:
    """The results as a table a PR body can carry."""
    def cell(tally: list[int] | None) -> str:
        return f"{tally[0]}/{tally[1]}" if tally else ""

    arms = [a for a in ARMS if a in costs]
    lines = [
        f"Skill cases: `{skill}` ({model})",
        "",
        "| Case | Check | " + " | ".join(ARM_TITLES[a] for a in arms) + " |",
        "| --- | --- |" + " --- |" * len(arms),
    ]
    for c in cases:
        for i, check in enumerate(c["checks"]):
            label = check["name"] + (" (not counted)" if check["kind"] == "target" else "")
            lines.append(
                f"| {c['case'] if i == 0 else ''} | {label} | " + " | ".join(cell(check[a]) for a in arms) + " |"
            )
        passed = [cell(c["runs_passed"][a]) for a in arms]
        lines.append("| | **runs passed** | " + " | ".join(f"**{p}**" if p else "" for p in passed) + " |")
    lines.append("")
    for c in cases:
        loading = " (skill loading only)" if c["loading_only"] and c["verdict"] == "pass" else ""
        lines.append(f"- `{c['case']}`: {VERDICT_TEXT[c['verdict']]}{loading}")
        lines.extend(f"  - a run ended in an error: {e}" for e in c["errors"])
    lines.append("")
    lines.append("Cost: " + ", ".join(f"${costs[a]:.2f} {ARM_TITLES[a].lower()}" for a in arms))
    return "\n".join(lines) + "\n"


def exit_code(cases: list[dict[str, Any]]) -> int:
    """0 when every case passed; 1 when one failed or showed no lift; 2 when all that is
    wrong is a baseline that ended in errors, which a second run settles."""
    verdicts = {c["verdict"] for c in cases}
    if verdicts & {"fail", "no_lift"}:
        return 1
    return 2 if "no_baseline" in verdicts else 0


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--skill", required=True, help="a skill folder under packages/engine/plugin/skills/")
    parser.add_argument("--case", default=None, help="run only this case of the skill")
    parser.add_argument("--runs", type=int, default=DEFAULT_RUNS, help="runs of each case in each arm")
    parser.add_argument("--no-baseline", action="store_true", help="skip the arm without the skills")
    parser.add_argument("--max-cost-usd", type=float, default=None,
                        help="stop an arm from starting another run once it has spent this much")
    parser.add_argument("--agent-model", default=DEFAULT_LITE_MODEL)
    parser.add_argument("--cases-root", type=Path, default=CASES_ROOT)
    parser.add_argument("--results-root", type=Path, default=DEFAULT_RESULTS)
    parser.add_argument("--mcp-server-entry", type=Path, default=DEFAULT_MCP_SERVER_ENTRY)
    args = parser.parse_args(argv)

    def refuse(message: str) -> int:
        print(f"skill cases: {message}", file=sys.stderr)
        return 2

    if args.runs < 1:
        return refuse("RUNS must be 1 or more")
    plugin = plugin_name()
    if plugin is None:
        return refuse(f"{SKILLS_PLUGIN} has no .claude-plugin/plugin.json with a name")
    if args.skill not in plugin_skills():
        return refuse(f"no skill {args.skill!r} in the plugin; it has: {', '.join(plugin_skills()) or 'none'}")
    cases = find_cases(args.skill, args.case, args.cases_root)
    if not cases:
        wanted = f"case {args.case!r}" if args.case else "cases"
        return refuse(f"no {wanted} under {args.cases_root / args.skill} (a case is a folder with a prompt.md)")
    bad = {c.name: case_problems(c) for c in cases}
    if any(bad.values()):
        for name, problems in bad.items():
            for p in problems:
                print(f"skill cases: {args.skill}/{name}: {p}", file=sys.stderr)
        return 2
    cli = cli_path()
    if cli is None:
        return refuse("the claude-agent-sdk wheel carries no Claude Code CLI; run `uv sync` in eval/harness")
    if not args.mcp_server_entry.is_file():
        return refuse(f"no server build at {args.mcp_server_entry}; run `make engine-build`")
    if problem := sign_in_problem():
        return refuse(problem)
    load_env_file()
    try:
        env = {**os.environ, **env_for_sdk(resolve_auth())}
    except (AuthError, ValueError) as e:
        return refuse(f"cannot start a session: {e}")

    arms = ARMS[:1] if args.no_baseline else ARMS
    out = args.results_root / args.skill / timestamp_slug()
    out.mkdir(parents=True, exist_ok=True)
    tools = granted_tools(plugin)
    results: dict[str, dict[str, Any]] = {}
    stage = Path(tempfile.mkdtemp(prefix="skill-cases-"))
    try:
        with run_settings(None) as server_env:
            server = genealogy_mcp_config(args.mcp_server_entry, server_env)
            for arm in arms:
                copy = stage_arm(stage / arm, skills=arm == "with", cases=cases, skill=args.skill,
                                 plugin=plugin, tools=tools, server=server)
                print(f"\nskill cases: {len(cases)} case(s) x {args.runs} run(s), {ARM_TITLES[arm].lower()} "
                      "(a research run takes one to three minutes)", flush=True)
                command = run_command(cli, runs=args.runs, tools=tools, model=args.agent_model,
                                      json_path=out / f"{arm}.json", max_cost_usd=args.max_cost_usd)
                code = run_arm(command, cwd=copy, env=env)
                result = read_result(out / f"{arm}.json")
                if result is None:
                    return refuse(f"the arm {ARM_TITLES[arm].lower()!r} wrote no result (the CLI exited {code})")
                for problem in keep_traces(result, out / "traces", arm):
                    print(f"skill cases: could not keep or clear a trace: {problem}", file=sys.stderr)
                results[arm] = result
    except RunsAloneRefusal as e:
        return refuse(str(e))
    finally:
        remove_tree(stage)

    by_name = {arm: {c.get("name"): c for c in results[arm]["cases"]} for arm in results}
    missing = [c.name for c in cases if any(c.name not in by_name[arm] for arm in results)]
    summaries = [
        summarise_case(by_name["with"][c.name], by_name["without"][c.name] if "without" in by_name else None)
        for c in cases if c.name not in missing
    ]
    costs = {arm: float(results[arm].get("costUsd") or 0) for arm in results}
    text = summary_markdown(args.skill, summaries, costs=costs, model=args.agent_model)
    (out / "summary.md").write_text(text, encoding="utf-8")
    (out / "summary.json").write_text(json.dumps(summaries, indent=2) + "\n", encoding="utf-8")
    print("\n" + text)
    print(f"Files: {out}")
    if missing:
        return refuse(f"the CLI returned no result for: {', '.join(missing)}")
    if partial := [ARM_TITLES[a].lower() for a in results if results[a].get("partial")]:
        return refuse(f"the run stopped early ({', '.join(partial)}); the table covers only the runs that finished")
    return exit_code(summaries)


if __name__ == "__main__":
    sys.exit(main())
