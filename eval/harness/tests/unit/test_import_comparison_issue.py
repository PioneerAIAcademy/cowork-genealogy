"""Unit tests for scripts/import_comparison_issue.py.

`gh` and the downloads are always stubbed. `data/comparison_issue_body.md` is the
body of a filed comparison-test issue as the tester first sees it, so a parser that
drifts from the filed issues fails here.
"""

from __future__ import annotations

import importlib.util
import json
import subprocess
from pathlib import Path

import pytest

_SPEC = importlib.util.spec_from_file_location(
    "import_comparison_issue",
    Path(__file__).resolve().parents[2] / "scripts" / "import_comparison_issue.py",
)
importer = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(importer)

TEMPLATE = (Path(__file__).parent / "data" / "comparison_issue_body.md").read_text(encoding="utf-8")
FILES_URL = "https://github.com/user-attachments/files"

RESULT_CELLS = {
    "| Findings met (of 1) | | |": "| Findings met (of 1) | 1 | 0 |",
    "| Wrong conclusions | | |": "| Wrong conclusions | | Took a same-name marriage \\| 1893 |",
    "| Citation quality (1-3) | | |": "| Citation quality (1-3) | 3 | 2 |",
    "| Minutes from start to finish | | |": "| Minutes from start to finish | 41 | 58 |",
    "| Usage used (the figure at the end less the figure at the start) | | |": (
        "| Usage used (the figure at the end less the figure at the start) | 2% | 3% |"
    ),
    "| Times I had to step in, and why | | |": "| Times I had to step in, and why | 0 | 1, FamilySearch signed me out |",
    "| FamilySearch.org pages opened in Chrome | not counted | |": (
        "| FamilySearch.org pages opened in Chrome | not counted | 2 |"
    ),
}
BROWSER_FILES = f"[conclusion.md]({FILES_URL}/101/conclusion.md)\n[closing.md]({FILES_URL}/102/closing.md)"
MCP_FILES = (
    f"[conclusion.md]({FILES_URL}/201/conclusion.md)\n"
    f"[closing.md]({FILES_URL}/202/closing.md)\n"
    f"The rerun: [closing (1).md]({FILES_URL}/203/closing.1.md)"
)
DOWNLOADS = {
    f"{FILES_URL}/101/conclusion.md": "Browser conclusion: she married Alfred George Holding.\n",
    f"{FILES_URL}/102/closing.md": (
        'No skill available to me has a name that contains "genealogy".\n'
        "Skills loaded in this conversation: chrome-browser.\n"
        "Websites opened: familysearch.org.\n"
    ),
    f"{FILES_URL}/201/conclusion.md": "MCP conclusion: not found.\n",
    f"{FILES_URL}/202/closing.md": "Skills loaded: none.\nbuildId: 0.1.0+2026-12-07.bf6aea56\n",
    f"{FILES_URL}/203/closing.1.md": "Skills loaded: genealogy-skills:search-records.\nbuildId 0.1.0+2026-12-09.0a1b2c3d.dirty\n",
}


def filled_body(*, cells: dict[str, str] | None = None, browser_files: str = BROWSER_FILES, mcp_files: str = MCP_FILES):
    body = TEMPLATE
    swaps = dict(RESULT_CELLS if cells is None else cells)
    swaps.update(
        {
            "| Page | What Claude wanted there |\n| --- | --- |": (
                "| Page | What Claude wanted there |\n| --- | --- |\n"
                "| The person's Sources page | The citation of an attached source |\n"
                "| A record image | To read the page |"
            ),
            "| Arm | What happened | Kind | PR |\n| --- | --- | --- | --- |": (
                "| Arm | What happened | Kind | PR |\n| --- | --- | --- | --- |\n"
                "| MCP | Never searched the marriage index | Method mistake | #5200 |"
            ),
            "What the replay showed:\n": "What the replay showed: the tools reach the record in two calls.\nIt never tried.\n",
            "Browser arm (attach its conclusion.md and closing.md):\n": (
                f"Browser arm (attach its conclusion.md and closing.md):\n{browser_files}\n"
            ),
            "MCP arm (attach its conclusion.md and closing.md):\n": (
                f"MCP arm (attach its conclusion.md and closing.md):\n{mcp_files}\n"
            ),
        }
    )
    for old, new in swaps.items():
        assert body.count(old) == 1, old
        body = body.replace(old, new)
    return body


def issue(**changes) -> dict:
    base = {
        "number": 5082,
        "title": "Comparison test: francis-fisher-spouse",
        "state": "CLOSED",
        "stateReason": "COMPLETED",
        "closedAt": "2026-12-09T17:03:11Z",
        "labels": [{"name": "genealogist"}, {"name": "comparison-test"}, {"name": "outcome:browser-only"}],
        "body": filled_body(),
        "url": "https://github.com/PioneerAIAcademy/cowork-genealogy/issues/5082",
    }
    return {**base, **changes}


def run_import(tmp_path: Path, an_issue: dict | None = None, *, downloads: dict[str, str] | None = None, **kwargs):
    served = DOWNLOADS if downloads is None else downloads
    kwargs.setdefault("skill_names", [])
    return importer.import_issue(
        issue() if an_issue is None else an_issue, tmp_path / "comparison", fetch=lambda url: served[url], **kwargs
    )


def test_a_closed_issue_becomes_its_run_folder(tmp_path):
    said = run_import(tmp_path)

    folder = tmp_path / "comparison" / "francis-fisher-spouse" / "2026-12-09"
    assert said == "imported to comparison/francis-fisher-spouse/2026-12-09"
    assert sorted(p.relative_to(folder).as_posix() for p in folder.rglob("*") if p.is_file()) == [
        "browser/closing.md",
        "browser/conclusion.md",
        "issue.md",
        "mcp/closing-2.md",
        "mcp/closing.md",
        "mcp/conclusion.md",
        "run.json",
    ]
    assert (folder / "mcp" / "closing-2.md").read_text(encoding="utf-8") == DOWNLOADS[f"{FILES_URL}/203/closing.1.md"]
    assert (folder / "issue.md").read_text(encoding="utf-8") == filled_body()
    assert not list((tmp_path / "comparison" / "francis-fisher-spouse").glob(".*"))

    run = json.loads((folder / "run.json").read_text(encoding="utf-8"))
    assert run == {
        "test": "francis-fisher-spouse",
        "issue": 5082,
        "issue_url": "https://github.com/PioneerAIAcademy/cowork-genealogy/issues/5082",
        "closed": "2026-12-09",
        "run_order": "Browser arm first",
        "model": "Opus 5.5",
        "person_id": "LZZ9-YL3",
        "findings_counted": 1,
        "outcome": "outcome:browser-only",
        "arms": {
            "browser": {
                "passed": True,
                "findings_met": "1",
                "wrong_conclusions": "",
                "citation_quality": "3",
                "minutes": "41",
                "usage_used": "2%",
                "stepped_in": "0",
                "stopped_early": "",
                "files": ["conclusion.md", "closing.md"],
            },
            "mcp": {
                "passed": False,
                "findings_met": "0",
                "wrong_conclusions": "Took a same-name marriage | 1893",
                "citation_quality": "2",
                "minutes": "58",
                "usage_used": "3%",
                "stepped_in": "1, FamilySearch signed me out",
                "stopped_early": "",
                "familysearch_pages_opened": "2",
                "files": ["conclusion.md", "closing.md", "closing-2.md"],
                "build_ids": ["0.1.0+2026-12-07.bf6aea56", "0.1.0+2026-12-09.0a1b2c3d.dirty"],
            },
        },
        "familysearch_visits": [
            {"page": "The person's Sources page", "wanted": "The citation of an attached source"},
            {"page": "A record image", "wanted": "To read the page"},
        ],
        "failures": [
            {"arm": "MCP", "what_happened": "Never searched the marriage index", "kind": "Method mistake", "pr": "#5200"}
        ],
        "diagnosis": {
            "steps_to_the_answer": "",
            "what_the_mcp_run_did": "",
            "what_the_replay_showed": "the tools reach the record in two calls.\nIt never tried.",
            "what_changed": "",
            "what_made_it_pass": "",
        },
    }


@pytest.mark.parametrize(
    ("label", "passed"),
    [
        ("outcome:both-pass", (True, True)),
        ("outcome:mcp-only", (False, True)),
        ("outcome:browser-only", (True, False)),
        ("outcome:neither", (False, False)),
    ],
)
def test_the_outcome_label_gives_each_arm_its_pass_or_fail(tmp_path, label, passed):
    run_import(tmp_path, issue(labels=[{"name": "comparison-test"}, {"name": label}]))
    run = json.loads((tmp_path / "comparison/francis-fisher-spouse/2026-12-09/run.json").read_text(encoding="utf-8"))
    assert (run["arms"]["browser"]["passed"], run["arms"]["mcp"]["passed"]) == passed


def test_a_body_with_windows_line_endings_imports_the_same(tmp_path):
    run_import(tmp_path / "lf")
    run_import(tmp_path / "crlf", issue(body=filled_body().replace("\n", "\r\n")))
    files = [p.relative_to(tmp_path / "lf") for p in (tmp_path / "lf").rglob("*") if p.is_file()]
    assert len(files) == 7
    for name in files:
        assert (tmp_path / "crlf" / name).read_bytes() == (tmp_path / "lf" / name).read_bytes()


def test_a_test_with_no_counted_finding_counts_zero(tmp_path):
    row = "| Findings met (none to count: this test turns on the wrong conclusion in the key) | n/a | n/a |"
    cells = {**RESULT_CELLS, "| Findings met (of 1) | | |": row}
    run_import(tmp_path, issue(body=filled_body(cells=cells)))
    run = json.loads((tmp_path / "comparison/francis-fisher-spouse/2026-12-09/run.json").read_text(encoding="utf-8"))
    assert run["findings_counted"] == 0
    assert run["arms"]["mcp"]["findings_met"] == "n/a"


def test_a_closing_file_with_no_build_id_records_none(tmp_path):
    downloads = {**DOWNLOADS, f"{FILES_URL}/202/closing.md": "Skills loaded: none.\n"}
    run_import(tmp_path, downloads=downloads)
    run = json.loads((tmp_path / "comparison/francis-fisher-spouse/2026-12-09/run.json").read_text(encoding="utf-8"))
    assert run["arms"]["mcp"]["build_ids"] == [None, "0.1.0+2026-12-09.0a1b2c3d.dirty"]


def refusal(tmp_path, an_issue=None, **kwargs) -> str:
    with pytest.raises(importer.Refused) as caught:
        run_import(tmp_path, an_issue, **kwargs)
    assert not (tmp_path / "comparison").exists(), "a refused issue wrote something"
    return str(caught.value)


def test_refuses_an_open_issue(tmp_path):
    assert refusal(tmp_path, issue(state="OPEN", closedAt=None)) == "the issue is open"


@pytest.mark.parametrize(
    "changes",
    [
        {"title": "Comparison test: Francis Fisher"},
        {"title": "test francis-fisher-spouse"},
        {"title": "Comparison test: ../../etc"},
        {"labels": [{"name": "genealogist"}, {"name": "outcome:both-pass"}]},
    ],
)
def test_refuses_an_issue_that_is_not_a_comparison_test(tmp_path, changes):
    assert refusal(tmp_path, issue(**changes)).startswith("not a comparison test")


@pytest.mark.parametrize(
    ("outcomes", "said"),
    [
        ([], "it needs one outcome label and has 0: none"),
        (
            ["outcome:both-pass", "outcome:neither"],
            "it needs one outcome label and has 2: outcome:both-pass, outcome:neither",
        ),
    ],
)
def test_refuses_no_outcome_label_and_two(tmp_path, outcomes, said):
    labels = [{"name": "comparison-test"}, *({"name": o} for o in outcomes)]
    assert refusal(tmp_path, issue(labels=labels)) == said


def test_refuses_the_issue_as_filed_and_names_every_empty_cell(tmp_path):
    said = refusal(tmp_path, issue(body=filled_body(cells={})))
    assert said == (
        "these results cells are empty: Findings met (Browser arm); Findings met (MCP arm); "
        "Citation quality (Browser arm); Citation quality (MCP arm); Minutes (Browser arm); Minutes (MCP arm); "
        "Usage used (Browser arm); Usage used (MCP arm)"
    )


@pytest.mark.parametrize(
    "row",
    [
        "| Minutes from start to finish | 41 | |",
        "| Minutes from start to finish | 41 ||",
        "| Minutes from start to finish | 41 |",
        "| Minutes from start to finish | 41 |   |",
    ],
)
def test_refuses_one_empty_cell_however_the_row_is_typed(tmp_path, row):
    cells = {**RESULT_CELLS, "| Minutes from start to finish | | |": row}
    assert refusal(tmp_path, issue(body=filled_body(cells=cells))) == "these results cells are empty: Minutes (MCP arm)"


def test_refuses_a_results_table_with_a_row_removed(tmp_path):
    body = filled_body().replace("| Citation quality (1-3) | 3 | 2 |\n", "")
    assert refusal(tmp_path, issue(body=body)) == 'the results table has no "Citation quality" row'


def test_refuses_a_body_with_a_section_removed(tmp_path):
    body = filled_body().replace("### Failures\n", "")
    assert refusal(tmp_path, issue(body=body)) == 'the issue has no "### Failures" section'


@pytest.mark.parametrize(
    ("browser_files", "mcp_files", "missing"),
    [
        ("", MCP_FILES, "conclusion.md for the browser arm; closing.md for the browser arm"),
        (f"[conclusion.md]({FILES_URL}/101/conclusion.md)", MCP_FILES, "closing.md for the browser arm"),
        (BROWSER_FILES, f"[closing.md]({FILES_URL}/202/closing.md)", "conclusion.md for the MCP arm"),
        # A file somewhere else is not one of the tester's uploads.
        (
            "[conclusion.md](https://example.com/user-attachments/files/101/conclusion.md)\n"
            f"[closing.md]({FILES_URL}/102/closing.md)",
            MCP_FILES,
            "conclusion.md for the browser arm",
        ),
        (
            f"[conclusion.md]({FILES_URL}/101/../../conclusion.md)\n[closing.md]({FILES_URL}/102/closing.md)",
            MCP_FILES,
            "conclusion.md for the browser arm",
        ),
        (
            f"[conclusion.md]({FILES_URL}/101/conclusion/../../../../o/r/raw/main/x.md)\n"
            f"[closing.md]({FILES_URL}/102/closing.md)",
            MCP_FILES,
            "conclusion.md for the browser arm",
        ),
        (
            f"[notes.md]({FILES_URL}/101/notes.md)\n[closing.md]({FILES_URL}/102/closing.md)",
            MCP_FILES,
            "conclusion.md for the browser arm",
        ),
    ],
)
def test_refuses_an_arm_with_a_file_missing(tmp_path, browser_files, mcp_files, missing):
    said = refusal(tmp_path, issue(body=filled_body(browser_files=browser_files, mcp_files=mcp_files)))
    assert said == f"no file is attached under Files in the issue body: {missing}"


def test_files_attached_under_the_wrong_arm_are_not_that_arms(tmp_path):
    both = f"{BROWSER_FILES}\n{MCP_FILES}"
    said = refusal(tmp_path, issue(body=filled_body(browser_files=both, mcp_files="")))
    assert said.endswith("conclusion.md for the MCP arm; closing.md for the MCP arm")


@pytest.mark.parametrize(
    "closing",
    [
        "Skills with genealogy in the name: genealogy-skills:search-records.",
        "Available: `genealogy-skills:judge-a-match`\nLoaded: chrome-browser",
        "- genealogy-research:research\n- chrome-browser",
        "I loaded Genealogy-Skills:Keep-Notes once.",
        "Skills loaded: chrome-browser and search-records.",
        "Skills loaded: `SEARCH-RECORDS`.",
        "/search-records",
        "I ran /search-records once.",
    ],
)
def test_refuses_a_browser_run_whose_closing_names_a_genealogy_skill(tmp_path, closing):
    downloads = {**DOWNLOADS, f"{FILES_URL}/102/closing.md": closing}
    said = refusal(tmp_path, downloads=downloads, skill_names=["search-records"])
    assert said.startswith("the browser arm's closing.md names a genealogy skill (")


def test_a_later_browser_closing_file_is_checked_too(tmp_path):
    files = f"{BROWSER_FILES}\n[closing.md]({FILES_URL}/103/closing.md)"
    downloads = {**DOWNLOADS, f"{FILES_URL}/103/closing.md": "Loaded: genealogy-skills:keep-notes"}
    said = refusal(tmp_path, issue(body=filled_body(browser_files=files)), downloads=downloads)
    assert said == (
        "the browser arm's closing-2.md names a genealogy skill (genealogy-skills:keep-notes), so that run does not "
        "count: run the browser arm again and attach that run's files in place of these"
    )


@pytest.mark.parametrize(
    "closing",
    [
        'No skill available to me has a name that contains "genealogy". Loaded: chrome-browser.',
        "Skills whose name contains genealogy: none.\nSkills loaded: chrome-browser, pdf.",
        "Genealogy skills: none. I searched records on familysearch.org and Find a Grave.",
        "I have no genealogy-skills plugin and no genealogy-research plugin.",
        "No skill matching genealogy-skills:* is available.",
        "Websites: https://www.familysearch.org/en/wiki/Tasmania_Genealogy, ancestry.com",
        "I kept research-notes and ran a search of the records by hand.",
        "Websites: https://www.example.org/search-records/results?q=1 and example.org/help/keep-notes",
        "Websites: https://search-records.example.org/ and https://example.org/how-do-i-search-records",
    ],
)
def test_accepts_a_browser_closing_that_names_no_genealogy_skill(tmp_path, closing):
    downloads = {**DOWNLOADS, f"{FILES_URL}/102/closing.md": closing}
    assert run_import(tmp_path, downloads=downloads, skill_names=["search-records", "keep-notes"]).startswith("imported")


@pytest.mark.parametrize(
    "closing",
    [
        'No skill whose name contains "genealogy" is available. I did the research in Chrome.',
        "I did a citation check myself and built a timeline.",
        "Research: none. Skills loaded: chrome-browser.",
        "`research` is what I did, with no translation needed.",
    ],
)
def test_a_one_word_skill_folder_name_is_an_ordinary_word(tmp_path, closing):
    downloads = {**DOWNLOADS, f"{FILES_URL}/102/closing.md": closing}
    names = ["research", "citation", "timeline", "translation"]
    assert run_import(tmp_path, downloads=downloads, skill_names=names).startswith("imported")


def test_a_one_word_skill_is_still_refused_with_its_plugin_prefix(tmp_path):
    downloads = {**DOWNLOADS, f"{FILES_URL}/102/closing.md": "Skills loaded: genealogy-skills:research."}
    said = refusal(tmp_path, downloads=downloads, skill_names=["research"])
    assert said.startswith("the browser arm's closing.md names a genealogy skill (genealogy-skills:research)")


def test_the_mcp_arm_may_name_genealogy_skills(tmp_path):
    assert "genealogy-skills:search-records" in DOWNLOADS[f"{FILES_URL}/203/closing.1.md"]
    assert run_import(tmp_path, skill_names=["search-records"]).startswith("imported")


def test_skill_names_come_from_the_plugins_skill_folders(tmp_path):
    for name in ("search-records", "keep-notes"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "SKILL.md").write_text("---\nname: x\n---\n", encoding="utf-8")
    (tmp_path / "not-a-skill").mkdir()
    (tmp_path / ".gitkeep").write_text("", encoding="utf-8")
    assert importer.plugin_skill_names(tmp_path) == ["keep-notes", "search-records"]


def test_an_imported_issue_is_skipped_and_left_as_it_was(tmp_path):
    run_import(tmp_path)
    run_json = tmp_path / "comparison/francis-fisher-spouse/2026-12-09/run.json"
    before = run_json.read_bytes()

    def no_fetch(url):
        raise AssertionError("a skipped issue downloaded a file")

    said = importer.import_issue(issue(body="changed"), tmp_path / "comparison", fetch=no_fetch, skill_names=[])
    assert said == "already imported at comparison/francis-fisher-spouse/2026-12-09"
    assert run_json.read_bytes() == before


def test_an_issue_closed_as_not_planned_is_skipped_not_refused(tmp_path):
    dropped = issue(stateReason="NOT_PLANNED", labels=[{"name": "comparison-test"}], body=filled_body(cells={}))
    assert run_import(tmp_path, dropped) == "skipped: closed as not planned"
    assert not (tmp_path / "comparison").exists()
    # Closed as completed, the same unfinished issue is refused.
    with pytest.raises(importer.Refused):
        run_import(tmp_path, {**dropped, "stateReason": "COMPLETED"})


def test_an_issue_closed_again_later_gets_a_second_folder(tmp_path):
    run_import(tmp_path)
    run_import(tmp_path, issue(closedAt="2026-12-12T09:00:00Z"))
    assert sorted(p.name for p in (tmp_path / "comparison/francis-fisher-spouse").iterdir()) == ["2026-12-09", "2026-12-12"]


def test_a_dry_run_checks_everything_and_writes_nothing(tmp_path):
    assert run_import(tmp_path, dry_run=True) == "would import to comparison/francis-fisher-spouse/2026-12-09"
    assert not (tmp_path / "comparison").exists()
    with pytest.raises(importer.Refused):
        run_import(tmp_path, issue(body=filled_body(cells={})), dry_run=True)


class FakeResponse:
    def __init__(self, data: bytes):
        self.data = data

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, n: int) -> bytes:
        return self.data[:n]


def test_download_refuses_a_file_that_is_too_large_or_not_text(monkeypatch):
    served = {"data": b"caf\xc3\xa9"}
    monkeypatch.setattr(importer.urllib.request, "urlopen", lambda request, timeout: FakeResponse(served["data"]))
    assert importer.download("https://github.com/user-attachments/files/1/closing.md") == "café"

    served["data"] = b"x" * (importer.MAX_FILE_BYTES + 1)
    with pytest.raises(importer.Refused, match="is larger than"):
        importer.download("https://github.com/user-attachments/files/1/closing.md")
    served["data"] = b"x" * importer.MAX_FILE_BYTES
    assert len(importer.download("https://github.com/user-attachments/files/1/closing.md")) == importer.MAX_FILE_BYTES

    served["data"] = b"\xff\xfe\x00"
    with pytest.raises(importer.Refused, match="is not UTF-8 text"):
        importer.download("https://github.com/user-attachments/files/1/closing.md")


def test_download_refuses_a_file_that_is_gone(monkeypatch):
    def gone(request, timeout):
        raise importer.urllib.error.HTTPError(request.full_url, 404, "Not Found", None, None)

    monkeypatch.setattr(importer.urllib.request, "urlopen", gone)
    with pytest.raises(importer.Refused, match="could not download .*404"):
        importer.download("https://github.com/user-attachments/files/1/closing.md")


@pytest.mark.parametrize(
    "broke",
    [ConnectionResetError("reset by peer"), TimeoutError("timed out"), importer.http.client.IncompleteRead(b"half")],
)
def test_download_refuses_a_file_that_stops_part_way(monkeypatch, broke):
    class Broken(FakeResponse):
        def read(self, n: int) -> bytes:
            raise broke

    monkeypatch.setattr(importer.urllib.request, "urlopen", lambda request, timeout: Broken(b""))
    with pytest.raises(importer.Refused, match="could not download "):
        importer.download("https://github.com/user-attachments/files/1/closing.md")


def stub_gh(monkeypatch, issues: list[dict], calls: list[list[str]] | None = None):
    def fake_run(command, *, check, capture_output, text, encoding):
        assert encoding == "utf-8"
        if calls is not None:
            calls.append(command)
        if command[2] == "view":
            found = next((i for i in issues if str(i["number"]) == command[3]), None)
            if found is None:
                raise subprocess.CalledProcessError(1, command, stderr="GraphQL: Could not resolve to an issue\n")
            return subprocess.CompletedProcess(command, 0, stdout=json.dumps(found))
        return subprocess.CompletedProcess(command, 0, stdout=json.dumps(issues))

    monkeypatch.setattr(importer.subprocess, "run", fake_run)
    monkeypatch.setattr(importer, "download", lambda url: DOWNLOADS[url])
    monkeypatch.setattr(importer, "plugin_skill_names", lambda: [])


def test_main_imports_every_closed_issue_and_exits_1_when_one_is_refused(tmp_path, monkeypatch, capsys):
    calls: list[list[str]] = []
    unlabelled = issue(number=5060, title="Comparison test: anna-smith-birth", labels=[{"name": "comparison-test"}])
    stub_gh(monkeypatch, [issue(), unlabelled], calls)

    assert importer.main(["--out", str(tmp_path / "comparison")]) == 1

    assert calls == [
        ["gh", "issue", "list", "--label", "comparison-test", "--state", "closed", "--limit", "1000", "--json", importer.ISSUE_FIELDS]
    ]
    assert capsys.readouterr().out.splitlines() == [
        "#5060: refused: it needs one outcome label and has 0: none",
        "#5082: imported to comparison/francis-fisher-spouse/2026-12-09",
        "2 issues, 1 refused",
    ]
    assert (tmp_path / "comparison/francis-fisher-spouse/2026-12-09/run.json").is_file()
    assert not (tmp_path / "comparison/anna-smith-birth").exists()


def test_main_takes_named_issues_and_a_repository(tmp_path, monkeypatch, capsys):
    calls: list[list[str]] = []
    stub_gh(monkeypatch, [issue()], calls)

    assert importer.main(["--issue", "5082", "--repo", "o/r", "--dry-run", "--out", str(tmp_path / "comparison")]) == 0

    assert calls == [["gh", "issue", "view", "5082", "--repo", "o/r", "--json", importer.ISSUE_FIELDS]]
    assert capsys.readouterr().out.splitlines() == [
        "#5082: would import to comparison/francis-fisher-spouse/2026-12-09",
        "1 issues, 0 refused",
    ]
    assert not (tmp_path / "comparison").exists()


def test_main_says_so_when_no_issue_is_closed(tmp_path, monkeypatch, capsys):
    stub_gh(monkeypatch, [])
    assert importer.main(["--out", str(tmp_path / "comparison")]) == 0
    assert capsys.readouterr().out == "no closed issue is labelled comparison-test\n"


def test_main_exits_2_when_gh_fails(tmp_path, monkeypatch, capsys):
    stub_gh(monkeypatch, [])
    assert importer.main(["--issue", "1", "--out", str(tmp_path / "comparison")]) == 2
    assert capsys.readouterr().err == "gh failed: GraphQL: Could not resolve to an issue\n"
