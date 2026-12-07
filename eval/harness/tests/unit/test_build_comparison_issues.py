"""Unit tests for scripts/build_comparison_issues.py.

`data/comparison_issue_body.md` is the body of a filed comparison-test issue and
`data/comparison_issue_key.md` is that test's answer key, so a builder that drifts
from the filed issues fails here. test_import_comparison_issue.py reads the same body.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
DATA = Path(__file__).parent / "data"


def load(name: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


builder = load("build_comparison_issues")
importer = load("import_comparison_issue")

KEY = (DATA / "comparison_issue_key.md").read_text(encoding="utf-8")
FILED_BODY = (DATA / "comparison_issue_body.md").read_text(encoding="utf-8")
TEST = {
    "slug": "francis-fisher-spouse",
    "pid": "LZZ9-YL3",
    "difficulty": "easy",
    "question": "Did Francis Maria Fisher of Hobart, Tasmania (b. 1871) marry Alfred George Holding, and if so when?",
}


def write_inputs(tmp_path: Path, tests: list[dict], keys: dict[str, str]) -> list[str]:
    (tmp_path / "keys").mkdir()
    for slug, key in keys.items():
        (tmp_path / "keys" / f"{slug}.md").write_text(key, encoding="utf-8")
    (tmp_path / "tests.json").write_text(json.dumps(tests), encoding="utf-8")
    return [str(tmp_path / "tests.json"), str(tmp_path / "keys"), str(tmp_path / "out")]


def test_the_body_built_for_a_filed_test_is_the_body_that_was_filed(tmp_path, capsys):
    assert builder.main(write_inputs(tmp_path, [TEST], {TEST["slug"]: KEY})) == 0
    assert (tmp_path / "out" / "francis-fisher-spouse.md").read_text(encoding="utf-8") == FILED_BODY
    assert capsys.readouterr().out.endswith("MCP arm first in 1, browser arm first in 0\n")


def test_the_test_name_is_one_the_import_script_accepts():
    assert importer.TITLE_RE.pattern == f"^Comparison test: ({builder.SLUG})$"


def test_run_order_alternates_within_each_difficulty(tmp_path):
    tests = [
        {**TEST, "slug": slug, "difficulty": difficulty}
        for slug, difficulty in [("a", "easy"), ("b", "hard"), ("c", "easy"), ("d", "easy"), ("e", "hard")]
    ]
    bodies = builder.build_all(tests, Path(write_inputs(tmp_path, tests, {t["slug"]: KEY for t in tests})[1]))
    assert {slug: body.splitlines()[0] for slug, body in bodies.items()} == {
        "a": "**Run order:** MCP arm first",
        "b": "**Run order:** MCP arm first",
        "c": "**Run order:** Browser arm first",
        "d": "**Run order:** MCP arm first",
        "e": "**Run order:** Browser arm first",
    }


def test_a_key_that_counts_no_finding_gets_the_row_that_says_so():
    body = builder.build_body(TEST, "Findings to count: 0\n\n**Must not conclude**\n1. They married.\n", "MCP arm first")
    assert "| Findings met (none to count: this test turns on the wrong conclusion in the key) | | |" in body
    assert "Findings to count" not in body
    assert "**Must not conclude**\n1. They married.\n\n</details>" in body


@pytest.mark.parametrize(
    ("tests", "keys", "said"),
    [
        ([TEST], {}, "no answer key for francis-fisher-spouse"),
        ([TEST], {TEST["slug"]: "**Should find**\n1. A marriage.\n"}, 'does not start with "Findings to count: N"'),
        ([TEST], {TEST["slug"]: "Findings to count: one\n\n1. A marriage.\n"}, 'does not start with "Findings to count: N"'),
        ([{**TEST, "slug": "Francis Fisher"}], {"Francis Fisher": KEY}, "'Francis Fisher' is not a test name"),
        ([{**TEST, "slug": "francis--fisher"}], {"francis--fisher": KEY}, "'francis--fisher' is not a test name"),
        ([TEST, TEST], {TEST["slug"]: KEY}, "francis-fisher-spouse is listed twice"),
    ],
)
def test_bad_input_writes_nothing_and_says_why(tmp_path, capsys, tests, keys, said):
    assert builder.main(write_inputs(tmp_path, tests, keys)) == 1
    assert not (tmp_path / "out").exists()
    err = capsys.readouterr().err
    assert err.startswith("nothing written: ") and said in err
