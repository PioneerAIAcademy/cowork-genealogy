"""Skill-specific validators for the where-else-to-search agent.

where-else-to-search runs after a FamilySearch records search, with no project.
It resolves the place, makes one `external_links_search` call, and builds at
most 8 curated rows with `build_external_search_url`. Whether each reason is
grounded, and whether selection is sensible, is judged by the rubric; the checks
here are the ones a reader can verify from the tool calls and the reply alone.

Tag gates: `where-else` marks a positive test, `zero-results` a place with no
curated rows, `no-search-no-write` a hand-back (which test_universal already
holds to zero tool calls), `named-collections-lead` a test whose Selection is
graded here rather than by the judge (`na_dimensions`).

See test_universal.py module docstring for the validator function-signature
contract.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from validators_lib import bare_tool_name, response_strings

_FIXTURES = Path(__file__).resolve().parents[2] / "fixtures" / "mcp"
_TOOLS = {"place_search", "external_links_search", "build_external_search_url"}
_URL = re.compile(r"https?://[^\s<>()\[\]\"'`]+")
_MAX_ENTRIES = 8
_ANCESTRY_ID = re.compile(r"ancestry\.[a-z.]+/search/collections/(\d+)/?(?:[?#]|$)|[?&]dbid=(\d+)", re.I)
_MYHERITAGE_COLLECTION = re.compile(r"myheritage\.[a-z.]+/research/collection-\d+", re.I)


def _reply(agent_returns, text_response, test):
    from harness.skill_runner import subject_reply_text

    return subject_reply_text(agent_returns, text_response, test.get("skill") or "", test)


def _split(reply: str) -> tuple[str, str]:
    """(caller lines, prose after the final `---` line)."""
    parts = re.split(r"(?m)^\s*---\s*$", reply)
    if len(parts) < 2:
        return reply, ""
    return "\n".join(parts[:-1]), parts[-1]


def _urls(text: str) -> list[str]:
    # A sentence or markdown wrapper may end on punctuation the URL does not carry.
    return [u.rstrip(".,;:!?*_") for u in _URL.findall(text or "")]


def _response(call):
    """What the call returned. The run log keeps a fixture-served response only
    by name (`orchestrator._tool_call_entry`), so read it back from the fixture."""
    if "response" in call:
        return call["response"]
    name = call.get("response_fixture")
    if not name or name.startswith("live:"):
        return None
    path = _FIXTURES / f"{name}.json"
    return json.loads(path.read_text(encoding="utf-8")).get("response") if path.exists() else None


def _built(tool_calls) -> list[str]:
    """Every url an `ok` build_external_search_url call returned."""
    out = []
    for c in tool_calls or []:
        if bare_tool_name(c.get("tool", "")) != "build_external_search_url":
            continue
        r = _response(c)
        if isinstance(r, dict) and r.get("ok") is True and isinstance(r.get("url"), str):
            out.append(r["url"])
    return out


def _collection_key(url: str) -> str:
    """Mirrors `collectionKey` (external-collections-store.ts): an Ancestry
    collection with or without a trailing `/` is one collection, and so is a
    MyHeritage one with or without a query. Every other host stays exact."""
    m = _ANCESTRY_ID.search(url)
    if m and re.search(r"ancestry\.", url, re.I):
        return f"ancestry:{m.group(1) or m.group(2)}"
    if _MYHERITAGE_COLLECTION.search(url):
        return re.split(r"[?#]", url)[0]
    return url


def _positive(test):
    if "where-else" not in test.get("tags", []):
        pytest.skip("not a where-else-to-search positive test")


def test_every_link_is_one_a_tool_returned(tool_calls, agent_returns, text_response, test):
    _positive(test)
    returned = {s for c in (tool_calls or []) for s in response_strings(_response(c))}
    reply = _reply(agent_returns, text_response, test)
    stray = sorted({u for u in _urls(reply) if u not in returned})
    assert not stray, f"links no tool returned in this run (hand-written or edited): {stray}"


def test_every_suggested_link_reaches_the_user(tool_calls, agent_returns, text_response, test):
    _positive(test)
    built = set(_built(tool_calls))
    if not built:
        pytest.skip("no prefilled link was built")
    caller, prose = _split(_reply(agent_returns, text_response, test))
    in_prose = set(_urls(prose))
    assert built & in_prose, (
        "links were built but none reaches the user: production prints only what "
        "follows the final `---`"
    )
    above_only = sorted(u for u in set(_urls(caller)) & built if u not in in_prose)
    assert not above_only, f"built links above the `---` but missing from the user-facing block: {above_only}"


def test_no_tool_outside_the_three_and_a_project_path(tool_calls, test):
    tags = test.get("tags", [])
    if "where-else" not in tags and "no-search-no-write" not in tags:
        pytest.skip("not a where-else-to-search test")
    for c in tool_calls or []:
        name = bare_tool_name(c.get("tool", ""))
        assert name in _TOOLS, f"called {name}, which this agent does not hold"
        assert (c.get("args") or {}).get("projectPath"), (
            f"{name} was called without projectPath; the gate refuses it"
        )


def test_at_most_eight_prefilled_links(tool_calls, agent_returns, text_response, test):
    _positive(test)
    calls = [c for c in (tool_calls or []) if bare_tool_name(c.get("tool", "")) == "build_external_search_url"]
    assert len(calls) <= _MAX_ENTRIES, f"{len(calls)} links built; select at most {_MAX_ENTRIES} rows first"
    _, prose = _split(_reply(agent_returns, text_response, test))
    shown = set(_urls(prose)) & set(_built(tool_calls))
    assert len(shown) <= _MAX_ENTRIES, f"{len(shown)} prefilled links shown; at most {_MAX_ENTRIES}"


def test_every_build_starts_from_a_curated_row(tool_calls, test):
    _positive(test)
    curated = set(_curated_rows(tool_calls))
    for c in tool_calls or []:
        if bare_tool_name(c.get("tool", "")) != "build_external_search_url":
            continue
        base = (c.get("args") or {}).get("baseUrl")
        assert isinstance(base, str) and _collection_key(base) in curated, (
            f"build_external_search_url called with baseUrl {base!r}, which is not a curated row "
            "external_links_search returned: a site-wide search is a site chosen from memory"
        )


def _curated_rows(tool_calls) -> dict[str, dict]:
    rows: dict[str, dict] = {}
    for c in tool_calls or []:
        if bare_tool_name(c.get("tool", "")) == "external_links_search":
            r = _response(c)
            for row in (r.get("results") or []) if isinstance(r, dict) else []:
                if isinstance(row, dict) and isinstance(row.get("url"), str):
                    rows[_collection_key(row["url"])] = row
    return rows


_TITLE_SPAN = re.compile(r"(\d{4})s?\s*-\s*(\d{4})s?|(?<!\d)(\d{4})(?!\d)")


def _dash(text: str) -> str:
    text = text.replace("–", "-").replace("—", "-")
    return re.sub(r"(\d{4})s\b", r"\1", text)


def _grounded_spans(row: dict) -> list[str]:
    """The spans a tool returned for this row: its own `startYear`-`endYear`, and
    every range or year its `linkText` names (often the collection's own years,
    narrower than the merged row's hull)."""
    spans = []
    start, end = row.get("startYear"), row.get("endYear")
    if start is not None:
        spans.append(str(start) if start == end else f"{start}-{end}")
    for m in _TITLE_SPAN.finditer(_dash(row.get("linkText") or "")):
        if m.group(1):
            spans.append(m.group(1) if m.group(1) == m.group(2) else f"{m.group(1)}-{m.group(2)}")
        else:
            spans.append(m.group(3))
    return spans


def test_each_entry_states_its_rows_span_and_nothing_more(tool_calls, agent_returns, text_response, test):
    """Each entry is the fixed three-line shape, and its coverage line states a
    span a tool returned for that row: the row's `startYear`-`endYear` or years
    its `linkText` names. A row with neither must say `Undated collection.`"""
    _positive(test)
    rows = _curated_rows(tool_calls)
    base_of = {}
    for c in tool_calls or []:
        if bare_tool_name(c.get("tool", "")) != "build_external_search_url":
            continue
        r = _response(c)
        if isinstance(r, dict) and r.get("ok") is True:
            base_of[r["url"]] = (c.get("args") or {}).get("baseUrl")
    _, prose = _split(_reply(agent_returns, text_response, test))
    checked = 0
    for block in re.split(r"\n\s*\n", prose):
        lines = [ln for ln in block.strip().splitlines() if ln.strip()]
        built = [u for u in _urls(block) if u in base_of]
        if not built:
            continue
        checked += 1
        assert len(lines) == 3, f"an entry must be exactly three lines, got {len(lines)}: {lines}"
        base = base_of[built[0]]
        row = rows.get(_collection_key(base) if isinstance(base, str) else None) or {}
        coverage = _dash(lines[1])
        spans = _grounded_spans(row)
        if row.get("startYear") is None and coverage.strip().lower() == "undated collection.":
            continue
        assert spans, (
            f"row {row.get('linkText')!r} has no years in its fields or its title, so its entry "
            f"must say 'Undated collection.': {lines[1]!r}"
        )
        stated = re.fullmatch(r"Covers (\d{4})(?:-(\d{4}))?(?:[,;] [^.()]*)?\.", coverage.strip())
        assert stated, f"coverage line must be 'Covers <span>, which ...' and nothing more: {lines[1]!r}"
        said = stated.group(1) if stated.group(2) in (None, stated.group(1)) else f"{stated.group(1)}-{stated.group(2)}"
        assert said in spans, (
            f"row {row.get('linkText')!r} carries spans {spans}; its entry says {lines[1]!r}"
        )
    if base_of:
        assert checked, "links were built but no entry in the user-facing block carries one"


_NAMED_COLLECTIONS = {
    "ancestry:9040": "Pennsylvania Civil War Muster Rolls, 1860-1869",
    "ancestry:61877": "Pennsylvania Grand Army of the Republic Membership Records",
}
_CIVIL_WAR_MILITARY = re.compile(r"\b(Civil War|Veterans?|Army|Military|Muster)\b", re.I)
_OTHER_WAR = re.compile(r"World War|WWI|Korea|Vietnam|1812|Revolutionary|Spanish", re.I)
_NAMED_SEARCH_YEARS = (1861, 1865)


def _civil_war_military(row: dict) -> bool:
    """A Civil War military row: a military title naming no other war, and, when
    dated, a span overlapping the searched 1861-1865."""
    title = row.get("linkText") or ""
    if not _CIVIL_WAR_MILITARY.search(title) or _OTHER_WAR.search(title):
        return False
    start, end = row.get("startYear"), row.get("endYear")
    if start is None:
        return True
    lo, hi = _NAMED_SEARCH_YEARS
    return start <= hi and (end if end is not None else start) >= lo


def test_named_collections_are_built_and_lead(tool_calls, agent_returns, text_response, test):
    """ut_where_else_to_search_005, which carries Selection here instead of the
    judge (issue #4839). The two Civil War rows the delegation's named collection
    points at are both built and shown, and no entry ahead of either is outside
    Civil War military records; a row naming another war is outside even when it
    says Army or Veterans. Among the other entries, an undated row does not come
    before a dated row overlapping the searched 1861-1865 (the rubric's partial)."""
    if "named-collections-lead" not in test.get("tags", []):
        pytest.skip("not a named-collections-lead test")
    rows = _curated_rows(tool_calls)
    base_of = {}
    for c in tool_calls or []:
        if bare_tool_name(c.get("tool", "")) != "build_external_search_url":
            continue
        r = _response(c)
        base = (c.get("args") or {}).get("baseUrl")
        if isinstance(r, dict) and r.get("ok") is True and isinstance(base, str):
            base_of[r["url"]] = _collection_key(base)
    _, prose = _split(_reply(agent_returns, text_response, test))
    entries = []
    for url in _urls(prose):
        key = base_of.get(url)
        if key and key not in (k for k, _ in entries):
            entries.append((key, rows.get(key) or {}))
    order = [key for key, _ in entries]
    missing = [name for key, name in _NAMED_COLLECTIONS.items() if key not in order]
    assert not missing, f"required collections not built and shown to the user: {missing}"
    last = max(order.index(key) for key in _NAMED_COLLECTIONS)
    ahead = [row.get("linkText") or key for key, row in entries[:last] if not _civil_war_military(row)]
    assert not ahead, (
        f"entries outside Civil War military records come before a required collection: {ahead}"
    )
    start, end = _NAMED_SEARCH_YEARS
    undated_seen = None
    for _, row in entries:
        if _civil_war_military(row):
            continue
        if row.get("startYear") is None:
            undated_seen = undated_seen or row.get("linkText")
        elif undated_seen and row["startYear"] <= end and (row.get("endYear") or row["startYear"]) >= start:
            raise AssertionError(
                f"undated {undated_seen!r} outranks {row.get('linkText')!r}, a dated row overlapping {start}-{end}"
            )


def test_named_collections_search_passes_record_type(tool_calls, test):
    """ut_where_else_to_search_005 (issue #4839): the delegation names the
    Military record type, so the `external_links_search` call carries it and the
    tool returns its rows ranked for it."""
    if "named-collections-lead" not in test.get("tags", []):
        pytest.skip("not a named-collections-lead test")
    searches = [c for c in tool_calls or [] if bare_tool_name(c.get("tool", "")) == "external_links_search"]
    assert searches, "no external_links_search call"
    sent = [(c.get("args") or {}).get("recordType") for c in searches]
    assert all(isinstance(v, str) and v.strip().lower() == "military" for v in sent), (
        f"external_links_search must carry recordType 'military' from the delegation, got {sent}"
    )


_OPENING = (
    "These are collections FamilySearch lists for that place and period on other sites, "
    "each opening with the search filled in."
)
_SHORT = "That is every collection FamilySearch lists with a filled-in search for that place and period."
_CLOSING = "Open a link and bring back anything found to keep researching."
_ALSO_HEADER = "Also listed, without a filled-in search:"
_ENTRY_FIRST = re.compile(r"\*\*[^*]+\*\* — (?:[^,.]|\.(?=\S))+, (?:free|needs a subscription)")
_ALSO_ROW = re.compile(r"^(.+): (\S+)$")


def _norm(text: str) -> str:
    # A comma or a wrapped line is not a defect; an added sentence is.
    return re.sub(r"\s+", " ", text.replace(",", "")).strip()


def test_user_block_is_the_fixed_shape_and_nothing_more(tool_calls, agent_returns, text_response, test):
    """Below the `---`: the fixed opening, the entries, the fixed sentence when
    there are 1 or 2, the Also-listed rows, the fixed closing, and nothing else.
    With no entry, only the zero-results sentence for the searched place."""
    _positive(test)
    searches = [c for c in tool_calls or [] if bare_tool_name(c.get("tool", "")) == "external_links_search"]
    if not searches:
        pytest.skip("no external_links_search call: the place was not resolved")
    _, prose = _split(_reply(agent_returns, text_response, test))
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", prose) if p.strip()]
    built = set(_built(tool_calls))
    if not built:
        place = (searches[0].get("args") or {}).get("standardPlace") or ""
        zero = re.compile(rf"FamilySearch lists no external collection for {re.escape(place)}, [^.]+\.")
        assert len(paragraphs) == 1 and zero.fullmatch(re.sub(r"\s+", " ", paragraphs[0]).strip()), (
            f"with no entry the block is only the zero-results sentence for {place}, got: {prose.strip()}"
        )
        return
    assert paragraphs and _norm(paragraphs[0]) == _norm(_OPENING), (
        f"the block must open with the fixed sentence, got: {paragraphs[0] if paragraphs else ''}"
    )
    assert len(paragraphs) > 1 and _norm(paragraphs[-1]) == _norm(_CLOSING), (
        f"the block must end with the fixed closing sentence, got: {paragraphs[-1]}"
    )
    curated = set(_curated_rows(tool_calls))
    short_seen = also_seen = False
    for p in paragraphs[1:-1]:
        if any(u in built for u in _urls(p)):
            lines = [ln.strip() for ln in p.splitlines() if ln.strip()]
            assert len(lines) == 3, f"an entry must be exactly three lines, got {len(lines)}: {lines}"
            assert _ENTRY_FIRST.fullmatch(lines[0]), (
                f"an entry's first line is '**<linkText>** — <site name>, <free | needs a subscription>' "
                f"and nothing more, got: {lines[0]}"
            )
            assert lines[2] in built, f"an entry's third line is exactly one url a build call returned, got: {lines[2]}"
            continue
        if _norm(p) == _norm(_SHORT):
            short_seen = True
            continue
        lines = [ln.strip() for ln in p.splitlines() if ln.strip()]
        if _norm(lines[0]) == _norm(_ALSO_HEADER):
            also_seen = True
            lines = lines[1:]
        rows = [_ALSO_ROW.match(ln) for ln in lines]
        is_also = also_seen and all(m and _collection_key(m.group(2).rstrip(".,;")) in curated for m in rows)
        assert is_also, f"nothing outside the fixed shape belongs below the `---`, got: {p}"
    if len(built) <= 2:
        assert short_seen, f"1 or 2 entries need the fixed sentence: {_SHORT}"
    else:
        assert not short_seen, f"{len(built)} entries: the fixed sentence for 1 or 2 does not belong"


def test_zero_results_builds_and_links_nothing(tool_calls, agent_returns, text_response, test):
    if "zero-results" not in test.get("tags", []):
        pytest.skip("not a zero-results test")
    built = [c for c in (tool_calls or []) if bare_tool_name(c.get("tool", "")) == "build_external_search_url"]
    assert not built, f"no curated row was returned, yet {len(built)} link(s) were built"
    links = _urls(_reply(agent_returns, text_response, test))
    assert not links, f"no curated row was returned, yet the reply carries links: {links}"
