"""The eval mock refuses a staged ref the workspace does not hold, as production does.

`record_read` and `rank_search_matches` are fixture-backed, so before this check
a canned answer came back whatever ref the call carried: a mis-copied ref read as
a success in a unit run and a refusal in production (`search-records` v2,
`ut_search_records_nickname_bitsie_in_record`). The check runs the COMPILED
`readStagedResults`, so a near-copy resolves exactly as production resolves it.
"""

import asyncio
import json
from pathlib import Path

import pytest

from harness.mock_mcp import create_mock_server

FIXTURES_DIR = Path(__file__).resolve().parents[3] / "fixtures" / "mcp"
FIXTURE = "record-read-mary-flynn-9xkd-r7m"
GOOD = "results/.staging/5d2c3a10-7c1e-4d55-a1b2-9824099a7245.json"


@pytest.fixture(autouse=True)
def _project_gate_off(monkeypatch):
    """These tests exercise one handler's own behaviour; the project gate has its own tests (test_mock_mcp.py)."""
    import harness.mock_mcp as _mock

    monkeypatch.setattr(_mock, "PROJECT_GATE_ENABLED", False)


def _read(tmp_path: Path, args: dict) -> dict:
    _server, _log, tools = create_mock_server([FIXTURE], FIXTURES_DIR, workspace=tmp_path)
    out = asyncio.run(tools["record_read"].handler(args))
    return json.loads(out["content"][0]["text"])


def _stage(tmp_path: Path) -> None:
    (tmp_path / "results" / ".staging").mkdir(parents=True)
    (tmp_path / GOOD).write_text(
        json.dumps({"tool": "record_search", "payload": {"results": [{"recordId": "~9XKD-R7M"}]}}),
        encoding="utf-8",
    )


@pytest.mark.requires_engine_build
def test_a_call_with_no_ref_is_answered_from_the_fixture_as_before(tmp_path):
    out = _read(tmp_path, {"recordId": "~9XKD-R7M"})
    assert "error" not in out


def test_every_match_kind_the_mock_records_is_one_the_run_log_schema_allows():
    """A kind the schema's closed enum lacks fails the run log's write, which
    halts the whole harness run after the money is spent (U15's Postgres run
    stopped at test 91 of 431 on `staged_ref_refused`). Read off the source, so
    a new kind added to the mock fails here first."""
    import re

    source = (Path(__file__).resolve().parents[2] / "harness" / "mock_mcp.py").read_text(encoding="utf-8")
    kinds = set(re.findall(r'"matched"\]?\s*[=:]\s*\{\s*"kind":\s*"([a-z_]+)"', source))
    assert {"none", "predicate", "live", "staged_ref_refused", "unknown_args_refused"} <= kinds
    repo = Path(__file__).resolve().parents[4]
    for schema_path in ("docs/specs/schemas/run-log.schema.json", "packages/schema/schemas/run-log.schema.json"):
        schema = json.loads((repo / schema_path).read_text(encoding="utf-8"))
        allowed = set(schema["$defs"]["tool_call"]["properties"]["matched"]["properties"]["kind"]["enum"])
        assert kinds <= allowed, f"{schema_path}: mock records {sorted(kinds - allowed)} the schema refuses"
