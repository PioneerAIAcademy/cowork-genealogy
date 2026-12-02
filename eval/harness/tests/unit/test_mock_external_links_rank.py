"""The mock's `recordType` ranking of `external_links_search` (issue #4839).

The mock runs the compiled `rankExternalLinks`, so these pin the wiring: a
known type reorders the served rows, nothing else ever changes a fixture's
order, and no row is added or dropped.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from harness import mock_mcp

_FIXTURES = Path(__file__).resolve().parents[3] / "fixtures" / "mcp"
_ALL_ELS = sorted(_FIXTURES.glob("external-links-search-*.json"))


def _load(name: str) -> dict:
    return json.loads((_FIXTURES / f"{name}.json").read_text(encoding="utf-8"))


def _texts(response: dict) -> list[str]:
    return [r["linkText"] for r in response["results"]]


def test_the_glob_finds_the_fixtures():
    assert len(_ALL_ELS) > 20
    assert _FIXTURES / "external-links-search-wets-schuylkill.json" in _ALL_ELS
    assert _FIXTURES / "external-links-search-mixed-sites.json" in _ALL_ELS


def test_military_ranks_gar_ahead_of_the_tax_list_on_the_005_fixture():
    fx = _load("external-links-search-wets-schuylkill")
    args = {"standardPlace": "Schuylkill County, Pennsylvania, United States",
            "startYear": 1861, "endYear": 1865, "recordType": "military"}
    out = _texts(mock_mcp._rank_external_links(args, fx["response"], fx.get("stored_rows")))
    assert out[:4] == [
        "Pennsylvania Veterans Burial Cards, 1777-2012",
        "Pennsylvania Grand Army of the Republic Membership Records, 1865-1936",
        "Pennsylvania Veterans Card Files, 1775-1916",
        "Pennsylvania Civil War Muster Rolls, 1860-1869",
    ]
    assert out.index("Pennsylvania Grand Army of the Republic Membership Records, 1865-1936") < out.index(
        "U.S. IRS Tax Assessment Lists, 1862-1918"
    )
    assert "Pennsylvania Land Warrants, 1733-1987" not in out[:4]
    assert sorted(out) == sorted(_texts(fx["response"]))


def test_mixed_case_string_years_rank_the_same():
    fx = _load("external-links-search-wets-schuylkill")
    base = {"standardPlace": "x", "startYear": 1861, "endYear": 1865}
    a = mock_mcp._rank_external_links({**base, "recordType": "military"}, fx["response"], None)
    b = mock_mcp._rank_external_links(
        {**base, "recordType": "Military", "startYear": "1861", "endYear": "1865"}, fx["response"], None
    )
    assert _texts(a) == _texts(b)


@pytest.mark.parametrize("path", _ALL_ELS, ids=lambda p: p.stem)
@pytest.mark.parametrize("record_type", [None, "", "census", "nonsense"])
def test_every_fixture_is_served_unchanged_without_a_known_record_type(path, record_type):
    fx = json.loads(path.read_text(encoding="utf-8"))
    response = fx.get("response")
    if not isinstance(response, dict) or not isinstance(response.get("results"), list):
        pytest.skip("an error fixture has no results to order")
    args = {"standardPlace": "x", "startYear": 1861, "endYear": 1865}
    if record_type is not None:
        args["recordType"] = record_type
    out = mock_mcp._rank_external_links(args, response, fx.get("stored_rows"))
    assert out["results"] == response["results"]


def test_stored_rows_record_type_promotes_a_row_and_adds_nothing():
    response = {"results": [
        {"url": "https://a.example/tax", "linkText": "Tax Lists", "startYear": 1862, "endYear": 1918},
        {"url": "https://a.example/cards", "linkText": "Card Files", "startYear": 1775, "endYear": 1916},
    ]}
    stored = [
        {"url": "https://a.example/cards", "record_type": "Military"},
        {"url": "https://a.example/extra", "linkText": "Never served", "record_type": "Military"},
    ]
    out = mock_mcp._rank_external_links(
        {"standardPlace": "x", "startYear": 1861, "endYear": 1865, "recordType": "military"}, response, stored
    )
    assert _texts(out) == ["Card Files", "Tax Lists"]


def test_stored_rows_match_a_served_url_with_or_without_its_trailing_slash():
    response = {"results": [
        {"url": "https://a.example/tax", "linkText": "Tax Lists", "startYear": 1862, "endYear": 1918},
        {"url": "https://a.example/cards/", "linkText": "Card Files", "startYear": 1775, "endYear": 1916},
    ]}
    stored = [{"url": "https://a.example/cards", "record_type": "Military"}]
    out = mock_mcp._rank_external_links(
        {"standardPlace": "x", "startYear": 1861, "endYear": 1865, "recordType": "military"}, response, stored
    )
    assert _texts(out) == ["Card Files", "Tax Lists"]


def test_a_missing_build_serves_fixture_order_with_a_warning(monkeypatch, tmp_path):
    monkeypatch.setattr(mock_mcp, "_MCP_BUILD", tmp_path / "no-build")
    mock_mcp._warned_missing_modules.clear()
    fx = _load("external-links-search-wets-schuylkill")
    with pytest.warns(UserWarning):
        out = mock_mcp._rank_external_links(
            {"standardPlace": "x", "recordType": "military"}, fx["response"], None
        )
    assert out["results"] == fx["response"]["results"]
