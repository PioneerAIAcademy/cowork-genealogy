"""Direct tests for the where-else-to-search validators.

`pyproject.toml` sets `testpaths = ["tests"]`, so nothing under `validators/` is
collected by `make harness-test`; without these, a validator's real pass/fail
set would only appear inside a paid per-skill run. Each check is shown failing
on a planted defect and passing on a legitimate variant (CLAUDE.md, "a new lint
must be proven to fail").
"""

import re
import sys
from pathlib import Path

import pytest

_VALIDATORS_DIR = Path(__file__).resolve().parents[2] / "validators"
sys.path.insert(0, str(_VALIDATORS_DIR))

# Aliased away from the `test_` prefix so pytest does not collect the imported
# validators as tests of this module.
import test_where_else_to_search as v  # noqa: E402

check_provenance = v.test_every_link_is_one_a_tool_returned
check_reaches = v.test_every_suggested_link_reaches_the_user
check_tools = v.test_no_tool_outside_the_three_and_a_project_path
check_cap = v.test_at_most_eight_prefilled_links
check_zero = v.test_zero_results_builds_and_links_nothing
check_curated = v.test_every_build_starts_from_a_curated_row

CURATED = "https://www.ancestry.com/search/collections/9040"
BUILT = "https://www.ancestry.com/search/collections/9040?name=John_Brennan&residence=1863"
OTHER = "https://www.pa-archives.example/civil-war"


def call(tool, response=None, prefix="mcp__genealogy__", **args):
    # Every call carries the delegation's projectPath: the gate refuses one without it.
    args = {"projectPath": "/tmp/p", **args}
    return {"tool": f"{prefix}{tool}", "args": {k: v for k, v in args.items() if v is not None}, "response": response}


def links_call(*urls):
    return call(
        "external_links_search",
        {"results": [{"url": u, "linkText": "x", "startYear": 1860, "endYear": 1869} for u in urls]},
        standardPlace="Schuylkill, Pennsylvania, United States",
    )


def build_call(url=BUILT, ok=True, **args):
    resp = {"ok": True, "url": url, "access": "subscription"} if ok else {"ok": False, "reason": "invalid_base_url"}
    return call("build_external_search_url", resp, site="ancestry", baseUrl=CURATED, **args)


def where_test(*tags):
    return {"skill": "where-else-to-search", "tags": ["where-else", "direct-arm", *tags]}


def reply(text):
    return [{"subagent_type": "where-else-to-search", "text": text}]


GOOD = (
    "Searched Schuylkill, Pennsylvania, United States, 1861-1865.\n"
    "1 entry, 1 also on file.\n"
    "---\n"
    f"Ancestry's Pennsylvania Civil War Muster Rolls cover 1860-1869: {BUILT}\n\n"
    f"Also on file, without a prefilled search: ({OTHER}).\n\n"
    "Open a link and bring back anything you find."
)
CALLS = [call("place_search", {"results": []}, placeName="Schuylkill"), links_call(CURATED, OTHER), build_call()]


def test_provenance_passes_on_tool_urls_and_fails_on_a_hand_written_or_edited_one():
    t = where_test()
    check_provenance(CALLS, reply(GOOD), None, t)
    # Markdown wrapping and trailing punctuation are not part of the link.
    check_provenance(CALLS, reply(GOOD.replace(f": {BUILT}", f": [Muster Rolls]({BUILT}).")), None, t)
    with pytest.raises(AssertionError):  # an edited parameter
        check_provenance(CALLS, reply(GOOD.replace("residence=1863", "residence=1864")), None, t)
    with pytest.raises(AssertionError):  # a site from memory
        check_provenance(CALLS, reply(GOOD + "\nTry https://www.irishgenealogy.ie/ too."), None, t)
    with pytest.raises(AssertionError):  # the curated url presented after a failed build
        check_provenance(CALLS[:2], reply(GOOD.replace(BUILT, "https://www.ancestry.com/search/collections/9040?x=1")), None, t)


def test_provenance_reads_responses_under_every_server_spelling():
    calls = [build_call() | {"tool": "mcp__remote-devices__Genealogy_Research__build_external_search_url"}]
    check_provenance(calls, reply(f"x\n---\n{BUILT}"), None, where_test())


def test_reaches_passes_when_links_are_below_the_separator_and_fails_otherwise():
    t = where_test()
    check_reaches(CALLS, reply(GOOD), None, t)
    with pytest.raises(AssertionError):  # only above the separator
        check_reaches(CALLS, reply(f"Built: {BUILT}\n---\nOpen the link above."), None, t)
    with pytest.raises(AssertionError):  # no separator at all
        check_reaches(CALLS, reply(f"Ancestry: {BUILT}"), None, t)
    with pytest.raises(AssertionError):  # one above, missing below
        two = build_call(url=BUILT + "&b=2")
        check_reaches(CALLS + [two], reply(f"{BUILT + '&b=2'}\n---\n{BUILT}"), None, t)
    # Repeating a link above the separator is fine when it is also below.
    check_reaches(CALLS, reply(f"{BUILT}\n---\n{BUILT}"), None, t)
    with pytest.raises(pytest.skip.Exception):  # nothing built
        check_reaches(CALLS[:2], reply("x\n---\ny"), None, t)


def test_tools_fires_on_a_writer_or_a_missing_project_path_and_accepts_the_three():
    t = where_test()
    check_tools(CALLS, t)
    with pytest.raises(AssertionError):
        check_tools(CALLS + [call("research_log_append", {"ok": True})], t)
    with pytest.raises(AssertionError):
        check_tools([build_call(projectPath=None)], t)
    with pytest.raises(AssertionError):
        check_tools([call("Read", {})], t)
    # A hand-back test is gated too, and holds with no call.
    check_tools([], {"skill": "where-else-to-search", "tags": ["hand-back", "no-search-no-write"]})
    with pytest.raises(pytest.skip.Exception):
        check_tools(CALLS, {"skill": "x", "tags": ["direct-arm"]})


def test_cap_fires_on_a_ninth_build_and_accepts_eight():
    t = where_test()
    eight = [build_call(url=f"{BUILT}&n={i}") for i in range(8)]
    prose = "x\n---\n" + "\n".join(f"{BUILT}&n={i}" for i in range(8))
    check_cap(eight, reply(prose), None, t)
    nine = eight + [build_call(url=f"{BUILT}&n=8")]
    with pytest.raises(AssertionError):
        check_cap(nine, reply(prose), None, t)
    # A failed build still counts as a call: selection, not repair, keeps it to eight.
    with pytest.raises(AssertionError):
        check_cap(eight + [build_call(ok=False)], reply(prose), None, t)


def test_curated_fires_on_a_site_wide_or_invented_base_and_accepts_a_curated_one():
    t = where_test()
    check_curated(CALLS, t)
    # The live defect: a refused curated row "repaired" as a site-wide search.
    site_wide = call("build_external_search_url", {"ok": True, "url": "https://www.loc.gov/x"}, site="chronicling_america")
    with pytest.raises(AssertionError):
        check_curated(CALLS + [site_wide], t)
    with pytest.raises(AssertionError):
        check_curated(CALLS + [build_call() | {"args": {"site": "ancestry", "baseUrl": CURATED.replace("9040", "9041")}}], t)
    with pytest.raises(AssertionError):  # no curated list fetched at all
        check_curated([build_call()], t)
    # A failed build on a curated row is still a curated base.
    check_curated(CALLS + [build_call(ok=False)], t)


def test_a_fixture_served_response_is_read_back_from_its_fixture():
    # The run log keeps a fixture-served response only by name; both checks must
    # still see the curated rows, or every curated base and link reads as stray.
    served = {
        "tool": "mcp__genealogy__external_links_search",
        "args": {"standardPlace": "Schuylkill, Pennsylvania, United States"},
        "matched": {"kind": "predicate", "index": 0},
        "response_fixture": "external-links-search-wets-schuylkill",
    }
    base = "https://www.ancestry.com/search/collections/7163/"
    built = call("build_external_search_url", {"ok": True, "url": base + "?name=P_F"}, site="ancestry", baseUrl=base)
    t = where_test()
    check_curated([served, built], t)
    check_provenance([served, built], reply(f"x\n---\n{base}?name=P_F\nAlso listed: {base}"), None, t)
    with pytest.raises(AssertionError):
        check_curated([served | {"response_fixture": "external-links-search-zero-results"}, built], t)


check_span = v.test_each_entry_states_its_rows_span_and_nothing_more


def _entry(header, coverage, url=BUILT):
    return f"{header}\n{coverage}\n{url}"


def _span_reply(*entries):
    return reply("x\n---\nThese are collections FamilySearch lists.\n\n" + "\n\n".join(entries) + "\n\nOpen a link.")


def test_span_accepts_the_rows_own_span_in_either_dash():
    t = where_test()
    check_span(CALLS, _span_reply(_entry("**Muster Rolls** — Ancestry, needs a subscription", "Covers 1860–1869, which overlaps your 1861-1865.")), None, t)
    check_span(CALLS, _span_reply(_entry("**Muster Rolls** — Ancestry", "Covers 1860-1869.")), None, t)


def test_span_fires_on_an_invented_span_an_extra_sentence_or_a_missing_entry():
    t = where_test()
    with pytest.raises(AssertionError):  # a span read off the title, not the row
        check_span(CALLS, _span_reply(_entry("**Muster Rolls**", "Covers 1861–1865.")), None, t)
    with pytest.raises(AssertionError):  # a fourth line: a fact no tool returned
        check_span(CALLS, _span_reply(_entry("**Muster Rolls**", "Covers 1860–1869.") + "\nMany Irishmen enlisted."), None, t)
    with pytest.raises(AssertionError):  # a grounded span, then a sentence no tool returned
        check_span(CALLS, _span_reply(_entry("**Muster Rolls**", "Covers 1860–1869, which includes your 1862. (This is a census, not a muster roll, but places him in the county.)")), None, t)
    with pytest.raises(AssertionError):  # the coverage line dropped
        check_span(CALLS, _span_reply(f"**Muster Rolls**\n{BUILT}"), None, t)
    with pytest.raises(AssertionError):  # built, but no entry carries it
        check_span(CALLS, reply("x\n---\nOpen the links I built."), None, t)


def test_span_accepts_years_the_title_names_on_an_undated_row():
    undated_links = call(
        "external_links_search",
        {"results": [{"url": CURATED, "linkText": "U.S. Census Mortality Schedules, 1850-1880"}]},
    )
    calls = [undated_links, build_call()]
    t = where_test()
    check_span(calls, _span_reply(_entry("**Mortality Schedules** — Ancestry", "Undated collection.")), None, t)
    check_span(calls, _span_reply(_entry("**Mortality Schedules** — Ancestry", "Covers 1850–1880, which includes your 1870.")), None, t)
    check_span(calls, _span_reply(_entry("**Mortality Schedules** — Ancestry", "Covers 1850–1880, which overlaps your 1875–1885 in 1875–1880.")), None, t)
    with pytest.raises(AssertionError):  # the improvised form: a parenthesis
        check_span(calls, _span_reply(_entry("**Mortality Schedules** — Ancestry", "Covers 1850–1880, which partly overlaps your 1875–1885 (1875–1880).")), None, t)
    with pytest.raises(AssertionError):  # a span in neither the fields nor the title
        check_span(calls, _span_reply(_entry("**Mortality Schedules** — Ancestry", "Covers 1850–1890.")), None, t)


def test_span_accepts_the_title_span_or_the_merged_hull_and_nothing_else():
    # The live case: a merged row whose hull (1865-1956) is wider than its title (1865-1936).
    gar = call(
        "external_links_search",
        {"results": [{"url": CURATED, "linkText": "Pennsylvania GAR Membership Records, 1865-1936", "startYear": 1865, "endYear": 1956}]},
    )
    calls = [gar, build_call()]
    t = where_test()
    check_span(calls, _span_reply(_entry("**GAR Records** — Ancestry", "Covers 1865–1936, which includes your 1870.")), None, t)
    check_span(calls, _span_reply(_entry("**GAR Records** — Ancestry", "Covers 1865–1956, which includes your 1870.")), None, t)
    with pytest.raises(AssertionError):
        check_span(calls, _span_reply(_entry("**GAR Records** — Ancestry", "Covers 1861–1936.")), None, t)


def test_span_requires_undated_when_no_tool_named_any_year():
    bare = call("external_links_search", {"results": [{"url": CURATED, "linkText": "U.S. City Directories"}]})
    calls = [bare, build_call()]
    t = where_test()
    check_span(calls, _span_reply(_entry("**City Directories** — Ancestry", "Undated collection.")), None, t)
    with pytest.raises(AssertionError):
        check_span(calls, _span_reply(_entry("**City Directories** — Ancestry", "Covers 1822–1995.")), None, t)
    with pytest.raises(AssertionError):  # undated, then a claim no tool returned
        check_span(calls, _span_reply(_entry("**City Directories** — Ancestry", "Undated collection. (Indexes journal articles; a Blount County marriage may be indexed here.)")), None, t)


def test_span_reads_decade_plurals_in_a_title():
    plural = call("external_links_search", {"results": [{"url": CURATED, "linkText": "Passenger Lists Index, 1500s-1900s"}]})
    calls = [plural, build_call()]
    check_span(calls, _span_reply(_entry("**Passenger Lists** — Ancestry", "Covers 1500s–1900s.")), None, where_test())
    check_span(calls, _span_reply(_entry("**Passenger Lists** — Ancestry", "Covers 1500–1900.")), None, where_test())


def test_span_accepts_a_single_year_row_written_once():
    one_year = call("external_links_search", {"results": [{"url": CURATED, "linkText": "1801 Census", "startYear": 1801, "endYear": 1801}]})
    calls = [one_year, build_call()]
    check_span(calls, _span_reply(_entry("**1801 Census** — Ancestry", "Covers 1801, your searched year.")), None, where_test())
    check_span(calls, _span_reply(_entry("**1801 Census** — Ancestry", "Covers 1801–1801.")), None, where_test())
    with pytest.raises(AssertionError):  # an invented span carried by the searched year
        check_span(calls, _span_reply(_entry("**1801 Census** — Ancestry", "Covers 1700–1900, which includes your 1801.")), None, where_test())


def test_zero_results_fires_on_any_build_or_link_and_accepts_a_plain_answer():
    t = where_test("zero-results")
    plain = "Searched Ireland.\n---\nFamilySearch lists no external collection for Ireland in those years."
    check_zero([links_call()], reply(plain), None, t)
    with pytest.raises(AssertionError):
        check_zero([links_call(), build_call()], reply(plain), None, t)
    with pytest.raises(AssertionError):
        check_zero([links_call()], reply(plain + " Try https://www.findmypast.ie/."), None, t)
    with pytest.raises(pytest.skip.Exception):
        check_zero([], reply(plain), None, where_test())


check_shape = v.test_user_block_is_the_fixed_shape_and_nothing_more
ALSO = "http://www.genwed.com/state/algen.htm"
ALSO_BLOCK = f"{v._ALSO_HEADER}\nAlabama Marriage Records: {ALSO}"


def _shape_calls(n):
    return [links_call(CURATED, ALSO)] + [build_call(url=f"{BUILT}&n={i}") for i in range(n)]


def _shape_reply(n, *tail, opening=v._OPENING):
    entries = [_entry("**Muster Rolls** — Ancestry, needs a subscription", "Covers 1860–1869.", f"{BUILT}&n={i}")
               for i in range(n)]
    return reply("Schuylkill, 1861–1865\n3 entries\n---\n" + "\n\n".join([opening, *entries, *tail]))


def test_shape_passes_on_the_fixed_block_and_its_legitimate_variants():
    t = where_test()
    check_shape(_shape_calls(3), _shape_reply(3, ALSO_BLOCK, v._CLOSING), None, t)
    check_shape(_shape_calls(3), _shape_reply(3, v._CLOSING), None, t)
    wrapped = v._OPENING.replace(" on other sites", "\non other sites")
    check_shape(_shape_calls(3), _shape_reply(3, v._CLOSING, opening=wrapped), None, t)
    with_comma = v._CLOSING.replace("Open a link and", "Open a link, and")
    check_shape(_shape_calls(3), _shape_reply(3, with_comma), None, t)
    check_shape(_shape_calls(2), _shape_reply(2, v._SHORT, ALSO_BLOCK, v._CLOSING), None, t)
    split_also = ALSO_BLOCK.replace("\nAlabama", "\n\nAlabama")
    check_shape(_shape_calls(3), _shape_reply(3, split_also, v._CLOSING), None, t)


def test_shape_fails_on_each_single_defect():
    t = where_test()
    cases = [
        ("MyHeritage", 3, _shape_reply(
            3, v._CLOSING,
            opening=v._OPENING + " FamilySearch lists no MyHeritage collection for Alabama marriages in this period.")),
        ("1801 census", 3, _shape_reply(
            3, v._CLOSING + " If you find her baptism, note the parish and date, then check the 1801 census.")),
        ("William Hood", 3, _shape_reply(
            3, v._CLOSING,
            opening="These are collections FamilySearch lists for Alabama on other sites, each opening with "
                    "your William Hood search filled in.")),
        ("(see note below)", 3, _shape_reply(3, ALSO_BLOCK + " — (see note below)", v._CLOSING)),
        ("Also listed", 3, _shape_reply(3, v._CLOSING, ALSO_BLOCK)),
        ("does not belong", 3, _shape_reply(3, v._SHORT, v._CLOSING)),
        ("1 or 2 entries", 2, _shape_reply(2, v._CLOSING)),
    ]
    for fragment, n, bad in cases:
        with pytest.raises(AssertionError, match=re.escape(fragment)):
            check_shape(_shape_calls(n), bad, None, t)


def test_shape_zero_results_is_the_one_sentence_for_the_searched_place():
    t = where_test("zero-results")
    calls = [call("external_links_search", {"results": []}, standardPlace="Ireland")]
    plain = "FamilySearch lists no external collection for Ireland, 1840–1850."
    check_shape(calls, reply(f"Ireland, 1840–1850\n0 entries\n---\n{plain}"), None, t)
    bad = [
        f"{v._OPENING}\n\n{plain}",
        f"{plain} Try the National Archives of Ireland census site, which is free.",
        f"{plain}\nTry the National Archives of Ireland census site, which is free.",
        "FamilySearch lists no external collection for Dublin, 1840–1850.",
    ]
    for prose in bad:
        with pytest.raises(AssertionError, match="zero-results sentence for Ireland"):
            check_shape(calls, reply(f"x\n---\n{prose}"), None, t)
    with pytest.raises(pytest.skip.Exception):  # the place was never resolved
        check_shape([call("place_search", {"results": []})], reply(f"x\n---\n{plain}"), None, t)


def _row_call(url):
    return call(
        "external_links_search",
        {"results": [{"url": url, "linkText": "x", "startYear": 1860, "endYear": 1869}]},
    )


def _build_with_base(base, url):
    return call("build_external_search_url", {"ok": True, "url": url}, site="ancestry", baseUrl=base)


def test_curated_and_span_accept_a_trailing_slash_change_on_an_ancestry_collection():
    t = where_test()
    slash = CURATED + "/"
    built_url = BUILT
    # base gains a slash the row lacks
    calls = [_row_call(CURATED), _build_with_base(slash, built_url)]
    check_curated(calls, t)
    check_span(calls, _span_reply(_entry("**Muster Rolls**", "Covers 1860–1869.", built_url)), None, t)
    # base drops a slash the row has
    calls = [_row_call(slash), _build_with_base(CURATED, built_url)]
    check_curated(calls, t)
    check_span(calls, _span_reply(_entry("**Muster Rolls**", "Covers 1860–1869.", built_url)), None, t)


def test_curated_still_fires_on_a_different_ancestry_id_or_a_slash_on_another_host():
    t = where_test()
    with pytest.raises(AssertionError):
        check_curated([_row_call(CURATED), _build_with_base("https://www.ancestry.com/search/collections/9041/", BUILT)], t)
    host = "https://www.pa-archives.example/civil-war"
    with pytest.raises(AssertionError):
        check_curated([_row_call(host), _build_with_base(host + "/", OTHER)], t)
    check_curated([_row_call(host), _build_with_base(host, OTHER)], t)


ROW_7486 = "https://www.ancestry.com/search/collections/7486/?arrival=_alabama-usa_3&count=50"
BASE_7486 = "https://www.ancestry.com/search/collections/7486?arrival=_alabama-usa_3&count=50"


def test_curated_and_span_fold_the_slash_before_a_query():
    t = where_test()
    calls = [_row_call(ROW_7486), _build_with_base(BASE_7486, BUILT)]
    check_curated(calls, t)
    check_span(calls, _span_reply(_entry("**Passenger Lists**", "Covers 1860–1869.", BUILT)), None, t)
    # a dbid= url on another host is not an Ancestry collection
    other = "https://www.example.org/x?dbid=7486"
    assert v._collection_key(other) == other


def test_shape_fails_on_a_sentence_inside_an_entry_and_accepts_a_domain_site_name():
    t = where_test()
    calls = _shape_calls(3)
    good_reply = _shape_reply(3, v._CLOSING)
    good = good_reply[0]["text"]
    check_shape(calls, good_reply, None, t)
    first = "**Muster Rolls** — Ancestry, needs a subscription"
    bad_first = good.replace(first, first + ". Your soldier is likely here.", 1)
    bad_site = good.replace(first, "**Muster Rolls** — Ancestry. Your soldier is likely here, needs a subscription", 1)
    link = f"{BUILT}&n=0"
    bad_link = good.replace(link, link + " Check the 1890 census too.", 1)
    for bad in (bad_first, bad_site, bad_link):
        assert bad != good
        with pytest.raises(AssertionError):
            check_shape(calls, reply(bad), None, t)
    domain = good.replace("— Ancestry,", "— Newspapers.com,", 1)
    check_shape(calls, reply(domain), None, t)


def test_shape_accepts_an_also_listed_ancestry_url_with_the_slash_changed():
    t = where_test()
    also = "https://www.ancestry.ca/search/collections/62200"
    calls = [links_call(CURATED, also + "/")] + [build_call(url=f"{BUILT}&n={i}") for i in range(3)]
    block = f"{v._ALSO_HEADER}\nAlabama Records: {also}"
    check_shape(calls, _shape_reply(3, block, v._CLOSING), None, t)


check_named = v.test_named_collections_are_built_and_lead

_MR = "https://www.ancestry.com/search/collections/9040"
_GAR = "https://www.ancestry.com/search/collections/61877/"
_CENSUS = "https://www.ancestry.com/search/collections/7667"
_WAR_1812 = "https://www.ancestry.com/search/collections/2394"
_WWII_ARMY = "https://www.ancestry.com/search/collections/9999"
_ARMY_1901 = "https://www.ancestry.com/search/collections/8888"
_VET_SINGULAR = "https://www.ancestry.com/search/collections/7777"
_UNDATED = "https://www.ancestry.com/search/collections/1265"
_DATED = "https://www.ancestry.com/search/collections/62116/"
_VETERANS = ["https://www.ancestry.com/search/collections/62200/", "https://www.ancestry.com/search/collections/1967"]
_NAMED_ROWS = {
    _MR: ("Pennsylvania Civil War Muster Rolls, 1860-1869", 1860, 1869),
    _GAR: ("Pennsylvania Grand Army of the Republic Membership Records, 1865-1936", 1865, 1936),
    _VETERANS[0]: ("Pennsylvania Veterans Card Files, 1775-1916", 1775, 1916),
    _VETERANS[1]: ("Pennsylvania Veterans Burial Cards, 1777-2012", 1777, 2012),
    _CENSUS: ("1860 United States Federal Census", 1860, 1860),
    _WAR_1812: ("Pennsylvania War of 1812 Pensions, 1866-1879", 1866, 1879),
    _WWII_ARMY: ("U.S. World War II Army Enlistment Records, 1938-1946", 1938, 1946),
    _ARMY_1901: ("U.S. Army Register, 1901-1950", 1901, 1950),
    _VET_SINGULAR: ("Pennsylvania Veteran Burial Index", None, None),
    _UNDATED: ("Pennsylvania Compiled Census and Census Substitutes Index", None, None),
    _DATED: ("U.S., Newspapers.com Marriage Index, 1800s-1999", 1800, 1999),
}


def _built_url(base):
    return f"{base.rstrip('/')}?name=John_Brennan"


def _named_calls():
    links = call(
        "external_links_search",
        {"results": [{"url": u, "linkText": t, "startYear": a, "endYear": b} for u, (t, a, b) in _NAMED_ROWS.items()]},
        standardPlace="Schuylkill, Pennsylvania, United States",
    )
    builds = [
        call("build_external_search_url", {"ok": True, "url": _built_url(u), "access": "subscription"}, site="ancestry", baseUrl=u)
        for u in _NAMED_ROWS
    ]
    return [links, *builds]


def _named_reply(*bases):
    return _span_reply(*(_entry(f"**{_NAMED_ROWS[b][0]}** — Ancestry", "Covers x.", _built_url(b)) for b in bases))


def _named_test():
    return where_test("named-collections-lead")


def test_named_passes_when_both_lead_or_follow_only_civil_war_military_rows():
    calls, t = _named_calls(), _named_test()
    check_named(calls, _named_reply(_MR, _GAR), None, t)
    # The committed shape annotators passed: GAR 4th, behind two veterans rows.
    check_named(calls, _named_reply(_MR, *_VETERANS, _GAR, _CENSUS, _DATED, _UNDATED), None, t)
    # An undated veterans row, singular, may lead too.
    check_named(calls, _named_reply(_VET_SINGULAR, _MR, _GAR), None, t)
    # Entries with no blank line between them are still read in order.
    lines = "\n".join(f"**{_NAMED_ROWS[b][0]}** — Ancestry\nCovers x.\n{_built_url(b)}" for b in (_MR, _GAR))
    check_named(calls, reply(f"x\n---\n{lines}\n\nOpen a link."), None, t)


def test_named_fires_on_a_missing_entry_or_a_row_outside_civil_war_military_ahead():
    calls, t = _named_calls(), _named_test()
    with pytest.raises(AssertionError, match="not built and shown"):  # GAR entry missing
        check_named(calls, _named_reply(_MR, _CENSUS), None, t)
    with pytest.raises(AssertionError, match="not built and shown"):  # GAR built but never shown
        check_named(calls, _named_reply(_MR), None, t)
    with pytest.raises(AssertionError, match="1860 United States Federal Census"):  # unrelated row ahead of MR
        check_named(calls, _named_reply(_CENSUS, _MR, _GAR), None, t)
    with pytest.raises(AssertionError, match="War of 1812"):  # another era's war row ahead of GAR
        check_named(calls, _named_reply(_MR, _WAR_1812, _GAR), None, t)
    with pytest.raises(AssertionError, match="World War II Army"):  # 'Army' from another war ahead of GAR
        check_named(calls, _named_reply(_MR, _WWII_ARMY, _GAR), None, t)
    with pytest.raises(AssertionError, match="Army Register"):  # an Army row from after the war ahead of GAR
        check_named(calls, _named_reply(_MR, _ARMY_1901, _GAR), None, t)


def test_named_fires_on_an_undated_row_ahead_of_a_dated_overlapping_one():
    calls, t = _named_calls(), _named_test()
    check_named(calls, _named_reply(_MR, _GAR, _DATED, _UNDATED), None, t)
    with pytest.raises(AssertionError, match="outranks"):
        check_named(calls, _named_reply(_MR, _GAR, _UNDATED, _DATED), None, t)
    # A dated row outside 1861-1865 may follow an undated one.
    check_named(calls, _named_reply(_MR, _GAR, _UNDATED, _WAR_1812), None, t)


def test_named_skips_without_its_tag():
    with pytest.raises(pytest.skip.Exception):
        check_named(_named_calls(), _named_reply(_MR), None, where_test())


check_record_type = v.test_named_collections_search_passes_record_type


def _search_with(**args):
    return call("external_links_search", {"results": []}, standardPlace="Schuylkill, Pennsylvania, United States", **args)


def test_record_type_passes_military_in_any_case():
    t = _named_test()
    for value in ("military", "Military", " MILITARY "):
        check_record_type([_search_with(recordType=value)], t)
    # A Cowork-bridged spelling of the tool counts too.
    check_record_type([call("external_links_search", {"results": []}, prefix="mcp__Genealogy_Research__", recordType="military")], t)


def test_record_type_fires_when_missing_wrong_or_not_a_string():
    t = _named_test()
    for bad in ([_search_with()], [_search_with(recordType="census")], [_search_with(recordType=["military"])],
                [_search_with(recordType="military"), _search_with()], []):
        with pytest.raises(AssertionError):
            check_record_type(bad, t)


def test_record_type_skips_without_its_tag():
    with pytest.raises(pytest.skip.Exception):
        check_record_type([_search_with()], where_test())
