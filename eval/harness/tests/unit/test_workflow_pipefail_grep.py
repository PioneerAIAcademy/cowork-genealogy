"""Repo-wide lint: no ``| grep -q`` in a workflow step that sets ``pipefail``.

``grep -q`` exits at its first match. When the writer on the left of the pipe still
has output to send -- anything past the pipe buffer, 64 KiB on Linux -- it dies of
SIGPIPE, and under ``set -o pipefail`` the whole pipeline then fails although grep
matched. Every PR-scope step here had ``printf '%s\\n' "$files" | grep -qE
"$PATTERNS"``: a small PR matched, and a PR whose file list passed 64 KiB (#5041,
2,014 files) took the ``else`` arm, so EB bundles reported "No bundle input changed"
and went green while the merge broke main. Feed grep a here-string instead
(``grep -qE "$PATTERNS" <<<"$files"``): no writer, no SIGPIPE.

The scan is per ``run:`` block, parsed from the YAML, so a block without pipefail
(the preflight smoke's ``set +e`` greps) is left alone.
"""

from __future__ import annotations

import re
from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[4]
WORKFLOWS = REPO / ".github" / "workflows"

PIPEFAIL = re.compile(r"^\s*set\b[^\n#]*\bpipefail\b", re.MULTILINE)
PIPE_INTO_QUIET_GREP = re.compile(r"(?<!\|)\|\s*grep\b[^|;&]*?(?:\s-[A-Za-z]*q[A-Za-z]*\b|\s--quiet\b|\s--silent\b)")


def _run_blocks(node, where=""):
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "run" and isinstance(value, str):
                yield where, value
            else:
                yield from _run_blocks(value, f"{where}/{key}")
    elif isinstance(node, list):
        for i, item in enumerate(node):
            name = item.get("name") if isinstance(item, dict) else None
            yield from _run_blocks(item, f"{where}[{name or i}]")


def offenders(text: str) -> list[str]:
    found = []
    for where, script in _run_blocks(yaml.safe_load(text)):
        if not PIPEFAIL.search(script):
            continue
        for line in script.splitlines():
            if PIPE_INTO_QUIET_GREP.search(line):
                found.append(f"{where}: {line.strip()}")
    return found


def test_workflows_exist():
    assert len(list(WORKFLOWS.glob("*.yml"))) > 10


def test_no_pipe_into_quiet_grep_under_pipefail():
    bad = []
    for wf in sorted(WORKFLOWS.glob("*.yml")):
        bad += [f"{wf.name}{hit}" for hit in offenders(wf.read_text(encoding="utf-8"))]
    assert not bad, (
        "`| grep -q` under pipefail fails the pipeline once the writer outruns the pipe "
        "buffer (SIGPIPE). Use a here-string: grep -qE \"$PATTERNS\" <<<\"$files\".\n"
        + "\n".join(bad)
    )


def _wf(script: str) -> str:
    body = "\n".join(f"          {line}" for line in script.splitlines())
    return f"jobs:\n  j:\n    steps:\n      - name: s\n        run: |\n{body}\n"


def test_flags_the_shapes_that_broke():
    assert offenders(_wf('set -euo pipefail\nif printf \'%s\\n\' "$files" | grep -qE "$P"; then :; fi'))
    assert offenders(_wf('set -o pipefail\nif echo "$x" | grep -qxF "$w"; then :; fi'))
    assert offenders(_wf('set -eo pipefail\ncat f |grep --quiet foo'))
    assert offenders(_wf('set -euo pipefail\nfoo | grep -E -q bar'))


def test_accepts_the_safe_shapes():
    assert not offenders(_wf('set -euo pipefail\nif grep -qE "$P" <<<"$files"; then :; fi'))
    assert not offenders(_wf('set +e\nif ! echo "$O" | grep -q "^FAIL"; then exit 1; fi'))
    assert not offenders(_wf('set -euo pipefail\nfoo | grep -E bar | wc -l'))
    assert not offenders(_wf('set -euo pipefail\nfoo || grep -q bar f'))


def test_the_failure_is_real():
    import subprocess

    script = (
        'set -euo pipefail; files="$(seq 1 40000)"; '
        'if printf "%s\\n" "$files" | grep -qx 1; then echo pipe=true; else echo pipe=false; fi; '
        'if grep -qx 1 <<<"$files"; then echo here=true; else echo here=false; fi'
    )
    out = subprocess.run(["bash", "-c", script], capture_output=True, text=True, encoding="utf-8", check=True).stdout
    assert "pipe=false" in out and "here=true" in out, out
