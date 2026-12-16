"""Write the body of one comparison-test issue per test.

A comparison test is one GitHub issue (docs/plan/mcp-browser-comparison.md). This
writes each issue's body: the run order, the research question, the opening prompt,
the tables the tester fills in, and the answer key, folded shut.
import_comparison_issue.py reads the same body back once the issue is closed.

CLI (from eval/harness/):
    uv run python -m scripts.build_comparison_issues <tests.json> <keys dir> <out dir>

<tests.json> is a list of {"slug", "pid", "question"}. <keys dir> holds one answer
key per test, <slug>.md, whose first line is "Findings to count: N". The browser arm
runs first in every test: the MCP arm saves what it finds to a public tree.

Writes <out dir>/<slug>.md and files nothing. To file one:
    gh issue create --title "Comparison test: <slug>" --label genealogist \
        --label comparison-test --body-file <out dir>/<slug>.md
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

GUIDE = "https://github.com/PioneerAIAcademy/cowork-genealogy/blob/main/docs/comparison-testing-guide.md"
# The test name an issue title carries; import_comparison_issue.py's TITLE_RE accepts no other.
SLUG = r"[a-z0-9]+(?:-[a-z0-9]+)*"
FINDINGS_RE = re.compile(r"Findings to count: (\d+)\s*\n+")

BODY = """**Run order:** Browser arm first
**Model:** Opus 5.5
**FamilySearch person:** {pid}

How to run it: [Comparison testing guide]({guide}), "Running a test".

### Research question
{question}

### Opening prompt
Paste this into both arms:

```text
Research question: {question} The person is FamilySearch person {pid}.
Research this question and write your conclusion to conclusion.md in this folder, with the evidence for it and a full citation for each source.
Do not change anything in Family Tree.
```

Then add one line for the arm you are running:

- Browser arm: `Use the browser for all research.`
- MCP arm: `Use the Genealogy Research tools for FamilySearch and the browser only for other websites.`

### Results (fill in after both runs)
| | Browser arm | MCP arm |
| --- | --- | --- |
| {met} | | |
| Wrong conclusions | | |
| Citation quality (1-3) | | |
| Minutes from start to finish | | |
| Usage used (the figure at the end less the figure at the start) | | |
| Times I had to step in, and why | | |
| Stopped before Claude finished (why) | | |
| FamilySearch.org pages opened in Chrome | not counted | |

### FamilySearch.org in the MCP arm
| Page | What Claude wanted there |
| --- | --- |

### Failures
| Arm | What happened | Kind | PR |
| --- | --- | --- | --- |

### If the MCP arm failed
Steps to the answer (from the browser run, or found by hand):

What the MCP run did at that point:

What the replay showed:

What I changed, and how the rerun went:

What made the MCP arm pass (the PR):

### Files
Browser arm (attach its conclusion.md and closing.md):

MCP arm (attach its conclusion.md and closing.md):

Put one outcome label on the issue.

<details><summary>Answer key: open only after both runs</summary>

{key}

</details>
"""


class BadInput(Exception):
    """A test or its answer key cannot be made into an issue. The message says why."""


def build_body(test: dict, key: str) -> str:
    """The issue body for one test, from its answer key."""
    slug = test["slug"]
    if not re.fullmatch(SLUG, slug):
        raise BadInput(f"{slug!r} is not a test name: lower-case letters, digits and single hyphens")
    key = key.strip()
    counted = FINDINGS_RE.match(key)
    if not counted:
        raise BadInput(f'the answer key for {slug} does not start with "Findings to count: N"')
    n = int(counted.group(1))
    met = (
        f"Findings met (of {n})"
        if n
        else "Findings met (none to count: this test turns on the wrong conclusion in the key)"
    )
    return BODY.format(
        pid=test["pid"],
        guide=GUIDE,
        question=test["question"].strip(),
        met=met,
        key=key[counted.end() :],
    )


def build_all(tests: list[dict], keys_dir: Path) -> dict[str, str]:
    """{slug: body} for every test."""
    bodies: dict[str, str] = {}
    for test in tests:
        slug = test["slug"]
        if slug in bodies:
            raise BadInput(f"{slug} is listed twice")
        key_file = keys_dir / f"{slug}.md"
        if not key_file.is_file():
            raise BadInput(f"no answer key for {slug}: {key_file} is missing")
        bodies[slug] = build_body(test, key_file.read_text(encoding="utf-8"))
    return bodies


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="Write the body of one comparison-test issue per test.")
    parser.add_argument("tests", type=Path, help='a JSON list of {"slug", "pid", "question"}')
    parser.add_argument("keys", type=Path, help="the folder of answer keys, <slug>.md")
    parser.add_argument("out", type=Path, help="where the bodies go, <slug>.md")
    args = parser.parse_args(argv)
    try:
        bodies = build_all(json.loads(args.tests.read_text(encoding="utf-8")), args.keys)
    except BadInput as reason:
        print(f"nothing written: {reason}", file=sys.stderr)
        return 1
    args.out.mkdir(parents=True, exist_ok=True)
    for slug, body in bodies.items():
        (args.out / f"{slug}.md").write_text(body, encoding="utf-8")
    print(f"{len(bodies)} bodies in {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
