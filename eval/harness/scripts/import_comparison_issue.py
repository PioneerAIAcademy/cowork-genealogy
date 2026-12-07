"""Copy a closed comparison-test issue into its run folder.

A comparison test is one GitHub issue titled "Comparison test: <test>"
(docs/plan/mcp-browser-comparison.md). The tester fills in its tables and attaches
each arm's conclusion.md and closing.md under Files. This copies a closed issue to

    eval/runlogs/comparison/<test>/<date closed>/
        run.json     what the issue records, as data
        issue.md     the issue body as it was closed
        browser/     conclusion.md, closing.md
        mcp/         conclusion.md, closing.md; a rerun's files are closing-2.md, ...

An issue is refused, and nothing is written for it, when it is open, has no outcome
label or more than one, has an empty cell in a results row that every run fills in,
lacks a conclusion.md or a closing.md for an arm, or its browser arm's closing.md
names a genealogy skill. A genealogy skill is a name with a plugin prefix that starts
with "genealogy" (genealogy-skills:search-records), or the hyphenated name of a skill
folder in packages/engine/plugin/skills/ that is not part of a web address. A one-word
folder name (research) is an ordinary word, so it counts only with its plugin prefix.

A file is downloaded only from github.com/user-attachments/files/, and is saved
under a fixed name, never the name it was uploaded with.

CLI (from eval/harness/):
    uv run python -m scripts.import_comparison_issue [--issue N ...] [--dry-run]
With no --issue it takes every closed issue labelled comparison-test. An issue whose
run folder exists is skipped, and so is one closed as not planned. Exits 1 when any
issue was refused.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
OUT_DIR = REPO_ROOT / "eval" / "runlogs" / "comparison"
PLUGIN_SKILLS_DIR = REPO_ROOT / "packages" / "engine" / "plugin" / "skills"

LABEL = "comparison-test"
# Outcome label -> (browser arm passed, MCP arm passed).
OUTCOMES = {
    "outcome:both-pass": (True, True),
    "outcome:mcp-only": (False, True),
    "outcome:browser-only": (True, False),
    "outcome:neither": (False, False),
}
ISSUE_FIELDS = "number,title,state,stateReason,closedAt,labels,body,url"
MAX_FILE_BYTES = 2_000_000

TITLE_RE = re.compile(r"^Comparison test: ([a-z0-9]+(?:-[a-z0-9]+)*)$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}")
ATTACHMENT_RE = re.compile(r"\]\((https://github\.com/user-attachments/files/\d+/([A-Za-z0-9._-]+))\)")
NAMESPACED_SKILL_RE = re.compile(r"(?<![\w-])genealogy[\w-]*:[\w-]+", re.IGNORECASE)
# scripts/build-stamp.mjs writes this shape.
BUILD_ID_RE = re.compile(r"\d+\.\d+\.\d+\+(?:dev|\d{4}-\d{2}-\d{2}\.[0-9a-f]{7,40}(?:\.dirty)?)")
FINDINGS_COUNTED_RE = re.compile(r"\(of (\d+)\)")

# First cell of a results row starts with the text; True marks a row every run fills in.
RESULT_ROWS = [
    ("Findings met", "findings_met", True),
    ("Wrong conclusions", "wrong_conclusions", False),
    ("Citation quality", "citation_quality", True),
    ("Minutes", "minutes", True),
    ("Usage used", "usage_used", True),
    ("Times I had to step in", "stepped_in", False),
    ("Stopped before", "stopped_early", False),
    ("FamilySearch.org pages opened", "familysearch_pages_opened", False),
]
HEADER_FIELDS = [
    ("Run order", "run_order"),
    ("Model", "model"),
    ("FamilySearch person", "person_id"),
]
DIAGNOSIS_PROMPTS = [
    ("Steps to the answer (from the browser run, or found by hand):", "steps_to_the_answer"),
    ("What the MCP run did at that point:", "what_the_mcp_run_did"),
    ("What the replay showed:", "what_the_replay_showed"),
    ("What I changed, and how the rerun went:", "what_changed"),
    ("What made the MCP arm pass (the PR):", "what_made_it_pass"),
]
ARMS = ("browser", "mcp")


class Refused(Exception):
    """The issue cannot be imported as it stands. The message says why."""


def sections(body: str) -> dict[str, str]:
    """The text under each `### ` heading, up to the answer key."""
    out: dict[str, str] = {}
    name, lines = "", []
    for line in body.partition("<details>")[0].splitlines():
        if line.startswith("### "):
            out[name] = "\n".join(lines)
            name, lines = line[4:].strip(), []
        else:
            lines.append(line)
    out[name] = "\n".join(lines)
    return out


def section(found: dict[str, str], starts: str) -> str:
    for name, text in found.items():
        if name.startswith(starts):
            return text
    raise Refused(f'the issue has no "### {starts}" section')


def table_rows(text: str) -> list[list[str]]:
    """Each row of the markdown tables in `text` as its cells, separator rows left out."""
    rows = []
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("|"):
            continue
        line = line[1:]
        if line.endswith("|") and not line.endswith("\\|"):
            line = line[:-1]
        cells = [cell.strip().replace("\\|", "|") for cell in re.split(r"(?<!\\)\|", line)]
        if all(re.fullmatch(r":?-+:?", cell) for cell in cells):
            continue
        rows.append(cells)
    return rows


def results(text: str) -> tuple[dict[str, dict[str, str]], int]:
    """The results table as {arm: {row key: cell}}, and how many findings the key counts."""
    rows = table_rows(text)
    head = next((row for row in rows if "Browser arm" in row and "MCP arm" in row), None)
    if head is None:
        raise Refused("the results table has no Browser arm and MCP arm columns")
    column = {"browser": head.index("Browser arm"), "mcp": head.index("MCP arm")}
    arms: dict[str, dict[str, str]] = {arm: {} for arm in ARMS}
    counted = 0
    empty = []
    for starts, key, required in RESULT_ROWS:
        row = next((r for r in rows if r[0].startswith(starts)), None)
        if row is None:
            raise Refused(f'the results table has no "{starts}" row')
        if key == "findings_met":
            found = FINDINGS_COUNTED_RE.search(row[0])
            counted = int(found.group(1)) if found else 0
        for arm in ARMS:
            cell = row[column[arm]] if column[arm] < len(row) else ""
            if required and not cell:
                empty.append(f"{starts} ({'Browser' if arm == 'browser' else 'MCP'} arm)")
            arms[arm][key] = cell
    if empty:
        raise Refused("these results cells are empty: " + "; ".join(empty))
    del arms["browser"]["familysearch_pages_opened"]
    return arms, counted


def keyed_rows(text: str, columns: list[tuple[str, str]]) -> list[dict[str, str]]:
    """The rows under a table header whose cells are `columns`' names, as dicts."""
    names = [name for name, _ in columns]
    out = []
    for row in table_rows(text):
        if row[: len(names)] == names:
            continue
        row = row + [""] * (len(columns) - len(row))
        if any(row):
            out.append({key: row[i] for i, (_, key) in enumerate(columns)})
    return out


def diagnosis(text: str) -> dict[str, str]:
    """What the tester wrote under each prompt of "If the MCP arm failed"."""
    out = {key: [] for _, key in DIAGNOSIS_PROMPTS}
    current = None
    for line in text.splitlines():
        prompt = next(((p, key) for p, key in DIAGNOSIS_PROMPTS if line.strip().startswith(p)), None)
        if prompt:
            current = prompt[1]
            line = line.strip()[len(prompt[0]) :]
        if current:
            out[current].append(line)
    return {key: "\n".join(lines).strip() for key, lines in out.items()}


def attachments(text: str) -> dict[str, dict[str, list[str]]]:
    """The uploaded files under Files as {arm: {"conclusion" | "closing": [url]}}."""
    out: dict[str, dict[str, list[str]]] = {arm: {"conclusion": [], "closing": []} for arm in ARMS}
    arm = None
    for line in text.splitlines():
        start = line.lstrip("*_ ").lower()
        if start.startswith("browser arm"):
            arm = "browser"
        elif start.startswith("mcp arm"):
            arm = "mcp"
        if arm is None:
            continue
        for url, name in ATTACHMENT_RE.findall(line):
            kind = next((k for k in ("conclusion", "closing") if name.lower().startswith(k)), None)
            if kind:
                out[arm][kind].append(url)
    return out


def genealogy_skills_named(text: str, skill_names: list[str]) -> list[str]:
    """The genealogy skills `text` names: a prefixed name, or a hyphenated folder name outside a web address."""
    found = {m.group(0) for m in NAMESPACED_SKILL_RE.finditer(text)}
    for name in (n for n in skill_names if "-" in n):
        if re.search(rf"(?<![\w:-])(?<![\w/]/){re.escape(name)}(?![\w-])", text, re.IGNORECASE):
            found.add(name)
    return sorted(found)


def plugin_skill_names(skills_dir: Path = PLUGIN_SKILLS_DIR) -> list[str]:
    return sorted(p.parent.name for p in skills_dir.glob("*/SKILL.md"))


def download(url: str) -> str:
    try:
        with urllib.request.urlopen(urllib.request.Request(url), timeout=60) as response:
            data = response.read(MAX_FILE_BYTES + 1)
    except (OSError, http.client.HTTPException) as error:
        raise Refused(f"could not download {url}: {error}") from error
    if len(data) > MAX_FILE_BYTES:
        raise Refused(f"{url} is larger than {MAX_FILE_BYTES} bytes")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise Refused(f"{url} is not UTF-8 text") from error


def import_issue(
    issue: dict,
    out_dir: Path,
    *,
    fetch: Callable[[str], str] | None = None,
    skill_names: list[str] | None = None,
    dry_run: bool = False,
) -> str:
    """Write the issue's run folder and say what was done. Raises Refused."""
    title = TITLE_RE.match(issue.get("title") or "")
    labels = [label["name"] for label in issue.get("labels") or []]
    if not title or LABEL not in labels:
        raise Refused(f'not a comparison test: it needs the title "Comparison test: <test>" and the {LABEL} label')
    test = title.group(1)
    if issue.get("state") != "CLOSED":
        raise Refused("the issue is open")
    if issue.get("stateReason") == "NOT_PLANNED":
        return "skipped: closed as not planned"
    outcomes = [label for label in labels if label in OUTCOMES]
    if len(outcomes) != 1:
        raise Refused(f"it needs one outcome label and has {len(outcomes)}: {', '.join(outcomes) or 'none'}")
    closed = issue.get("closedAt") or ""
    if not DATE_RE.match(closed):
        raise Refused("the issue has no closing date")
    target = out_dir / test / closed[:10]
    if target.exists():
        return f"already imported at {target.relative_to(out_dir.parent)}"

    body = (issue.get("body") or "").replace("\r\n", "\n")
    found = sections(body)
    run: dict = {"test": test, "issue": issue["number"], "issue_url": issue.get("url"), "closed": closed[:10]}
    for name, key in HEADER_FIELDS:
        value = re.search(rf"^\*\*{re.escape(name)}:\*\*[ \t]*(\S.*)$", found[""], re.MULTILINE)
        if not value:
            raise Refused(f'the issue has no "**{name}:**" line')
        run[key] = value.group(1).strip()
    arms, run["findings_counted"] = results(section(found, "Results"))
    run["outcome"] = outcomes[0]

    urls = attachments(section(found, "Files"))
    missing = [
        f"{kind}.md for the {'browser' if arm == 'browser' else 'MCP'} arm"
        for arm in ARMS
        for kind in ("conclusion", "closing")
        if not urls[arm][kind]
    ]
    if missing:
        raise Refused("no file is attached under Files in the issue body: " + "; ".join(missing))
    files: dict[str, dict[str, str]] = {arm: {} for arm in ARMS}
    for arm in ARMS:
        for kind in ("conclusion", "closing"):
            for n, url in enumerate(urls[arm][kind], start=1):
                files[arm][f"{kind}.md" if n == 1 else f"{kind}-{n}.md"] = (fetch or download)(url)

    names = plugin_skill_names() if skill_names is None else skill_names
    for name, text in files["browser"].items():
        skills = genealogy_skills_named(text, names) if name.startswith("closing") else []
        if skills:
            raise Refused(
                f"the browser arm's {name} names a genealogy skill ({', '.join(skills)}), so that run does not count: "
                "run the browser arm again and attach that run's files in place of these"
            )

    for arm, passed in zip(ARMS, OUTCOMES[outcomes[0]]):
        arms[arm] = {"passed": passed, **arms[arm], "files": list(files[arm])}
    arms["mcp"]["build_ids"] = [
        (BUILD_ID_RE.search(text) or [None])[0] for name, text in files["mcp"].items() if name.startswith("closing")
    ]
    run["arms"] = arms
    run["familysearch_visits"] = keyed_rows(
        section(found, "FamilySearch.org in the MCP arm"), [("Page", "page"), ("What Claude wanted there", "wanted")]
    )
    run["failures"] = keyed_rows(
        section(found, "Failures"),
        [("Arm", "arm"), ("What happened", "what_happened"), ("Kind", "kind"), ("PR", "pr")],
    )
    run["diagnosis"] = diagnosis(section(found, "If the MCP arm failed"))

    where = target.relative_to(out_dir.parent)
    if dry_run:
        return f"would import to {where}"
    staging = target.with_name(f".{target.name}.importing")
    shutil.rmtree(staging, ignore_errors=True)
    for arm in ARMS:
        (staging / arm).mkdir(parents=True)
        for name, text in files[arm].items():
            (staging / arm / name).write_text(text, encoding="utf-8")
    (staging / "issue.md").write_text(body, encoding="utf-8")
    (staging / "run.json").write_text(json.dumps(run, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(staging, target)
    return f"imported to {where}"


def fetch_issues(numbers: list[int], repo: str | None) -> list[dict]:
    def gh(*args: str):
        command = ["gh", "issue", *args, *(["--repo", repo] if repo else []), "--json", ISSUE_FIELDS]
        done = subprocess.run(command, check=True, capture_output=True, text=True, encoding="utf-8")
        return json.loads(done.stdout)

    if numbers:
        return [gh("view", str(number)) for number in numbers]
    return gh("list", "--label", LABEL, "--state", "closed", "--limit", "1000")


def main(argv: list[str] | None = None) -> int:
    # The house pattern (`e2e/author.py`): a Windows console defaults to cp1252.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="Copy closed comparison-test issues into their run folders.")
    parser.add_argument("--issue", type=int, action="append", default=[], help="an issue number; repeat for several")
    parser.add_argument("--repo", help="owner/name; default: the repository of the current folder")
    parser.add_argument("--out", type=Path, default=OUT_DIR, help="where the <test>/<date>/ folders go")
    parser.add_argument("--dry-run", action="store_true", help="check each issue and write nothing")
    args = parser.parse_args(argv)
    try:
        issues = fetch_issues(args.issue, args.repo)
    except subprocess.CalledProcessError as error:
        print(f"gh failed: {error.stderr.strip()}", file=sys.stderr)
        return 2
    if not issues:
        print(f"no closed issue is labelled {LABEL}")
        return 0
    refused = 0
    for issue in sorted(issues, key=lambda i: i["number"]):
        try:
            print(f"#{issue['number']}: {import_issue(issue, args.out, dry_run=args.dry_run)}")
        except Refused as reason:
            refused += 1
            print(f"#{issue['number']}: refused: {reason}")
    print(f"{len(issues)} issues, {refused} refused")
    return 1 if refused else 0


if __name__ == "__main__":
    sys.exit(main())
